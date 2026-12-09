import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { Database } from '../storage/Database';
import { OrganizerAccessStore, type OrganizerStatus } from '../storage/OrganizerAccessStore';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';
const JWT_EXPIRY = process.env.JWT_EXPIRY || '7d';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const computed = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hash));
}

const IMPERSONATION_EXPIRY = process.env.IMPERSONATION_EXPIRY || '12h';

export function signJwt(userId: string): string {
  return jwt.sign({ userId }, JWT_SECRET as jwt.Secret, { expiresIn: JWT_EXPIRY } as any);
}

/** Token that lets a super user act as another user. Carries the super user's id for auditing/revocation. */
export function signImpersonationJwt(userId: string, impersonatorId: string): string {
  return jwt.sign({ userId, impersonatorId }, JWT_SECRET as jwt.Secret, { expiresIn: IMPERSONATION_EXPIRY } as any);
}

/** Super users are configured via SUPER_USER_EMAILS (comma-separated, case-insensitive). */
export function isSuperUserEmail(email: string | undefined | null): boolean {
  if (!email) return false;
  const list = (process.env.SUPER_USER_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.trim().toLowerCase());
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  provider: string;
  avatarUrl?: string;
  isSuperUser: boolean;
  /** May create events: approved by a super user, or a super user. */
  canOrganize: boolean;
  /** Where their organiser request stands. */
  organizerStatus: OrganizerStatus;
  /** Set when a super user is acting as this user. */
  impersonator?: { id: string; email: string; name: string };
}

async function loadUser(id: string) {
  const db = Database.getInstance();
  const result = await db.client.execute(
    'SELECT id, email, name, provider, avatar_url, last_seen_at FROM users WHERE id = ?',
    [id]
  );
  return result.rows.length ? (result.rows[0] as any) : null;
}

/** Resolve a bearer token to a user. Returns null if invalid. Throws nothing. */
export async function resolveAuthUser(token: string): Promise<AuthUser | null> {
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { userId: string; impersonatorId?: string };
    const user = await loadUser(decoded.userId);
    if (!user) return null;

    let impersonator: AuthUser['impersonator'];
    if (decoded.impersonatorId) {
      // Re-check on every request so removing an email from SUPER_USER_EMAILS revokes access immediately.
      const sup = await loadUser(decoded.impersonatorId);
      if (!sup || !isSuperUserEmail(sup.email)) return null;
      impersonator = { id: sup.id, email: sup.email, name: sup.name };
    } else {
      // Only the user's own requests count as their activity — not a super user acting as them.
      Database.getInstance().noteUserActivity(user.id, user.last_seen_at);
    }

    // Acting as someone shows what *they* can do, so the super user's own rights don't apply.
    const isSuperUser = !impersonator && isSuperUserEmail(user.email);
    const organizerStatus = OrganizerAccessStore.getInstance().status(user.id);
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      provider: user.provider,
      avatarUrl: user.avatar_url,
      isSuperUser,
      canOrganize: isSuperUser || organizerStatus === 'APPROVED',
      organizerStatus,
      impersonator
    };
  } catch {
    return null;
  }
}

export function getBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  return authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req as any).cookies?.token;
}

export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const token = getBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const user = await resolveAuthUser(token);
  if (!user) {
    return res.status(401).json({ error: 'Invalid token' });
  }
  (req as AuthenticatedRequest).user = user;
  next();
}

/** Must run after authenticate. Only organisers (approved, or super users) may create events. */
export function requireOrganizer(req: Request, res: Response, next: NextFunction) {
  const user = (req as AuthenticatedRequest).user;
  if (!user || !user.canOrganize) {
    return res.status(403).json({
      error: 'Only organisers can create events. Request organiser access from your dashboard.',
    });
  }
  next();
}

/** Must run after authenticate. Only a super user acting as themselves passes. */
export function requireSuperUser(req: Request, res: Response, next: NextFunction) {
  const user = (req as AuthenticatedRequest).user;
  if (!user || !user.isSuperUser) {
    return res.status(403).json({ error: 'Super user access required' });
  }
  next();
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

export interface ShareAccess {
  eventId: string;
  permission: 'viewer' | 'moderator';
}

export function extractShareToken(req: Request): ShareAccess | null {
  const token = req.headers['x-share-token'];
  if (!token || typeof token !== 'string') return null;
  const db = Database.getInstance();
  return db.resolveShareToken(token);
}
