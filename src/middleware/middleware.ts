import { Request, Response, NextFunction } from 'express';

export const enum roles {
  admin = 'admin',
  contributor = 'contributor',
}

/** Shared by endpoint authorization and public administrative-control visibility. */
export function hasRole(req: Request, role: roles): boolean {
  const claim = req.oidc?.user?.['https://roles'];
  return Boolean(req.oidc?.isAuthenticated() && Array.isArray(claim) && claim.includes(role));
}

/**
 * Middleware wrapper to check role of client in accessing routes
 *
 * Usage:
 * 		app.use('/route', checkRole("admin"), router)
 *
 * @param {roles} role Role required to access route
 * @returns {function} Middleware that performs the relevant checks
 */
export function checkRole(role: roles): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.oidc?.isAuthenticated()) {
      res.status(401).send('Login Required');
      return;
    }
    if (hasRole(req, role)) {
      next();
    } else res.status(403).send(`Role ${role} required to access resource`);
  };
}
