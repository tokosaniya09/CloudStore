import type { RequestHandler } from 'express';
import { orgService } from '../services/org.service.ts';

/** Resolve membership from Admin Firestore for every protected request. */
export const requireOrganizationMembership = (resolveOrgId: (req: Parameters<RequestHandler>[0]) => string | undefined): RequestHandler =>
  async (req, res, next) => {
    const userId = req.authenticatedUser?.uid;
    const orgId = resolveOrgId(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required.' });
    if (!orgId) return res.status(400).json({ error: 'Organization ID is required.' });
    try {
      const membership = await orgService.getMembership(orgId, userId);
      if (!membership) return res.status(403).json({ error: 'Organization membership required.' });
      req.organizationMembership = membership;
      next();
    } catch (error) {
      next(error);
    }
  };

export const requestedOrganizationId = (req: Parameters<RequestHandler>[0]): string | undefined =>
  (req.params.id || req.query.orgId || req.body?.orgId) as string | undefined;
