/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Job applicants → portal.
 *
 * Your website's careers form keeps saving applications to the "Applications"
 * tab of the Sparken Leads Google Sheet (via the existing Apps Script — this
 * code never changes that). The portal reads that tab and adds every new
 * applicant as a lead in a campaign ("Job applicants" by default), so you
 * can email them all from the portal and track who replied.
 *
 * Source URL (set in Settings → Job applicants, or APPLICANTS_SHEET_URL):
 *   • the Apps Script web-app URL with ?action=applicants&key=… (private —
 *     see docs/LOCAL_AND_VERCEL.md for the 10-line doGet to add), or
 *   • a "Publish to web → CSV" link of the Applications tab, or
 *   • a normal Google Sheets link to a sheet shared "anyone with the link".
 *
 * Expected columns (header row, any order, case-insensitive):
 *   Timestamp | Role | Name | Email | Experience | Resume Link | Message
 */

import fs from "fs";
import path from "path";
import { DATA_DIR } from "../db/storage/storageConfig";
import { campaignRepository, leadRepository } from "../db/repositories";
import { parseCsv } from "../utils/csv";
import { logAudit } from "./db.service";
import { APPLICANT_PLATFORM } from "./leadWorkbooks.service";

const SETTINGS_FILE = path.join(DATA_DIR, "integrations.json");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ApplicantSettings {
  sheetUrl: string | null;
  campaignName: string;
  workspaceId: string | null;
  autoSyncMinutes: number;
  lastSyncAt: string | null;
  lastSyncResult: string | null;
}

function readFileSettings(): Partial<ApplicantSettings> {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")).applicants ?? {};
  } catch {
    return {};
  }
}

export function getApplicantSettings(): ApplicantSettings {
  const f = readFileSettings();
  return {
    sheetUrl: process.env.APPLICANTS_SHEET_URL?.trim() || f.sheetUrl || null,
    campaignName: f.campaignName || process.env.APPLICANTS_CAMPAIGN_NAME || "Job applicants",
    workspaceId: f.workspaceId ?? null,
    autoSyncMinutes: Number(f.autoSyncMinutes ?? process.env.APPLICANTS_SYNC_MINUTES ?? 15),
    lastSyncAt: f.lastSyncAt ?? null,
    lastSyncResult: f.lastSyncResult ?? null,
  };
}

export function saveApplicantSettings(patch: Partial<ApplicantSettings>): ApplicantSettings {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let all: any = {};
  try { all = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); } catch { /* new */ }
  all.applicants = { ...(all.applicants ?? {}), ...patch };
  const tmp = `${SETTINGS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, SETTINGS_FILE);
  return getApplicantSettings();
}

/** Turn a normal Google Sheets link into its CSV export link. */
export function toCsvUrl(url: string): string {
  const u = new URL(url);
  if (u.hostname === "docs.google.com" && /\/spreadsheets\/d\/[^/]+/.test(u.pathname) && !u.pathname.includes("/pub")) {
    const id = u.pathname.match(/\/spreadsheets\/d\/([^/]+)/)![1];
    const gid = u.searchParams.get("gid") || (u.hash.match(/gid=(\d+)/)?.[1] ?? "");
    return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid ? `&gid=${gid}` : ""}`;
  }
  return url;
}

export interface Applicant {
  appliedAt: string | null;
  role: string;
  name: string;
  email: string;
  experience: string;
  resume: string;
  message: string;
}

export function parseApplicantsCsv(csv: string): Applicant[] {
  const rows = parseCsv(csv.replace(/^﻿/, "")).filter((r) => r.some((c) => c.trim()));
  if (rows.length < 2) return [];
  const h = rows[0].map((x) => x.trim().toLowerCase());
  const col = (...names: string[]) => h.findIndex((x) => names.some((n) => x === n || x.includes(n)));
  const idx = {
    ts: col("timestamp", "date", "applied"),
    role: col("role", "position", "job"),
    name: col("name"),
    email: col("email", "e-mail"),
    exp: col("experience"),
    resume: col("resume", "cv", "linkedin"),
    msg: col("message", "note", "about"),
  };
  if (idx.email < 0) throw new Error("No 'Email' column found in the applicants sheet.");
  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim() : "");
  return rows.slice(1).map((r) => {
    const ts = get(r, idx.ts);
    const d = ts ? new Date(ts) : null;
    return {
      appliedAt: d && !isNaN(d.getTime()) ? d.toISOString() : ts || null,
      role: get(r, idx.role),
      name: get(r, idx.name),
      email: get(r, idx.email).toLowerCase(),
      experience: get(r, idx.exp),
      resume: get(r, idx.resume),
      message: get(r, idx.msg),
    };
  }).filter((a) => EMAIL_RE.test(a.email));
}

async function fetchCsv(url: string): Promise<string> {
  const res = await fetch(toCsvUrl(url), { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Sheet download failed: HTTP ${res.status}`);
  if (/^\s*</.test(text)) {
    throw new Error("The link returned a web page, not CSV. Use the Apps Script link or a 'Publish to web → CSV' link, or share the sheet 'anyone with the link'.");
  }
  if (/^\s*(blocked|unauthorized|forbidden)\s*$/i.test(text)) throw new Error(`The Apps Script refused the request: ${text.trim()}`);
  return text;
}

export interface SyncResult {
  campaignId: string;
  campaignName: string;
  found: number;
  added: number;
  alreadyThere: number;
}

/** Pull the sheet and add new applicants to the applicants campaign. */
export async function syncApplicants(workspaceId: string, opts: { csvText?: string } = {}): Promise<SyncResult> {
  const settings = getApplicantSettings();
  if (!opts.csvText && !settings.sheetUrl) {
    throw new Error("No applicants sheet configured. Add the link in Settings → Job applicants.");
  }
  const applicants = parseApplicantsCsv(opts.csvText ?? (await fetchCsv(settings.sheetUrl!)));

  const campaigns = await campaignRepository.list(workspaceId);
  let campaign = campaigns.find((c) => c.name.toLowerCase() === settings.campaignName.toLowerCase());
  if (!campaign) campaign = await campaignRepository.create({ workspaceId, name: settings.campaignName });

  const existing = new Set((await leadRepository.listByCampaign(campaign.id, workspaceId)).map((l) => l.email.toLowerCase()));
  let added = 0;
  for (const a of applicants) {
    if (existing.has(a.email)) continue;
    const [first, ...rest] = a.name.split(/\s+/).filter(Boolean);
    await leadRepository.create({
      workspaceId,
      campaignId: campaign.id,
      email: a.email,
      firstName: first,
      lastName: rest.join(" ") || undefined,
      company: a.role || undefined,
      platform: APPLICANT_PLATFORM,
      profileUrl: a.resume || undefined,
      descriptionMeta: JSON.stringify({ appliedAt: a.appliedAt, role: a.role, experience: a.experience, resume: a.resume, message: a.message }),
    });
    existing.add(a.email);
    added++;
  }
  const result: SyncResult = { campaignId: campaign.id, campaignName: campaign.name, found: applicants.length, added, alreadyThere: applicants.length - added };
  saveApplicantSettings({
    workspaceId,
    lastSyncAt: new Date().toISOString(),
    lastSyncResult: `${added} new of ${applicants.length} applicants`,
  });
  if (added) await logAudit(`Imported ${added} job applicants into '${campaign.name}'`, "LEAD", { details: campaign.id });
  return result;
}

let timer: NodeJS.Timeout | null = null;
/** Background sync every N minutes once a sheet + workspace are known. */
export function startApplicantAutoSync(): void {
  if (timer) return;
  timer = setInterval(async () => {
    const s = getApplicantSettings();
    if (!s.sheetUrl || !s.workspaceId || s.autoSyncMinutes <= 0) return;
    const due = !s.lastSyncAt || Date.now() - new Date(s.lastSyncAt).getTime() >= s.autoSyncMinutes * 60_000;
    if (!due) return;
    try {
      const r = await syncApplicants(s.workspaceId);
      if (r.added) console.log(`[applicants] auto-sync added ${r.added} applicants`);
    } catch (err: any) {
      saveApplicantSettings({ lastSyncAt: new Date().toISOString(), lastSyncResult: `error: ${err?.message || err}` });
    }
  }, 60_000);
  timer.unref();
}
