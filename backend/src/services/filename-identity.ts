import { createHash } from 'node:crypto';

/** Trim outer whitespace, normalize Unicode to NFC, then compare case-insensitively. */
export function normalizeFilename(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}

/** Hash a length-delimited tuple to avoid unsafe IDs and ambiguous separators. */
export function filenameClaimId(organizationId: string, folderId: string | null, filename: string, kind: 'FILE' | 'FOLDER' = 'FILE'): string {
  const tuple = JSON.stringify([kind, organizationId, folderId === null ? { root: true } : { folderId }, normalizeFilename(filename)]);
  return createHash('sha256').update(tuple, 'utf8').digest('hex');
}
