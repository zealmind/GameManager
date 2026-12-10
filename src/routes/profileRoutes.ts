import { Router } from 'express';
import { authenticate, type AuthUser } from '../middleware/auth';
import { validateProfileInput, type PlayerProfile } from '../models/PlayerProfile';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import { SignupStore } from '../storage/SignupStore';
import { needsPaymentCheck } from '../models/SignupSheet';
import { Database } from '../storage/Database';

const profiles = PlayerProfileStore.getInstance();

function view(user: AuthUser, profile: PlayerProfile | undefined) {
  return {
    email: user.email,
    // Prefills the name on a first visit.
    accountName: user.name,
    profile: profile ? { name: profile.name, phone: profile.phone, duprId: profile.duprId } : null,
  };
}

/** The signed-in player's own profile, mounted under /me/profile. */
const router = Router();

router.get('/', authenticate, (req, res) => {
  const user = (req as any).user as AuthUser;
  res.json(view(user, profiles.get(user.id)));
});

router.put('/', authenticate, async (req, res) => {
  try {
    const user = (req as any).user as AuthUser;
    if (user.impersonator) {
      return res.status(403).json({ error: 'Profiles cannot be changed while acting as another user' });
    }
    const parsed = validateProfileInput(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    // A DUPR ID identifies one player: it can belong to only one profile.
    if (profiles.findOtherByDuprId(parsed.value.duprId, user.id)) {
      return res.status(409).json({
        error: 'This DUPR ID is already on another player profile. Check the ID, or sign in with the account that has it.',
      });
    }
    const signups = SignupStore.getInstance();
    if (!parsed.value.duprId) {
      const dupr = signups.duprSheetsOfUser(user.id).find(s => s.open);
      if (dupr) {
        return res.status(409).json({
          error: `You're enrolled in "${dupr.title}", a DUPR game — keep your DUPR ID, or withdraw from it first.`,
        });
      }
    }
    const profile = await profiles.save(user.id, user.email, parsed.value);
    await signups.updateUserEntries(user.id, { name: profile.name, phone: profile.phone, duprId: profile.duprId || null });
    res.json(view(user, profile));
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /me/profile/enrolments - signup sheets this player enrolled on, upcoming first
router.get('/enrolments', authenticate, (req, res) => {
  const user = (req as any).user as AuthUser;
  const db = Database.getInstance();
  const today = new Date().toISOString().slice(0, 10);
  const store = SignupStore.getInstance();
  const enrolments: Array<{
    token: string | null; title: string; date: string | null; time: string | null; venue: string | null; city: string | null;
    paymentStatus: string | null; waitlisted: boolean; ended: boolean; addedByOrganizer: boolean;
    approved: boolean; paymentVerified: boolean;
  }> = store.listUserEntries(user.id).map(({ sheet, entry }) => {
    const event = db.getEvent(sheet.eventId);
    return {
      token: sheet.token,
      title: sheet.title,
      date: sheet.date || null,
      time: sheet.time || null,
      venue: sheet.venue || null,
      city: sheet.city || null,
      paymentStatus: entry.paymentStatus,
      waitlisted: entry.waitlisted,
      ended: !event || event.isEnded() || (!!sheet.date && sheet.date < today),
      addedByOrganizer: false,
      approved: entry.approved,
      paymentVerified: !needsPaymentCheck(entry),
    };
  });
  // Events an organiser put this person in (as their own player, or a player linked to them)
  // without them enrolling through the signup link.
  const seen = new Set(store.listUserEntries(user.id).map(({ sheet }) => sheet.eventId));
  for (const p of db.getPlayersOfUser(user.id)) {
    for (const event of db.eventsWithPlayer(p.id)) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      const sheet = store.getSheet(event.id);
      enrolments.push({
        token: sheet?.token ?? null,
        title: sheet?.title || event.name,
        date: sheet?.date || null,
        time: sheet?.time || null,
        venue: sheet?.venue || null,
        city: sheet?.city || (event as any).city || null,
        paymentStatus: null,
        waitlisted: false,
        ended: event.isEnded() || (!!sheet?.date && sheet.date < today),
        addedByOrganizer: true,
        approved: true,
        paymentVerified: true,
      });
    }
  }
  // Upcoming soonest first, then past events newest first; undated ones in between.
  enrolments.sort((a, b) => {
    if (a.ended !== b.ended) return a.ended ? 1 : -1;
    if (!a.date || !b.date) return a.date ? -1 : b.date ? 1 : 0;
    return a.ended ? b.date.localeCompare(a.date!) : a.date.localeCompare(b.date!);
  });
  res.json({ enrolments });
});

const FORMAT_LABELS: Record<string, string> = {
  ROTATING_DOUBLES: 'Rotating Doubles',
  FIXED_PARTNER_DOUBLES: 'Fixed Partner Doubles',
  SINGLES_ROUND_ROBIN: 'Singles Round Robin',
  KING_OF_COURTS: 'King of the Courts',
};

// GET /me/profile/upcoming - events open for signup that this player hasn't joined, soonest first
router.get('/upcoming', authenticate, (req, res) => {
  const user = (req as any).user as AuthUser;
  const db = Database.getInstance();
  const store = SignupStore.getInstance();
  const today = new Date().toISOString().slice(0, 10);
  const events = store.listSheets()
    .filter(sheet => {
      const event = db.getEvent(sheet.eventId);
      return sheet.open && !!event && !event.isEnded() && (!sheet.date || sheet.date >= today)
        && !store.findEntryByUser(sheet.eventId, user.id);
    })
    .map(sheet => {
      const event = db.getEvent(sheet.eventId)!;
      const enrolled = store.listEntries(sheet.eventId).filter(e => !e.waitlisted).length;
      return {
        token: sheet.token,
        title: sheet.title,
        date: sheet.date,
        time: sheet.time,
        endTime: sheet.endTime,
        venue: sheet.venue,
        city: sheet.city,
        format: FORMAT_LABELS[event.format] || sheet.format,
        fee: sheet.fee,
        duprRequired: sheet.duprRequired,
        spotsLeft: sheet.capacity == null ? null : Math.max(0, sheet.capacity - enrolled),
      };
    })
    // Dated events soonest first; undated ones after them.
    .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || (a.time || '').localeCompare(b.time || ''))
    .slice(0, 50);
  res.json({ events });
});

export default router;
