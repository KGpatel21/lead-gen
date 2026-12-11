/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Which database the portal uses. Three modes:
 *
 *   excel  — (default) everything lives in an Excel workbook inside the repo:
 *            data/outbound-db.xlsx, one sheet per table. An embedded
 *            Postgres engine (PGlite, in memory) runs the queries; every
 *            change is written back to the workbook a moment later.
 *   local  — a database on this computer. By default an embedded Postgres
 *            stored in data/local-db/ (nothing to install). Set
 *            LOCAL_DATABASE_URL to use a Postgres you installed yourself.
 *   server — a Postgres on a server, via DATABASE_URL.
 *
 * Mode is picked from (first match): STORAGE_MODE env → data/storage.json
 * (written by the Settings screen) → "server" if DATABASE_URL is set and the
 * process runs in Docker (keeps existing deployments unchanged) → "excel".
 */

import fs from "fs";
import path from "path";

export type StorageMode = "excel" | "local" | "server";
export const STORAGE_MODES: StorageMode[] = ["excel", "local", "server"];

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), "data"));
export const STORAGE_FILE = path.join(DATA_DIR, "storage.json");
export const EXCEL_DB_FILE = path.resolve(process.env.EXCEL_DB_FILE || path.join(DATA_DIR, "outbound-db.xlsx"));
export const LOCAL_DB_DIR = path.resolve(process.env.LOCAL_DB_DIR || path.join(DATA_DIR, "local-db"));
export const SALES_LEADS_FILE = path.join(DATA_DIR, "sales-leads.xlsx");
export const APPLICANTS_FILE = path.join(DATA_DIR, "job-applicants.xlsx");
/** Snapshot written when switching modes; the next mode imports it on first boot. */
export const SWITCH_SNAPSHOT_FILE = path.join(DATA_DIR, "switch-snapshot.xlsx");

export interface StoredStorageSettings {
  mode?: StorageMode;
  /** Import SWITCH_SNAPSHOT_FILE into the new database on next boot if it is empty. */
  importSnapshotOnBoot?: boolean;
  /** If the server database is unreachable at boot, run on Excel instead. */
  fallbackToExcel?: boolean;
  /** Set while running on Excel because the chosen database was down. */
  fallbackActive?: boolean;
  fallbackFrom?: StorageMode;
  fallbackStartedAt?: string;
  updatedAt?: string;
}

export function readStoredSettings(): StoredStorageSettings {
  try {
    return JSON.parse(fs.readFileSync(STORAGE_FILE, "utf8"));
  } catch {
    return {};
  }
}

export function writeStoredSettings(next: StoredStorageSettings): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const merged = { ...readStoredSettings(), ...next, updatedAt: new Date().toISOString() };
  const tmp = `${STORAGE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
  fs.renameSync(tmp, STORAGE_FILE);
}

function inDocker(): boolean {
  return process.env.RUNNING_IN_DOCKER === "true" || fs.existsSync("/.dockerenv");
}

export interface ResolvedStorage {
  mode: StorageMode;
  source: "env" | "settings-file" | "docker-default" | "default";
  fallbackToExcel: boolean;
}

export function resolveStorageMode(): ResolvedStorage {
  const env = (process.env.STORAGE_MODE || "").trim().toLowerCase();
  const stored = readStoredSettings();
  const fallbackToExcel =
    process.env.STORAGE_FALLBACK_TO_EXCEL !== undefined
      ? process.env.STORAGE_FALLBACK_TO_EXCEL === "true"
      : stored.fallbackToExcel ?? true;
  if (env) {
    if (!STORAGE_MODES.includes(env as StorageMode)) {
      throw new Error(`[storage] STORAGE_MODE must be one of ${STORAGE_MODES.join(", ")}; got "${env}"`);
    }
    return { mode: env as StorageMode, source: "env", fallbackToExcel };
  }
  if (stored.mode && STORAGE_MODES.includes(stored.mode)) {
    return { mode: stored.mode, source: "settings-file", fallbackToExcel };
  }
  if (process.env.DATABASE_URL && inDocker()) return { mode: "server", source: "docker-default", fallbackToExcel };
  return { mode: "excel", source: "default", fallbackToExcel };
}

/** Hide the password in a Postgres URL. */
export function redactUrl(url: string): string {
  return url.replace(/:\/\/([^:/@]+):[^@]+@/, "://$1:***@");
}
