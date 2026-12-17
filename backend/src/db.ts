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
} from './types.js';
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
class DatabaseStore {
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

  public async reserveUploadQuota(organizationId: string, reservationId: string, reservedBytes: number): Promise<void> {
    const organizationRef = adminFirestore.collection('organizations').doc(organizationId);
    const reservationRef = adminFirestore.collection('uploadQuotaReservations').doc(reservationId);
    const updatedReserved = await adminFirestore.runTransaction(async (transaction) => {
      const [organizationSnapshot, reservationSnapshot] = await Promise.all([
        transaction.get(organizationRef), transaction.get(reservationRef),
      ]);
      if (!organizationSnapshot.exists || reservationSnapshot.exists) throw new Error('Upload reservation is invalid.');
      const organization = organizationSnapshot.data() as Organization & { uploadReservedBytes?: number };
      const currentlyReserved = organization.uploadReservedBytes || 0;
      if (organization.storageUsedBytes + currentlyReserved + reservedBytes > organization.storageQuotaBytes) {
        throw new Error('Organization storage quota exceeded.');
      }
      transaction.update(organizationRef, { uploadReservedBytes: currentlyReserved + reservedBytes });
      transaction.create(reservationRef, { organizationId, reservedBytes, createdAt: new Date().toISOString() });
      return currentlyReserved + reservedBytes;
    });
    const cached = this.organizations.get(organizationId);
    if (cached) this.organizations.set(organizationId, { ...cached, uploadReservedBytes: updatedReserved });
  }

  public async commitUploadedFile(orgId: string, reservationId: string, file: FileItem, version: FileVersion, storageDeltaBytes: number): Promise<Organization> {
    const organizationRef = adminFirestore.collection('organizations').doc(orgId);
    const reservationRef = adminFirestore.collection('uploadQuotaReservations').doc(reservationId);
    const sessionRef = adminFirestore.collection('uploadSessions').doc(reservationId);
    const fileRef = adminFirestore.collection('files').doc(file.id);
    const versionRef = adminFirestore.collection('fileVersions').doc(version.id);
    const organization = await adminFirestore.runTransaction(async (transaction) => {
      const [orgSnapshot, reservationSnapshot, sessionSnapshot] = await Promise.all([
        transaction.get(organizationRef), transaction.get(reservationRef), transaction.get(sessionRef),
      ]);
      if (!orgSnapshot.exists || !reservationSnapshot.exists || !sessionSnapshot.exists
        || sessionSnapshot.data()?.status !== 'completing') throw new Error('Upload completion state is invalid.');
      const current = orgSnapshot.data() as Organization & { uploadReservedBytes?: number };
      const reservation = reservationSnapshot.data() as { reservedBytes: number };
      const updated: Organization = {
        ...current,
        storageUsedBytes: current.storageUsedBytes + storageDeltaBytes,
        uploadReservedBytes: Math.max(0, (current.uploadReservedBytes || 0) - reservation.reservedBytes),
        updatedAt: new Date().toISOString(),
      };
      transaction.set(organizationRef, updated);
      transaction.set(fileRef, file);
      transaction.create(versionRef, version);
      transaction.delete(reservationRef);
      transaction.update(sessionRef, { status: 'completed', completedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      return updated;
    });
    this.organizations.set(organization.id, organization);
    this.files.set(file.id, file);
    this.fileVersions.push(version);
    return organization;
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
        updatedReserved = Math.max(0, (organization.uploadReservedBytes || 0) - reservation.reservedBytes);
        transaction.update(organizationRef, { uploadReservedBytes: updatedReserved });
      }
      transaction.delete(reservationRef);
      return updatedReserved;
    });
    const cached = this.organizations.get(organizationId);
    if (cached && updatedReserved !== undefined) this.organizations.set(organizationId, { ...cached, uploadReservedBytes: updatedReserved });
  }

  public async saveFolder(folder: Folder) {
    await setDoc(doc(firestoreDb, 'folders', folder.id), folder);
    this.folders.set(folder.id, folder);
  }

  public async removeFolder(folderId: string) {
    await deleteDoc(doc(firestoreDb, 'folders', folderId));
    this.folders.delete(folderId);
  }

  public async saveFile(file: FileItem) {
    await setDoc(doc(firestoreDb, 'files', file.id), file);
    this.files.set(file.id, file);
  }

  public async removeFile(fileId: string) {
    await deleteDoc(doc(firestoreDb, 'files', fileId));
    this.files.delete(fileId);
  }

  public async clearAllData() {
    try {
      for (const fileId of Array.from(this.files.keys())) {
        await deleteDoc(doc(firestoreDb, 'files', fileId)).catch(() => {});
      }
      this.files.clear();

      for (const folderId of Array.from(this.folders.keys())) {
        await deleteDoc(doc(firestoreDb, 'folders', folderId)).catch(() => {});
      }
      this.folders.clear();

      for (const ver of this.fileVersions) {
        await deleteDoc(doc(firestoreDb, 'fileVersions', ver.id)).catch(() => {});
      }
      this.fileVersions = [];

      for (const org of this.organizations.values()) {
        org.storageUsedBytes = 0;
        await setDoc(doc(firestoreDb, 'organizations', org.id), org).catch(() => {});
      }

      console.log('Successfully cleared all drive data.');
    } catch (err) {
      console.error('Error in clearAllData:', err);
    }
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
