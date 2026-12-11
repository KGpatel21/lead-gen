/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Claude MCP tools for the cold-email portal.
 *
 * Every tool is a thin, typed wrapper over the portal's own REST API
 * (/api/*). Calls are made in-process over loopback with a short-lived JWT
 * for the signed-in user, so Claude gets exactly the same validation,
 * workspace isolation, audit logging and side effects as the web UI — no
 * duplicated business logic that could drift.
 *
 * Coverage: every route in server/routes/api.routes.ts is reachable — the
 * common ones as dedicated tools, and everything (including future routes)
 * through `portal_api_request` + `list_portal_endpoints`.
 */

import { z, ZodRawShape } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { config } from "../config";
import { SecurityService } from "../services/security.service";
import { userRepository } from "../db/repositories";
import { INTERNAL_CALL_SECRET } from "../middleware/rateLimiter.middleware";

export interface McpCaller {
  userId: string;
  workspaceId: string;
}

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const MAX_RESULT_CHARS = 60_000;

// ---------------------------------------------------------------------------
// Loopback bridge
// ---------------------------------------------------------------------------

export async function callPortal(
  caller: McpCaller,
  method: HttpMethod,
  path: string,
  opts: { query?: Record<string, unknown>; body?: unknown; form?: FormData } = {}
): Promise<{ status: number; data: unknown }> {
  const user = await userRepository.findById(caller.userId);
  if (!user || (user as any).deletedAt) {
    return { status: 401, data: { success: false, error: "The portal user behind this connection no longer exists." } };
  }
  // 5-minute JWT scoped to this user + workspace. Never leaves the process.
  const jwt = SecurityService.generateJwt(
    { id: user.id, email: user.email, role: user.role, workspaceId: caller.workspaceId },
    300
  );
  const url = new URL(`http://127.0.0.1:${config.port}/api${path.startsWith("/") ? path : `/${path}`}`);
  for (const [k, v] of Object.entries(opts.query || {})) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${jwt}`,
    "x-internal-call": INTERNAL_CALL_SECRET,
    "x-workspace-id": caller.workspaceId,
    accept: "application/json",
  };
  let body: any;
  if (opts.form) {
    body = opts.form;
  } else if (method !== "GET" && (method !== "DELETE" || opts.body !== undefined)) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body ?? {});
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 170_000);
  try {
    const res = await fetch(url, { method, headers, body, signal: ctrl.signal, redirect: "manual" });
    const text = await res.text();
    let data: unknown = text;
    try { data = text ? JSON.parse(text) : {}; } catch { /* keep text */ }
    return { status: res.status, data };
  } catch (err: any) {
    const msg = err?.name === "AbortError" ? "Portal call timed out after 170s." : `Portal call failed: ${err?.message || err}`;
    return { status: 504, data: { success: false, error: msg } };
  } finally {
    clearTimeout(timer);
  }
}

function toResult(status: number, data: unknown) {
  let text = typeof data === "string" ? data : JSON.stringify(data, null, 1);
  if (text.length > MAX_RESULT_CHARS) {
    text = `${text.slice(0, MAX_RESULT_CHARS)}\n… [truncated ${text.length - MAX_RESULT_CHARS} chars — narrow the query or use paging]`;
  }
  const isError = status >= 400;
  return {
    content: [{ type: "text" as const, text: isError ? `HTTP ${status}\n${text}` : text }],
    isError,
  };
}

// ---------------------------------------------------------------------------
// Declarative tool table
// ---------------------------------------------------------------------------

interface ToolDef {
  name: string;
  title: string;
  description: string;
  method: HttpMethod;
  /** Path with {param} placeholders filled from same-named arguments. */
  path: string;
  input?: ZodRawShape;
  /** If set, this argument (an object) is sent as the whole JSON body. */
  bodyArg?: string;
  readOnly?: boolean;
  destructive?: boolean;
}

const id = (what: string) => z.string().min(1).describe(`${what} id`);
const fields = (what: string) =>
  z.record(z.any()).describe(`Fields to change on the ${what} (only the keys you pass are updated).`);

const STEP = z.object({
  stepIndex: z.number().int().min(0).describe("0 = first email, 1 = first follow-up, …"),
  delayHours: z.number().min(0).optional().describe("Wait after the previous step, in hours"),
  mode: z.enum(["ai", "manual"]).optional().describe("ai = AI writes it from aiInstruction; manual = use subject/body as written"),
  subject: z.string().optional(),
  bodyText: z.string().optional(),
  bodyHtml: z.string().optional(),
  aiInstruction: z.string().optional(),
  abGroup: z.string().optional(),
  senderPoolId: z.string().optional(),
  accountId: z.string().optional(),
  isActive: z.boolean().optional(),
});

const LEAD = z.object({
  email: z.string().email(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  company: z.string().optional(),
  personalizedLine: z.string().optional(),
});

export const TOOLS: ToolDef[] = [
  // ---------------- Overview ----------------
  { name: "whoami", title: "Who am I", description: "Show the signed-in portal user.", method: "GET", path: "/auth/me", readOnly: true },
  { name: "get_dashboard", title: "Dashboard stats", description: "Headline numbers: sent, open/reply/bounce rates, active campaigns, recent replies, timeline.", method: "GET", path: "/dashboard/stats", readOnly: true },
  { name: "get_workspace_campaigns_dashboard", title: "All-campaigns dashboard", description: "Workspace-wide campaign + queue health dashboard.", method: "GET", path: "/campaigns/dashboard", readOnly: true },
  { name: "run_diagnostics", title: "Run diagnostics", description: "Counts of campaigns, mailboxes, domains, replies, leads and queue state; shows whether AI is configured.", method: "POST", path: "/testing/verify", readOnly: true },
  { name: "list_team", title: "List team", description: "List team members.", method: "GET", path: "/team", readOnly: true },
  { name: "invite_team_member", title: "Invite team member", description: "Invite a team member (admin only).", method: "POST", path: "/team/invite", input: { name: z.string(), email: z.string().email() } },

  // ---------------- Campaigns ----------------
  { name: "list_campaigns", title: "List campaigns", description: "List all campaigns with status and counters. Use this first to find a campaign id by name.", method: "GET", path: "/campaigns", readOnly: true },
  { name: "get_campaign", title: "Get campaign", description: "Campaign detail including its generated emails.", method: "GET", path: "/campaign/{id}", input: { id: id("Campaign") }, readOnly: true },
  { name: "get_campaign_dashboard", title: "Campaign dashboard", description: "Per-campaign funnel: prospects, sends, opens, clicks, replies, bounces, queue.", method: "GET", path: "/campaigns/{id}/dashboard", input: { id: id("Campaign") }, readOnly: true },
  { name: "get_campaign_stats", title: "Campaign email stats", description: "Email counts by status for a campaign.", method: "GET", path: "/campaign/{id}/stats", input: { id: id("Campaign") }, readOnly: true },
  { name: "create_campaign", title: "Create campaign", description: "Create a new DRAFT campaign. Follow with update_campaign to set templates/schedule, add leads, build the sequence, then start_campaign.", method: "POST", path: "/campaigns", input: { name: z.string().min(1) } },
  { name: "update_campaign", title: "Edit campaign", description: "Edit a campaign. Common fields: name, subjectTemplate, bodyTemplate (supports {{firstName}} {{company}} {{personalizedLine}}), scheduleDays (e.g. [1,2,3,4,5]), scheduleTimeStart/End ('09:00'), timezone, dailyLimit, status (DRAFT|RUNNING|PAUSED|COMPLETED), aiProvider, aiModel.", method: "PUT", path: "/campaigns/{id}", input: { id: id("Campaign"), fields: fields("campaign") }, bodyArg: "fields" },
  { name: "start_campaign", title: "Start / resume campaign", description: "Run a campaign: sets it RUNNING, resumes its sequence prospects and (re)queues its ready emails.", method: "POST", path: "/campaigns/{id}/resume", input: { id: id("Campaign") } },
  { name: "pause_campaign", title: "Pause campaign", description: "Pause a campaign: stops its sequence and holds its queued emails. Other campaigns keep sending.", method: "POST", path: "/campaigns/{id}/pause", input: { id: id("Campaign") } },
  { name: "cancel_campaign", title: "Cancel campaign", description: "Cancel every unsent email of the campaign and mark it COMPLETED. Cannot be undone.", method: "POST", path: "/campaign/{id}/cancel", input: { id: id("Campaign") }, destructive: true },
  { name: "send_campaign_emails", title: "Send campaign emails", description: "Queue every READY/RETRY generated email of the campaign for sending now (idempotent).", method: "POST", path: "/campaign/{id}/send", input: { id: id("Campaign") } },
  { name: "clone_campaign", title: "Clone campaign", description: "Duplicate a campaign with its sequence.", method: "POST", path: "/campaigns/{id}/clone", input: { id: id("Campaign"), name: z.string().optional() } },
  { name: "archive_campaign", title: "Archive campaign", description: "Archive a campaign.", method: "POST", path: "/campaigns/{id}/archive", input: { id: id("Campaign") } },
  { name: "unarchive_campaign", title: "Unarchive campaign", description: "Restore an archived campaign.", method: "POST", path: "/campaigns/{id}/unarchive", input: { id: id("Campaign") } },
  { name: "delete_campaign", title: "Delete campaign", description: "Delete a campaign and its leads.", method: "DELETE", path: "/campaigns/{id}", input: { id: id("Campaign") }, destructive: true },
  { name: "ai_generate_campaign_pitch", title: "AI campaign pitch", description: "Have the portal's AI draft a subject/body pitch.", method: "POST", path: "/ai/generate-campaign-pitch", input: { topic: z.string(), valueProp: z.string().optional() } },
  { name: "ai_bulk_personalize", title: "AI personalize leads", description: "AI-write a personalized line for every lead in the campaign.", method: "POST", path: "/campaigns/{id}/ai-bulk-personalize", input: { id: id("Campaign"), customizationInstruction: z.string().optional() } },
  { name: "ai_bulk_enrich_research", title: "AI research leads", description: "AI-research/enrich all pending leads of the campaign.", method: "POST", path: "/campaigns/{id}/ai-bulk-enrich-research", input: { id: id("Campaign") } },

  // Campaign resources
  { name: "get_campaign_resources", title: "Campaign resources", description: "Knowledge bases, templates, signatures and prompts attached to a campaign.", method: "GET", path: "/campaigns/{id}/resources", input: { id: id("Campaign") }, readOnly: true },
  { name: "set_campaign_knowledge_bases", title: "Attach knowledge bases", description: "Replace the knowledge bases attached to a campaign.", method: "PUT", path: "/campaigns/{id}/resources/knowledge-bases", input: { id: id("Campaign"), knowledgeBaseIds: z.array(z.string()) } },
  { name: "set_campaign_templates", title: "Attach templates", description: "Replace the email templates attached to a campaign.", method: "PUT", path: "/campaigns/{id}/resources/templates", input: { id: id("Campaign"), templates: z.array(z.object({ templateId: z.string(), stepIndex: z.number().int().optional() })) } },
  { name: "set_campaign_signatures", title: "Attach signatures", description: "Replace the signatures attached to a campaign.", method: "PUT", path: "/campaigns/{id}/resources/signatures", input: { id: id("Campaign"), signatureIds: z.array(z.string()), primarySignatureId: z.string().optional() } },
  { name: "set_campaign_prompts", title: "Attach prompts", description: "Replace the AI prompts attached to a campaign.", method: "PUT", path: "/campaigns/{id}/resources/prompts", input: { id: id("Campaign"), prompts: z.array(z.object({ promptId: z.string(), stepIndex: z.number().int().optional() })) } },

  // ---------------- Leads ----------------
  { name: "list_campaign_leads", title: "List campaign leads", description: "Leads in one campaign.", method: "GET", path: "/campaigns/{id}/leads", input: { id: id("Campaign") }, readOnly: true },
  { name: "list_all_leads", title: "List all leads", description: "Every lead in the workspace (can be large).", method: "GET", path: "/leads", readOnly: true },
  { name: "add_lead", title: "Add lead", description: "Add one lead to a campaign.", method: "POST", path: "/campaigns/{id}/leads", input: { id: id("Campaign"), email: z.string().email(), firstName: z.string().optional(), lastName: z.string().optional(), company: z.string().optional(), personalizedLine: z.string().optional() } },
  { name: "bulk_add_leads", title: "Bulk add leads", description: "Add many leads to a campaign at once.", method: "POST", path: "/campaigns/{id}/leads/bulk", input: { id: id("Campaign"), leads: z.array(LEAD).min(1) } },
  { name: "import_leads_csv", title: "Import leads CSV", description: "Import leads from CSV text (header row needs an 'email' column; optional first/last/company/personalizedLine).", method: "POST", path: "/campaigns/{id}/leads/upload", input: { id: id("Campaign"), csvText: z.string().min(1) } },
  { name: "update_lead", title: "Edit lead", description: "Edit a lead (email, firstName, lastName, company, personalizedLine, status, notes …).", method: "PUT", path: "/leads/{leadId}", input: { leadId: id("Lead"), fields: fields("lead") }, bodyArg: "fields" },
  { name: "set_lead_crm_stage", title: "Move lead in CRM", description: "Set a lead's CRM pipeline stage.", method: "PUT", path: "/leads/{leadId}/crm", input: { leadId: id("Lead"), crmStage: z.string() } },
  { name: "delete_lead", title: "Delete lead", description: "Delete a lead.", method: "DELETE", path: "/leads/{leadId}", input: { leadId: id("Lead") }, destructive: true },
  { name: "send_lead_email_now", title: "Send to lead now", description: "Send the campaign email to this lead immediately.", method: "POST", path: "/leads/{leadId}/send-now", input: { leadId: id("Lead") } },
  { name: "enrich_lead", title: "AI research lead", description: "AI research + enrich a single lead.", method: "POST", path: "/leads/{leadId}/enrich-research", input: { leadId: id("Lead") } },

  // ---------------- Sequences & prospects ----------------
  { name: "get_sequence", title: "Get sequence", description: "The email sequence steps of a campaign.", method: "GET", path: "/campaigns/{id}/sequence", input: { id: id("Campaign") }, readOnly: true },
  { name: "replace_sequence", title: "Replace sequence", description: "Replace all sequence steps of a campaign.", method: "PUT", path: "/campaigns/{id}/sequence", input: { id: id("Campaign"), steps: z.array(STEP) } },
  { name: "upsert_sequence_step", title: "Add/edit sequence step", description: "Create or update one sequence step (matched by stepIndex + abGroup).", method: "POST", path: "/campaigns/{id}/sequence/steps", input: { id: id("Campaign"), ...STEP.shape } },
  { name: "delete_sequence_step", title: "Delete sequence step", description: "Delete one sequence step.", method: "DELETE", path: "/campaigns/{id}/sequence/steps/{stepId}", input: { id: id("Campaign"), stepId: id("Step") }, destructive: true },
  { name: "list_prospects", title: "List prospects", description: "Leads enrolled in the campaign's sequence with their current step/status.", method: "GET", path: "/campaigns/{id}/prospects", input: { id: id("Campaign") }, readOnly: true },
  { name: "enroll_leads", title: "Enroll leads", description: "Enroll leads into the campaign sequence (omit leadIds to enroll all campaign leads).", method: "POST", path: "/campaigns/{id}/prospects/enroll", input: { id: id("Campaign"), leadIds: z.array(z.string()).optional() } },
  { name: "skip_prospect", title: "Skip prospect", description: "Stop the sequence for one prospect.", method: "POST", path: "/campaigns/prospects/{prospectId}/skip", input: { prospectId: id("Prospect") } },
  { name: "force_next_step", title: "Force next step", description: "Send the prospect's next sequence step now.", method: "POST", path: "/campaigns/prospects/{prospectId}/force-next", input: { prospectId: id("Prospect") } },
  { name: "preview_next_step", title: "Preview next step", description: "Preview the next email a prospect will get.", method: "GET", path: "/campaigns/prospects/{prospectId}/preview-next", input: { prospectId: id("Prospect") }, readOnly: true },
  { name: "cancel_queued_email", title: "Cancel queued email", description: "Cancel one queued (not yet sent) email.", method: "POST", path: "/emails/{emailId}/cancel", input: { emailId: id("Email") }, destructive: true },
  { name: "list_holidays", title: "List holidays", description: "No-send dates for a campaign.", method: "GET", path: "/campaigns/{id}/holidays", input: { id: id("Campaign") }, readOnly: true },
  { name: "add_holiday", title: "Add holiday", description: "Add a no-send date (YYYY-MM-DD).", method: "POST", path: "/campaigns/{id}/holidays", input: { id: id("Campaign"), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), name: z.string().optional(), scope: z.string().optional() } },
  { name: "remove_holiday", title: "Remove holiday", description: "Remove a no-send date.", method: "DELETE", path: "/campaigns/holidays/{holidayId}", input: { holidayId: id("Holiday") }, destructive: true },

  // Follow-up rules
  { name: "list_follow_up_rules", title: "Follow-up rules", description: "Automatic follow-up rules of a campaign.", method: "GET", path: "/campaign/{campaignId}/follow-ups", input: { campaignId: id("Campaign") }, readOnly: true },
  { name: "ensure_default_follow_ups", title: "Default follow-ups", description: "Create the default follow-up rules if missing.", method: "POST", path: "/campaign/{campaignId}/follow-ups/ensure-defaults", input: { campaignId: id("Campaign") } },
  { name: "set_follow_up_rule", title: "Set follow-up rule", description: "Create/update a follow-up rule.", method: "POST", path: "/campaign/{campaignId}/follow-ups", input: { campaignId: id("Campaign"), step: z.number().int(), delayDays: z.number(), subjectPrefix: z.string().optional(), bodyInstruction: z.string().optional(), isActive: z.boolean().optional() } },

  // ---------------- Lead discovery ----------------
  { name: "search_businesses", title: "Find businesses", description: "Google Places lead discovery, e.g. query 'dental clinics', city 'Austin'.", method: "POST", path: "/leads/search", input: { query: z.string(), city: z.string().optional(), count: z.number().int().max(60).optional(), pageToken: z.string().optional() } },
  { name: "analyze_businesses", title: "Analyze websites", description: "Scrape + analyze business websites (Firecrawl).", method: "POST", path: "/business/analyze", input: { businessIds: z.array(z.string()).min(1) } },
  { name: "generate_business_email", title: "Generate email for business", description: "AI-draft a cold email for an analyzed business.", method: "POST", path: "/email/generate", input: { businessId: z.string(), campaignId: z.string().optional(), toEmail: z.string().optional(), senderName: z.string(), senderCompany: z.string(), targetService: z.string(), valueProp: z.string().optional(), tone: z.string().optional() } },
  { name: "create_discovery_campaign", title: "Campaign from businesses", description: "Create a campaign targeting discovered businesses.", method: "POST", path: "/campaign/create", input: { name: z.string(), businessIds: z.array(z.string()).min(1) } },
  { name: "autopilot_prospect", title: "Autopilot prospecting", description: "AI prospects a topic and creates a new campaign with the leads it finds.", method: "POST", path: "/autopilot/dispatch", input: { topic: z.string(), platforms: z.string().optional(), count: z.number().int().min(1).max(100).optional() } },

  // ---------------- Replies ----------------
  { name: "list_replies", title: "List replies", description: "Inbound replies (unified inbox) with AI classification.", method: "GET", path: "/replies", readOnly: true },
  { name: "mark_reply_read", title: "Mark reply read", description: "Mark a reply as read.", method: "PUT", path: "/replies/{id}/read", input: { id: id("Reply") } },
  { name: "send_reply", title: "Reply to an email", description: "Reply to one inbound email from the mailbox it arrived in (threaded, 'Re:' subject). Sends now, or at sendAt (ISO time, e.g. 2026-12-12T10:00:00+05:30).", method: "POST", path: "/replies/{id}/send", input: { id: id("Inbound message"), messageText: z.string().min(1), sendAt: z.string().optional(), accountId: z.string().optional().describe("Mailbox to send from (default: where it arrived, else your Gmail)") } },
  { name: "list_inbox", title: "Read inbox", description: "All emails received in your connected mailboxes (Gmail etc.), newest first, with AI category and whether you've replied. unanswered='1' = not yet replied; unread='1'; since=ISO date; search=text.", method: "GET", path: "/mail/inbox", input: { unanswered: z.enum(["1"]).optional(), unread: z.enum(["1"]).optional(), since: z.string().optional(), search: z.string().optional(), limit: z.number().int().min(1).max(200).optional() }, readOnly: true },
  { name: "read_email", title: "Read one email", description: "Full text of one inbound email.", method: "GET", path: "/mail/inbox/{id}", input: { id: id("Inbound message") }, readOnly: true },
  { name: "reply_to_many", title: "Reply to many emails", description: "Send or schedule a personal reply to many inbound emails at once (up to 200). Each item: replyId, messageText, optional sendAt (ISO). Show the user the drafts before sending unless they said to go ahead.", method: "POST", path: "/mail/replies/bulk", input: { items: z.array(z.object({ replyId: z.string(), messageText: z.string().min(1), sendAt: z.string().optional() })).min(1).max(200) } },
  { name: "send_email", title: "Send an email", description: "Send (or schedule with sendAt) a one-off personal email from your mailbox, e.g. to a job applicant or prospect. Links to the lead automatically when the address is known.", method: "POST", path: "/mail/send", input: { to: z.string().email(), subject: z.string().min(1), messageText: z.string().min(1), sendAt: z.string().optional(), fromEmail: z.string().email().optional(), accountId: z.string().optional(), leadId: z.string().optional() } },
  { name: "send_emails_bulk", title: "Send many emails", description: "Send or schedule up to 200 one-off emails, each written individually. Items: to, subject, messageText, optional sendAt. Confirm with the user before a large send.", method: "POST", path: "/mail/send-bulk", input: { items: z.array(z.object({ to: z.string().email(), subject: z.string().min(1), messageText: z.string().min(1), sendAt: z.string().optional(), fromEmail: z.string().email().optional() })).min(1).max(200) } },
  { name: "list_outbox", title: "Outbox / scheduled", description: "Emails and replies you sent or scheduled (status: scheduled | sent | failed | cancelled).", method: "GET", path: "/mail/outbox", input: { status: z.enum(["scheduled", "sent", "failed", "cancelled"]).optional(), limit: z.number().int().min(1).max(500).optional() }, readOnly: true },
  { name: "cancel_scheduled_email", title: "Cancel scheduled email", description: "Cancel a scheduled email/reply before it goes out.", method: "POST", path: "/mail/outbox/{id}/cancel", input: { id: id("Outbox item") }, destructive: true },
  { name: "update_scheduled_email", title: "Edit scheduled email", description: "Change the time, text or subject of a scheduled email/reply.", method: "PUT", path: "/mail/outbox/{id}", input: { id: id("Outbox item"), sendAt: z.string().optional(), messageText: z.string().optional(), subject: z.string().optional() } },
  { name: "ai_draft_reply", title: "AI draft reply", description: "Have AI draft a response to an inbound reply (does not send).", method: "POST", path: "/replies/{id}/ai-reply", input: { id: id("Reply") } },
  { name: "classify_reply_text", title: "Classify reply text", description: "Classify arbitrary reply text (interested / meeting / not interested …).", method: "POST", path: "/replies/classify-preview", input: { text: z.string(), subject: z.string().optional() }, readOnly: true },

  // ---------------- Agents & automation ----------------
  { name: "list_agents", title: "List AI agents", description: "Autonomous agents available.", method: "GET", path: "/agents", readOnly: true },
  { name: "list_agent_logs", title: "Agent logs", description: "Recent agent runs.", method: "GET", path: "/agents/logs", readOnly: true },
  { name: "run_agent", title: "Run AI agent", description: "Run an agent with an input prompt.", method: "POST", path: "/agents/{id}/run", input: { id: id("Agent"), inputPayload: z.string().min(1) } },
  { name: "trigger_automation", title: "Trigger automation", description: "task='sending' runs a queue-worker sweep now; 'lead-research' enriches the next pending lead.", method: "POST", path: "/automation/trigger", input: { task: z.enum(["sending", "lead-research", "email-generation"]) } },

  // ---------------- Queue ----------------
  { name: "list_queue", title: "List send queue", description: "Legacy send queue items (filter by campaignId / status QUEUED|PENDING|SENT|FAILED).", method: "GET", path: "/queue", input: { campaignId: z.string().optional(), status: z.enum(["QUEUED", "PENDING", "SENT", "FAILED"]).optional(), page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(200).optional() }, readOnly: true },
  { name: "get_email_queue_stats", title: "Email queue stats", description: "BullMQ email-send queue counters.", method: "GET", path: "/queue/email/stats", readOnly: true },
  { name: "retry_queue_item", title: "Retry queue item", description: "Retry one failed queue item.", method: "POST", path: "/queue/{id}/retry", input: { id: id("Queue item") } },
  { name: "retry_campaign_queue", title: "Retry campaign failures", description: "Retry every failed send of a campaign.", method: "POST", path: "/queue/campaign/{campaignId}/retry", input: { campaignId: id("Campaign") } },
  { name: "delete_queue_item", title: "Delete queue item", description: "Remove one queue item.", method: "DELETE", path: "/queue/{id}", input: { id: id("Queue item") }, destructive: true },
  { name: "clear_failed_queue", title: "Clear failed queue", description: "Delete all failed queue items.", method: "DELETE", path: "/queue/failed/all", destructive: true },

  // ---------------- Mailboxes ----------------
  { name: "list_email_accounts", title: "List mailboxes", description: "Sending mailboxes (SES, SMTP, Gmail, Outlook) with health and limits.", method: "GET", path: "/email-accounts", readOnly: true },
  { name: "email_account_presets", title: "Mailbox presets", description: "Supported providers and SMTP host presets.", method: "GET", path: "/email-accounts/presets", readOnly: true },
  { name: "add_email_account", title: "Add mailbox", description: "Add a mailbox for sending + reading replies. Gmail with an app password: provider 'smtp', smtpHost smtp.gmail.com, smtpPort 465, smtpSecure true, smtpUsername = the address, smtpPassword = the 16-letter app password, imapHost imap.gmail.com, imapPort 993, imapSecure true. Outlook: smtp.office365.com:587 (smtpSecure false) + outlook.office365.com:993. Or use connect_gmail for Google sign-in.", method: "POST", path: "/email-accounts", input: { provider: z.enum(["ses", "smtp"]), email: z.string().email(), displayName: z.string().optional(), dailySendLimit: z.number().int().optional(), smtpHost: z.string().optional(), smtpPort: z.number().int().optional(), smtpSecure: z.boolean().optional(), smtpUsername: z.string().optional(), smtpPassword: z.string().optional(), imapHost: z.string().optional(), imapPort: z.number().int().optional(), imapSecure: z.boolean().optional(), imapUsername: z.string().optional() } },
  { name: "update_email_account", title: "Edit mailbox", description: "Edit mailbox settings (dailySendLimit, smtp*/imap* fields, warmup …).", method: "PUT", path: "/email-accounts/{id}", input: { id: id("Mailbox"), fields: fields("mailbox") }, bodyArg: "fields" },
  { name: "test_email_account", title: "Test mailbox", description: "Test the mailbox connection.", method: "POST", path: "/email-accounts/{id}/test", input: { id: id("Mailbox") } },
  { name: "set_email_account_active", title: "Enable/disable mailbox", description: "Turn a mailbox on or off for sending.", method: "POST", path: "/email-accounts/{id}/active", input: { id: id("Mailbox"), active: z.boolean() } },
  { name: "rename_email_account", title: "Rename mailbox", description: "Change the mailbox display name.", method: "PATCH", path: "/email-accounts/{id}/rename", input: { id: id("Mailbox"), displayName: z.string() } },
  { name: "reconnect_email_account", title: "Reconnect mailbox", description: "Reconnect an OAuth mailbox (returns a link to open).", method: "POST", path: "/email-accounts/{id}/reconnect", input: { id: id("Mailbox") } },
  { name: "sync_email_account_now", title: "Sync mailbox now", description: "Pull new replies for a mailbox now.", method: "POST", path: "/email-accounts/{id}/sync-now", input: { id: id("Mailbox") } },
  { name: "delete_email_account", title: "Delete mailbox", description: "Remove a mailbox.", method: "DELETE", path: "/email-accounts/{id}", input: { id: id("Mailbox") }, destructive: true },
  { name: "provider_monitoring", title: "Provider monitoring", description: "Per-mailbox provider health dashboard.", method: "GET", path: "/monitoring/providers", readOnly: true },
  { name: "connect_gmail", title: "Connect Gmail", description: "Get a Google sign-in link to connect a Gmail mailbox (open it on your device).", method: "GET", path: "/oauth/google/start", readOnly: true },
  { name: "connect_outlook", title: "Connect Outlook", description: "Get a Microsoft sign-in link to connect an Outlook mailbox.", method: "GET", path: "/oauth/microsoft/start", readOnly: true },
  { name: "trigger_mailbox_sync", title: "Sync all inboxes", description: "Trigger a manual sync of connected inboxes.", method: "POST", path: "/sync/trigger" },
  { name: "list_smtp_accounts", title: "List SMTP accounts (legacy)", description: "Legacy SMTP accounts.", method: "GET", path: "/smtp", readOnly: true },
  { name: "add_smtp_account", title: "Add SMTP account (legacy)", description: "Add a legacy SMTP account.", method: "POST", path: "/smtp", input: { email: z.string().email(), smtpHost: z.string(), smtpPort: z.number().int(), username: z.string().optional(), smtpPassword: z.string().optional(), dailyLimit: z.number().int().optional() } },
  { name: "update_smtp_account", title: "Edit SMTP account (legacy)", description: "Edit a legacy SMTP account.", method: "PUT", path: "/smtp/{id}", input: { id: id("SMTP account"), fields: fields("SMTP account") }, bodyArg: "fields" },
  { name: "test_smtp_account", title: "Test SMTP account (legacy)", description: "Test a legacy SMTP account.", method: "POST", path: "/smtp/{id}/test", input: { id: id("SMTP account") } },
  { name: "delete_smtp_account", title: "Delete SMTP account (legacy)", description: "Delete a legacy SMTP account.", method: "DELETE", path: "/smtp/{id}", input: { id: id("SMTP account") }, destructive: true },

  // Sender pools
  { name: "list_sender_pools", title: "List sender pools", description: "Mailbox rotation pools.", method: "GET", path: "/sender-pools", readOnly: true },
  { name: "get_sender_pool", title: "Get sender pool", description: "Pool with its member mailboxes.", method: "GET", path: "/sender-pools/{id}", input: { id: id("Pool") }, readOnly: true },
  { name: "create_sender_pool", title: "Create sender pool", description: "Create a rotation pool.", method: "POST", path: "/sender-pools", input: { name: z.string(), strategy: z.enum(["round_robin", "least_used", "random", "weighted", "health"]).optional(), campaignId: z.string().optional() } },
  { name: "update_sender_pool", title: "Edit sender pool", description: "Rename / change strategy / enable-disable a pool.", method: "PUT", path: "/sender-pools/{id}", input: { id: id("Pool"), name: z.string().optional(), strategy: z.enum(["round_robin", "least_used", "random", "weighted", "health"]).optional(), isActive: z.boolean().optional() } },
  { name: "delete_sender_pool", title: "Delete sender pool", description: "Delete a pool.", method: "DELETE", path: "/sender-pools/{id}", input: { id: id("Pool") }, destructive: true },
  { name: "add_pool_member", title: "Add mailbox to pool", description: "Add a mailbox to a pool.", method: "POST", path: "/sender-pools/{id}/members", input: { id: id("Pool"), accountId: z.string(), weight: z.number().optional() } },
  { name: "remove_pool_member", title: "Remove mailbox from pool", description: "Remove a mailbox from a pool.", method: "DELETE", path: "/sender-pools/{id}/members/{accountId}", input: { id: id("Pool"), accountId: id("Mailbox") } },
  { name: "bind_pool_to_campaign", title: "Use pool for campaign", description: "Make a campaign send through a pool.", method: "POST", path: "/sender-pools/bind-campaign", input: { campaignId: z.string(), poolId: z.string() } },

  // Domains & suppression
  { name: "list_domains", title: "List domains", description: "Sending domains with SPF/DKIM/DMARC status.", method: "GET", path: "/domains", readOnly: true },
  { name: "add_domain", title: "Add domain", description: "Add a sending domain.", method: "POST", path: "/domains", input: { domainName: z.string() } },
  { name: "verify_domain", title: "Verify domain DNS", description: "Re-check SPF/DKIM/DMARC/MX.", method: "POST", path: "/domains/{id}/verify", input: { id: id("Domain") } },
  { name: "delete_domain", title: "Delete domain", description: "Remove a domain.", method: "DELETE", path: "/domains/{id}", input: { id: id("Domain") }, destructive: true },
  { name: "list_suppressions", title: "List suppressions", description: "Do-not-email list.", method: "GET", path: "/suppressions", input: { limit: z.number().int().max(1000).optional() }, readOnly: true },
  { name: "add_suppression", title: "Suppress email", description: "Add an address to the do-not-email list.", method: "POST", path: "/suppressions", input: { email: z.string().email(), reason: z.string().optional(), notes: z.string().optional() } },
  { name: "remove_suppression", title: "Unsuppress email", description: "Remove an address from the do-not-email list.", method: "DELETE", path: "/suppressions/{email}", input: { email: z.string().email() } },

  // ---------------- Knowledge center ----------------
  { name: "list_email_templates", title: "List email templates", description: "Enterprise email templates (filter by category/tag).", method: "GET", path: "/email-templates", input: { category: z.string().optional(), tag: z.string().optional() }, readOnly: true },
  { name: "get_email_template", title: "Get email template", description: "One email template.", method: "GET", path: "/email-templates/{id}", input: { id: id("Template") }, readOnly: true },
  { name: "create_email_template", title: "Create email template", description: "Create an email template.", method: "POST", path: "/email-templates", input: { name: z.string(), subject: z.string(), htmlBody: z.string(), textBody: z.string(), category: z.string().optional(), tags: z.array(z.string()).optional() } },
  { name: "update_email_template", title: "Edit email template", description: "Edit an email template.", method: "PUT", path: "/email-templates/{id}", input: { id: id("Template"), fields: fields("template") }, bodyArg: "fields" },
  { name: "duplicate_email_template", title: "Duplicate email template", description: "Copy a template.", method: "POST", path: "/email-templates/{id}/duplicate", input: { id: id("Template"), name: z.string().optional() } },
  { name: "preview_email_template", title: "Preview email template", description: "Render a template with variables.", method: "POST", path: "/email-templates/{id}/preview", input: { id: id("Template"), vars: z.record(z.string()).optional() }, readOnly: true },
  { name: "delete_email_template", title: "Delete email template", description: "Delete a template.", method: "DELETE", path: "/email-templates/{id}", input: { id: id("Template") }, destructive: true },
  { name: "list_signatures", title: "List signatures", description: "Email signatures.", method: "GET", path: "/signatures", readOnly: true },
  { name: "create_signature", title: "Create signature", description: "Create an email signature.", method: "POST", path: "/signatures", input: { name: z.string(), htmlBody: z.string(), textBody: z.string(), isDefault: z.boolean().optional() } },
  { name: "update_signature", title: "Edit signature", description: "Edit a signature.", method: "PUT", path: "/signatures/{id}", input: { id: id("Signature"), fields: fields("signature") }, bodyArg: "fields" },
  { name: "delete_signature", title: "Delete signature", description: "Delete a signature.", method: "DELETE", path: "/signatures/{id}", input: { id: id("Signature") }, destructive: true },
  { name: "list_prompts", title: "List prompts", description: "AI prompt library.", method: "GET", path: "/prompts", input: { category: z.string().optional() }, readOnly: true },
  { name: "create_prompt", title: "Create prompt", description: "Create an AI prompt.", method: "POST", path: "/prompts", input: { name: z.string(), userPrompt: z.string(), systemPrompt: z.string().optional(), category: z.string().optional() } },
  { name: "update_prompt", title: "Edit prompt", description: "Edit an AI prompt.", method: "PUT", path: "/prompts/{id}", input: { id: id("Prompt"), fields: fields("prompt") }, bodyArg: "fields" },
  { name: "delete_prompt", title: "Delete prompt", description: "Delete a prompt.", method: "DELETE", path: "/prompts/{id}", input: { id: id("Prompt") }, destructive: true },
  { name: "list_knowledge_bases", title: "List knowledge bases", description: "Knowledge bases used to ground AI emails.", method: "GET", path: "/knowledge-bases", readOnly: true },
  { name: "create_knowledge_base", title: "Create knowledge base", description: "Create a knowledge base.", method: "POST", path: "/knowledge-bases", input: { name: z.string(), description: z.string().optional(), tags: z.array(z.string()).optional(), embeddingProvider: z.string().optional(), embeddingModel: z.string().optional(), chunkSize: z.number().int().optional(), chunkOverlap: z.number().int().optional() } },
  { name: "update_knowledge_base", title: "Edit knowledge base", description: "Edit a knowledge base.", method: "PUT", path: "/knowledge-bases/{id}", input: { id: id("Knowledge base"), fields: fields("knowledge base") }, bodyArg: "fields" },
  { name: "delete_knowledge_base", title: "Delete knowledge base", description: "Delete a knowledge base.", method: "DELETE", path: "/knowledge-bases/{id}", input: { id: id("Knowledge base") }, destructive: true },
  { name: "list_knowledge_files", title: "List knowledge files", description: "Files in a knowledge base.", method: "GET", path: "/knowledge-bases/{id}/files", input: { id: id("Knowledge base") }, readOnly: true },
  { name: "delete_knowledge_file", title: "Delete knowledge file", description: "Delete a file from a knowledge base.", method: "DELETE", path: "/knowledge-bases/{id}/files/{fileId}", input: { id: id("Knowledge base"), fileId: id("File") }, destructive: true },
  { name: "search_knowledge", title: "Search knowledge", description: "Semantic search across knowledge bases.", method: "POST", path: "/knowledge-bases/search", input: { query: z.string(), knowledgeBaseIds: z.array(z.string()).optional(), topK: z.number().int().optional(), minScore: z.number().optional() }, readOnly: true },
  { name: "knowledge_dashboard", title: "Knowledge dashboard", description: "Knowledge center usage stats.", method: "GET", path: "/knowledge/admin/dashboard", readOnly: true },

  // ---------------- Storage / Excel ----------------
  { name: "get_storage_status", title: "Where is the data?", description: "Which database is active (Excel workbook, local database or server), where it lives, whether it is healthy, Excel save state. counts='1' adds row counts.", method: "GET", path: "/storage", input: { counts: z.enum(["1"]).optional() }, readOnly: true },
  { name: "save_excel_now", title: "Save to Excel now", description: "Excel mode: write all pending changes to data/outbound-db.xlsx now.", method: "POST", path: "/storage/save" },
  { name: "switch_storage", title: "Switch database", description: "Switch the database (excel | local | server). Current data is copied over; with restart=true the backend restarts (start-local relaunches it). Confirm with the user first.", method: "POST", path: "/storage/switch", input: { mode: z.enum(["excel", "local", "server"]), restart: z.boolean().optional() }, destructive: true },

  // ---------------- Job applicants ----------------
  { name: "get_applicants_settings", title: "Applicant import settings", description: "Google Sheet link, target campaign and last import result for job applicants.", method: "GET", path: "/applicants/settings", readOnly: true },
  { name: "set_applicants_settings", title: "Set applicant import", description: "Set the Google Sheet / Apps Script link for job applicants, the campaign they go into and auto-import interval (minutes, 0 = off).", method: "PUT", path: "/applicants/settings", input: { sheetUrl: z.string().url().optional(), campaignName: z.string().optional(), autoSyncMinutes: z.number().int().min(0).max(1440).optional() } },
  { name: "sync_job_applicants", title: "Import job applicants", description: "Pull new applicants from the website's Google Sheet into the applicants campaign (dedupes by email). Optionally pass csvText instead of reading the sheet.", method: "POST", path: "/applicants/sync", input: { csvText: z.string().optional() } },

  // ---------------- Billing ----------------
  { name: "billing_checkout_link", title: "Upgrade plan link", description: "Get a Stripe checkout link for a plan.", method: "POST", path: "/billing/checkout", input: { plan: z.string(), successUrl: z.string().url().optional(), cancelUrl: z.string().url().optional() } },
  { name: "billing_portal_link", title: "Billing portal link", description: "Get a Stripe customer-portal link.", method: "POST", path: "/billing/portal" },
];

// ---------------------------------------------------------------------------
// Endpoint catalogue for the generic tool (kept in sync with api.routes.ts by
// scripts/check-mcp-coverage.ts — CI fails if a route is missing here).
// ---------------------------------------------------------------------------
export const ENDPOINT_CATALOG = `All paths are relative to /api. Bodies are JSON.
AUTH/TEAM: GET /auth/me · GET /team · POST /team/invite {name,email}
CAMPAIGNS: GET /campaigns · POST /campaigns {name} · PUT /campaigns/:id {…fields} · DELETE /campaigns/:id · POST /campaigns/:id/delete
  GET /campaign/:id · GET /campaign/:id/stats · POST /campaign/:id/send|pause|resume|cancel · POST /campaign/create {name,businessIds[]}
  POST /campaigns/:id/pause|resume|clone{name?}|archive|unarchive · GET /campaigns/dashboard · GET /campaigns/:id/dashboard
  GET/POST /campaigns/:id/leads · POST /campaigns/:id/leads/bulk {leads[]} · POST /campaigns/:id/leads/upload {csvText}
  POST /campaigns/:id/ai-bulk-personalize {customizationInstruction?} · POST /campaigns/:id/ai-bulk-enrich-research · POST /ai/generate-campaign-pitch {topic,valueProp}
  GET/PUT /campaigns/:id/sequence {steps[]} · POST /campaigns/:id/sequence/steps · DELETE /campaigns/:id/sequence/steps/:stepId
  GET /campaigns/:id/prospects · POST /campaigns/:id/prospects/enroll {leadIds?} · POST /campaigns/prospects/:pid/skip|force-next · GET /campaigns/prospects/:pid/preview-next
  GET/POST /campaigns/:id/holidays {date,name,scope} · DELETE /campaigns/holidays/:holidayId · POST /emails/:emailId/cancel
  GET /campaigns/:id/resources · PUT /campaigns/:id/resources/knowledge-bases{knowledgeBaseIds}|templates{templates}|signatures{signatureIds,primarySignatureId}|prompts{prompts}
  GET /campaign/:campaignId/follow-ups · POST /campaign/:campaignId/follow-ups/ensure-defaults · POST /campaign/:campaignId/follow-ups {step,delayDays,…}
LEADS: GET /leads · PUT /leads/:leadId · PUT /leads/:leadId/crm {crmStage} · DELETE /leads/:leadId · POST /leads/:leadId/send-now|enrich-research
DISCOVERY: POST /leads/search {query,city,count,pageToken} · POST /business/analyze {businessIds} · POST /email/generate {businessId,senderName,senderCompany,targetService,…} · POST /autopilot/dispatch {topic,platforms,count}
MAIL: GET /mail/inbox?unanswered=1&unread=1&since&search&limit · GET /mail/inbox/:id · POST /mail/replies/bulk {items} · POST /mail/send {to,subject,messageText,sendAt} · POST /mail/send-bulk {items} · GET /mail/outbox?status · POST /mail/outbox/:id/cancel · PUT /mail/outbox/:id
REPLIES: GET /replies · PUT /replies/:id/read · POST /replies/:id/send {messageText,sendAt?,accountId?} · POST /replies/:id/ai-reply · POST /replies/classify-preview {text,subject}
AGENTS/AUTOMATION: GET /agents · GET /agents/logs · POST /agents/:id/run {inputPayload} · POST /automation/trigger {task} · GET /dashboard/stats · POST /testing/verify · POST /testing/clear-database (admin, dev only)
QUEUE: GET /queue?campaignId&status&page&limit · GET /queue/email/stats · POST /queue/:id/retry · POST /queue/campaign/:campaignId/retry · DELETE /queue/:id · DELETE /queue/failed/all
MAILBOXES: GET /email-accounts · GET /email-accounts/presets · POST /email-accounts · PUT /email-accounts/:id · POST /email-accounts/:id/test|active{active}|reconnect|sync-now · PATCH /email-accounts/:id/rename {displayName} · DELETE /email-accounts/:id
  GET/POST /sender-identities · POST /sender-identities/:id/active · DELETE /sender-identities/:id · GET /monitoring/providers
  GET /smtp|/smtp-accounts · POST /smtp {email,smtpHost,smtpPort,username,smtpPassword,dailyLimit} · PUT/DELETE /smtp/:id · POST /smtp/:id/test
  GET /oauth/google/start · GET /oauth/microsoft/start · GET /sync/accounts · POST /sync/trigger
POOLS: GET/POST /sender-pools · GET/PUT/DELETE /sender-pools/:id · POST /sender-pools/:id/members {accountId,weight} · DELETE /sender-pools/:id/members/:accountId · POST /sender-pools/bind-campaign {campaignId,poolId}
DOMAINS: GET/POST /domains {domainName} · POST /domains/:id/verify · DELETE /domains/:id
SUPPRESSION: GET /suppressions · POST /suppressions {email,reason,notes} · DELETE /suppressions/:email
TEMPLATES: GET/POST /templates · GET/POST /templates/v2 · PUT/DELETE /templates/v2/:id · POST /templates/v2/:id/duplicate|preview{variables} · GET /templates/v2/:id/history
  GET/POST /email-templates · GET/PUT/DELETE /email-templates/:id · POST /email-templates/:id/duplicate|preview{vars}
  GET/POST /signatures · GET/PUT/DELETE /signatures/:id · GET /signatures/:id/versions|preview
  GET/POST /prompts · GET/PUT/DELETE /prompts/:id · POST /prompts/:id/duplicate
KNOWLEDGE: GET /knowledge/providers/embedding · GET/POST /knowledge-bases · GET/PUT/DELETE /knowledge-bases/:id · GET /knowledge-bases/:id/files · DELETE /knowledge-bases/:id/files/:fileId
  POST /knowledge-bases/:id/search · POST /knowledge-bases/search · GET /knowledge/admin/dashboard · (upload: use the upload_knowledge_text tool)
BILLING: POST /billing/checkout {plan,successUrl,cancelUrl} · POST /billing/portal
STORAGE: GET /storage?counts=1 · POST /storage/save · POST /storage/reload (admin) · POST /storage/switch {mode,restart} (admin) · GET /storage/files/sales-leads|job-applicants|database
APPLICANTS: GET/PUT /applicants/settings {sheetUrl,campaignName,autoSyncMinutes} · POST /applicants/sync {csvText?}
MCP TOKENS: GET/POST /mcp/tokens {label} · DELETE /mcp/tokens/:id`;

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function fillPath(template: string, args: Record<string, unknown>): { path: string; used: Set<string> } {
  const used = new Set<string>();
  const path = template.replace(/\{(\w+)\}/g, (_m, key) => {
    used.add(key);
    const v = args[key];
    if (v === undefined || v === null || String(v) === "") throw new Error(`Missing required argument: ${key}`);
    return encodeURIComponent(String(v));
  });
  return { path, used };
}

export function registerPortalTools(server: McpServer, caller: McpCaller): void {
  for (const def of TOOLS) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input ?? {},
        annotations: {
          title: def.title,
          readOnlyHint: !!def.readOnly,
          destructiveHint: !!def.destructive,
          idempotentHint: def.method === "GET" || def.method === "PUT" || def.method === "DELETE",
          openWorldHint: false,
        },
      },
      async (args: Record<string, unknown>) => {
        let path: string;
        let used: Set<string>;
        try {
          ({ path, used } = fillPath(def.path, args || {}));
        } catch (err: any) {
          return toResult(400, { success: false, error: err.message });
        }
        const rest: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(args || {})) if (!used.has(k) && v !== undefined) rest[k] = v;
        let r;
        if (def.method === "GET") {
          r = await callPortal(caller, "GET", path, { query: rest });
        } else {
          const body = def.bodyArg ? (rest[def.bodyArg] ?? {}) : rest;
          r = await callPortal(caller, def.method, path, { body });
        }
        return toResult(r.status, r.data);
      }
    );
  }

  // ---- Upload text into a knowledge base (multipart under the hood) ----
  server.registerTool(
    "upload_knowledge_text",
    {
      title: "Add text to knowledge base",
      description: "Upload text content (company info, case study, FAQ, pasted document) as a file into a knowledge base.",
      inputSchema: {
        id: z.string().describe("Knowledge base id"),
        filename: z.string().describe("e.g. 'pricing.md' or 'about-us.txt'"),
        content: z.string().min(1).describe("The text to store"),
      },
      annotations: { title: "Add text to knowledge base", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ id: kbId, filename, content }) => {
      const safeName = /\.(txt|md|markdown|csv|json|html)$/i.test(filename) ? filename : `${filename}.txt`;
      const form = new FormData();
      form.append("files", new Blob([content], { type: safeName.endsWith(".md") ? "text/markdown" : "text/plain" }), safeName);
      const r = await callPortal(caller, "POST", `/knowledge-bases/${encodeURIComponent(kbId)}/files`, { form });
      return toResult(r.status, r.data);
    }
  );

  // ---- Find a campaign by name (so "pause the dentists campaign" is one call) ----
  server.registerTool(
    "find_campaign",
    {
      title: "Find campaign by name",
      description: "Find campaigns whose name contains the given text (case-insensitive). Returns id, name, status and counters.",
      inputSchema: { name: z.string().min(1) },
      annotations: { title: "Find campaign by name", readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const r = await callPortal(caller, "GET", "/campaigns");
      if (r.status >= 400) return toResult(r.status, r.data);
      const list: any[] = (r.data as any)?.data || [];
      const needle = String(name).toLowerCase();
      const hits = list
        .filter((c) => String(c.name || "").toLowerCase().includes(needle))
        .map((c) => ({
          id: c.id, name: c.name, status: c.status, archived: c.archivedAt ? true : undefined,
          sent: c.sentCount, opens: c.openCount, replies: c.replyCount, bounces: c.bounceCount,
        }));
      return toResult(200, { success: true, matches: hits });
    }
  );

  // ---- Catalogue + generic escape hatch: guarantees every operation is reachable ----
  server.registerTool(
    "list_portal_endpoints",
    {
      title: "List all portal endpoints",
      description: "Full catalogue of portal API endpoints and their body fields. Use with portal_api_request for anything without a dedicated tool.",
      inputSchema: {},
      annotations: { title: "List all portal endpoints", readOnlyHint: true, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text" as const, text: ENDPOINT_CATALOG }] })
  );

  server.registerTool(
    "portal_api_request",
    {
      title: "Call any portal endpoint",
      description: "Call any portal REST endpoint directly (path relative to /api, e.g. '/campaigns/abc/clone'). Use list_portal_endpoints to see what exists. Prefer dedicated tools when one fits.",
      inputSchema: {
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
        path: z.string().regex(/^\/[A-Za-z0-9/_\-.@%:]*$/, "path must start with / and contain only URL path characters"),
        query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
        body: z.any().optional(),
      },
      annotations: { title: "Call any portal endpoint", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ method, path, query, body }) => {
      if (path.includes("..")) return toResult(400, { success: false, error: "Path traversal is not allowed." });
      if (/^\/(v1\/)?billing\/webhook/.test(path)) return toResult(400, { success: false, error: "Webhook endpoints are not callable." });
      const r = await callPortal(caller, method, path, { query: query as any, body });
      return toResult(r.status, r.data);
    }
  );
}

export const TOOL_COUNT = () => TOOLS.length + 4;
