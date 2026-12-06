import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Database } from '../storage/Database';
import { signJwt } from '../middleware/auth';
import app from '../server';

/** Mutation routes return the post-change /status snapshot only when asked (?includeStatus=1). */
describe('Event status snapshot on mutations', () => {
  let server: Server;
  let base: string;
  let db: Database;
  let token: string;
  let eventId: string;
  let playerIds: string[];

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
    const ownerId = (await db.createUser('owner@test.local', 'Owner', 'local')).id;
    token = signJwt(ownerId);
    const event = await db.createEvent('Live', 4, 2, ownerId, 'ROTATING_DOUBLES');
    eventId = event.id;
    playerIds = [];
    for (const name of ['Ann', 'Ben', 'Cal', 'Dee', 'Eve']) {
      const p = await db.createPlayer(name, ownerId);
      event.addPlayer(p);
      playerIds.push(p.id);
    }
    event.start();
  });

  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  it('omits the snapshot by default', async () => {
    const r = await call('PATCH', `/events/${eventId}/players/${playerIds[0]}`, { status: 'AWAY' });
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('AWAY');
    expect(r.json.eventStatus).toBeUndefined();
  });

  it('returns the updated snapshot for player status, allot, start, end and cancel', async () => {
    const away = await call('PATCH', `/events/${eventId}/players/${playerIds[4]}?includeStatus=1`, { status: 'AWAY' });
    expect(away.status).toBe(200);
    expect(away.json.eventStatus.players.find((p: any) => p.id === playerIds[4]).status).toBe('AWAY');

    const allot = await call('POST', `/events/${eventId}/courts/1/allot?includeStatus=1`);
    expect(allot.status).toBe(201);
    const court1 = allot.json.eventStatus.courts.find((c: any) => c.courtId === 1);
    expect(court1.game.id).toBe(allot.json.id);
    expect(court1.game.started).toBe(false);

    const start = await call('POST', `/events/${eventId}/games/${allot.json.id}/start?includeStatus=1`);
    expect(start.status).toBe(200);
    expect(start.json.eventStatus.courts[0].game.started).toBe(true);

    const live = await call('POST', `/events/${eventId}/games/${allot.json.id}/score?includeStatus=1`, { score_team1: 6, score_team2: 4 });
    expect(live.status).toBe(200);
    expect(live.json.eventStatus.courts[0].game.scores).toEqual([6, 4]);

    const end = await call('POST', `/events/${eventId}/games/${allot.json.id}/end?includeStatus=1`, { score_team1: 11, score_team2: 7 });
    expect(end.status).toBe(200);
    expect(end.json.eventStatus.courts[0].game).toBeNull();
    expect(end.json.eventStatus.gameHistory).toHaveLength(1);

    const fixed = await call('POST', `/events/${eventId}/games/${allot.json.id}/score?includeStatus=1`, { score_team1: 11, score_team2: 9 });
    expect(fixed.status).toBe(200);
    expect(fixed.json.eventStatus.gameHistory[0].scores).toEqual([11, 9]);

    const again = await call('POST', `/events/${eventId}/courts/2/allot?includeStatus=1`);
    expect(again.status).toBe(201);
    const cancel = await call('DELETE', `/events/${eventId}/courts/2/allot?includeStatus=1`);
    expect(cancel.status).toBe(200);
    expect(cancel.json.success).toBe(true);
    expect(cancel.json.eventStatus.courts[1].game).toBeNull();

    // Snapshot matches what GET /status serves.
    const status = await call('GET', `/events/${eventId}/status`);
    expect(status.json.courts).toEqual(cancel.json.eventStatus.courts);
    expect(status.json.players).toEqual(cancel.json.eventStatus.players);
  });
});
