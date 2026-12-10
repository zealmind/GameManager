import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Database } from '../storage/Database';
import { SignupStore } from '../storage/SignupStore';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import { validateProfileInput } from '../models/PlayerProfile';
import { signJwt } from '../middleware/auth';
import { maskPhone, normalizePhone, validateEntryInput, validateSheetInput } from '../models/SignupSheet';
import app from '../server';

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('Signup sheet validation', () => {
  it('normalises and masks phone numbers', () => {
    expect(normalizePhone(' +91 98765-43210 ')).toBe('+919876543210');
    expect(maskPhone('+919876543210')).toBe('•••• 210');
  });

  it('validates enrolment input', () => {
    expect(validateEntryInput({ name: '  Asha  ', phone: '98765 43210' })).toEqual({
      ok: true, value: { name: 'Asha', phone: '9876543210', paymentStatus: 'UNPAID' },
    });
    expect(validateEntryInput({ name: '', phone: '9876543210' }).ok).toBe(false);
    expect(validateEntryInput({ name: 'A', phone: '123' }).ok).toBe(false);
    expect(validateEntryInput({ name: 'A', phone: '9876543210', paymentStatus: 'MAYBE' }).ok).toBe(false);
    expect(validateEntryInput({ paymentStatus: 'PAID' }, { partial: true })).toEqual({ ok: true, value: { paymentStatus: 'PAID' } });
  });

  it('validates sheet input', () => {
    expect(validateSheetInput({ date: '2026-12-20', time: '18:30', capacity: '16' })).toEqual({
      ok: true, value: { date: '2026-12-20', time: '18:30', capacity: 16 },
    });
    expect(validateSheetInput({ date: '20/12/2026' }).ok).toBe(false);
    expect(validateSheetInput({ time: '25:00' }).ok).toBe(false);
    expect(validateSheetInput({ capacity: 0 }).ok).toBe(false);
    expect(validateSheetInput({ title: '   ' }).ok).toBe(false);
    expect(validateSheetInput({ paymentQr: 'data:text/html;base64,AAAA' }).ok).toBe(false);
    expect(validateSheetInput({ paymentQr: PNG_1PX }).ok).toBe(true);
  });

  it('validates end time, venue and city', () => {
    expect(validateSheetInput({ time: '18:30', endTime: '20:30', venue: ' Smash  Arena ', city: 'Bengaluru' })).toEqual({
      ok: true, value: { time: '18:30', endTime: '20:30', venue: 'Smash Arena', city: 'Bengaluru' },
    });
    expect(validateSheetInput({ time: '18:30', endTime: '18:00' }).ok).toBe(false);
    expect(validateSheetInput({ endTime: '24:10' }).ok).toBe(false);
    expect(validateSheetInput({ city: 'x'.repeat(61) }).ok).toBe(false);
  });

  it('validates a player profile', () => {
    expect(validateProfileInput({ name: ' Raja  K ', phone: '', duprId: ' abc 123 ' })).toEqual({
      ok: true, value: { name: 'Raja K', phone: '', duprId: 'ABC123' },
    });
    expect(validateProfileInput({ name: 'Raja', phone: '+91 98765 43210' })).toEqual({
      ok: true, value: { name: 'Raja', phone: '+919876543210', duprId: '' },
    });
    expect(validateProfileInput({ name: '' }).ok).toBe(false);
    expect(validateProfileInput({ name: 'Raja', phone: '123' }).ok).toBe(false);
    expect(validateProfileInput({ name: 'Raja', duprId: 'ab' }).ok).toBe(false);
  });

  it('accepts only a valid UPI ID, or nothing', () => {
    expect(validateSheetInput({ paymentInfo: ' asha.k@okhdfcbank ' })).toEqual({ ok: true, value: { paymentInfo: 'asha.k@okhdfcbank' } });
    expect(validateSheetInput({ paymentInfo: '9876543210@ybl' }).ok).toBe(true);
    expect(validateSheetInput({ paymentInfo: '' })).toEqual({ ok: true, value: { paymentInfo: '' } });
    expect(validateSheetInput({ paymentInfo: 'Pay at the desk' }).ok).toBe(false);
    expect(validateSheetInput({ paymentInfo: 'asha@gmail.com' }).ok).toBe(false);
    expect(validateSheetInput({ paymentInfo: '@okaxis' }).ok).toBe(false);
  });

  it('accepts an optional UPI transaction ID', () => {
    expect(validateEntryInput({ paymentStatus: 'PAID', utr: ' 4123 4567 8901 ' }, { partial: true }))
      .toEqual({ ok: true, value: { paymentStatus: 'PAID', utr: '412345678901' } });
    expect(validateEntryInput({ paymentStatus: 'PAID', utr: '' }, { partial: true }))
      .toEqual({ ok: true, value: { paymentStatus: 'PAID', utr: null } });
    expect(validateEntryInput({ utr: 'abc' }, { partial: true }).ok).toBe(false);
  });
});

describe('Signup sheet API', () => {
  let server: Server;
  let base: string;
  let db: Database;
  let ownerToken: string;
  let ownerId: string;
  let eventId: string;

  beforeAll(async () => {
    db = Database.getInstance();
    await db.init();
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(async () => {
    await db.clear();
    SignupStore.getInstance().reset();
    PlayerProfileStore.getInstance().reset();
    ownerId = (await db.createUser(`owner-${Date.now()}@test.local`, 'Owner', 'local')).id;
    ownerToken = signJwt(ownerId);
    const event = await db.createEvent('Saturday Social', 6, 3, ownerId);
    eventId = event.id;
  });

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: any = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    return { status: res.status, json, res };
  }
  const anonymous = {};
  const owner = () => ({ Authorization: `Bearer ${ownerToken}` });

  async function createSheet(extra: Record<string, unknown> = {}) {
    const r = await call('PUT', `/events/${eventId}/signup`, { date: '2026-12-20', time: '18:30', ...extra }, owner());
    expect(r.status).toBe(200);
    return r.json.sheet.token as string;
  }

  /** The organiser approves every enrolment and confirms every self-reported payment. */
  async function verifyAll() {
    await call('POST', `/events/${eventId}/signup/approve-all`, undefined, owner());
    const { json } = await call('GET', `/events/${eventId}/signup`, undefined, owner());
    for (const e of json.entries.filter((x: any) => !x.paymentVerified)) {
      await call('PATCH', `/events/${eventId}/signup/entries/${e.id}`, { paymentVerified: true }, owner());
    }
  }

  it('requires the owner to manage the sheet', async () => {
    expect((await call('PUT', `/events/${eventId}/signup`, {}, anonymous)).status).toBe(401);
    const r = await call('GET', `/events/${eventId}/signup`, undefined, owner());
    expect(r.json).toEqual({ sheet: null, entries: [] });
  });

  it('creates a sheet with defaults from the event', async () => {
    const r = await call('PUT', `/events/${eventId}/signup`, { fee: '₹200', paymentQr: PNG_1PX }, owner());
    expect(r.status).toBe(200);
    expect(r.json.sheet).toMatchObject({
      title: 'Saturday Social', format: 'Rotating Doubles', fee: '₹200', hasPaymentQr: true, open: true,
      endTime: '', venue: '', city: '',
    });
    // Format always comes from the event; a value sent with the sheet is ignored.
    const saved = await call('PUT', `/events/${eventId}/signup`,
      { time: '18:30', endTime: '20:30', venue: 'Smash Arena', city: 'Pune', format: 'Something else' }, owner());
    expect(saved.json.sheet.format).toBe('Rotating Doubles');
    const pub = await call('GET', `/public/signups/${saved.json.sheet.token}`);
    expect(pub.json.sheet).toMatchObject({ time: '18:30', endTime: '20:30', venue: 'Smash Arena', city: 'Pune' });
    const qr = await call('GET', `/public/signups/${r.json.sheet.token}/qr`);
    expect(qr.status).toBe(200);
    expect(qr.res.headers.get('content-type')).toBe('image/png');
  });

  it('copies the sheet city onto the event (events are created without one)', async () => {
    expect(db.getEvent(eventId)!.city).toBeUndefined();
    await call('PUT', `/events/${eventId}/signup`, { city: '  Pune ' }, owner());
    expect(db.getEvent(eventId)!.city).toBe('Pune');
    // Updating other fields leaves the city alone; clearing it on the sheet clears it on the event.
    await call('PUT', `/events/${eventId}/signup`, { venue: 'Smash Arena' }, owner());
    expect(db.getEvent(eventId)!.city).toBe('Pune');
    await call('PUT', `/events/${eventId}/signup`, { city: '' }, owner());
    expect(db.getEvent(eventId)!.city).toBeUndefined();
  });

  it('lets people enrol, see others with masked phones, and edit only their own entry', async () => {
    const token = await createSheet();

    const a = await call('POST', `/public/signups/${token}/entries`, { name: 'Asha', phone: '98765 43210', paymentStatus: 'PAID' });
    expect(a.status).toBe(201);
    expect(a.json.entries).toEqual([expect.objectContaining({ name: 'Asha', phone: '9876543210', mine: true, paymentStatus: 'PAID' })]);
    const aKey = a.json.editKey as string;
    const aId = a.json.entryId as string;

    const b = await call('POST', `/public/signups/${token}/entries`, { name: 'Ben', phone: '9123456789' });
    expect(b.status).toBe(201);
    const bView = b.json.entries.find((e: any) => e.name === 'Asha');
    expect(bView).toMatchObject({ phone: '•••• 210', mine: false });

    // duplicate
    const dup = await call('POST', `/public/signups/${token}/entries`, { name: 'asha', phone: '9876543210' });
    expect(dup.status).toBe(409);

    // Ben's device cannot edit Asha
    const denied = await call('PATCH', `/public/signups/${token}/entries/${aId}`, { paymentStatus: 'UNPAID' }, { 'X-Edit-Key': b.json.editKey });
    expect(denied.status).toBe(403);

    const edited = await call('PATCH', `/public/signups/${token}/entries/${aId}`, { name: 'Asha K', paymentStatus: 'UNPAID' },
      { 'X-Edit-Key': aKey, 'X-Edit-Keys': `${aId}:${aKey}` });
    expect(edited.status).toBe(200);
    expect(edited.json.entries[0]).toMatchObject({ name: 'Asha K', paymentStatus: 'UNPAID', mine: true, waitlisted: true });

    const withdrawn = await call('DELETE', `/public/signups/${token}/entries/${aId}`, undefined, { 'X-Edit-Key': aKey });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.json.entries.map((e: any) => e.name)).toEqual(['Ben']);

    // organiser sees full phone numbers
    const ownerView = await call('GET', `/events/${eventId}/signup`, undefined, owner());
    expect(ownerView.json.entries[0]).toMatchObject({ name: 'Ben', phone: '9123456789' });
  });

  describe('player profiles', () => {
    let playerAuth: Record<string, string>;
    let otherAuth: Record<string, string>;

    beforeEach(async () => {
      const player = await db.createUser(`player-${Date.now()}@test.local`, 'Raja Google', 'google');
      playerAuth = { Authorization: `Bearer ${signJwt(player.id)}` };
      const other = await db.createUser(`other-${Date.now()}@test.local`, 'Other', 'google');
      otherAuth = { Authorization: `Bearer ${signJwt(other.id)}` };
    });

    it('lets a signed-in player keep a profile', async () => {
      expect((await call('GET', '/me/profile')).status).toBe(401);
      const first = await call('GET', '/me/profile', undefined, playerAuth);
      expect(first.json).toMatchObject({ accountName: 'Raja Google', profile: null });

      expect((await call('PUT', '/me/profile', { name: 'Raja', duprId: 'x' }, playerAuth)).status).toBe(400);
      const saved = await call('PUT', '/me/profile', { name: 'Raja', duprId: 'abc123' }, playerAuth);
      expect(saved.status).toBe(200);
      expect(saved.json.profile).toEqual({ name: 'Raja', phone: '', duprId: 'ABC123' });
    });

    it('enrols a signed-in player in one step, manageable from any device', async () => {
      const token = await createSheet();
      expect((await call('POST', `/public/signups/${token}/entries/me`, {})).status).toBe(401);
      // Every account is a player: before saving details, the account name is shown.
      expect((await call('GET', `/public/signups/${token}`, undefined, playerAuth)).json.me.profile)
        .toEqual({ name: 'Raja Google', phone: '', duprId: '' });

      await call('PUT', '/me/profile', { name: 'Raja', duprId: 'ABC123' }, playerAuth);
      const view = await call('GET', `/public/signups/${token}`, undefined, playerAuth);
      expect(view.json.me).toMatchObject({ signedIn: true, profile: { name: 'Raja' }, enrolledEntryId: null });

      const enrolled = await call('POST', `/public/signups/${token}/entries/me`, { paymentStatus: 'PAID' }, playerAuth);
      expect(enrolled.status).toBe(201);
      const id = enrolled.json.entryId as string;
      expect(enrolled.json.entries[0]).toMatchObject({ name: 'Raja', phone: '', paymentStatus: 'PAID', mine: true });
      expect(enrolled.json.me.enrolledEntryId).toBe(id);

      // Once per sheet, and no enrolling other people while signed in.
      expect((await call('POST', `/public/signups/${token}/entries/me`, {}, playerAuth)).status).toBe(409);
      expect((await call('POST', `/public/signups/${token}/entries`, { name: 'Friend', phone: '9000000009' }, playerAuth)).status).toBe(403);

      // No edit key needed: the sign-in is enough. Phone may stay empty.
      const edited = await call('PATCH', `/public/signups/${token}/entries/${id}`, { name: 'Raja', phone: '', paymentStatus: 'UNPAID' }, playerAuth);
      expect(edited.status).toBe(200);
      expect(edited.json.entries[0]).toMatchObject({ mine: true, paymentStatus: 'UNPAID' });

      // Someone else cannot touch it; guests see it as not theirs.
      expect((await call('PATCH', `/public/signups/${token}/entries/${id}`, { paymentStatus: 'PAID' }, otherAuth)).status).toBe(403);
      expect((await call('GET', `/public/signups/${token}`)).json.entries[0].mine).toBe(false);

      // Profile changes carry onto the enrolment.
      await call('PUT', '/me/profile', { name: 'Raja K', phone: '9876543210', duprId: 'ABC123' }, playerAuth);
      const owner1 = await call('GET', `/events/${eventId}/signup`, undefined, owner());
      expect(owner1.json.entries[0]).toMatchObject({
        name: 'Raja K', phone: '9876543210', signedIn: true, duprId: 'ABC123', email: expect.stringContaining('player-'),
      });

      const withdrawn = await call('DELETE', `/public/signups/${token}/entries/${id}`, undefined, playerAuth);
      expect(withdrawn.json.entries).toEqual([]);
    });

    it('blocks a DUPR ID already on another profile', async () => {
      expect((await call('PUT', '/me/profile', { name: 'Raja', duprId: 'ABC123' }, playerAuth)).status).toBe(200);
      const taken = await call('PUT', '/me/profile', { name: 'Other', duprId: 'abc123' }, otherAuth);
      expect(taken.status).toBe(409);
      expect(taken.json.error).toMatch(/already on another player profile/);
      // Saving your own profile again with your own DUPR ID is fine.
      expect((await call('PUT', '/me/profile', { name: 'Raja K', duprId: 'ABC123' }, playerAuth)).status).toBe(200);
    });

    it('takes over an earlier guest enrolment with the same phone instead of adding a second row', async () => {
      const token = await createSheet();
      const guest = await call('POST', `/public/signups/${token}/entries`,
        { name: 'Raj', phone: '9876543210', paymentStatus: 'PAID', utr: '412345678901' });
      const guestKeys = { 'X-Edit-Keys': `${guest.json.entryId}:${guest.json.editKey}` };
      // Same phone, different name, and not from that device: a separate row is not taken over.
      const stranger = await call('POST', `/public/signups/${token}/entries`, { name: 'Somebody', phone: '9123456789' });

      await call('PUT', '/me/profile', { name: 'Raja', phone: '9876543210' }, playerAuth);
      await call('PUT', '/me/profile', { name: 'Other', phone: '9123456789' }, otherAuth);

      // Same device as the guest enrolment: taken over, keeping the Paid mark and transaction ID.
      const mine = await call('POST', `/public/signups/${token}/entries/me`, {}, { ...playerAuth, ...guestKeys });
      expect(mine.status).toBe(201);
      const names = mine.json.entries.map((e: any) => e.name).sort();
      expect(names).toEqual(['Raja', 'Somebody']);
      expect(mine.json.entries.find((e: any) => e.name === 'Raja')).toMatchObject({
        mine: true, paymentStatus: 'PAID', utr: '412345678901',
      });

      // Phone alone (other name, other device) is not proof: Other gets their own row.
      const other = await call('POST', `/public/signups/${token}/entries/me`, {}, otherAuth);
      expect(other.status).toBe(201);
      expect(other.json.entries.map((e: any) => e.name).sort()).toEqual(['Other', 'Raja', 'Somebody']);
      expect(stranger.status).toBe(201);
    });

    it('takes over the organiser\'s row for a player with the same DUPR ID', async () => {
      const token = await createSheet();
      const p = await db.createPlayer('Raja Kumar', ownerId, 'ABC123');
      const event = db.getEvent(eventId)!;
      event.addPlayer(p);
      await db.persistEvent(eventId);
      expect((await call('GET', `/public/signups/${token}`)).json.entries.map((e: any) => e.name)).toEqual(['Raja Kumar']);

      await call('PUT', '/me/profile', { name: 'Raja', duprId: 'abc123' }, playerAuth);
      const r = await call('POST', `/public/signups/${token}/entries/me`, {}, playerAuth);
      expect(r.status).toBe(201);
      expect(r.json.entries).toEqual([expect.objectContaining({ name: 'Raja', mine: true, addedByOrganizer: false })]);
      // Still linked to the event player, so it stays a single row on the next sync.
      const ownerView = await call('GET', `/events/${eventId}/signup`, undefined, owner());
      expect(ownerView.json.entries).toHaveLength(1);
    });

    it('requires a DUPR ID from everyone on a DUPR game sheet', async () => {
      const token = await createSheet({ duprRequired: true });
      expect((await call('GET', `/public/signups/${token}`)).json.sheet.duprRequired).toBe(true);

      // Guests must type one; it is stored uppercased, and one DUPR ID holds one spot.
      const none = await call('POST', `/public/signups/${token}/entries`, { name: 'Asha', phone: '9876543210' });
      expect(none.status).toBe(400);
      expect(none.json.error).toMatch(/DUPR game/);
      expect((await call('POST', `/public/signups/${token}/entries`,
        { name: 'Asha', phone: '9876543210', duprId: 'x1' })).status).toBe(400);
      const asha = await call('POST', `/public/signups/${token}/entries`, { name: 'Asha', phone: '9876543210', duprId: 'ash 123' });
      expect(asha.status).toBe(201);
      expect(asha.json.entries[0]).toMatchObject({ duprId: 'ASH123', mine: true });
      expect((await call('POST', `/public/signups/${token}/entries`,
        { name: 'Ben', phone: '9123456789', duprId: 'ASH123' })).status).toBe(409);

      // A guest cannot clear it later.
      const aKeys = { 'X-Edit-Key': asha.json.editKey };
      expect((await call('PATCH', `/public/signups/${token}/entries/${asha.json.entryId}`, { duprId: '' }, aKeys)).status).toBe(400);

      // Signed-in players need it on their profile.
      await call('PUT', '/me/profile', { name: 'Raja' }, playerAuth);
      const noDupr = await call('POST', `/public/signups/${token}/entries/me`, {}, playerAuth);
      expect(noDupr.status).toBe(400);
      expect(noDupr.json.error).toMatch(/add your DUPR ID to your player profile/);
      await call('PUT', '/me/profile', { name: 'Raja', duprId: 'raj999' }, playerAuth);
      expect((await call('POST', `/public/signups/${token}/entries/me`, {}, playerAuth)).status).toBe(201);

      // While enrolled in an open DUPR game, the profile keeps its DUPR ID; changes carry over.
      expect((await call('PUT', '/me/profile', { name: 'Raja' }, playerAuth)).status).toBe(409);
      await call('PUT', '/me/profile', { name: 'Raja', duprId: 'RAJ100' }, playerAuth);
      const ownerView = await call('GET', `/events/${eventId}/signup`, undefined, owner());
      expect(ownerView.json.entries.map((e: any) => e.duprId).sort()).toEqual(['ASH123', 'RAJ100']);
    });

    it('keeps DUPR ID optional on other sheets', async () => {
      const token = await createSheet();
      expect((await call('GET', `/public/signups/${token}`)).json.sheet.duprRequired).toBe(false);
      expect((await call('POST', `/public/signups/${token}/entries`, { name: 'Asha', phone: '9876543210' })).status).toBe(201);
      await call('PUT', '/me/profile', { name: 'Raja' }, playerAuth);
      expect((await call('POST', `/public/signups/${token}/entries/me`, {}, playerAuth)).status).toBe(201);
    });

    it("adds a signed-in enrolment as the person's own player, not a new organiser copy", async () => {
      const existing = await db.createPlayer('Raja Kumar', ownerId, 'ABC123');
      const token = await createSheet();
      await call('PUT', '/me/profile', { name: 'Raja', duprId: 'abc123' }, playerAuth);
      await call('POST', `/public/signups/${token}/entries/me`, { paymentStatus: 'PAID' }, playerAuth);
      await verifyAll();

      const r = await call('POST', `/events/${eventId}/signup/import`, {}, owner());
      expect(r.status).toBe(200);
      expect(r.json.added).toEqual(['Raja']);
      expect(db.getPlayersByOwner(ownerId).map(p => p.id)).toEqual([existing.id]);
      const players = [...db.getEvent(eventId)!.players.values()];
      expect(players).toHaveLength(1);
      expect(players[0]).toMatchObject({ name: 'Raja', duprId: 'ABC123', ownerId: undefined });
      expect(players[0].userId).toBeTruthy();

      // Importing again adds nobody.
      expect((await call('POST', `/events/${eventId}/signup/import`, {}, owner())).json.added).toEqual([]);
    });

    it('does not add a signed-in enrolment twice when an earlier import added them as the organiser player', async () => {
      const existing = await db.createPlayer('Raja Kumar', ownerId, 'ABC123');
      db.getEvent(eventId)!.addPlayer(existing);
      const token = await createSheet();
      await call('PUT', '/me/profile', { name: 'Raja', duprId: 'ABC123' }, playerAuth);
      await call('POST', `/public/signups/${token}/entries/me`, { paymentStatus: 'PAID' }, playerAuth);
      await verifyAll();
      const r = await call('POST', `/events/${eventId}/signup/import`, {}, owner());
      expect(r.json.added).toEqual([]);
      expect(db.getEvent(eventId)!.players.size).toBe(1);
    });
  });

  it('keeps the optional transaction ID between payer and organiser', async () => {
    const token = await createSheet({ fee: '₹200', paymentInfo: 'club@okicici' });

    // Paid without a transaction ID is fine.
    const a = await call('POST', `/public/signups/${token}/entries`, { name: 'Asha', phone: '9876543210', paymentStatus: 'PAID' });
    expect(a.status).toBe(201);
    expect(a.json.entries[0]).toMatchObject({ paymentStatus: 'PAID', utr: null, waitlisted: false });

    const b = await call('POST', `/public/signups/${token}/entries`, { name: 'Ben', phone: '9123456789' });
    const bId = b.json.entryId as string;
    const bKeys = { 'X-Edit-Key': b.json.editKey, 'X-Edit-Keys': `${bId}:${b.json.editKey}` };
    const paid = await call('PATCH', `/public/signups/${token}/entries/${bId}`, { paymentStatus: 'PAID', utr: '412345678901' }, bKeys);
    expect(paid.status).toBe(200);
    expect(paid.json.entries.find((e: any) => e.id === bId)).toMatchObject({ utr: '412345678901', waitlisted: false });

    // Others do not see it; the organiser does.
    const anon = await call('GET', `/public/signups/${token}`);
    expect(anon.json.entries.every((e: any) => e.utr === null)).toBe(true);
    const ownerView = await call('GET', `/events/${eventId}/signup`, undefined, owner());
    expect(ownerView.json.entries.find((e: any) => e.name === 'Ben')).toMatchObject({ utr: '412345678901' });

    // Going back to unpaid drops it.
    const unpaid = await call('PATCH', `/public/signups/${token}/entries/${bId}`, { paymentStatus: 'UNPAID' }, bKeys);
    expect(unpaid.json.entries.find((e: any) => e.id === bId)).toMatchObject({ utr: null });
  });

  it('enrols paid people in payment order and waitlists the unpaid and overflow', async () => {
    const token = await createSheet({ capacity: 2 });
    const enrol = (name: string, phone: string, paymentStatus: string) =>
      call('POST', `/public/signups/${token}/entries`, { name, phone, paymentStatus });
    const u1 = await enrol('Unpaid1', '9000000001', 'UNPAID');
    await enrol('Paid1', '9000000002', 'PAID');
    await enrol('Unpaid2', '9000000003', 'UNPAID');
    let r = await enrol('Paid2', '9000000004', 'PAID');
    const view = (j: any) => j.entries.map((e: any) => `${e.name}:${e.waitlisted ? 'W' : 'E'}`);
    expect(view(r.json)).toEqual(['Paid1:E', 'Paid2:E', 'Unpaid1:W', 'Unpaid2:W']);

    // Unpaid1 pays now: spots are full, so they wait at the head of the waitlist
    r = await call('PATCH', `/public/signups/${token}/entries/${u1.json.entryId}`, { paymentStatus: 'PAID' }, { 'X-Edit-Key': u1.json.editKey });
    expect(view(r.json)).toEqual(['Paid1:E', 'Paid2:E', 'Unpaid1:W', 'Unpaid2:W']);

    // Paid1 is marked unpaid by the organiser: Unpaid1 takes the spot
    const paid1 = r.json.entries.find((e: any) => e.name === 'Paid1');
    const o = await call('PATCH', `/events/${eventId}/signup/entries/${paid1.id}`, { paymentStatus: 'UNPAID' }, owner());
    expect(o.json.entries.map((e: any) => `${e.name}:${e.waitlisted ? 'W' : 'E'}`))
      .toEqual(['Paid2:E', 'Unpaid1:E', 'Paid1:W', 'Unpaid2:W']); // unpaid wait in signup order

    expect((await call('PATCH', `/events/${eventId}/signup/entries/${paid1.id}`, { paymentStatus: 'MAYBE' }, owner())).status).toBe(400);
  });

  it('lets only the organiser set Pay at venue, which counts as enrolled', async () => {
    const token = await createSheet({ capacity: 1 });
    const enrol = (name: string, phone: string, paymentStatus: string) =>
      call('POST', `/public/signups/${token}/entries`, { name, phone, paymentStatus });
    expect((await enrol('Ann', '9000000001', 'PAY_AT_VENUE')).status).toBe(400);

    const ann = await enrol('Ann', '9000000001', 'UNPAID');
    const bob = await enrol('Bob', '9000000002', 'UNPAID');
    const keyHdr = { 'X-Edit-Key': ann.json.editKey };
    expect((await call('PATCH', `/public/signups/${token}/entries/${ann.json.entryId}`, { paymentStatus: 'PAY_AT_VENUE' }, keyHdr)).status).toBe(400);

    let r = await call('PATCH', `/events/${eventId}/signup/entries/${ann.json.entryId}`, { paymentStatus: 'PAY_AT_VENUE' }, owner());
    expect(r.status).toBe(200);
    const view = (j: any) => j.entries.map((e: any) => `${e.name}:${e.paymentStatus}:${e.waitlisted ? 'W' : 'E'}`);
    expect(view(r.json)).toEqual(['Ann:PAY_AT_VENUE:E', 'Bob:UNPAID:W']);

    // Bob pays, but the one spot is taken by Ann
    r = await call('PATCH', `/public/signups/${token}/entries/${bob.json.entryId}`, { paymentStatus: 'PAID' }, { 'X-Edit-Key': bob.json.editKey });
    expect(view(r.json)).toEqual(['Ann:PAY_AT_VENUE:E', 'Bob:PAID:W']);

    // Ann can keep Pay at venue while editing her name, and switching to Paid keeps her spot
    r = await call('PATCH', `/public/signups/${token}/entries/${ann.json.entryId}`, { name: 'Ann K', paymentStatus: 'PAY_AT_VENUE' }, keyHdr);
    expect(r.status).toBe(200);
    r = await call('PATCH', `/public/signups/${token}/entries/${ann.json.entryId}`, { paymentStatus: 'PAID' }, keyHdr);
    expect(view(r.json)).toEqual(['Ann K:PAID:E', 'Bob:PAID:W']);
  });

  it('blocks changes when closed', async () => {
    const token = await createSheet();
    const two = await call('POST', `/public/signups/${token}/entries`, { name: 'Two', phone: '9000000002' });

    await call('PUT', `/events/${eventId}/signup`, { open: false }, owner());
    const closed = await call('POST', `/public/signups/${token}/entries`, { name: 'Three', phone: '9000000003' });
    expect(closed.status).toBe(403);
    const edit = await call('PATCH', `/public/signups/${token}/entries/${two.json.entryId}`, { name: 'Two B' }, { 'X-Edit-Key': two.json.editKey });
    expect(edit.status).toBe(403);
  });

  it('hides payment details when closed', async () => {
    const token = await createSheet({ paymentQr: PNG_1PX, paymentInfo: 'club@bank' });
    const before = await call('GET', `/public/signups/${token}`);
    expect(before.json.sheet).toMatchObject({ hasPaymentQr: true, paymentInfo: 'club@bank' });

    await call('PUT', `/events/${eventId}/signup`, { open: false }, owner());
    const after = await call('GET', `/public/signups/${token}`);
    expect(after.json.sheet).toMatchObject({ hasPaymentQr: false, paymentInfo: '', open: false });

    // The organiser still sees them, and visitors get them back on reopening.
    const own = await call('GET', `/events/${eventId}/signup`, undefined, owner());
    expect(own.json.sheet).toMatchObject({ hasPaymentQr: true, paymentInfo: 'club@bank' });
    await call('PUT', `/events/${eventId}/signup`, { open: true }, owner());
    expect((await call('GET', `/public/signups/${token}`)).json.sheet.hasPaymentQr).toBe(true);
  });

  it('refreshing the link invalidates the old one', async () => {
    const token = await createSheet();
    const r = await call('POST', `/events/${eventId}/signup/refresh-link`, undefined, owner());
    expect(r.json.sheet.token).not.toBe(token);
    expect((await call('GET', `/public/signups/${token}`)).status).toBe(404);
    expect((await call('GET', `/public/signups/${r.json.sheet.token}`)).status).toBe(200);
  });

  it('adds confirmed enrolments to the event as players', async () => {
    const token = await createSheet({ capacity: 2 });
    for (const [name, phone, paymentStatus] of [['Asha', '9000000001', 'PAID'], ['Ben', '9000000002', 'PAID'], ['Cara', '9000000003', 'UNPAID']]) {
      await call('POST', `/public/signups/${token}/entries`, { name, phone, paymentStatus });
    }
    await verifyAll();
    const r = await call('POST', `/events/${eventId}/signup/import`, {}, owner());
    expect(r.status).toBe(200);
    expect(r.json.added).toEqual(['Asha', 'Ben']);
    expect(db.getEvent(eventId)!.players.size).toBe(2);
    // Guests' phones are kept on the organiser's player so they can be matched when they sign up.
    expect(db.getPlayersByOwner(ownerId).find(p => p.name === 'Asha')?.phone).toBe('9000000001');
    expect(r.json.entries.map((e: any) => e.inEvent)).toEqual([true, true, false]);

    const again = await call('POST', `/events/${eventId}/signup/import`, { includeWaitlist: true }, owner());
    expect(again.json.added).toEqual(['Cara']);
  });

  it('keeps enrolments flagged until the organiser approves them and confirms payment', async () => {
    const token = await createSheet({ capacity: 2 });
    const a = await call('POST', `/public/signups/${token}/entries`, { name: 'Asha', phone: '9000000001', paymentStatus: 'PAID', utr: '412345678901' });
    const b = await call('POST', `/public/signups/${token}/entries`, { name: 'Ben', phone: '9000000002', paymentStatus: 'UNPAID' });
    const aId = a.json.entryId as string;
    const bId = b.json.entryId as string;
    const aKey = { 'X-Edit-Key': a.json.editKey };

    // Unverified, but Asha still holds her paid spot.
    const pub = await call('GET', `/public/signups/${token}`);
    expect(pub.json.entries.find((e: any) => e.id === aId)).toMatchObject({ approved: false, paymentVerified: false, waitlisted: false });
    expect(pub.json.entries.find((e: any) => e.id === bId)).toMatchObject({ approved: false, paymentVerified: true });

    // Nothing is added to the event until verified.
    let imp = await call('POST', `/events/${eventId}/signup/import`, { includeWaitlist: true }, owner());
    expect(imp.json).toMatchObject({ added: [], unverified: ['Asha', 'Ben'] });

    // Approved but payment not yet confirmed: still skipped.
    let o = await call('PATCH', `/events/${eventId}/signup/entries/${aId}`, { approved: true }, owner());
    expect(o.json.entries.find((e: any) => e.id === aId)).toMatchObject({ approved: true, paymentVerified: false, verified: false });
    o = await call('PATCH', `/events/${eventId}/signup/entries/${aId}`, { paymentVerified: true }, owner());
    expect(o.json.entries.find((e: any) => e.id === aId)).toMatchObject({ verified: true });

    // Nothing to confirm on an unpaid entry; bad values are rejected.
    expect((await call('PATCH', `/events/${eventId}/signup/entries/${bId}`, { paymentVerified: true }, owner())).status).toBe(400);
    expect((await call('PATCH', `/events/${eventId}/signup/entries/${bId}`, { approved: 'yes' }, owner())).status).toBe(400);
    // Visitors cannot approve themselves.
    await call('PATCH', `/public/signups/${token}/entries/${bId}`, { approved: true }, { 'X-Edit-Key': b.json.editKey });
    expect((await call('GET', `/events/${eventId}/signup`, undefined, owner())).json.entries
      .find((e: any) => e.id === bId).approved).toBe(false);

    // A new transaction ID needs confirming again; a new name needs approving again.
    o = (await call('PATCH', `/public/signups/${token}/entries/${aId}`, { utr: '999999999999' }, aKey));
    expect(o.json.entries.find((e: any) => e.id === aId)).toMatchObject({ approved: true, paymentVerified: false });
    await call('PATCH', `/events/${eventId}/signup/entries/${aId}`, { paymentVerified: true }, owner());
    o = (await call('PATCH', `/public/signups/${token}/entries/${aId}`, { name: 'Asha K' }, aKey));
    expect(o.json.entries.find((e: any) => e.id === aId)).toMatchObject({ approved: false, paymentVerified: true });

    // The organiser setting Paid is itself the confirmation; approve-all approves the rest.
    await call('PATCH', `/events/${eventId}/signup/entries/${bId}`, { paymentStatus: 'PAID' }, owner());
    const all = await call('POST', `/events/${eventId}/signup/approve-all`, undefined, owner());
    expect(all.json.approved).toBe(2);
    expect(all.json.entries.every((e: any) => e.verified)).toBe(true);
    imp = await call('POST', `/events/${eventId}/signup/import`, {}, owner());
    expect(imp.json).toMatchObject({ added: ['Asha K', 'Ben'], unverified: [] });
  });

  it('shows players added on the event page, waitlisted until marked paid', async () => {
    const event = db.getEvent(eventId)!;
    const dev = await db.createPlayer('Dev', ownerId);
    const eli = await db.createPlayer('Eli', ownerId);
    event.addPlayer(dev);
    event.addPlayer(eli);
    const token = await createSheet({ capacity: 2 });
    await call('POST', `/public/signups/${token}/entries`, { name: 'Asha', phone: '9000000001', paymentStatus: 'PAID' });
    const row = (e: any) => `${e.name}:${e.waitlisted ? 'W' : 'E'}${e.addedByOrganizer ? ':org' : ''}`;
    let pub = await call('GET', `/public/signups/${token}`);
    expect(pub.json.entries.map(row)).toEqual(['Asha:E', 'Dev:W:org', 'Eli:W:org']);

    // Eli also enrols through the link: the signup replaces the organiser row, no duplicate
    await call('POST', `/public/signups/${token}/entries`, { name: 'eli', phone: '9000000002', paymentStatus: 'UNPAID' });
    pub = await call('GET', `/public/signups/${token}`);
    expect(pub.json.entries.map(row)).toEqual(['Asha:E', 'Dev:W:org', 'eli:W']);
    expect(pub.json.entries.find((e: any) => e.name === 'Dev').phone).toBe('');

    // organiser marks Dev paid -> enrolled
    const devEntry = pub.json.entries.find((e: any) => e.name === 'Dev');
    const paid = await call('PATCH', `/events/${eventId}/signup/entries/${devEntry.id}`, { paymentStatus: 'PAID' }, owner());
    expect(paid.json.entries.map(row)).toEqual(['Asha:E', 'Dev:E:org', 'eli:W']);

    // cannot be removed from the sheet, only from the event
    expect((await call('DELETE', `/events/${eventId}/signup/entries/${devEntry.id}`, undefined, owner())).status).toBe(400);
    event.removePlayer(dev.id);
    pub = await call('GET', `/public/signups/${token}`);
    expect(pub.json.entries.map(row)).toEqual(['Asha:E', 'eli:W']);
  });

  describe('fixed partner teams', () => {
    let token: string;
    const enrol = async (name: string, phone: string, extra: Record<string, unknown> = {}) => {
      const r = await call('POST', `/public/signups/${token}/entries`, { name, phone, ...extra });
      expect(r.status).toBe(201);
      return { id: r.json.entryId as string, key: r.json.editKey as string };
    };
    const ownerEntries = async () => (await call('GET', `/events/${eventId}/signup`, undefined, owner())).json.entries;

    beforeEach(async () => {
      eventId = (await db.createEvent('Doubles Cup', 6, 2, ownerId, 'FIXED_PARTNER_DOUBLES')).id;
      token = await createSheet();
    });

    it('collects a partner request and DUPR rating, sharing only the rating', async () => {
      const asha = await enrol('Asha', '9000000001', { partnerRequest: '  Ben  K ', duprRating: '3.756' });
      const pub = await call('GET', `/public/signups/${token}`);
      expect(pub.json.sheet.pairing).toBe(true);
      const anon = pub.json.entries.find((e: any) => e.id === asha.id);
      expect(anon).toMatchObject({ duprRating: 3.756, partnerRequest: null, pairedWithId: null });
      const mine = (await call('GET', `/public/signups/${token}`, undefined, { 'X-Edit-Keys': `${asha.id}:${asha.key}` }))
        .json.entries.find((e: any) => e.id === asha.id);
      expect(mine.partnerRequest).toBe('Ben K');
      expect((await ownerEntries())[0]).toMatchObject({ partnerRequest: 'Ben K', duprRating: 3.756 });

      expect((await call('POST', `/public/signups/${token}/entries`, { name: 'X', phone: '9000000009', duprRating: 12 })).status).toBe(400);
    });

    it('lets a player pick their partner from those enrolled and still looking', async () => {
      const ben = await enrol('Ben', '9000000002', { duprRating: 3.5 });
      const asha = await enrol('Asha', '9000000001', { partnerRequestId: ben.id });
      let entries = await ownerEntries();
      expect(entries.find((e: any) => e.id === asha.id)).toMatchObject({ partnerRequestId: ben.id, partnerRequest: 'Ben' });

      // Ben picks Asha back; the pick follows a rename.
      await call('PATCH', `/public/signups/${token}/entries/${ben.id}`, { partnerRequestId: asha.id, name: 'Ben K' }, { 'X-Edit-Key': ben.key });
      entries = await ownerEntries();
      expect(entries.find((e: any) => e.id === ben.id)).toMatchObject({ partnerRequestId: asha.id });
      expect(entries.find((e: any) => e.id === asha.id).partnerRequest).toBe('Ben K');

      // Not yourself, not someone gone, not someone already in a team.
      expect((await call('PATCH', `/public/signups/${token}/entries/${ben.id}`, { partnerRequestId: ben.id }, { 'X-Edit-Key': ben.key })).status).toBe(400);
      expect((await call('POST', `/public/signups/${token}/entries`, { name: 'Cara', phone: '9000000003', partnerRequestId: 'nope' })).status).toBe(400);
      await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [asha.id, ben.id] }, owner());
      const late = await call('POST', `/public/signups/${token}/entries`, { name: 'Cara', phone: '9000000003', partnerRequestId: ben.id });
      expect(late.status).toBe(400);
      expect(late.json.error).toMatch(/Ben K already has a partner/);
      // Once in a team, a player can't request someone else.
      const eve = await enrol('Eve', '9000000005');
      const busy = await call('PATCH', `/public/signups/${token}/entries/${ben.id}`, { partnerRequestId: eve.id }, { 'X-Edit-Key': ben.key });
      expect(busy.status).toBe(400);
      expect(busy.json.error).toMatch(/already have a partner/);

      // Or type someone not enrolled yet; the typed name clears an earlier pick.
      const dev = await enrol('Dev', '9000000004', { partnerRequest: 'Eli' });
      expect((await ownerEntries()).find((e: any) => e.id === dev.id)).toMatchObject({ partnerRequestId: null, partnerRequest: 'Eli' });
      // Only the player and the organiser see the choice.
      const anon = await call('GET', `/public/signups/${token}`);
      expect(anon.json.entries.every((e: any) => e.partnerRequestId === null && e.partnerRequest === null)).toBe(true);
    });

    it('lets the organiser pair, unpair and re-pair, and adds approved teams to the event', async () => {
      const a = await enrol('Asha', '9000000001', { duprRating: 4 });
      const b = await enrol('Ben', '9000000002', { duprRating: 3.5 });
      const c = await enrol('Cara', '9000000003');
      const byId = (j: any, id: string) => j.entries.find((e: any) => e.id === id);

      let r = await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [a.id, b.id] }, owner());
      expect(r.status).toBe(200);
      expect(byId(r.json, a.id)).toMatchObject({ pairedWithId: b.id, teamApproved: false, approved: false });
      expect(byId(r.json, b.id)).toMatchObject({ pairedWithId: a.id });
      expect(db.getEvent(eventId)!.players.size).toBe(0); // pairing alone adds nobody

      // Already paired: unpair first.
      expect((await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [a.id, c.id] }, owner())).status).toBe(409);
      expect((await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [c.id, c.id] }, owner())).status).toBe(400);

      // Re-pair Asha with Cara.
      r = await call('DELETE', `/events/${eventId}/signup/pairs/${a.id}`, undefined, owner());
      expect(byId(r.json, b.id)).toMatchObject({ pairedWithId: null, teamApproved: false });
      r = await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [a.id, c.id] }, owner());
      expect(byId(r.json, c.id)).toMatchObject({ pairedWithId: a.id });

      // Approving adds the team to the event, approves both players, and locks it to the event.
      r = await call('PATCH', `/events/${eventId}/signup/pairs/${c.id}`, { approved: true }, owner());
      expect(r.status).toBe(200);
      expect(byId(r.json, a.id)).toMatchObject({ teamApproved: true, approved: true, teamLocked: true });
      const event = db.getEvent(eventId)!;
      const teams = event.getTeams();
      expect(teams).toHaveLength(1);
      expect(teams[0].playerIds.map(id => db.getPlayer(id)!.name).sort()).toEqual(['Asha', 'Cara']);
      // Guests become the organiser's players, keeping their phone for matching later.
      expect(db.getPlayersByOwner(ownerId).find(p => p.name === 'Asha')?.phone).toBe('9000000001');
      expect((await call('DELETE', `/events/${eventId}/signup/pairs/${a.id}`, undefined, owner())).status).toBe(409);
      const pub = await call('GET', `/public/signups/${token}`);
      expect(byId(pub.json, a.id)).toMatchObject({ pairedWithId: c.id, teamApproved: true, duprRating: 4 });

      // Ben pairs with a signed-in-less newcomer and is approved in one step.
      const d = await enrol('Dev', '9000000004');
      r = await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [b.id, d.id], approve: true }, owner());
      expect(byId(r.json, d.id)).toMatchObject({ pairedWithId: b.id, teamApproved: true, teamLocked: true });
      expect(event.getTeams()).toHaveLength(2);

      // Taken out of the event on the Players tab: the sheet offers to add it back.
      const benId = db.getPlayersByOwner(ownerId).find(p => p.name === 'Ben')!.id;
      const [p1, p2] = event.getTeams().find(t => t.playerIds.includes(benId))!.playerIds;
      event.removePlayer(p1);
      event.removePlayer(p2);
      const after = await ownerEntries();
      expect(after.find((e: any) => e.id === b.id)).toMatchObject({ pairedWithId: d.id, teamApproved: true, teamLocked: false });
      r = await call('PATCH', `/events/${eventId}/signup/pairs/${b.id}`, { approved: true }, owner());
      expect(byId(r.json, b.id)).toMatchObject({ teamLocked: true });
      expect(event.getTeams()).toHaveLength(2);
    });

    it('breaks the team when a partner withdraws, leaving the other one looking for a partner', async () => {
      const asha = await enrol('Asha', '9000000001');
      const ben = await enrol('Ben', '9000000002');
      const cara = await enrol('Cara', '9000000003', { partnerRequestId: ben.id });
      await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [asha.id, ben.id], approve: true }, owner());
      const event = db.getEvent(eventId)!;
      expect(event.getTeams()).toHaveLength(1);

      // Ben withdraws: the team leaves the event, Asha is back to looking (still approved), and
      // Cara's request for Ben is dropped.
      const r = await call('DELETE', `/public/signups/${token}/entries/${ben.id}`, undefined, { 'X-Edit-Key': ben.key });
      expect(r.status).toBe(200);
      expect(event.getTeams()).toHaveLength(0);
      expect(event.players.size).toBe(0);
      const entries = await ownerEntries();
      expect(entries.map((e: any) => e.name).sort()).toEqual(['Asha', 'Cara']);
      expect(entries.find((e: any) => e.id === asha.id)).toMatchObject({ pairedWithId: null, teamApproved: false, approved: true, teamLocked: false });
      expect(entries.find((e: any) => e.id === cara.id)).toMatchObject({ partnerRequestId: null, partnerRequest: null });

      // Re-paired and approved, Asha goes back into the event with her new partner.
      await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [asha.id, cara.id], approve: true }, owner());
      expect(event.getTeams()).toHaveLength(1);
    });

    it("keeps an organiser-added player on the sheet when their partner withdraws", async () => {
      const dev = await db.createPlayer('Dev', ownerId);
      const eli = await db.createPlayer('Eli', ownerId);
      const event = db.getEvent(eventId)!;
      event.addTeam(dev, eli);
      const eliEntry = await enrol('Eli', '9000000005'); // takes over Eli's organiser row
      await call('DELETE', `/public/signups/${token}/entries/${eliEntry.id}`, undefined, { 'X-Edit-Key': eliEntry.key });
      expect(event.players.size).toBe(0);
      const entries = await ownerEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ name: 'Dev', pairedWithId: null, approved: true, addedByOrganizer: false });
    });

    it('will not let a player withdraw from a team in an event that has started', async () => {
      const asha = await enrol('Asha', '9000000001');
      const ben = await enrol('Ben', '9000000002');
      const c = await enrol('Cara', '9000000003');
      const d = await enrol('Dev', '9000000004');
      await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [asha.id, ben.id], approve: true }, owner());
      await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [c.id, d.id], approve: true }, owner());
      const event = db.getEvent(eventId)!;
      expect(event.validateCanStart().ok).toBe(true);
      event.start();
      const r = await call('DELETE', `/public/signups/${token}/entries/${ben.id}`, undefined, { 'X-Edit-Key': ben.key });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/started/);
    });

    it('will not add a team whose player is already in another team on the event', async () => {
      const fay = await enrol('Fay', '9000000006');
      const gus = await enrol('Gus', '9000000007');
      await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: [fay.id, gus.id] }, owner());
      // Meanwhile the organiser teams Gus with Hal on the Players tab.
      const gusPlayer = await db.createPlayer('Gus', ownerId);
      db.getEvent(eventId)!.addTeam(gusPlayer, await db.createPlayer('Hal', ownerId));
      const r = await call('PATCH', `/events/${eventId}/signup/pairs/${fay.id}`, { approved: true }, owner());
      expect(r.status).toBe(409);
      expect(r.json.error).toMatch(/Gus is already in another team/);
      // The event team wins on the sheet: Gus is now shown with Hal, and Fay is looking again.
      const entries = await ownerEntries();
      expect(entries.find((e: any) => e.id === fay.id)).toMatchObject({ pairedWithId: null, teamApproved: false });
      expect(db.getEvent(eventId)!.getTeams()).toHaveLength(1);
    });

    it('shows teams made on the event page, which can only be changed there', async () => {
      const dev = await db.createPlayer('Dev', ownerId);
      const eli = await db.createPlayer('Eli', ownerId);
      const eli2 = await enrol('Eli', '9000000005'); // enrolled before being added on the event page
      db.getEvent(eventId)!.addTeam(dev, eli);
      const entries = await ownerEntries();
      const devRow = entries.find((e: any) => e.name === 'Dev');
      expect(devRow).toMatchObject({ pairedWithId: eli2.id, teamApproved: true, teamLocked: true });
      expect(entries.find((e: any) => e.id === eli2.id)).toMatchObject({ approved: true, teamLocked: true });
      expect((await call('DELETE', `/events/${eventId}/signup/pairs/${devRow.id}`, undefined, owner())).status).toBe(409);
    });

    it('keeps teams off other formats', async () => {
      eventId = (await db.createEvent('Social', 6, 2, ownerId)).id;
      const t = await createSheet();
      const r = await call('POST', `/public/signups/${t}/entries`, { name: 'A', phone: '9000000001', duprRating: 3, partnerRequest: 'B' });
      expect(r.json.sheet.pairing).toBe(false);
      expect((await ownerEntries())[0]).toMatchObject({ duprRating: null, partnerRequest: null });
      expect((await call('POST', `/events/${eventId}/signup/pairs`, { entryIds: ['x', 'y'] }, owner())).status).toBe(400);
    });
  });

  it('removes the sheet when the event is deleted', async () => {
    const token = await createSheet();
    await db.deleteEvent(eventId);
    expect((await call('GET', `/public/signups/${token}`)).status).toBe(404);
  });
});
