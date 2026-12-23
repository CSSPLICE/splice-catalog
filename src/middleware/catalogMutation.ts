import { Request, Response, NextFunction } from 'express';
import { roles } from './middleware.js';

// Share deletion's AJAX JSON/origin checks with editing. Never trust Host or
// forwarded headers to establish the application's configured origin.
export function requireCatalogMutation(operation: 'Deletion' | 'Update' | 'Creation') {
  return (req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-store');
    const rolesClaim = req.oidc?.user?.['https://roles'];
    if (!Array.isArray(rolesClaim) || !rolesClaim.includes(roles.admin)) {
      return res.status(403).json({ success: false, message: 'Administrator role required.' });
    }
    let applicationOrigin: string;
    try {
      const applicationUrl = new URL(process.env.baseURL || '');
      if (!['http:', 'https:'].includes(applicationUrl.protocol)) throw new Error('Invalid application origin');
      applicationOrigin = applicationUrl.origin;
    } catch {
      return res.status(503).json({
        success: false,
        message: `Catalog ${operation.toLowerCase()} is unavailable: application origin is not configured.`,
      });
    }
    if (
      req.get('origin') !== applicationOrigin ||
      req.get('sec-fetch-site') === 'cross-site' ||
      req.get('x-splice-csrf') !== '1' ||
      !req.is('application/json')
    ) {
      return res.status(403).json({
        success: false,
        message: `${operation} requires a same-origin catalog request. Reload the page and try again.`,
      });
    }
    next();
  };
}
