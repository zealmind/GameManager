import { Router } from 'express';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { Database } from '../storage/Database';
import {
  hashPassword,
  verifyPassword,
  signJwt,
  signImpersonationJwt,
  authenticate,
  requireSuperUser,
  resolveAuthUser,
  getBearerToken,
  AuthenticatedRequest
} from '../middleware/auth';

const router = Router();
const db = Database.getInstance();
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';
const APP_URL = process.env.APP_URL || process.env.BASE_URL || 'http://localhost:4444';
const FRONTEND_URL = process.env.FRONTEND_URL || APP_URL;

const oauthStateStore = new Map<string, { redirect?: string }>();

/** Always return users to the frontend origin after OAuth (needed for Vercel + Render split). */
function buildPostAuthRedirect(redirectTo: string | undefined, token: string): string {
  let path = '/';
  try {
    if (redirectTo && /^https?:\/\//i.test(redirectTo)) {
      const url = new URL(redirectTo);
      path = `${url.pathname}${url.search}` || '/';
    } else if (redirectTo && redirectTo.startsWith('/')) {
      path = redirectTo;
    }
  } catch {
    path = '/';
  }

  const target = new URL(path, FRONTEND_URL);
  target.searchParams.set('token', token);
  return target.toString();
}

function getClientIp(req: { ip?: string; connection?: { remoteAddress?: string } }) {
  return req.ip || req.connection?.remoteAddress || 'unknown';
}

/** Record a sign-in for account statistics. Never blocks login on failure. */
async function logLogin(userId: string, method: string, _req: unknown) {
  try {
    await db.recordLogin(userId, method);
  } catch (err) {
    console.error('[auth] failed to record login', err);
  }
}

/** SQLite datetime('now') -> ISO 8601 UTC. Passes ISO strings through. */
function toIso(value: unknown): string | null {
  if (!value) return null;
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s.replace(' ', 'T') + 'Z';
  return s;
}

class OAuthEmailTakenError extends Error {}

/**
 * The account for a Google or GitHub sign-in:
 *  1. the account made with this provider login before, else
 *  2. an existing account with the same email, when the provider says it has verified that
 *     email (so someone signing in with Google can use the account they registered with a
 *     password or GitHub), else
 *  3. a new account.
 * Throws OAuthEmailTakenError when the email is taken but unverified by the provider.
 */
async function findOrCreateOAuthUser(p: {
  provider: 'google' | 'github';
  providerId: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
  avatarUrl: string | null;
}): Promise<string> {
  const existing = await db.client.execute(
    'SELECT id FROM users WHERE provider = ? AND provider_id = ?', [p.provider, p.providerId]);
  if (existing.rows.length > 0) return (existing.rows[0] as any).id as string;

  const email = p.email || `${p.providerId}@${p.provider}.user`;
  if (p.email) {
    const sameEmail = await db.client.execute(
      'SELECT id, provider FROM users WHERE LOWER(email) = LOWER(?)', [p.email]);
    if (sameEmail.rows.length > 0) {
      const row = sameEmail.rows[0] as any;
      if (!p.emailVerified) throw new OAuthEmailTakenError();
      console.log(`[auth] ${p.provider} sign-in linked to existing ${row.provider} account ${row.id}`);
      return row.id as string;
    }
  }

  const userId = crypto.randomUUID();
  await db.client.execute(
    'INSERT INTO users (id, email, name, provider, provider_id, avatar_url) VALUES (?, ?, ?, ?, ?, ?)',
    [userId, email, p.name, p.provider, p.providerId, p.avatarUrl]
  );
  return userId;
}

function oauthFailure(res: any, provider: string, err: unknown) {
  if (err instanceof OAuthEmailTakenError) {
    return res.status(409).send(
      'An account with this email already exists. Sign in with your email and password instead.');
  }
  console.error(`${provider} callback error`, err);
  res.status(500).send('OAuth failed');
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

// POST /auth/register - Local email/password registration
router.post('/register', async (req, res) => {
  try {
    const { email, password, name } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Missing required fields: email, password, name' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const existing = await db.client.execute('SELECT id FROM users WHERE email = ?', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const id = crypto.randomUUID();
    const passwordHash = hashPassword(password);

    await db.client.execute(
      'INSERT INTO users (id, email, name, password_hash, provider) VALUES (?, ?, ?, ?, ?)',
      [id, email, name, passwordHash, 'local']
    );

    await logLogin(id, 'register', req);
    const token = signJwt(id);
    res.status(201).json({ token, user: { id, email, name, provider: 'local' } });
  } catch (err) {
    console.error('Register error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /auth/login - Local email/password login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Missing required fields: email, password' });
    }

    const result = await db.client.execute(
      'SELECT id, email, name, password_hash, provider FROM users WHERE email = ?',
      [email]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = result.rows[0] as any;
    if (user.provider !== 'local' || !user.password_hash) {
      return res.status(401).json({ error: 'Please use social login for this account' });
    }

    if (!verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    await logLogin(user.id, 'password', req);
    const token = signJwt(user.id);
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, provider: user.provider } });
  } catch (err) {
    console.error('Login error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /auth/me - Get current user
router.get('/me', async (req, res) => {
  const token = getBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  const user = await resolveAuthUser(token);
  if (!user) {
    return res.status(401).json({ error: 'Invalid token' });
  }
  res.json({ user });
});

// GET /auth/users - Super user: list all users to pick from
router.get('/users', authenticate, requireSuperUser, async (_req, res) => {
  try {
    const result = await db.client.execute(
      'SELECT id, email, name, provider FROM users ORDER BY LOWER(name), LOWER(email)'
    );
    res.json({
      users: result.rows.map((r: any) => ({ id: r.id, email: r.email, name: r.name, provider: r.provider }))
    });
  } catch (err) {
    console.error('List users error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /auth/users/:id/stats - Super user: account statistics for one user
router.get('/users/:id/stats', authenticate, requireSuperUser, async (req, res) => {
  try {
    const result = await db.client.execute(
      'SELECT id, email, name, provider, created_at, last_seen_at FROM users WHERE id = ?',
      [String(req.params.id)]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const u = result.rows[0] as any;
    const now = Date.now();
    const log = await db.getUserAccessLog(u.id);
    const logins = log.filter(l => l.kind === 'login');
    const since = (ms: number) => log.filter(l => now - Date.parse(l.at) <= ms);
    const activeDays30 = new Set(since(30 * DAY_MS).map(l => l.at.slice(0, 10))).size;

    const createdAt = toIso(u.created_at);
    const lastSeenAt = toIso(u.last_seen_at);
    const lastSeenMs = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
    let status: 'online' | 'recent' | 'offline' | 'never' = 'never';
    if (!Number.isNaN(lastSeenMs)) {
      const idle = now - lastSeenMs;
      status = idle <= ONLINE_WINDOW_MS ? 'online' : idle <= Database.VISIT_GAP_MS ? 'recent' : 'offline';
    }

    const trackingSince = log.length ? log[0].at : null;
    const weeksTracked = trackingSince ? Math.max(1, (now - Date.parse(trackingSince)) / (7 * DAY_MS)) : 0;
    const lastLogin = logins.length ? logins[logins.length - 1] : null;

    const events = db.getEventsByOwner(u.id);
    res.json({
      user: { id: u.id, name: u.name, email: u.email, provider: u.provider },
      createdAt,
      lastSeenAt,
      status,
      lastLogin: lastLogin ? { at: lastLogin.at, method: lastLogin.method } : null,
      logins: { total: logins.length, last30Days: logins.filter(l => now - Date.parse(l.at) <= 30 * DAY_MS).length },
      visits: {
        total: log.length,
        last7Days: since(7 * DAY_MS).length,
        last30Days: since(30 * DAY_MS).length,
        activeDaysLast30: activeDays30,
        perWeek: weeksTracked ? Math.round((log.length / weeksTracked) * 10) / 10 : 0
      },
      trackingSince,
      content: {
        events: events.length,
        activeEvents: events.filter(e => e.isStarted() && !e.isEnded()).length,
        endedEvents: events.filter(e => e.isEnded()).length,
        players: db.getPlayersByOwner(u.id).length
      }
    });
  } catch (err) {
    console.error('User stats error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /auth/impersonate - Super user: get a token that acts as another user
router.post('/impersonate', authenticate, requireSuperUser, async (req, res) => {
  try {
    const superUser = (req as AuthenticatedRequest).user!;
    const { userId } = req.body || {};
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'Missing required field: userId' });
    }
    const result = await db.client.execute('SELECT id FROM users WHERE id = ?', [userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const token = signImpersonationJwt(userId, superUser.id);
    const user = await resolveAuthUser(token);
    console.log(`[auth] super user ${superUser.email} is acting as ${user?.email} (${userId}) from ${getClientIp(req)}`);
    res.json({ token, user });
  } catch (err) {
    console.error('Impersonate error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /auth/github - Initiate GitHub OAuth
router.get('/github', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  const redirect = (req.query.redirect_to as string | undefined) || '/';
  oauthStateStore.set(state, { redirect });

  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID || '',
    redirect_uri: `${APP_URL}/auth/github/callback`,
    scope: 'user:email',
    state
  });

  res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
});

// GET /auth/github/callback - GitHub OAuth callback
router.get('/github/callback', async (req, res) => {
  const { code, state } = req.query as { code?: string; state?: string };
  if (!code || !state || !oauthStateStore.has(state)) {
    return res.status(400).send('Invalid OAuth callback');
  }

  const stored = oauthStateStore.get(state)!;
  oauthStateStore.delete(state);

  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code
      })
    });

    const tokenData = await tokenRes.json() as { access_token?: string; error?: string };
    if (!tokenData.access_token) {
      return res.status(400).send('Failed to get access token');
    }

    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/json'
      }
    });
    const userData = await userRes.json() as { id: number; name?: string; login: string; avatar_url?: string };

    const emailsRes = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/json'
      }
    });
    const emails = await emailsRes.json() as Array<{ primary?: boolean; email?: string; verified?: boolean }>;
    const primary = Array.isArray(emails) ? (emails.find(e => e.primary) || emails[0]) : undefined;

    const userId = await findOrCreateOAuthUser({
      provider: 'github',
      providerId: String(userData.id),
      email: primary?.email || null,
      emailVerified: primary?.verified === true,
      name: userData.name || userData.login || 'GitHub User',
      avatarUrl: userData.avatar_url || null,
    });

    await logLogin(userId, 'github', req);
    const token = signJwt(userId);
    res.redirect(buildPostAuthRedirect(stored.redirect, token));
  } catch (err) {
    oauthFailure(res, 'GitHub', err);
  }
});

// GET /auth/google - Initiate Google OAuth
router.get('/google', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  const redirect = (req.query.redirect_to as string | undefined) || '/';
  oauthStateStore.set(state, { redirect });

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID || '',
    redirect_uri: `${APP_URL}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid profile email',
    state
  });

  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

// GET /auth/google/callback - Google OAuth callback
router.get('/google/callback', async (req, res) => {
  const { code, state } = req.query as { code?: string; state?: string };
  if (!code || !state || !oauthStateStore.has(state)) {
    return res.status(400).send('Invalid OAuth callback');
  }

  const stored = oauthStateStore.get(state)!;
  oauthStateStore.delete(state);

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID || '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
        redirect_uri: `${APP_URL}/auth/google/callback`,
        grant_type: 'authorization_code'
      }).toString()
    });

    const tokenData = await tokenRes.json() as { access_token?: string; error?: string };
    if (!tokenData.access_token) {
      return res.status(400).send('Failed to get access token');
    }

    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const userData = await userRes.json() as {
      sub: string; email?: string; email_verified?: boolean | string; name?: string; picture?: string;
    };

    const userId = await findOrCreateOAuthUser({
      provider: 'google',
      providerId: userData.sub,
      email: userData.email || null,
      emailVerified: userData.email_verified === true || userData.email_verified === 'true',
      name: userData.name || 'Google User',
      avatarUrl: userData.picture || null,
    });

    await logLogin(userId, 'google', req);
    const token = signJwt(userId);
    res.redirect(buildPostAuthRedirect(stored.redirect, token));
  } catch (err) {
    oauthFailure(res, 'Google', err);
  }
});

export default router;
