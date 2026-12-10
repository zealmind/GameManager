import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Database } from '../storage/Database';
import { signJwt } from '../middleware/auth';
import { OrganizerAccessStore } from '../storage/OrganizerAccessStore';
import { PlayerProfileStore } from '../storage/PlayerProfileStore';
import type { Game } from '../models/Game';
import type { Event } from '../models/Event';
import app from '../server';

describe('Public leaderboard', () => {
  let server: Server;
  let base: string;
  let db: Database;
  let aliceId: string;
  let bobId: string;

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
    aliceId = (await db.createUser('alice@test.local', 'Alice', 'local')).id;
    bobId = (await db.createUser('bob@test.local', 'Bob', 'local')).id;
  });

  let gameSeq = 0;
  /** Adds a completed game and marks the event ended and approved (only those count). */
  function finished(event: Event, team1: string[], team2: string[], when: string, result: { scores?: [number, number]; winnerTeam?: 1 | 2 }): void {
    event.startedAt = event.startedAt || new Date(when);
    event.endedAt = new Date(when);
    event.leaderboardReview = { status: 'APPROVED', by: 'test', at: when };
    played(event, team1, team2, when, result);
  }

  /** Adds a completed game without ending the event. */
  function played(event: Event, team1: string[], team2: string[], when: string, result: { scores?: [number, number]; winnerTeam?: 1 | 2 }): void {
    const game: Game = {
      id: `g${++gameSeq}`,
      eventId: event.id,
      gameNumber: gameSeq,
      courtId: 1,
      players: { team1, team2 },
      scores: result.scores,
      winnerTeam: result.winnerTeam,
      createdAt: new Date(when),
      completed: true,
      started: true,
      completedAt: new Date(when),
    };
    event.gameHistory.push(game);
  }

  async function getBoard(query = '') {
    const res = await fetch(`${base}/public/leaderboard${query}`);
    return { status: res.status, body: await res.json() as any };
  }

  it('is public, merges players across owners by DUPR ID and hides players without one', async () => {
    // Alice's copy and Bob's copy of the same person (DUPR ID differs only in case/spaces).
    const a1 = await db.createPlayer('Asha', aliceId, 'abc123');
    const b1 = await db.createPlayer('Asha K', bobId, ' ABC123 ');
    const a2 = await db.createPlayer('Ravi', aliceId, 'RAVI1');
    const a3 = await db.createPlayer('Mina', aliceId, 'MINA1');
    const anon = await db.createPlayer('Guest', aliceId);

    const e1 = await db.createEvent('Alice Event', 4, 1, aliceId, 'ROTATING_DOUBLES', 'Bengaluru');
    finished(e1, [a1.id, a2.id], [a3.id, anon.id], '2026-02-10T10:00:00Z', { scores: [11, 5] });
    const e2 = await db.createEvent('Bob KOC', 0, 3, bobId, 'KING_OF_COURTS', 'Chennai');
    finished(e2, [b1.id, a3.id], [a2.id, anon.id], '2026-05-10T10:00:00Z', { winnerTeam: 1 });

    const { status, body } = await getBoard();
    expect(status).toBe(200);
    expect(body.totalGames).toBe(2);
    const all = [...body.ranked, ...body.provisional];
    expect(all.map((e: any) => e.name).sort()).toEqual(['Asha K', 'Mina', 'Ravi']);
    const asha = all.find((e: any) => e.name === 'Asha K'); // latest name wins
    expect(asha).toMatchObject({ games: 2, wins: 2, losses: 0, events: 2, pointDiff: 6, scoredGames: 1 });
    expect(asha.rating).toBeGreaterThan(1000);
    expect(all.find((e: any) => e.name === 'Ravi')).toMatchObject({ wins: 1, losses: 1 });
    expect(body.options.cities).toEqual(['Bengaluru', 'Chennai']);
    expect(body.options.years).toEqual([2026]);
    // No DUPR IDs are exposed publicly.
    expect(JSON.stringify(body)).not.toMatch(/abc123|RAVI1/i);
  });

  it("counts organisers' players linked to a signed-up person as that person, under their name", async () => {
    const meera = (await db.createUser('meera@test.local', 'Meera', 'local')).id;
    await PlayerProfileStore.getInstance().save(meera, 'meera@test.local', { name: 'Meera Iyer', phone: '', duprId: 'MEE777' });
    // Two organisers each added her without a DUPR ID, under different names.
    const aliceCopy = await db.createPlayer('M. Iyer', aliceId);
    const bobCopy = await db.createPlayer('Meera', bobId);
    const [r, s, t] = await Promise.all(['Ravi', 'Sam', 'Tara'].map((n, i) => db.createPlayer(n, aliceId, `L${i}`)));
    const e1 = await db.createEvent('Alice Event', 4, 1, aliceId);
    finished(e1, [aliceCopy.id, r.id], [s.id, t.id], '2026-03-01T10:00:00Z', { scores: [11, 7] });
    const e2 = await db.createEvent('Bob Event', 4, 1, bobId);
    finished(e2, [bobCopy.id, s.id], [r.id, t.id], '2026-03-08T10:00:00Z', { scores: [11, 9] });

    let all = [...(await getBoard()).body.ranked, ...(await getBoard()).body.provisional];
    expect(all.some((e: any) => /Iyer|Meera/.test(e.name))).toBe(false); // no DUPR ID on either copy yet

    e1.addPlayer(aliceCopy); e2.addPlayer(bobCopy);
    expect((await db.linkPlayerToUser(aliceCopy.id, meera)).ok).toBe(true);
    expect((await db.linkPlayerToUser(bobCopy.id, meera)).ok).toBe(true);
    const body = (await getBoard()).body;
    all = [...body.ranked, ...body.provisional];
    expect(all.filter((e: any) => /Iyer|Meera/.test(e.name))).toEqual([
      expect.objectContaining({ name: 'Meera Iyer', games: 2, wins: 2, events: 2 }),
    ]);
  });

  it('filters by year, quarter, city and singles/doubles', async () => {
    const p = await Promise.all(['P1', 'P2', 'P3', 'P4'].map((n, i) => db.createPlayer(n, aliceId, `D${i}`)));
    const e = await db.createEvent('Mixed', 4, 1, aliceId, 'ROTATING_DOUBLES', 'Pune');
    finished(e, [p[0].id, p[1].id], [p[2].id, p[3].id], '2025-11-01T10:00:00Z', { scores: [11, 9] });
    finished(e, [p[0].id, p[2].id], [p[1].id, p[3].id], '2026-01-15T10:00:00Z', { scores: [7, 11] });
    const s = await db.createEvent('Singles', 4, 1, aliceId, 'SINGLES_ROUND_ROBIN', 'Mumbai');
    finished(s, [p[0].id], [p[1].id], '2026-01-20T10:00:00Z', { scores: [11, 2] });

    expect((await getBoard('?year=2026')).body.totalGames).toBe(1);
    expect((await getBoard('?year=2025&quarter=4')).body.totalGames).toBe(1);
    expect((await getBoard('?year=2026&quarter=2')).body.totalGames).toBe(0);
    expect((await getBoard('?city=pune')).body.totalGames).toBe(2);
    expect((await getBoard('?city=Mumbai')).body.totalGames).toBe(0);
    const singles = await getBoard('?type=singles&city=Mumbai');
    expect(singles.body.totalGames).toBe(1);
    expect(singles.body.provisional.map((x: any) => x.name)).toEqual(['P1', 'P2']);

    expect((await getBoard('?quarter=1')).status).toBe(400);
    expect((await getBoard('?type=mixed')).status).toBe(400);
  });

  it('ignores games from events that have not ended', async () => {
    const p = await Promise.all(['A', 'B', 'C', 'D'].map((n, i) => db.createPlayer(n, aliceId, `E${i}`)));
    const done = await db.createEvent('Ended', 4, 1, aliceId, 'ROTATING_DOUBLES', 'Pune');
    finished(done, [p[0].id, p[1].id], [p[2].id, p[3].id], '2026-04-01T10:00:00Z', { scores: [11, 3] });
    const live = await db.createEvent('Test event', 4, 1, aliceId, 'ROTATING_DOUBLES', 'Goa');
    live.start();
    played(live, [p[2].id, p[3].id], [p[0].id, p[1].id], '2026-04-02T10:00:00Z', { scores: [11, 0] });

    let { body } = await getBoard();
    expect(body.totalGames).toBe(1);
    expect(body.options.cities).toEqual(['Pune']);
    expect([...body.ranked, ...body.provisional].find((e: any) => e.name === 'A')).toMatchObject({ wins: 1, losses: 0 });

    // Ended but not yet approved: still excluded.
    live.endedAt = new Date('2026-04-02T12:00:00Z');
    ({ body } = await getBoard());
    expect(body.totalGames).toBe(1);

    live.leaderboardReview = { status: 'APPROVED', by: 'test', at: '2026-04-03T00:00:00Z' };
    ({ body } = await getBoard());
    expect(body.totalGames).toBe(2);
  });

  it('lets only super users approve, reject or reopen ended events, and locks approved scores', async () => {
    const originalEnv = process.env.SUPER_USER_EMAILS;
    process.env.SUPER_USER_EMAILS = 'admin@test.local';
    try {
      const adminId = (await db.createUser('admin@test.local', 'Admin', 'local')).id;
      const admin = signJwt(adminId);
      const alice = signJwt(aliceId);
      const p = await Promise.all(['A', 'B', 'C', 'D'].map((n, i) => db.createPlayer(n, aliceId, `V${i}`)));
      const ev = await db.createEvent('Saturday Social', 4, 1, aliceId, 'ROTATING_DOUBLES', 'Pune');
      ev.start();
      played(ev, [p[0].id, p[1].id], [p[2].id, p[3].id], '2026-05-01T10:00:00Z', { scores: [11, 6] });
      const gameId = ev.gameHistory[0].id;
      const notEnded = await db.createEvent('Still running', 4, 1, aliceId);
      notEnded.start();
      ev.endedAt = new Date('2026-05-01T12:00:00Z');
      await db.persistEvent(ev.id);

      const call = async (method: string, path: string, token: string, body?: unknown) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() as any };
      };

      // Pending by default; organiser sees the status; nothing on the leaderboard yet.
      expect((await call('GET', `/events/${ev.id}/status`, alice)).body.leaderboardStatus).toBe('PENDING');
      expect((await getBoard()).body.totalGames).toBe(0);

      expect((await call('GET', '/admin/leaderboard/events', alice)).status).toBe(403);
      const pending = await call('GET', '/admin/leaderboard/events?status=PENDING', admin);
      expect(pending.body.counts).toEqual({ PENDING: 1, APPROVED: 0, REJECTED: 0 });
      expect(pending.body.events[0]).toMatchObject({
        name: 'Saturday Social', games: 1, players: 4, playersWithDupr: 4, owner: { name: 'Alice' },
      });

      expect((await call('POST', `/admin/leaderboard/events/${notEnded.id}/review`, admin, { status: 'APPROVED' })).status).toBe(400);
      expect((await call('POST', `/admin/leaderboard/events/${ev.id}/review`, alice, { status: 'APPROVED' })).status).toBe(403);

      const approved = await call('POST', `/admin/leaderboard/events/${ev.id}/review`, admin, { status: 'APPROVED' });
      expect(approved.body).toMatchObject({ status: 'APPROVED', review: { by: 'Admin <admin@test.local>' } });
      expect((await getBoard()).body.totalGames).toBe(1);

      // Approved scores are locked for the organiser.
      const edit = await call('POST', `/events/${ev.id}/games/${gameId}/score`, alice, { score_team1: 3, score_team2: 11 });
      expect(edit.status).toBe(409);

      // Back to review unlocks scores and removes the games from the leaderboard.
      await call('POST', `/admin/leaderboard/events/${ev.id}/review`, admin, { status: 'PENDING' });
      expect((await getBoard()).body.totalGames).toBe(0);
      expect((await call('POST', `/events/${ev.id}/games/${gameId}/score`, alice, { score_team1: 3, score_team2: 11 })).status).toBe(200);

      const rejected = await call('POST', `/admin/leaderboard/events/${ev.id}/review`, admin, { status: 'REJECTED', note: 'Test event' });
      expect(rejected.body).toMatchObject({ status: 'REJECTED', review: { note: 'Test event' } });
      expect((await getBoard()).body.totalGames).toBe(0);
      const list = await call('GET', '/events', alice);
      expect(list.body.find((e: any) => e.id === ev.id)).toMatchObject({ leaderboardStatus: 'REJECTED' });
    } finally {
      process.env.SUPER_USER_EMAILS = originalEnv;
    }
  });

  it('ranks only players with the minimum number of games', async () => {
    const p = await Promise.all(['A', 'B', 'C', 'D', 'E'].map((n, i) => db.createPlayer(n, aliceId, `R${i}`)));
    const e = await db.createEvent('Ladder', 4, 1, aliceId);
    for (let i = 0; i < 5; i++) {
      finished(e, [p[0].id, p[1].id], [p[2].id, p[3].id], `2026-03-0${i + 1}T10:00:00Z`, { scores: [11, 4] });
    }
    finished(e, [p[4].id, p[0].id], [p[2].id, p[3].id], '2026-03-09T10:00:00Z', { scores: [11, 8] });

    const { body } = await getBoard();
    expect(body.ranked.map((x: any) => x.name).sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(body.ranked[0].name).toBe('A'); // same as B, plus one extra win
    expect(body.ranked[0].rank).toBe(1);
    expect(body.provisional.map((x: any) => x.name)).toEqual(['E']);
  });

  it('lets the owner set the event city, including after the event has ended', async () => {
    await OrganizerAccessStore.getInstance().decide(aliceId, 'APPROVED', 'test', null);
    const token = signJwt(aliceId);
    const created = await fetch(`${base}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: 'E', totalGamesToPlay: 4, numCourts: 1, city: '  New   Delhi ' }),
    }).then(r => r.json() as any);
    expect(created.city).toBe('New Delhi');

    db.getEvent(created.id)!.endedAt = new Date();
    const patched = await fetch(`${base}/events/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ city: 'Gurugram' }),
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as any).city).toBe('Gurugram');

    const tooLong = await fetch(`${base}/events/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ city: 'x'.repeat(61) }),
    });
    expect(tooLong.status).toBe(400);
  });
});
