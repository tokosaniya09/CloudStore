import type { UploadSession } from '../types.js';
import type { DatabaseStore } from '../db.js';
import type { FileService } from './file.service.ts';
import type { S3StorageService } from './s3.service.ts';
import { UploadError } from './upload-errors.ts';
import { randomUUID } from 'node:crypto';

const MAX_CLEANUP_ATTEMPTS = 8;
const MAX_RETRY_MS = 24 * 60 * 60 * 1000;
const CLEANUP_LEASE_MS = 15 * 60 * 1000;
const CLEANUP_HEARTBEAT_MS = 5 * 60 * 1000;
const CLEANUP_ELIGIBLE = new Set(['active', 'failed', 'aborting', 'recovery_required', 'completing', 'compensating']);
const retryAt = (now: Date, attempt: number): string => {
  const base = Math.min(MAX_RETRY_MS, 60_000 * (2 ** Math.max(0, attempt - 1)));
  const jittered = Math.round(base * (0.8 + Math.random() * 0.4));
  return new Date(now.getTime() + Math.min(MAX_RETRY_MS, jittered)).toISOString();
};

export interface UploadCleanupDependencies {
  firestore: { runTransaction: (callback: (transaction: any) => Promise<any>) => Promise<any>; collection: (name: string) => any };
  uploadSessions: any;
  db: Pick<DatabaseStore, 'finishUploadCleanup' | 'beginUploadObjectCompensation'>;
  s3: Pick<S3StorageService, 'getObjectMetadata' | 'abortMultipartUpload' | 'deleteObject'>;
  fileService: Pick<FileService, 'completeFileUpload'>;
  authorizeTarget: (userId: string, organizationId: string, folderId: string | null, targetFileId?: string | null) => Promise<boolean>;
  clock?: () => Date;
}

/**
 * Claims each expired session transactionally before touching storage. Known completed
 * objects are finalized or compensated; cleanup never deletes an object based only on
 * a stale session snapshot.
 */
export async function cleanupExpiredUploads(
  dependencies: UploadCleanupDependencies,
  suppliedNow?: Date,
): Promise<{ expired: number; skipped: number; failed: number }> {
  const { firestore, uploadSessions, db, s3, fileService, authorizeTarget } = dependencies;
  const now = suppliedNow ?? new Date();
  const currentTime = () => dependencies.clock?.() ?? (suppliedNow ? suppliedNow : new Date());
  const snapshot = await uploadSessions.get();
  let expired = 0;
  let skipped = 0;
  let failed = 0;
  for (const document of snapshot.docs) {
    const session = document.data() as UploadSession;
    const completionLeaseExpired = session.completionLeaseExpiresAt
      ? Date.parse(session.completionLeaseExpiresAt) <= now.getTime()
      : Boolean(session.completionStartedAt && Number.isFinite(Date.parse(session.completionStartedAt))
        && now.getTime() - Date.parse(session.completionStartedAt) >= 60 * 60 * 1000);
    // A completion request may have reached S3 even after its Firestore lease expires.
    // Reconcile the object and retry completion; never race it with AbortMultipartUpload.
    const staleCompletion = false;
    const abandonedCleanup = Boolean(session.cleanupLeaseId && session.cleanupLeaseExpiresAt
      && Date.parse(session.cleanupLeaseExpiresAt) <= now.getTime() && CLEANUP_ELIGIBLE.has(session.status)
      && session.cleanupOutcome !== 'permanent_failure' && (session.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS);
    const expiredSession = Boolean(session.expiresAt && Date.parse(session.expiresAt) <= now.getTime());
    const retryDue = ['failed', 'recovery_required', 'compensating'].includes(session.status)
      && session.cleanupOutcome !== 'permanent_failure'
      && (session.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS
      && (!session.nextRetryAt || Date.parse(session.nextRetryAt) <= now.getTime());
    const attemptsRemain = (session.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS && session.cleanupOutcome !== 'permanent_failure';
    if (!(retryDue || (attemptsRemain && ['active', 'aborting'].includes(session.status) && expiredSession)
      || (attemptsRemain && staleCompletion && expiredSession) || abandonedCleanup)) continue;
    const leaseId = randomUUID();
    let claimedSession = await firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(document.ref);
      const currentSession = current.data() as UploadSession | undefined;
      const currentLeaseExpired = currentSession?.completionLeaseExpiresAt
        ? Date.parse(currentSession.completionLeaseExpiresAt) <= now.getTime()
        : Boolean(currentSession?.completionStartedAt && Number.isFinite(Date.parse(currentSession.completionStartedAt))
          && now.getTime() - Date.parse(currentSession.completionStartedAt) >= 60 * 60 * 1000);
      const currentCompletionStale = false;
      const currentCleanupAbandoned = Boolean(currentSession?.cleanupLeaseId && currentSession.cleanupLeaseExpiresAt
        && Date.parse(currentSession.cleanupLeaseExpiresAt) <= now.getTime() && CLEANUP_ELIGIBLE.has(currentSession.status)
        && currentSession.cleanupOutcome !== 'permanent_failure' && (currentSession.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS);
      const currentExpired = Boolean(currentSession?.expiresAt && Date.parse(currentSession.expiresAt) <= now.getTime());
      const currentRetryDue = ['failed', 'recovery_required', 'compensating'].includes(currentSession?.status || '')
        && currentSession?.cleanupOutcome !== 'permanent_failure'
        && (currentSession?.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS
        && (!currentSession?.nextRetryAt || Date.parse(currentSession.nextRetryAt) <= now.getTime());
      const currentAttemptsRemain = (currentSession?.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS
        && currentSession?.cleanupOutcome !== 'permanent_failure';
      if (!current.exists || currentSession?.status === 'completing' || !(currentRetryDue || (currentAttemptsRemain && ['active', 'aborting'].includes(currentSession?.status || '') && currentExpired)
        || (currentAttemptsRemain && currentCompletionStale && currentExpired) || currentCleanupAbandoned)) return false;
      if (currentSession?.cleanupLeaseExpiresAt && Date.parse(currentSession.cleanupLeaseExpiresAt) > now.getTime()) return false;
      if (currentSession?.status === 'aborting' && currentSession.abortStartedAt
        && now.getTime() - Date.parse(currentSession.abortStartedAt) < 15 * 60 * 1000) return false;
      if (currentSession?.cleanupOperation === 'abort_multipart' && currentSession.status !== 'aborting') return false;
      const nextStatus = currentSession?.status === 'compensating' || currentSession?.cleanupOperation === 'delete_object'
        ? 'compensating' : currentSession?.objectCompleted ? 'completing' : 'aborting';
      const attempt = (currentSession?.cleanupAttemptCount || 0) + 1;
      const claimId = randomUUID();
      transaction.update(document.ref, { status: nextStatus, completionClaimId: claimId, cleanupClaimId: claimId,
        cleanupOperation: currentSession?.cleanupOperation || (nextStatus === 'aborting' ? 'abort_multipart' : 'inspect_object'),
        cleanupLeaseId: leaseId, cleanupLeaseExpiresAt: new Date(now.getTime() + CLEANUP_LEASE_MS).toISOString(),
        cleanupAttemptCount: attempt, cleanupLastAttemptAt: now.toISOString(), updatedAt: now.toISOString(), cleanupStartedAt: now.toISOString() });
      return { ...currentSession!, status: nextStatus, cleanupClaimId: claimId, completionClaimId: claimId,
        cleanupLeaseId: leaseId, cleanupAttemptCount: attempt } as UploadSession;
    });
    if (!claimedSession) { skipped++; continue; }
    const persist = async (patch: Record<string, unknown>, releaseLease = true) => firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(document.ref);
      if (!current.exists || current.data()?.cleanupLeaseId !== leaseId || current.data()?.cleanupClaimId !== claimedSession!.cleanupClaimId
        || Date.parse(current.data()?.cleanupLeaseExpiresAt || '') <= currentTime().getTime()
        || (current.data()?.status === 'completed' && patch.status !== 'completed')) return false;
      transaction.update(document.ref, { ...patch, ...(releaseLease ? { cleanupLeaseId: null, cleanupLeaseExpiresAt: null, cleanupClaimId: null } : {}), updatedAt: new Date().toISOString() });
      return true;
    });
    let leaseLost = false;
    const operationController = new AbortController();
    const operationSignal = () => AbortSignal.any([operationController.signal, AbortSignal.timeout(60_000)]);
    const heartbeat = setInterval(() => {
      void firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(document.ref);
        const currentSession = current.data() as UploadSession | undefined;
        const wallClock = currentTime().getTime();
        if (!current.exists || currentSession?.cleanupLeaseId !== leaseId
          || currentSession.cleanupClaimId !== claimedSession!.cleanupClaimId
          || !currentSession.cleanupLeaseExpiresAt || Date.parse(currentSession.cleanupLeaseExpiresAt) <= wallClock) {
          leaseLost = true;
          operationController.abort(new Error('Cleanup lease was lost.'));
          return;
        }
        transaction.update(document.ref, { cleanupLeaseExpiresAt: new Date(wallClock + CLEANUP_LEASE_MS).toISOString(), updatedAt: new Date(wallClock).toISOString() });
      }).catch((error) => { leaseLost = true; operationController.abort(error); console.error(`Cleanup lease renewal failed for ${claimedSession!.sessionId}:`, error); });
    }, CLEANUP_HEARTBEAT_MS);
    heartbeat.unref();
    const leaseIsCurrentAndUncommitted = async (): Promise<boolean> => {
      if (leaseLost) return false;
      return firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(document.ref);
        const currentSession = current.data() as UploadSession | undefined;
        if (!current.exists || currentSession?.status === 'completed' || currentSession?.cleanupLeaseId !== leaseId
          || currentSession?.cleanupClaimId !== claimedSession!.cleanupClaimId
          || !currentSession.cleanupLeaseExpiresAt || Date.parse(currentSession.cleanupLeaseExpiresAt) <= currentTime().getTime()) return false;
        const files = await transaction.get(firestore.collection('files').where('s3StorageKey', '==', claimedSession!.storageKey));
        return files.empty && !currentSession.resultFileId && !currentSession.resultVersionId;
      });
    };
    try {
      if (!claimedSession.objectCompleted) {
        try {
          const objectMetadata = await s3.getObjectMetadata(claimedSession.storageKey, operationSignal());
          claimedSession = { ...claimedSession, objectCompleted: true, actualObjectSize: objectMetadata.contentLength, status: 'completing' };
          const recorded = await persist({ status: 'completing', objectCompleted: true, actualObjectSize: objectMetadata.contentLength }, false);
          if (!recorded) { skipped++; continue; }
        } catch (objectError) {
          if (!(objectError instanceof UploadError && objectError.code === 'CONFLICT')) throw objectError;
          if (!await leaseIsCurrentAndUncommitted()) { skipped++; continue; }
          const began = await persist({ cleanupOperation: 'abort_multipart', status: 'aborting' }, false);
          if (!began || !await leaseIsCurrentAndUncommitted()) { skipped++; continue; }
          await s3.abortMultipartUpload(claimedSession.storageKey, claimedSession.s3UploadId, operationSignal());
          if (leaseLost) { skipped++; continue; }
          // NoSuchUpload and lost responses are ambiguous. Verify no object exists;
          // if HEAD is unavailable or finds an object, retain the reservation for recovery.
          try { await s3.getObjectMetadata(claimedSession.storageKey, operationSignal());
            await persist({ status: 'recovery_required', cleanupOperation: 'reconcile', cleanupOutcome: 'ambiguous_abort', nextRetryAt: retryAt(now, claimedSession.cleanupAttemptCount || 1) });
            skipped++; continue;
          } catch (error) { if (!(error instanceof UploadError && error.code === 'CONFLICT')) throw error; }
          const finalized = await db.finishUploadCleanup(claimedSession.organizationId, claimedSession.sessionId, leaseId,
            claimedSession.cleanupClaimId!, 'expired', { expiredAt: new Date().toISOString(), cleanupOutcome: 'multipart_aborted' });
          if (!finalized) { skipped++; continue; }
          expired++;
          continue;
        }
      }
      if (claimedSession.status === 'compensating' || claimedSession.cleanupOperation === 'delete_object') {
        const began = await persist({ cleanupOperation: 'delete_object', status: 'compensating' }, false);
        if (!began) { skipped++; continue; }
        if (!await leaseIsCurrentAndUncommitted()) { skipped++; continue; }
        await s3.deleteObject(claimedSession.storageKey, operationSignal());
        if (leaseLost) { skipped++; continue; }
      } else if (claimedSession.objectCompleted) {
        const metadata = claimedSession.completionMetadata;
        const stillAuthorized = await authorizeTarget(claimedSession.ownerUid, claimedSession.organizationId,
          claimedSession.folderId || null, claimedSession.targetFileId);
        if (metadata && stillAuthorized) {
          if (!await leaseIsCurrentAndUncommitted()) { skipped++; continue; }
          await fileService.completeFileUpload(claimedSession.ownerUid, {
            reservationId: claimedSession.sessionId, uploadId: claimedSession.s3UploadId,
            completionClaimId: claimedSession.cleanupClaimId,
            s3Key: claimedSession.storageKey, fileName: metadata.fileName, extension: metadata.extension,
            mimeType: metadata.mimeType, sizeBytes: metadata.expectedSize, folderId: claimedSession.folderId,
            orgId: claimedSession.organizationId, parts: [], objectAlreadyCompleted: true,
            baseFileSize: claimedSession.baseFileSize,
          });
          await persist({ status: 'completed', cleanupOutcome: 'completion_recovered', cleanupCompletedAt: new Date().toISOString(), nextRetryAt: null });
          expired++;
          continue;
        }
        // Permission was revoked or metadata is incomplete: compensate the known object.
        if (!await leaseIsCurrentAndUncommitted()) { skipped++; continue; }
        const compensationClaimed = await db.beginUploadObjectCompensation(claimedSession.sessionId, claimedSession.cleanupClaimId!);
        if (!compensationClaimed) { skipped++; continue; }
        claimedSession = { ...claimedSession, status: 'compensating', cleanupOperation: 'delete_object' };
        const began = await persist({ status: 'compensating', cleanupOperation: 'delete_object' }, false);
        if (!began) { skipped++; continue; }
        await s3.deleteObject(claimedSession.storageKey, operationSignal());
        if (leaseLost) { skipped++; continue; }
      }
      const finalized = await db.finishUploadCleanup(claimedSession.organizationId, claimedSession.sessionId, leaseId,
        claimedSession.cleanupClaimId!, 'expired', { objectCompleted: false, expiredAt: new Date().toISOString(), cleanupOutcome: 'aborted_or_compensated' });
      if (!finalized) { skipped++; continue; }
      expired++;
    } catch (error) {
      failed++;
      console.error(`Could not clean up expired upload ${claimedSession.sessionId}:`, error);
      try {
        const transient = !(error instanceof UploadError && ['INVALID', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code));
        const nextAttempt = claimedSession.cleanupAttemptCount || 1;
        const retryScheduled = transient && nextAttempt < MAX_CLEANUP_ATTEMPTS;
        const stillCompensating = claimedSession.status === 'compensating' || claimedSession.cleanupOperation === 'delete_object';
        const retryStatus = stillCompensating ? 'compensating' : claimedSession.objectCompleted ? 'recovery_required' : 'failed';
        await persist({ status: retryStatus,
          failureMessage: 'Expired upload cleanup failed.', cleanupFailureAt: new Date().toISOString(),
          cleanupFailureReason: error instanceof Error ? error.message : 'Unknown cleanup failure.',
          nextRetryAt: retryScheduled ? retryAt(now, nextAttempt) : null,
          cleanupOutcome: retryScheduled ? 'retry_scheduled' : transient ? 'retry_exhausted' : 'permanent_failure' });
      } catch (stateError) {
        console.error(`Could not record cleanup failure for ${claimedSession.sessionId}:`, stateError);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
  return { expired, skipped, failed };
}
