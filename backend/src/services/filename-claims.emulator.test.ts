import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { db } from '../db.js';
import { adminFirestore } from '../lib/firebase-admin.ts';
import type { FileItem } from '../types.js';

const enabled = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const orgId = `filename-test-${randomUUID()}`;
const makeFile = (id: string, name: string, folderId: string | null): FileItem => ({
  id, name, extension: 'txt', mimeType: 'text/plain', sizeBytes: 1, folderId, organizationId: orgId,
  ownerId: 'test-owner', currentVersionNumber: 1, s3StorageKey: id, tags: [], isDeleted: false,
  deletedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
});

test('Firestore Emulator serializes concurrent filename claims and allows separate scopes', { skip: !enabled }, async () => {
  const first = makeFile(`a-${randomUUID()}`, 'Résumé.txt', null);
  const second = makeFile(`b-${randomUUID()}`, 'résumé.TXT', null);
  const outcomes = await Promise.allSettled([db.saveFile(first), db.saveFile(second)]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);

  const separateFolder = makeFile(`c-${randomUUID()}`, 'Résumé.txt', 'folder-other');
  await db.saveFile(separateFolder);
  assert.equal((await adminFirestore.collection('files').doc(separateFolder.id).get()).exists, true);
  for (const file of [first, second, separateFolder]) await db.removeFile(file.id);
});

after(async () => {
  if (enabled) await adminFirestore.terminate();
});
