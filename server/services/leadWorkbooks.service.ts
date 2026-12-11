/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Two easy-to-read workbooks kept up to date in data/ (every storage mode):
 *
 *   sales-leads.xlsx     the prospects you pitch: who they are, whether we
 *                        emailed them, whether they replied, CRM stage — plus
 *                        a sheet of every business the lead finder found.
 *   job-applicants.xlsx  people who applied to your hiring post (imported
 *                        from the website's Google Sheet), and whether we
 *                        emailed them / they replied.
 *
 * These are views: the portal rewrites them a few seconds after any change.
 * Make edits in the portal (or in outbound-db.xlsx in Excel mode).
 */

import fs from "fs";
import path from "path";
import ExcelJS from "exceljs";
import { pool } from "../db/pool";
import { SALES_LEADS_FILE, APPLICANTS_FILE } from "../db/storage/storageConfig";

export const APPLICANT_PLATFORM = "job-application";

const LEAD_ACTIVITY_SQL = `
  SELECT l.id, c.name AS campaign, l.email, l.first_name, l.last_name, l.company, l.website, l.phone,
         l.industry, l.status, l.crm_stage, l.platform, l.description_meta, l.personalized_line, l.created_at,
         COALESCE(e.sent, 0)       AS emails_sent,
         e.last_sent_at,
         COALESCE(r.replies, 0)    AS replies,
         r.last_reply_at,
         r.last_reply_category
    FROM leads l
    LEFT JOIN campaigns c ON c.id = l.campaign_id
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS sent, MAX(x.sent_at) AS last_sent_at FROM (
        SELECT em.sent_at FROM emails em WHERE em.lead_id = l.id AND em.sent_at IS NOT NULL
        UNION ALL
        SELECT ob.sent_at FROM outbox ob
         WHERE ob.status = 'sent' AND (ob.lead_id = l.id OR (ob.lead_id IS NULL AND LOWER(ob.to_email) = LOWER(l.email)))
      ) x
    ) e ON TRUE
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS replies, MAX(rp.received_at) AS last_reply_at,
             (ARRAY_AGG(rp.category ORDER BY rp.received_at DESC))[1] AS last_reply_category
        FROM replies rp
       WHERE rp.deleted_at IS NULL AND (rp.lead_id = l.id OR LOWER(rp.from_email) = LOWER(l.email))
    ) r ON TRUE
   WHERE %WHERE%
   ORDER BY l.created_at DESC`;

function styleHeader(ws: ExcelJS.Worksheet) {
  const row = ws.getRow(1);
  row.font = { bold: true, color: { argb: "FFFFFFFF" } };
  row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF4F46E5" } };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
}

async function writeAtomic(wb: ExcelJS.Workbook, file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.writing-${process.pid}.xlsx`;
  await wb.xlsx.writeFile(tmp);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err; // EBUSY when open in Excel → caller retries later
  }
}

const yesNo = (n: number) => (n > 0 ? "Yes" : "No");

/** Parse the extra applicant fields stored in description_meta (JSON). */
function applicantMeta(raw: unknown): Record<string, string> {
  try { return typeof raw === "string" ? JSON.parse(raw) : {}; } catch { return {}; }
}

export async function writeSalesLeadsWorkbook(): Promise<void> {
  const leads = await pool.query(LEAD_ACTIVITY_SQL.replace("%WHERE%", "COALESCE(l.platform, '') <> $1"), [APPLICANT_PLATFORM]);
  const businesses = await pool.query(
    `SELECT b.name, b.business_category, b.address, b.phone, b.website, b.google_rating, b.google_reviews_count,
            b.source_query, p.extracted_emails, p.extracted_industry, b.created_at
       FROM businesses b LEFT JOIN business_profiles p ON p.business_id = b.id
      ORDER BY b.created_at DESC`
  );
  const wb = new ExcelJS.Workbook();
  wb.creator = "Outbound.AI portal";
  const ws = wb.addWorksheet("Sales leads");
  ws.columns = [
    { header: "Campaign", key: "campaign", width: 26 },
    { header: "Email", key: "email", width: 30 },
    { header: "First name", key: "first", width: 14 },
    { header: "Last name", key: "last", width: 14 },
    { header: "Company", key: "company", width: 24 },
    { header: "Website", key: "website", width: 28 },
    { header: "Phone", key: "phone", width: 16 },
    { header: "Industry", key: "industry", width: 16 },
    { header: "Status", key: "status", width: 12 },
    { header: "CRM stage", key: "crm", width: 14 },
    { header: "Emails sent", key: "sent", width: 11 },
    { header: "Last email sent", key: "lastSent", width: 19, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Replied?", key: "replied", width: 9 },
    { header: "Last reply", key: "lastReply", width: 19, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Reply type", key: "replyType", width: 16 },
    { header: "Added", key: "added", width: 19, style: { numFmt: "yyyy-mm-dd hh:mm" } },
  ];
  for (const r of leads.rows) {
    ws.addRow({
      campaign: r.campaign, email: r.email, first: r.first_name, last: r.last_name, company: r.company,
      website: r.website, phone: r.phone, industry: r.industry, status: r.status, crm: r.crm_stage,
      sent: Number(r.emails_sent), lastSent: r.last_sent_at, replied: yesNo(Number(r.replies)),
      lastReply: r.last_reply_at, replyType: r.last_reply_category, added: r.created_at,
    });
  }
  styleHeader(ws);
  const bs = wb.addWorksheet("Businesses found");
  bs.columns = [
    { header: "Business", key: "name", width: 30 },
    { header: "Category", key: "cat", width: 18 },
    { header: "Emails found", key: "emails", width: 34 },
    { header: "Phone", key: "phone", width: 16 },
    { header: "Website", key: "website", width: 30 },
    { header: "Address", key: "address", width: 36 },
    { header: "Rating", key: "rating", width: 8 },
    { header: "Reviews", key: "reviews", width: 9 },
    { header: "Industry", key: "industry", width: 16 },
    { header: "Search", key: "query", width: 22 },
    { header: "Found", key: "found", width: 19, style: { numFmt: "yyyy-mm-dd hh:mm" } },
  ];
  for (const b of businesses.rows) {
    const emails = Array.isArray(b.extracted_emails) ? b.extracted_emails.join(", ") : b.extracted_emails ? String(b.extracted_emails) : "";
    bs.addRow({
      name: b.name, cat: b.business_category, emails, phone: b.phone, website: b.website, address: b.address,
      rating: b.google_rating, reviews: b.google_reviews_count, industry: b.extracted_industry, query: b.source_query, found: b.created_at,
    });
  }
  styleHeader(bs);
  await writeAtomic(wb, SALES_LEADS_FILE);
}

export async function writeApplicantsWorkbook(): Promise<void> {
  const rows = await pool.query(LEAD_ACTIVITY_SQL.replace("%WHERE%", "l.platform = $1"), [APPLICANT_PLATFORM]);
  const wb = new ExcelJS.Workbook();
  wb.creator = "Outbound.AI portal";
  const ws = wb.addWorksheet("Job applicants");
  ws.columns = [
    { header: "Applied", key: "applied", width: 19, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Name", key: "name", width: 24 },
    { header: "Email", key: "email", width: 30 },
    { header: "Role", key: "role", width: 22 },
    { header: "Experience", key: "exp", width: 16 },
    { header: "Resume link", key: "resume", width: 34 },
    { header: "Their message", key: "message", width: 40 },
    { header: "Campaign", key: "campaign", width: 26 },
    { header: "CRM stage", key: "crm", width: 14 },
    { header: "Emails sent", key: "sent", width: 11 },
    { header: "Last email sent", key: "lastSent", width: 19, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Replied?", key: "replied", width: 9 },
    { header: "Last reply", key: "lastReply", width: 19, style: { numFmt: "yyyy-mm-dd hh:mm" } },
  ];
  for (const r of rows.rows) {
    const m = applicantMeta(r.description_meta);
    ws.addRow({
      applied: m.appliedAt ? new Date(m.appliedAt) : r.created_at,
      name: [r.first_name, r.last_name].filter(Boolean).join(" "), email: r.email, role: m.role || r.company,
      exp: m.experience, resume: m.resume, message: m.message, campaign: r.campaign, crm: r.crm_stage,
      sent: Number(r.emails_sent), lastSent: r.last_sent_at, replied: yesNo(Number(r.replies)), lastReply: r.last_reply_at,
    });
  }
  styleHeader(ws);
  await writeAtomic(wb, APPLICANTS_FILE);
}

export async function writeLeadWorkbooks(): Promise<void> {
  // Write both; report the first failure (e.g. file open in Excel).
  const results = await Promise.allSettled([writeSalesLeadsWorkbook(), writeApplicantsWorkbook()]);
  const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
  if (failed) throw failed.reason;
}
