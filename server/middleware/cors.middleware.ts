/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * CORS for a frontend hosted elsewhere (e.g. Vercel) talking to this backend
 * (on your PC or a server).
 *
 * CORS_ORIGINS: comma-separated allowed origins; "*" wildcards are allowed in
 * the host, e.g.  https://outbound-portal.vercel.app,https://*.vercel.app
 * Same-origin and localhost dev origins always work.
 *
 * Also answers Chrome's Private Network Access preflight, which Chrome sends
 * when a public https page (Vercel) calls http://localhost on your PC.
 */

import { Request, Response, NextFunction } from "express";

function patterns(): RegExp[] {
  const raw = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || "").split(",").map((s) => s.trim()).filter(Boolean);
  return raw.map((o) => {
    const esc = o.replace(/\/+$/, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]+");
    return new RegExp(`^${esc}$`, "i");
  });
}

export function isAllowedOrigin(origin: string | undefined, host?: string): boolean {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (host && u.host === host) return true;
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return true;
  } catch {
    return false;
  }
  return patterns().some((re) => re.test(origin.replace(/\/+$/, "")));
}

export function corsMiddleware(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin, req.headers.host)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Workspace-Id, X-Requested-With");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, Retry-After");
    res.setHeader("Access-Control-Max-Age", "600");
    if (req.headers["access-control-request-private-network"] === "true") {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
  }
  if (req.method === "OPTIONS" && origin) {
    res.status(isAllowedOrigin(origin, req.headers.host) ? 204 : 403).end();
    return;
  }
  next();
}
