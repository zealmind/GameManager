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

  it('previews without writing, then imports into ended events that feed the leaderboard', async () => {
    // Santosh already exists under another organiser: matched by DUPR ID, not duplicated.
    await db.createPlayer('Santosh Ganesan', aliceId, 'pp9lvz');

    const preview = await post({ rows: csvRows(SAMPLE) });
    expect(preview.status).toBe(200);
    expect(preview.body.committed).toBe(false);
    expect(preview.body.errors).toEqual([]);
    expect(preview.body.totals).toMatchObject({ rows: 5, games: 5, newGames: 5, duplicateGames: 0 });
    expect(preview.body.events.map((e: any) => e.name)).toEqual([
      'Q-Series DUPR SINGLES Tournament',
      'Q-Series DUPR SINGLES - League',
      'Q-Series DUPR SINGLES Final',
    ]);
    expect(preview.body.events.every((e: any) => e.city === 'Chennai' && e.type === 'Singles')).toBe(true);
    expect(preview.body.players.matched).toBe(1);
    expect(preview.body.players.created).toHaveLength(5); // 6 people, Santosh already exists
    expect(db.getAllEvents()).toHaveLength(0);

    const done = await post({ rows: csvRows(SAMPLE), commit: true });
    expect(done.body.committed).toBe(true);
    const events = db.getAllEvents();
    expect(events).toHaveLength(3);
    const league = events.find(e => e.name === 'Q-Series DUPR SINGLES - League')!;
    expect(league).toMatchObject({ source: 'IMPORT', city: 'Chennai', format: 'SINGLES_ROUND_ROBIN' });
    expect(league.isEnded()).toBe(true);
    expect(league.gameHistory).toHaveLength(2);
    expect((league as any).ownerId).toBe(superId);
    // Existing shared player reused (one Santosh, carrying the existing record).
    expect(db.getAllPlayers().filter(p => p.duprId?.toUpperCase() === 'PP9LVZ')).toHaveLength(1);

    const board = await fetch(`${base}/public/leaderboard?type=singles&year=2026&quarter=3&city=chennai`).then(r => r.json()) as any;
    expect(board.totalGames).toBe(5);
    const santosh = [...board.ranked, ...board.provisional].find((e: any) => e.name === 'Santosh Ganesan');
    expect(santosh).toMatchObject({ games: 3, wins: 2, losses: 1, events: 3 });
  });

  it('skips games already imported when the same sheet is uploaded again', async () => {
    await post({ rows: csvRows(SAMPLE), commit: true });
    const again = await post({ rows: csvRows(SAMPLE) });
    expect(again.body.totals).toMatchObject({ games: 5, newGames: 0, duplicateGames: 5 });
    expect(again.body.events.every((e: any) => e.exists)).toBe(true);

    const extra = 'S,Q-Series DUPR SINGLES Final,2026-08-29,Santosh G,PP9LVZ,,,,,Yuva Raj,V6YD65,,,,,15,3,11,15,15,9,,,,,"goPlay sports hub, Chennai",RALLY';
    const more = await post({ rows: csvRows([...SAMPLE, extra]), commit: true });
    expect(more.body.totals).toMatchObject({ newGames: 3, duplicateGames: 5 });
    expect(db.getAllEvents()).toHaveLength(3);
    expect(db.getAllEvents().find(e => e.name.endsWith('Final'))!.gameHistory).toHaveLength(4);
  });

  it('reports row errors and refuses to commit anything', async () => {
    const bad = [
      ...SAMPLE.slice(0, 1),
      'S,Bad,2026-02-30,A,AAA111,,,,,B,BBB222,,,,,15,3,,,,,,,,,"x, Pune",RALLY',
      'S,Bad,2026-03-01,A,AAA111,,,,,B,BBB222,,,,,15,15,,,,,,,,,"x, Pune",RALLY',
      'D,Bad,2026-03-01,A,AAA111,,,,,B,BBB222,,,,,15,3,,,,,,,,,"x, Pune",RALLY',
      'S,Bad,2026-03-01,A,AAA111,,,,,A again,AAA111,,,,,15,3,,,,,,,,,"x, Pune",RALLY',
    ];
    const res = await post({ rows: csvRows(bad), commit: true });
    expect(res.body.committed).toBe(false);
    expect(res.body.errors.map((e: any) => e.line)).toEqual([3, 4, 5, 6]);
    expect(db.getAllEvents()).toHaveLength(0);
  });

  it('is limited to super users and allows a city override', async () => {
    expect((await post({ rows: csvRows(SAMPLE) }, signJwt(aliceId))).status).toBe(403);
    const res = await post({ rows: csvRows(SAMPLE.slice(0, 1)), city: 'Bengaluru' });
    expect(res.body.events[0].city).toBe('Bengaluru');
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
