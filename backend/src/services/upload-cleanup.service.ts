import type { UploadSession } from '../types.js';
import type { DatabaseStore } from '../db.js';
import type { FileService } from './file.service.ts';
import type { S3StorageService } from './s3.service.ts';
import { UploadError } from './upload-errors.ts';
import { randomUUID } from 'node:crypto';

const MAX_CLEANUP_ATTEMPTS = 8;
const MAX_RETRY_MS = 24 * 60 * 60 * 1000;
const retryAt = (now: Date, attempt: number): string => {
  const base = Math.min(MAX_RETRY_MS, 60_000 * (2 ** Math.max(0, attempt - 1)));
  const jittered = Math.round(base * (0.8 + Math.random() * 0.4));
  return new Date(now.getTime() + Math.min(MAX_RETRY_MS, jittered)).toISOString();
};

export interface UploadCleanupDependencies {
  firestore: { runTransaction: (callback: (transaction: any) => Promise<any>) => Promise<any> };
  uploadSessions: any;
  db: Pick<DatabaseStore, 'releaseUploadQuota'>;
  s3: Pick<S3StorageService, 'getObjectMetadata' | 'abortMultipartUpload' | 'deleteObject'>;
  fileService: Pick<FileService, 'completeFileUpload'>;
  authorizeTarget: (userId: string, organizationId: string, folderId: string | null, targetFileId?: string | null) => Promise<boolean>;
}

/**
 * Claims each expired session transactionally before touching storage. Known completed
 * objects are finalized or compensated; cleanup never deletes an object based only on
 * a stale session snapshot.
 */
export async function cleanupExpiredUploads(
  dependencies: UploadCleanupDependencies,
  now = new Date(),
): Promise<{ expired: number; skipped: number; failed: number }> {
  const { firestore, uploadSessions, db, s3, fileService, authorizeTarget } = dependencies;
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
    const staleCompletion = session.status === 'completing' && completionLeaseExpired;
    const abandonedCleanup = Boolean(session.cleanupLeaseId && session.cleanupLeaseExpiresAt
      && Date.parse(session.cleanupLeaseExpiresAt) <= now.getTime());
    const expiredSession = Boolean(session.expiresAt && Date.parse(session.expiresAt) <= now.getTime());
    const retryDue = ['failed', 'recovery_required'].includes(session.status)
      && session.cleanupOutcome !== 'permanent_failure'
      && (session.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS
      && (!session.nextRetryAt || Date.parse(session.nextRetryAt) <= now.getTime());
    if (!(retryDue || (['active', 'aborting'].includes(session.status) && expiredSession)
      || (staleCompletion && expiredSession) || abandonedCleanup)) continue;
    const leaseId = randomUUID();
    let claimedSession = await firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(document.ref);
      const currentSession = current.data() as UploadSession | undefined;
      const currentLeaseExpired = currentSession?.completionLeaseExpiresAt
        ? Date.parse(currentSession.completionLeaseExpiresAt) <= now.getTime()
        : Boolean(currentSession?.completionStartedAt && Number.isFinite(Date.parse(currentSession.completionStartedAt))
          && now.getTime() - Date.parse(currentSession.completionStartedAt) >= 60 * 60 * 1000);
      const currentCompletionStale = currentSession?.status === 'completing' && currentLeaseExpired;
      const currentCleanupAbandoned = Boolean(currentSession?.cleanupLeaseId && currentSession.cleanupLeaseExpiresAt
        && Date.parse(currentSession.cleanupLeaseExpiresAt) <= now.getTime());
      const currentExpired = Boolean(currentSession?.expiresAt && Date.parse(currentSession.expiresAt) <= now.getTime());
      const currentRetryDue = ['failed', 'recovery_required'].includes(currentSession?.status || '')
        && currentSession?.cleanupOutcome !== 'permanent_failure'
        && (currentSession?.cleanupAttemptCount || 0) < MAX_CLEANUP_ATTEMPTS
        && (!currentSession?.nextRetryAt || Date.parse(currentSession.nextRetryAt) <= now.getTime());
      if (!current.exists || !(currentRetryDue || (['active', 'aborting'].includes(currentSession?.status || '') && currentExpired)
        || (currentCompletionStale && currentExpired) || currentCleanupAbandoned)) return false;
      if (currentSession?.cleanupLeaseExpiresAt && Date.parse(currentSession.cleanupLeaseExpiresAt) > now.getTime()) return false;
      if (currentSession?.status === 'aborting' && currentSession.abortStartedAt
        && now.getTime() - Date.parse(currentSession.abortStartedAt) < 15 * 60 * 1000) return false;
      const nextStatus = currentSession?.objectCompleted ? 'completing' : 'aborting';
      const attempt = (currentSession?.cleanupAttemptCount || 0) + 1;
      transaction.update(document.ref, { status: nextStatus, completionClaimId: `cleanup-${currentSession!.sessionId}`,
        cleanupLeaseId: leaseId, cleanupLeaseExpiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
        cleanupAttemptCount: attempt, cleanupLastAttemptAt: now.toISOString(), updatedAt: now.toISOString(), cleanupStartedAt: now.toISOString() });
      return { ...currentSession!, status: nextStatus, cleanupLeaseId: leaseId, cleanupAttemptCount: attempt } as UploadSession;
    });
    if (!claimedSession) { skipped++; continue; }
    const persist = async (patch: Record<string, unknown>, releaseLease = true) => firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(document.ref);
      if (!current.exists || current.data()?.cleanupLeaseId !== leaseId) return false;
      transaction.update(document.ref, { ...patch, ...(releaseLease ? { cleanupLeaseId: null, cleanupLeaseExpiresAt: null } : {}), updatedAt: new Date().toISOString() });
      return true;
    });
    try {
      if (!claimedSession.objectCompleted) {
        try {
          const objectMetadata = await s3.getObjectMetadata(claimedSession.storageKey);
          claimedSession = { ...claimedSession, objectCompleted: true, actualObjectSize: objectMetadata.contentLength, status: 'completing' };
          const recorded = await persist({ status: 'completing', objectCompleted: true, actualObjectSize: objectMetadata.contentLength }, false);
          if (!recorded) { skipped++; continue; }
        } catch (objectError) {
          if (!(objectError instanceof UploadError && objectError.code === 'CONFLICT')) throw objectError;
          await s3.abortMultipartUpload(claimedSession.storageKey, claimedSession.s3UploadId);
          await db.releaseUploadQuota(claimedSession.organizationId, claimedSession.sessionId);
          await persist({ status: 'expired', expiredAt: new Date().toISOString(), cleanupOutcome: 'multipart_aborted', nextRetryAt: null });
          expired++;
          continue;
        }
      }
      if (claimedSession.objectCompleted) {
        const metadata = claimedSession.completionMetadata;
        const stillAuthorized = await authorizeTarget(claimedSession.ownerUid, claimedSession.organizationId,
          claimedSession.folderId || null, claimedSession.targetFileId);
        if (metadata && stillAuthorized) {
          await fileService.completeFileUpload(claimedSession.ownerUid, {
            reservationId: claimedSession.sessionId, uploadId: claimedSession.s3UploadId,
            completionClaimId: `cleanup-${claimedSession.sessionId}`,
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
        await s3.deleteObject(claimedSession.storageKey);
      }
      await db.releaseUploadQuota(claimedSession.organizationId, claimedSession.sessionId);
      await persist({ status: 'expired', objectCompleted: false, expiredAt: new Date().toISOString(), cleanupOutcome: 'aborted_or_compensated', nextRetryAt: null });
      expired++;
    } catch (error) {
      failed++;
      console.error(`Could not clean up expired upload ${claimedSession.sessionId}:`, error);
      try {
        const transient = !(error instanceof UploadError && ['INVALID', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code));
        const nextAttempt = claimedSession.cleanupAttemptCount || 1;
        await persist({ status: claimedSession.objectCompleted ? 'recovery_required' : 'failed',
          failureMessage: 'Expired upload cleanup failed.', cleanupFailureAt: new Date().toISOString(),
          cleanupFailureReason: error instanceof Error ? error.message : 'Unknown cleanup failure.',
          nextRetryAt: transient && nextAttempt < MAX_CLEANUP_ATTEMPTS ? retryAt(now, nextAttempt) : null,
          cleanupOutcome: transient ? 'retry_scheduled' : 'permanent_failure' });
      } catch (stateError) {
        console.error(`Could not record cleanup failure for ${claimedSession.sessionId}:`, stateError);
      }
    }
  }
  return { expired, skipped, failed };
}
