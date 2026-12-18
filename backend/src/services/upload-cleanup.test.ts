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
    async runTransaction(callback: (transaction: any) => Promise<any>) {
      beforeTransaction?.();
      beforeTransaction = undefined;
      const writes: Array<{ ref: any; patch: Record<string, unknown> }> = [];
      const transaction = {
        async get(ref: { id: string }) {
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
    db: { async releaseUploadQuota() { releaseCalls++; } },
    s3: {
      async getObjectMetadata() {
        if (!objectPresent) throw new UploadError('CONFLICT', 'object missing');
        return { contentLength: 12 };
      },
      async abortMultipartUpload() {
        abortCalls++;
        if (abortFailureCount > 0) { abortFailureCount--; throw new Error('temporary S3 failure'); }
      },
      async deleteObject() { deleteCalls++; return true; },
    },
    fileService: {
      async completeFileUpload(_ownerId: string, request: { reservationId: string }) {
        finalizeCalls++;
        sessions.get(request.reservationId)!.status = 'completed';
        return {};
      },
    },
    sharing: { async getEffectivePermission() { return null; } },
    authorizeTarget: async () => true,
  } as never;
};

beforeEach(() => {
  sessions.clear(); abortCalls = 0; releaseCalls = 0; deleteCalls = 0; finalizeCalls = 0;
  abortFailureCount = 0; objectPresent = false; beforeTransaction = undefined;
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
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), now), { expired: 1, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 2);
  assert.equal(releaseCalls, 1);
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

test('missing completed objects abort idempotently; already-aborted S3 sessions still expire', async () => {
  sessions.set('already-aborted', makeSession('already-aborted', { status: 'aborting' }));
  assert.deepEqual(await cleanupExpiredUploads(dependencies(), new Date('2026-01-01T00:00:00.000Z')),
    { expired: 1, skipped: 0, failed: 0 });
  assert.equal(abortCalls, 1);
  assert.equal(releaseCalls, 1);
});
