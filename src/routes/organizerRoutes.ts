import { Router } from 'express';
import { Database } from '../storage/Database';
import { authenticate, requireSuperUser, type AuthUser, type AuthenticatedRequest } from '../middleware/auth';
import { OrganizerAccessStore, type OrganizerAccess } from '../storage/OrganizerAccessStore';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import { validateProfileInput, type PlayerProfile } from '../models/PlayerProfile';
import { SignupStore } from '../storage/SignupStore';

const db = Database.getInstance();
const access = OrganizerAccessStore.getInstance();
const profiles = PlayerProfileStore.getInstance();

/** Accounts made without a real email get a placeholder like 1234@google.user. */
function hasRealEmail(email: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !/@(google|github)\.user$/i.test(email);
}

function accessView(a: OrganizerAccess | undefined) {
  return a
    ? { status: a.status, requestedAt: a.requestedAt, decidedAt: a.decidedAt, note: a.note }
    : { status: 'NONE' as const, requestedAt: null, decidedAt: null, note: null };
}

/**
 * Validate an organiser request: email, phone and DUPR ID are all needed so a super
 * user can verify who they are. Saves the phone and DUPR ID on the player profile.
 * Returns an error message, or null when the request was recorded.
 */
export async function submitOrganizerRequest(
  user: { id: string; email: string; name: string },
  input: { name?: unknown; phone?: unknown; duprId?: unknown },
): Promise<{ status: number; error: string } | null> {
  if (!hasRealEmail(user.email)) {
    return { status: 400, error: 'Your account has no email address. Sign in with Google or email to request organiser access.' };
  }
  const existing = profiles.get(user.id);
  const parsed = validateProfileInput({
    name: input.name ?? existing?.name ?? user.name,
    phone: input.phone,
    duprId: input.duprId,
  });
  if (!parsed.ok) return { status: 400, error: parsed.error };
  if (!parsed.value.phone) return { status: 400, error: 'Phone number is required to request organiser access' };
  if (!parsed.value.duprId) return { status: 400, error: 'DUPR ID is required to request organiser access' };
  if (profiles.findOtherByDuprId(parsed.value.duprId, user.id)) {
    return { status: 409, error: 'This DUPR ID is already on another player profile' };
  }
  const status = access.status(user.id);
  if (status === 'APPROVED') return { status: 409, error: 'You are already an organiser' };

  const profile = await profiles.save(user.id, user.email, parsed.value);
  await SignupStore.getInstance().updateUserEntries(user.id, {
    name: profile.name, phone: profile.phone, duprId: profile.duprId || null,
  });
  if (status !== 'PENDING') await access.request(user.id);
  return null;
}

// ---------------------------------------------------------------------------
// The signed-in player's own request, mounted under /me/organizer
// ---------------------------------------------------------------------------

export const myOrganizerRoutes = Router();

myOrganizerRoutes.get('/', authenticate, (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  res.json({ canOrganize: user.canOrganize, ...accessView(access.get(user.id)) });
});

// POST /me/organizer/request { phone, duprId, name? }
myOrganizerRoutes.post('/request', authenticate, async (req, res) => {
  try {
    const user = (req as AuthenticatedRequest).user as AuthUser;
    if (user.impersonator) {
      return res.status(403).json({ error: 'Cannot request organiser access while acting as another user' });
    }
    const failed = await submitOrganizerRequest(user, req.body || {});
    if (failed) return res.status(failed.status).json({ error: failed.error });
    res.json({ canOrganize: false, ...accessView(access.get(user.id)) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// Super users review requests, mounted under /admin/organizers
// ---------------------------------------------------------------------------

export const organizerAdminRoutes = Router();

const STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;

// GET /admin/organizers?status=PENDING - requests with what's needed to verify them
organizerAdminRoutes.get('/', authenticate, requireSuperUser, async (req, res) => {
  try {
    const status = STATUSES.includes(req.query.status as any) ? (req.query.status as typeof STATUSES[number]) : 'PENDING';
    const users = await db.client.execute('SELECT id, name, email, provider FROM users');
    const byId = new Map((users.rows as any[]).map(u => [u.id as string, u]));
    const all = access.list();
    const counts = Object.fromEntries(STATUSES.map(s => [s, all.filter(a => a.status === s).length]));
    const items = all
      .filter(a => a.status === status)
      .sort((a, b) => (b.decidedAt || b.requestedAt).localeCompare(a.decidedAt || a.requestedAt))
      .map(a => {
        const u = byId.get(a.userId);
        const p: PlayerProfile | undefined = profiles.get(a.userId);
        return {
          userId: a.userId,
          name: p?.name || u?.name || 'Unknown',
          accountName: u?.name || '',
          email: u?.email || '',
          provider: u?.provider || '',
          phone: p?.phone || '',
          duprId: p?.duprId || '',
          events: db.getEventsByOwner(a.userId).length,
          ...accessView(a),
          decidedBy: a.decidedBy,
        };
      });
    res.json({ counts, requests: items });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /admin/organizers/:userId/decision { status: 'APPROVED' | 'REJECTED', note? }
// REJECTED on an approved organiser revokes their access (their events stay theirs).
organizerAdminRoutes.post('/:userId/decision', authenticate, requireSuperUser, async (req, res) => {
  try {
    const { status, note } = req.body || {};
    if (status !== 'APPROVED' && status !== 'REJECTED') {
      return res.status(400).json({ error: 'status must be APPROVED or REJECTED' });
    }
    const userId = String(req.params.userId);
    if (!access.get(userId)) return res.status(404).json({ error: 'No organiser request from this user' });
    const superUser = (req as AuthenticatedRequest).user!;
    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : null;
    const a = await access.decide(userId, status, `${superUser.name} <${superUser.email}>`, cleanNote);
    console.log(`[organizer] ${superUser.email} set ${userId} to ${status}`);
    res.json(accessView(a));
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});
