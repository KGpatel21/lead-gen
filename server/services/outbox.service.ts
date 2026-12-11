/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Outbox: personal one-off emails and replies to inbound mail, sent now or
 * at a scheduled time, from your own mailbox (Gmail, Outlook or SMTP).
 *
 *  • Replies go out from the mailbox the message arrived in, threaded
 *    (In-Reply-To / References, Gmail threadId), subject "Re: …".
 *  • No marketing shell or tracking pixel: these read like normal emails.
 *  • Suppressed (unsubscribed / bounced) addresses are never emailed.
 *  • Scheduled items live in the database, so they survive restarts; a
 *    ticker sends whatever is due every 20 seconds.
 */

import crypto from "crypto";
import { pool } from "../db/pool";
import { emailAccountRepository, type EmailAccount } from "../db/repositories";
import { getProviderFor } from "../providers/email";
import { suppressionCacheService } from "./suppressionCache.service";
import { log } from "../observability/logger";

export type OutboxStatus = "scheduled" | "sending" | "sent" | "failed" | "cancelled";

export interface OutboxItem {
  id: string;
  kind: "reply" | "direct";
  replyId: string | null;
  leadId: string | null;
  campaignId: string | null;
  accountId: string | null;
  fromEmail: string | null;
  toEmail: string;
  subject: string;
  bodyText: string;
  status: OutboxStatus;
  sendAt: string;
  sentAt: string | null;
  messageId: string | null;
  error: string | null;
  createdAt: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ATTEMPTS = 3;

function map(r: any): OutboxItem {
  const iso = (d: any) => (d ? new Date(d).toISOString() : null);
  return {
    id: r.id, kind: r.kind, replyId: r.reply_id, leadId: r.lead_id, campaignId: r.campaign_id,
    accountId: r.account_id, fromEmail: r.from_email, toEmail: r.to_email, subject: r.subject,
    bodyText: r.body_text, status: r.status, sendAt: iso(r.send_at)!, sentAt: iso(r.sent_at),
    messageId: r.message_id, error: r.error, createdAt: iso(r.created_at)!,
  };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

/** Plain, personal-looking HTML from text (paragraphs + line breaks + links). */
export function textToHtml(text: string): string {
  const paras = text.trim().split(/\n{2,}/).map((p) =>
    `<p style="margin:0 0 12px">${esc(p).replace(/\n/g, "<br>").replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</p>`
  );
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${paras.join("")}</div>`;
}

function parseWhen(sendAt?: string | null): Date {
  if (!sendAt) return new Date();
  const d = new Date(sendAt);
  if (isNaN(d.getTime())) throw new Error(`sendAt is not a valid date/time: ${sendAt}`);
  return d;
}

const SENDABLE = (a: EmailAccount) => a.isActive && !(a as any).deletedAt && a.provider !== "ses";

/** Mailbox to send from: explicit id → (for replies) the one it arrived in → a Gmail → any active. */
export async function pickSender(workspaceId: string, opts: { accountId?: string | null; preferAccountId?: string | null; fromEmail?: string | null }) {
  const accounts = (await emailAccountRepository.list(workspaceId)).filter((a) => a.isActive && !(a as any).deletedAt);
  if (opts.accountId) {
    const a = accounts.find((x) => x.id === opts.accountId);
    if (!a) throw new Error("That mailbox doesn't exist or is switched off.");
    return a;
  }
  if (opts.fromEmail) {
    const a = accounts.find((x) => x.email.toLowerCase() === opts.fromEmail!.toLowerCase());
    if (!a) throw new Error(`No active mailbox for ${opts.fromEmail}.`);
    return a;
  }
  if (opts.preferAccountId) {
    const a = accounts.find((x) => x.id === opts.preferAccountId);
    if (a && SENDABLE(a)) return a;
  }
  const gmail = accounts.find((a) => SENDABLE(a) && (a.provider === "gmail_oauth" || /@gmail\.com$|@googlemail\.com$/i.test(a.email)));
  const any = gmail ?? accounts.find(SENDABLE) ?? accounts[0];
  if (!any) throw new Error("No mailbox connected. Add your Gmail in Inboxes (Gmail app password or Connect Gmail) first.");
  return any;
}

export const outboxService = {
  /** Reply to an inbound message (now or at sendAt). */
  async queueReply(workspaceId: string, input: {
    replyId: string; messageText: string; sendAt?: string | null; accountId?: string | null; subject?: string | null; createdBy?: string | null;
  }): Promise<OutboxItem> {
    const text = String(input.messageText || "").trim();
    if (!text) throw new Error("messageText is required.");
    const r = await pool.query(
      `SELECT id, from_email, subject, campaign_id, lead_id, email_account_id, internet_message_id,
              references_header, thread_id, provider_kind
         FROM replies WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
      [input.replyId, workspaceId]
    );
    const rep = r.rows[0];
    if (!rep) throw Object.assign(new Error("Reply not found."), { status: 404 });
    const account = await pickSender(workspaceId, { accountId: input.accountId, preferAccountId: rep.email_account_id });
    const baseSubject = String(input.subject || rep.subject || "").trim() || "(no subject)";
    const subject = /^re:/i.test(baseSubject) ? baseSubject : `Re: ${baseSubject}`;
    const refs = [rep.references_header, rep.internet_message_id].filter(Boolean).join(" ").trim() || null;
    const sendAt = parseWhen(input.sendAt);
    const id = `obx-${Date.now()}-${crypto.randomUUID().split("-")[0]}`;
    const ins = await pool.query(
      `INSERT INTO outbox (id, workspace_id, kind, reply_id, lead_id, campaign_id, account_id, from_email, to_email,
                           subject, body_text, body_html, in_reply_to, references_header, thread_id, status, send_at, created_by)
       VALUES ($1,$2,'reply',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'scheduled',$15,$16) RETURNING *`,
      [id, workspaceId, rep.id, rep.lead_id, rep.campaign_id, account.id, account.email, rep.from_email, subject, text,
       textToHtml(text), rep.internet_message_id, refs, account.provider === "gmail_oauth" && rep.provider_kind === "gmail_oauth" ? rep.thread_id : null,
       sendAt.toISOString(), input.createdBy ?? null]
    );
    await pool.query("UPDATE replies SET is_read = TRUE WHERE id = $1", [rep.id]);
    const item = map(ins.rows[0]);
    if (sendAt.getTime() <= Date.now() + 1000) return (await this.sendNow(item.id)) ?? item;
    return item;
  },

  /** A new one-off email (e.g. to a job applicant or a prospect). */
  async queueDirect(workspaceId: string, input: {
    to: string; subject: string; messageText: string; sendAt?: string | null; accountId?: string | null; fromEmail?: string | null;
    leadId?: string | null; createdBy?: string | null;
  }): Promise<OutboxItem> {
    const to = String(input.to || "").trim().toLowerCase();
    if (!EMAIL_RE.test(to)) throw new Error("A valid 'to' email is required.");
    const text = String(input.messageText || "").trim();
    const subject = String(input.subject || "").trim();
    if (!text || !subject) throw new Error("subject and messageText are required.");
    let leadId = input.leadId ?? null;
    let campaignId: string | null = null;
    const lead = await pool.query(
      leadId
        ? "SELECT id, campaign_id FROM leads WHERE id = $1 AND workspace_id = $2"
        : "SELECT id, campaign_id FROM leads WHERE LOWER(email) = $1 AND workspace_id = $2 ORDER BY created_at DESC LIMIT 1",
      [leadId ?? to, workspaceId]
    );
    if (leadId && !lead.rows[0]) throw Object.assign(new Error("Lead not found."), { status: 404 });
    leadId = lead.rows[0]?.id ?? null;
    campaignId = lead.rows[0]?.campaign_id ?? null;
    const account = await pickSender(workspaceId, { accountId: input.accountId, fromEmail: input.fromEmail });
    const sendAt = parseWhen(input.sendAt);
    const id = `obx-${Date.now()}-${crypto.randomUUID().split("-")[0]}`;
    const ins = await pool.query(
      `INSERT INTO outbox (id, workspace_id, kind, lead_id, campaign_id, account_id, from_email, to_email,
                           subject, body_text, body_html, status, send_at, created_by)
       VALUES ($1,$2,'direct',$3,$4,$5,$6,$7,$8,$9,$10,'scheduled',$11,$12) RETURNING *`,
      [id, workspaceId, leadId, campaignId, account.id, account.email, to, subject, text, textToHtml(text), sendAt.toISOString(), input.createdBy ?? null]
    );
    const item = map(ins.rows[0]);
    if (sendAt.getTime() <= Date.now() + 1000) return (await this.sendNow(item.id)) ?? item;
    return item;
  },

  /** Claim and send one item (atomic claim, so the ticker and a direct call never double-send). */
  async sendNow(id: string): Promise<OutboxItem | null> {
    const claim = await pool.query(
      `UPDATE outbox SET status = 'sending', attempts = attempts + 1, updated_at = NOW()
        WHERE id = $1 AND status = 'scheduled' RETURNING *`,
      [id]
    );
    const row = claim.rows[0];
    if (!row) {
      const cur = await pool.query("SELECT * FROM outbox WHERE id = $1", [id]);
      return cur.rows[0] ? map(cur.rows[0]) : null;
    }
    const fail = async (msg: string, retry: boolean) => {
      const again = retry && row.attempts < MAX_ATTEMPTS;
      const r = await pool.query(
        `UPDATE outbox SET status = $2::varchar, error = $3,
                send_at = CASE WHEN $4::boolean THEN NOW() + INTERVAL '2 minutes' ELSE send_at END,
                updated_at = NOW() WHERE id = $1 RETURNING *`,
        [id, again ? "scheduled" : "failed", msg.slice(0, 1000), again]
      );
      return map(r.rows[0]);
    };
    if (await suppressionCacheService.isSuppressed(row.to_email, row.workspace_id).catch(() => false)) {
      return fail(`${row.to_email} is on the do-not-email list.`, false);
    }
    const account = await emailAccountRepository.findById(row.account_id, row.workspace_id);
    if (!account || !account.isActive) return fail("The sending mailbox was removed or switched off.", false);
    const headers: Record<string, string> = {};
    if (row.in_reply_to) headers["In-Reply-To"] = row.in_reply_to;
    if (row.references_header) headers["References"] = row.references_header;
    try {
      const result = await getProviderFor(account).send({
        to: row.to_email,
        subject: row.subject,
        text: row.body_text,
        html: row.body_html || textToHtml(row.body_text),
        headers,
        trackingId: row.id,
        providerHints: row.thread_id ? { gmailThreadId: row.thread_id } : undefined,
      });
      const r = await pool.query(
        `UPDATE outbox SET status = 'sent', sent_at = NOW(), message_id = $2, error = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [id, result.messageId ?? null]
      );
      if (row.lead_id) {
        await pool.query("UPDATE leads SET crm_stage = COALESCE(crm_stage, 'CONTACTED') WHERE id = $1", [row.lead_id]).catch(() => {});
      }
      log.info({ outboxId: id, to: row.to_email, kind: row.kind, from: account.email }, "outbox: sent");
      return map(r.rows[0]);
    } catch (err: any) {
      const retriable = err?.retriable !== false;
      log.warn({ outboxId: id, err: err?.message }, "outbox: send failed");
      return fail(err?.message || "send failed", retriable);
    }
  },

  async list(workspaceId: string, filter: { status?: string; replyId?: string; limit?: number } = {}): Promise<OutboxItem[]> {
    const conds = ["workspace_id = $1"];
    const vals: unknown[] = [workspaceId];
    if (filter.status) { vals.push(filter.status); conds.push(`status = $${vals.length}`); }
    if (filter.replyId) { vals.push(filter.replyId); conds.push(`reply_id = $${vals.length}`); }
    vals.push(Math.min(500, Math.max(1, filter.limit ?? 100)));
    const r = await pool.query(
      `SELECT * FROM outbox WHERE ${conds.join(" AND ")} ORDER BY COALESCE(sent_at, send_at) DESC LIMIT $${vals.length}`,
      vals
    );
    return r.rows.map(map);
  },

  async cancel(workspaceId: string, id: string): Promise<boolean> {
    const r = await pool.query(
      "UPDATE outbox SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND workspace_id = $2 AND status = 'scheduled'",
      [id, workspaceId]
    );
    return (r.rowCount ?? 0) > 0;
  },

  async reschedule(workspaceId: string, id: string, input: { sendAt?: string; messageText?: string; subject?: string }): Promise<OutboxItem | null> {
    const sets: string[] = ["updated_at = NOW()"];
    const vals: unknown[] = [id, workspaceId];
    if (input.sendAt) { vals.push(parseWhen(input.sendAt).toISOString()); sets.push(`send_at = $${vals.length}`); }
    if (input.messageText) {
      vals.push(input.messageText.trim()); sets.push(`body_text = $${vals.length}`);
      vals.push(textToHtml(input.messageText)); sets.push(`body_html = $${vals.length}`);
    }
    if (input.subject) { vals.push(input.subject.trim()); sets.push(`subject = $${vals.length}`); }
    const r = await pool.query(
      `UPDATE outbox SET ${sets.join(", ")} WHERE id = $1 AND workspace_id = $2 AND status = 'scheduled' RETURNING *`,
      vals
    );
    return r.rows[0] ? map(r.rows[0]) : null;
  },
};

let ticker: NodeJS.Timeout | null = null;
let ticking = false;
/** Send whatever is due. Items stuck in 'sending' (crash mid-send) go back to scheduled after 10 min. */
export function startOutboxTicker(): void {
  if (ticker) return;
  ticker = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      await pool.query(
        "UPDATE outbox SET status = 'scheduled' WHERE status = 'sending' AND updated_at < NOW() - INTERVAL '10 minutes'"
      );
      const due = await pool.query(
        "SELECT id FROM outbox WHERE status = 'scheduled' AND send_at <= NOW() ORDER BY send_at LIMIT 20"
      );
      for (const r of due.rows) await outboxService.sendNow(r.id);
    } catch (err: any) {
      log.warn({ err: err?.message }, "outbox: tick failed");
    } finally {
      ticking = false;
    }
  }, 20_000);
  ticker.unref();
}
