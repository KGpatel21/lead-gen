/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Owns the active database driver and, in Excel mode, keeps the workbook in
 * step with the data:
 *
 *   • boot: load data/outbound-db.xlsx into an in-memory Postgres (PGlite)
 *   • every write: save the workbook ~1.5 s later (debounced, atomic)
 *   • file edited in Excel and saved: reload it automatically
 *   • file open in Excel (Windows locks it): keep data in memory, retry,
 *     and say so on the status screen
 *
 * It also regenerates two friendly workbooks in every mode:
 *   data/sales-leads.xlsx     leads the portal found / you're pitching
 *   data/job-applicants.xlsx  people who applied to your hiring post
 */

import fs from "fs";
import pg from "pg";
import {
  StorageMode, ResolvedStorage, resolveStorageMode, EXCEL_DB_FILE, LOCAL_DB_DIR,
  SWITCH_SNAPSHOT_FILE, readStoredSettings, writeStoredSettings, redactUrl, DATA_DIR,
} from "./storageConfig";
import { PglitePool, isWriteStatement } from "./pglitePool";
import { exportDatabaseToWorkbook, importWorkbookIntoDatabase } from "./excelStore";
import { createPgPool } from "./pgServerPool";

export type AnyPool = pg.Pool | PglitePool;

export interface StorageStatus {
  mode: StorageMode;
  requestedMode: StorageMode;
  modeSource: ResolvedStorage["source"];
  fellBack: boolean;
  fallbackReason: string | null;
  engine: "postgres-server" | "postgres-local" | "embedded-postgres-disk" | "embedded-postgres-memory";
  /** Human readable: where the data physically lives right now. */
  location: string;
  host: string | null;
  healthy: boolean;
  lastError: string | null;
  excel: null | {
    file: string;
    lastSavedAt: string | null;
    lastLoadedAt: string | null;
    pendingChanges: boolean;
    locked: boolean;
    lastSaveError: string | null;
    sizeBytes: number | null;
  };
  views: { salesLeadsFile: string; applicantsFile: string; lastWrittenAt: string | null; lastError: string | null };
  /** Server/local modes: the Excel copy kept in the repo. */
  excelMirror: null | { file: string; enabled: boolean; lastWrittenAt: string | null; lastError: string | null };
  restoredFromFallback: string | null;
  dataDir: string;
  startedAt: string;
}

class StorageManager {
  private _pool: AnyPool | null = null;
  private resolved: ResolvedStorage = resolveStorageMode();
  private activeMode: StorageMode = this.resolved.mode;
  private fellBack = false;
  private fallbackReason: string | null = null;
  private startedAt = new Date().toISOString();
  private lastError: string | null = null;
  private healthy = false;
  private hostLabel: string | null = null;
  private engine: StorageStatus["engine"] = "embedded-postgres-memory";

  // Excel persistence state
  private saveTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> | null = null;
  private dirty = false;
  private locked = false;
  private lastSavedAt: string | null = null;
  private lastLoadedAt: string | null = null;
  private lastSaveError: string | null = null;
  private ourLastMtimeMs = 0;
  private watchTimer: NodeJS.Timeout | null = null;
  private reloading = false;
  private restoredFromFallback: string | null = null;

  // Excel mirror (server/local modes): the workbook is kept as a copy so the
  // repo always holds the data and a fallback starts from current data.
  private mirrorTimer: NodeJS.Timeout | null = null;
  private mirroring = false;
  private lastMirrorAt: string | null = null;
  private lastMirrorError: string | null = null;

  // Friendly workbook views
  private viewTimer: NodeJS.Timeout | null = null;
  private viewsLastWrittenAt: string | null = null;
  private viewsLastError: string | null = null;
  viewWriter: (() => Promise<void>) | null = null;

  /** The active pool. Created on first use so imports stay side-effect free. */
  get pool(): AnyPool {
    if (!this._pool) this._pool = this.createPool(this.activeMode);
    return this._pool;
  }

  get mode(): StorageMode {
    return this.activeMode;
  }

  private createPool(mode: StorageMode): AnyPool {
    if (mode === "excel") {
      const p = new PglitePool();
      p.onWrite = () => this.markDirty();
      this.engine = "embedded-postgres-memory";
      this.hostLabel = null;
      return p;
    }
    if (mode === "local" && !process.env.LOCAL_DATABASE_URL) {
      fs.mkdirSync(LOCAL_DB_DIR, { recursive: true });
      const p = new PglitePool(LOCAL_DB_DIR);
      p.onWrite = () => { this.scheduleMirror(); this.scheduleViews(); };
      this.engine = "embedded-postgres-disk";
      this.hostLabel = null;
      return p;
    }
    const url = mode === "local" ? process.env.LOCAL_DATABASE_URL! : (process.env.DATABASE_URL || "");
    if (!url) throw new Error("[storage] STORAGE_MODE=server needs DATABASE_URL");
    const { pool, host } = createPgPool(url);
    this.engine = mode === "local" ? "postgres-local" : "postgres-server";
    this.hostLabel = host;
    return pool;
  }

  /**
   * Connect (and fall back to Excel if the server database is unreachable
   * and fallback is enabled). Must run before migrations.
   */
  async init(): Promise<void> {
    try {
      if (this.pool instanceof PglitePool) await this.pool.ready();
      await this.pool.query("SELECT 1");
      this.healthy = true;
    } catch (err: any) {
      this.lastError = err?.message || String(err);
      if (this.activeMode !== "excel" && this.resolved.fallbackToExcel) {
        console.error(`[storage] ${this.activeMode} database unreachable (${this.lastError}) — falling back to Excel (${EXCEL_DB_FILE})`);
        try { await (this._pool as any)?.end?.(); } catch { /* ignore */ }
        this.fellBack = true;
        this.fallbackReason = `${this.activeMode} database unreachable: ${this.lastError}`;
        // Remember, so the changes made meanwhile go back to that database
        // when it is reachable again.
        writeStoredSettings({ fallbackActive: true, fallbackFrom: this.activeMode, fallbackStartedAt: new Date().toISOString() });
        this.activeMode = "excel";
        this._pool = this.createPool("excel");
        await (this._pool as PglitePool).ready();
        this.healthy = true;
      } else {
        throw err;
      }
    }
    console.log(`[storage] mode=${this.activeMode} location=${this.locationLabel()}`);
  }

  /** After migrations: load data (Excel file or a switch snapshot). */
  async afterMigrations(): Promise<void> {
    const settings = readStoredSettings();
    if (this.activeMode === "excel") {
      if (fs.existsSync(EXCEL_DB_FILE)) {
        await this.loadExcel();
      } else if (settings.fallbackActive && settings.fallbackFrom === this.activeMode && fs.existsSync(EXCEL_DB_FILE)) {
      // The database is back. While it was down the portal ran on the Excel
      // workbook (which mirrors this database), so the workbook is the newest
      // copy: load it back in.
      const r = await this.withExclusive((client) => importWorkbookIntoDatabase(this.pool as any, EXCEL_DB_FILE, { useClient: client }));
      writeStoredSettings({ fallbackActive: false });
      this.restoredFromFallback = `${r.rows} rows restored from Excel after the outage that started ${settings.fallbackStartedAt}`;
      console.log(`[storage] ${this.activeMode} database is back — ${this.restoredFromFallback}`);
    } else if (settings.importSnapshotOnBoot && fs.existsSync(SWITCH_SNAPSHOT_FILE)) {
        await this.importSnapshot();
        this.markDirty();
      } else {
        this.markDirty(); // create the workbook with the empty schema
      }
      this.startWatching();
    } else if (settings.fallbackActive && settings.fallbackFrom === this.activeMode && fs.existsSync(EXCEL_DB_FILE)) {
      // The database is back. While it was down the portal ran on the Excel
      // workbook (which mirrors this database), so the workbook is the newest
      // copy: load it back in.
      const r = await this.withExclusive((client) => importWorkbookIntoDatabase(this.pool as any, EXCEL_DB_FILE, { useClient: client }));
      writeStoredSettings({ fallbackActive: false });
      this.restoredFromFallback = `${r.rows} rows restored from Excel after the outage that started ${settings.fallbackStartedAt}`;
      console.log(`[storage] ${this.activeMode} database is back — ${this.restoredFromFallback}`);
    } else if (settings.importSnapshotOnBoot && fs.existsSync(SWITCH_SNAPSHOT_FILE)) {
      const users = await this.pool.query("SELECT COUNT(*)::int AS n FROM users");
      if (Number(users.rows[0]?.n ?? 0) === 0) await this.importSnapshot();
      else console.warn("[storage] switch snapshot not imported: the target database already has data");
      writeStoredSettings({ importSnapshotOnBoot: false });
    }
    this.scheduleViews(500);
  }

  private async importSnapshot() {
    const r = await this.withExclusive((client) => importWorkbookIntoDatabase(this.pool as any, SWITCH_SNAPSHOT_FILE, { useClient: client }));
    writeStoredSettings({ importSnapshotOnBoot: false });
    console.log(`[storage] imported switch snapshot: ${r.rows} rows in ${r.tables} tables`);
  }

  /** Runs fn inside one transaction (exclusive on PGlite). */
  private async withExclusive<T>(fn: (client: { query: (t: string, v?: unknown[]) => Promise<any> }) => Promise<T>): Promise<T> {
    const client = await (this.pool as any).connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
  }

  // ---------------------------------------------------------------- Excel --

  private async loadExcel(): Promise<void> {
    const p = this.pool as PglitePool;
    const prevOnWrite = p.onWrite;
    p.onWrite = null; // loading isn't a user change
    try {
      const r = await this.withExclusive((client) => importWorkbookIntoDatabase(p as any, EXCEL_DB_FILE, { useClient: client }));
      this.ourLastMtimeMs = fs.statSync(EXCEL_DB_FILE).mtimeMs;
      this.lastLoadedAt = new Date().toISOString();
      console.log(`[storage] loaded ${r.rows} rows from ${EXCEL_DB_FILE}${r.skippedSheets.length ? ` (ignored sheets: ${r.skippedSheets.join(", ")})` : ""}`);
    } finally {
      p.onWrite = prevOnWrite;
    }
  }

  /** Called by the pool facade for every statement (pg pools have no hook of their own). */
  noteStatement(text: string): void {
    if (this.activeMode === "excel" || !isWriteStatement(text)) return;
    this.scheduleMirror();
    this.scheduleViews();
  }

  /** Server/local modes: copy the database into the Excel workbook (debounced). */
  scheduleMirror(delayMs = Number(process.env.EXCEL_MIRROR_DEBOUNCE_MS || 5000)): void {
    if (this.activeMode === "excel" || process.env.EXCEL_MIRROR === "false") return;
    if (this.mirrorTimer) return; // already scheduled; keeps at most one export per window
    this.mirrorTimer = setTimeout(async () => {
      this.mirrorTimer = null;
      if (this.mirroring) { this.scheduleMirror(); return; }
      this.mirroring = true;
      try {
        await exportDatabaseToWorkbook(this.pool as any, EXCEL_DB_FILE);
        this.lastMirrorAt = new Date().toISOString();
        this.lastMirrorError = null;
      } catch (err: any) {
        this.lastMirrorError = err?.message || String(err);
        if (["EBUSY", "EPERM", "EACCES"].includes(err?.code)) this.scheduleMirror(15_000);
      } finally {
        this.mirroring = false;
      }
    }, delayMs);
    this.mirrorTimer.unref?.();
  }

  markDirty(): void {
    if (this.activeMode !== "excel") return;
    this.dirty = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.saveNow(), Number(process.env.EXCEL_SAVE_DEBOUNCE_MS || 1500));
    this.scheduleViews();
  }

  /** Write the workbook now (no-op if nothing changed). */
  async saveNow(force = false): Promise<void> {
    if (this.activeMode !== "excel") return;
    if (this.saving) { await this.saving; if (!this.dirty && !force) return; }
    if (!this.dirty && !force) return;
    this.saving = (async () => {
      const p = this.pool as PglitePool;
      this.dirty = false;
      try {
        await p.exclusive(() => exportDatabaseToWorkbook({
          query: (t: string, v?: unknown[]) => p.rawQuery(t, v),
          connect: async () => { throw new Error("not used"); },
        }, EXCEL_DB_FILE));
        this.ourLastMtimeMs = fs.statSync(EXCEL_DB_FILE).mtimeMs;
        this.lastSavedAt = new Date().toISOString();
        this.lastSaveError = null;
        this.locked = false;
      } catch (err: any) {
        this.dirty = true;
        this.lastSaveError = err?.message || String(err);
        this.locked = ["EBUSY", "EPERM", "EACCES"].includes(err?.code);
        if (this.locked) {
          console.warn(`[storage] ${EXCEL_DB_FILE} is open in another program — changes kept in memory, retrying in 10s`);
        } else {
          console.error("[storage] could not save Excel workbook:", this.lastSaveError);
        }
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => void this.saveNow(), 10_000);
      }
    })();
    try { await this.saving; } finally { this.saving = null; }
  }

  /** Notice edits made in Excel and load them. */
  private startWatching(): void {
    if (this.watchTimer) return;
    this.watchTimer = setInterval(async () => {
      if (this.reloading || this.saving) return;
      let st: fs.Stats;
      try { st = fs.statSync(EXCEL_DB_FILE); } catch { return; }
      if (st.mtimeMs <= this.ourLastMtimeMs + 1) return;
      // Wait until the file stopped changing (Excel writes in steps).
      if (Date.now() - st.mtimeMs < 2000) return;
      this.reloading = true;
      try {
        if (this.dirty) console.warn("[storage] Excel file changed on disk while unsaved portal changes were pending — the file wins");
        if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
        this.dirty = false;
        await this.loadExcel();
        this.scheduleViews();
        console.log("[storage] reloaded workbook after it was edited outside the portal");
      } catch (err: any) {
        this.lastSaveError = `reload failed: ${err?.message || err}`;
        this.ourLastMtimeMs = st.mtimeMs; // don't loop on a broken file
        console.error("[storage]", this.lastSaveError);
      } finally {
        this.reloading = false;
      }
    }, 3000);
    this.watchTimer.unref();
  }

  /** Reload the workbook on request (Settings → "Reload from Excel"). */
  async reloadFromExcel(): Promise<void> {
    if (this.activeMode !== "excel") throw new Error("Not in Excel mode");
    await this.loadExcel();
    this.dirty = false;
    this.scheduleViews();
  }

  // ----------------------------------------------------------- views ------

  scheduleViews(delayMs = 4000): void {
    if (!this.viewWriter) return;
    if (this.viewTimer) clearTimeout(this.viewTimer);
    this.viewTimer = setTimeout(async () => {
      try {
        await this.viewWriter!();
        this.viewsLastWrittenAt = new Date().toISOString();
        this.viewsLastError = null;
      } catch (err: any) {
        this.viewsLastError = err?.message || String(err);
        if (["EBUSY", "EPERM", "EACCES"].includes(err?.code)) this.scheduleViews(15_000);
      }
    }, delayMs);
    this.viewTimer.unref?.();
  }

  // --------------------------------------------------------- switching ----

  /**
   * Save the current data to a snapshot workbook and select `mode` for the
   * next start. The new database imports the snapshot if it is empty.
   */
  async prepareSwitch(mode: StorageMode): Promise<{ snapshotRows: number }> {
    if (mode === "server" && !process.env.DATABASE_URL) {
      throw new Error("Set DATABASE_URL in .env before switching to a server database.");
    }
    const r = await exportDatabaseToWorkbook(this.pool as any, SWITCH_SNAPSHOT_FILE);
    if (mode === "excel") {
      // Excel mode reads its own file; make sure it holds the current data.
      fs.copyFileSync(SWITCH_SNAPSHOT_FILE, EXCEL_DB_FILE);
      const ov = SWITCH_SNAPSHOT_FILE.replace(/\.xlsx$/, ".overflow.json");
      const target = EXCEL_DB_FILE.replace(/\.xlsx$/, ".overflow.json");
      if (fs.existsSync(ov)) fs.copyFileSync(ov, target);
      else if (fs.existsSync(target)) fs.unlinkSync(target);
    }
    writeStoredSettings({ mode, importSnapshotOnBoot: mode !== "excel" });
    return { snapshotRows: r.rows };
  }

  async shutdown(): Promise<void> {
    if (this.activeMode === "excel" && this.dirty) {
      try { await this.saveNow(); } catch { /* best effort */ }
    }
    if (this.activeMode !== "excel" && this.mirrorTimer && process.env.EXCEL_MIRROR !== "false") {
      clearTimeout(this.mirrorTimer); this.mirrorTimer = null;
      try { await exportDatabaseToWorkbook(this.pool as any, EXCEL_DB_FILE); } catch { /* best effort */ }
    }
    if (this.watchTimer) clearInterval(this.watchTimer);
  }

  // ------------------------------------------------------------ status ----

  private locationLabel(): string {
    switch (this.engine) {
      case "embedded-postgres-memory":
        return `Excel workbook ${EXCEL_DB_FILE}`;
      case "embedded-postgres-disk":
        return `Local database folder ${LOCAL_DB_DIR}`;
      case "postgres-local":
        return `Local Postgres ${redactUrl(process.env.LOCAL_DATABASE_URL || "")}`;
      default:
        return `Server Postgres ${this.hostLabel || redactUrl(process.env.DATABASE_URL || "")}`;
    }
  }

  async status(): Promise<StorageStatus> {
    let healthy = false;
    try { await this.pool.query("SELECT 1"); healthy = true; } catch (err: any) { this.lastError = err?.message || String(err); }
    let size: number | null = null;
    try { size = fs.statSync(EXCEL_DB_FILE).size; } catch { /* none yet */ }
    const { SALES_LEADS_FILE, APPLICANTS_FILE } = await import("./storageConfig");
    return {
      mode: this.activeMode,
      requestedMode: this.resolved.mode,
      modeSource: this.resolved.source,
      fellBack: this.fellBack,
      fallbackReason: this.fallbackReason,
      engine: this.engine,
      location: this.locationLabel(),
      host: this.hostLabel,
      healthy,
      lastError: healthy ? null : this.lastError,
      excel: this.activeMode === "excel"
        ? {
            file: EXCEL_DB_FILE,
            lastSavedAt: this.lastSavedAt,
            lastLoadedAt: this.lastLoadedAt,
            pendingChanges: this.dirty,
            locked: this.locked,
            lastSaveError: this.lastSaveError,
            sizeBytes: size,
          }
        : null,
      views: { salesLeadsFile: SALES_LEADS_FILE, applicantsFile: APPLICANTS_FILE, lastWrittenAt: this.viewsLastWrittenAt, lastError: this.viewsLastError },
      excelMirror: this.activeMode === "excel" ? null : {
        file: EXCEL_DB_FILE, enabled: process.env.EXCEL_MIRROR !== "false", lastWrittenAt: this.lastMirrorAt, lastError: this.lastMirrorError,
      },
      restoredFromFallback: this.restoredFromFallback,
      dataDir: DATA_DIR,
      startedAt: this.startedAt,
    };
  }
}

export const storage = new StorageManager();
