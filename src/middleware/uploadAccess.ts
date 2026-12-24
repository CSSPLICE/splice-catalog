import type { NextFunction, Request, Response } from 'express';
import type { BundleActor } from '../services/BundleService.js';
import { hasRole, roles } from './middleware.js';

export function uploadActor(req: Request): BundleActor | null {
  const subject = req.oidc?.user?.sub;
  if (typeof subject !== 'string' || !subject.trim() || !req.oidc?.isAuthenticated()) return null;
  const actorRoles = [roles.admin, roles.contributor].filter((role) => hasRole(req, role));
  return actorRoles.length ? { subject, roles: actorRoles } : null;
}

export function requireUploadAccess(req: Request, res: Response, next: NextFunction) {
  if (!uploadActor(req)) {
    res.status(req.oidc?.isAuthenticated() ? 403 : 401).send('Contributor or administrator access required.');
    return;
  }
  next();
}

export function requireUploadOrigin(req: Request, res: Response, next: NextFunction) {
  let origin: string;
  try {
    const configured = new URL(process.env.baseURL || '');
    if (!['https:', 'http:'].includes(configured.protocol)) throw new Error('Unsupported application origin.');
    origin = configured.origin;
  } catch {
    res.status(503).send('Upload is unavailable because the application origin is missing.');
    return;
  }
  if (req.get('origin') !== origin || req.get('sec-fetch-site') === 'cross-site') {
    res.status(403).send('Upload requires a same-origin request.');
    return;
  }
  next();
}
