import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Database } from '../storage/Database';
import { OrganizerAccessStore } from '../storage/OrganizerAccessStore';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import { SignupStore } from '../storage/SignupStore';
import { signJwt, signImpersonationJwt } from '../middleware/auth';
import app from '../server';

/** Everyone can play; creating events needs a super user's approval. */
describe('Organiser access', () => {
  let server: Server;
  let base: string;
  let db: Database;
  let superToken: string;
  let superId: string;
  let n = 0;
  const originalEnv = process.env.SUPER_USER_EMAILS;

  beforeAll(async () => {
    db = Database.getInstance();
    await db.init();
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    process.env.SUPER_USER_EMAILS = originalEnv;
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(async () => {
    await db.clear();
    OrganizerAccessStore.getInstance().reset();
    PlayerProfileStore.getInstance().reset();
    SignupStore.getInstance().reset();
    const adminEmail = `admin-${Date.now()}-${n++}@test.local`;
    process.env.SUPER_USER_EMAILS = adminEmail;
    superId = (await db.createUser(adminEmail, 'Admin', 'local')).id;
    superToken = signJwt(superId);
  });

  async function call(method: string, path: string, token?: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: any = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    return { status: res.status, json };
  }

  const uniqueEmail = (who: string) => `${who}-${Date.now()}-${n++}@test.local`;
  const newEvent = { name: 'Saturday', totalGamesToPlay: 4, numCourts: 1 };

  it('lets anyone sign up as a player, but not create events', async () => {
    const reg = await call('POST', '/auth/register', undefined,
      { name: 'Asha', email: uniqueEmail('asha'), password: 'secret1', phone: '98765 43210', duprId: 'ash123' });
    expect(reg.status).toBe(201);
    expect(reg.json.user).toMatchObject({ canOrganize: false, organizerStatus: 'NONE' });
    // Phone and DUPR ID given at sign-up are on the player profile.
    expect((await call('GET', '/me/profile', reg.json.token)).json.profile)
      .toEqual({ name: 'Asha', phone: '9876543210', duprId: 'ASH123' });

    const denied = await call('POST', '/events', reg.json.token, newEvent);
    expect(denied.status).toBe(403);
    expect(denied.json.error).toMatch(/Request organiser access/);
    // Super users can always organise.
    expect((await call('POST', '/events', superToken, newEvent)).status).toBe(201);
  });

  it('needs email, phone and DUPR ID to request organiser access at sign-up', async () => {
    const noPhone = await call('POST', '/auth/register', undefined,
      { name: 'Ben', email: uniqueEmail('ben'), password: 'secret1', duprId: 'BEN123', requestOrganizer: true });
    expect(noPhone.status).toBe(400);
    expect(noPhone.json.error).toMatch(/Phone number is required/);
    const noDupr = await call('POST', '/auth/register', undefined,
      { name: 'Ben', email: uniqueEmail('ben'), password: 'secret1', phone: '9123456789', requestOrganizer: true });
    expect(noDupr.status).toBe(400);
    expect(noDupr.json.error).toMatch(/DUPR ID is required/);

    const email = uniqueEmail('ben');
    const ok = await call('POST', '/auth/register', undefined,
      { name: 'Ben', email, password: 'secret1', phone: '9123456789', duprId: 'BEN123', requestOrganizer: true });
    expect(ok.status).toBe(201);
    expect(ok.json.user).toMatchObject({ canOrganize: false, organizerStatus: 'PENDING' });

    // The super user sees what they need to verify.
    const list = await call('GET', '/admin/organizers?status=PENDING', superToken);
    expect(list.json.counts.PENDING).toBe(1);
    expect(list.json.requests[0]).toMatchObject({ name: 'Ben', email, phone: '9123456789', duprId: 'BEN123', status: 'PENDING' });
  });

  it('lets a super user approve, reject and revoke', async () => {
    const userId = (await db.createUser(uniqueEmail('carol'), 'Carol G', 'google')).id;
    const token = signJwt(userId);
    expect((await call('GET', '/admin/organizers', token)).status).toBe(403);

    // Signed in with Google: asks from the dashboard.
    const missing = await call('POST', '/me/organizer/request', token, { phone: '9000000001' });
    expect(missing.status).toBe(400);
    const asked = await call('POST', '/me/organizer/request', token, { phone: '9000000001', duprId: 'car001' });
    expect(asked.status).toBe(200);
    expect(asked.json.status).toBe('PENDING');
    // Impersonating super users cannot ask on someone's behalf.
    expect((await call('POST', '/me/organizer/request', signImpersonationJwt(userId, superId),
      { phone: '9000000001', duprId: 'CAR001' })).status).toBe(403);

    const rejected = await call('POST', `/admin/organizers/${userId}/decision`, superToken,
      { status: 'REJECTED', note: 'Could not verify DUPR ID' });
    expect(rejected.json).toMatchObject({ status: 'REJECTED', note: 'Could not verify DUPR ID' });
    expect((await call('GET', '/me/organizer', token)).json).toMatchObject({ canOrganize: false, status: 'REJECTED' });

    // They can ask again; then approved, they can create events.
    expect((await call('POST', '/me/organizer/request', token, { phone: '9000000001', duprId: 'CAR001' })).json.status).toBe('PENDING');
    await call('POST', `/admin/organizers/${userId}/decision`, superToken, { status: 'APPROVED' });
    expect((await call('GET', '/auth/me', token)).json.user).toMatchObject({ canOrganize: true, organizerStatus: 'APPROVED' });
    const created = await call('POST', '/events', token, newEvent);
    expect(created.status).toBe(201);
    expect((await call('POST', `/events/${created.json.id}/copy`, token, {})).status).toBe(201);

    // Revoked: no new events, but their events stay theirs.
    await call('POST', `/admin/organizers/${userId}/decision`, superToken, { status: 'REJECTED' });
    expect((await call('POST', '/events', token, newEvent)).status).toBe(403);
    expect((await call('GET', '/events', token)).json.length).toBe(2);
  });

  it('approves people who already organised events before approval was needed', async () => {
    const ownerId = (await db.createUser(uniqueEmail('dev'), 'Dev', 'local')).id;
    const playerId = (await db.createUser(uniqueEmail('eve'), 'Eve', 'local')).id;
    await db.createEvent('Old event', 4, 1, ownerId);
    await OrganizerAccessStore.getInstance().init(db.client, [ownerId]);
    expect((await call('GET', '/auth/me', signJwt(ownerId))).json.user.canOrganize).toBe(true);
    expect((await call('GET', '/auth/me', signJwt(playerId))).json.user.canOrganize).toBe(false);

    // A later revoke is kept on the next start.
    await OrganizerAccessStore.getInstance().decide(ownerId, 'REJECTED', 'test', null);
    await OrganizerAccessStore.getInstance().init(db.client, [ownerId]);
    expect((await call('GET', '/auth/me', signJwt(ownerId))).json.user.canOrganize).toBe(false);
  });

  it('lists upcoming events open for signup, without ones the player joined', async () => {
    const ownerId = (await db.createUser(uniqueEmail('org'), 'Org', 'local')).id;
    const ownerToken = signJwt(ownerId);
    const later = await db.createEvent('Later', 4, 1, ownerId);
    const sooner = await db.createEvent('Sooner', 4, 1, ownerId);
    const past = await db.createEvent('Past', 4, 1, ownerId);
    const closed = await db.createEvent('Closed', 4, 1, ownerId);
    await call('PUT', `/events/${later.id}/signup`, ownerToken, { date: '2099-03-01', capacity: 8, fee: '₹200', duprRequired: true });
    const soonerSheet = await call('PUT', `/events/${sooner.id}/signup`, ownerToken, { date: '2099-01-01', time: '18:00' });
    await call('PUT', `/events/${past.id}/signup`, ownerToken, { date: '2000-01-01' });
    await call('PUT', `/events/${closed.id}/signup`, ownerToken, { date: '2099-02-01', open: false });

    const playerToken = signJwt((await db.createUser(uniqueEmail('gil'), 'Gil', 'google')).id);
    const first = await call('GET', '/me/profile/upcoming', playerToken);
    expect(first.json.events.map((e: any) => e.title)).toEqual(['Sooner', 'Later']);
    expect(first.json.events[1]).toMatchObject({ fee: '₹200', duprRequired: true, spotsLeft: 8, format: 'Rotating Doubles' });

    await call('POST', `/public/signups/${soonerSheet.json.sheet.token}/entries/me`, playerToken, {});
    expect((await call('GET', '/me/profile/upcoming', playerToken)).json.events.map((e: any) => e.title)).toEqual(['Later']);
  });

  it('lists a player\'s enrolments on their dashboard', async () => {
    const ownerId = (await db.createUser(uniqueEmail('org'), 'Org', 'local')).id;
    const event = await db.createEvent('Sunday Smash', 4, 1, ownerId);
    const sheet = await call('PUT', `/events/${event.id}/signup`, signJwt(ownerId), { date: '2099-01-10', time: '18:00' });
    const playerToken = signJwt((await db.createUser(uniqueEmail('fay'), 'Fay', 'google')).id);

    expect((await call('GET', '/me/profile/enrolments', playerToken)).json.enrolments).toEqual([]);
    // No profile saved yet: the account name is used.
    const enrolled = await call('POST', `/public/signups/${sheet.json.sheet.token}/entries/me`, playerToken, {});
    expect(enrolled.status).toBe(201);
    expect(enrolled.json.entries[0]).toMatchObject({ name: 'Fay', mine: true });
    const mine = await call('GET', '/me/profile/enrolments', playerToken);
    expect(mine.json.enrolments).toEqual([expect.objectContaining({
      token: sheet.json.sheet.token, title: 'Sunday Smash', date: '2099-01-10', paymentStatus: 'UNPAID', ended: false,
    })]);
  });
});
