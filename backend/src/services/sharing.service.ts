import { db } from '../db.js';
import { AuditLog, FilePermission, OrganizationRootPermission, PublicShare, PermissionLevel, GranteeType } from '../types.js';
import { UploadError } from './upload-errors.ts';
import { kafkaService } from './kafka.service.ts';
import { orgService } from './org.service.ts';

export class GrantPermissionError extends Error {
  constructor(public readonly code: 'INVALID_INPUT' | 'RESOURCE_NOT_FOUND', message: string) {
    super(message);
    this.name = 'GrantPermissionError';
  }
}

export class RootPermissionError extends Error {
  constructor(public readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'DUPLICATE' | 'FORBIDDEN', message: string) {
    super(message);
    this.name = 'RootPermissionError';
  }
}

export class SharingService {
  /** Resolve the strongest applicable grant at the target's nearest scope. */
  public async getEffectivePermission(userId: string, fileId?: string, folderId?: string): Promise<PermissionLevel | null> {
    // Permission revocation must take effect across backend instances, not only in
    // the process-local cache. A read failure intentionally propagates (fail closed).
    await db.refreshFilePermissions();
    const file = fileId ? db.files.get(fileId) : undefined;
    const targetFolderId = folderId ?? file?.folderId ?? undefined;
    const targetFolder = targetFolderId ? db.folders.get(targetFolderId) : undefined;
    const ownerId = file?.ownerId ?? targetFolder?.ownerId;
    if (ownerId === userId) return 'OWNER';

    const folderChain: string[] = [];
    let current = targetFolder;
    const visited = new Set<string>();
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      folderChain.unshift(current.id);
      current = current.parentId ? db.folders.get(current.parentId) : undefined;
    }
    const scopedResourceIds = [...folderChain, ...(file ? [file.id] : [])];
    let effective: PermissionLevel | null = null;
    for (const resourceId of scopedResourceIds) {
      const permissions = db.filePermissions.filter((permission) =>
        permission.fileId === resourceId || permission.folderId === resourceId);
      const applicable: FilePermission[] = [];
      for (const permission of permissions) {
        const applies = permission.granteeType === 'USER'
          ? permission.granteeId === userId
          : Boolean(await orgService.getMembership(permission.granteeId, userId));
        if (applies) applicable.push(permission);
      }
      if (applicable.some((permission) => permission.isRestriction === true)) effective = null;
      else if (applicable.length) {
        const precedence: Record<PermissionLevel, number> = { VIEW: 1, EDIT: 2, OWNER: 3 };
        effective = applicable.reduce((strongest, permission) =>
          precedence[permission.permissionLevel] > precedence[strongest.permissionLevel]
            ? permission
            : strongest).permissionLevel;
      }
    }
    return effective;
  }

  public async filterVisibleResources<T extends { id: string }>(
    userId: string,
    resources: T[],
    resourceType: 'FILE' | 'FOLDER',
  ): Promise<T[]> {
    const permissions = await Promise.all(resources.map((resource) =>
      this.getEffectivePermission(userId, resourceType === 'FILE' ? resource.id : undefined,
        resourceType === 'FOLDER' ? resource.id : undefined)));
    return resources.filter((_resource, index) => permissions[index] !== null);
  }

  public async hasOrganizationRootPermission(userId: string, organizationId: string, minimum: PermissionLevel): Promise<boolean> {
    const precedence: Record<PermissionLevel, number> = { VIEW: 1, EDIT: 2, OWNER: 3 };
    const relevant = (await db.getOrganizationRootPermissions(organizationId)).filter((permission) => permission.organizationId === organizationId
      && permission.permissionLevel && (permission.granteeType === 'USER'
        ? permission.granteeId === userId
        : permission.granteeType === 'ORGANIZATION' && permission.granteeId === organizationId));
    for (const permission of relevant) {
      if (permission.granteeType === 'ORGANIZATION' && !(await orgService.getMembership(organizationId, userId))) continue;
      if (precedence[permission.permissionLevel] >= precedence[minimum]) return true;
    }
    return false;
  }

  public async grantOrganizationRootPermission(
    organizationId: string, granteeType: GranteeType, granteeId: string,
    permissionLevel: PermissionLevel, grantedById: string, audit?: AuditLog,
  ): Promise<OrganizationRootPermission> {
    if (typeof organizationId !== 'string' || !organizationId.trim() || organizationId.includes('/')
      || !db.organizations.has(organizationId) || typeof granteeId !== 'string' || !granteeId.trim() || granteeId.includes('/')
      || !['USER', 'ORGANIZATION'].includes(granteeType)
      || !['VIEW', 'EDIT', 'OWNER'].includes(permissionLevel)
      || (granteeType === 'ORGANIZATION' && granteeId !== organizationId)) {
      throw new RootPermissionError('INVALID_INPUT', 'Invalid root permission input');
    }
    const permissions = await db.getOrganizationRootPermissions(organizationId);
    const existing = permissions.find((permission) => permission.granteeType === granteeType && permission.granteeId === granteeId);
    if (existing) {
      const updated = { ...existing, permissionLevel, grantedById };
      if (audit) {
        try { await db.saveOrganizationRootPermissionWithAudit(updated, audit); }
        catch (error) {
          if (error instanceof UploadError) throw new RootPermissionError(error.code === 'FORBIDDEN' ? 'FORBIDDEN' : 'NOT_FOUND', error.message);
          throw error;
        }
      }
      else await db.saveOrganizationRootPermission(updated);
      return updated;
    }
    const permission: OrganizationRootPermission = {
      id: `${organizationId}_${granteeType}_${granteeId}`,
      organizationId, granteeType, granteeId, permissionLevel, grantedById,
      createdAt: new Date().toISOString(),
    };
    if (audit) {
      try { await db.saveOrganizationRootPermissionWithAudit(permission, audit); }
      catch (error) {
        if (error instanceof UploadError) throw new RootPermissionError(error.code === 'FORBIDDEN' ? 'FORBIDDEN' : 'NOT_FOUND', error.message);
        throw error;
      }
    }
    else await db.saveOrganizationRootPermission(permission);
    return permission;
  }

  public async revokeOrganizationRootPermission(organizationId: string, permissionId: string, audit?: AuditLog): Promise<void> {
    if (typeof organizationId !== 'string' || !organizationId.trim() || organizationId.includes('/')
      || typeof permissionId !== 'string' || !permissionId.trim() || permissionId.includes('/')) {
      throw new RootPermissionError('INVALID_INPUT', 'Invalid root permission identifier');
    }
    const permissions = await db.getOrganizationRootPermissions(organizationId);
    if (!permissions.some((permission) => permission.id === permissionId)) {
      throw new RootPermissionError('NOT_FOUND', 'Root permission not found');
    }
    if (audit) {
      let deleted: boolean;
      try { deleted = await db.deleteOrganizationRootPermissionWithAudit(organizationId, permissionId, audit); }
      catch (error) {
        if (error instanceof UploadError) throw new RootPermissionError(error.code === 'FORBIDDEN' ? 'FORBIDDEN' : 'NOT_FOUND', error.message);
        throw error;
      }
      if (!deleted) throw new RootPermissionError('NOT_FOUND', 'Root permission not found');
    } else await db.deleteOrganizationRootPermission(permissionId);
  }

  public async listOrganizationRootPermissions(organizationId: string): Promise<OrganizationRootPermission[]> {
    if (!db.organizations.has(organizationId)) throw new RootPermissionError('NOT_FOUND', 'Organization not found');
    return db.getOrganizationRootPermissions(organizationId);
  }

  /**
   * Grant direct permission to User or Organization
   */
  public async grantPermission(
    fileId: string | null,
    folderId: string | null,
    granteeType: GranteeType,
    granteeId: string,
    permissionLevel: PermissionLevel,
    grantedById: string
  ): Promise<FilePermission> {
    if (Boolean(fileId) === Boolean(folderId)) {
      throw new GrantPermissionError('INVALID_INPUT', 'Specify exactly one of fileId or folderId');
    }
    if ((fileId !== null && (typeof fileId !== 'string' || fileId.trim() === ''))
      || (folderId !== null && (typeof folderId !== 'string' || folderId.trim() === ''))
      || typeof granteeId !== 'string' || granteeId.trim() === '') {
      throw new GrantPermissionError('INVALID_INPUT', 'Invalid permission grant input');
    }
    if (granteeType !== 'USER' && granteeType !== 'ORGANIZATION') throw new GrantPermissionError('INVALID_INPUT', 'Invalid granteeType');
    if (permissionLevel !== 'VIEW' && permissionLevel !== 'EDIT' && permissionLevel !== 'OWNER') throw new GrantPermissionError('INVALID_INPUT', 'Invalid permissionLevel');
    if (fileId && !db.files.has(fileId)) throw new GrantPermissionError('RESOURCE_NOT_FOUND', 'File not found');
    if (folderId && !db.folders.has(folderId)) throw new GrantPermissionError('RESOURCE_NOT_FOUND', 'Folder not found');

    const permId = 'perm-' + Math.random().toString(36).substring(2, 9);
    const permission: FilePermission = {
      id: permId,
      fileId,
      folderId,
      granteeType,
      granteeId,
      permissionLevel,
      grantedById,
      createdAt: new Date().toISOString(),
    };

    await db.saveFilePermission(permission);

    let resourceName = 'Resource';
    if (fileId) {
      const file = db.files.get(fileId);
      if (file) resourceName = file.name;
    } else if (folderId) {
      const folder = db.folders.get(folderId);
      if (folder) resourceName = folder.name;
    }

    kafkaService.publish('file-events-topic', fileId || folderId || 'perm', {
      eventType: 'FileShared',
      fileId: fileId || folderId,
      userId: grantedById,
      notifyUserIds: granteeType === 'USER' ? [granteeId] : [],
      title: 'Item Shared With You',
      message: `"${resourceName}" was shared with you (${permissionLevel} permission).`,
      details: { granteeType, granteeId, permissionLevel },
    });

    return permission;
  }

  /**
   * Create public shareable link with expiration & download cap
   */
  public createPublicShare(
    fileId: string | null,
    folderId: string | null,
    createdById: string,
    permissionLevel: PermissionLevel = 'VIEW',
    expiresInDays: number | null = 7,
    maxDownloads: number | null = 100
  ): PublicShare {
    const token = 'tok_' + Math.random().toString(36).substring(2, 12);
    const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86400000).toISOString() : null;

    const publicShare: PublicShare = {
      id: 'pub-' + Math.random().toString(36).substring(2, 9),
      shareToken: token,
      fileId,
      folderId,
      createdById,
      permissionLevel,
      passwordHash: null,
      expiresAt,
      maxDownloads,
      downloadCount: 0,
      createdAt: new Date().toISOString(),
    };

    db.publicShares.set(token, publicShare);

    kafkaService.publish('file-events-topic', fileId || folderId || token, {
      eventType: 'PublicShareCreated',
      fileId: fileId || folderId,
      userId: createdById,
      details: { token, expiresAt, maxDownloads },
    });

    return publicShare;
  }

  /**
   * Validate public share token & retrieve target resource
   */
  public getPublicShare(token: string): PublicShare {
    const share = db.publicShares.get(token);
    if (!share) {
      throw new Error('Public share link not found or expired');
    }

    if (share.expiresAt && new Date(share.expiresAt).getTime() < Date.now()) {
      throw new Error('Public share link has expired');
    }

    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      throw new Error('Maximum download limit reached for this share link');
    }

    return share;
  }

  public recordPublicDownload(token: string): void {
    const share = db.publicShares.get(token);
    if (share) {
      share.downloadCount += 1;
    }
  }

  public getPermissionsForResource(fileId?: string, folderId?: string): FilePermission[] {
    return db.filePermissions.filter((p) => (fileId && p.fileId === fileId) || (folderId && p.folderId === folderId));
  }
}

export const sharingService = new SharingService();
