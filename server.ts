import 'dotenv/config';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeApp } from 'firebase/app';
import {
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  runTransaction,
  serverTimestamp,
  type Firestore,
} from 'firebase/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BASELINE_APPRECIATION_COUNT = 24;
const APPRECIATION_COLLECTION = 'portfolioStats';
const APPRECIATION_DOC_ID = 'appreciation';

interface FirebaseAppletConfig {
  apiKey: string;
  authDomain?: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

function loadServerFirebaseConfig(): FirebaseAppletConfig | null {
  try {
    if (process.env.FIREBASE_CONFIG_JSON) {
      return JSON.parse(process.env.FIREBASE_CONFIG_JSON) as FirebaseAppletConfig;
    }
    const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      return JSON.parse(raw) as FirebaseAppletConfig;
    }
  } catch (error) {
    console.error(
      'Failed to load server Firebase configuration:',
      error instanceof Error ? error.message : 'Unknown error',
    );
  }
  return null;
}

function initServerFirestore(): Firestore | null {
  const config = loadServerFirebaseConfig();
  if (!config || !config.apiKey || !config.projectId) {
    console.error('Server Firebase configuration is missing or incomplete.');
    return null;
  }

  const firebaseApp = initializeApp(config);
  const database = config.firestoreDatabaseId
    ? getFirestore(firebaseApp, config.firestoreDatabaseId)
    : getFirestore(firebaseApp);

  void (async () => {
    try {
      await getDocFromServer(doc(database, 'test', 'connection'));
    } catch (error) {
      if (error instanceof Error && error.message.includes('the client is offline')) {
        console.error('Firestore server connection appears offline. Check configuration.');
      }
    }
  })();

  return database;
}

const db = initServerFirestore();

// Lightweight in-memory rate limiter for public write endpoint (per-IP sliding window)
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 20;
const rateLimitStore = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const timestamps = (rateLimitStore.get(ip) ?? []).filter((ts) => ts > windowStart);

  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateLimitStore.set(ip, timestamps);
    return true;
  }

  timestamps.push(now);
  rateLimitStore.set(ip, timestamps);

  // Keep map bounded if many distinct IPs visit
  if (rateLimitStore.size > 2000) {
    for (const [key, list] of rateLimitStore.entries()) {
      const active = list.filter((ts) => ts > windowStart);
      if (active.length === 0) {
        rateLimitStore.delete(key);
      } else {
        rateLimitStore.set(key, active);
      }
    }
  }

  return false;
}

function parseValidCount(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    return raw;
  }
  return BASELINE_APPRECIATION_COUNT;
}

// Block direct HTTP access to server files, config files, and dotfiles
const BLOCKED_PATH_PATTERNS = [
  /^\/\.env/i,
  /^\/\.git/i,
  /^\/firebase-applet-config\.json$/i,
  /^\/firebase-blueprint\.json$/i,
  /^\/firestore\.rules$/i,
  /^\/security_spec\.md$/i,
  /^\/server\.ts$/i,
  /^\/package(?:-lock)?\.json$/i,
  /^\/bun\.lock$/i,
  /^\/tsconfig\.json$/i,
  /^\/vite\.config\.ts$/i,
];

function blockSensitiveFiles(req: Request, res: Response, next: NextFunction): void {
  let decodedPath = req.path;
  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    res.status(400).end();
    return;
  }

  const normalized = path.posix.normalize(decodedPath);
  if (
    normalized.includes('..') ||
    BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(normalized))
  ) {
    res.status(404).type('text/plain').send('Not Found');
    return;
  }

  next();
}

async function startServer(): Promise<void> {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  app.use(blockSensitiveFiles);
  app.use(express.json({ limit: '4kb' }));

  app.get('/api/appreciation', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!db) {
      res.status(503).json({ error: 'Appreciation service unavailable.' });
      return;
    }

    try {
      const docRef = doc(db, APPRECIATION_COLLECTION, APPRECIATION_DOC_ID);
      const snapshot = await getDoc(docRef);
      const count = snapshot.exists()
        ? parseValidCount(snapshot.data()?.count)
        : BASELINE_APPRECIATION_COUNT;
      res.status(200).json({ count });
    } catch (error) {
      console.error(
        'Server Firestore GET error:',
        error instanceof Error ? error.message : 'Unknown error',
      );
      res.status(503).json({ error: 'Unable to load appreciation count.' });
    }
  });

  app.post('/api/appreciation', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!db) {
      res.status(503).json({ error: 'Appreciation service unavailable.' });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (isRateLimited(clientIp)) {
      res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
      return;
    }

    try {
      const docRef = doc(db, APPRECIATION_COLLECTION, APPRECIATION_DOC_ID);
      const nextCount = await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(docRef);
        if (!snapshot.exists()) {
          const initialCount = BASELINE_APPRECIATION_COUNT + 1;
          transaction.set(docRef, {
            count: initialCount,
            updatedAt: serverTimestamp(),
          });
          return initialCount;
        }

        const currentCount = parseValidCount(snapshot.data()?.count);
        const updatedCount = currentCount + 1;

        transaction.update(docRef, {
          count: updatedCount,
          updatedAt: serverTimestamp(),
        });
        return updatedCount;
      });

      res.status(200).json({ count: nextCount });
    } catch (error) {
      console.error(
        'Server Firestore WRITE error:',
        error instanceof Error ? error.message : 'Unknown error',
      );
      res.status(503).json({ error: 'Unable to save appreciation right now.' });
    }
  });

  // Never fall through unknown API routes to SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distPath, {
        dotfiles: 'ignore',
        index: 'index.html',
      }),
    );
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

void startServer();
