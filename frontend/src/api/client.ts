import {
  User,
  Organization,
  OrganizationMember,
  Folder,
  FileItem,
  FileVersion,
  AuditLog,
  NotificationItem,
  PublicShare,
  AnalyticsSummary,
} from '../types/index.ts';
import { auth } from '../lib/firebase.ts';
import { signOut } from 'firebase/auth';

const BASE_URL = '/api/v1';

/** Maps the shared upload API's HTTP contract to actionable UI messages. */
export async function getUploadErrorMessage(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => ({})) as { error?: string };
  if (response.status === 401) return 'Your session expired. Sign in again to continue.';
  if (response.status === 403) return 'Your permission to upload or edit this resource has been revoked.';
  if (response.status === 404) return 'The upload destination or session no longer exists.';
  if (response.status === 409) return data.error || 'The upload session expired or the file changed. Start the upload again.';
  if (response.status === 413) return 'This upload exceeds the organization storage quota.';
  if (response.status === 503) return 'Storage is temporarily unavailable. Retry the upload.';
  return data.error || fallback;
}

export class ApiClient {
  private provisioningRequests = new Map<string, Promise<{ user: User; organization: Organization; membership: OrganizationMember }>>();
  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const headers = new Headers(options.headers);
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

    const firebaseUser = auth.currentUser;
    if (firebaseUser) {
      try {
        headers.set('Authorization', `Bearer ${await firebaseUser.getIdToken()}`);
      } catch {
        await signOut(auth).catch(() => {});
        throw new Error('Your Firebase session could not be refreshed. Please sign in again.');
      }
    } else {
      headers.delete('Authorization');
    }

    const res = await fetch(`${BASE_URL}${path}`, {
      ...options,
      headers,
    });

    if (!res.ok) {
      const errorData = await res.json().catch(() => ({ error: 'HTTP Request Failed' }));
      if (res.status === 401 && firebaseUser) {
        await signOut(auth).catch(() => {});
        throw new ApiRequestError('Your session is no longer valid. Please sign in again.', res.status);
      }
      throw new ApiRequestError(errorData.error || `Request failed with status ${res.status}`, res.status);
    }

    return res.json();
  }

  /** Authenticated request for raw upload bodies and other non-JSON responses. */
  public async authenticatedFetch(path: string, options: RequestInit = {}): Promise<Response> {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser) throw new ApiRequestError('Please sign in to continue.', 401);
    const headers = new Headers(options.headers);
    try {
      headers.set('Authorization', `Bearer ${await firebaseUser.getIdToken()}`);
    } catch {
      await signOut(auth).catch(() => {});
      throw new Error('Your Firebase session could not be refreshed. Please sign in again.');
    }
    const response = await fetch(`${BASE_URL}${path}`, { ...options, headers });
    if (response.status === 401) {
      await signOut(auth).catch(() => {});
      throw new ApiRequestError('Your session is no longer valid. Please sign in again.', 401);
    }
    return response;
  }

  // Current CloudStore profile (keyed by the authenticated Firebase UID)
  public getMe(): Promise<User> {
    return this.request<User>('/auth/me');
  }

  public provisionCurrentUser(uid: string): Promise<{ user: User; organization: Organization; membership: OrganizationMember }> {
    const pending = this.provisioningRequests.get(uid);
    if (pending) return pending;
    const request = this.request<{ user: User; organization: Organization; membership: OrganizationMember }>('/auth/provision', {
      method: 'POST',
      body: JSON.stringify({}),
    }).finally(() => this.provisioningRequests.delete(uid));
    this.provisioningRequests.set(uid, request);
    return request;
  }

  // Organizations
  public getOrgs(): Promise<Organization[]> {
    return this.request<Organization[]>('/orgs');
  }

  public getOrgMembers(orgId: string): Promise<OrganizationMember[]> {
    return this.request<OrganizationMember[]>(`/orgs/${orgId}/members`);
  }

  public inviteOrgMember(orgId: string, email: string, role: string): Promise<OrganizationMember> {
    return this.request<OrganizationMember>(`/orgs/${orgId}/invite`, {
      method: 'POST',
      body: JSON.stringify({ email, role }),
    });
  }

  public getOrganizationRootPermissions(orgId: string): Promise<Array<{ id: string; organizationId: string; granteeType: 'USER' | 'ORGANIZATION'; granteeId: string; permissionLevel: 'VIEW' | 'EDIT' | 'OWNER' }>> {
    return this.request(`/orgs/${encodeURIComponent(orgId)}/root-permissions`);
  }

  public grantOrganizationRootPermission(orgId: string, granteeType: 'USER' | 'ORGANIZATION', granteeId: string, permissionLevel: 'VIEW' | 'EDIT' | 'OWNER') {
    return this.request(`/orgs/${encodeURIComponent(orgId)}/root-permissions`, {
      method: 'POST', body: JSON.stringify({ granteeType, granteeId, permissionLevel }),
    });
  }

  public revokeOrganizationRootPermission(orgId: string, permissionId: string): Promise<{ status: string }> {
    return this.request(`/orgs/${encodeURIComponent(orgId)}/root-permissions/${encodeURIComponent(permissionId)}`, { method: 'DELETE' });
  }

  public updateOrgQuota(orgId: string, storageQuotaBytes: number): Promise<Organization> {
    return this.request<Organization>(`/orgs/${orgId}/quota`, {
      method: 'PATCH',
      body: JSON.stringify({ storageQuotaBytes }),
    });
  }

  // Folders
  public getFolders(orgId: string): Promise<Folder[]> {
    return this.request<Folder[]>(`/folders?orgId=${orgId}`);
  }

  public createFolder(name: string, parentId: string | null, orgId: string): Promise<Folder> {
    return this.request<Folder>('/folders', {
      method: 'POST',
      body: JSON.stringify({ name, parentId, orgId }),
    });
  }

  public moveFolder(folderId: string, targetParentId: string | null, orgId: string): Promise<Folder> {
    return this.request<Folder>(`/folders/${folderId}/move`, {
      method: 'POST',
      body: JSON.stringify({ targetParentId, orgId }),
    });
  }

  public deleteFolder(folderId: string, orgId: string): Promise<{ message: string; deletedFolders: number; deletedFiles: number }> {
    return this.request<{ message: string; deletedFolders: number; deletedFiles: number }>(`/folders/${folderId}?orgId=${orgId}`, {
      method: 'DELETE',
    });
  }

  public restoreFolder(folderId: string, orgId: string): Promise<{ message: string; restoredFolders: number; restoredFiles: number }> {
    return this.request<{ message: string; restoredFolders: number; restoredFiles: number }>(`/folders/${folderId}/restore`, {
      method: 'POST',
      body: JSON.stringify({ orgId }),
    });
  }

  public permanentDeleteFolder(folderId: string, orgId: string): Promise<{ message: string }> {
    return this.request<{ message: string }>(`/folders/${folderId}/permanent?orgId=${orgId}`, {
      method: 'DELETE',
    });
  }

  // Files
  public searchFiles(orgId: string, query: string): Promise<FileItem[]> {
    return this.request<FileItem[]>(`/files/search?orgId=${orgId}&query=${encodeURIComponent(query)}`);
  }

  public getFileVersions(fileId: string): Promise<FileVersion[]> {
    return this.request<FileVersion[]>(`/files/${fileId}/versions`);
  }

  public rollbackFileVersion(fileId: string, versionNumber: number): Promise<{ file: FileItem; newVersion: FileVersion }> {
    return this.request<{ file: FileItem; newVersion: FileVersion }>(`/files/${fileId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ versionNumber }),
    });
  }

  public getDownloadUrl(fileId: string): Promise<{ downloadUrl: string }> {
    return this.request<{ downloadUrl: string }>(`/files/${fileId}/download`);
  }

  public deleteFile(fileId: string): Promise<{ message: string }> {
    return this.request<{ message: string }>(`/files/${fileId}`, {
      method: 'DELETE',
    });
  }

  public restoreFile(fileId: string): Promise<{ message: string }> {
    return this.request<{ message: string }>(`/files/${fileId}/restore`, {
      method: 'POST',
    });
  }

  public permanentDeleteFile(fileId: string): Promise<{ message: string }> {
    return this.request<{ message: string }>(`/files/${fileId}/permanent`, {
      method: 'DELETE',
    });
  }

  // Trash & Retention
  public getTrash(orgId: string): Promise<{ files: FileItem[]; folders: Folder[] }> {
    return this.request<{ files: FileItem[]; folders: Folder[] }>(`/trash?orgId=${orgId}`);
  }

  public emptyTrash(orgId: string): Promise<{ message: string; deletedFiles: number; deletedFolders: number }> {
    return this.request<{ message: string; deletedFiles: number; deletedFolders: number }>('/trash/empty', {
      method: 'POST',
      body: JSON.stringify({ orgId }),
    });
  }

  // Sharing
  public grantPermission(fileId: string | null, folderId: string | null, granteeType: string, granteeId: string, permissionLevel: string) {
    return this.request('/sharing/grant', {
      method: 'POST',
      body: JSON.stringify({ fileId, folderId, granteeType, granteeId, permissionLevel }),
    });
  }

  public createPublicShare(fileId: string | null, folderId: string | null, permissionLevel: string = 'VIEW', expiresInDays: number = 7, maxDownloads: number = 100): Promise<PublicShare> {
    return this.request<PublicShare>('/sharing/public', {
      method: 'POST',
      body: JSON.stringify({ fileId, folderId, permissionLevel, expiresInDays, maxDownloads }),
    });
  }

  public getPublicShare(token: string): Promise<{ share: PublicShare; file?: FileItem; folder?: Folder }> {
    return this.request<{ share: PublicShare; file?: FileItem; folder?: Folder }>(`/sharing/public/${token}`);
  }

  // Audit & Notifications
  public getAuditLogs(limit: number = 50): Promise<AuditLog[]> {
    return this.request<AuditLog[]>(`/audit/logs?limit=${limit}`);
  }

  public getNotifications(): Promise<NotificationItem[]> {
    return this.request<NotificationItem[]>('/notifications');
  }

  public markNotificationAsRead(id: string): Promise<{ status: string }> {
    return this.request<{ status: string }>(`/notifications/${id}/read`, {
      method: 'PATCH',
    });
  }

  // Analytics
  public getAnalyticsSummary(orgId: string): Promise<AnalyticsSummary> {
    return this.request<AnalyticsSummary>(`/analytics/summary?orgId=${orgId}`);
  }

  // Clear Data
  public clearAllData(): Promise<{ status: string; message: string }> {
    return this.request<{ status: string; message: string }>('/data/clear', {
      method: 'POST',
    });
  }
}

export class ApiRequestError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export const apiClient = new ApiClient();
