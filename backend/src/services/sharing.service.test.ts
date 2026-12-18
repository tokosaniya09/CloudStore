import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import type { FileItem, FilePermission, Folder } from '../types.js';
import { UploadError, uploadErrorResponse } from './upload-errors.ts';

const db = {
  organizations: new Map([['org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' }]]),
  users: new Map([['alice', { id: 'alice', email: '', firstName: '', lastName: '', systemRole: 'USER' as const, isActive: true, createdAt: '', updatedAt: '' }]]),
  redisCache: new Map<string, unknown>(),
  files: new Map<string, FileItem>(),
  folders: new Map<string, Folder>(),
  filePermissions: [] as FilePermission[],
  async refreshFilePermissions() { return this.filePermissions; },
  organizationRootPermissions: [] as import('../types.js').OrganizationRootPermission[],
  async getOrganizationRootPermissions(organizationId: string) {
    if (failRootPermissionRead) throw new Error('Firestore unavailable');
    return this.organizationRootPermissions.filter((permission) => permission.organizationId === organizationId);
  },
  async saveOrganizationRootPermission(permission: import('../types.js').OrganizationRootPermission) {
    this.organizationRootPermissions.push(permission);
  },
  async deleteOrganizationRootPermission(permissionId: string) {
    this.organizationRootPermissions = this.organizationRootPermissions.filter((permission) => permission.id !== permissionId);
  },
  async reserveUploadQuota(_orgId: string, _reservationId: string, _bytes: number) {
    uploadOrder.push('reserve');
    if (failQuotaReservation) throw new UploadError('QUOTA', 'Organization storage quota exceeded.');
  },
  async markUploadObjectCompleted() { uploadOrder.push('object-verified'); },
  async ownsUploadCompletionClaim() { return true; },
  async beginUploadObjectCompensation() { return true; },
  async renewUploadCompletionLease() {},
  async setUploadSessionState(_sessionId: string, status: string) { uploadOrder.push(`state:${status}`); },
  async failUploadAndReleaseQuota(_orgId: string, _sessionId: string) { uploadOrder.push('release', 'state:failed'); },
  async commitUploadedFile(_orgId: string, _reservationId: string, input: { ownerId: string; fileName: string; extension: string; mimeType: string; actualSize: number; s3Key: string }) {
    uploadOrder.push('metadata');
    if (failMetadataCommit) throw new Error('Firestore metadata failure');
    if (failMetadataConflict) throw new UploadError('CONFLICT', 'File changed after upload started.');
    const file: FileItem = { id: 'file-session', name: input.fileName, extension: input.extension, mimeType: input.mimeType,
      sizeBytes: input.actualSize, folderId: null, organizationId: 'org', ownerId: input.ownerId, currentVersionNumber: 1,
      s3StorageKey: input.s3Key, tags: [], isDeleted: false, deletedAt: null, createdAt: '', updatedAt: '' };
    this.files.set(file.id, file);
    return { organization: this.organizations.get('org')!, file, version: { id: 'ver-session', fileId: file.id, versionNumber: 1,
      s3StorageKey: input.s3Key, sizeBytes: input.actualSize, uploadedById: input.ownerId, createdAt: '' } };
  },
  async releaseUploadQuota() { uploadOrder.push('release'); },
};
const activeMembers = new Set<string>();
const uploadOrder: string[] = [];
let failMetadataCommit = false;
let actualObjectSize = 20;
let failQuotaReservation = false;
let failObjectDelete = false;
let failMetadataConflict = false;
let failRootPermissionRead = false;

mock.module(import.meta.resolve('../db.js'), { namedExports: { db } });
mock.module(import.meta.resolve('./org.service.ts'), {
  namedExports: {
    orgService: {
      getMembership: async (orgId: string, userId: string) =>
        activeMembers.has(`${orgId}:${userId}`) ? { organizationId: orgId, userId, orgRole: 'MEMBER', joinedAt: '' } : undefined,
    },
  },
});
mock.module(import.meta.resolve('./kafka.service.ts'), { namedExports: { kafkaService: { publish: () => undefined } } });
mock.module(import.meta.resolve('./s3.service.ts'), {
  namedExports: {
    s3StorageService: {
      completeMultipartUpload: async () => { uploadOrder.push('s3-complete'); return true; },
      completeEmptyUpload: async () => { uploadOrder.push('s3-empty-complete'); return true; },
      deleteObject: async () => { uploadOrder.push('s3-delete'); if (failObjectDelete) throw new Error('S3 delete failed'); return true; },
      getObjectMetadata: async () => ({ contentLength: actualObjectSize }),
    },
    localStorageManager: { assembleChunks: () => undefined },
  },
});
mock.module(import.meta.resolve('../lib/firebase-admin.ts'), {
  namedExports: { adminFirestore: { collection: () => ({ doc: () => ({ update: async () => undefined }) }) } },
});

const { SharingService } = await import('./sharing.service.ts');
const sharing = new SharingService();
const { FileService } = await import('./file.service.ts');
const fileService = new FileService();
const { requireFilePermission } = await import('../middleware/file-permission.middleware.ts');

const folder = (id: string, parentId: string | null = null, ownerId = 'owner'): Folder => ({
  id, name: id, parentId, organizationId: 'org', ownerId,
  materializedPath: `/${id}/`, isDeleted: false, deletedAt: null,
  createdAt: '', updatedAt: '',
});
const file = (id: string, folderId: string | null, ownerId = 'owner'): FileItem => ({
  id, name: id, extension: '', mimeType: '', sizeBytes: 0, folderId, organizationId: 'org', ownerId,
  currentVersionNumber: 1, s3StorageKey: '', tags: [], isDeleted: false, deletedAt: null,
  createdAt: '', updatedAt: '',
});
const permission = (
  resourceId: string,
  granteeType: 'USER' | 'ORGANIZATION',
  granteeId: string,
  permissionLevel: 'VIEW' | 'EDIT' | 'OWNER' = 'VIEW',
  isRestriction = false,
): FilePermission => ({
  id: `${resourceId}-${granteeType}-${granteeId}-${permissionLevel}-${isRestriction}`,
  fileId: null, folderId: resourceId, granteeType, granteeId, permissionLevel,
  isRestriction, grantedById: 'owner', createdAt: '',
});

before(() => {
  db.folders.set('parent', folder('parent'));
  db.folders.set('child', folder('child', 'parent'));
  db.files.set('parent-file', file('parent-file', 'parent'));
  db.files.set('child-file', file('child-file', 'child'));
  db.files.set('sibling-file', file('sibling-file', 'parent'));
});

beforeEach(() => {
  db.filePermissions.length = 0;
  db.organizationRootPermissions.length = 0;
  activeMembers.clear();
  uploadOrder.length = 0;
  failMetadataCommit = false;
  actualObjectSize = 20;
  failQuotaReservation = false;
  failObjectDelete = false;
  failMetadataConflict = false;
  failRootPermissionRead = false;
});

after(() => mock.restoreAll());

test('resource owner receives OWNER access', async () => {
  assert.equal(await sharing.getEffectivePermission('owner', undefined, 'parent'), 'OWNER');
});

test('upload errors map to the expected public HTTP categories', () => {
  assert.equal(uploadErrorResponse(new UploadError('INVALID', 'safe message')).status, 400);
  assert.equal(uploadErrorResponse(new UploadError('FORBIDDEN', 'safe message')).status, 403);
  assert.equal(uploadErrorResponse(new UploadError('NOT_FOUND', 'safe message')).status, 404);
  assert.equal(uploadErrorResponse(new UploadError('CONFLICT', 'safe message')).status, 409);
  assert.equal(uploadErrorResponse(new UploadError('QUOTA', 'safe message')).status, 413);
  assert.equal(uploadErrorResponse(new UploadError('UNAVAILABLE', 'safe message')).status, 503);
  assert.equal(uploadErrorResponse(new Error('internal details')).status, 500);
});

test('direct USER grant provides its specified permission', async () => {
  db.filePermissions.push({ ...permission('parent-file', 'USER', 'alice', 'EDIT'), fileId: 'parent-file', folderId: null });
  assert.equal(await sharing.getEffectivePermission('alice', 'parent-file'), 'EDIT');
});

test('ORGANIZATION grant applies only to active members', async () => {
  db.filePermissions.push(permission('parent', 'ORGANIZATION', 'org-1', 'VIEW'));
  activeMembers.add('org-1:alice');
  assert.equal(await sharing.getEffectivePermission('alice', undefined, 'parent'), 'VIEW');
  assert.equal(await sharing.getEffectivePermission('bob', undefined, 'parent'), null);
});

test('folder permissions inherit through nested folders and files', async () => {
  db.filePermissions.push(permission('parent', 'USER', 'alice', 'VIEW'));
  assert.equal(await sharing.getEffectivePermission('alice', undefined, 'child'), 'VIEW');
  assert.equal(await sharing.getEffectivePermission('alice', 'child-file'), 'VIEW');
});

test('a more-specific child grant overrides an inherited permission', async () => {
  db.filePermissions.push(permission('parent', 'USER', 'alice', 'VIEW'), permission('child', 'USER', 'alice', 'EDIT'));
  assert.equal(await sharing.getEffectivePermission('alice', 'child-file'), 'EDIT');
});

test('grants at one scope use OWNER > EDIT > VIEW regardless of array order', async () => {
  db.filePermissions.push(
    permission('parent', 'USER', 'alice', 'VIEW'),
    permission('parent', 'USER', 'alice', 'OWNER'),
    permission('parent', 'USER', 'alice', 'EDIT'),
  );
  assert.equal(await sharing.getEffectivePermission('alice', undefined, 'parent'), 'OWNER');
});

test('a restriction denies access when grants exist at the same scope', async () => {
  db.filePermissions.push(permission('parent', 'USER', 'alice', 'OWNER'), permission('parent', 'USER', 'alice', 'VIEW', true));
  assert.equal(await sharing.getEffectivePermission('alice', undefined, 'parent'), null);
});

test('a child restriction overrides an inherited parent grant without affecting siblings', async () => {
  db.filePermissions.push(permission('parent', 'USER', 'alice', 'EDIT'), permission('child', 'USER', 'alice', 'VIEW', true));
  assert.equal(await sharing.getEffectivePermission('alice', 'child-file'), null);
  assert.equal(await sharing.getEffectivePermission('alice', 'sibling-file'), 'EDIT');
});

test('a more-specific child grant restores access after an inherited restriction', async () => {
  db.filePermissions.push(permission('parent', 'USER', 'alice', 'VIEW', true), permission('child', 'USER', 'alice', 'EDIT'));
  assert.equal(await sharing.getEffectivePermission('alice', 'child-file'), 'EDIT');
});

test('no applicable permission returns null', async () => {
  assert.equal(await sharing.getEffectivePermission('alice', 'parent-file'), null);
});

test('revoked organization membership no longer provides access', async () => {
  db.filePermissions.push(permission('parent', 'ORGANIZATION', 'org-1', 'EDIT'));
  activeMembers.add('org-1:alice');
  assert.equal(await sharing.getEffectivePermission('alice', undefined, 'parent'), 'EDIT');
  activeMembers.delete('org-1:alice');
  assert.equal(await sharing.getEffectivePermission('alice', undefined, 'parent'), null);
});

test('root writes require explicit USER or active ORGANIZATION root permission', async () => {
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), false);
  db.organizationRootPermissions.push({ id: 'root-user', organizationId: 'org', granteeType: 'USER', granteeId: 'alice', permissionLevel: 'EDIT', grantedById: 'owner', createdAt: '' });
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), true);
  db.organizationRootPermissions.length = 0;
  db.organizationRootPermissions.push({ id: 'root-org', organizationId: 'org', granteeType: 'ORGANIZATION', granteeId: 'org', permissionLevel: 'EDIT', grantedById: 'owner', createdAt: '' });
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), false);
  activeMembers.add('org:alice');
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), true);
  activeMembers.delete('org:alice');
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), false);
});

test('root permission read failure never falls back to a stale cached grant', async () => {
  db.organizationRootPermissions.push({ id: 'stale', organizationId: 'org', granteeType: 'USER', granteeId: 'alice',
    permissionLevel: 'EDIT', grantedById: 'owner', createdAt: '' });
  failRootPermissionRead = true;
  await assert.rejects(() => sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), /Firestore unavailable/);
});

test('organization owners can grant and revoke root permissions through the service', async () => {
  const permission = await sharing.grantOrganizationRootPermission('org', 'USER', 'alice', 'EDIT', 'owner');
  assert.equal(permission.id, 'org_USER_alice');
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), true);
  await sharing.revokeOrganizationRootPermission('org', permission.id);
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), false);
});

test('upload completion verifies object size before quota reservation and metadata commit', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  const completed = await fileService.completeFileUpload('alice', {
    reservationId: 'session', completionClaimId: 'claim-session', uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/key',
    fileName: 'report.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: 20,
    folderId: null, orgId: 'org', parts: [{ PartNumber: 1, ETag: 'etag' }],
  });
  assert.equal(completed.name, 'report.txt');
  assert.deepEqual(uploadOrder, ['s3-complete', 'object-verified', 'reserve', 'metadata']);
});

test('client declarations smaller or larger than the object are rejected and compensated', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  for (const declaredSize of [19, 21]) {
    uploadOrder.length = 0;
    await assert.rejects(() => fileService.completeFileUpload('alice', {
      reservationId: `session-${declaredSize}`, completionClaimId: `claim-${declaredSize}`, uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/key',
      fileName: 'report.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: declaredSize,
      folderId: null, orgId: 'org', parts: [{ PartNumber: 1, ETag: 'etag' }],
    }), /does not match/);
    assert.deepEqual(uploadOrder, ['s3-complete', 'object-verified', 's3-delete', 'release', 'state:failed']);
  }
});

test('zero-byte uploads retain a size of zero', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  actualObjectSize = 0;
  const completed = await fileService.completeFileUpload('alice', {
    reservationId: 'zero-session', completionClaimId: 'claim-zero', uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/empty',
    fileName: 'empty.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: 0,
    folderId: null, orgId: 'org', parts: [],
  });
  assert.equal(completed.sizeBytes, 0);
  assert.deepEqual(uploadOrder, ['s3-empty-complete', 'object-verified', 'reserve', 'metadata']);
});

test('quota is checked after measuring the object and quota rejection compensates it', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  failQuotaReservation = true;
  await assert.rejects(() => fileService.completeFileUpload('alice', {
    reservationId: 'quota-session', completionClaimId: 'claim-quota', uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/large',
    fileName: 'large.bin', extension: 'bin', mimeType: 'application/octet-stream', sizeBytes: 20,
    folderId: null, orgId: 'org', parts: [{ PartNumber: 1, ETag: 'etag' }],
  }), /quota exceeded/i);
  assert.deepEqual(uploadOrder, ['s3-complete', 'object-verified', 'reserve', 's3-delete', 'release', 'state:failed']);
});

test('failed object compensation returns a retryable error and retains its quota reservation', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  failObjectDelete = true;
  failMetadataConflict = true;
  await assert.rejects(() => fileService.completeFileUpload('alice', {
    reservationId: 'delete-failure-session', completionClaimId: 'claim-delete-failure', uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/large',
    fileName: 'large.bin', extension: 'bin', mimeType: 'application/octet-stream', sizeBytes: 20,
    folderId: null, orgId: 'org', parts: [{ PartNumber: 1, ETag: 'etag' }],
  }), (error: { code?: string }) => error.code === 'UNAVAILABLE');
  assert.deepEqual(uploadOrder, ['s3-complete', 'object-verified', 'reserve', 'metadata', 's3-delete']);
});

test('metadata persistence failure preserves the completed object and quota reservation for recovery', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  failMetadataCommit = true;
  await assert.rejects(() => fileService.completeFileUpload('alice', {
    reservationId: 'retry-session', completionClaimId: 'claim-retry', uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/key',
    fileName: 'report.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: 20,
    folderId: null, orgId: 'org', parts: [{ PartNumber: 1, ETag: 'etag' }],
  }), /Firestore metadata failure/);
  assert.deepEqual(uploadOrder, ['s3-complete', 'object-verified', 'reserve', 'metadata', 'state:recovery_required']);
});

const authorizeFileRead = async (userId: string, fileId: string) => {
  let statusCode = 200;
  let nextCalled = false;
  const response = {
    status(code: number) { statusCode = code; return this; },
    json(_body: unknown) { return this; },
  };
  await requireFilePermission('VIEW')(
    { params: { id: fileId }, query: {}, authenticatedUser: { uid: userId } } as never,
    response as never,
    () => { nextCalled = true; },
  );
  return { statusCode, nextCalled };
};

test('file owner and users with VIEW, EDIT, or OWNER can read', async () => {
  assert.deepEqual(await authorizeFileRead('owner', 'parent-file'), { statusCode: 200, nextCalled: true });
  for (const level of ['VIEW', 'EDIT', 'OWNER'] as const) {
    db.filePermissions.push({ ...permission('parent-file', 'USER', 'alice', level), fileId: 'parent-file', folderId: null });
    assert.deepEqual(await authorizeFileRead('alice', 'parent-file'), { statusCode: 200, nextCalled: true });
  }
});

test('users without permission and organization membership alone are denied', async () => {
  assert.deepEqual(await authorizeFileRead('alice', 'parent-file'), { statusCode: 403, nextCalled: false });
  activeMembers.add('org:alice');
  assert.deepEqual(await authorizeFileRead('alice', 'parent-file'), { statusCode: 403, nextCalled: false });
});

test('active organization and external USER grants permit reads', async () => {
  db.filePermissions.push(permission('parent', 'ORGANIZATION', 'org', 'VIEW'));
  activeMembers.add('org:member');
  assert.deepEqual(await authorizeFileRead('member', 'parent-file'), { statusCode: 200, nextCalled: true });
  assert.deepEqual(await authorizeFileRead('external', 'parent-file'), { statusCode: 403, nextCalled: false });
  db.filePermissions.push({ ...permission('parent-file', 'USER', 'external', 'VIEW'), fileId: 'parent-file', folderId: null });
  assert.deepEqual(await authorizeFileRead('external', 'parent-file'), { statusCode: 200, nextCalled: true });
  activeMembers.delete('org:member');
  assert.deepEqual(await authorizeFileRead('member', 'parent-file'), { statusCode: 403, nextCalled: false });
});

test('missing files return 404', async () => {
  assert.deepEqual(await authorizeFileRead('alice', 'missing-file'), { statusCode: 404, nextCalled: false });
});

test('collection filtering hides private resources and includes active organization or direct USER grants', async () => {
  db.files.set('private-file', file('private-file', null));
  db.files.set('org-file', file('org-file', null));
  db.files.set('external-file', file('external-file', null));
  db.filePermissions.push(
    { ...permission('org-file', 'ORGANIZATION', 'org', 'VIEW'), fileId: 'org-file', folderId: null },
    { ...permission('external-file', 'USER', 'outside-user', 'EDIT'), fileId: 'external-file', folderId: null },
  );
  activeMembers.add('org:member');

  const memberVisible = await sharing.filterVisibleResources('member',
    [db.files.get('private-file')!, db.files.get('org-file')!, db.files.get('external-file')!], 'FILE');
  assert.deepEqual(memberVisible.map((item) => item.id), ['org-file']);
  const externalVisible = await sharing.filterVisibleResources('outside-user',
    [db.files.get('private-file')!, db.files.get('org-file')!, db.files.get('external-file')!], 'FILE');
  assert.deepEqual(externalVisible.map((item) => item.id), ['external-file']);
});

test('collection filtering respects inherited child restrictions and does not leak unauthorized folder contents', async () => {
  db.folders.set('private-child', folder('private-child', 'parent'));
  db.files.set('private-content', file('private-content', 'private-child'));
  db.filePermissions.push(
    permission('parent', 'USER', 'alice', 'VIEW'),
    permission('private-child', 'USER', 'alice', 'VIEW', true),
  );
  const visibleFolders = await sharing.filterVisibleResources('alice',
    [db.folders.get('parent')!, db.folders.get('private-child')!], 'FOLDER');
  const visibleFiles = await sharing.filterVisibleResources('alice',
    [db.files.get('private-content')!, db.files.get('sibling-file')!], 'FILE');
  assert.deepEqual(visibleFolders.map((item) => item.id), ['parent']);
  assert.deepEqual(visibleFiles.map((item) => item.id), ['sibling-file']);
});

test('collection filtering includes directly shared folders for external users', async () => {
  db.filePermissions.push(permission('child', 'USER', 'outside-user', 'VIEW'));
  const visible = await sharing.filterVisibleResources('outside-user',
    [db.folders.get('parent')!, db.folders.get('child')!], 'FOLDER');
  assert.deepEqual(visible.map((item) => item.id), ['child']);
});
