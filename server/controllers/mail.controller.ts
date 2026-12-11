/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Mail operations for running outreach by chat (Claude via MCP) or the UI:
 * read the inbox, reply now or later, send one-off emails, manage the outbox.
 */

import { Response } from "express";
import { AuthenticatedRequest } from "../middleware/auth.middleware";
import { pool } from "../db/pool";
import { outboxService } from "../services/outbox.service";
import { logAudit } from "../services/db.service";

const fail = (res: Response, err: any) =>
  res.status(err?.status || 400).json({ success: false, error: err?.message || String(err) });

function inboxRow(r: any, full: boolean) {
  const body = String(r.body_text || "");
  return {
    id: r.id,
    from: r.from_email,
    subject: r.subject,
    receivedAt: r.received_at,
    isRead: !!r.is_read,
    category: r.category || r.sentiment || null,
    summary: r.classification_summary || null,
    mailbox: r.mailbox_email || null,
    campaign: r.campaign_name || null,
    lead: r.lead_id ? { id: r.lead_id, name: [r.first_name, r.last_name].filter(Boolean).join(" ") || null, company: r.company || null } : null,
    body: full ? body : body.length > 1500 ? `${body.slice(0, 1500)}…` : body,
    ...(full ? { bodyHtml: r.body_html || null } : {}),
    response: r.obx_id
      ? { outboxId: r.obx_id, status: r.obx_status, sendAt: r.obx_send_at, sentAt: r.obx_sent_at, error: r.obx_error }
      : null,
  };
}

const INBOX_SQL = `
  SELECT r.*, c.name AS campaign_name, l.first_name, l.last_name, l.company, a.email AS mailbox_email,
         o.id AS obx_id, o.status AS obx_status, o.send_at AS obx_send_at, o.sent_at AS obx_sent_at, o.error AS obx_error
    FROM replies r
    LEFT JOIN campaigns c ON c.id = r.campaign_id
    LEFT JOIN leads l ON l.id = r.lead_id
    LEFT JOIN email_accounts a ON a.id = r.email_account_id
    LEFT JOIN LATERAL (
      SELECT * FROM outbox ob WHERE ob.reply_id = r.id AND ob.status <> 'cancelled'
       ORDER BY ob.created_at DESC LIMIT 1
    ) o ON TRUE
   WHERE r.workspace_id = $1 AND r.deleted_at IS NULL`;

export class MailController {
  /** GET /mail/inbox?unanswered=1&unread=1&since=ISO&search=text&limit=50 */
  public static async inbox(req: AuthenticatedRequest, res: Response): Promise<void> {
    const vals: unknown[] = [req.workspaceId];
    const conds: string[] = [];
    // Unanswered = no reply sent or scheduled (a failed attempt still counts as unanswered).
    if (req.query.unanswered === "1") conds.push("(o.id IS NULL OR o.status = 'failed')");
    if (req.query.unread === "1") conds.push("COALESCE(r.is_read, FALSE) = FALSE");
    if (req.query.since) {
      const d = new Date(String(req.query.since));
      if (!isNaN(d.getTime())) { vals.push(d.toISOString()); conds.push(`r.received_at >= $${vals.length}`); }
    }
    if (req.query.search) {
      vals.push(`%${String(req.query.search).toLowerCase()}%`);
      conds.push(`(LOWER(r.from_email) LIKE $${vals.length} OR LOWER(r.subject) LIKE $${vals.length} OR LOWER(r.body_text) LIKE $${vals.length})`);
    }
    // Hide mail we sent to ourselves / from our own mailboxes.
    conds.push("LOWER(r.from_email) NOT IN (SELECT LOWER(email) FROM email_accounts WHERE workspace_id = $1)");
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    vals.push(limit);
    const r = await pool.query(
      `${INBOX_SQL} ${conds.length ? `AND ${conds.join(" AND ")}` : ""} ORDER BY r.received_at DESC LIMIT $${vals.length}`,
      vals
    );
    res.json({ success: true, count: r.rows.length, messages: r.rows.map((x) => inboxRow(x, false)) });
  }

  /** GET /mail/inbox/:id — the full message. */
  public static async message(req: AuthenticatedRequest, res: Response): Promise<void> {
    const r = await pool.query(`${INBOX_SQL} AND r.id = $2`, [req.workspaceId, req.params.id]);
    if (!r.rows[0]) { res.status(404).json({ success: false, error: "Message not found." }); return; }
    res.json({ success: true, message: inboxRow(r.rows[0], true) });
  }

  /** POST /replies/:id/send {messageText, sendAt?, accountId?, subject?} — real send (was a stub). */
  public static async reply(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const item = await outboxService.queueReply(req.workspaceId!, {
        replyId: req.params.id,
        messageText: req.body?.messageText,
        sendAt: req.body?.sendAt,
        accountId: req.body?.accountId,
        subject: req.body?.subject,
        createdBy: req.user?.email,
      });
      await logAudit(`Reply to ${item.toEmail} ${item.status === "sent" ? "sent" : item.status === "scheduled" ? `scheduled for ${item.sendAt}` : item.status}`, "REPLY", {
        userId: req.user?.id, userEmail: req.user?.email, details: item.id,
      });
      res.status(item.status === "failed" ? 502 : 200).json({ success: item.status !== "failed", item, ...(item.status === "failed" ? { error: item.error } : {}) });
    } catch (err) { fail(res, err); }
  }

  /** POST /mail/replies/bulk {items:[{replyId, messageText, sendAt?}]} */
  public static async replyBulk(req: AuthenticatedRequest, res: Response): Promise<void> {
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 200) : [];
    if (!items.length) { res.status(400).json({ success: false, error: "items[] required" }); return; }
    const results = [];
    for (const it of items) {
      try {
        const item = await outboxService.queueReply(req.workspaceId!, { ...it, createdBy: req.user?.email });
        results.push({ replyId: it.replyId, ok: item.status !== "failed", status: item.status, sendAt: item.sendAt, outboxId: item.id, error: item.error });
      } catch (err: any) {
        results.push({ replyId: it.replyId, ok: false, error: err?.message });
      }
    }
    res.json({ success: true, results, sent: results.filter((r) => r.status === "sent").length, scheduled: results.filter((r) => r.status === "scheduled").length, failed: results.filter((r) => !r.ok).length });
  }

  /** POST /mail/send {to, subject, messageText, sendAt?, accountId?, fromEmail?, leadId?} */
  public static async send(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const item = await outboxService.queueDirect(req.workspaceId!, { ...req.body, createdBy: req.user?.email });
      res.status(item.status === "failed" ? 502 : 200).json({ success: item.status !== "failed", item, ...(item.status === "failed" ? { error: item.error } : {}) });
    } catch (err) { fail(res, err); }
  }

  /** POST /mail/send-bulk {items:[{to, subject, messageText, sendAt?}]} */
  public static async sendBulk(req: AuthenticatedRequest, res: Response): Promise<void> {
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 200) : [];
    if (!items.length) { res.status(400).json({ success: false, error: "items[] required" }); return; }
    const results = [];
    for (const it of items) {
      try {
        const item = await outboxService.queueDirect(req.workspaceId!, { ...it, createdBy: req.user?.email });
        results.push({ to: item.toEmail, ok: item.status !== "failed", status: item.status, sendAt: item.sendAt, outboxId: item.id, error: item.error });
      } catch (err: any) {
        results.push({ to: it?.to, ok: false, error: err?.message });
      }
    }
    res.json({ success: true, results, sent: results.filter((r) => r.status === "sent").length, scheduled: results.filter((r) => r.status === "scheduled").length, failed: results.filter((r) => !r.ok).length });
  }

  /** GET /mail/outbox?status=scheduled|sent|failed|cancelled&limit= */
  public static async outbox(req: AuthenticatedRequest, res: Response): Promise<void> {
    const items = await outboxService.list(req.workspaceId!, {
      status: req.query.status ? String(req.query.status) : undefined,
      limit: Number(req.query.limit) || undefined,
    });
    res.json({ success: true, count: items.length, items });
  }

  public static async cancel(req: AuthenticatedRequest, res: Response): Promise<void> {
    const ok = await outboxService.cancel(req.workspaceId!, req.params.id);
    if (!ok) { res.status(404).json({ success: false, error: "No scheduled item with that id (already sent or cancelled?)." }); return; }
    res.json({ success: true });
  }

  /** PUT /mail/outbox/:id {sendAt?, messageText?, subject?} — only while scheduled. */
  public static async update(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const item = await outboxService.reschedule(req.workspaceId!, req.params.id, req.body || {});
      if (!item) { res.status(404).json({ success: false, error: "No scheduled item with that id." }); return; }
      res.json({ success: true, item });
    } catch (err) { fail(res, err); }
  }
}
