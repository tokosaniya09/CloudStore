import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { UploadSession } from '../types.js';
import { UploadError } from './upload-errors.ts';
import { cleanupExpiredUploads } from './upload-cleanup.service.ts';

const sessions = new Map<string, UploadSession & Record<string, unknown>>();
let abortCalls = 0;
let releaseCalls = 0;
let deleteCalls = 0;
let finalizeCalls = 0;
let abortFailureCount = 0;
let objectPresent = false;
let beforeTransaction: (() => void) | undefined;
let authorizedTarget: (string | null | undefined)[] = [];
let targetAuthorization = true;
let onAuthorize: (() => void) | undefined;
let onDelete: (() => Promise<void>) | undefined;
let onAbort: (() => Promise<void>) | undefined;

const makeSession = (sessionId: string, overrides: Partial<UploadSession> = {}) => ({
  sessionId, ownerUid: 'owner', organizationId: 'org', folderId: null,
  s3UploadId: `upload-${sessionId}`, storageKey: `orgs/org/folders/root/${sessionId}`,
  status: 'active' as const, createdAt: '', expiresAt: '2020-01-01T00:00:00.000Z',
  ...overrides,
});

const dependencies = () => {
  const uploadSessions = {
    async get() {
      return { docs: Array.from(sessions.values()).map((data) => ({
        ref: { id: data.sessionId, async update(patch: Record<string, unknown>) { Object.assign(data, patch); } },
        data: () => data,
      })) };
    },
  };
  const firestore = {
    collection(name: string) { return { where: (_field: string, _op: string, _value: unknown) => ({ collection: name, filters: true }) }; },
    async runTransaction(callback: (transaction: any) => Promise<any>) {
      beforeTransaction?.();
      beforeTransaction = undefined;
      const writes: Array<{ ref: any; patch: Record<string, unknown> }> = [];
      const transaction = {
        async get(ref: { id: string }) {
          if ('filters' in ref) return { empty: true, docs: [] };
          const data = sessions.get(ref.id);
          return { exists: Boolean(data), data: () => data };
        },
        update(ref: { id: string }, patch: Record<string, unknown>) { writes.push({ ref, patch }); },
      };
      const result = await callback(transaction);
      for (const write of writes) Object.assign(sessions.get(write.ref.id)!, write.patch);
      return result;
    },
  };
  return {
    firestore,
    uploadSessions,
    db: { async beginUploadObjectCompensation(sessionId: string, claimId: string) {
      const session = sessions.get(sessionId);
      if (!session || session.cleanupClaimId !== claimId || session.status === 'completed') return false;
      session.status = 'compensating'; session.cleanupOperation = 'delete_object'; return true;
    }, async finishUploadCleanup(_org: string, sessionId: string, leaseId: string, claimId: string, status: string, details: Record<string, unknown>) {
      const session = sessions.get(sessionId);
      if (!session || session.cleanupLeaseId !== leaseId || session.cleanupClaimId !== claimId || session.status === 'completed') return false;
      Object.assign(session, details, { status, cleanupLeaseId: null, cleanupLeaseExpiresAt: null, cleanupClaimId: null });
      releaseCalls++;
      return true;
    } },
    s3: {
      async getObjectMetadata() {
        if (!objectPresent) throw new UploadError('CONFLICT', 'object missing');
        return { contentLength: 12 };
      },
      async abortMultipartUpload() {
        abortCalls++;
        await onAbort?.();
        if (abortFailureCount > 0) { abortFailureCount--; throw new Error('temporary S3 failure'); }
      },
      async deleteObject() { deleteCalls++; await onDelete?.(); objectPresent = false; return true; },
    },
    fileService: {
      async completeFileUpload(_ownerId: string, request: { reservationId: string }) {
        finalizeCalls++;
        sessions.get(request.reservationId)!.status = 'completed';
        return {};
      },
    },
    authorizeTarget: async (_userId: string, _org: string, _folder: string | null, targetFileId?: string | null) => {
      authorizedTarget.push(targetFileId); onAuthorize?.(); onAuthorize = undefined; return targetAuthorization;
    },
  } as never;
};

beforeEach(() => {
  sessions.clear(); abortCalls = 0; releaseCalls = 0; deleteCalls = 0; finalizeCalls = 0;
  abortFailureCount = 0; objectPresent = false; beforeTransaction = undefined;
  authorizedTarget = []; targetAuthorization = true;
  onAuthorize = undefined;
  onDelete = undefined; onAbort = undefined;
});
test('expired active sessions abort and release quota once; repeated cleanup is idempotent', async () => {
  sessions.set('active', makeSession('active'));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 1, skipped: 0, failed: 0 });
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 1);
  assert.equal(releaseCalls, 1);
  assert.equal(sessions.get('active')?.status, 'expired');
});

test('failed S3 abort stays retryable and cleanup can succeed on a later run', async () => {
  sessions.set('retry', makeSession('retry'));
  abortFailureCount = 1;
  const now = new Date('2026-01-01T00:00:00.000Z');
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), now), { expired: 0, skipped: 0, failed: 1 });
  assert.equal(sessions.get('retry')?.status, 'failed');
  assert.ok(sessions.get('retry')?.nextRetryAt);
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date(now.getTime() + 2 * 60 * 1000)), { expired: 1, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 2);
  assert.equal(releaseCalls, 1);
});

test('recovery retries are eligible before original expiry and respect nextRetryAt', async () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  sessions.set('early-retry', makeSession('early-retry', {
    status: 'recovery_required', expiresAt: '2026-02-01T00:00:00.000Z',
    nextRetryAt: '2026-01-01T00:01:00.000Z', cleanupAttemptCount: 1,
  }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), now), { expired: 0, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 0);
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date(now.getTime() + 60_000)), { expired: 1, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 1);
});

test('cleanup skips sessions concurrently claimed by completion or abort', async () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  sessions.set('completion-race', makeSession('completion-race'));
  beforeTransaction = () => { sessions.get('completion-race')!.status = 'completing'; };
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), now), { expired: 0, skipped: 1, failed: 0 });
  assert.equal(abortCalls, 0);

  sessions.set('abort-race', makeSession('abort-race'));
  beforeTransaction = () => { Object.assign(sessions.get('abort-race')!, { status: 'aborting', abortStartedAt: now.toISOString() }); };
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), now), { expired: 0, skipped: 1, failed: 0 });
  assert.equal(abortCalls, 0);
});

test('stale completing sessions are recovered or aborted after the expiry grace period', async () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  sessions.set('stale-completion', makeSession('stale-completion', {
    status: 'completing', completionStartedAt: '2025-12-31T22:00:00.000Z',
  }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), now), { expired: 1, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 1);
  assert.equal(releaseCalls, 1);
  assert.equal(sessions.get('stale-completion')?.status, 'expired');

  sessions.set('fresh-completion', makeSession('fresh-completion', {
    status: 'completing', completionStartedAt: '2025-12-31T23:30:00.000Z',
  }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), now), { expired: 0, skipped: 0, failed: 0 });
  assert.equal(sessions.get('fresh-completion')?.status, 'completing');
});

test('known completed objects recover metadata without being deleted', async () => {
  sessions.set('completed', makeSession('completed', {
    status: 'recovery_required', objectCompleted: true, actualObjectSize: 12,
    expectedSize: 12,
    completionMetadata: { fileName: 'report.txt', extension: 'txt', mimeType: 'text/plain', expectedSize: 12 },
  }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 1, skipped: 0, failed: 0 });
  assert.equal(finalizeCalls, 1);
  assert.equal(deleteCalls, 0);
  assert.equal(releaseCalls, 0);
  assert.equal(sessions.get('completed')?.status, 'completed');
});

test('recovery rechecks file and destination authorization and compensates revoked access', async () => {
  objectPresent = true;
  targetAuthorization = false;
  sessions.set('revoked-target', makeSession('revoked-target', {
    status: 'recovery_required', targetFileId: 'target-file', objectCompleted: true, actualObjectSize: 12,
    completionMetadata: { fileName: 'report.txt', extension: 'txt', mimeType: 'text/plain', expectedSize: 12 },
  }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 1, skipped: 0, failed: 0 });
  assert.deepEqual(authorizedTarget, ['target-file']);
  assert.equal(finalizeCalls, 0);
  assert.equal(deleteCalls, 1);
  assert.equal(releaseCalls, 1);
});

test('completed sessions with expired cleanup leases are never reclaimed or deleted', async () => {
  sessions.set('committed', makeSession('committed', {
    status: 'completed', objectCompleted: true, resultFileId: 'file-committed', resultVersionId: 'version-committed',
    cleanupLeaseId: 'old-lease', cleanupClaimId: 'old-claim', cleanupLeaseExpiresAt: '2025-12-31T00:00:00.000Z',
  }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 0, failed: 0 });
  assert.equal(deleteCalls, 0);
  assert.equal(abortCalls, 0);
  assert.equal(releaseCalls, 0);
  assert.equal(sessions.get('committed')?.status, 'completed');
});

test('a worker that loses its lease cannot delete the object or release quota', async () => {
  objectPresent = true;
  targetAuthorization = false;
  sessions.set('fenced', makeSession('fenced', {
    status: 'recovery_required', objectCompleted: true, actualObjectSize: 12,
    completionMetadata: { fileName: 'x.txt', extension: 'txt', mimeType: 'text/plain', expectedSize: 12 },
  }));
  onAuthorize = () => Object.assign(sessions.get('fenced')!, { cleanupLeaseId: 'worker-b', cleanupClaimId: 'claim-b' });
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 1, failed: 0 });
  assert.equal(deleteCalls, 0);
  assert.equal(releaseCalls, 0);
  assert.equal(sessions.get('fenced')?.cleanupClaimId, 'claim-b');
});

test('exhausted attempts are not reclaimed through an abandoned lease', async () => {
  sessions.set('exhausted', makeSession('exhausted', {
    status: 'failed', cleanupAttemptCount: 8, cleanupOutcome: 'retry_exhausted',
    cleanupLeaseId: 'old-worker', cleanupClaimId: 'old-claim', cleanupLeaseExpiresAt: '2025-12-31T00:00:00.000Z',
  }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 0);
  assert.equal(releaseCalls, 0);
  assert.equal(sessions.get('exhausted')?.cleanupLeaseId, 'old-worker');
});

test('missing completed objects abort idempotently; already-aborted S3 sessions still expire', async () => {
  sessions.set('already-aborted', makeSession('already-aborted', { status: 'aborting' }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 1, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 1);
  assert.equal(releaseCalls, 1);
});

test('lease loss immediately before S3 deletion prevents the request', async () => {
  objectPresent = true; targetAuthorization = false;
  sessions.set('before-delete', makeSession('before-delete', { status: 'recovery_required', objectCompleted: true }));
  onAuthorize = () => Object.assign(sessions.get('before-delete')!, { cleanupLeaseId: 'replacement', cleanupClaimId: 'replacement-claim' });
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 1, failed: 0 });
  assert.equal(deleteCalls, 0);
});

test('in-flight delete outcome remains recoverable and replacement claim owns persisted state', async () => {
  objectPresent = true; targetAuthorization = false;
  sessions.set('during-delete', makeSession('during-delete', { status: 'recovery_required', objectCompleted: true }));
  onDelete = async () => { Object.assign(sessions.get('during-delete')!, { cleanupLeaseId: 'replacement', cleanupClaimId: 'replacement-claim', cleanupLeaseExpiresAt: '2026-01-02T00:00:00.000Z' }); };
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 1, failed: 0 });
  assert.equal(sessions.get('during-delete')?.cleanupClaimId, 'replacement-claim');
  assert.equal(sessions.get('during-delete')?.status, 'compensating');
  assert.equal(releaseCalls, 0);
});

test('successful delete before worker crash is safely retried and reservation released once', async () => {
  objectPresent = true; targetAuthorization = false;
  sessions.set('delete-crash', makeSession('delete-crash', { status: 'compensating', cleanupOperation: 'delete_object', objectCompleted: true,
    nextRetryAt: '2025-12-31T00:00:00.000Z', cleanupAttemptCount: 1 }));
  onDelete = async () => { objectPresent = false; throw new Error('worker lost response after S3 applied delete'); };
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 0, failed: 1 });
  onDelete = undefined;
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:02:00.000Z')),
    { expired: 1, skipped: 0, failed: 0 });
  assert.equal(deleteCalls, 2);
  assert.equal(releaseCalls, 1);
});

test('successful abort with lost response retries idempotently and releases quota once', async () => {
  sessions.set('abort-crash', makeSession('abort-crash'));
  onAbort = async () => { throw new Error('worker lost response after S3 applied abort'); };
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 0, skipped: 0, failed: 1 });
  onAbort = undefined;
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:02:00.000Z')),
    { expired: 1, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 2);
  assert.equal(releaseCalls, 1);
});
