import { Database } from '../storage/Database';
import { SchedulingService } from '../services/SchedulingService';
import { LATE_GRACE_MS } from '../services/FixedPartnerForecast';
import { createGame } from '../models/Game';
import type { Event } from '../models/Event';
import type { Player } from '../models/Player';

const OWNER = 'test-owner-0000-0000-0000-000000000000';

describe('Rotating doubles: players 15+ minutes late', () => {
  let db: Database;
  let scheduler: SchedulingService;

  beforeEach(async () => {
    db = Database.getInstance();
    await db.clear();
    scheduler = new SchedulingService();
  });

  /** 13 players on 3 courts, 1 late (AWAY from the start); the first game started `startedAgoMs` ago. */
  async function setup(startedAgoMs: number) {
    const event = await db.createEvent('Rotating', 5, 3, OWNER, 'ROTATING_DOUBLES');
    const players: Player[] = [];
    for (let i = 0; i < 13; i++) {
      const p = await db.createPlayer(`P${i}`, OWNER);
      event.addPlayer(p);
      players.push(p);
    }
    event.start();
    const late = players[12];
    event.getRegistration(late.id)!.status = 'AWAY';
    // A first game is on court 3, so the grace clock has started.
    const first = createGame(event.id, 3, [players[0].id, players[1].id], [players[2].id, players[3].id]);
    first.started = true;
    first.startedAt = new Date(Date.now() - startedAgoMs);
    event.games.push(first);
    for (const p of players.slice(0, 4)) event.getRegistration(p.id)!.status = 'PLAYING';
    return { event, players, late };
  }

  const inGame = (event: Event, gameId: string, playerId: string) => {
    const g = event.games.find(x => x.id === gameId)!;
    return [...g.players.team1, ...g.players.team2].includes(playerId);
  };

  it('leaves a late player alone during the 15-minute grace', async () => {
    const { event, late } = await setup(5 * 60_000);
    const r = scheduler.assignNextGame(event.id, 1);
    expect(r.success).toBe(true);
    expect(inGame(event, r.game!.id, late.id)).toBe(false);
    expect(r.game!.awaySides).toBeUndefined();
  });

  it('after the grace puts the late player into the next allotment, flagged away by name', async () => {
    const { event, late } = await setup(LATE_GRACE_MS + 60_000);
    const r = scheduler.assignNextGame(event.id, 1);
    expect(r.success).toBe(true);
    const g = r.game!;
    expect(inGame(event, g.id, late.id)).toBe(true);
    expect(g.awayPlayerIds).toEqual([late.id]);
    const side = g.players.team1.includes(late.id) ? 'team1' : 'team2';
    expect(g.awaySides).toEqual([side]);
    expect(event.getRegistration(late.id)!.status).toBe('PLAYING');

    // Cancelling the allotment: only the late player goes back to AWAY, not their partner.
    const partner = g.players[side].find(pid => pid !== late.id)!;
    scheduler.cancelGame(event.id, g.id);
    expect(event.getRegistration(late.id)!.status).toBe('AWAY');
    expect(event.getRegistration(partner)!.status).toBe('WAITING');
  });

  it('Mark Available: the game goes ahead as normal and forfeit is refused', async () => {
    const { event, late } = await setup(LATE_GRACE_MS + 60_000);
    const g = scheduler.assignNextGame(event.id, 1).game!;
    const side = g.players.team1.includes(late.id) ? 'team1' : 'team2';
    expect(scheduler.markSideAvailable(event.id, g.id, side).success).toBe(true);
    expect(g.awaySides).toBeUndefined();
    expect(g.awayPlayerIds).toBeUndefined();
    expect(scheduler.forfeitGame(event.id, g.id, side).success).toBe(false);
    expect(scheduler.startGame(event.id, g.id).success).toBe(true);
  });

  it('forfeit cancels the match, costs the late player a game and benches them for 2 allotments', async () => {
    const { event, late } = await setup(LATE_GRACE_MS + 60_000);
    const g = scheduler.assignNextGame(event.id, 1).game!;
    const side = g.players.team1.includes(late.id) ? 'team1' : 'team2';
    const other = side === 'team1' ? 'team2' : 'team1';
    expect(scheduler.forfeitGame(event.id, g.id, other).reason).toBe('Only a player marked away can forfeit');

    const res = scheduler.forfeitGame(event.id, g.id, side);
    expect(res.success).toBe(true);
    expect(res.cancelled).toBe(true);
    expect(event.games.some(x => x.id === g.id)).toBe(false);
    expect(event.gameHistory).toHaveLength(0); // no result recorded
    for (const pid of [...g.players.team1, ...g.players.team2]) {
      if (pid !== late.id) expect(event.getRegistration(pid)!.status).toBe('WAITING');
    }
    const reg = event.getRegistration(late.id)!;
    expect(reg).toMatchObject({ status: 'AWAY', targetGames: 4, forfeitedGames: 1, skipAllotments: 2, gamesPlayedCount: 0 });

    // Even if they turn up now, they sit out the next two allotments.
    reg.status = 'WAITING';
    const a1 = scheduler.assignNextGame(event.id, 1);
    expect(inGame(event, a1.game!.id, late.id)).toBe(false);
    expect(a1.updatedRegistrations).toEqual([late.id]);
    expect(reg.skipAllotments).toBe(1);
    const a2 = scheduler.assignNextGame(event.id, 2);
    expect(inGame(event, a2.game!.id, late.id)).toBe(false);
    expect(reg.skipAllotments).toBeUndefined();

    // Third allotment: available again.
    scheduler.endGame(event.id, a1.game!.id, { score_team1: 11, score_team2: 4 }) ;
    expect(scheduler.getAvailablePlayers(event).some(p => p.id === late.id)).toBe(true);
  });

  it('still late after sitting out: put into the next allotment again', async () => {
    const { event, late } = await setup(LATE_GRACE_MS + 60_000);
    const g = scheduler.assignNextGame(event.id, 1).game!;
    scheduler.forfeitGame(event.id, g.id, g.players.team1.includes(late.id) ? 'team1' : 'team2');
    const a1 = scheduler.assignNextGame(event.id, 1).game!;
    const a2 = scheduler.assignNextGame(event.id, 2).game!;
    expect(inGame(event, a1.id, late.id) || inGame(event, a2.id, late.id)).toBe(false);
    for (const x of [a1, a2]) {
      scheduler.startGame(event.id, x.id);
      scheduler.endGame(event.id, x.id, { score_team1: 11, score_team2: 6 });
    }
    const again = scheduler.assignNextGame(event.id, 1).game!;
    expect(again.awayPlayerIds).toEqual([late.id]);
  });

  it('a change to games per player keeps the forfeited game off', async () => {
    const { event, late } = await setup(LATE_GRACE_MS + 60_000);
    const g = scheduler.assignNextGame(event.id, 1).game!;
    scheduler.forfeitGame(event.id, g.id, g.players.team1.includes(late.id) ? 'team1' : 'team2');
    expect(event.updateParameters({ totalGamesToPlay: 7 }).ok).toBe(true);
    expect(event.getRegistration(late.id)!.targetGames).toBe(6);
    const onTime = [...g.players.team1, ...g.players.team2].find(p => p !== late.id)!;
    expect(event.getRegistration(onTime)!.targetGames).toBe(7);
  });

  it('persists the late forfeit across a reload', async () => {
    const { event, late } = await setup(LATE_GRACE_MS + 60_000);
    const g = scheduler.assignNextGame(event.id, 1).game!;
    scheduler.forfeitGame(event.id, g.id, g.players.team1.includes(late.id) ? 'team1' : 'team2');
    const pending = scheduler.assignNextGame(event.id, 2).game!; // allotted, not started
    await db.persistEvent(event.id);
    await (db as any).load();
    const reloaded = db.getEvent(event.id)!;
    expect(reloaded.getRegistration(late.id)).toMatchObject({ forfeitedGames: 1, skipAllotments: 1, targetGames: 4 });
    expect(reloaded.games.find(x => x.id === pending.id)).toBeDefined();
  });
});
