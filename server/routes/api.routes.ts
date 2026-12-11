/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Router } from "express";
import { AuthController } from "../controllers/auth.controller";
import { CampaignController } from "../controllers/campaign.controller";
import { LeadController } from "../controllers/lead.controller";
import { SmtpController } from "../controllers/smtp.controller";
import { SystemController } from "../controllers/system.controller";
import { BillingController } from "../controllers/billing.controller";
import { SyncController } from "../controllers/sync.controller";
import { LeadDiscoveryController } from "../controllers/leadDiscovery.controller";
import { EmailAccountController } from "../controllers/emailAccount.controller";
import { MonitoringController } from "../controllers/monitoring.controller";
import { SenderPoolController } from "../controllers/senderPool.controller";
import { OAuthController } from "../controllers/oauth.controller";
import { SuppressionController } from "../controllers/suppression.controller";
import { FollowUpController } from "../controllers/followUp.controller";
import { TemplatesController } from "../controllers/templates.controller";
import { CampaignAutomationController } from "../controllers/campaignAutomation.controller";
import { CampaignDashboardController } from "../controllers/campaignDashboard.controller";
import { KnowledgeBaseController, knowledgeUpload } from "../controllers/knowledgeBase.controller";
import {
  SignatureController,
  EmailTemplateV2Controller,
  PromptController,
  CampaignResourceController,
  KnowledgeAdminController,
} from "../controllers/knowledgeCenter.controller";
import { authenticateJwt, requireRole } from "../middleware/auth.middleware";
import { workspaceContextMiddleware } from "../middleware/workspaceContext.middleware";
import { rateLimiter } from "../middleware/rateLimiter.middleware";
import { csrfProtection } from "../middleware/csrf.middleware";
import { validatePayload } from "../middleware/validation.middleware";
import { SecurityRole } from "../../src/types";
import { McpTokenController } from "../mcp";
import { StorageController } from "../controllers/storage.controller";
import { MailController } from "../controllers/mail.controller";

/**
 * Convenience: middleware chain that requires an authenticated request AND
 * populates req.workspaceId. Every user-data endpoint uses this pair.
 */
const authWithWorkspace = [authenticateJwt, workspaceContextMiddleware] as any[];

const router = Router();

// Express 4 does not catch rejected promises from async handlers: a thrown
// error left the request hanging with no response (and a Claude tool call
// waiting ~3 min). Route every handler's rejection to the error handler.
function catchAsync(fn: any) {
  if (typeof fn !== "function" || fn.length === 4) return fn;
  return function (this: unknown, req: any, res: any, next: any) {
    try {
      const out = fn.call(this, req, res, next);
      if (out && typeof out.then === "function") out.catch(next);
    } catch (err) {
      next(err);
    }
  };
}
for (const m of ["get", "post", "put", "patch", "delete"] as const) {
  const original = (router as any)[m].bind(router);
  (router as any)[m] = (path: any, ...handlers: any[]) => original(path, ...handlers.flat().map(catchAsync));
}

// Apply global route hardening middlewares
router.use(rateLimiter);
router.use(csrfProtection);

// --- AUTHENTICATION & TEAM ---
router.post(
  "/auth/register",
  validatePayload({ name: "string", email: "string", password: "string" }),
  AuthController.register
);
router.post(
  "/auth/login",
  validatePayload({ email: "string", password: "string" }),
  AuthController.login
);
router.get("/auth/me", authenticateJwt, AuthController.getMe);
router.get("/team", authenticateJwt, AuthController.getTeam);
router.post(
  "/team/invite",
  authenticateJwt,
  requireRole([SecurityRole.ADMIN]),
  validatePayload({ name: "string", email: "string" }),
  AuthController.inviteTeamMember
);

// --- CAMPAIGNS ---
router.get("/campaigns", authenticateJwt, CampaignController.getCampaigns);
router.post(
  "/campaigns",
  authenticateJwt,
  validatePayload({ name: "string" }),
  CampaignController.createCampaign
);
router.put("/campaigns/:id", authenticateJwt, CampaignController.updateCampaign);
router.delete("/campaigns/:id", authenticateJwt, CampaignController.deleteCampaign);

// Campaign Leads Association
router.get("/campaigns/:id/leads", authenticateJwt, CampaignController.getCampaignLeads);
router.post("/campaigns/:id/leads", authenticateJwt, CampaignController.createCampaignLead);
router.post("/campaigns/:id/leads/bulk", authenticateJwt, CampaignController.bulkCreateLeads);
router.post("/campaigns/:id/leads/upload", authenticateJwt, CampaignController.uploadLeadsCsv);
router.post("/campaigns/:id/ai-bulk-personalize", authenticateJwt, CampaignController.bulkPersonalize);

// AI & Copywriting
router.post("/ai/generate-campaign-pitch", authenticateJwt, CampaignController.generateCampaignPitch);

// --- LEADS ---
router.get("/leads", authenticateJwt, LeadController.getLeads);
router.put("/leads/:leadId", authenticateJwt, LeadController.updateLead);
router.put("/leads/:leadId/crm", authenticateJwt, LeadController.updateLeadCrm);
router.delete("/leads/:leadId", authenticateJwt, LeadController.deleteLead);
router.post("/leads/:leadId/send-now", authenticateJwt, LeadController.sendEmailNow);
router.post("/leads/:leadId/enrich-research", authenticateJwt, LeadController.enrichResearchLead);
router.post("/campaigns/:id/ai-bulk-enrich-research", authenticateJwt, LeadController.bulkEnrichResearchLeads);

// --- SMTP & DELIVERABILITY ---
router.get("/smtp", authenticateJwt, SmtpController.getSmtpAccounts);
router.get("/smtp-accounts", authenticateJwt, SmtpController.getSmtpAccounts);
// `name` is intentionally NOT in the validation schema: SmtpController.createSmtpAccount
// never reads req.body.name (the display label is derived from email + username),
// and the "Add SMTP Account" form in src/components/InboxesView.tsx does not send one.
// Including it here previously rejected every legitimate request with
// "Validation Error: Field 'name' is required."
router.post(
  "/smtp",
  authenticateJwt,
  validatePayload({ email: "string", smtpHost: "string", smtpPort: "number" }),
  SmtpController.createSmtpAccount
);
router.post(
  "/smtp-accounts",
  authenticateJwt,
  validatePayload({ email: "string", smtpHost: "string", smtpPort: "number" }),
  SmtpController.createSmtpAccount
);
router.put("/smtp/:id", authenticateJwt, SmtpController.updateSmtpAccount);
router.put("/smtp-accounts/:id", authenticateJwt, SmtpController.updateSmtpAccount);
router.delete("/smtp/:id", authenticateJwt, SmtpController.deleteSmtpAccount);
router.delete("/smtp-accounts/:id", authenticateJwt, SmtpController.deleteSmtpAccount);
router.post("/smtp/:id/test", authenticateJwt, SmtpController.testSmtpAccount);
router.post("/smtp-accounts/:id/test", authenticateJwt, SmtpController.testSmtpAccount);

// Domain Warmup & DNS Records
router.get("/domains", authenticateJwt, SmtpController.getDomains);
router.post(
  "/domains",
  authenticateJwt,
  validatePayload({ domainName: "string" }),
  SmtpController.createDomain
);
router.post("/domains/:id/verify", authenticateJwt, SmtpController.verifyDomain);
router.delete("/domains/:id", authenticateJwt, SmtpController.deleteDomain);

// Email Templates
router.get("/templates", authenticateJwt, SmtpController.getTemplates);
router.post(
  "/templates",
  authenticateJwt,
  validatePayload({ name: "string", subject: "string", body: "string" }),
  SmtpController.createTemplate
);

// --- SYSTEM & AUTOMATION ---
router.get("/dashboard/stats", authenticateJwt, SystemController.getDashboardStats);
router.post("/testing/verify", authenticateJwt, SystemController.verifyDiagnostics);
// Wipes every tenant's data (dev only). Was reachable by any logged-in user.
router.post("/testing/clear-database", authenticateJwt, requireRole([SecurityRole.ADMIN]), SystemController.clearDatabase);

// Replies (Inbox)
router.get("/replies", authenticateJwt, SystemController.getReplies);
router.put("/replies/:id/read", authenticateJwt, SystemController.readReply);
// Real send from your mailbox, now or at sendAt (was a stub that only logged).
router.post("/replies/:id/send", ...authWithWorkspace, MailController.reply);
router.post("/replies/:id/ai-reply", authenticateJwt, SystemController.generateAiReply);
router.post("/replies/classify-preview", authenticateJwt, SystemController.classifyReplyPreview);

// Autonomous Agents
router.get("/agents", authenticateJwt, SystemController.getAgents);
router.get("/agents/logs", authenticateJwt, SystemController.getAgentLogs);
router.post("/agents/:id/run", authenticateJwt, SystemController.runAgentTask);

// Queue Inspection
router.get("/queue", authenticateJwt, SystemController.getQueue);
router.post("/queue/:id/retry", authenticateJwt, SystemController.retryQueueItem);
router.post("/queue/campaign/:campaignId/retry", authenticateJwt, SystemController.retryCampaignQueue);
router.delete("/queue/:id", authenticateJwt, SystemController.deleteQueueItem);
router.delete("/queue/failed/all", authenticateJwt, SystemController.clearFailedQueue);

// Task Automation Handlers
router.post("/automation/trigger", authenticateJwt, SystemController.triggerAutomationTask);
router.post("/autopilot/dispatch", authenticateJwt, SystemController.dispatchAutopilotSearch);

// --- LEAD DISCOVERY PIPELINE (Places → Firecrawl → Gemini reasoning → SES) ---
router.post("/leads/search", authenticateJwt, LeadDiscoveryController.search);
router.post("/business/analyze", authenticateJwt, LeadDiscoveryController.analyze);
router.post("/email/generate", authenticateJwt, LeadDiscoveryController.generate);
router.post("/campaign/create", authenticateJwt, LeadDiscoveryController.createCampaign);
router.post("/campaign/:id/send", authenticateJwt, LeadDiscoveryController.send);
router.post("/campaign/:id/pause", authenticateJwt, LeadDiscoveryController.pause);
router.post("/campaign/:id/resume", authenticateJwt, LeadDiscoveryController.resume);
router.post("/campaign/:id/cancel", authenticateJwt, LeadDiscoveryController.cancel);
router.get("/campaign/:id", authenticateJwt, LeadDiscoveryController.getCampaign);
router.get("/campaign/:id/stats", authenticateJwt, LeadDiscoveryController.getCampaignStats);
router.get("/queue/email/stats", authenticateJwt, LeadDiscoveryController.queueStats);

// --- EMAIL ACCOUNTS (Phase 4 — unified across SES, SMTP, Gmail OAuth, Outlook OAuth) ---
router.get("/email-accounts", authenticateJwt, EmailAccountController.list);
router.get("/email-accounts/presets", authenticateJwt, EmailAccountController.presets);
router.post("/email-accounts", authenticateJwt, EmailAccountController.create);
router.put("/email-accounts/:id", authenticateJwt, EmailAccountController.update);
router.post("/email-accounts/:id/test", authenticateJwt, EmailAccountController.test);
router.post("/email-accounts/:id/active", authenticateJwt, EmailAccountController.setActive);
router.post("/email-accounts/:id/reconnect", authenticateJwt, EmailAccountController.reconnect);
router.patch("/email-accounts/:id/rename", authenticateJwt, EmailAccountController.rename);
router.post("/email-accounts/:id/sync-now", authenticateJwt, EmailAccountController.syncNow);
router.delete("/email-accounts/:id", authenticateJwt, EmailAccountController.delete);

// --- PROVIDER MONITORING (Phase 4.5) ---
router.get("/monitoring/providers", authenticateJwt, MonitoringController.dashboard);

// Backward-compatible alias for Phase 3 clients: sender-identities is a subset
// of email-accounts. Both paths route to the same controller.
router.get("/sender-identities", authenticateJwt, EmailAccountController.list);
router.post("/sender-identities", authenticateJwt, EmailAccountController.create);
router.post("/sender-identities/:id/active", authenticateJwt, EmailAccountController.setActive);
router.delete("/sender-identities/:id", authenticateJwt, EmailAccountController.delete);

// --- SENDER POOLS (Phase 4) ---
router.get("/sender-pools", authenticateJwt, SenderPoolController.list);
router.get("/sender-pools/:id", authenticateJwt, SenderPoolController.get);
router.post("/sender-pools", authenticateJwt, SenderPoolController.create);
router.put("/sender-pools/:id", authenticateJwt, SenderPoolController.update);
router.delete("/sender-pools/:id", authenticateJwt, SenderPoolController.delete);
router.post("/sender-pools/:id/members", authenticateJwt, SenderPoolController.addMember);
router.delete("/sender-pools/:id/members/:accountId", authenticateJwt, SenderPoolController.removeMember);
router.post("/sender-pools/bind-campaign", authenticateJwt, SenderPoolController.bindToCampaign);

// --- OAUTH (Phase 4) ---
router.get("/oauth/google/start", authenticateJwt, OAuthController.googleStart);
router.get("/oauth/google/callback", OAuthController.googleCallback);
router.get("/oauth/microsoft/start", authenticateJwt, OAuthController.microsoftStart);
router.get("/oauth/microsoft/callback", OAuthController.microsoftCallback);

// --- CAMPAIGN AUTOMATION ENGINE (Phase 5) ---
// Sequences
router.get("/campaigns/:id/sequence", ...authWithWorkspace, CampaignAutomationController.listSteps);
router.put("/campaigns/:id/sequence", ...authWithWorkspace, CampaignAutomationController.replaceSteps);
router.post("/campaigns/:id/sequence/steps", ...authWithWorkspace, CampaignAutomationController.upsertStep);
router.delete("/campaigns/:id/sequence/steps/:stepId", ...authWithWorkspace, CampaignAutomationController.deleteStep);
// Prospects
router.get("/campaigns/:id/prospects", ...authWithWorkspace, CampaignAutomationController.listProspects);
router.post("/campaigns/:id/prospects/enroll", ...authWithWorkspace, CampaignAutomationController.enrollLeads);
router.post("/campaigns/prospects/:prospectId/skip", ...authWithWorkspace, CampaignAutomationController.skipLead);
router.post("/campaigns/prospects/:prospectId/force-next", ...authWithWorkspace, CampaignAutomationController.forceNextStep);
router.get("/campaigns/prospects/:prospectId/preview-next", ...authWithWorkspace, CampaignAutomationController.previewNext);
// Lifecycle
router.post("/campaigns/:id/pause", ...authWithWorkspace, CampaignAutomationController.pause);
router.post("/campaigns/:id/resume", ...authWithWorkspace, CampaignAutomationController.resume);
router.post("/campaigns/:id/clone", ...authWithWorkspace, CampaignAutomationController.clone);
router.post("/campaigns/:id/archive", ...authWithWorkspace, CampaignAutomationController.archive);
router.post("/campaigns/:id/unarchive", ...authWithWorkspace, CampaignAutomationController.unarchive);
router.post("/campaigns/:id/delete", ...authWithWorkspace, CampaignAutomationController.deleteCampaign);
router.post("/emails/:emailId/cancel", ...authWithWorkspace, CampaignAutomationController.cancelQueued);
// Holidays
router.get("/campaigns/:id/holidays", ...authWithWorkspace, CampaignAutomationController.listHolidays);
router.post("/campaigns/:id/holidays", ...authWithWorkspace, CampaignAutomationController.addHoliday);
router.delete("/campaigns/holidays/:holidayId", ...authWithWorkspace, CampaignAutomationController.removeHoliday);
// Dashboards
router.get("/campaigns/dashboard", ...authWithWorkspace, CampaignDashboardController.workspace);
router.get("/campaigns/:id/dashboard", ...authWithWorkspace, CampaignDashboardController.oneCampaign);

// --- KNOWLEDGE CENTER (Phase 6) ---
// Embedding provider catalogue.
router.get("/knowledge/providers/embedding", ...authWithWorkspace, KnowledgeBaseController.providers);

// Knowledge Bases + Files.
router.get("/knowledge-bases",                        ...authWithWorkspace, KnowledgeBaseController.list);
router.post("/knowledge-bases",                       ...authWithWorkspace, KnowledgeBaseController.create);
router.get("/knowledge-bases/:id",                    ...authWithWorkspace, KnowledgeBaseController.get);
router.put("/knowledge-bases/:id",                    ...authWithWorkspace, KnowledgeBaseController.update);
router.delete("/knowledge-bases/:id",                 ...authWithWorkspace, KnowledgeBaseController.remove);
router.get("/knowledge-bases/:id/files",              ...authWithWorkspace, KnowledgeBaseController.listFiles);
router.post("/knowledge-bases/:id/files",             ...authWithWorkspace, knowledgeUpload.array("files", 20), KnowledgeBaseController.uploadFile);
router.delete("/knowledge-bases/:id/files/:fileId",   ...authWithWorkspace, KnowledgeBaseController.deleteFile);
router.post("/knowledge-bases/:id/search",            ...authWithWorkspace, KnowledgeBaseController.search);
router.post("/knowledge-bases/search",                ...authWithWorkspace, KnowledgeBaseController.search);

// Signatures.
router.get("/signatures",                             ...authWithWorkspace, SignatureController.list);
router.post("/signatures",                            ...authWithWorkspace, SignatureController.create);
router.get("/signatures/:id",                         ...authWithWorkspace, SignatureController.get);
router.put("/signatures/:id",                         ...authWithWorkspace, SignatureController.update);
router.delete("/signatures/:id",                      ...authWithWorkspace, SignatureController.remove);
router.get("/signatures/:id/versions",                ...authWithWorkspace, SignatureController.versions);
router.get("/signatures/:id/preview",                 ...authWithWorkspace, SignatureController.preview);

// Email Templates (V2 — enterprise).
router.get("/email-templates",                        ...authWithWorkspace, EmailTemplateV2Controller.list);
router.post("/email-templates",                       ...authWithWorkspace, EmailTemplateV2Controller.create);
router.get("/email-templates/:id",                    ...authWithWorkspace, EmailTemplateV2Controller.get);
router.put("/email-templates/:id",                    ...authWithWorkspace, EmailTemplateV2Controller.update);
router.post("/email-templates/:id/duplicate",         ...authWithWorkspace, EmailTemplateV2Controller.duplicate);
router.delete("/email-templates/:id",                 ...authWithWorkspace, EmailTemplateV2Controller.remove);
router.post("/email-templates/:id/preview",           ...authWithWorkspace, EmailTemplateV2Controller.preview);

// Prompt Library.
router.get("/prompts",                                ...authWithWorkspace, PromptController.list);
router.post("/prompts",                               ...authWithWorkspace, PromptController.create);
router.get("/prompts/:id",                            ...authWithWorkspace, PromptController.get);
router.put("/prompts/:id",                            ...authWithWorkspace, PromptController.update);
router.post("/prompts/:id/duplicate",                 ...authWithWorkspace, PromptController.duplicate);
router.delete("/prompts/:id",                         ...authWithWorkspace, PromptController.remove);

// Campaign resource selector.
router.get("/campaigns/:id/resources",                ...authWithWorkspace, CampaignResourceController.get);
router.put("/campaigns/:id/resources/knowledge-bases", ...authWithWorkspace, CampaignResourceController.setKbs);
router.put("/campaigns/:id/resources/templates",       ...authWithWorkspace, CampaignResourceController.setTemplates);
router.put("/campaigns/:id/resources/signatures",      ...authWithWorkspace, CampaignResourceController.setSignatures);
router.put("/campaigns/:id/resources/prompts",         ...authWithWorkspace, CampaignResourceController.setPrompts);

// Knowledge Center admin dashboard.
router.get("/knowledge/admin/dashboard",              ...authWithWorkspace, KnowledgeAdminController.dashboard);

// --- SUPPRESSION LIST (Phase 3) ---
router.get("/suppressions", authenticateJwt, SuppressionController.list);
router.post("/suppressions", authenticateJwt, SuppressionController.add);
router.delete("/suppressions/:email", authenticateJwt, SuppressionController.remove);

// --- FOLLOW-UP RULES (Phase 3) ---
router.get("/campaign/:campaignId/follow-ups", authenticateJwt, FollowUpController.list);
router.post("/campaign/:campaignId/follow-ups/ensure-defaults", authenticateJwt, FollowUpController.ensureDefaults);
router.post("/campaign/:campaignId/follow-ups", authenticateJwt, FollowUpController.setRule);

// --- TEMPLATES (Phase 3 — extends /templates from earlier phases) ---
router.get("/templates/v2", authenticateJwt, TemplatesController.list);
router.post("/templates/v2", authenticateJwt, TemplatesController.create);
router.put("/templates/v2/:id", authenticateJwt, TemplatesController.update);
router.post("/templates/v2/:id/duplicate", authenticateJwt, TemplatesController.duplicate);
router.post("/templates/v2/:id/preview", authenticateJwt, TemplatesController.preview);
router.get("/templates/v2/:id/history", authenticateJwt, TemplatesController.history);
router.delete("/templates/v2/:id", authenticateJwt, TemplatesController.remove);

// --- BILLING & SUBSCRIPTIONS ---
router.post("/billing/checkout", authenticateJwt, BillingController.createCheckoutSession);
router.post("/billing/portal", authenticateJwt, BillingController.createPortalSession);
router.post("/billing/webhook", BillingController.handleWebhook);

// --- GMAIL & OUTLOOK SYNC ---
router.get("/sync/oauth/google", SyncController.initiateGoogleOAuth);
router.get("/sync/oauth/google/callback", SyncController.handleGoogleCallback);
router.get("/sync/oauth/microsoft", SyncController.initiateMicrosoftOAuth);
router.get("/sync/oauth/microsoft/callback", SyncController.handleMicrosoftCallback);
router.get("/sync/accounts", authenticateJwt, SyncController.getSyncedAccounts);
router.post("/sync/trigger", authenticateJwt, SyncController.triggerManualSync);

// --- STORAGE: which database is active (Excel / local / server) ---
router.get("/storage", ...authWithWorkspace, StorageController.status);
router.post("/storage/save", ...authWithWorkspace, StorageController.save);
router.post("/storage/reload", ...authWithWorkspace, requireRole([SecurityRole.ADMIN]), StorageController.reload);
router.post("/storage/switch", ...authWithWorkspace, requireRole([SecurityRole.ADMIN]), StorageController.switchMode);
router.get("/storage/files/:which", ...authWithWorkspace, StorageController.download);

// --- JOB APPLICANTS: import from the website's Google Sheet ---
router.get("/applicants/settings", ...authWithWorkspace, StorageController.getApplicantSettings);
router.put("/applicants/settings", ...authWithWorkspace, StorageController.saveApplicantSettings);
router.post("/applicants/sync", ...authWithWorkspace, StorageController.syncApplicants);

// --- MAIL: inbox, replies, one-off emails, scheduled outbox ---
router.get("/mail/inbox", ...authWithWorkspace, MailController.inbox);
router.get("/mail/inbox/:id", ...authWithWorkspace, MailController.message);
router.post("/mail/replies/bulk", ...authWithWorkspace, MailController.replyBulk);
router.post("/mail/send", ...authWithWorkspace, MailController.send);
router.post("/mail/send-bulk", ...authWithWorkspace, MailController.sendBulk);
router.get("/mail/outbox", ...authWithWorkspace, MailController.outbox);
router.post("/mail/outbox/:id/cancel", ...authWithWorkspace, MailController.cancel);
router.put("/mail/outbox/:id", ...authWithWorkspace, MailController.update);

// --- CLAUDE MCP: personal access tokens + connector status ---
router.get("/mcp/tokens", ...authWithWorkspace, McpTokenController.list);
router.post("/mcp/tokens", ...authWithWorkspace, McpTokenController.create);
router.delete("/mcp/tokens/:id", ...authWithWorkspace, McpTokenController.revoke);

export default router;
