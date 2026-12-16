import 'dotenv/config';

import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import firebaseConfig from '../../../firebase-applet-config.json' with { type: 'json' };

const projectId = process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId;
if (projectId !== firebaseConfig.projectId) {
  throw new Error('FIREBASE_PROJECT_ID must match firebase-applet-config.json so Firebase Admin and the application database use the same project.');
}
const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
const privateKey = process.env.FIREBASE_PRIVATE_KEY;

if (!projectId) {
  throw new Error('Firebase project ID is not configured. Set FIREBASE_PROJECT_ID.');
}

if (Boolean(clientEmail) !== Boolean(privateKey)) {
  throw new Error(
    'Firebase service-account credentials are incomplete. Set both FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY, or use Application Default Credentials.'
  );
}

const credential = clientEmail && privateKey
  ? cert({
      projectId,
      clientEmail,
      privateKey: privateKey.replace(/\\n/g, '\n'),
    })
  : applicationDefault();

// Reuse the default app so development reloads and repeated imports never
// initialize Firebase Admin more than once.
const app = getApps().find((registeredApp) => registeredApp.name === '[DEFAULT]')
  ?? initializeApp({ credential, projectId });

export const adminAuth = getAuth(app);
export const adminFirestore = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export { app as firebaseAdminApp };
