import { db } from '../db.js';
import { Folder } from '../types.js';
import { kafkaService } from './kafka.service.ts';

export class FolderService {
  /**
   * Create new folder with Materialized Path computation
   */
  public async createFolder(name: string, parentId: string | null, orgId: string, ownerId: string): Promise<Folder> {
    // Check name duplicate in same parent folder
    const existing = Array.from(db.folders.values()).find(
      (f) => f.organizationId === orgId && f.parentId === parentId && f.name.toLowerCase() === name.toLowerCase() && !f.isDeleted
    );
    if (existing) {
      throw new Error(`A folder named "${name}" already exists in this directory.`);
    }

    let parentPath = '/';
    if (parentId) {
      const parent = db.folders.get(parentId);
      if (!parent || parent.organizationId !== orgId || parent.isDeleted) {
        throw new Error('Parent folder not found or deleted');
      }
      parentPath = parent.materializedPath;
    }

    const folderId = 'fld-' + Math.random().toString(36).substring(2, 9);
    const now = new Date().toISOString();
    const materializedPath = `${parentPath}${folderId}/`;

    const folder: Folder = {
      id: folderId,
      name,
      parentId,
      organizationId: orgId,
      ownerId,
      materializedPath,
      isDeleted: false,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.saveFolder(folder);

    // Emit Kafka event
    kafkaService.publish('file-events-topic', folder.id, {
      eventType: 'FolderCreated',
      fileId: folder.id,
      userId: ownerId,
      details: { folderName: folder.name, path: folder.materializedPath, orgId },
    });

    return folder;
  }

  /**
   * Move a folder and all its subfolders/files using single atomic path replacement
   */
  public async moveFolder(folderId: string, targetParentId: string | null, orgId: string, actorUserId: string): Promise<Folder> {
    const currentFolder = db.folders.get(folderId);
    if (!currentFolder || currentFolder.organizationId !== orgId || currentFolder.isDeleted) {
      throw new Error('Source folder not found');
    }
    const folder = { ...currentFolder };

    const oldPathPrefix = folder.materializedPath; // e.g. /fld-001/fld-002/

    let newParentPathPrefix = '/';
    if (targetParentId) {
      if (folderId === targetParentId) {
        throw new Error('Cannot move a folder into itself.');
      }
      const targetParent = db.folders.get(targetParentId);
      if (!targetParent || targetParent.organizationId !== orgId || targetParent.isDeleted) {
        throw new Error('Target parent folder not found');
      }

      // Cyclic validation: Target parent cannot be a descendant of source folder
      if (targetParent.materializedPath.startsWith(oldPathPrefix)) {
        throw new Error('Cannot move a folder into one of its own subfolders.');
      }

      newParentPathPrefix = targetParent.materializedPath;
    }

    // Duplicate check at destination
    const collision = Array.from(db.folders.values()).find(
      (f) => f.organizationId === orgId && f.parentId === targetParentId && f.name.toLowerCase() === folder.name.toLowerCase() && f.id !== folderId && !f.isDeleted
    );
    if (collision) {
      throw new Error(`A folder named "${folder.name}" already exists at the destination.`);
    }

    const newPathPrefix = `${newParentPathPrefix}${folder.id}/`;
    const now = new Date().toISOString();

    // 1. Update source folder
    folder.parentId = targetParentId;
    folder.materializedPath = newPathPrefix;
    folder.updatedAt = now;
    await db.saveFolder(folder);

    // 2. Atomic SQL bulk path replacement simulation for all descendant subtrees
    let updatedDescendants = 0;
    for (const currentDescendant of db.folders.values()) {
      const descendant = { ...currentDescendant };
      if (descendant.id !== folderId && descendant.materializedPath.startsWith(oldPathPrefix) && descendant.organizationId === orgId && !descendant.isDeleted) {
        // Replace old prefix with new prefix
        descendant.materializedPath = descendant.materializedPath.replace(oldPathPrefix, newPathPrefix);
        descendant.updatedAt = now;
        await db.saveFolder(descendant);
        updatedDescendants++;
      }
    }

    kafkaService.publish('file-events-topic', folder.id, {
      eventType: 'FolderMoved',
      fileId: folder.id,
      userId: actorUserId,
      details: { folderName: folder.name, oldPathPrefix, newPathPrefix, updatedDescendants },
    });

    return folder;
  }

  /**
   * Cascade soft-delete all folders and files in a subtree
   */
  public async deleteFolderRecursive(folderId: string, orgId: string, actorUserId: string): Promise<{ deletedFolders: number; deletedFiles: number }> {
    const targetFolder = db.folders.get(folderId);
    if (!targetFolder || targetFolder.organizationId !== orgId || targetFolder.isDeleted) {
      throw new Error('Folder not found or already deleted');
    }

    const targetPrefix = targetFolder.materializedPath;
    const now = new Date().toISOString();

    let deletedFoldersCount = 0;
    let deletedFilesCount = 0;

    // 1. Soft-delete all subfolders matching path prefix
    for (const currentFolder of db.folders.values()) {
      const folder = { ...currentFolder };
      if (folder.materializedPath.startsWith(targetPrefix) && folder.organizationId === orgId && !folder.isDeleted) {
        folder.isDeleted = true;
        folder.deletedAt = now;
        folder.updatedAt = now;
        await db.saveFolder(folder);
        deletedFoldersCount++;
      }
    }

    // 2. Soft-delete all files belonging to folders in this path prefix
    for (const currentFile of db.files.values()) {
      const file = { ...currentFile };
      if (file.organizationId === orgId && !file.isDeleted && file.folderId) {
        const fileFolder = db.folders.get(file.folderId);
        if (fileFolder && fileFolder.materializedPath.startsWith(targetPrefix)) {
          file.isDeleted = true;
          file.deletedAt = now;
          file.updatedAt = now;
          await db.saveFile(file);
          deletedFilesCount++;
        }
      }
    }

    kafkaService.publish('file-events-topic', folderId, {
      eventType: 'FolderDeleted',
      fileId: folderId,
      userId: actorUserId,
      details: { folderName: targetFolder.name, deletedFoldersCount, deletedFilesCount },
    });

    return { deletedFolders: deletedFoldersCount, deletedFiles: deletedFilesCount };
  }

  public getFoldersInOrg(orgId: string): Folder[] {
    return Array.from(db.folders.values()).filter((f) => f.organizationId === orgId && !f.isDeleted);
  }

  public getTrashFolders(orgId: string): Folder[] {
    return Array.from(db.folders.values()).filter((f) => f.organizationId === orgId && f.isDeleted);
  }

  public async restoreFolderRecursive(folderId: string, orgId: string, actorUserId: string): Promise<{ restoredFolders: number; restoredFiles: number }> {
    const targetFolder = db.folders.get(folderId);
    if (!targetFolder || targetFolder.organizationId !== orgId || !targetFolder.isDeleted) {
      throw new Error('Folder not found or not in trash');
    }

    const targetPrefix = targetFolder.materializedPath;
    const now = new Date().toISOString();
    let restoredFolders = 0;
    let restoredFiles = 0;

    for (const currentFolder of db.folders.values()) {
      const folder = { ...currentFolder };
      if (folder.materializedPath.startsWith(targetPrefix) && folder.organizationId === orgId && folder.isDeleted) {
        folder.isDeleted = false;
        folder.deletedAt = null;
        folder.updatedAt = now;
        await db.saveFolder(folder);
        restoredFolders++;
      }
    }

    for (const currentFile of db.files.values()) {
      const file = { ...currentFile };
      if (file.organizationId === orgId && file.isDeleted && file.folderId) {
        const fileFolder = db.folders.get(file.folderId);
        if (fileFolder && fileFolder.materializedPath.startsWith(targetPrefix)) {
          file.isDeleted = false;
          file.deletedAt = null;
          file.updatedAt = now;
          await db.saveFile(file);
          restoredFiles++;
        }
      }
    }

    kafkaService.publish('file-events-topic', folderId, {
      eventType: 'FolderRestored',
      fileId: folderId,
      userId: actorUserId,
      details: { folderName: targetFolder.name, restoredFolders, restoredFiles },
    });

    return { restoredFolders, restoredFiles };
  }

  public async permanentDeleteFolder(folderId: string, orgId: string, actorUserId: string): Promise<void> {
    const targetFolder = db.folders.get(folderId);
    if (!targetFolder || targetFolder.organizationId !== orgId) {
      throw new Error('Folder not found');
    }
    const targetPrefix = targetFolder.materializedPath;

    for (const file of Array.from(db.files.values())) {
      if (file.organizationId === orgId && file.folderId) {
        const fileFolder = db.folders.get(file.folderId);
        if (fileFolder && fileFolder.materializedPath.startsWith(targetPrefix)) {
          await db.removeFile(file.id);
        }
      }
    }

    for (const folder of Array.from(db.folders.values())) {
      if (folder.materializedPath.startsWith(targetPrefix) && folder.organizationId === orgId) {
        await db.removeFolder(folder.id);
      }
    }
  }
}

export const folderService = new FolderService();
