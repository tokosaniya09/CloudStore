import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import type { FileItem, FilePermission, Folder } from '../types.js';

const db = {
  files: new Map<string, FileItem>(),
  folders: new Map<string, Folder>(),
  filePermissions: [] as FilePermission[],
};
const activeMembers = new Set<string>();

mock.module(import.meta.resolve('../db.js'), { exports: { db } });
mock.module(import.meta.resolve('./org.service.ts'), {
  exports: {
    orgService: {
      getMembership: async (orgId: string, userId: string) =>
        activeMembers.has(`${orgId}:${userId}`) ? { organizationId: orgId, userId, orgRole: 'MEMBER', joinedAt: '' } : undefined,
    },
  },
});
mock.module(import.meta.resolve('./kafka.service.ts'), { exports: { kafkaService: { publish: () => undefined } } });

const { SharingService } = await import('./sharing.service.ts');
const sharing = new SharingService();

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
  activeMembers.clear();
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
