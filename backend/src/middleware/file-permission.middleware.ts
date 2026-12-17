import type { RequestHandler } from 'express';
import { db } from '../db.js';
import { PermissionLevel } from '../types.js';
import { sharingService } from '../services/sharing.service.ts';

const permissionRank: Record<PermissionLevel, number> = { VIEW: 1, EDIT: 2, OWNER: 3 };

/** Authorize a request against its target file's effective resource permission. */
export const requireFilePermission = (minimum: PermissionLevel = 'VIEW'): RequestHandler =>
  async (req, res, next) => {
    const rawFileId = req.params.id ?? req.params.fileId ?? req.query.fileId;
    if (typeof rawFileId !== 'string' || rawFileId.trim() === '') {
      res.status(404).json({ error: 'File not found.' });
      return;
    }

    const file = db.files.get(rawFileId);
    if (!file || file.isDeleted) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }

    const userId = req.authenticatedUser?.uid;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    try {
      const permission = await sharingService.getEffectivePermission(userId, file.id);
      if (!permission || permissionRank[permission] < permissionRank[minimum]) {
        res.status(403).json({ error: 'File permission required.' });
        return;
      }
      next();
    } catch (error) {
      console.error('File permission check failed:', error);
      res.status(500).json({ error: 'Could not verify file permissions.' });
    }
  };
