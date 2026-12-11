/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Storage (which database is active, Excel save/reload, switching modes),
 * the two lead workbooks, and job-applicant import.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.middleware";
import { storage } from "../db/storage/storageManager";
import { STORAGE_MODES, StorageMode, SALES_LEADS_FILE, APPLICANTS_FILE } from "../db/storage/storageConfig";
import { exportDatabaseToWorkbook, tableCounts } from "../db/storage/excelStore";
import { pool } from "../db/pool";
import { writeLeadWorkbooks } from "../services/leadWorkbooks.service";
import { getApplicantSettings, saveApplicantSettings, syncApplicants } from "../services/applicants.service";
import { logAudit } from "../services/db.service";

const MODE_LABEL: Record<StorageMode, string> = {
  excel: "Excel workbook in the repo",
  local: "Local database on this computer",
  server: "Database on a server",
};

export class StorageController {
  public static async status(req: AuthenticatedRequest, res: Response): Promise<void> {
    const status = await storage.status();
    const counts = req.query.counts === "1" ? await tableCounts(pool as any).catch(() => null) : undefined;
    res.json({
      success: true,
      storage: { ...status, label: MODE_LABEL[status.mode] },
      modes: STORAGE_MODES.map((m) => ({
        mode: m,
        label: MODE_LABEL[m],
        available: m !== "server" || !!process.env.DATABASE_URL,
        note: m === "server" && !process.env.DATABASE_URL ? "Set DATABASE_URL in .env first" : undefined,
      })),
      counts,
    });
  }

  /** Excel mode: write the workbook now. */
  public static async save(_req: AuthenticatedRequest, res: Response): Promise<void> {
    if (storage.mode !== "excel") {
      res.status(400).json({ success: false, error: "Saving to Excel only applies in Excel mode." });
      return;
    }
    await storage.saveNow(true);
    const s = await storage.status();
    if (s.excel?.lastSaveError) {
      res.status(409).json({ success: false, error: s.excel.locked ? "The Excel file is open in another program. Close it and try again." : s.excel.lastSaveError });
      return;
    }
    res.json({ success: true, savedAt: s.excel?.lastSavedAt });
  }

  /** Excel mode: re-read the workbook (after editing it in Excel). */
  public static async reload(_req: AuthenticatedRequest, res: Response): Promise<void> {
    await storage.reloadFromExcel();
    res.json({ success: true });
  }

  /**
   * Choose the database for the next start. Current data is copied over:
   * a snapshot workbook is written now and imported by the new database.
   * With restart=true the process exits so the start script relaunches it.
   */
  public static async switchMode(req: AuthenticatedRequest, res: Response): Promise<void> {
    const mode = String(req.body?.mode || "") as StorageMode;
    if (!STORAGE_MODES.includes(mode)) {
      res.status(400).json({ success: false, error: `mode must be one of ${STORAGE_MODES.join(", ")}` });
      return;
    }
    if (process.env.STORAGE_MODE) {
      res.status(409).json({ success: false, error: `STORAGE_MODE=${process.env.STORAGE_MODE} is set in the environment (.env); change it there instead.` });
      return;
    }
    const { snapshotRows } = await storage.prepareSwitch(mode);
    await logAudit(`Storage switched to ${mode} (takes effect on restart)`, "SECURITY", {
      userId: req.user?.id, userEmail: req.user?.email, ipAddress: req.ip, details: `${snapshotRows} rows carried over`,
    });
    const restart = req.body?.restart === true;
    res.json({
      success: true,
      nextMode: mode,
      carriedRows: snapshotRows,
      restarting: restart,
      message: restart
        ? "Restarting the backend now. If you did not start it with start-local, start it again."
        : "Restart the backend to use the new database.",
    });
    // Emit (not kill): on Windows process.kill(SIGTERM) ends the process
    // without running the graceful shutdown that flushes the Excel file.
    if (restart) setTimeout(() => process.emit("SIGTERM" as any), 500);
  }

  /** Download one of the workbooks. */
  public static async download(req: AuthenticatedRequest, res: Response): Promise<void> {
    const which = req.params.which;
    if (which === "database") {
      // Fresh export of the whole database, whatever the storage mode.
      // Temp name must not start with "." — Express refuses to serve dotfiles
      // and, with a callback, would leave the request hanging.
      const tmp = path.join(os.tmpdir(), `outbound-db-export-${process.pid}-${Date.now()}.xlsx`);
      await exportDatabaseToWorkbook(pool as any, tmp);
      res.download(tmp, "outbound-db.xlsx", (err) => {
        fs.unlink(tmp, () => {});
        fs.unlink(tmp.replace(/\.xlsx$/, ".overflow.json"), () => {});
        if (err && !res.headersSent) res.status(500).json({ success: false, error: err.message });
      });
      return;
    }
    const file = which === "sales-leads" ? SALES_LEADS_FILE : which === "job-applicants" ? APPLICANTS_FILE : null;
    if (!file) { res.status(404).json({ success: false, error: "Unknown file" }); return; }
    await writeLeadWorkbooks().catch(() => { /* file may be open; serve last copy */ });
    if (!fs.existsSync(file)) { res.status(404).json({ success: false, error: "Not created yet" }); return; }
    res.download(file, path.basename(file), (err) => {
      if (err && !res.headersSent) res.status(500).json({ success: false, error: err.message });
    });
  }

  // ------------------------------------------------------- applicants ----

  public static async getApplicantSettings(_req: AuthenticatedRequest, res: Response): Promise<void> {
    const s = getApplicantSettings();
    res.json({
      success: true,
      settings: { ...s, sheetUrl: s.sheetUrl ? s.sheetUrl.replace(/([?&]key=)[^&]+/, "$1•••") : null, fromEnv: !!process.env.APPLICANTS_SHEET_URL },
    });
  }

  public static async saveApplicantSettings(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { sheetUrl, campaignName, autoSyncMinutes } = req.body || {};
    if (sheetUrl !== undefined && sheetUrl !== null && sheetUrl !== "") {
      try {
        const u = new URL(String(sheetUrl));
        if (u.protocol !== "https:") throw new Error("https only");
      } catch {
        res.status(400).json({ success: false, error: "sheetUrl must be an https:// link" });
        return;
      }
    }
    const s = saveApplicantSettings({
      ...(sheetUrl !== undefined ? { sheetUrl: sheetUrl ? String(sheetUrl).trim() : null } : {}),
      ...(campaignName ? { campaignName: String(campaignName).trim().slice(0, 120) } : {}),
      ...(autoSyncMinutes !== undefined ? { autoSyncMinutes: Math.max(0, Math.min(1440, Number(autoSyncMinutes) || 0)) } : {}),
      workspaceId: req.workspaceId!,
    });
    res.json({ success: true, settings: { ...s, sheetUrl: s.sheetUrl ? s.sheetUrl.replace(/([?&]key=)[^&]+/, "$1•••") : null } });
  }

  public static async syncApplicants(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const csvText = typeof req.body?.csvText === "string" && req.body.csvText.trim() ? req.body.csvText : undefined;
      const r = await syncApplicants(req.workspaceId!, { csvText });
      storage.scheduleViews(200);
      res.json({ success: true, ...r });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || String(err) });
    }
  }
}
