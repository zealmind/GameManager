import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Database } from '../storage/Database';
import { signJwt, signImpersonationJwt } from '../middleware/auth';
import app from '../server';

describe('Super user "view as"', () => {
  let server: Server;
  let base: string;
  let db: Database;
  let superId: string;
  let aliceId: string;
  let bobId: string;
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
    process.env.SUPER_USER_EMAILS = ' Admin@Test.local , other@test.local';
    superId = (await db.createUser('admin@test.local', 'Admin', 'local')).id;
    aliceId = (await db.createUser('alice@test.local', 'Alice', 'local')).id;
    bobId = (await db.createUser('bob@test.local', 'Bob', 'local')).id;
    await db.createEvent('Alice Event', 4, 2, aliceId);
    await db.createEvent('Bob Event', 4, 2, bobId);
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

  it('flags super users in /auth/me (case-insensitive email match)', async () => {
    expect((await call('GET', '/auth/me', signJwt(superId))).json.user.isSuperUser).toBe(true);
    expect((await call('GET', '/auth/me', signJwt(aliceId))).json.user.isSuperUser).toBe(false);
  });

  it('lets only super users list users', async () => {
    const r = await call('GET', '/auth/users', signJwt(superId));
    expect(r.status).toBe(200);
    const ids = r.json.users.map((u: any) => u.id);
    expect(ids).toEqual(expect.arrayContaining([superId, aliceId, bobId]));
    for (const u of r.json.users) expect(u.password_hash).toBeUndefined();
    expect((await call('GET', '/auth/users', signJwt(aliceId))).status).toBe(403);
    expect((await call('GET', '/auth/users')).status).toBe(401);
  });

  it('acts as the chosen user across the app', async () => {
    const r = await call('POST', '/auth/impersonate', signJwt(superId), { userId: aliceId });
    expect(r.status).toBe(200);
    expect(r.json.user).toMatchObject({ id: aliceId, isSuperUser: false, impersonator: { id: superId } });

    const me = await call('GET', '/auth/me', r.json.token);
    expect(me.json.user).toMatchObject({ id: aliceId, impersonator: { email: 'admin@test.local' } });

    const events = await call('GET', '/events', r.json.token);
    expect(events.status).toBe(200);
    const names = (Array.isArray(events.json) ? events.json : events.json.events).map((e: any) => e.name);
    expect(names).toContain('Alice Event');
    expect(names).not.toContain('Bob Event');
  });

  it('refuses impersonation by non-super users and by an impersonation token', async () => {
    expect((await call('POST', '/auth/impersonate', signJwt(aliceId), { userId: bobId })).status).toBe(403);
    const asAlice = signImpersonationJwt(aliceId, superId);
    expect((await call('POST', '/auth/impersonate', asAlice, { userId: bobId })).status).toBe(403);
    expect((await call('POST', '/auth/impersonate', signJwt(superId), { userId: 'nope' })).status).toBe(404);
  });

  it('revokes impersonation tokens when the super user is removed from the list', async () => {
    const token = signImpersonationJwt(aliceId, superId);
    expect((await call('GET', '/auth/me', token)).status).toBe(200);
    process.env.SUPER_USER_EMAILS = '';
    expect((await call('GET', '/auth/me', token)).status).toBe(401);
    expect((await call('GET', '/events', token)).status).toBe(401);
  });
});
