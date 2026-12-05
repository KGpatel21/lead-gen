/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Request, Response } from "express";
import { senderPoolRepository, emailAccountRepository, campaignRepository, PoolStrategy } from "../db/repositories";
import { pool } from "../db/pool";

const STRATEGIES: PoolStrategy[] = ["round_robin", "least_used", "random", "weighted", "health"];

const wsOf = (req: Request) => (req as any).workspaceId as string | undefined;

/** 404s (and returns null) unless the pool belongs to the caller's workspace. */
async function ownedPool(req: Request, res: Response, id: string) {
  const p = await senderPoolRepository.findById(id, wsOf(req));
  if (!p) { res.status(404).json({ success: false, error: "not found" }); return null; }
  return p;
}

export class SenderPoolController {
  public static async list(req: Request, res: Response): Promise<void> {
    // Was list() with no workspace — returned every tenant's pools.
    const data = await senderPoolRepository.list(wsOf(req));
    res.json({ success: true, data });
  }

  public static async get(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const p = await ownedPool(req, res, id);
    if (!p) return;
    const members = await senderPoolRepository.listMembers(id);
    res.json({ success: true, pool: p, members });
  }

  public static async create(req: Request, res: Response): Promise<void> {
    const { name, strategy, campaignId } = req.body || {};
    if (typeof name !== "string" || !name.trim()) {
      res.status(400).json({ success: false, error: "name required" });
      return;
    }
    if (strategy && !STRATEGIES.includes(strategy)) {
      res.status(400).json({ success: false, error: `strategy must be one of ${STRATEGIES.join(", ")}` });
      return;
    }
    const workspaceId = (req as any).workspaceId as string | undefined;
    if (!workspaceId) { res.status(500).json({ success: false, error: "workspace context missing" }); return; }
    const p = await senderPoolRepository.create({ workspaceId, name: name.trim(), strategy, campaignId });
    res.status(201).json({ success: true, pool: p });
  }

  public static async update(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const { name, strategy, isActive } = req.body || {};
    if (strategy && !STRATEGIES.includes(strategy)) {
      res.status(400).json({ success: false, error: `strategy must be one of ${STRATEGIES.join(", ")}` });
      return;
    }
    if (!(await ownedPool(req, res, id))) return;
    const updated = await senderPoolRepository.update(id, { name, strategy, isActive });
    if (!updated) { res.status(404).json({ success: false, error: "not found" }); return; }
    res.json({ success: true, pool: updated });
  }

  public static async addMember(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const { accountId, weight } = req.body || {};
    if (!(await ownedPool(req, res, id))) return;
    const acct = await emailAccountRepository.findById(accountId, wsOf(req));
    if (!acct) { res.status(400).json({ success: false, error: "accountId not found" }); return; }
    const member = await senderPoolRepository.addMember(id, accountId, typeof weight === "number" ? weight : 1);
    res.status(201).json({ success: true, member });
  }

  public static async removeMember(req: Request, res: Response): Promise<void> {
    const { id, accountId } = req.params;
    if (!(await ownedPool(req, res, id))) return;
    const ok = await senderPoolRepository.removeMember(id, accountId);
    if (!ok) { res.status(404).json({ success: false, error: "not on pool" }); return; }
    res.json({ success: true });
  }

  public static async delete(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    if (!(await ownedPool(req, res, id))) return;
    await senderPoolRepository.delete(id);
    res.json({ success: true });
  }

  public static async bindToCampaign(req: Request, res: Response): Promise<void> {
    const { campaignId, poolId } = req.body || {};
    if (!campaignId || !poolId) {
      res.status(400).json({ success: false, error: "campaignId and poolId required" });
      return;
    }
    if (!(await ownedPool(req, res, poolId))) return;
    const camp = await campaignRepository.findById(campaignId, wsOf(req));
    if (!camp) { res.status(404).json({ success: false, error: "campaign not found" }); return; }
    await pool.query(
      "UPDATE campaigns SET sender_pool_id = $1, updated_at = NOW() WHERE id = $2",
      [poolId, campaignId]
    );
    res.json({ success: true });
  }
}
