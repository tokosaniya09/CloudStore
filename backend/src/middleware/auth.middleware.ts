import type { DecodedIdToken } from 'firebase-admin/auth';
import type { RequestHandler } from 'express';

import { adminAuth } from '../lib/firebase-admin.ts';

const unauthorized = (res: Parameters<RequestHandler>[1]) =>
  res.status(401).json({ error: 'Authentication required. Provide a valid Firebase ID token.' });

export const requireFirebaseAuth: RequestHandler = async (req, res, next) => {
  const authorization = req.get('authorization');
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);

  if (!match) {
    unauthorized(res);
    return;
  }

  let decodedToken: DecodedIdToken;
  try {
    decodedToken = await adminAuth.verifyIdToken(match[1]);
  } catch {
    unauthorized(res);
    return;
  }

  req.authenticatedUser = {
    uid: decodedToken.uid,
    ...(typeof decodedToken.email === 'string' ? { email: decodedToken.email } : {}),
  };

  next();
};
