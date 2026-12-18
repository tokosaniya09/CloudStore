import { db } from '../db.js';
import { FileItem, FileVersion, FileUploadCompleteRequest } from '../types.js';
import { s3StorageService } from './s3.service.ts';
import { kafkaService } from './kafka.service.ts';
import { UploadError } from './upload-errors.ts';

export class FileService {
  /** Complete the object first, then atomically finalize its Firestore metadata. */
  public async completeFileUpload(userId: string, req: FileUploadCompleteRequest): Promise<FileItem> {
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0
      || (req.baseFileSize !== undefined && req.baseFileSize !== null && (!Number.isSafeInteger(req.baseFileSize) || req.baseFileSize < 0))
      || !req.fileName.trim()
      || !req.mimeType || !req.extension || !req.s3Key.startsWith(`orgs/${req.orgId}/folders/${req.folderId || 'root'}/`)) {
      throw new UploadError('INVALID', 'Upload metadata is invalid.');
    }

    let objectCompleted = req.objectAlreadyCompleted === true;
    let leaseHeartbeat: NodeJS.Timeout | undefined;
    let leaseLost = false;
    const operationController = new AbortController();
    const operationSignal = () => AbortSignal.any([operationController.signal, AbortSignal.timeout(60_000)]);
    try {
      await db.renewUploadCompletionLease(req.reservationId, req.completionClaimId);
      leaseHeartbeat = setInterval(() => {
        db.renewUploadCompletionLease(req.reservationId, req.completionClaimId).catch((error) => {
          leaseLost = true;
          operationController.abort(error);
          console.error(`Could not renew completion lease for ${req.reservationId}:`, error);
        });
      }, 5 * 60 * 1000);
      leaseHeartbeat.unref();
      if (!objectCompleted && req.uploadId) {
        try {
          const completed = req.sizeBytes === 0 && (req.parts || []).length === 0
            ? await s3StorageService.completeEmptyUpload(req.s3Key, req.uploadId)
            : await s3StorageService.completeMultipartUpload(req.s3Key, req.uploadId, req.parts || [], operationSignal());
          if (!completed) throw new UploadError('UNAVAILABLE', 'Storage did not confirm multipart completion.');
          objectCompleted = true;
        } catch (completeError) {
          // S3 may have accepted CompleteMultipartUpload while the response was lost.
          // The generated key is unique to this session, so a successful HEAD is safe
          // evidence to continue with metadata finalization.
          try {
            await s3StorageService.getObjectMetadata(req.s3Key, operationSignal());
            objectCompleted = true;
          } catch {
            throw completeError;
          }
        }
      } else if (!objectCompleted && !req.uploadId) {
        throw new UploadError('INVALID', 'Upload session is invalid.');
      }

      // If multipart completion succeeded but the response was lost, recovery retries
      // reach this point after the handler marks the session recoverable. A missing
      // object remains an infrastructure error and is not treated as a successful file.
      if (leaseLost) throw new UploadError('CONFLICT', 'Upload completion lease renewal failed.');
      const metadata = await s3StorageService.getObjectMetadata(req.s3Key, operationSignal());
      const actualSize = metadata.contentLength;
      if (!Number.isSafeInteger(actualSize) || actualSize < 0) throw new UploadError('UNAVAILABLE', 'Completed object size could not be verified.');
      await db.markUploadObjectCompleted(req.reservationId, actualSize, req.completionClaimId);
      if (actualSize !== req.sizeBytes) throw new UploadError('INVALID', 'Uploaded object size does not match the declared size.');
      await db.renewUploadCompletionLease(req.reservationId, req.completionClaimId);
      const reservationBytes = Math.max(0, actualSize - (req.baseFileSize || 0));
      await db.reserveUploadQuota(req.orgId, req.reservationId, reservationBytes, req.completionClaimId);
      const finalized = await db.commitUploadedFile(req.orgId, req.reservationId, {
        ownerId: userId, fileName: req.fileName, extension: req.extension,
        mimeType: req.mimeType, actualSize, s3Key: req.s3Key, completionClaimId: req.completionClaimId,
      });

      db.redisCache.delete(`file:${finalized.file.id}`);
      kafkaService.publish('file-events-topic', finalized.file.id, {
        eventType: 'FileUploaded', fileId: finalized.file.id, userId,
        details: { fileName: finalized.file.name, version: finalized.file.currentVersionNumber, sizeBytes: actualSize, orgId: req.orgId },
      });
      return finalized.file;
    } catch (error) {
      if (!await db.ownsUploadCompletionClaim(req.reservationId, req.completionClaimId)) {
        throw new UploadError('CONFLICT', 'Upload completion claim is no longer active.');
      }
      const permanent = error instanceof UploadError && ['INVALID', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'QUOTA'].includes(error.code);
      if (objectCompleted && permanent) {
        try {
          if (!await db.beginUploadObjectCompensation(req.reservationId, req.completionClaimId)) {
            throw new UploadError('CONFLICT', 'Upload compensation claim could not be acquired.');
          }
          await s3StorageService.deleteObject(req.s3Key, operationSignal());
          await db.failUploadAndReleaseQuota(req.orgId, req.reservationId,
            error instanceof Error ? error.message : 'Upload finalization failed.', req.completionClaimId);
        } catch (cleanupError) {
          console.error(`Upload compensation failed for session ${req.reservationId}:`, cleanupError);
          throw new UploadError('UNAVAILABLE', 'Upload finalization requires recovery.');
        }
      }
      // Infrastructure errors retain the object/session for a safe metadata retry.
      if (objectCompleted && !permanent) {
        try {
          await db.setUploadSessionState(req.reservationId, 'recovery_required', {
            objectCompleted: true, failureMessage: 'Metadata finalization requires retry.',
          }, req.completionClaimId);
        } catch (stateError) {
          console.error(`Could not persist upload recovery state for ${req.reservationId}:`, stateError);
        }
      }
      throw error;
    } finally {
      if (leaseHeartbeat) clearInterval(leaseHeartbeat);
    }
  }

  /**
   * Rollback file to a specific prior version
   */
  public async rollbackFileVersion(fileId: string, versionNumber: number, userId: string): Promise<{ file: FileItem; newVersion: FileVersion }> {
    const currentFile = db.files.get(fileId);
    if (!currentFile || currentFile.isDeleted) {
      throw new Error('File not found');
    }
    const file = { ...currentFile };

    const targetVersion = db.fileVersions.find((v) => v.fileId === fileId && v.versionNumber === versionNumber);
    if (!targetVersion) {
      throw new Error(`Version ${versionNumber} not found for this file`);
    }

    const now = new Date().toISOString();
    const newVersionNumber = file.currentVersionNumber + 1;

    // Update file state to point to target version s3 key & size
    file.currentVersionNumber = newVersionNumber;
    file.s3StorageKey = targetVersion.s3StorageKey;
    file.sizeBytes = targetVersion.sizeBytes;
    file.updatedAt = now;

    // Create new version entry reflecting the rollback
    const rollbackVersion: FileVersion = {
      id: 'ver-' + Math.random().toString(36).substring(2, 9),
      fileId: file.id,
      versionNumber: newVersionNumber,
      s3StorageKey: targetVersion.s3StorageKey,
      sizeBytes: targetVersion.sizeBytes,
      uploadedById: userId,
      createdAt: now,
    };
    await db.saveFile(file);
    await db.saveFileVersion(rollbackVersion);

    kafkaService.publish('file-events-topic', file.id, {
      eventType: 'FileVersionRollback',
      fileId: file.id,
      userId,
      details: { fileName: file.name, targetVersion: versionNumber, newVersionNumber },
    });

    return { file, newVersion: rollbackVersion };
  }

  /**
   * Generate S3 Pre-Signed Download URL
   */
  public async createDownloadUrl(fileId: string, userId: string, isDownload: boolean = false): Promise<string> {
    const file = db.files.get(fileId);
    if (!file || file.isDeleted) {
      throw new Error('File not found');
    }

    kafkaService.publish('file-events-topic', file.id, {
      eventType: 'FileDownloaded',
      fileId: file.id,
      userId,
      details: { fileName: file.name, version: file.currentVersionNumber },
    });

    return await s3StorageService.generatePreSignedDownloadUrl(file.s3StorageKey, file.name, isDownload, 60, file.id);
  }

  /**
   * Get version history for a file
   */
  public getFileVersions(fileId: string): FileVersion[] {
    const versionMap = new Map<string, FileVersion>();
    for (const v of db.fileVersions) {
      if (v.fileId === fileId) {
        const key = `${v.fileId}-v${v.versionNumber}`;
        if (!versionMap.has(key)) {
          versionMap.set(key, v);
        }
      }
    }
    return Array.from(versionMap.values()).sort((a, b) => b.versionNumber - a.versionNumber);
  }

  /**
   * Soft delete file & restore file
   */
  public async deleteFile(fileId: string, userId: string): Promise<void> {
    const currentFile = db.files.get(fileId);
    if (!currentFile || currentFile.isDeleted) throw new Error('File not found');
    const file = { ...currentFile };

    file.isDeleted = true;
    file.deletedAt = new Date().toISOString();
    await db.saveFile(file);

    const currentOrg = db.organizations.get(file.organizationId);
    if (currentOrg) {
      const org = { ...currentOrg };
      org.storageUsedBytes = Math.max(0, org.storageUsedBytes - file.sizeBytes);
      await db.saveOrg(org);
    }

    kafkaService.publish('file-events-topic', file.id, {
      eventType: 'FileDeleted',
      fileId: file.id,
      userId,
      details: { fileName: file.name },
    });
  }

  public async restoreFile(fileId: string, userId: string): Promise<void> {
    const currentFile = db.files.get(fileId);
    if (!currentFile || !currentFile.isDeleted) throw new Error('File not found or not in trash');
    const file = { ...currentFile };

    file.isDeleted = false;
    file.deletedAt = null;
    await db.saveFile(file);

    const currentOrg = db.organizations.get(file.organizationId);
    if (currentOrg) {
      const org = { ...currentOrg };
      org.storageUsedBytes += file.sizeBytes;
      await db.saveOrg(org);
    }

    kafkaService.publish('file-events-topic', file.id, {
      eventType: 'FileRestored',
      fileId: file.id,
      userId,
      details: { fileName: file.name },
    });
  }

  public async permanentDeleteFile(fileId: string, userId: string): Promise<void> {
    const file = db.files.get(fileId);
    if (!file) throw new Error('File not found');

    // Delete in S3 Object Storage
    if (file.s3StorageKey) {
      await s3StorageService.deleteObject(file.s3StorageKey);
    }

    await db.removeFile(file.id);
    kafkaService.publish('file-events-topic', file.id, {
      eventType: 'FilePermanentlyDeleted',
      fileId: file.id,
      userId,
      details: { fileName: file.name },
    });
  }

  public async emptyTrash(orgId: string, userId: string): Promise<{ deletedFilesCount: number; deletedFoldersCount: number }> {
    const trashFiles = this.getTrashFiles(orgId);
    let deletedFilesCount = 0;

    for (const file of trashFiles) {
      await this.permanentDeleteFile(file.id, userId);
      deletedFilesCount++;
    }

    // Also remove any deleted folders for this org
    let deletedFoldersCount = 0;
    const deletedFolders = Array.from(db.folders.values()).filter((f) => f.organizationId === orgId && f.isDeleted);
    for (const folder of deletedFolders) {
      await db.removeFolder(folder.id);
      deletedFoldersCount++;
    }

    return { deletedFilesCount, deletedFoldersCount };
  }

  public getTrashFiles(orgId: string): FileItem[] {
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();

    return Array.from(db.files.values()).filter((f) => {
      if (f.organizationId !== orgId || !f.isDeleted) return false;
      if (!f.deletedAt) return true;
      const deletedTime = new Date(f.deletedAt).getTime();
      return now - deletedTime < SEVEN_DAYS_MS;
    });
  }

  public searchFiles(orgId: string, query: string): FileItem[] {
    if (!query) {
      return Array.from(db.files.values()).filter((f) => f.organizationId === orgId && !f.isDeleted);
    }
    const q = query.toLowerCase();
    return Array.from(db.files.values()).filter((f) => {
      if (f.organizationId !== orgId || f.isDeleted) return false;
      const matchesName = f.name.toLowerCase().includes(q);
      const matchesTag = f.tags && f.tags.some((t) => t.toLowerCase().includes(q));
      const matchesExt = f.extension && f.extension.toLowerCase().includes(q);
      return matchesName || matchesTag || matchesExt;
    });
  }
}

export const fileService = new FileService();
