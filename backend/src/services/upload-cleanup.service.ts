import type { UploadSession } from '../types.js';
import type { DatabaseStore } from '../db.js';
import type { FileService } from './file.service.ts';
import type { S3StorageService } from './s3.service.ts';
import type { SharingService } from './sharing.service.ts';
import { UploadError } from './upload-errors.ts';

export interface UploadCleanupDependencies {
  firestore: { runTransaction: (callback: (transaction: any) => Promise<any>) => Promise<any> };
  uploadSessions: any;
  db: Pick<DatabaseStore, 'releaseUploadQuota'>;
  s3: Pick<S3StorageService, 'getObjectMetadata' | 'abortMultipartUpload' | 'deleteObject'>;
  fileService: Pick<FileService, 'completeFileUpload'>;
  sharing: Pick<SharingService, 'getEffectivePermission'>;
  authorizeTarget: (userId: string, organizationId: string, folderId: string | null) => Promise<boolean>;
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
  const { firestore, uploadSessions, db, s3, fileService, sharing, authorizeTarget } = dependencies;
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
    if (!(['active', 'failed', 'aborting', 'recovery_required'].includes(session.status) || staleCompletion)
      || !session.expiresAt || Date.parse(session.expiresAt) > now.getTime()) continue;
    let claimedSession = await firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(document.ref);
      const currentSession = current.data() as UploadSession | undefined;
      const currentLeaseExpired = currentSession?.completionLeaseExpiresAt
        ? Date.parse(currentSession.completionLeaseExpiresAt) <= now.getTime()
        : Boolean(currentSession?.completionStartedAt && Number.isFinite(Date.parse(currentSession.completionStartedAt))
          && now.getTime() - Date.parse(currentSession.completionStartedAt) >= 60 * 60 * 1000);
      const currentCompletionStale = currentSession?.status === 'completing' && currentLeaseExpired;
      if (!current.exists || !(['active', 'failed', 'aborting', 'recovery_required'].includes(currentSession?.status || '') || currentCompletionStale)
        || !current.data()?.expiresAt || Date.parse(current.data()!.expiresAt) > now.getTime()) return false;
      if (currentSession?.status === 'aborting' && currentSession.abortStartedAt
        && now.getTime() - Date.parse(currentSession.abortStartedAt) < 15 * 60 * 1000) return false;
      const nextStatus = currentSession?.objectCompleted ? 'completing' : 'aborting';
      transaction.update(document.ref, { status: nextStatus, completionClaimId: `cleanup-${currentSession!.sessionId}`,
        updatedAt: now.toISOString(), cleanupStartedAt: now.toISOString() });
      return { ...currentSession!, status: nextStatus } as UploadSession;
    });
    if (!claimedSession) { skipped++; continue; }
    try {
      if (!claimedSession.objectCompleted) {
        try {
          const objectMetadata = await s3.getObjectMetadata(claimedSession.storageKey);
          claimedSession = { ...claimedSession, objectCompleted: true, actualObjectSize: objectMetadata.contentLength, status: 'completing' };
          await document.ref.update({ status: 'completing', objectCompleted: true, actualObjectSize: objectMetadata.contentLength, updatedAt: new Date().toISOString() });
        } catch (objectError) {
          if (!(objectError instanceof UploadError && objectError.code === 'CONFLICT')) throw objectError;
          await s3.abortMultipartUpload(claimedSession.storageKey, claimedSession.s3UploadId);
          await db.releaseUploadQuota(claimedSession.organizationId, claimedSession.sessionId);
          await document.ref.update({ status: 'expired', updatedAt: new Date().toISOString(), expiredAt: new Date().toISOString(), cleanupOutcome: 'multipart_aborted' });
          expired++;
          continue;
        }
      }
      if (claimedSession.objectCompleted) {
        const metadata = claimedSession.completionMetadata;
        const targetPermission = claimedSession.targetFileId
          ? await sharing.getEffectivePermission(claimedSession.ownerUid, claimedSession.targetFileId)
          : null;
        const stillAuthorized = claimedSession.targetFileId
          ? ['EDIT', 'OWNER'].includes(targetPermission || '')
          : await authorizeTarget(claimedSession.ownerUid, claimedSession.organizationId, claimedSession.folderId || null);
        if (metadata && stillAuthorized) {
          await fileService.completeFileUpload(claimedSession.ownerUid, {
            reservationId: claimedSession.sessionId, uploadId: claimedSession.s3UploadId,
            s3Key: claimedSession.storageKey, fileName: metadata.fileName, extension: metadata.extension,
            mimeType: metadata.mimeType, sizeBytes: metadata.expectedSize, folderId: claimedSession.folderId,
            orgId: claimedSession.organizationId, parts: [], objectAlreadyCompleted: true,
            baseFileSize: claimedSession.baseFileSize,
          });
          await document.ref.update({ cleanupOutcome: 'completion_recovered', cleanupCompletedAt: new Date().toISOString() });
          expired++;
          continue;
        }
        // Permission was revoked or metadata is incomplete: compensate the known object.
        await s3.deleteObject(claimedSession.storageKey);
      }
      await db.releaseUploadQuota(claimedSession.organizationId, claimedSession.sessionId);
      await document.ref.update({ status: 'expired', objectCompleted: false, updatedAt: new Date().toISOString(), expiredAt: new Date().toISOString(), cleanupOutcome: 'aborted_or_compensated' });
      expired++;
    } catch (error) {
      failed++;
      console.error(`Could not clean up expired upload ${claimedSession.sessionId}:`, error);
      try {
        await document.ref.update({ status: claimedSession.objectCompleted ? 'recovery_required' : 'failed', updatedAt: new Date().toISOString(), failureMessage: 'Expired upload cleanup failed.', cleanupFailureAt: new Date().toISOString() });
      } catch (stateError) {
        console.error(`Could not record cleanup failure for ${claimedSession.sessionId}:`, stateError);
      }
    }
  }
  return { expired, skipped, failed };
}
