import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';

import { authService } from './services/auth.service.ts';
import { fileService } from './services/file.service.ts';
import { folderService } from './services/folder.service.ts';
import { orgService } from './services/org.service.ts';
import { GrantPermissionError, RootPermissionError, sharingService } from './services/sharing.service.ts';
import type { UploadSession } from './types.js';
import { s3StorageService, localStorageManager } from './services/s3.service.ts';
import { auditService } from './services/audit.service.ts';
import { redisCache } from './services/redis.service.ts';
import { db } from './db.js';
import { requireFirebaseAuth } from './middleware/auth.middleware.ts';
import { adminAuth } from './lib/firebase-admin.ts';
import { adminFirestore } from './lib/firebase-admin.ts';
import { randomUUID } from 'crypto';
import { requireOrganizationMembership } from './middleware/organization.middleware.ts';
import { requireFilePermission } from './middleware/file-permission.middleware.ts';
import { UploadError, uploadErrorResponse } from './services/upload-errors.ts';
import { cleanupExpiredUploads as runUploadCleanup } from './services/upload-cleanup.service.ts';
import { normalizeFilename } from './services/filename-identity.ts';

async function startServer() {
  await db.init();
  const app = express();
  const PORT = 3000;

  const orgAccess = requireOrganizationMembership((req) => (req.params.id || req.query.orgId || req.body?.orgId) as string | undefined);
  const fileAccess = requireOrganizationMembership((req) => db.files.get(req.params.id)?.organizationId);
  const folderAccess = requireOrganizationMembership((req) => db.folders.get(req.params.id)?.organizationId);
  const fileOrFolderAccess = requireOrganizationMembership((req) => {
    const file = req.body?.fileId ? db.files.get(req.body.fileId) : undefined;
    const folder = req.body?.folderId ? db.folders.get(req.body.folderId) : undefined;
    if (file && folder && file.organizationId !== folder.organizationId) return undefined;
    return file?.organizationId || folder?.organizationId;
  });
  const validatePermissionGrantTarget: express.RequestHandler = (req, res, next) => {
    const { fileId, folderId } = req.body ?? {};
    const hasFileId = fileId !== undefined && fileId !== null;
    const hasFolderId = folderId !== undefined && folderId !== null;

    if (hasFileId === hasFolderId) {
      return res.status(400).json({ error: 'Specify exactly one of fileId or folderId' });
    }

    const resourceId = hasFileId ? fileId : folderId;
    if (typeof resourceId !== 'string' || resourceId.trim() === '') {
      return res.status(400).json({ error: 'Resource ID must be a non-empty string' });
    }

    const resourceExists = hasFileId ? db.files.has(resourceId) : db.folders.has(resourceId);
    if (!resourceExists) {
      return res.status(404).json({ error: hasFileId ? 'File not found' : 'Folder not found' });
    }

    next();
  };
  const uploadSessions = adminFirestore.collection('uploadSessions');
  const cleanupExpiredUploads = () => runUploadCleanup({
    firestore: adminFirestore, uploadSessions, db, s3: s3StorageService, fileService,
    authorizeTarget: (userId, organizationId, folderId, targetFileId) => authorizeUploadTarget(userId, organizationId, folderId, targetFileId),
  });

  app.post('/api/v1/maintenance/uploads/cleanup', requireFirebaseAuth, async (req, res) => {
    const actor = db.users.get(req.authenticatedUser!.uid);
    if (actor?.systemRole !== 'ADMIN') return res.status(403).json({ error: 'System administrator required.' });
    try {
      res.json(await cleanupExpiredUploads());
    } catch (error) {
      console.error('Expired upload cleanup failed:', error);
      const response = uploadErrorResponse(error);
      res.status(response.status).json({ error: response.message });
    }
  });

  const authorizeUploadTarget = async (userId: string, organizationId: string, folderId: string | null, targetFileId?: string | null): Promise<boolean> => {
    const organizationSnapshot = await adminFirestore.collection('organizations').doc(organizationId).get();
    if (!organizationSnapshot.exists) return false;
    let fileAllowed = true;
    if (targetFileId) {
      const fileSnapshot = await adminFirestore.collection('files').doc(targetFileId).get();
      const file = fileSnapshot.data();
      if (!fileSnapshot.exists || file?.organizationId !== organizationId || file?.isDeleted) return false;
      fileAllowed = ['EDIT', 'OWNER'].includes((await sharingService.getEffectivePermission(userId, targetFileId)) || '');
    }
    let destinationAllowed: boolean;
    if (folderId) {
      const folderSnapshot = await adminFirestore.collection('folders').doc(folderId).get();
      const folder = folderSnapshot.data();
      if (!folderSnapshot.exists || folder?.organizationId !== organizationId || folder?.isDeleted) return false;
      destinationAllowed = ['EDIT', 'OWNER'].includes((await sharingService.getEffectivePermission(userId, undefined, folderId)) || '');
    } else {
      destinationAllowed = await sharingService.hasOrganizationRootPermission(userId, organizationId, 'EDIT');
    }
    return fileAllowed && destinationAllowed;
  };
  const resolveUpload = async (req: Request, res: Response, states: UploadSession['status'][], recheckTarget = true) => {
    const sessionId = String(req.body?.sessionId || req.query.sessionId || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) { res.status(400).json({ error: 'Valid upload session ID is required.' }); return; }
    const snapshot = await uploadSessions.doc(sessionId).get();
    if (!snapshot.exists) { res.status(404).json({ error: 'Upload session not found.' }); return; }
    const session = snapshot.data() as UploadSession;
    if (session.ownerUid !== req.authenticatedUser?.uid) { res.status(403).json({ error: 'Upload session owner required.' }); return; }
    if (!states.includes(session.status)) { res.status(409).json({ error: 'Upload session is not valid for this operation.' }); return; }
    const expectedFolderPath = session.folderId || 'root';
    if (session.sessionId !== sessionId || !session.organizationId || !session.ownerUid
      || typeof session.s3UploadId !== 'string' || session.s3UploadId.length < 1 || session.s3UploadId.length > 2048
      || typeof session.storageKey !== 'string'
      || !session.storageKey.startsWith(`orgs/${session.organizationId}/folders/${expectedFolderPath}/`)
      || session.storageKey.split('/').includes('..')) {
      res.status(400).json({ error: 'Upload session metadata is invalid.' });
      return;
    }
    if (session.status !== 'completed' && session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
      res.status(409).json({ error: 'Upload session has expired.' });
      return;
    }
    if (recheckTarget) {
      try {
        if (session.targetFileId) {
          const target = await adminFirestore.collection('files').doc(session.targetFileId).get();
          if (!target.exists || target.data()?.isDeleted || target.data()?.organizationId !== session.organizationId) {
            res.status(404).json({ error: 'Upload target file not found.' });
            return;
          }
        } else if (session.folderId) {
          const target = await adminFirestore.collection('folders').doc(session.folderId).get();
          if (!target.exists || target.data()?.isDeleted || target.data()?.organizationId !== session.organizationId) {
            res.status(404).json({ error: 'Upload destination folder not found.' });
            return;
          }
        } else {
          const target = await adminFirestore.collection('organizations').doc(session.organizationId).get();
          if (!target.exists) { res.status(404).json({ error: 'Upload organization not found.' }); return; }
        }
        const authorized = await authorizeUploadTarget(req.authenticatedUser!.uid, session.organizationId, session.folderId || null, session.targetFileId);
        if (!authorized) { res.status(403).json({ error: 'Upload destination permission required.' }); return; }
      } catch (error) {
        console.error('Upload destination authorization failed:', error);
        res.status(503).json({ error: 'Could not verify upload destination permission.' });
        return;
      }
    }
    return { sessionId, session };
  };

  app.use('/api/v1/files/upload-chunk', express.raw({ type: '*/*', limit: '100mb' }));
  app.use('/api/upload/chunk', express.raw({ type: '*/*', limit: '100mb' }));
  app.use('/api/v1/files/upload-binary', express.raw({ type: '*/*', limit: '100mb' }));
  app.use('/api/upload/binary', express.raw({ type: '*/*', limit: '100mb' }));
  app.use(express.json({ limit: '50mb' }));

  // Rate Limiting Middleware
  app.use((req: Request, res: Response, next: NextFunction) => {
    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';
    const limit = redisCache.checkRateLimit(clientIp, 150, 60);
    if (!limit.allowed) {
      return res.status(429).json({ error: 'Too many requests. Rate limit exceeded.' });
    }
    next();
  });

  // --- API ROUTES ---

  // Public API exceptions are limited to health and share-token endpoints.
  // All other API paths, including legacy upload aliases, require Firebase identity.
  app.use('/api', (req, res, next) => {
    const pathname = req.originalUrl.split('?')[0];
    const isReadRequest = req.method === 'GET' || req.method === 'HEAD';
    const isHealthCheck = isReadRequest && pathname === '/api/v1/health';
    const isPublicShareRead = isReadRequest
      && /^\/api\/v1\/sharing\/public\/[^/]+(?:\/download)?\/?$/.test(pathname);

    if (isHealthCheck || isPublicShareRead) {
      return next();
    }

    return requireFirebaseAuth(req, res, next);
  });

  // Health check
  app.get('/api/v1/health', (req, res) => {
    res.json({ status: 'ok', service: 'CloudStore API Gateway', timestamp: new Date().toISOString() });
  });

  // Firebase handles credentials. CloudStore profile provisioning is a later phase;
  // do not expose legacy endpoints that mint fake tokens or accept client-selected roles.
  app.post(['/api/v1/auth/login', '/api/v1/auth/register'], (_req, res) => {
    res.status(410).json({
      error: 'Firebase Authentication handles sign-in. CloudStore profile provisioning is not available yet.',
    });
  });

  app.post('/api/v1/auth/provision', async (req, res) => {
    try {
      const firebaseUser = await adminAuth.getUser(req.authenticatedUser!.uid);
      if (!firebaseUser.email || !firebaseUser.emailVerified) {
        return res.status(400).json({ error: 'A verified Firebase email is required to create a CloudStore profile.' });
      }
      const result = await db.provisionFirebaseUser(firebaseUser);
      return res.status(result.created ? 201 : 200).json({
        user: result.user,
        organization: result.organization,
        membership: result.membership,
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'PROVISIONING_STATE_CONFLICT') {
        return res.status(409).json({ error: 'Existing CloudStore provisioning records are incomplete or inconsistent.' });
      }
      if (err instanceof Error && err.message === 'FIREBASE_EMAIL_NOT_VERIFIED') {
        return res.status(400).json({ error: 'A verified Firebase email is required to create a CloudStore profile.' });
      }
      console.error('Firebase user provisioning failed:', err);
      return res.status(500).json({ error: 'Could not provision your CloudStore profile.' });
    }
  });

  app.get('/api/v1/auth/me', (req, res) => {
    const userId = req.authenticatedUser!.uid;
    const user = authService.getUserById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  });

  // 2. Organization Routes
  app.get('/api/v1/orgs', async (req, res, next) => {
    try { res.json(await orgService.getOrganizationsForUser(req.authenticatedUser!.uid)); } catch (error) { next(error); }
  });

  app.get('/api/v1/orgs/:id', orgAccess, (req, res) => {
    const org = orgService.getOrganizationById(req.params.id);
    if (!org) return res.status(404).json({ error: 'Organization not found' });
    res.json(org);
  });

  app.get('/api/v1/orgs/:id/members', orgAccess, (req, res) => {
    res.json(orgService.getOrgMembers(req.params.id));
  });

  app.post('/api/v1/orgs/:id/invite', orgAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const { email, role } = req.body;
      const member = await orgService.inviteMember(req.params.id, email, role, actorUserId);
      res.status(201).json(member);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.patch('/api/v1/orgs/:id/quota', orgAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const { storageQuotaBytes } = req.body;
      const org = await orgService.updateStorageQuota(req.params.id, Number(storageQuotaBytes), actorUserId);
      res.json(org);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  const requireOrganizationOwner: express.RequestHandler = async (req, res, next) => {
    try {
      if (typeof req.params.id !== 'string' || !req.params.id.trim() || req.params.id.includes('/')) {
        return res.status(400).json({ error: 'Organization ID is invalid.' });
      }
      const snapshot = await adminFirestore.collection('organizations').doc(req.params.id).get();
      if (!snapshot.exists) return res.status(404).json({ error: 'Organization not found.' });
      if (snapshot.data()?.ownerId !== req.authenticatedUser?.uid) {
        return res.status(403).json({ error: 'Only the organization owner can manage root permissions.' });
      }
      next();
    } catch (error) {
      console.error('Authoritative organization owner lookup failed:', error);
      res.status(503).json({ error: 'Could not verify organization ownership.' });
    }
  };

  app.get('/api/v1/orgs/:id/root-permissions', requireOrganizationOwner, async (req, res) => {
    try {
      res.json(await sharingService.listOrganizationRootPermissions(req.params.id));
    } catch (error) {
      if (error instanceof RootPermissionError) return res.status(404).json({ error: error.message });
      console.error('Root permission listing failed:', error);
      return res.status(500).json({ error: 'Could not list root permissions.' });
    }
  });

  app.post('/api/v1/orgs/:id/root-permissions', requireOrganizationOwner, async (req, res) => {
    try {
      const { granteeType, granteeId, permissionLevel } = req.body ?? {};
      const permission = await sharingService.grantOrganizationRootPermission(
        req.params.id, granteeType, granteeId, permissionLevel, req.authenticatedUser!.uid,
        { id: randomUUID(), actorId: req.authenticatedUser!.uid, action: 'ROOT_PERMISSION_GRANTED', resourceType: 'ORG', resourceId: req.params.id,
          details: { permissionId: `${req.params.id}_${granteeType}_${granteeId}`, granteeType, granteeId, permissionLevel }, ipAddress: req.ip, createdAt: new Date().toISOString() });
      res.status(201).json(permission);
    } catch (error) {
      if (error instanceof RootPermissionError) {
        const status = error.code === 'INVALID_INPUT' ? 400 : error.code === 'DUPLICATE' ? 409 : error.code === 'FORBIDDEN' ? 403 : 404;
        return res.status(status).json({ error: error.message });
      }
      console.error('Root permission grant failed:', error);
      return res.status(500).json({ error: 'Could not grant root permission.' });
    }
  });

  app.delete('/api/v1/orgs/:id/root-permissions/:permissionId', requireOrganizationOwner, async (req, res) => {
    try {
      await sharingService.revokeOrganizationRootPermission(req.params.id, req.params.permissionId,
        { id: randomUUID(), actorId: req.authenticatedUser!.uid, action: 'ROOT_PERMISSION_REVOKED', resourceType: 'ORG', resourceId: req.params.id,
          details: { permissionId: req.params.permissionId }, ipAddress: req.ip, createdAt: new Date().toISOString() });
      res.json({ status: 'revoked' });
    } catch (error) {
      if (error instanceof RootPermissionError) {
        const status = error.code === 'FORBIDDEN' ? 403 : error.code === 'INVALID_INPUT' ? 400 : 404;
        return res.status(status).json({ error: error.message });
      }
      console.error('Root permission revocation failed:', error);
      return res.status(500).json({ error: 'Could not revoke root permission.' });
    }
  });

  // 3. Folder Routes (Materialized Path Pattern)
  app.get('/api/v1/folders', async (req, res) => {
    const orgId = (req.query.orgId as string) || 'org-101';
    try {
      const folders = folderService.getFoldersInOrg(orgId);
      res.json(await sharingService.filterVisibleResources(req.authenticatedUser!.uid, folders, 'FOLDER'));
    } catch (error) {
      console.error('Folder visibility check failed:', error);
      res.status(500).json({ error: 'Could not retrieve folders.' });
    }
  });

  app.post('/api/v1/folders', async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const { name, parentId, orgId } = req.body;
      const targetOrgId = parentId ? db.folders.get(parentId)?.organizationId : orgId;
      if (!targetOrgId || !db.organizations.has(targetOrgId)) return res.status(404).json({ error: 'Organization not found.' });
      const authorized = parentId
        ? ['EDIT', 'OWNER'].includes((await sharingService.getEffectivePermission(actorUserId, undefined, parentId)) || '')
        : await sharingService.hasOrganizationRootPermission(actorUserId, targetOrgId, 'EDIT');
      if (!authorized) return res.status(403).json({ error: 'Folder creation permission required.' });
      const folder = await folderService.createFolder(name, parentId || null, targetOrgId, actorUserId);
      res.status(201).json(folder);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/v1/folders/:id/move', folderAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const { targetParentId, orgId } = req.body;
      const folder = await folderService.moveFolder(req.params.id, targetParentId, orgId || 'org-101', actorUserId);
      res.json(folder);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/v1/folders/:id', folderAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const orgId = (req.query.orgId as string) || 'org-101';
      const result = await folderService.deleteFolderRecursive(req.params.id, orgId, actorUserId);
      res.json({ message: 'Folder and contents deleted', ...result });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // 4. S3 Direct Upload & File Management Routes
  // Upload Initiate
  app.post(['/api/v1/files/upload-init', '/api/upload/initiate'], async (req, res) => {
    let createdUpload: { key: string; uploadId: string } | undefined;
    try {
      const { fileName, contentType, folderId, orgId, size } = req.body ?? {};
      if (typeof fileName !== 'string' || !fileName.trim() || (contentType !== undefined && typeof contentType !== 'string')
        || !Number.isSafeInteger(size) || size < 0 || (folderId !== null && folderId !== undefined && typeof folderId !== 'string')) {
        throw new UploadError('INVALID', 'Upload metadata is invalid.');
      }
      const actorUserId = req.authenticatedUser!.uid;
      let actualOrgId: string;
      if (folderId) {
        const folder = db.folders.get(folderId);
        if (!folder || folder.isDeleted) return res.status(404).json({ error: 'Folder not found.' });
        actualOrgId = folder.organizationId;
        const existing = Array.from(db.files.values()).find((candidate) => candidate.organizationId === actualOrgId
          && candidate.folderId === folderId && normalizeFilename(candidate.name) === normalizeFilename(fileName) && !candidate.isDeleted);
        const targetAllowed = await authorizeUploadTarget(actorUserId, actualOrgId, folderId, existing?.id);
        if (!targetAllowed) throw new UploadError('FORBIDDEN', 'Upload destination permission required.');
      } else {
        actualOrgId = orgId;
        if (typeof actualOrgId !== 'string' || !db.organizations.has(actualOrgId)) throw new UploadError('NOT_FOUND', 'Organization not found.');
        const existing = Array.from(db.files.values()).find((candidate) => candidate.organizationId === actualOrgId
          && candidate.folderId === null && normalizeFilename(candidate.name) === normalizeFilename(fileName) && !candidate.isDeleted);
        const targetAllowed = await authorizeUploadTarget(actorUserId, actualOrgId, null, existing?.id);
        if (!targetAllowed) throw new UploadError('FORBIDDEN', 'Upload destination permission required.');
      }
      const s3Key = s3StorageService.buildS3StorageKey(actualOrgId, folderId || null, fileName);
      const initData = await s3StorageService.initiateMultipartUpload(s3Key, contentType || 'application/octet-stream');
      createdUpload = { key: initData.key, uploadId: initData.uploadId };
      const sessionId = randomUUID();
      const createdAt = new Date().toISOString();
      const target = Array.from(db.files.values()).find((candidate) => candidate.organizationId === actualOrgId
        && candidate.folderId === (folderId || null) && normalizeFilename(candidate.name) === normalizeFilename(fileName) && !candidate.isDeleted);
      await uploadSessions.doc(sessionId).create({ sessionId, ownerUid: req.authenticatedUser!.uid, organizationId: actualOrgId,
        folderId: folderId || null, s3UploadId: initData.uploadId, storageKey: s3Key, status: 'active', expectedSize: size,
        targetFileId: target?.id || null, baseVersionNumber: target?.currentVersionNumber ?? null,
        baseFileSize: target?.sizeBytes ?? null, createdAt, updatedAt: createdAt,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() });
      res.json({
        sessionId,
        uploadId: initData.uploadId,
        key: initData.key,
        s3Key,
      });
    } catch (err: any) {
      if (createdUpload) {
        try { await s3StorageService.abortMultipartUpload(createdUpload.key, createdUpload.uploadId); }
        catch (cleanupError) { console.error('Could not abort multipart upload after initialization failure:', cleanupError); }
      }
      console.error('Upload initiation failed:', err);
      const response = uploadErrorResponse(err);
      res.status(response.status).json({ error: response.message });
    }
  });

  // Presign Part
  app.all(['/api/v1/files/upload-presign-part', '/api/upload/presign-part'], async (req, res) => {
    try {
      const resolved = await resolveUpload(req, res, ['active']); if (!resolved) return;
      const uploadId = resolved.session.s3UploadId;
      const key = resolved.session.storageKey;
      if ((req.body?.key || req.query.key) !== key) return res.status(400).json({ error: 'Storage key mismatch.' });
      if ((req.body?.uploadId || req.query.uploadId) !== uploadId) return res.status(400).json({ error: 'Upload ID mismatch.' });
      const partNumber = Number(req.body?.partNumber || req.query.partNumber);
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) return res.status(400).json({ error: 'Part number must be between 1 and 10000.' });
      const presign = await s3StorageService.presignMultipartChunk({ uploadId, s3Key: key, partNumber: Number(partNumber) });
      if (!s3StorageService.isUsingAwsS3()) presign.url += `&sessionId=${encodeURIComponent(resolved.sessionId)}`;
      res.json(presign);
    } catch (err: any) {
      console.error('Upload part presigning failed:', err);
      const response = uploadErrorResponse(err);
      res.status(response.status).json({ error: response.message });
    }
  });

  // Receive Chunk Data Endpoint
  app.all(['/api/v1/files/upload-chunk', '/api/upload/chunk'], async (req, res) => {
    try {
      const resolved = await resolveUpload(req, res, ['active']); if (!resolved) return;
      const uploadId = resolved.session.s3UploadId;
      if (req.query.key !== resolved.session.storageKey || req.query.uploadId !== uploadId) return res.status(400).json({ error: 'Upload identifiers do not match session.' });
      const partNumber = Number(req.query.partNumber || req.body?.partNumber || 1);
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) return res.status(400).json({ error: 'Invalid part number.' });
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body?.chunkData || '', 'base64');
      localStorageManager.saveChunk(uploadId, partNumber, buf);
      res.json({ status: 'ok', partNumber });
    } catch (err: any) {
      console.error('Upload chunk handling failed:', err);
      const response = uploadErrorResponse(err);
      res.status(response.status).json({ error: response.message });
    }
  });

  // Receive Binary File Endpoint
  app.all(['/api/v1/files/upload-binary', '/api/upload/binary'], async (req, res) => {
    try {
      const resolved = await resolveUpload(req, res, ['active']); if (!resolved) return;
      const key = resolved.session.storageKey;
      if (req.query.key !== key || req.query.uploadId !== resolved.session.s3UploadId) return res.status(400).json({ error: 'Upload identifiers do not match session.' });
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      localStorageManager.saveFileBuffer(key, buf);
      res.json({ status: 'ok', key });
    } catch (err: any) {
      console.error('Upload binary handling failed:', err);
      const response = uploadErrorResponse(err);
      res.status(response.status).json({ error: response.message });
    }
  });

  // File MIME Type Helper
  const getFileMimeType = (filename: string): string => {
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    const map: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      bmp: 'image/bmp',
      ico: 'image/x-icon',
      pdf: 'application/pdf',
      txt: 'text/plain; charset=utf-8',
      md: 'text/markdown; charset=utf-8',
      json: 'application/json; charset=utf-8',
      csv: 'text/csv; charset=utf-8',
      html: 'text/html; charset=utf-8',
      css: 'text/css; charset=utf-8',
      js: 'application/javascript; charset=utf-8',
      ts: 'text/plain; charset=utf-8',
      tsx: 'text/plain; charset=utf-8',
      xml: 'application/xml; charset=utf-8',
      mp4: 'video/mp4',
      webm: 'video/webm',
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      zip: 'application/zip',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    };
    return map[ext] || 'application/octet-stream';
  };

  // Stream File Content
  app.get(['/api/v1/files/content', '/api/files/content'], requireFilePermission('VIEW'), async (req, res) => {
    const fileId = String(req.query.fileId || '');
    if (!fileId) return res.status(404).json({ error: 'File not found.' });
    try {
      const snapshot = await adminFirestore.collection('files').doc(fileId).get();
      if (!snapshot.exists) return res.status(404).json({ error: 'File not found.' });
      const file = snapshot.data() as { id: string; name: string; organizationId: string; s3StorageKey: string; isDeleted: boolean };
      if (!file || file.id !== fileId || file.isDeleted || !file.s3StorageKey) return res.status(404).json({ error: 'File not found.' });
      const filename = file.name;
    const isDownload = req.query.download === 'true';
    let mimeType = getFileMimeType(filename);
      const buf = localStorageManager.getFileBuffer(file.s3StorageKey);

    const disposition = isDownload ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(filename)}"`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

      if (!buf) return res.status(404).json({ error: 'File content unavailable.' });
      res.setHeader('Content-Type', mimeType);
      res.send(buf);
    } catch (error) {
      console.error('File content retrieval failed:', error);
      res.status(500).json({ error: 'Could not retrieve file content.' });
    }
  });

  // Clear All Demo Data Endpoint
  app.post('/api/v1/data/clear', requireFirebaseAuth, async (req, res) => {
    if (process.env.NODE_ENV !== 'development') return res.status(404).json({ error: 'Not found.' });
    if (db.users.get(req.authenticatedUser!.uid)?.systemRole !== 'ADMIN') {
      return res.status(403).json({ error: 'System administrator required.' });
    }
    try {
      await db.clearAllData();
      localStorageManager.clearAll();
      res.json({ status: 'cleared', message: 'All demo data wiped successfully' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Complete Upload
  app.post(['/api/v1/files/upload-complete', '/api/upload/complete'], async (req, res) => {
    let claimedSessionId: string | undefined;
    let completionClaimId: string | undefined;
    try {
      const resolved = await resolveUpload(req, res, ['active', 'recovery_required', 'completed'], false); if (!resolved) return;
      if (resolved.session.status === 'completed' && resolved.session.resultFileId) {
        const saved = await adminFirestore.collection('files').doc(resolved.session.resultFileId).get();
        if (!saved.exists) throw new UploadError('UNAVAILABLE', 'Completed upload metadata is unavailable.');
        return res.status(201).json({ status: 'completed', file: saved.data() });
      }
      if (req.body.key !== resolved.session.storageKey || req.body.uploadId !== resolved.session.s3UploadId) return res.status(400).json({ error: 'Upload identifiers do not match session.' });
      const fileName = req.body.fileName;
      const expectedSize = req.body.size;
      const mimeType = req.body.mimeType;
      const extension = req.body.extension;
      if (typeof fileName !== 'string' || !fileName.trim() || !Number.isSafeInteger(expectedSize) || expectedSize < 0
        || typeof mimeType !== 'string' || !mimeType || typeof extension !== 'string' || !extension
        || (resolved.session.expectedSize !== undefined && expectedSize !== resolved.session.expectedSize)) {
        throw new UploadError('INVALID', 'Upload completion metadata is invalid or does not match the initiated upload.');
      }
      if (!Array.isArray(req.body.parts) || req.body.parts.length < (expectedSize === 0 ? 0 : 1) || req.body.parts.length > 10_000
        || req.body.parts.some((part: any, index: number) => !Number.isInteger(part?.PartNumber)
          || part.PartNumber !== index + 1 || typeof part.ETag !== 'string' || !part.ETag.trim() || part.ETag.length > 1024)) {
        return res.status(400).json({ error: 'Multipart completion parts are invalid.' });
      }
      claimedSessionId = resolved.sessionId;
      completionClaimId = randomUUID();
      await adminFirestore.runTransaction(async (transaction) => {
        const ref = uploadSessions.doc(resolved.sessionId);
        const current = await transaction.get(ref);
        const currentData = current.data() as UploadSession | undefined;
        if (!current.exists || !['active', 'recovery_required'].includes(currentData?.status || '')
          || current.data()?.ownerUid !== req.authenticatedUser!.uid
          || current.data()?.organizationId !== resolved.session.organizationId
          || current.data()?.folderId !== resolved.session.folderId
          || current.data()?.storageKey !== resolved.session.storageKey
          || current.data()?.s3UploadId !== resolved.session.s3UploadId) {
          throw new UploadError('CONFLICT', 'Upload session is no longer available for completion.');
        }
        const metadata = { fileName, extension, mimeType, expectedSize };
        if (currentData?.completionMetadata && JSON.stringify(currentData.completionMetadata) !== JSON.stringify(metadata)) {
          throw new UploadError('CONFLICT', 'Upload completion metadata cannot be changed during recovery.');
        }
        transaction.update(ref, { status: 'completing', completionClaimId, completionMetadata: metadata,
          completionStartedAt: new Date().toISOString(), completionLeaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(), updatedAt: new Date().toISOString() });
      });
      const actorUserId = req.authenticatedUser!.uid;

      // Recheck both the existing file and its persisted destination immediately
      // before finalization; recovery and ordinary completion use the same policy.
      if (!await authorizeUploadTarget(actorUserId, resolved.session.organizationId,
        resolved.session.folderId || null, resolved.session.targetFileId)) {
        throw new UploadError('FORBIDDEN', 'Upload target and destination permission is required.');
      }

      const file = await fileService.completeFileUpload(actorUserId, {
        reservationId: resolved.sessionId,
        completionClaimId,
        uploadId: resolved.session.s3UploadId,
        s3Key: resolved.session.storageKey,
        fileName,
        extension,
        mimeType,
        sizeBytes: expectedSize,
        folderId: resolved.session.folderId || null,
        orgId: resolved.session.organizationId,
        parts: req.body.parts,
        baseFileSize: resolved.session.baseFileSize,
        objectAlreadyCompleted: resolved.session.objectCompleted === true,
      });

      res.status(201).json({ status: 'completed', file });
    } catch (err: any) {
      if (claimedSessionId) {
        try {
          const ref = uploadSessions.doc(claimedSessionId);
          const current = await ref.get();
          if (current.exists && current.data()?.status === 'completing'
            && current.data()?.completionClaimId === completionClaimId) {
            const code = err instanceof UploadError ? err.code : undefined;
            const terminal = code === 'INVALID' || code === 'FORBIDDEN' || code === 'CONFLICT' || code === 'QUOTA' || code === 'NOT_FOUND';
            await ref.update({ status: terminal ? 'failed' : 'recovery_required', failureAt: new Date().toISOString(), updatedAt: new Date().toISOString(), failureMessage: 'Upload finalization requires retry or cleanup.' });
          }
        } catch (stateError) { console.error(`Could not save completion recovery state for ${claimedSessionId}:`, stateError); }
      }
      console.error(`Upload completion failed${claimedSessionId ? ` for session ${claimedSessionId}` : ''}:`, err);
      const response = uploadErrorResponse(err);
      res.status(response.status).json({ error: response.message });
    }
  });

  // Abort Upload
  app.post(['/api/v1/files/upload-abort', '/api/upload/abort'], async (req, res) => {
    try {
      const resolved = await resolveUpload(req, res, ['active'], false); if (!resolved) return;
      await adminFirestore.runTransaction(async (transaction) => {
        const ref = uploadSessions.doc(resolved.sessionId);
        const current = await transaction.get(ref);
        if (!current.exists || current.data()?.status !== 'active'
          || current.data()?.ownerUid !== req.authenticatedUser!.uid) throw new UploadError('CONFLICT', 'Upload session is no longer active.');
        transaction.update(ref, { status: 'aborting', abortStartedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      });
      await s3StorageService.abortMultipartUpload(resolved.session.storageKey, resolved.session.s3UploadId);
      await uploadSessions.doc(resolved.sessionId).update({ status: 'aborted', abortedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      res.json({ status: 'aborted', message: 'Multipart upload aborted' });
    } catch (err: any) {
      const sessionId = String(req.body?.sessionId || '');
      if (/^[0-9a-f-]{36}$/i.test(sessionId)) {
        try {
          const ref = uploadSessions.doc(sessionId);
          const current = await ref.get();
          if (current.exists && current.data()?.status === 'aborting') {
            await ref.update({ status: 'failed', updatedAt: new Date().toISOString(), failureMessage: 'Upload abort requires retry.' });
          }
        } catch (stateError) { console.error(`Could not save abort recovery state for ${sessionId}:`, stateError); }
      }
      console.error('Upload abort failed:', err);
      const response = uploadErrorResponse(err);
      res.status(response.status).json({ error: response.message });
    }
  });

  // Search Files
  app.get('/api/v1/files/search', async (req, res) => {
    const orgId = (req.query.orgId as string) || 'org-101';
    const query = (req.query.query as string) || '';
    try {
      const files = fileService.searchFiles(orgId, query);
      res.json(await sharingService.filterVisibleResources(req.authenticatedUser!.uid, files, 'FILE'));
    } catch (error) {
      console.error('File search visibility check failed:', error);
      res.status(500).json({ error: 'Could not search files.' });
    }
  });

  // Get File Versions & Rollback
  app.get('/api/v1/files/:id/versions', requireFilePermission('VIEW'), (req, res) => {
    res.json(fileService.getFileVersions(req.params.id));
  });

  app.post('/api/v1/files/:id/rollback', fileAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const { versionNumber } = req.body;
      const result = await fileService.rollbackFileVersion(req.params.id, Number(versionNumber), actorUserId);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Pre-Signed Download URL
  app.get('/api/v1/files/:id/download', requireFilePermission('VIEW'), async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const isDownload = req.query.download === 'true';
      const downloadUrl = await fileService.createDownloadUrl(req.params.id, actorUserId, isDownload);
      res.json({ downloadUrl });
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  // Delete & Restore File
  app.delete('/api/v1/files/:id', fileAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      await fileService.deleteFile(req.params.id, actorUserId);
      res.json({ message: 'File moved to trash' });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/v1/files/:id/permanent', fileAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      await fileService.permanentDeleteFile(req.params.id, actorUserId);
      res.json({ message: 'File permanently deleted' });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/v1/files/:id/restore', fileAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      await fileService.restoreFile(req.params.id, actorUserId);
      res.json({ message: 'File restored from trash' });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Folder Restore & Permanent Delete
  app.post('/api/v1/folders/:id/restore', folderAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const orgId = (req.query.orgId as string) || (req.body.orgId as string) || 'org-101';
      const result = await folderService.restoreFolderRecursive(req.params.id, orgId, actorUserId);
      res.json({ message: 'Folder restored from trash', ...result });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/v1/folders/:id/permanent', folderAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const orgId = (req.query.orgId as string) || 'org-101';
      await folderService.permanentDeleteFolder(req.params.id, orgId, actorUserId);
      res.json({ message: 'Folder permanently deleted' });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Trash collection & Empty Trash
  app.get('/api/v1/trash', orgAccess, async (req, res) => {
    try {
      const orgId = (req.query.orgId as string) || 'org-101';
      const files = await sharingService.filterVisibleResources(
        req.authenticatedUser!.uid, fileService.getTrashFiles(orgId), 'FILE');
      const folders = await sharingService.filterVisibleResources(
        req.authenticatedUser!.uid, folderService.getTrashFolders(orgId), 'FOLDER');
      res.json({ files, folders });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/v1/trash/empty', orgAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const orgId = (req.query.orgId as string) || (req.body.orgId as string) || 'org-101';
      const result = await fileService.emptyTrash(orgId, actorUserId);
      res.json({ message: 'Trash emptied successfully', ...result });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // 5. Sharing Routes
  app.post('/api/v1/sharing/grant', validatePermissionGrantTarget, fileOrFolderAccess, async (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const { fileId, folderId, granteeType, granteeId, permissionLevel } = req.body;
      const effectivePermission = await sharingService.getEffectivePermission(actorUserId, fileId || undefined, folderId || undefined);
      const resource = fileId ? db.files.get(fileId) : db.folders.get(folderId);
      if (resource?.ownerId !== actorUserId && effectivePermission !== 'OWNER') {
        res.status(403).json({ error: 'Sharing management permission required.' });
        return;
      }
      const perm = await sharingService.grantPermission(
        fileId || null,
        folderId || null,
        granteeType,
        granteeId,
        permissionLevel,
        actorUserId
      );
      res.status(201).json(perm);
    } catch (err: any) {
      if (err instanceof GrantPermissionError) {
        const status = err.code === 'INVALID_INPUT' ? 400 : 404;
        res.status(status).json({ error: err.message });
        return;
      }
      console.error('Failed to persist sharing permission:', err);
      res.status(500).json({ error: 'Failed to save sharing permission' });
    }
  });

  app.post('/api/v1/sharing/public', fileOrFolderAccess, (req, res) => {
    try {
      const actorUserId = req.authenticatedUser!.uid;
      const { fileId, folderId, permissionLevel, expiresInDays, maxDownloads } = req.body;
      const share = sharingService.createPublicShare(
        fileId || null,
        folderId || null,
        actorUserId,
        permissionLevel || 'VIEW',
        expiresInDays ? Number(expiresInDays) : 7,
        maxDownloads ? Number(maxDownloads) : 100
      );
      res.status(201).json(share);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/v1/sharing/public/:token', (req, res) => {
    try {
      const share = sharingService.getPublicShare(req.params.token);
      let file = null;
      let folder = null;
      if (share.fileId) file = db.files.get(share.fileId);
      if (share.folderId) folder = db.folders.get(share.folderId);
      res.json({ share, file, folder });
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  app.get('/api/v1/sharing/public/:token/download', async (req, res) => {
    try {
      const share = sharingService.getPublicShare(req.params.token);
      if (!share.fileId) throw new Error('Share link does not target a file');
      const file = db.files.get(share.fileId);
      if (!file) throw new Error('File not found');

      sharingService.recordPublicDownload(req.params.token);
      const downloadUrl = await s3StorageService.generatePreSignedDownloadUrl(file.s3StorageKey, file.name, true, 60, file.id);
      res.json({ downloadUrl, file });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // 6. Audit & Notification Routes
  app.get('/api/v1/audit/logs', orgAccess, (req, res) => {
    const { actorId, action, limit } = req.query;
    res.json(auditService.getAuditLogs(actorId as string, action as string, limit ? Number(limit) : 50));
  });

  app.get('/api/v1/notifications', (req, res) => {
    const userId = req.authenticatedUser!.uid;
    res.json(auditService.getNotificationsForUser(userId));
  });

  app.patch('/api/v1/notifications/:id/read', (req, res) => {
    auditService.markNotificationAsRead(req.params.id);
    res.json({ status: 'success' });
  });

  // 7. Analytics Dashboard Route
  app.get('/api/v1/analytics/summary', orgAccess, (req, res) => {
    const orgId = (req.query.orgId as string) || 'org-101';
    const org = db.organizations.get(orgId);
    const files = Array.from(db.files.values()).filter((f) => f.organizationId === orgId && !f.isDeleted);
    const folders = Array.from(db.folders.values()).filter((f) => f.organizationId === orgId && !f.isDeleted);

    const fileTypeCounts: Record<string, number> = {};
    files.forEach((f) => {
      fileTypeCounts[f.extension] = (fileTypeCounts[f.extension] || 0) + 1;
    });

    const activeUsers = Array.from(db.users.values());

    res.json({
      organization: org,
      totalFiles: files.length,
      totalFolders: folders.length,
      totalStorageUsedBytes: org ? org.storageUsedBytes : 0,
      totalStorageQuotaBytes: org ? org.storageQuotaBytes : 0,
      fileTypeDistribution: fileTypeCounts,
      totalAuditEvents: db.auditLogs.length,
      activeUsersCount: activeUsers.length,
    });
  });

  // --- VITE MIDDLEWARE FOR FRONTEND SERVING ---
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CloudStore Enterprise Server running on http://0.0.0.0:${PORT}`);
  });

  // The deployment runs this Express process as a long-lived service. Each instance
  // may invoke cleanup; the Firestore transaction claim makes the work distributed-safe.
  const cleanupTimer = setInterval(() => {
    cleanupExpiredUploads().catch((error) => console.error('Scheduled upload cleanup failed:', error));
  }, 6 * 60 * 60 * 1000);
  cleanupTimer.unref();
  cleanupExpiredUploads().catch((error) => console.error('Startup upload cleanup failed:', error));
}

startServer().catch((error) => {
  console.error('CloudStore server startup failed:', error);
  process.exit(1);
});
