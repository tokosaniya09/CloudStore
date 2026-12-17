import { db } from '../db.js';
import { Organization, OrganizationMember, OrgRole } from '../types.js';
import { kafkaService } from './kafka.service.ts';
import { adminFirestore } from '../lib/firebase-admin.ts';

export class OrgService {
  /** Reads the canonical membership document directly so revocations apply on the next request. */
  public async getMembership(orgId: string, userId: string): Promise<OrganizationMember | undefined> {
    if (!orgId || !userId) return undefined;
    const snapshot = await adminFirestore.collection('organizationMembers').doc(`${orgId}_${userId}`).get();
    if (!snapshot.exists) return undefined;
    const membership = snapshot.data() as OrganizationMember;
    return membership.organizationId === orgId && membership.userId === userId ? membership : undefined;
  }
  public async getOrganizationsForUser(userId: string): Promise<Organization[]> {
    const snapshot = await adminFirestore.collection('organizationMembers').where('userId', '==', userId).get();
    const organizations = await Promise.all(snapshot.docs.map(async (memberDoc) => {
      const member = memberDoc.data() as OrganizationMember;
      if (member.userId !== userId || !member.organizationId) return undefined;
      const org = await adminFirestore.collection('organizations').doc(member.organizationId).get();
      return org.exists ? org.data() as Organization : undefined;
    }));
    return organizations.filter((org): org is Organization => Boolean(org));
  }
  public getOrganizationById(orgId: string): Organization | undefined {
    return db.organizations.get(orgId);
  }

  public getAllOrganizations(): Organization[] {
    return Array.from(db.organizations.values());
  }

  public getOrgMembers(orgId: string): Array<OrganizationMember & { user?: any }> {
    return db.organizationMembers
      .filter((m) => m.organizationId === orgId)
      .map((m) => ({
        ...m,
        user: db.users.get(m.userId),
      }));
  }

  public async inviteMember(orgId: string, email: string, role: OrgRole, actorUserId: string): Promise<OrganizationMember> {
    const currentOrg = db.organizations.get(orgId);
    if (!currentOrg) throw new Error('Organization not found');
    const org = { ...currentOrg };

    const user = Array.from(db.users.values()).find((u) => u.email.toLowerCase() === email.toLowerCase());
    if (!user) {
      throw new Error(`User with email "${email}" not found in system`);
    }

    const member: OrganizationMember = {
      organizationId: orgId,
      userId: user.id,
      orgRole: role,
      joinedAt: new Date().toISOString(),
    };

    const memberRef = adminFirestore.collection('organizationMembers').doc(`${orgId}_${user.id}`);
    await adminFirestore.runTransaction(async (transaction) => {
      const existing = await transaction.get(memberRef);
      if (existing.exists) throw new Error('User is already a member of this organization');
      transaction.create(memberRef, member);
    });

    // Update the compatibility cache only after Firestore confirms the write.
    db.organizationMembers.push(member);

    kafkaService.publish('org-events-topic', orgId, {
      eventType: 'UserInvited',
      orgId,
      userId: actorUserId,
      notifyUserIds: [user.id],
      title: 'Organization Invitation',
      message: `You were added to organization "${org.name}" as ${role}.`,
      details: { invitedUser: user.email, role },
    });

    return member;
  }

  public async updateStorageQuota(orgId: string, newQuotaBytes: number, actorUserId: string): Promise<Organization> {
    const currentOrg = db.organizations.get(orgId);
    if (!currentOrg) throw new Error('Organization not found');
    const org = { ...currentOrg };

    const oldQuota = org.storageQuotaBytes;
    org.storageQuotaBytes = newQuotaBytes;
    org.updatedAt = new Date().toISOString();
    await db.saveOrg(org);

    kafkaService.publish('org-events-topic', orgId, {
      eventType: 'StorageQuotaUpdated',
      orgId,
      userId: actorUserId,
      details: { oldQuotaBytes: oldQuota, newQuotaBytes },
    });

    return org;
  }
}

export const orgService = new OrgService();
