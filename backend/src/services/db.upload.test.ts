import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';

type StoredDoc = Record<string, unknown>;
const documents = new Map<string, StoredDoc>();
let transactionTail: Promise<void> = Promise.resolve();
const pathFor = (collectionName: string, id: string) => `${collectionName}/${id}`;

const collection = (name: string): any => {
  const query = (filters: Array<[string, unknown]>): any => ({ collection: name, filters,
    where: (field: string, _op: string, value: unknown) => query([...filters, [field, value]]),
    async get() {
      const docs = Array.from(documents.entries()).filter(([key, data]) => key.startsWith(`${name}/`)
        && filters.every(([field, value]) => data[field] === value))
        .map(([key, data]) => ({ id: key.slice(name.length + 1), ref: { path: key }, data: () => data }));
      return { docs, empty: docs.length === 0 };
    },
  });
  return {
    doc: (id: string) => ({ collection: name, id, path: pathFor(name, id) }),
    where: (field: string, _op: string, value: unknown) => query([[field, value]]),
    async get() {
      const docs = Array.from(documents.entries()).filter(([key]) => key.startsWith(`${name}/`))
        .map(([key, data]) => ({ id: key.slice(name.length + 1), ref: { path: key }, data: () => data }));
      return { docs, empty: docs.length === 0 };
    },
  };
};
const adminFirestore = {
  collection,
  batch() {
    const deletes: string[] = [];
    return { delete(ref: { path: string }) { deletes.push(ref.path); }, async commit() { deletes.forEach((key) => documents.delete(key)); } };
  },
  async runTransaction<T>(callback: (transaction: any) => Promise<T>): Promise<T> {
    const previous = transactionTail;
    let unlock!: () => void;
    transactionTail = new Promise<void>((resolve) => { unlock = resolve; });
    await previous;
    const writes: Array<{ kind: string; ref: any; value?: StoredDoc }> = [];
    const transaction = {
      async get(ref: any) {
        if (ref.filters) {
          const docs = Array.from(documents.entries()).filter(([key, data]) =>
            key.startsWith(`${ref.collection}/`) && ref.filters.every(([field, value]: [string, unknown]) => data[field] === value))
            .map(([key, data]) => ({ id: key.slice(ref.collection.length + 1), data: () => data }));
          return { docs, empty: docs.length === 0 };
        }
        const data = documents.get(ref.path);
        return { exists: data !== undefined, data: () => data };
      },
      create(ref: any, value: StoredDoc) { writes.push({ kind: 'create', ref, value }); },
      set(ref: any, value: StoredDoc) { writes.push({ kind: 'set', ref, value }); },
      update(ref: any, value: StoredDoc) { writes.push({ kind: 'update', ref, value }); },
      delete(ref: any) { writes.push({ kind: 'delete', ref }); },
    };
    try {
      const result = await callback(transaction);
      for (const write of writes) {
        if (write.kind === 'create' && documents.has(write.ref.path)) throw new Error(`Already exists: ${write.ref.path}`);
        if (write.kind === 'update' && !documents.has(write.ref.path)) throw new Error(`Missing: ${write.ref.path}`);
      }
      for (const write of writes) {
        if (write.kind === 'delete') documents.delete(write.ref.path);
        else documents.set(write.ref.path, { ...(write.kind === 'update' ? documents.get(write.ref.path) : {}), ...write.value });
      }
      return result;
    } finally { unlock(); }
  },
};

mock.module(import.meta.resolve('firebase/app'), { namedExports: { initializeApp: () => ({}) } });
mock.module(import.meta.resolve('firebase/firestore'), {
  namedExports: {
    initializeFirestore: () => ({}), setLogLevel: () => undefined,
    doc: () => ({}), setDoc: async () => undefined, getDocs: async () => ({ docs: [] }),
    collection: () => ({}), deleteDoc: async () => undefined,
  },
});
mock.module(import.meta.resolve('../lib/firebase-admin.ts'), { namedExports: { adminFirestore } });
const { DatabaseStore } = await import('../db.js');
const { filenameClaimId, normalizeFilename } = await import('./filename-identity.ts');

const organization = (overrides: Record<string, unknown> = {}) => ({
  id: 'org', name: 'Organization', ownerId: 'owner', storageQuotaBytes: 100, storageUsedBytes: 0,
  uploadReservedBytes: 0, createdAt: '', updatedAt: '', ...overrides,
});
const session = (sessionId: string, overrides: Record<string, unknown> = {}) => ({
  sessionId, ownerUid: 'owner', organizationId: 'org', folderId: null, s3UploadId: `s3-${sessionId}`, completionClaimId: sessionId,
  completionLeaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  storageKey: `key-${sessionId}`, status: 'completing', objectCompleted: true,
  actualObjectSize: 50, targetFileId: 'file-1', baseVersionNumber: 1, baseFileSize: 40,
  createdAt: '', expectedSize: 50,
  completionMetadata: { fileName: 'doc.txt', extension: 'txt', mimeType: 'text/plain', expectedSize: 50 },
  ...overrides,
});
const seed = (path: string, data: StoredDoc) => documents.set(path, data);
const reservationSession = (sessionId: string, size: number) => seed(`uploadSessions/${sessionId}`, {
  sessionId, organizationId: 'org', status: 'completing', objectCompleted: true,
  actualObjectSize: size, baseFileSize: 0,
});

beforeEach(() => {
  documents.clear();
  seed('organizations/org', organization());
});
after(() => mock.restoreAll());

test('concurrent quota reservations serialize and cannot exceed the organization quota', async () => {
  const db = new DatabaseStore();
  reservationSession('reservation-a', 60);
  reservationSession('reservation-b', 60);
  const results = await Promise.allSettled([
    db.reserveUploadQuota('org', 'reservation-a', 60),
    db.reserveUploadQuota('org', 'reservation-b', 60),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(documents.get('organizations/org')?.uploadReservedBytes, 60);
  assert.equal(Number(documents.has('uploadQuotaReservations/reservation-a')) + Number(documents.has('uploadQuotaReservations/reservation-b')), 1);
});

test('same-session reservation is idempotent and repeated release subtracts once', async () => {
  const db = new DatabaseStore();
  reservationSession('same-session', 60);
  await Promise.all([
    db.reserveUploadQuota('org', 'same-session', 60),
    db.reserveUploadQuota('org', 'same-session', 60),
  ]);
  assert.equal(documents.get('organizations/org')?.uploadReservedBytes, 60);
  await Promise.all([
    db.releaseUploadQuota('org', 'same-session'),
    db.releaseUploadQuota('org', 'same-session'),
  ]);
  assert.equal(documents.get('organizations/org')?.uploadReservedBytes, 0);
  assert.equal(documents.has('uploadQuotaReservations/same-session'), false);
  await db.setUploadSessionState('same-session', 'failed');
  await assert.rejects(() => db.reserveUploadQuota('org', 'same-session', 60), (error: { code?: string }) => error.code === 'CONFLICT');
});

test('upload session transitions allow recovery retries and reject impossible terminal transitions', async () => {
  const db = new DatabaseStore();
  seed('uploadSessions/state-session', { sessionId: 'state-session', status: 'active' });
  await db.setUploadSessionState('state-session', 'completing');
  await db.setUploadSessionState('state-session', 'recovery_required', { objectCompleted: true });
  await db.setUploadSessionState('state-session', 'recovery_required', { objectCompleted: true });
  assert.equal(documents.get('uploadSessions/state-session')?.status, 'recovery_required');
  await assert.rejects(() => db.setUploadSessionState('state-session', 'completed'), (error: { code?: string }) => error.code === 'CONFLICT');
});

test('compensated uploads release quota and become failed atomically and idempotently', async () => {
  const db = new DatabaseStore();
  seed('organizations/org', organization({ uploadReservedBytes: 20 }));
  seed('uploadQuotaReservations/fail-session', { organizationId: 'org', reservedBytes: 20 });
  seed('uploadSessions/fail-session', { sessionId: 'fail-session', status: 'completing', objectCompleted: true });
  await db.failUploadAndReleaseQuota('org', 'fail-session', 'Permanent upload conflict.');
  await db.failUploadAndReleaseQuota('org', 'fail-session', 'Permanent upload conflict.');
  assert.equal(documents.get('organizations/org')?.uploadReservedBytes, 0);
  assert.equal(documents.has('uploadQuotaReservations/fail-session'), false);
  assert.equal(documents.get('uploadSessions/fail-session')?.status, 'failed');
});

test('concurrent updates to one file create one version and reject the stale upload', async () => {
  const db = new DatabaseStore();
  seed('organizations/org', organization({ storageUsedBytes: 40, uploadReservedBytes: 20 }));
  seed('files/file-1', { id: 'file-1', name: 'doc.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: 40,
    folderId: null, organizationId: 'org', ownerId: 'owner', currentVersionNumber: 1,
    s3StorageKey: 'old-key', tags: [], isDeleted: false, deletedAt: null, createdAt: '', updatedAt: '' });
  seed('fileVersions/ver-old', { id: 'ver-old', fileId: 'file-1', versionNumber: 1, s3StorageKey: 'old-key', sizeBytes: 40, uploadedById: 'owner', createdAt: '' });
  for (const id of ['upload-a', 'upload-b']) {
    seed(`uploadQuotaReservations/${id}`, { organizationId: 'org', reservedBytes: 10 });
    seed(`uploadSessions/${id}`, session(id));
  }
  const write = (id: string) => db.commitUploadedFile('org', id, {
    ownerId: 'owner', fileName: 'doc.txt', extension: 'txt', mimeType: 'text/plain', actualSize: 50, s3Key: `key-${id}`, completionClaimId: id,
  });
  const outcomes = await Promise.allSettled([write('upload-a'), write('upload-b')]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1, outcomes.map((result) => result.status === 'rejected' ? `${result.reason.name}:${result.reason.message}` : 'ok').join('|'));
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);
  const current = documents.get('files/file-1')!;
  assert.equal(current.currentVersionNumber, 2);
  assert.equal(current.sizeBytes, 50);
  assert.equal(documents.get('organizations/org')?.storageUsedBytes, 50);
  assert.equal(documents.has('fileVersions/ver-old'), true);
  const successfulId = outcomes.findIndex((result) => result.status === 'fulfilled') === 0 ? 'upload-a' : 'upload-b';
  assert.equal(documents.has(`fileVersions/ver-${successfulId}`), true);
  await db.releaseUploadQuota('org', successfulId === 'upload-a' ? 'upload-b' : 'upload-a');
  assert.equal(documents.get('organizations/org')?.uploadReservedBytes, 0);
  const idempotent = await db.commitUploadedFile('org', successfulId, {
    ownerId: 'owner', fileName: 'doc.txt', extension: 'txt', mimeType: 'text/plain', actualSize: 50, s3Key: `key-${successfulId}`, completionClaimId: successfulId,
  });
  assert.equal(idempotent.file.currentVersionNumber, 2);
  assert.equal(Array.from(documents.keys()).filter((key) => key.startsWith('fileVersions/')).length, 2);
  assert.equal(documents.get('organizations/org')?.storageUsedBytes, 50);
});

test('concurrent same-name new files allow one creator and reject the duplicate', async () => {
  const db = new DatabaseStore();
  seed('organizations/org', organization({ uploadReservedBytes: 20 }));
  for (const id of ['new-a', 'new-b']) {
    seed(`uploadQuotaReservations/${id}`, { organizationId: 'org', reservedBytes: 10 });
    seed(`uploadSessions/${id}`, session(id, { targetFileId: null, baseVersionNumber: null, baseFileSize: null, actualObjectSize: 10,
      expectedSize: 10, completionMetadata: { fileName: 'same.txt', extension: 'txt', mimeType: 'text/plain', expectedSize: 10 } }));
  }
  const create = (id: string) => db.commitUploadedFile('org', id, {
    ownerId: 'owner', fileName: 'same.txt', extension: 'txt', mimeType: 'text/plain', actualSize: 10, s3Key: `key-${id}`, completionClaimId: id,
  });
  const outcomes = await Promise.allSettled([create('new-a'), create('new-b')]);
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1, outcomes.map((result) => result.status === 'rejected' ? `${result.reason.name}:${result.reason.message}` : 'ok').join('|'));
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(Array.from(documents.values()).filter((item) => item.name === 'same.txt').length, 1);
  assert.equal(documents.get('organizations/org')?.storageUsedBytes, 10);
  const successfulId = outcomes.findIndex((result) => result.status === 'fulfilled') === 0 ? 'new-a' : 'new-b';
  await db.releaseUploadQuota('org', successfulId === 'new-a' ? 'new-b' : 'new-a');
  assert.equal(documents.get('organizations/org')?.uploadReservedBytes, 0);
});

test('filename normalization is trimmed, case-insensitive, Unicode NFC, and scoped by org and folder', async () => {
  assert.equal(normalizeFilename('  Café.TXT '), normalizeFilename('cafe\u0301.txt'));
  assert.notEqual(filenameClaimId('org', null, 'name'), filenameClaimId('other-org', null, 'name'));
  assert.notEqual(filenameClaimId('org', 'folder-a', 'name'), filenameClaimId('org', 'folder-b', 'name'));
  assert.notEqual(filenameClaimId('org', null, 'name'), filenameClaimId('org', 'root', 'name'));
  const db = new DatabaseStore();
  const makeFile = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
    id, name, extension: 'txt', mimeType: 'text/plain', sizeBytes: 0, folderId: null, organizationId: 'org',
    ownerId: 'owner', currentVersionNumber: 1, s3StorageKey: `${id}-key`, tags: [], isDeleted: false,
    deletedAt: null, createdAt: '', updatedAt: '', ...overrides,
  }) as import('../types.js').FileItem;
  await db.saveFile(makeFile('first', 'Café.txt'));
  await assert.rejects(() => db.saveFile(makeFile('second', ' café.TXT ')), (error: { code?: string }) => error.code === 'CONFLICT');
  await db.saveFile(makeFile('different-folder', 'Café.txt', { folderId: 'folder-a' }));
  await db.saveFile(makeFile('different-org', 'Café.txt', { organizationId: 'org-2' }));
  await db.saveFile(makeFile('rename', 'before.txt'));
  await assert.rejects(() => db.saveFile(makeFile('rename', 'café.TXT')), (error: { code?: string }) => error.code === 'CONFLICT');
  await db.saveFile(makeFile('rename', 'after.txt'));
  assert.equal(documents.get(`fileNameClaims/${filenameClaimId('org', null, 'before.txt')}`), undefined);
  assert.equal(documents.get(`fileNameClaims/${filenameClaimId('org', null, 'after.txt')}`)?.resourceId, 'rename');
  await db.saveFile(makeFile('first', 'Café.txt', { isDeleted: true }));
  await db.saveFile(makeFile('replacement', 'CAFÉ.TXT'));
  await assert.rejects(() => db.saveFile(makeFile('first', 'Café.txt')), (error: { code?: string }) => error.code === 'CONFLICT');
  await db.removeFile('replacement');
  assert.equal(documents.has(`fileNameClaims/${filenameClaimId('org', null, 'café.txt')}`), false);
});

test('legacy active files are lazily registered and duplicate legacy names block writes', async () => {
  const db = new DatabaseStore();
  const legacy = { id: 'legacy', name: 'Legacy.txt', organizationId: 'org', folderId: null, isDeleted: false,
    extension: 'txt', mimeType: 'text/plain', sizeBytes: 1, ownerId: 'owner', currentVersionNumber: 1,
    s3StorageKey: 'legacy-key', tags: [], deletedAt: null, createdAt: '', updatedAt: '' };
  seed('files/legacy', legacy);
  const file = { ...legacy, id: 'another', name: 'another.txt' };
  await db.saveFile(file as import('../types.js').FileItem);
  assert.equal(documents.get(`fileNameClaims/${filenameClaimId('org', null, 'another.txt')}`)?.resourceId, 'another');
  await assert.rejects(() => db.saveFile({ ...file, id: 'duplicate', name: ' LEGACY.TXT ' } as import('../types.js').FileItem),
    (error: { code?: string }) => error.code === 'CONFLICT');
  assert.equal(documents.has('files/duplicate'), false);
});

test('clearAllData removes file and folder claims and permits names to be reused', async () => {
  const db = new DatabaseStore();
  const file = { id: 'clear-file', name: 'reusable.txt', extension: 'txt', mimeType: 'text/plain', sizeBytes: 0,
    folderId: null, organizationId: 'org', ownerId: 'owner', currentVersionNumber: 1, s3StorageKey: 'key',
    tags: [], isDeleted: false, deletedAt: null, createdAt: '', updatedAt: '' } as import('../types.js').FileItem;
  const folder = { id: 'clear-folder', name: 'Reusable', parentId: null, organizationId: 'org', ownerId: 'owner',
    materializedPath: '/clear-folder/', isDeleted: false, deletedAt: null, createdAt: '', updatedAt: '' } as import('../types.js').Folder;
  await db.saveFile(file);
  await db.saveFolder(folder);
  assert.equal(documents.size > 0, true);
  await db.clearAllData();
  assert.equal(Array.from(documents.keys()).some((key) => key.startsWith('fileNameClaims/')), false);
  assert.equal(documents.has('files/clear-file'), false);
  assert.equal(documents.has('folders/clear-folder'), false);
  await db.saveFile({ ...file, id: 'new-file' });
  await db.saveFolder({ ...folder, id: 'new-folder' });
});

test('root permission writes and their audit records commit together', async () => {
  const db = new DatabaseStore();
  const permission = { id: 'org_USER_alice', organizationId: 'org', granteeType: 'USER', granteeId: 'alice',
    permissionLevel: 'EDIT', grantedById: 'owner', createdAt: '' } as const;
  const audit = { id: 'audit-1', actorId: 'owner', action: 'ROOT_PERMISSION_GRANTED', resourceType: 'ORG', resourceId: 'org',
    details: {}, ipAddress: '', createdAt: '' } as const;
  await db.saveOrganizationRootPermissionWithAudit(permission, audit);
  assert.equal(documents.get('organizationRootPermissions/org_USER_alice')?.permissionLevel, 'EDIT');
  assert.equal(documents.get('auditLogs/audit-1')?.action, 'ROOT_PERMISSION_GRANTED');
  const updatedAudit = { ...audit, id: 'audit-2' };
  await db.saveOrganizationRootPermissionWithAudit({ ...permission, permissionLevel: 'OWNER' }, updatedAudit);
  assert.equal(documents.get('auditLogs/audit-2')?.action, 'ROOT_PERMISSION_UPDATED');
  const revokeAudit = { ...audit, id: 'audit-3', action: 'ROOT_PERMISSION_REVOKED' };
  assert.equal(await db.deleteOrganizationRootPermissionWithAudit('org', permission.id, revokeAudit), true);
  assert.equal(documents.has('organizationRootPermissions/org_USER_alice'), false);
  assert.equal(documents.has('auditLogs/audit-3'), true);
  seed('organizations/org', organization({ ownerId: 'new-owner' }));
  await assert.rejects(() => db.saveOrganizationRootPermissionWithAudit(permission, { ...audit, id: 'audit-old-owner' }),
    (error: { code?: string }) => error.code === 'FORBIDDEN');
  assert.equal(documents.has('organizationRootPermissions/org_USER_alice'), false);
  assert.equal(documents.has('auditLogs/audit-old-owner'), false);
  for (const actorId of ['admin', 'member']) {
    await assert.rejects(() => db.saveOrganizationRootPermissionWithAudit({ ...permission, grantedById: actorId },
      { ...audit, id: `audit-${actorId}`, actorId }), (error: { code?: string }) => error.code === 'FORBIDDEN');
    assert.equal(documents.has(`auditLogs/audit-${actorId}`), false);
  }
  await db.saveOrganizationRootPermissionWithAudit({ ...permission, grantedById: 'new-owner' },
    { ...audit, id: 'audit-current-owner', actorId: 'new-owner' });
  assert.equal(documents.has('organizationRootPermissions/org_USER_alice'), true);
});

test('a second database instance observes authoritative root permission revocation', async () => {
  const firstInstance = new DatabaseStore();
  const secondInstance = new DatabaseStore();
  const permission = { id: 'org_USER_alice', organizationId: 'org', granteeType: 'USER', granteeId: 'alice',
    permissionLevel: 'EDIT', grantedById: 'owner', createdAt: '' } as const;
  seed(`organizationRootPermissions/${permission.id}`, permission as unknown as StoredDoc);
  assert.equal((await secondInstance.getOrganizationRootPermissions('org')).length, 1);
  const audit = { id: 'revoke', actorId: 'owner', action: 'ROOT_PERMISSION_REVOKED', resourceType: 'ORG', resourceId: 'org', details: {}, ipAddress: '', createdAt: '' } as const;
  await firstInstance.deleteOrganizationRootPermissionWithAudit('org', permission.id, audit);
  assert.deepEqual(await secondInstance.getOrganizationRootPermissions('org'), []);
});

test('cleanup finalization requires the current lease and claim and releases quota once', async () => {
  const db = new DatabaseStore();
  seed('organizations/org', organization({ uploadReservedBytes: 20 }));
  seed('uploadQuotaReservations/cleanup-session', { organizationId: 'org', reservedBytes: 20 });
  seed('uploadSessions/cleanup-session', { sessionId: 'cleanup-session', organizationId: 'org', status: 'aborting',
    storageKey: 'object-key', cleanupLeaseId: 'lease-b', cleanupClaimId: 'claim-b', completionClaimId: 'claim-b',
    cleanupLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(await db.finishUploadCleanup('org', 'cleanup-session', 'lease-a', 'claim-a', 'expired', {}), false);
  assert.equal(documents.has('uploadQuotaReservations/cleanup-session'), true);
  assert.equal(await db.finishUploadCleanup('org', 'cleanup-session', 'lease-b', 'claim-b', 'expired', {}), true);
  assert.equal(documents.has('uploadQuotaReservations/cleanup-session'), false);
  assert.equal(documents.get('organizations/org')?.uploadReservedBytes, 0);
  assert.equal(await db.finishUploadCleanup('org', 'cleanup-session', 'lease-b', 'claim-b', 'expired', {}), false);
});
