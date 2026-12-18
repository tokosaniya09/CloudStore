import { initializeApp } from 'firebase/app';
import {
  initializeFirestore,
  setLogLevel,
  doc,
  setDoc,
  getDocs,
  collection,
  deleteDoc,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

import {
  User,
  Organization,
  OrganizationMember,
  Folder,
  FileItem,
  FileVersion,
  FilePermission,
  OrganizationRootPermission,
  PublicShare,
  AuditLog,
  NotificationItem,
  UploadSession,
} from './types.js';
import { UploadError } from './services/upload-errors.js';
import { filenameClaimId, normalizeFilename } from './services/filename-identity.ts';
import { adminFirestore } from './lib/firebase-admin.ts';
import type { UserRecord } from 'firebase-admin/auth';

// Mute SDK-internal stream disconnect/reconnect trace messages
setLogLevel('error');

const firebaseApp = initializeApp(firebaseConfig);
export const firestoreDb = initializeFirestore(
  firebaseApp,
  {
    experimentalAutoDetectLongPolling: true,
  },
  firebaseConfig.firestoreDatabaseId
);

// In-Memory Normalized PostgreSQL Tables backed by Firebase Firestore persistence
export class DatabaseStore {
  public users: Map<string, User> = new Map();
  public organizations: Map<string, Organization> = new Map();
  public organizationMembers: OrganizationMember[] = [];
  public folders: Map<string, Folder> = new Map();
  public files: Map<string, FileItem> = new Map();
  public fileVersions: FileVersion[] = [];
  public filePermissions: FilePermission[] = [];
  public organizationRootPermissions: OrganizationRootPermission[] = [];
  public publicShares: Map<string, PublicShare> = new Map();
  public auditLogs: AuditLog[] = [];
  public notifications: NotificationItem[] = [];

  // Redis-like key-value cache
  public redisCache: Map<string, { value: any; expiresAt: number }> = new Map();
  // Rate limiting map
  public rateLimitTracker: Map<string, { count: number; windowStart: number }> = new Map();

  private initialized = false;

  constructor() {
    this.seedInitialData();
  }

  public async init() {
    if (this.initialized) return;
    await this.syncFromFirestore();
    this.initialized = true;
    console.log('DatabaseStore successfully initialized with Firestore persistent backend.');
  }

  private async syncFromFirestore() {
      // 1. Fetch Users
      const usersSnap = await getDocs(collection(firestoreDb, 'users'));
      if (!usersSnap.empty) {
        this.users.clear();
        usersSnap.forEach((d) => {
          const u = d.data() as User;
          this.users.set(u.id, u);
        });
      }

      // 2. Fetch Organizations
      const orgsSnap = await getDocs(collection(firestoreDb, 'organizations'));
      if (!orgsSnap.empty) {
        this.organizations.clear();
        orgsSnap.forEach((d) => {
          const o = d.data() as Organization;
          this.organizations.set(o.id, o);
        });
      }

      // 2a. Memberships are persisted separately from organization documents.
      const membersSnap = await getDocs(collection(firestoreDb, 'organizationMembers'));
      this.organizationMembers = membersSnap.docs.map((d) => d.data() as OrganizationMember);

      // 3. Fetch Folders
      const foldersSnap = await getDocs(collection(firestoreDb, 'folders'));
      if (!foldersSnap.empty) {
        this.folders.clear();
        foldersSnap.forEach((d) => {
          const f = d.data() as Folder;
          this.folders.set(f.id, f);
        });
      }

      // 4. Fetch Files
      const filesSnap = await getDocs(collection(firestoreDb, 'files'));
      if (!filesSnap.empty) {
        this.files.clear();
        filesSnap.forEach((d) => {
          const fl = d.data() as FileItem;
          this.files.set(fl.id, fl);
        });
      }

      // 5. Fetch File Versions
      const versionsSnap = await getDocs(collection(firestoreDb, 'fileVersions'));
      if (!versionsSnap.empty) {
        const vMap = new Map<string, FileVersion>();
        versionsSnap.forEach((d) => {
          const v = d.data() as FileVersion;
          vMap.set(v.id, v);
        });
        this.fileVersions = Array.from(vMap.values());
      }

      // 5a. Fetch resource permissions
      const permissionsSnap = await getDocs(collection(firestoreDb, 'filePermissions'));
      this.filePermissions = permissionsSnap.docs.map((d) => d.data() as FilePermission);

      const rootPermissionsSnap = await getDocs(collection(firestoreDb, 'organizationRootPermissions'));
      this.organizationRootPermissions = rootPermissionsSnap.docs.map((d) => d.data() as OrganizationRootPermission);

      // 6. Fetch Audit Logs
      const auditSnap = await getDocs(collection(firestoreDb, 'auditLogs'));
      if (!auditSnap.empty) {
        this.auditLogs = [];
        auditSnap.forEach((d) => {
          this.auditLogs.push(d.data() as AuditLog);
        });
      }

      // 7. Fetch Notifications
      const notifSnap = await getDocs(collection(firestoreDb, 'notifications'));
      if (!notifSnap.empty) {
        this.notifications = [];
        notifSnap.forEach((d) => {
          this.notifications.push(d.data() as NotificationItem);
        });
      }

      // If Firestore was empty, seed initial data into Firestore
      if (usersSnap.empty && orgsSnap.empty && filesSnap.empty) {
        console.log('Firestore is empty. Seeding initial enterprise dataset into Firestore...');
        await this.seedToFirestore();
      }
  }

  private async seedToFirestore() {
      for (const u of this.users.values()) {
        await setDoc(doc(firestoreDb, 'users', u.id), u);
      }
      for (const o of this.organizations.values()) {
        await setDoc(doc(firestoreDb, 'organizations', o.id), o);
      }
      for (const f of this.folders.values()) {
        await setDoc(doc(firestoreDb, 'folders', f.id), f);
      }
      for (const fl of this.files.values()) {
        await setDoc(doc(firestoreDb, 'files', fl.id), fl);
      }
      for (const v of this.fileVersions) {
        await setDoc(doc(firestoreDb, 'fileVersions', v.id), v);
      }
      for (const a of this.auditLogs) {
        await setDoc(doc(firestoreDb, 'auditLogs', a.id), a);
      }
      for (const n of this.notifications) {
        await setDoc(doc(firestoreDb, 'notifications', n.id), n);
      }
      console.log('Successfully seeded enterprise dataset to Firestore.');
  }

  public async saveUser(user: User) {
    this.users.set(user.id, user);
    try {
      await setDoc(doc(firestoreDb, 'users', user.id), user);
    } catch (err) {
      console.error('Error saving user to Firestore:', err);
    }
  }

  public async saveFilePermission(permission: FilePermission): Promise<void> {
    await setDoc(doc(firestoreDb, 'filePermissions', permission.id), permission);
    this.filePermissions.push(permission);
  }

  public async refreshFilePermissions(): Promise<FilePermission[]> {
    const snapshot = await adminFirestore.collection('filePermissions').get();
    this.filePermissions = snapshot.docs.map((document) => document.data() as FilePermission);
    return this.filePermissions;
  }

  public async saveOrganizationRootPermission(permission: OrganizationRootPermission): Promise<void> {
    await setDoc(doc(firestoreDb, 'organizationRootPermissions', permission.id), permission);
    this.organizationRootPermissions = this.organizationRootPermissions.filter((current) => current.id !== permission.id);
    this.organizationRootPermissions.push(permission);
  }

  public async getOrganizationRootPermissions(organizationId: string): Promise<OrganizationRootPermission[]> {
    const snapshot = await adminFirestore.collection('organizationRootPermissions').where('organizationId', '==', organizationId).get();
    return snapshot.docs.map((d) => d.data() as OrganizationRootPermission);
  }

  public async deleteOrganizationRootPermission(permissionId: string): Promise<void> {
    await deleteDoc(doc(firestoreDb, 'organizationRootPermissions', permissionId));
    this.organizationRootPermissions = this.organizationRootPermissions.filter((permission) => permission.id !== permissionId);
  }

  public async saveOrganizationRootPermissionWithAudit(permission: OrganizationRootPermission, audit: AuditLog): Promise<void> {
    const permissionRef = adminFirestore.collection('organizationRootPermissions').doc(permission.id);
    const organizationRef = adminFirestore.collection('organizations').doc(permission.organizationId);
    const auditRef = adminFirestore.collection('auditLogs').doc(audit.id);
    const action = await adminFirestore.runTransaction(async (transaction) => {
      const [organization, existing] = await Promise.all([transaction.get(organizationRef), transaction.get(permissionRef)]);
      if (!organization.exists) throw new UploadError('NOT_FOUND', 'Organization not found.');
      if (organization.data()?.ownerId !== permission.grantedById) throw new UploadError('FORBIDDEN', 'Only the current organization owner can manage root permissions.');
      transaction.set(permissionRef, permission);
      transaction.create(auditRef, { ...audit, action: existing.exists ? 'ROOT_PERMISSION_UPDATED' : 'ROOT_PERMISSION_GRANTED' });
      return existing.exists ? 'ROOT_PERMISSION_UPDATED' : 'ROOT_PERMISSION_GRANTED';
    });
    this.organizationRootPermissions = this.organizationRootPermissions.filter((entry) => entry.id !== permission.id);
    this.organizationRootPermissions.push(permission);
    this.auditLogs.unshift({ ...audit, action });
  }

  public async deleteOrganizationRootPermissionWithAudit(organizationId: string, permissionId: string, audit: AuditLog): Promise<boolean> {
    const permissionRef = adminFirestore.collection('organizationRootPermissions').doc(permissionId);
    const organizationRef = adminFirestore.collection('organizations').doc(organizationId);
    const auditRef = adminFirestore.collection('auditLogs').doc(audit.id);
    const deleted = await adminFirestore.runTransaction(async (transaction) => {
      const [organization, permission] = await Promise.all([transaction.get(organizationRef), transaction.get(permissionRef)]);
      if (!organization.exists) throw new UploadError('NOT_FOUND', 'Organization not found.');
      if (organization.data()?.ownerId !== audit.actorId) throw new UploadError('FORBIDDEN', 'Only the current organization owner can manage root permissions.');
      if (!permission.exists || permission.data()?.organizationId !== organizationId) return false;
      transaction.delete(permissionRef);
      transaction.create(auditRef, audit);
      return true;
    });
    if (!deleted) return false;
    this.organizationRootPermissions = this.organizationRootPermissions.filter((entry) => entry.id !== permissionId);
    this.auditLogs.unshift(audit);
    return true;
  }

  public async provisionFirebaseUser(firebaseUser: UserRecord): Promise<{
    created: boolean;
    user: User;
    organization: Organization;
    membership: OrganizationMember;
  }> {
    if (!firebaseUser.email || !firebaseUser.emailVerified) throw new Error('FIREBASE_EMAIL_NOT_VERIFIED');

    const uid = firebaseUser.uid;
    const now = new Date().toISOString();
    const generatedOrgId = adminFirestore.collection('organizations').doc().id;
    const membershipId = (organizationId: string) => `${organizationId}_${uid}`;
    const name = firebaseUser.displayName?.trim() || 'Firebase User';
    const nameParts = name.split(/\s+/);
    const firstName = nameParts.shift() || 'Firebase';
    const lastName = nameParts.join(' ');
    const userRef = adminFirestore.collection('users').doc(uid);
    const candidateOrgRef = adminFirestore.collection('organizations').doc(generatedOrgId);

    const result = await adminFirestore.runTransaction(async (transaction) => {
      const userSnapshot = await transaction.get(userRef);
      if (userSnapshot.exists) {
        const user = userSnapshot.data() as User;
        const orgId = user.personalOrganizationId;
        if (!orgId) throw new Error('PROVISIONING_STATE_CONFLICT');
        const organizationRef = adminFirestore.collection('organizations').doc(orgId);
        const memberRef = adminFirestore.collection('organizationMembers').doc(membershipId(orgId));
        const [organizationSnapshot, membershipSnapshot] = await Promise.all([
          transaction.get(organizationRef), transaction.get(memberRef),
        ]);
        const organization = organizationSnapshot.data() as Organization | undefined;
        const membership = membershipSnapshot.data() as OrganizationMember | undefined;
        if (!organizationSnapshot.exists || !membershipSnapshot.exists || !organization || !membership
          || organization.id !== orgId || organization.ownerId !== uid
          || membership.organizationId !== orgId || membership.userId !== uid || membership.orgRole !== 'OWNER') {
          throw new Error('PROVISIONING_STATE_CONFLICT');
        }
        return { created: false, user, organization, membership };
      }

      const user: User = {
        id: uid,
        email: firebaseUser.email,
        firstName,
        lastName,
        systemRole: 'USER',
        isActive: true,
        createdAt: now,
        updatedAt: now,
        personalOrganizationId: generatedOrgId,
      };
      const organization: Organization = {
        id: generatedOrgId,
        name: `${firstName}'s Drive Workspace`,
        ownerId: uid,
        storageQuotaBytes: 10 * 1024 * 1024 * 1024,
        storageUsedBytes: 0,
        createdAt: now,
        updatedAt: now,
        isPersonal: true,
      };
      const membership: OrganizationMember = {
        organizationId: generatedOrgId,
        userId: uid,
        orgRole: 'OWNER',
        joinedAt: now,
      };
      const memberRef = adminFirestore.collection('organizationMembers').doc(membershipId(generatedOrgId));
      transaction.create(userRef, user);
      transaction.create(candidateOrgRef, organization);
      transaction.create(memberRef, membership);
      return { created: true, user, organization, membership };
    });

    // Keep process-local state unchanged unless Firestore committed successfully.
    this.users.set(result.user.id, result.user);
    this.organizations.set(result.organization.id, result.organization);
    const memberIndex = this.organizationMembers.findIndex((member) =>
      member.organizationId === result.membership.organizationId && member.userId === result.membership.userId);
    if (memberIndex < 0) this.organizationMembers.push(result.membership);
    else this.organizationMembers[memberIndex] = result.membership;
    return result;
  }

  public async saveOrg(org: Organization) {
    await setDoc(doc(firestoreDb, 'organizations', org.id), org);
    this.organizations.set(org.id, org);
  }

  public async reserveUploadQuota(organizationId: string, reservationId: string, reservedBytes: number, completionClaimId?: string): Promise<void> {
    if (!Number.isSafeInteger(reservedBytes) || reservedBytes < 0) throw new UploadError('INVALID', 'Upload size is invalid.');
    const organizationRef = adminFirestore.collection('organizations').doc(organizationId);
    const reservationRef = adminFirestore.collection('uploadQuotaReservations').doc(reservationId);
    const sessionRef = adminFirestore.collection('uploadSessions').doc(reservationId);
    const updatedReserved = await adminFirestore.runTransaction(async (transaction) => {
      const [organizationSnapshot, reservationSnapshot, sessionSnapshot] = await Promise.all([
        transaction.get(organizationRef), transaction.get(reservationRef), transaction.get(sessionRef),
      ]);
      if (!organizationSnapshot.exists) throw new UploadError('NOT_FOUND', 'Organization not found.');
      if (!sessionSnapshot.exists) throw new UploadError('NOT_FOUND', 'Upload session not found.');
      const session = sessionSnapshot.data() as UploadSession;
      if (session.sessionId !== reservationId || session.organizationId !== organizationId
        || (completionClaimId !== undefined && (session.completionClaimId !== completionClaimId
          || (session.cleanupLeaseId && session.cleanupClaimId !== completionClaimId)))
        || (completionClaimId !== undefined && (session.cleanupLeaseId
          ? !session.cleanupLeaseExpiresAt || Date.parse(session.cleanupLeaseExpiresAt) <= Date.now()
          : !session.completionLeaseExpiresAt || Date.parse(session.completionLeaseExpiresAt) <= Date.now()))
        || !['completing', 'recovery_required'].includes(session.status)
        || session.objectCompleted !== true || !Number.isSafeInteger(session.actualObjectSize) || session.actualObjectSize! < 0
        || (session.baseFileSize !== undefined && session.baseFileSize !== null
          && (!Number.isSafeInteger(session.baseFileSize) || session.baseFileSize < 0))) {
        throw new UploadError('CONFLICT', 'Upload session cannot reserve quota in its current state.');
      }
      const expectedReservation = Math.max(0, session.actualObjectSize! - (session.baseFileSize || 0));
      if (reservedBytes !== expectedReservation) throw new UploadError('CONFLICT', 'Upload reservation does not match the verified object size.');
      const organization = organizationSnapshot.data() as Organization & { uploadReservedBytes?: number };
      const currentlyReserved = organization.uploadReservedBytes || 0;
      if (!Number.isSafeInteger(organization.storageUsedBytes) || organization.storageUsedBytes < 0
        || !Number.isSafeInteger(organization.storageQuotaBytes) || organization.storageQuotaBytes < 0
        || !Number.isSafeInteger(currentlyReserved) || currentlyReserved < 0) {
        throw new UploadError('CONFLICT', 'Organization storage metadata is invalid.');
      }
      if (reservationSnapshot.exists) {
        const existing = reservationSnapshot.data() as { organizationId: string; reservedBytes: number };
        if (existing.organizationId !== organizationId) throw new UploadError('CONFLICT', 'Upload reservation is invalid.');
        if (!Number.isSafeInteger(existing.reservedBytes) || existing.reservedBytes < 0) throw new UploadError('CONFLICT', 'Upload reservation is invalid.');
        if (existing.reservedBytes === reservedBytes) return currentlyReserved;
        const adjusted = Math.max(0, currentlyReserved - existing.reservedBytes) + reservedBytes;
        if (organization.storageUsedBytes + adjusted > organization.storageQuotaBytes) throw new UploadError('QUOTA', 'Organization storage quota exceeded.');
        transaction.update(organizationRef, { uploadReservedBytes: adjusted });
        transaction.update(reservationRef, { reservedBytes });
        return adjusted;
      }
      if (organization.storageUsedBytes + currentlyReserved + reservedBytes > organization.storageQuotaBytes) {
        throw new UploadError('QUOTA', 'Organization storage quota exceeded.');
      }
      transaction.update(organizationRef, { uploadReservedBytes: currentlyReserved + reservedBytes });
      transaction.create(reservationRef, { organizationId, reservedBytes, createdAt: new Date().toISOString() });
      return currentlyReserved + reservedBytes;
    });
    const cached = this.organizations.get(organizationId);
    if (cached) this.organizations.set(organizationId, { ...cached, uploadReservedBytes: updatedReserved });
  }

  public async commitUploadedFile(
    orgId: string,
    reservationId: string,
    input: { ownerId: string; fileName: string; extension: string; mimeType: string; actualSize: number; s3Key: string; completionClaimId: string },
  ): Promise<{ organization: Organization; file: FileItem; version: FileVersion }> {
    const organizationRef = adminFirestore.collection('organizations').doc(orgId);
    const reservationRef = adminFirestore.collection('uploadQuotaReservations').doc(reservationId);
    const sessionRef = adminFirestore.collection('uploadSessions').doc(reservationId);
    const result = await adminFirestore.runTransaction(async (transaction) => {
      const [orgSnapshot, reservationSnapshot, sessionSnapshot] = await Promise.all([
        transaction.get(organizationRef), transaction.get(reservationRef), transaction.get(sessionRef),
      ]);
      if (!orgSnapshot.exists || !sessionSnapshot.exists) throw new UploadError('NOT_FOUND', 'Upload session or organization not found.');
      const session = sessionSnapshot.data() as UploadSession;
      if (session.status === 'completed' && session.resultFileId && session.resultVersionId) {
        const fileRef = adminFirestore.collection('files').doc(session.resultFileId);
        const versionRef = adminFirestore.collection('fileVersions').doc(session.resultVersionId);
        const [fileSnapshot, versionSnapshot] = await Promise.all([transaction.get(fileRef), transaction.get(versionRef)]);
        if (fileSnapshot.exists && versionSnapshot.exists) {
          return {
            organization: orgSnapshot.data() as Organization,
            file: fileSnapshot.data() as FileItem,
            version: versionSnapshot.data() as FileVersion,
          };
        }
        throw new UploadError('UNAVAILABLE', 'Upload completion metadata is inconsistent and needs investigation.');
      }
      if (!reservationSnapshot.exists || !['completing', 'recovery_required'].includes(session.status)) {
        throw new UploadError('CONFLICT', 'Upload completion state is invalid.');
      }
      if (!Number.isSafeInteger(input.actualSize) || input.actualSize < 0
        || session.sessionId !== reservationId || session.organizationId !== orgId
        || session.storageKey !== input.s3Key || session.ownerUid !== input.ownerId
        || session.completionClaimId !== input.completionClaimId
        || (session.cleanupLeaseId
          ? session.cleanupClaimId !== input.completionClaimId || !session.cleanupLeaseExpiresAt || Date.parse(session.cleanupLeaseExpiresAt) <= Date.now()
          : !session.completionLeaseExpiresAt || Date.parse(session.completionLeaseExpiresAt) <= Date.now())
        || session.completionMetadata?.fileName !== input.fileName
        || session.completionMetadata?.extension !== input.extension
        || session.completionMetadata?.mimeType !== input.mimeType
        || session.completionMetadata?.expectedSize !== input.actualSize
        || session.objectCompleted !== true || session.actualObjectSize !== input.actualSize) {
        throw new UploadError('CONFLICT', 'Completed object metadata is not verified.');
      }
      const filesQuery = adminFirestore.collection('files')
        .where('organizationId', '==', orgId)
        .where('folderId', '==', session.folderId || null);
      const filesSnapshot = await transaction.get(filesQuery);
      const claimId = filenameClaimId(orgId, session.folderId || null, input.fileName);
      const claimRef = adminFirestore.collection('fileNameClaims').doc(claimId);
      const claimSnapshot = await transaction.get(claimRef);
      const current = orgSnapshot.data() as Organization & { uploadReservedBytes?: number };
      const reservation = reservationSnapshot.data() as { reservedBytes: number };
      const existingDoc = filesSnapshot.docs.find((document) => {
        const candidate = document.data() as FileItem;
        return !candidate.isDeleted && normalizeFilename(candidate.name) === normalizeFilename(input.fileName);
      });
      const matchingActiveFiles = filesSnapshot.docs.filter((document) => {
        const candidate = document.data() as FileItem;
        return !candidate.isDeleted && normalizeFilename(candidate.name) === normalizeFilename(input.fileName);
      });
      const existing = existingDoc?.data() as FileItem | undefined;
      if (matchingActiveFiles.length > 1) throw new UploadError('CONFLICT', 'Legacy duplicate filenames exist in this directory; resolve them before uploading.');
      if (session.targetFileId) {
        if (!existing || existing.id !== session.targetFileId || existing.currentVersionNumber !== session.baseVersionNumber) {
          throw new UploadError('CONFLICT', 'File changed after upload began.');
        }
        if (claimSnapshot.exists && claimSnapshot.data()?.resourceId !== session.targetFileId) {
          throw new UploadError('CONFLICT', 'A file with this name already exists in this directory.');
        }
      } else if (existing) {
        throw new UploadError('CONFLICT', 'A file with this name was created after upload began.');
      } else if (claimSnapshot.exists) {
        throw new UploadError('CONFLICT', 'A file with this name already exists in this directory.');
      }
      if (session.targetFileId && existing && existing.sizeBytes !== session.baseFileSize) {
        throw new UploadError('CONFLICT', 'File size changed after upload began.');
      }
      if (existing && (!Number.isSafeInteger(existing.currentVersionNumber) || existing.currentVersionNumber < 1
        || !Number.isSafeInteger(existing.sizeBytes) || existing.sizeBytes < 0)) {
        throw new UploadError('CONFLICT', 'Current file metadata is invalid.');
      }
      const versionNumber = existing ? existing.currentVersionNumber + 1 : 1;
      const file: FileItem = existing ? {
        ...existing, currentVersionNumber: versionNumber, sizeBytes: input.actualSize,
        s3StorageKey: input.s3Key, updatedAt: new Date().toISOString(),
      } : {
        id: `file-${reservationId}`,
        name: input.fileName, extension: input.extension, mimeType: input.mimeType,
        sizeBytes: input.actualSize, folderId: session.folderId, organizationId: orgId,
        ownerId: input.ownerId, currentVersionNumber: 1, s3StorageKey: input.s3Key,
        tags: [input.extension.toLowerCase(), 'uploaded'], isDeleted: false, deletedAt: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      const version: FileVersion = {
        id: `ver-${reservationId}`, fileId: file.id, versionNumber,
        s3StorageKey: input.s3Key, sizeBytes: input.actualSize, uploadedById: input.ownerId,
        createdAt: new Date().toISOString(),
      };
      const fileRef = adminFirestore.collection('files').doc(file.id);
      const versionRef = adminFirestore.collection('fileVersions').doc(version.id);
      const storageDeltaBytes = existing ? input.actualSize - existing.sizeBytes : input.actualSize;
      const nextStorageUsedBytes = current.storageUsedBytes + storageDeltaBytes;
      if (!Number.isSafeInteger(storageDeltaBytes) || !Number.isSafeInteger(nextStorageUsedBytes) || nextStorageUsedBytes < 0) {
        throw new UploadError('CONFLICT', 'Organization storage metadata is invalid.');
      }
      const currentReserved = current.uploadReservedBytes || 0;
      if (!Number.isSafeInteger(current.storageUsedBytes) || current.storageUsedBytes < 0
        || !Number.isSafeInteger(current.storageQuotaBytes) || current.storageQuotaBytes < 0
        || !Number.isSafeInteger(currentReserved) || currentReserved < 0) {
        throw new UploadError('CONFLICT', 'Organization storage metadata is invalid.');
      }
      const requiredReservation = Math.max(0, storageDeltaBytes);
      if (reservation.reservedBytes < requiredReservation) throw new UploadError('CONFLICT', 'Upload quota reservation is insufficient.');
      const remainingReservations = Math.max(0, currentReserved - reservation.reservedBytes);
      if (nextStorageUsedBytes + remainingReservations > current.storageQuotaBytes) {
        throw new UploadError('QUOTA', 'Organization storage quota exceeded.');
      }
      const updated: Organization = {
        ...current,
        storageUsedBytes: nextStorageUsedBytes,
        uploadReservedBytes: Math.max(0, currentReserved - reservation.reservedBytes),
        updatedAt: new Date().toISOString(),
      };
      transaction.set(organizationRef, updated);
      if (existing) transaction.update(fileRef, file);
      else transaction.create(fileRef, file);
      transaction.create(versionRef, version);
      if (!claimSnapshot.exists) transaction.create(claimRef, { organizationId: orgId, folderId: session.folderId || null, normalizedFilename: normalizeFilename(input.fileName), resourceId: file.id, resourceType: 'FILE' });
      transaction.delete(reservationRef);
      transaction.update(sessionRef, { status: 'completed', resultFileId: file.id, resultVersionId: version.id, completedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      return { organization: updated, file, version };
    });
    this.organizations.set(result.organization.id, result.organization);
    this.files.set(result.file.id, result.file);
    if (!this.fileVersions.some((version) => version.id === result.version.id)) this.fileVersions.push(result.version);
    return result;
  }

  public async markUploadObjectCompleted(sessionId: string, actualObjectSize: number, completionClaimId?: string): Promise<void> {
    if (!Number.isSafeInteger(actualObjectSize) || actualObjectSize < 0) throw new UploadError('INVALID', 'Completed object size is invalid.');
    const sessionRef = adminFirestore.collection('uploadSessions').doc(sessionId);
    await adminFirestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(sessionRef);
      if (!snapshot.exists) throw new UploadError('NOT_FOUND', 'Upload session not found.');
      const session = snapshot.data() as UploadSession;
      if (!['completing', 'recovery_required'].includes(session.status)
        || (completionClaimId !== undefined && (session.completionClaimId !== completionClaimId
          || (session.cleanupLeaseId && session.cleanupClaimId !== completionClaimId)))
        || (completionClaimId !== undefined && (session.cleanupLeaseId
          ? !session.cleanupLeaseExpiresAt || Date.parse(session.cleanupLeaseExpiresAt) <= Date.now()
          : !session.completionLeaseExpiresAt || Date.parse(session.completionLeaseExpiresAt) <= Date.now()))) throw new UploadError('CONFLICT', 'Upload session cannot be finalized.');
      transaction.update(sessionRef, { objectCompleted: true, actualObjectSize, status: 'completing', updatedAt: new Date().toISOString() });
    });
  }

  public async ownsUploadCompletionClaim(sessionId: string, completionClaimId: string): Promise<boolean> {
    const snapshot = await adminFirestore.collection('uploadSessions').doc(sessionId).get();
    if (!snapshot.exists) return false;
    const session = snapshot.data() as UploadSession;
    if (session.status !== 'completing' || session.completionClaimId !== completionClaimId) return false;
    if (session.cleanupLeaseId) return session.cleanupClaimId === completionClaimId
      && Boolean(session.cleanupLeaseExpiresAt && Date.parse(session.cleanupLeaseExpiresAt) > Date.now());
    return Boolean(session.completionLeaseExpiresAt && Date.parse(session.completionLeaseExpiresAt) > Date.now());
  }

  public async renewUploadCompletionLease(sessionId: string, completionClaimId?: string): Promise<void> {
    const sessionRef = adminFirestore.collection('uploadSessions').doc(sessionId);
    await adminFirestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(sessionRef);
      if (!snapshot.exists || snapshot.data()?.status !== 'completing'
        || (completionClaimId !== undefined && snapshot.data()?.completionClaimId !== completionClaimId)
        || (snapshot.data()?.cleanupLeaseId && snapshot.data()?.cleanupClaimId !== completionClaimId)
        || (completionClaimId !== undefined && (snapshot.data()?.cleanupLeaseId
          ? !snapshot.data()?.cleanupLeaseExpiresAt || Date.parse(snapshot.data()?.cleanupLeaseExpiresAt) <= Date.now()
          : !snapshot.data()?.completionLeaseExpiresAt || Date.parse(snapshot.data()?.completionLeaseExpiresAt) <= Date.now()))) throw new UploadError('CONFLICT', 'Upload completion claim is no longer active.');
      const now = Date.now();
      transaction.update(sessionRef, {
        completionLeaseExpiresAt: new Date(now + 60 * 60 * 1000).toISOString(), updatedAt: new Date(now).toISOString(),
      });
    });
  }

  public async setUploadSessionState(sessionId: string, status: UploadSession['status'], details: Record<string, unknown> = {}, expectedClaimId?: string): Promise<void> {
    const sessionRef = adminFirestore.collection('uploadSessions').doc(sessionId);
    const allowed: Record<UploadSession['status'], UploadSession['status'][]> = {
      active: ['completing', 'aborting', 'failed', 'expired'],
      completing: ['recovery_required', 'completed', 'failed'],
      recovery_required: ['completing', 'aborting', 'failed', 'expired'],
      completed: [], aborting: ['aborted', 'expired', 'failed'], aborted: ['expired'],
      failed: ['aborting', 'expired'], expired: [],
    };
    await adminFirestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(sessionRef);
      if (!snapshot.exists) throw new UploadError('NOT_FOUND', 'Upload session not found.');
      const current = snapshot.data()?.status as UploadSession['status'];
      const data = snapshot.data() as UploadSession;
      if (expectedClaimId !== undefined && (data.completionClaimId !== expectedClaimId
        || (data.cleanupLeaseId && data.cleanupClaimId !== expectedClaimId)
        || (data.cleanupLeaseId ? !data.cleanupLeaseExpiresAt || Date.parse(data.cleanupLeaseExpiresAt) <= Date.now()
          : !data.completionLeaseExpiresAt || Date.parse(data.completionLeaseExpiresAt) <= Date.now()))) throw new UploadError('CONFLICT', 'Upload completion claim is no longer active.');
      if (current === status) return;
      if (!allowed[current]?.includes(status)) throw new UploadError('CONFLICT', 'Upload session state transition is invalid.');
      transaction.update(sessionRef, { status, ...details, updatedAt: new Date().toISOString() });
    });
  }

  public async releaseUploadQuota(organizationId: string, reservationId: string): Promise<void> {
    const organizationRef = adminFirestore.collection('organizations').doc(organizationId);
    const reservationRef = adminFirestore.collection('uploadQuotaReservations').doc(reservationId);
    const updatedReserved = await adminFirestore.runTransaction(async (transaction) => {
      const [organizationSnapshot, reservationSnapshot] = await Promise.all([
        transaction.get(organizationRef), transaction.get(reservationRef),
      ]);
      if (!reservationSnapshot.exists) return;
      let updatedReserved: number | undefined;
      if (organizationSnapshot.exists) {
        const organization = organizationSnapshot.data() as Organization & { uploadReservedBytes?: number };
        const reservation = reservationSnapshot.data() as { reservedBytes: number };
        if (!Number.isSafeInteger(reservation.reservedBytes) || reservation.reservedBytes < 0) throw new UploadError('CONFLICT', 'Upload reservation is invalid.');
        updatedReserved = Math.max(0, (organization.uploadReservedBytes || 0) - reservation.reservedBytes);
        transaction.update(organizationRef, { uploadReservedBytes: updatedReserved });
      }
      transaction.delete(reservationRef);
      return updatedReserved;
    });
    const cached = this.organizations.get(organizationId);
    if (cached && updatedReserved !== undefined) this.organizations.set(organizationId, { ...cached, uploadReservedBytes: updatedReserved });
  }

  /** Fenced terminal cleanup plus one-time reservation release. */
  public async finishUploadCleanup(
    organizationId: string, sessionId: string, leaseId: string, claimId: string,
    status: 'expired', details: Record<string, unknown>,
  ): Promise<boolean> {
    const organizationRef = adminFirestore.collection('organizations').doc(organizationId);
    const reservationRef = adminFirestore.collection('uploadQuotaReservations').doc(sessionId);
    const sessionRef = adminFirestore.collection('uploadSessions').doc(sessionId);
    const result = await adminFirestore.runTransaction(async (transaction) => {
      const [sessionSnapshot, reservationSnapshot, organizationSnapshot] = await Promise.all([
        transaction.get(sessionRef), transaction.get(reservationRef), transaction.get(organizationRef),
      ]);
      if (!sessionSnapshot.exists) return false;
      const session = sessionSnapshot.data() as UploadSession;
      if (!['active', 'aborting', 'completing', 'failed', 'recovery_required'].includes(session.status)
        || session.cleanupLeaseId !== leaseId || session.cleanupClaimId !== claimId || session.completionClaimId !== claimId
        || !session.cleanupLeaseExpiresAt || Date.parse(session.cleanupLeaseExpiresAt) <= Date.now()) return false;
      const committedObject = await transaction.get(adminFirestore.collection('files').where('s3StorageKey', '==', session.storageKey));
      if (!committedObject.empty || session.resultFileId || session.resultVersionId) return false;
      let remainingReserved: number | undefined;
      if (reservationSnapshot.exists) {
        if (!organizationSnapshot.exists) throw new UploadError('NOT_FOUND', 'Organization not found during upload cleanup.');
        const organization = organizationSnapshot.data() as Organization & { uploadReservedBytes?: number };
        const reservation = reservationSnapshot.data() as { organizationId: string; reservedBytes: number };
        if (reservation.organizationId !== organizationId || !Number.isSafeInteger(reservation.reservedBytes) || reservation.reservedBytes < 0) {
          throw new UploadError('CONFLICT', 'Upload quota reservation is invalid.');
        }
        const current = organization.uploadReservedBytes || 0;
        if (!Number.isSafeInteger(current) || current < reservation.reservedBytes) throw new UploadError('CONFLICT', 'Upload quota reservation accounting is invalid.');
        remainingReserved = current - reservation.reservedBytes;
        transaction.update(organizationRef, { uploadReservedBytes: remainingReserved });
        transaction.delete(reservationRef);
      }
      transaction.update(sessionRef, { ...details, status, cleanupLeaseId: null, cleanupLeaseExpiresAt: null,
        cleanupClaimId: null, nextRetryAt: null, updatedAt: new Date().toISOString() });
      return { ok: true, remainingReserved };
    });
    if (!result) return false;
    if (result.remainingReserved !== undefined) {
      const cached = this.organizations.get(organizationId);
      if (cached) this.organizations.set(organizationId, { ...cached, uploadReservedBytes: result.remainingReserved });
    }
    return true;
  }

  /** Atomically make a compensated upload terminal and release its reservation. */
  public async failUploadAndReleaseQuota(organizationId: string, sessionId: string, failureMessage: string, expectedClaimId?: string): Promise<void> {
    const organizationRef = adminFirestore.collection('organizations').doc(organizationId);
    const reservationRef = adminFirestore.collection('uploadQuotaReservations').doc(sessionId);
    const sessionRef = adminFirestore.collection('uploadSessions').doc(sessionId);
    const updatedReserved = await adminFirestore.runTransaction(async (transaction) => {
      const [organizationSnapshot, reservationSnapshot, sessionSnapshot] = await Promise.all([
        transaction.get(organizationRef), transaction.get(reservationRef), transaction.get(sessionRef),
      ]);
      if (!sessionSnapshot.exists) throw new UploadError('NOT_FOUND', 'Upload session not found.');
      const status = sessionSnapshot.data()?.status as UploadSession['status'];
      const session = sessionSnapshot.data() as UploadSession;
      if (expectedClaimId !== undefined && (session.completionClaimId !== expectedClaimId
        || (session.cleanupLeaseId && session.cleanupClaimId !== expectedClaimId)
        || (session.cleanupLeaseId ? !session.cleanupLeaseExpiresAt || Date.parse(session.cleanupLeaseExpiresAt) <= Date.now()
          : !session.completionLeaseExpiresAt || Date.parse(session.completionLeaseExpiresAt) <= Date.now()))) throw new UploadError('CONFLICT', 'Upload completion claim is no longer active.');
      if (!['completing', 'recovery_required', 'failed'].includes(status)) {
        throw new UploadError('CONFLICT', 'Upload session cannot be failed from its current state.');
      }
      let remaining: number | undefined;
      if (reservationSnapshot.exists) {
        if (!organizationSnapshot.exists) throw new UploadError('NOT_FOUND', 'Organization not found.');
        const organization = organizationSnapshot.data() as Organization & { uploadReservedBytes?: number };
        const reservation = reservationSnapshot.data() as { reservedBytes: number };
        if (!Number.isSafeInteger(reservation.reservedBytes) || reservation.reservedBytes < 0) throw new UploadError('CONFLICT', 'Upload reservation is invalid.');
        remaining = Math.max(0, (organization.uploadReservedBytes || 0) - reservation.reservedBytes);
        transaction.update(organizationRef, { uploadReservedBytes: remaining });
        transaction.delete(reservationRef);
      }
      transaction.update(sessionRef, { status: 'failed', objectCompleted: false, failureMessage, updatedAt: new Date().toISOString() });
      return remaining;
    });
    const cached = this.organizations.get(organizationId);
    if (cached && updatedReserved !== undefined) this.organizations.set(organizationId, { ...cached, uploadReservedBytes: updatedReserved });
  }

  public async saveFolder(folder: Folder) {
    const folderRef = adminFirestore.collection('folders').doc(folder.id);
    await adminFirestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(folderRef);
      const current = snapshot.exists ? snapshot.data() as Folder : undefined;
      const oldActive = current && !current.isDeleted;
      const newActive = !folder.isDeleted;
      const oldId = oldActive ? filenameClaimId(current.organizationId, current.parentId, current.name, 'FOLDER') : null;
      const newId = newActive ? filenameClaimId(folder.organizationId, folder.parentId, folder.name, 'FOLDER') : null;
      const oldRef = oldId ? adminFirestore.collection('fileNameClaims').doc(oldId) : null;
      const newRef = newId ? adminFirestore.collection('fileNameClaims').doc(newId) : null;
      const oldClaim = oldRef ? await transaction.get(oldRef) : null;
      const newClaim = newRef && newId !== oldId ? await transaction.get(newRef) : oldClaim;
      let legacyCollision = false;
      if (newActive && newRef && !newClaim?.exists) {
        const query = adminFirestore.collection('folders').where('organizationId', '==', folder.organizationId).where('parentId', '==', folder.parentId);
        const siblings = await transaction.get(query);
        legacyCollision = siblings.docs.some((entry) => {
          const candidate = entry.data() as Folder;
          return candidate.id !== folder.id && !candidate.isDeleted && normalizeFilename(candidate.name) === normalizeFilename(folder.name);
        });
      }
      if (newActive && newClaim?.exists && newClaim.data()?.resourceId !== folder.id) throw new UploadError('CONFLICT', 'A folder with this name already exists in this directory.');
      if (legacyCollision) throw new UploadError('CONFLICT', 'A legacy folder already uses this name; resolve the duplicate before retrying.');
      if (oldRef && oldClaim?.exists && oldClaim.data()?.resourceId === folder.id && oldId !== newId) transaction.delete(oldRef);
      if (newRef && !newClaim?.exists) transaction.create(newRef, { organizationId: folder.organizationId, folderId: folder.parentId,
        normalizedFilename: normalizeFilename(folder.name), resourceId: folder.id, resourceType: 'FOLDER' });
      transaction.set(folderRef, folder);
    });
    this.folders.set(folder.id, folder);
  }

  public async removeFolder(folderId: string) {
    const folderRef = adminFirestore.collection('folders').doc(folderId);
    await adminFirestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(folderRef);
      if (!snapshot.exists) return;
      const folder = snapshot.data() as Folder;
      const claimRef = adminFirestore.collection('fileNameClaims').doc(filenameClaimId(folder.organizationId, folder.parentId, folder.name, 'FOLDER'));
      const claim = await transaction.get(claimRef);
      if (claim.exists && claim.data()?.resourceId === folderId) transaction.delete(claimRef);
      transaction.delete(folderRef);
    });
    this.folders.delete(folderId);
  }

  public async saveFile(file: FileItem) {
    const fileRef = adminFirestore.collection('files').doc(file.id);
    await adminFirestore.runTransaction(async (transaction) => {
      const currentSnapshot = await transaction.get(fileRef);
      const current = currentSnapshot.exists ? currentSnapshot.data() as FileItem : undefined;
      const oldActive = current && !current.isDeleted;
      const newActive = !file.isDeleted;
      const oldClaimId = oldActive ? filenameClaimId(current.organizationId, current.folderId, current.name) : null;
      const newClaimId = newActive ? filenameClaimId(file.organizationId, file.folderId, file.name) : null;
      const oldClaimRef = oldClaimId ? adminFirestore.collection('fileNameClaims').doc(oldClaimId) : null;
      const newClaimRef = newClaimId ? adminFirestore.collection('fileNameClaims').doc(newClaimId) : null;
      const oldClaim = oldClaimRef ? await transaction.get(oldClaimRef) : null;
      const newClaim = newClaimRef && newClaimId !== oldClaimId ? await transaction.get(newClaimRef) : oldClaim;
      let legacyCollision = false;
      if (newActive && newClaimRef && !newClaim?.exists) {
        const query = adminFirestore.collection('files').where('organizationId', '==', file.organizationId).where('folderId', '==', file.folderId);
        const siblings = await transaction.get(query);
        legacyCollision = siblings.docs.some((entry) => {
          const candidate = entry.data() as FileItem;
          return candidate.id !== file.id && !candidate.isDeleted && normalizeFilename(candidate.name) === normalizeFilename(file.name);
        });
      }
      if (newActive && newClaim?.exists && newClaim.data()?.resourceId !== file.id) throw new UploadError('CONFLICT', 'A file with this name already exists in this directory.');
      if (legacyCollision) throw new UploadError('CONFLICT', 'A legacy file already uses this name; resolve the duplicate before retrying.');
      if (oldClaimRef && oldClaim?.exists && oldClaim.data()?.resourceId === file.id && oldClaimId !== newClaimId) transaction.delete(oldClaimRef);
      if (newClaimRef && !newClaim?.exists) transaction.create(newClaimRef, { organizationId: file.organizationId, folderId: file.folderId, normalizedFilename: normalizeFilename(file.name), resourceId: file.id, resourceType: 'FILE' });
      transaction.set(fileRef, file);
    });
    this.files.set(file.id, file);
  }

  public async removeFile(fileId: string) {
    const fileRef = adminFirestore.collection('files').doc(fileId);
    await adminFirestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(fileRef);
      if (!snapshot.exists) return;
      const file = snapshot.data() as FileItem;
      const claimRef = adminFirestore.collection('fileNameClaims').doc(filenameClaimId(file.organizationId, file.folderId, file.name));
      const claim = await transaction.get(claimRef);
      if (claim.exists && claim.data()?.resourceId === fileId) transaction.delete(claimRef);
      transaction.delete(fileRef);
    });
    this.files.delete(fileId);
  }

  public async clearAllData() {
    const [files, folders, versions, claims] = await Promise.all([
      adminFirestore.collection('files').get(), adminFirestore.collection('folders').get(),
      adminFirestore.collection('fileVersions').get(), adminFirestore.collection('fileNameClaims').get(),
    ]);
    const claimByResource = new Map<string, any>();
    for (const claim of claims.docs) {
      const data = claim.data();
      const resourceId = data.resourceId ?? data.fileId;
      if (resourceId !== undefined) claimByResource.set(String(resourceId), claim.ref);
    }
    const groups: any[][] = [];
    for (const file of files.docs) {
      const claimRef = claimByResource.get(file.id);
      groups.push(claimRef ? [file.ref, claimRef] : [file.ref]);
    }
    for (const folder of folders.docs) {
      const claimRef = claimByResource.get(folder.id);
      groups.push(claimRef ? [folder.ref, claimRef] : [folder.ref]);
    }
    for (const version of versions.docs) groups.push([version.ref]);
    const pairedClaims = new Set(groups.flatMap((group) => group.slice(1)));
    for (const claim of claims.docs) if (!pairedClaims.has(claim.ref)) groups.push([claim.ref]);

    // Each file/folder and its claim share a batch group. Batches stay below the
    // Firestore 500-write limit; a failed operation cannot orphan a claim for a
    // resource whose own batch was committed.
    let batch = adminFirestore.batch();
    let writes = 0;
    for (const group of groups) {
      if (writes + group.length > 400) { await batch.commit(); batch = adminFirestore.batch(); writes = 0; }
      for (const ref of group) batch.delete(ref);
      writes += group.length;
    }
    if (writes) await batch.commit();

    for (const organization of this.organizations.values()) {
      await setDoc(doc(firestoreDb, 'organizations', organization.id), { ...organization, storageUsedBytes: 0 });
    }
    this.files.clear();
    this.folders.clear();
    this.fileVersions = [];
    console.log('Successfully cleared all drive data.');
  }

  public async saveFileVersion(version: FileVersion) {
    await setDoc(doc(firestoreDb, 'fileVersions', version.id), version);
    const idx = this.fileVersions.findIndex((v) => v.id === version.id);
    if (idx >= 0) {
      this.fileVersions[idx] = version;
    } else {
      this.fileVersions.push(version);
    }
  }

  public async saveAuditLog(log: AuditLog) {
    await setDoc(doc(firestoreDb, 'auditLogs', log.id), log);
    this.auditLogs.unshift(log);
  }

  public async saveNotification(notif: NotificationItem) {
    this.notifications.unshift(notif);
    try {
      await setDoc(doc(firestoreDb, 'notifications', notif.id), notif);
    } catch (err) {
      console.error('Error saving notification to Firestore:', err);
    }
  }

  public async savePublicShare(share: PublicShare) {
    const key = share.id || share.shareToken;
    this.publicShares.set(share.shareToken, share);
    try {
      await setDoc(doc(firestoreDb, 'publicShares', key), share);
    } catch (err) {
      console.error('Error saving public share to Firestore:', err);
    }
  }

  private seedInitialData() {
    // No mock seed users or organizations
  }
}

export const db = new DatabaseStore();
