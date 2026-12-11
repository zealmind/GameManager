import { Database } from '../storage/Database';
import { SchedulingService } from '../services/SchedulingService';
import { FixedPartnerForecast, LATE_GRACE_MS, matchupKey } from '../services/FixedPartnerForecast';
import { createGame } from '../models/Game';
import type { Event } from '../models/Event';
import type { Player } from '../models/Player';

const OWNER = 'test-owner-0000-0000-0000-000000000000';

describe('Singles look-ahead, late players and forfeits', () => {
  let db: Database;
  let scheduler: SchedulingService;

  beforeEach(async () => {
    db = Database.getInstance();
    await db.clear();
    scheduler = new SchedulingService();
  });

  async function createSingles(count: number, target: number, courts: number) {
    const event = await db.createEvent('Singles', target, courts, OWNER, 'SINGLES_ROUND_ROBIN');
    const players: Player[] = [];
    for (let i = 0; i < count; i++) {
      const p = await db.createPlayer(`P${i}`, OWNER);
      event.addPlayer(p);
      players.push(p);
    }
    event.start();
    return { event, players };
  }

  /** Record a finished 1v1 game directly (bypassing allotment). */
  function playFinished(event: Event, a: Player, b: Player, startedAt = new Date()) {
    const game = createGame(event.id, 1, [a.id], [b.id]);
    game.started = true;
    game.startedAt = startedAt;
    game.completed = true;
    game.completedAt = startedAt;
    game.scores = [11, 5];
    event.gameHistory.push(game);
    for (const p of [a, b]) {
      const reg = event.getRegistration(p.id)!;
      reg.gamesPlayedCount++;
      reg.status = reg.gamesPlayedCount >= reg.targetGames ? 'AWAY' : 'WAITING';
    }
  }

  const pairOf = (g: { players: { team1: string[]; team2: string[] } }) => matchupKey(g.players.team1[0], g.players.team2[0]);

  it('looks ahead: skips the pairing that would force a rematch', async () => {
    // A, B, C, D each need one more game. Allowed pairs: A-B, C-D, A-C.
    // A-C looks best (fewest games played) but leaves B-D, who already met.
    const { event, players } = await createSingles(4, 3, 2);
    const [A, B, C, D] = players;
    playFinished(event, A, D);
    playFinished(event, B, C);
    playFinished(event, B, D);
    event.getRegistration(A.id)!.targetGames = 2;
    event.getRegistration(C.id)!.targetGames = 2;
    for (const p of players) event.getRegistration(p.id)!.status = 'WAITING';

    const result = scheduler.assignNextGame(event.id, 1);
    expect(result.success).toBe(true);
    expect([matchupKey(A.id, B.id), matchupKey(C.id, D.id)]).toContain(pairOf(result.game!));
    expect(result.warning).toBeUndefined();
  });

  it('runs whole round robins with no rematch and everyone reaching the target', async () => {
    let seed = 11;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };

    for (const [count, target, courts] of [[8, 5, 2], [10, 7, 3], [12, 5, 4], [9, 4, 2], [7, 6, 2], [6, 5, 1]]) {
      for (let run = 0; run < 5; run++) {
        await db.clear();
        const { event } = await createSingles(count, target, courts);
        for (let step = 0; step < 500; step++) {
          for (let c = 1; c <= courts; c++) {
            if (event.games.some(g => !g.completed && g.courtId === c)) continue;
            const r = scheduler.assignNextGame(event.id, c);
            if (r.success) {
              r.game!.scores = [11, Math.floor(rand() * 10)];
              scheduler.startGame(event.id, r.game!.id);
            }
          }
          const active = event.games.filter(g => !g.completed);
          if (!active.length) break;
          const done = active[Math.floor(rand() * active.length)];
          expect(scheduler.endGame(event.id, done.id).success).toBe(true);
        }

        const meetings = new Map<string, number>();
        for (const g of event.gameHistory) meetings.set(pairOf(g), (meetings.get(pairOf(g)) || 0) + 1);
        expect(Math.max(...meetings.values())).toBe(1);
        const short = [...event.registrations.values()].filter(r => r.gamesPlayedCount < target).length;
        expect(short).toBeLessThanOrEqual((count * target) % 2);
      }
    }
  });

  it('lets a resting player play again rather than force a rematch', async () => {
    const { event, players } = await createSingles(3, 2, 1);
    const [A, B, C] = players;
    playFinished(event, A, B);
    event.getRegistration(C.id)!.consecutiveGamesPlayed = 2; // resting after back-to-back games
    for (const p of players) event.getRegistration(p.id)!.status = 'WAITING';

    const result = scheduler.assignNextGame(event.id, 1);
    expect(result.success).toBe(true);
    expect([...result.game!.players.team1, ...result.game!.players.team2]).toContain(C.id);
    expect(result.warning).toMatch(/without the usual rest/);
  });

  it('pulls a late player in after the 15-minute grace, flagged away, and cancelling sends them back', async () => {
    const { event, players } = await createSingles(4, 3, 2);
    const [A, B, C, late] = players;
    event.getRegistration(late.id)!.status = 'AWAY';

    const recently = new Date(Date.now() - 5 * 60_000);
    playFinished(event, A, B, recently);
    playFinished(event, C, A, recently);
    playFinished(event, B, C, recently);
    expect(new FixedPartnerForecast(event).neededAbsentTeams()).toHaveLength(0);

    event.gameHistory[0].startedAt = new Date(Date.now() - LATE_GRACE_MS - 60_000);
    expect(new FixedPartnerForecast(event).neededAbsentTeams().map(t => t.id)).toEqual([late.id]);
    const result = scheduler.assignNextGame(event.id, 1);
    expect(result.success).toBe(true);
    const game = result.game!;
    const lateSide = game.players.team1[0] === late.id ? 'team1' : 'team2';
    expect(game.awaySides).toEqual([lateSide]);

    expect(scheduler.cancelGame(event.id, game.id).success).toBe(true);
    expect(event.getRegistration(late.id)!.status).toBe('AWAY');
  });

  it('records forfeits: 11-5 to the player who turned up, 5-11 each when both are absent', async () => {
    const { event } = await createSingles(4, 3, 2);
    const game = scheduler.assignNextGame(event.id, 1).game!;
    expect(scheduler.forfeitGame(event.id, game.id, 'team1').reason).toBe('Both players are here — no forfeit needed');
    game.awaySides = ['team1'];
    expect(scheduler.forfeitGame(event.id, game.id, 'team2').reason).toBe('Only a player marked away can forfeit');
    expect(scheduler.forfeitGame(event.id, game.id, 'team1').success).toBe(true);
    expect(game.scores).toEqual([5, 11]);
    expect(event.getRegistration(game.players.team1[0])!.status).toBe('AWAY');
    expect(event.getRegistration(game.players.team2[0])!.status).toBe('WAITING');
    expect(new FixedPartnerForecast(event).played.has(pairOf(game))).toBe(true);

    const second = scheduler.assignNextGame(event.id, 2).game!;
    second.awaySides = ['team1', 'team2'];
    expect(scheduler.forfeitGame(event.id, second.id, 'both').success).toBe(true);
    expect(second.scores).toEqual([5, 5]);
    for (const pid of [...second.players.team1, ...second.players.team2]) {
      expect(event.getRegistration(pid)!.gamesPlayedCount).toBe(1);
      expect(event.getRegistration(pid)!.status).toBe('AWAY');
    }
  });

  it('warns on a manual pick that repeats or traps the round robin', async () => {
    const { event, players } = await createSingles(4, 3, 2);
    const [A, B] = players;
    playFinished(event, A, B);
    for (const p of players) event.getRegistration(p.id)!.status = 'WAITING';
    const result = scheduler.completePartialGame(event.id, 1, [A.id], [B.id]);
    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/these players have already faced each other 1 time/);
  });
});
