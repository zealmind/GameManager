import { Router } from 'express';
import { Database } from '../storage/Database';
import { SignupStore } from '../storage/SignupStore';
import { getBearerToken, resolveAuthUser, type AuthUser, type ShareAccess } from '../middleware/auth';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import type { PlayerProfile } from '../models/PlayerProfile';
import { withEventAccess, loadEvent } from '../middleware/eventAccess';
import { normalizeCity, type Event } from '../models/Event';
import {
  SIGNUP_PAYMENT_STATUSES,
  isVerified,
  maskPhone,
  needsPaymentCheck,
  validateEntryInput,
  validateSheetInput,
  validateVerificationInput,
  type EntryInput,
  type SignupEntry,
  type SignupSheet,
} from '../models/SignupSheet';
import { normalizeDuprId } from '../utils/dupr';

const db = Database.getInstance();
const store = SignupStore.getInstance();
const profiles = PlayerProfileStore.getInstance();

const FORMAT_LABELS: Record<string, string> = {
  ROTATING_DOUBLES: 'Rotating Doubles',
  FIXED_PARTNER_DOUBLES: 'Fixed Partner Doubles',
  SINGLES_ROUND_ROBIN: 'Singles Round Robin',
  KING_OF_COURTS: 'King of the Courts',
};

const DUPR_REQUIRED_ERROR = 'This is a DUPR game — enter your DUPR ID to enrol';

function isOwnerOrModerator(event: any, req: any): boolean {
  const user = req.user as { id: string } | undefined;
  const shareAccess = req.shareAccess as ShareAccess | undefined;
  if (user && event.ownerId === user.id) return true;
  if (shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator') return true;
  return false;
}

/** Sheet fields safe to show anyone with the link (QR served separately). */
function publicSheet(sheet: SignupSheet, event: Event | undefined) {
  // Payment details are only shown while signups are open — once closed nobody can enrol or mark paid.
  const open = isAcceptingSignups(sheet, event);
  return {
    token: sheet.token,
    title: sheet.title,
    date: sheet.date,
    time: sheet.time,
    endTime: sheet.endTime,
    venue: sheet.venue,
    city: sheet.city,
    // Always the event's current format; the stored copy only covers a deleted event.
    format: (event && FORMAT_LABELS[event.format]) || sheet.format,
    details: sheet.details,
    fee: sheet.fee,
    paymentInfo: open ? sheet.paymentInfo : '',
    hasPaymentQr: open && !!sheet.paymentQr,
    qrVersion: sheet.updatedAt,
    capacity: sheet.capacity,
    duprRequired: sheet.duprRequired,
    open,
    closedReason: closedReason(sheet, event),
    updatedAt: sheet.updatedAt,
  };
}

function isAcceptingSignups(sheet: SignupSheet, event: Event | undefined): boolean {
  return closedReason(sheet, event) === null;
}

function closedReason(sheet: SignupSheet, event: Event | undefined): string | null {
  if (!event || event.isEnded()) return 'This event has ended.';
  if (!sheet.open) return 'Signups are closed.';
  return null;
}

/** Bring players the organiser added on the event page onto the sheet. */
async function syncPlayers(event: Event | undefined): Promise<void> {
  if (!event) return;
  const players = Array.from(event.players.values())
    .filter(p => event.registrations.get(p.id)?.status !== 'RETIRED')
    .map(p => ({ id: p.id, name: p.name }));
  await store.syncEventPlayers(event.id, players);
}

function ownerEntry(e: SignupEntry & { waitlisted: boolean }) {
  const profile = e.userId ? profiles.get(e.userId) : undefined;
  return {
    id: e.id,
    name: e.name,
    phone: e.phone,
    // Enrolled with a player profile: reachable by email, and DUPR ID for matching players.
    signedIn: !!e.userId,
    email: profile?.email || null,
    // Given on enrolment (or from the profile); for organiser rows, the event player's.
    duprId: e.duprId || (e.playerId ? normalizeDuprId(db.getPlayer(e.playerId)?.duprId) : '') || null,
    addedByOrganizer: e.source === 'ORGANIZER',
    paymentStatus: e.paymentStatus,
    utr: e.utr,
    approved: e.approved,
    paymentVerified: !needsPaymentCheck(e),
    verified: isVerified(e),
    waitlisted: e.waitlisted,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

async function ownerView(event: Event) {
  await syncPlayers(event);
  const sheet = store.getSheet(event.id);
  if (!sheet) return { sheet: null, entries: [] };
  const registeredNames = new Set(
    Array.from(event.players.values()).map(p => p.name.trim().toLowerCase()));
  return {
    sheet: {
      ...publicSheet(sheet, event),
      // The organiser always sees the payment details, even while closed.
      paymentInfo: sheet.paymentInfo,
      hasPaymentQr: !!sheet.paymentQr,
      openSetting: sheet.open,
    },
    entries: store.listEntries(event.id).map(e => ({
      ...ownerEntry(e),
      inEvent: registeredNames.has(e.name.toLowerCase()),
    })),
  };
}

function sendError(res: any, result: { error: string; status?: number }) {
  return res.status(result.status ?? 400).json({ error: result.error });
}

// ---------------------------------------------------------------------------
// Owner / moderator routes, mounted under /events
// ---------------------------------------------------------------------------

const router = Router();
const guards = [withEventAccess as any, loadEvent as any];

function ownerAction(handler: (event: Event, req: any, res: any) => Promise<any>) {
  return async (req: any, res: any) => {
    try {
      const event = req.event as Event;
      if (!isOwnerOrModerator(event, req)) return res.status(403).json({ error: 'Forbidden' });
      await handler(event, req, res);
    } catch (err) {
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

// GET /events/:eventId/signup - sheet with full enrolment details (or sheet: null)
router.get('/:eventId/signup', ...guards, ownerAction(async (event, _req, res) => {
  res.json(await ownerView(event));
}));

// PUT /events/:eventId/signup - create the sheet or update its fields
router.put('/:eventId/signup', ...guards, ownerAction(async (event, req, res) => {
  const parsed = validateSheetInput(req.body);
  if (!parsed.ok) return sendError(res, parsed);
  await store.upsertSheet(event.id, parsed.value, {
    title: event.name,
    format: FORMAT_LABELS[event.format] || '',
    city: event.city || '',
  });
  // The sheet is where the organiser fills in where it is played; keep the
  // event's city (used by the leaderboard) in step with it.
  if (parsed.value.city !== undefined) {
    const city = normalizeCity(parsed.value.city);
    const next = city === 'invalid' ? event.city : city;
    if (next !== event.city) {
      event.city = next;
      await db.persistEvent(event.id);
    }
  }
  res.json(await ownerView(event));
}));

// DELETE /events/:eventId/signup - remove the sheet and all enrolments
router.delete('/:eventId/signup', ...guards, ownerAction(async (event, _req, res) => {
  await store.deleteForEvent(event.id);
  res.json({ success: true });
}));

// POST /events/:eventId/signup/refresh-link - new link; the old one stops working
router.post('/:eventId/signup/refresh-link', ...guards, ownerAction(async (event, _req, res) => {
  const sheet = await store.refreshToken(event.id);
  if (!sheet) return res.status(404).json({ error: 'No signup sheet for this event' });
  res.json(await ownerView(event));
}));

// PATCH /events/:eventId/signup/entries/:entryId - organiser edits an enrolment,
// approves it ({ approved }) or confirms its payment ({ paymentVerified })
router.patch('/:eventId/signup/entries/:entryId', ...guards, ownerAction(async (event, req, res) => {
  const parsed = validateEntryInput(req.body, { partial: true, statuses: SIGNUP_PAYMENT_STATUSES });
  if (!parsed.ok) return sendError(res, parsed);
  const verification = validateVerificationInput(req.body);
  if (!verification.ok) return sendError(res, verification);
  const result = await store.updateEntry(event.id, req.params.entryId,
    { ...parsed.value, ...verification.value }, 'ORGANIZER');
  if (!result.ok) return sendError(res, result);
  res.json(await ownerView(event));
}));

// POST /events/:eventId/signup/approve-all - approve every enrolment waiting for approval
// (payments are still confirmed one by one, against each transaction ID)
router.post('/:eventId/signup/approve-all', ...guards, ownerAction(async (event, _req, res) => {
  const approved = await store.approveAll(event.id);
  res.json({ approved, ...(await ownerView(event)) });
}));

// DELETE /events/:eventId/signup/entries/:entryId - organiser removes an enrolment
router.delete('/:eventId/signup/entries/:entryId', ...guards, ownerAction(async (event, req, res) => {
  if (store.getEntry(event.id, req.params.entryId)?.source === 'ORGANIZER') {
    return res.status(400).json({ error: 'This player was added on the event page — remove them there' });
  }
  const removed = await store.removeEntry(event.id, req.params.entryId);
  if (!removed) return res.status(404).json({ error: 'Enrolment not found' });
  res.json(await ownerView(event));
}));

// POST /events/:eventId/signup/import - add enrolled (non-waitlisted) people as event players
router.post('/:eventId/signup/import', ...guards, ownerAction(async (event, req, res) => {
  const userId = req.user?.id as string | undefined;
  const ownerId = (event as any).ownerId as string | undefined;
  if (!userId || userId !== ownerId) {
    return res.status(403).json({ error: 'Only the event owner can add enrolments as players' });
  }
  if (event.isFixedPartnerDoubles()) {
    return res.status(400).json({ error: 'Fixed partner events need teams — add them from the Players tab' });
  }
  if (event.isEnded()) {
    return res.status(400).json({ error: 'The event has ended' });
  }
  if (event.isKingOfCourts() && event.isStarted()) {
    return res.status(400).json({ error: 'Players cannot be added after a King of the Courts event has started' });
  }
  const includeWaitlist = req.body?.includeWaitlist === true;
  const candidates = store.listEntries(event.id).filter(e => includeWaitlist || !e.waitlisted);
  const ownPlayers = db.getPlayersByOwner(userId);
  const registeredNames = new Set(
    Array.from(event.players.values()).map(p => p.name.trim().toLowerCase()));
  const added: string[] = [];
  // Not yet approved, or paid but not confirmed: left for the organiser to verify first.
  const unverified: string[] = [];
  for (const entry of candidates) {
    if (!isVerified(entry)) {
      if (!registeredNames.has(entry.name.toLowerCase())) unverified.push(entry.name);
      continue;
    }
    const key = entry.name.toLowerCase();
    const duprId = entry.duprId || '';
    // DUPR ID first (names vary: "Raj" vs "Raja K"), then name.
    const ownMatch = (duprId ? ownPlayers.find(p => normalizeDuprId(p.duprId) === duprId) : undefined)
      ?? ownPlayers.find(p => p.name.trim().toLowerCase() === key);
    if (entry.userId) {
      // Enrolled while signed in: add the person's own (account) player, not an organiser copy —
      // unless an earlier import already added them as the organiser's player.
      if (ownMatch && event.getRegistration(ownMatch.id)) continue;
      const account = await db.ensureAccountPlayer(entry.userId, { name: entry.name });
      if (event.getRegistration(account.id)) continue;
      event.addPlayer(account);
      added.push(account.name);
      continue;
    }
    let player = ownMatch;
    if (player && duprId && !player.duprId) {
      // Fill in a DUPR ID the organiser did not have yet.
      try { player = (await db.updatePlayer(player.id, { duprId })) ?? player; } catch { /* keep the player as is */ }
    }
    if (!player) {
      try {
        player = await db.createPlayer(entry.name, userId, duprId || undefined, { phone: entry.phone });
      } catch {
        // DUPR ID clash: add without it
        player = await db.createPlayer(entry.name, userId, undefined, { phone: entry.phone });
      }
      ownPlayers.push(player);
    }
    if (event.getRegistration(player.id)) continue;
    event.addPlayer(player);
    added.push(player.name);
  }
  if (added.length > 0) await db.persistEvent(event.id);
  res.json({ added, unverified, ...(await ownerView(event)) });
}));

export default router;

// ---------------------------------------------------------------------------
// Public routes, mounted under /public/signups (no login; the token is the access)
// ---------------------------------------------------------------------------

export const publicSignupRoutes = Router();

/** Parse "X-Edit-Keys: id:key,id:key" into a map. */
function parseEditKeys(header: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (typeof header !== 'string') return map;
  for (const part of header.split(',').slice(0, 50)) {
    const idx = part.indexOf(':');
    if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return map;
}

/** Signed-in player on a public page, or null. Never rejects: a bad token just means a guest. */
async function signedInPlayer(req: any): Promise<AuthUser | null> {
  const token = getBearerToken(req);
  if (!token) return null;
  const user = await resolveAuthUser(token);
  // A super user acting as someone must not enrol or withdraw in their name.
  return user && !user.impersonator ? user : null;
}

/** Made from this device (edit key) or by this signed-in player (any device). */
function ownsEntry(entry: SignupEntry, editKey: string | undefined, user: AuthUser | null): boolean {
  return store.canEdit(entry, editKey) || (!!user && entry.userId === user.id);
}

async function publicView(sheet: SignupSheet, editKeys: Map<string, string>, user: AuthUser | null) {
  const event = db.getEvent(sheet.eventId);
  await syncPlayers(event);
  const profile = user ? profiles.get(user.id) : undefined;
  const entries = store.listEntries(sheet.eventId).map(e => {
    const mine = ownsEntry(e, editKeys.get(e.id), user);
    return {
      id: e.id,
      name: e.name,
      phone: mine ? e.phone : maskPhone(e.phone),
      paymentStatus: e.paymentStatus,
      // Transaction IDs are between the payer and the organiser.
      utr: mine ? e.utr : null,
      duprId: mine ? e.duprId : null,
      approved: e.approved,
      paymentVerified: !needsPaymentCheck(e),
      waitlisted: e.waitlisted,
      addedByOrganizer: e.source === 'ORGANIZER',
      createdAt: e.createdAt,
      mine,
    };
  });
  return {
    sheet: publicSheet(sheet, event),
    entries,
    me: user
      ? {
        signedIn: true,
        email: user.email,
        profile: profile
          ? { name: profile.name, phone: profile.phone, duprId: profile.duprId }
          : { name: user.name, phone: '', duprId: '' },
        enrolledEntryId: store.findEntryByUser(sheet.eventId, user.id)?.id ?? null,
      }
      : { signedIn: false },
  };
}

function publicAction(handler: (sheet: SignupSheet, req: any, res: any, user: AuthUser | null) => Promise<any>) {
  return async (req: any, res: any) => {
    try {
      const sheet = store.getSheetByToken(String(req.params.token));
      if (!sheet) return res.status(404).json({ error: 'This signup link is invalid or has been replaced' });
      await handler(sheet, req, res, await signedInPlayer(req));
    } catch (err) {
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

function requireOpen(sheet: SignupSheet, res: any): boolean {
  const reason = closedReason(sheet, db.getEvent(sheet.eventId));
  if (reason) {
    res.status(403).json({ error: reason });
    return false;
  }
  return true;
}

// GET /public/signups/:token - event details + who has enrolled
publicSignupRoutes.get('/:token', publicAction(async (sheet, req, res, user) => {
  res.set('Cache-Control', 'no-store');
  res.json(await publicView(sheet, parseEditKeys(req.headers['x-edit-keys']), user));
}));

// GET /public/signups/:token/qr - payment QR image
publicSignupRoutes.get('/:token/qr', publicAction(async (sheet, _req, res) => {
  const match = sheet.paymentQr?.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  // Still served while closed: the organiser's form previews it from here.
  if (!match) return res.status(404).json({ error: 'No payment QR code' });
  res.set('Content-Type', match[1]);
  res.set('Cache-Control', 'public, max-age=300');
  res.send(Buffer.from(match[2], 'base64'));
}));

// POST /public/signups/:token/entries - enrol { name, phone, paymentStatus }
publicSignupRoutes.post('/:token/entries', publicAction(async (sheet, req, res, user) => {
  // Signed-in players enrol only themselves, through /entries/me.
  if (user) {
    return res.status(403).json({ error: 'You are signed in — use Enrol me to enrol yourself' });
  }
  if (!requireOpen(sheet, res)) return;
  const parsed = validateEntryInput(req.body);
  if (!parsed.ok) return sendError(res, parsed);
  if (sheet.duprRequired && !parsed.value.duprId) {
    return res.status(400).json({ error: DUPR_REQUIRED_ERROR });
  }
  const result = await store.addEntry(sheet.eventId, {
    ...parsed.value,
    duprId: parsed.value.duprId ?? null,
  } as Required<EntryInput>);
  if (!result.ok) return sendError(res, result);
  const { entry, editKey } = result.value;
  const keys = parseEditKeys(req.headers['x-edit-keys']);
  keys.set(entry.id, editKey);
  res.status(201).json({ entryId: entry.id, editKey, ...(await publicView(sheet, keys, user)) });
}));

/**
 * A row on this sheet that is already this player, so Enrol me replaces it instead of
 * adding a second one:
 *  - a player the organiser added on the event page with the profile's DUPR ID, or
 *  - a guest enrolment with the profile's phone number, made from this device or under
 *    the same name (phone numbers aren't verified, so the phone alone is not enough).
 */
function findOwnEarlierRow(sheet: SignupSheet, profile: PlayerProfile, editKeys: Map<string, string>): SignupEntry | undefined {
  const entries = store.listEntries(sheet.eventId);
  const dupr = normalizeDuprId(profile.duprId);
  const byDupr = dupr
    ? entries.find(e => e.source === 'ORGANIZER' && !!e.playerId
      && normalizeDuprId(db.getPlayer(e.playerId)?.duprId) === dupr)
    : undefined;
  if (byDupr) return byDupr;
  if (!profile.phone) return undefined;
  const nameKey = profile.name.toLowerCase();
  return entries.find(e => e.source === 'SIGNUP' && !e.userId && e.phone === profile.phone
    && (e.name.toLowerCase() === nameKey || store.canEdit(e, editKeys.get(e.id))));
}

// POST /public/signups/:token/entries/me - signed-in player enrols with their profile { paymentStatus, utr? }
publicSignupRoutes.post('/:token/entries/me', publicAction(async (sheet, req, res, user) => {
  if (!user) return res.status(401).json({ error: 'Sign in to enrol with your player profile' });
  if (!requireOpen(sheet, res)) return;
  // Every account is a player: without saved details, the account name is used.
  const profile = profiles.get(user.id)
    ?? await profiles.save(user.id, user.email, { name: user.name, phone: '', duprId: '' });
  if (sheet.duprRequired && !profile.duprId) {
    return res.status(400).json({ error: 'This is a DUPR game — add your DUPR ID to your player profile to enrol' });
  }
  const parsed = validateEntryInput({ paymentStatus: req.body?.paymentStatus, utr: req.body?.utr }, { partial: true });
  if (!parsed.ok) return sendError(res, parsed);
  const editKeys = parseEditKeys(req.headers['x-edit-keys']);
  const result = await store.addEntry(sheet.eventId, {
    name: profile.name,
    phone: profile.phone,
    paymentStatus: parsed.value.paymentStatus ?? 'UNPAID',
    utr: parsed.value.utr ?? null,
    duprId: profile.duprId || null,
  }, { userId: user.id, takeOverId: findOwnEarlierRow(sheet, profile, editKeys)?.id });
  if (!result.ok) return sendError(res, result);
  const view = await publicView(sheet, editKeys, user);
  res.status(201).json({ entryId: result.value.entry.id, ...view });
}));

// PATCH /public/signups/:token/entries/:entryId - edit own enrolment (X-Edit-Key or signed in)
publicSignupRoutes.patch('/:token/entries/:entryId', publicAction(async (sheet, req, res, user) => {
  const entry = store.getEntry(sheet.eventId, req.params.entryId);
  if (!entry) return res.status(404).json({ error: 'Enrolment not found' });
  if (!ownsEntry(entry, req.headers['x-edit-key'] as string | undefined, user)) {
    return res.status(403).json({ error: 'You can only change enrolments made from this device' });
  }
  if (!requireOpen(sheet, res)) return;
  const parsed = validateEntryInput(req.body, {
    partial: true, statuses: SIGNUP_PAYMENT_STATUSES, phoneOptional: !!entry.userId,
  });
  if (!parsed.ok) return sendError(res, parsed);
  // A signed-in player's DUPR ID comes from their profile, not from this form.
  if (entry.userId) delete parsed.value.duprId;
  else if (sheet.duprRequired && parsed.value.duprId !== undefined && !parsed.value.duprId) {
    return res.status(400).json({ error: DUPR_REQUIRED_ERROR });
  }
  // Pay at venue is the organiser's call: it can be kept, not chosen.
  if (parsed.value.paymentStatus === 'PAY_AT_VENUE' && entry.paymentStatus !== 'PAY_AT_VENUE') {
    return res.status(400).json({ error: 'Only the organiser can set Pay at venue' });
  }
  const result = await store.updateEntry(sheet.eventId, entry.id, parsed.value, 'ENTRANT');
  if (!result.ok) return sendError(res, result);
  res.json(await publicView(sheet, parseEditKeys(req.headers['x-edit-keys']), user));
}));

// DELETE /public/signups/:token/entries/:entryId - withdraw own enrolment (X-Edit-Key or signed in)
publicSignupRoutes.delete('/:token/entries/:entryId', publicAction(async (sheet, req, res, user) => {
  const entry = store.getEntry(sheet.eventId, req.params.entryId);
  if (!entry) return res.status(404).json({ error: 'Enrolment not found' });
  if (!ownsEntry(entry, req.headers['x-edit-key'] as string | undefined, user)) {
    return res.status(403).json({ error: 'You can only change enrolments made from this device' });
  }
  if (!requireOpen(sheet, res)) return;
  await store.removeEntry(sheet.eventId, entry.id);
  res.json(await publicView(sheet, parseEditKeys(req.headers['x-edit-keys']), user));
}));
