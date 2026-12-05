/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Request, Response } from "express";
import { followUpRuleRepository, campaignRepository } from "../db/repositories";

/** Follow-up rules hang off a campaign; refuse campaigns outside the caller's workspace. */
async function ownsCampaign(req: Request, res: Response): Promise<boolean> {
  const c = await campaignRepository.findById(req.params.campaignId, (req as any).workspaceId);
  if (!c) { res.status(404).json({ success: false, error: "Campaign not found." }); return false; }
  return true;
}

export class FollowUpController {
  public static async list(req: Request, res: Response): Promise<void> {
    const { campaignId } = req.params;
    if (!(await ownsCampaign(req, res))) return;
    const rows = await followUpRuleRepository.listByCampaign(campaignId);
    res.json({ success: true, data: rows });
  }

  public static async ensureDefaults(req: Request, res: Response): Promise<void> {
    const { campaignId } = req.params;
    if (!(await ownsCampaign(req, res))) return;
    const rules = await followUpRuleRepository.ensureDefaults(campaignId);
    res.json({ success: true, data: rules });
  }

  public static async setRule(req: Request, res: Response): Promise<void> {
    const { campaignId } = req.params;
    if (!(await ownsCampaign(req, res))) return;
    const { step, delayDays, subjectPrefix, bodyInstruction, isActive } = req.body || {};
    if (typeof step !== "number" || typeof delayDays !== "number") {
      res.status(400).json({ success: false, error: "step (number) and delayDays (number) required." });
      return;
    }
    const rule = await followUpRuleRepository.setRule({
      campaignId,
      step,
      delayDays,
      subjectPrefix,
      bodyInstruction,
      isActive,
    });
    res.json({ success: true, rule });
  }
}
