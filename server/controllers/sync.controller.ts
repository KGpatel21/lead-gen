/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Google Gmail / Microsoft Outlook OAuth stubs.
 *
 * Both providers require a real token exchange and IMAP/SMTP relay setup that
 * ships in Phase 2 (needs GOOGLE_CLIENT_SECRET / MICROSOFT_CLIENT_SECRET plus
 * an IMAP polling worker). Until then, unconfigured providers return HTTP 501,
 * and configured providers get the auth URL only — the callback returns 501
 * because the token-exchange plumbing is not present.
 */

import { Request, Response } from "express";
import { config } from "../config";
import { smtpRepository, emailAccountRepository } from "../db/repositories";

export class SyncController {
  public static initiateGoogleOAuth(req: Request, res: Response): void {
    if (!config.googleClientId) {
      res.status(501).json({
        success: false,
        error: "Google mailbox sync is not configured (missing GOOGLE_CLIENT_ID).",
      });
      return;
    }
    const redirectUri = `${config.appUrl}/api/sync/oauth/google/callback`;
    const url =
      `https://accounts.google.com/o/oauth2/v2/auth?` +
      `client_id=${encodeURIComponent(config.googleClientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code` +
      `&scope=${encodeURIComponent("https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly")}` +
      `&access_type=offline&prompt=consent`;
    res.json({ success: true, url });
  }

  public static handleGoogleCallback(_req: Request, res: Response): void {
    res.status(501).send(
      "Gmail OAuth callback is not implemented in this build. Token exchange ships in Phase 2."
    );
  }

  public static initiateMicrosoftOAuth(req: Request, res: Response): void {
    if (!config.microsoftClientId) {
      res.status(501).json({
        success: false,
        error: "Microsoft mailbox sync is not configured (missing MICROSOFT_CLIENT_ID).",
      });
      return;
    }
    const redirectUri = `${config.appUrl}/api/sync/oauth/microsoft/callback`;
    const url =
      `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?` +
      `client_id=${encodeURIComponent(config.microsoftClientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code` +
      `&scope=${encodeURIComponent("https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Mail.Read")}` +
      `&response_mode=query`;
    res.json({ success: true, url });
  }

  public static handleMicrosoftCallback(_req: Request, res: Response): void {
    res.status(501).send(
      "Outlook OAuth callback is not implemented in this build. Token exchange ships in Phase 2."
    );
  }

  public static async getSyncedAccounts(req: Request, res: Response): Promise<void> {
    // Scoped to the caller's workspace (was an unscoped list of every tenant's
    // SMTP rows). Includes the Phase-4 unified mailboxes that can receive mail.
    const ws = (req as any).workspaceId as string | undefined;
    const legacy = (await smtpRepository.list(ws)).filter((a) => (a as any).provider != null);
    const mailboxes = (await emailAccountRepository.list(ws))
      .filter((a: any) => a.provider !== "ses" && !a.deletedAt)
      .map((a: any) => ({ id: a.id, email: a.email, provider: a.provider, isActive: a.isActive }));
    res.json({ success: true, count: legacy.length + mailboxes.length, accounts: [...legacy, ...mailboxes] });
  }

  /**
   * Queue a one-shot inbox sync for every active, receive-capable mailbox in
   * the workspace. Previously a 501 stub even though the IMAP/Gmail/Graph
   * sync worker (mailboxSyncQueue) has shipped.
   */
  public static async triggerManualSync(req: Request, res: Response): Promise<void> {
    const ws = (req as any).workspaceId as string | undefined;
    if (!ws) { res.status(500).json({ success: false, error: "workspace context missing" }); return; }
    const { triggerOneShotSync } = await import("../queues/mailboxSyncQueue");
    const accounts = (await emailAccountRepository.list(ws)).filter(
      (a: any) => a.provider !== "ses" && a.isActive && !a.deletedAt
    );
    const jobs: Array<{ accountId: string; jobId: string }> = [];
    for (const a of accounts) {
      jobs.push({ accountId: a.id, jobId: await triggerOneShotSync(a.id, ws) });
    }
    res.json({ success: true, queued: jobs.length, jobs });
  }
}
