import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import type { FileItem, FilePermission, Folder } from '../types.js';

const db = {
  organizations: new Map([['org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' }]]),
  users: new Map([['alice', { id: 'alice', email: '', firstName: '', lastName: '', systemRole: 'USER' as const, isActive: true, createdAt: '', updatedAt: '' }]]),
  redisCache: new Map<string, unknown>(),
  files: new Map<string, FileItem>(),
  folders: new Map<string, Folder>(),
  filePermissions: [] as FilePermission[],
  organizationRootPermissions: [] as import('../types.js').OrganizationRootPermission[],
  async getOrganizationRootPermissions(organizationId: string) {
    return this.organizationRootPermissions.filter((permission) => permission.organizationId === organizationId);
  },
  async saveOrganizationRootPermission(permission: import('../types.js').OrganizationRootPermission) {
    this.organizationRootPermissions.push(permission);
  },
  async deleteOrganizationRootPermission(permissionId: string) {
    this.organizationRootPermissions = this.organizationRootPermissions.filter((permission) => permission.id !== permissionId);
  },
  async reserveUploadQuota(_orgId: string, _reservationId: string, _bytes: number) { uploadOrder.push('reserve'); },
  async commitUploadedFile(_orgId: string, _reservationId: string, file: FileItem, _version: import('../types.js').FileVersion, _delta: number) {
    uploadOrder.push('metadata');
    if (failMetadataCommit) throw new Error('Firestore metadata failure');
    this.files.set(file.id, file);
  },
  async releaseUploadQuota() { uploadOrder.push('release'); },
};
const activeMembers = new Set<string>();
const uploadOrder: string[] = [];
let failMetadataCommit = false;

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
      deleteObject: async () => { uploadOrder.push('s3-delete'); return true; },
    },
    localStorageManager: { assembleChunks: () => undefined },
  },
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
});

after(() => mock.restoreAll());

test('resource owner receives OWNER access', async () => {
  assert.equal(await sharing.getEffectivePermission('owner', undefined, 'parent'), 'OWNER');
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

test('organization owners can grant and revoke root permissions through the service', async () => {
  const permission = await sharing.grantOrganizationRootPermission('org', 'USER', 'alice', 'EDIT', 'owner');
  assert.equal(permission.id, 'org_USER_alice');
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), true);
  await sharing.revokeOrganizationRootPermission('org', permission.id);
  assert.equal(await sharing.hasOrganizationRootPermission('alice', 'org', 'EDIT'), false);
});

test('upload completion reserves quota before S3 and commits file metadata afterward', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  const completed = await fileService.completeFileUpload('alice', {
    reservationId: 'session', uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/key',
    fileName: 'report.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: 20,
    folderId: null, orgId: 'org', parts: [{ PartNumber: 1, ETag: 'etag' }],
  });
  assert.equal(completed.name, 'report.txt');
  assert.deepEqual(uploadOrder, ['reserve', 's3-complete', 'metadata']);
});

test('metadata persistence failure after S3 completion releases quota and compensates by deleting object', async () => {
  db.organizations.set('org', { id: 'org', name: 'Test', ownerId: 'owner', storageQuotaBytes: 1000, storageUsedBytes: 0, createdAt: '', updatedAt: '' });
  failMetadataCommit = true;
  await assert.rejects(() => fileService.completeFileUpload('alice', {
    reservationId: 'session', uploadId: 's3-upload', s3Key: 'orgs/org/folders/root/key',
    fileName: 'report.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: 20,
    folderId: null, orgId: 'org', parts: [{ PartNumber: 1, ETag: 'etag' }],
  }), /Firestore metadata failure/);
  assert.deepEqual(uploadOrder, ['reserve', 's3-complete', 'metadata', 'release', 's3-delete']);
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
