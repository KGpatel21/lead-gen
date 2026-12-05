/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from "crypto";
import { Request, Response, NextFunction } from "express";

/**
 * Per-process secret that the in-process MCP bridge sends on its loopback
 * calls to /api. Those calls are already authenticated with a per-user JWT;
 * this only stops every Claude tool call from sharing the 127.0.0.1 bucket.
 */
export const INTERNAL_CALL_SECRET = crypto.randomBytes(24).toString("hex");

/**
 * Fixed-window per-IP limiter. Each instance has its own buckets, so e.g.
 * Claude's /mcp traffic never eats into the web UI's /api allowance.
 */
export function createRateLimiter(maxPerMinute: number, keyPrefix = "") {
  const ipLimits: Record<string, { count: number; resetTime: number }> = {};
  return function limiter(req: Request, res: Response, next: NextFunction) {
    if (req.headers["x-internal-call"] === INTERNAL_CALL_SECRET) { next(); return; }
    const ip = keyPrefix + (req.ip || "127.0.0.1");
    const now = Date.now();
    if (Object.keys(ipLimits).length > 10_000) {
      for (const k of Object.keys(ipLimits)) if (ipLimits[k].resetTime < now) delete ipLimits[k];
    }
    if (!ipLimits[ip] || now > ipLimits[ip].resetTime) {
      ipLimits[ip] = { count: 1, resetTime: now + 60 * 1000 };
    } else {
      ipLimits[ip].count++;
    }
    if (ipLimits[ip].count > maxPerMinute) {
      res.setHeader("Retry-After", String(Math.ceil((ipLimits[ip].resetTime - now) / 1000)));
      res.status(429).json({ success: false, error: "Too many requests. Please wait and try again." });
      return;
    }
    next();
  };
}

/**
 * Enforces rate limiting (max 150 operations per minute per IP address).
 */
export const rateLimiter = createRateLimiter(150);
