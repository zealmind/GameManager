import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Database } from '../storage/Database';
import { signJwt } from '../middleware/auth';
import { cityFromLocation, parseImportDate } from '../services/ResultsImportService';
import app from '../server';

const HEADER = 'matchType,event,date,playerA1,playerA1DuprId,playerA1ExternalId,playerA2,playerA2DuprId,playerA2ExternalId,playerB1,playerB1DuprId,playerB1ExternalId,playerB2,playerB2DuprId,playerB2ExternalId,teamAGame1,teamBGame1,teamAGame2,teamBGame2,teamAGame3,teamBGame3,teamAGame4,teamBGame4,teamAGame5,teamBGame5,location,scoreType';

/** Minimal CSV parser for test fixtures (handles quoted fields with commas). */
function csvRows(lines: string[]): Record<string, string>[] {
  const split = (line: string) => {
    const out: string[] = [];
    let cur = '';
    let quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if (ch === ',' && !quoted) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const head = split(HEADER);
  return lines.map(l => Object.fromEntries(split(l).map((v, i) => [head[i], v])));
}

// Rows taken from a real DUPR singles upload sheet (including the broken "�" character).
const SAMPLE = [
  'S,Q-Series DUPR SINGLES Tournament,2026-08-29,Yuva Raj,V6YD65,,,,,Santosh G,PP9LVZ,,,,,7,15,,,,,,,,,"goPlay sports hub, Chennai",RALLY',
  'S,Q-Series DUPR SINGLES Tournament,2026-08-29,Sriram Murugavel,P5L4DE,,,,,Srinivas,0X02L4,,,,,15,11,,,,,,,,,"goPlay sports hub, Chennai",RALLY',
  'S,Q-Series DUPR SINGLES � League,2026-08-29,Yuva Raj,V6YD65,,,,,Sriram Murugavel,P5L4DE,,,,,9,15,,,,,,,,,"goPlay sports hub, Chennai",RALLY',
  'S,Q-Series DUPR SINGLES � League,2026-08-29,Santosh G,PP9LVZ,,,,,Subramanian,OWM9WP,,,,,15,14,,,,,,,,,"goPlay sports hub, Chennai",RALLY',
  'S,Q-Series DUPR SINGLES Final,2026-08-29,Amresh Sivaraj,G74WPV,,,,,Santosh G,PP9LVZ,,,,,15,8,,,,,,,,,"goPlay sports hub, Chennai",RALLY',
];

describe('DUPR results import', () => {
  let server: Server;
  let base: string;
  let db: Database;
  let superId: string;
  let aliceId: string;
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
    process.env.SUPER_USER_EMAILS = 'admin@test.local';
    superId = (await db.createUser('admin@test.local', 'Admin', 'local')).id;
    aliceId = (await db.createUser('alice@test.local', 'Alice', 'local')).id;
  });

  async function post(body: unknown, token = signJwt(superId)) {
    const res = await fetch(`${base}/admin/import/results`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  }

  it('previews without writing, then imports every row into the one named event', async () => {
    // Santosh already exists under another organiser: matched by DUPR ID, not duplicated.
    await db.createPlayer('Santosh Ganesan', aliceId, 'pp9lvz');

    const preview = await post({ eventName: 'Q-Series Singles Aug 2026', rows: csvRows(SAMPLE) });
    expect(preview.status).toBe(200);
    expect(preview.body.committed).toBe(false);
    expect(preview.body.errors).toEqual([]);
    expect(preview.body.totals).toMatchObject({ rows: 5, games: 5, newGames: 5, duplicateGames: 0 });
    expect(preview.body.event).toMatchObject({
      name: 'Q-Series Singles Aug 2026', exists: false, type: 'Singles', city: 'Chennai',
      dateFrom: '2026-08-29', dateTo: '2026-08-29',
    });
    expect(preview.body.players.matched).toBe(1);
    expect(preview.body.players.created).toHaveLength(5); // 6 people, Santosh already exists
    expect(db.getAllEvents()).toHaveLength(0);

    const done = await post({ eventName: 'Q-Series Singles Aug 2026', rows: csvRows(SAMPLE), commit: true });
    expect(done.body.committed).toBe(true);
    const events = db.getAllEvents();
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev).toMatchObject({ name: 'Q-Series Singles Aug 2026', source: 'IMPORT', city: 'Chennai', format: 'SINGLES_ROUND_ROBIN' });
    expect(ev.isEnded()).toBe(true);
    expect(ev.gameHistory).toHaveLength(5);
    expect((ev as any).ownerId).toBe(superId);
    expect(db.getAllPlayers().filter(p => p.duprId?.toUpperCase() === 'PP9LVZ')).toHaveLength(1);

    const board = await fetch(`${base}/public/leaderboard?type=singles&year=2026&quarter=3&city=chennai`).then(r => r.json()) as any;
    expect(board.totalGames).toBe(5);
    const santosh = [...board.ranked, ...board.provisional].find((e: any) => e.name === 'Santosh Ganesan');
    expect(santosh).toMatchObject({ games: 3, wins: 2, losses: 1, events: 1 });
  });

  it('adds to an existing imported event by name and skips games already there', async () => {
    await post({ eventName: 'Q-Series Singles', rows: csvRows(SAMPLE), commit: true });

    // Same name in different case/spacing finds the same event; re-upload is all duplicates.
    const again = await post({ eventName: '  q-series   singles ', rows: csvRows(SAMPLE) });
    expect(again.body.event).toMatchObject({ name: 'Q-Series Singles', exists: true });
    expect(again.body.totals).toMatchObject({ games: 5, newGames: 0, duplicateGames: 5 });

    // A later sheet on another date with a 3-game match adds 3 games to the same event.
    const later = 'S,Week 2,2026-10-03,Santosh G,PP9LVZ,,,,,Yuva Raj,V6YD65,,,,,15,3,11,15,15,9,,,,,"goPlay sports hub, Chennai",RALLY';
    const more = await post({ eventName: 'Q-Series Singles', rows: csvRows([...SAMPLE, later]), commit: true });
    expect(more.body.totals).toMatchObject({ newGames: 3, duplicateGames: 5 });
    expect(more.body.event).toMatchObject({ dateFrom: '2026-08-29', dateTo: '2026-10-03' });
    expect(db.getAllEvents()).toHaveLength(1);
    const ev = db.getAllEvents()[0];
    expect(ev.gameHistory).toHaveLength(8);
    expect(ev.endedAt!.toISOString().slice(0, 10)).toBe('2026-10-03');

    // Each game keeps its own date: Q4 has only the 3 later games.
    const q4 = await fetch(`${base}/public/leaderboard?type=singles&year=2026&quarter=4`).then(r => r.json()) as any;
    expect(q4.totalGames).toBe(3);
  });

  it('treats same day + venue + players + score as a duplicate, whatever the event name', async () => {
    // Same match listed twice in one sheet under different round labels, sides swapped.
    const dupInSheet = 'S,Final,2026-08-29,Santosh G,PP9LVZ,,,,,Yuva Raj,V6YD65,,,,,15,7,,,,,,,,,"goPlay sports hub,  Chennai",RALLY';
    const first = await post({ eventName: 'Aug Singles', rows: csvRows([...SAMPLE, dupInSheet]), commit: true });
    expect(first.body.totals).toMatchObject({ games: 6, newGames: 5, duplicateGames: 1 });
    expect(first.body.duplicates).toEqual([
      expect.objectContaining({ line: 7, reason: 'same as line 2 of this sheet' }),
    ]);

    // Same games under another event name: all skipped, nothing created.
    const other = await post({ eventName: 'Some Other Name', rows: csvRows(SAMPLE), commit: true });
    expect(other.body.committed).toBe(false);
    expect(other.body.totals).toMatchObject({ newGames: 0, duplicateGames: 5 });
    expect(other.body.duplicates[0].reason).toBe('already imported in "Aug Singles"');
    expect(other.body.players.created).toEqual([]);
    expect(db.getAllEvents()).toHaveLength(1);

    // A different score, date or venue is a different game.
    const notDup = [
      'S,X,2026-08-29,Yuva Raj,V6YD65,,,,,Santosh G,PP9LVZ,,,,,9,15,,,,,,,,,"goPlay sports hub, Chennai",RALLY',
      'S,X,2026-08-30,Yuva Raj,V6YD65,,,,,Santosh G,PP9LVZ,,,,,7,15,,,,,,,,,"goPlay sports hub, Chennai",RALLY',
      'S,X,2026-08-29,Yuva Raj,V6YD65,,,,,Santosh G,PP9LVZ,,,,,7,15,,,,,,,,,"Other club, Chennai",RALLY',
    ];
    const res = await post({ eventName: 'Aug Singles', rows: csvRows(notDup) });
    expect(res.body.totals).toMatchObject({ newGames: 3, duplicateGames: 0 });
  });

  it('refuses the name of an event run in the app', async () => {
    await db.createEvent('Friday Singles', 4, 2, superId, 'SINGLES_ROUND_ROBIN');
    const res = await post({ eventName: 'friday singles', rows: csvRows(SAMPLE), commit: true });
    expect(res.body.committed).toBe(false);
    expect(res.body.errors[0].message).toMatch(/run in the app/);
    expect(db.getAllEvents()[0].gameHistory).toHaveLength(0);
  });

  it('reports row errors and refuses to commit anything', async () => {
    const bad = [
      ...SAMPLE.slice(0, 1),
      'S,Bad,2026-02-30,A,AAA111,,,,,B,BBB222,,,,,15,3,,,,,,,,,"x, Pune",RALLY',
      'S,Bad,2026-03-01,A,AAA111,,,,,B,BBB222,,,,,15,15,,,,,,,,,"x, Pune",RALLY',
      'D,Bad,2026-03-01,A,AAA111,,,,,B,BBB222,,,,,15,3,,,,,,,,,"x, Pune",RALLY',
      'S,Bad,2026-03-01,A,AAA111,,,,,A again,AAA111,,,,,15,3,,,,,,,,,"x, Pune",RALLY',
    ];
    const res = await post({ eventName: 'Bad sheet', rows: csvRows(bad), commit: true });
    expect(res.body.committed).toBe(false);
    expect(res.body.errors.map((e: any) => e.line)).toEqual([3, 4, 5, 6]);
    expect(db.getAllEvents()).toHaveLength(0);
  });

  it('is limited to super users, needs an event name and allows a city override', async () => {
    expect((await post({ eventName: 'X', rows: csvRows(SAMPLE) }, signJwt(aliceId))).status).toBe(403);
    expect((await post({ rows: csvRows(SAMPLE) })).status).toBe(400);
    const res = await post({ eventName: 'X', rows: csvRows(SAMPLE.slice(0, 1)), city: 'Bengaluru' });
    expect(res.body.event.city).toBe('Bengaluru');
  });

  it('parses common date formats and derives city from location', () => {
    expect(parseImportDate('2026-08-29')).toBe('2026-08-29');
    expect(parseImportDate('29/08/2026')).toBe('2026-08-29');
    expect(parseImportDate('46263')).toBe('2026-08-29');
    expect(parseImportDate('2026-02-30')).toBeUndefined();
    expect(cityFromLocation('goPlay sports hub, Chennai')).toBe('Chennai');
    expect(cityFromLocation('goPlay, Chennai, India')).toBe('Chennai');
    expect(cityFromLocation('Somewhere')).toBeUndefined();
  });
});
