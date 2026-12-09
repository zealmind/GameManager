import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { Database } from '../storage/Database';
import app from '../server';

/** Google sign-in reuses an existing account with the same (verified) email. Google itself is stubbed. */
describe('Google sign-in account linking', () => {
  let server: Server;
  let base: string;
  let db: Database;
  const realFetch = global.fetch;
  let googleUser: Record<string, unknown>;

  beforeAll(async () => {
    db = Database.getInstance();
    await db.init();
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    jest.spyOn(global, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('https://oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'stub' }), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://www.googleapis.com/oauth2/v3/userinfo')) {
        return new Response(JSON.stringify(googleUser), { headers: { 'Content-Type': 'application/json' } });
      }
      return realFetch(input, init);
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(async () => {
    await db.clear();
  });

  /** Run the sign-in round trip; returns the signed-in user id, or the error response. */
  async function signInWithGoogle(): Promise<{ status: number; userId?: string; text?: string }> {
    const start = await realFetch(`${base}/auth/google?redirect_to=/player.html`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cb = await realFetch(`${base}/auth/google/callback?code=c&state=${state}`, { redirect: 'manual' });
    if (cb.status !== 302) return { status: cb.status, text: await cb.text() };
    const token = new URL(cb.headers.get('location')!).searchParams.get('token')!;
    return { status: 302, userId: (jwt.decode(token) as any).userId };
  }

  it('links to an existing account with the same verified email', async () => {
    const local = await db.createUser('Raja@Example.com', 'Raja', 'local');
    googleUser = { sub: 'g-1', email: 'raja@example.com', email_verified: true, name: 'Raja G' };
    const first = await signInWithGoogle();
    expect(first).toMatchObject({ status: 302, userId: local.id });
  });

  it('refuses to link an unverified email, with a clear message', async () => {
    await db.createUser('raja@example.com', 'Raja', 'local');
    googleUser = { sub: 'g-2', email: 'raja@example.com', email_verified: false, name: 'Raja G' };
    const r = await signInWithGoogle();
    expect(r.status).toBe(409);
    expect(r.text).toMatch(/already exists/);
  });

  it('creates a new account for a new email and reuses it next time', async () => {
    googleUser = { sub: 'g-3', email: 'new@example.com', email_verified: true, name: 'New' };
    const first = await signInWithGoogle();
    const again = await signInWithGoogle();
    expect(first.status).toBe(302);
    expect(again.userId).toBe(first.userId);
  });
});
