// lib/firebaseAdmin.js
// Firebase Admin SDK singleton — safe to import from any API route

import admin from 'firebase-admin';

/**
 * Parses the FIREBASE_PRIVATE_KEY env var.
 * Cloud environments (Vercel, Railway, etc.) often replace literal \n
 * with the two-character sequence \\n, so we normalise that here.
 */
function parsePrivateKey(raw) {
  if (!raw) throw new Error('FIREBASE_PRIVATE_KEY is not set in environment variables.');
  return raw.replace(/\\n/g, '\n');
}

function initFirebase() {
  // Avoid re-initialising when Next.js hot-reloads in development
  if (admin.apps.length > 0) {
    return admin.apps[0];
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = parsePrivateKey(process.env.FIREBASE_PRIVATE_KEY);

  if (!projectId || !clientEmail) {
    throw new Error(
      'Missing Firebase environment variables. ' +
        'Ensure FIREBASE_PROJECT_ID and FIREBASE_CLIENT_EMAIL are set.'
    );
  }

  return admin.initializeApp({
    credential: admin.credential.cert({
      projectId,
      clientEmail,
      privateKey,
    }),
  });
}

// Initialise once at module load time
initFirebase();

/** Firestore database reference */
export const db = admin.firestore();

/** Firebase Admin instance (for auth, storage, etc.) */
export default admin;
