import { db } from '../db.js';
import { FileItem, FileVersion, FileUploadCompleteRequest } from '../types.js';
import { s3StorageService, localStorageManager } from './s3.service.ts';
import { kafkaService } from './kafka.service.ts';

export class FileService {
  /**
   * Complete direct S3 upload & create file / new version record in atomic transaction
   */
  public async completeFileUpload(userId: string, req: FileUploadCompleteRequest): Promise<FileItem> {
    const currentOrg = db.organizations.get(req.orgId);
    if (!currentOrg) {
      throw new Error('Organization not found');
    }
    if (!Number.isSafeInteger(req.sizeBytes) || req.sizeBytes < 0 || !req.fileName.trim()
      || !req.mimeType || !req.extension || !req.s3Key.startsWith(`orgs/${req.orgId}/folders/${req.folderId || 'root'}/`)) {
      throw new Error('Upload metadata is invalid.');
    }

    // Find existing file in same folder with same name
    const existingFile = Array.from(db.files.values()).find(
      (f) => f.organizationId === req.orgId && f.folderId === req.folderId && f.name.toLowerCase() === req.fileName.toLowerCase() && !f.isDeleted
    );
    let file = existingFile ? { ...existingFile } : undefined;

    const now = new Date().toISOString();
    let isNewFile = false;

    const quotaReservation = existingFile ? Math.max(0, req.sizeBytes - existingFile.sizeBytes) : req.sizeBytes;
    await db.reserveUploadQuota(req.orgId, req.reservationId, quotaReservation);
    let objectCompleted = false;
    let metadataCommitted = false;
    try {
      if (req.uploadId) {
        if (req.parts && req.parts.length > 0) await s3StorageService.completeMultipartUpload(req.s3Key, req.uploadId, req.parts);
        else localStorageManager.assembleChunks(req.uploadId, req.s3Key);
      }
      objectCompleted = true;

    if (!file) {
      isNewFile = true;
      const fileId = 'file-' + Math.random().toString(36).substring(2, 9);
      file = {
        id: fileId,
        name: req.fileName,
        extension: req.extension || req.fileName.split('.').pop() || '',
        mimeType: req.mimeType,
        sizeBytes: req.sizeBytes,
        folderId: req.folderId,
        organizationId: req.orgId,
        ownerId: userId,
        currentVersionNumber: 1,
        s3StorageKey: req.s3Key,
        tags: [req.extension.toLowerCase(), 'uploaded'],
        isDeleted: false,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
    } else {
      // File exists - create NEW VERSION!
      const previousSizeBytes = file.sizeBytes;
      file.currentVersionNumber += 1;
      file.sizeBytes = req.sizeBytes;
      file.s3StorageKey = req.s3Key;
      file.updatedAt = now;

    }

    // Save FileVersion record
    const version: FileVersion = {
      id: 'ver-' + Math.random().toString(36).substring(2, 9),
      fileId: file.id,
      versionNumber: file.currentVersionNumber,
      s3StorageKey: req.s3Key,
      sizeBytes: req.sizeBytes,
      uploadedById: userId,
      createdAt: now,
    };
    const storageDelta = isNewFile ? req.sizeBytes : req.sizeBytes - existingFile!.sizeBytes;
    await db.commitUploadedFile(req.orgId, req.reservationId, file, version, storageDelta);
    metadataCommitted = true;

    // Invalidate Redis cache
    db.redisCache.delete(`file:${file.id}`);

    // Emit Kafka event
    kafkaService.publish('file-events-topic', file.id, {
      eventType: 'FileUploaded',
      fileId: file.id,
      userId,
      details: {
        fileName: file.name,
        version: file.currentVersionNumber,
        sizeBytes: req.sizeBytes,
        orgId: req.orgId,
      },
    });

    return file;
    } catch (error) {
      if (metadataCommitted) {
        console.error('Upload metadata committed, but post-commit processing failed:', error);
        return file!;
      }
      try {
        await db.releaseUploadQuota(req.orgId, req.reservationId);
      } catch (releaseError) {
        console.error('Failed to release upload quota reservation:', releaseError);
      }
      if (objectCompleted) {
        try { await s3StorageService.deleteObject(req.s3Key); }
        catch (cleanupError) { console.error('Failed to clean up completed upload object:', cleanupError); }
      }
      throw error;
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
