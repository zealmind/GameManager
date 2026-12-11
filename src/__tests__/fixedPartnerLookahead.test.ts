import { Database } from '../storage/Database';
import { SchedulingService } from '../services/SchedulingService';
import { canComplete, FixedPartnerForecast, LATE_GRACE_MS, matchupKey } from '../services/FixedPartnerForecast';
import { createGame } from '../models/Game';
import { teamKey, type Event } from '../models/Event';
import type { Player } from '../models/Player';

const OWNER = 'test-owner-0000-0000-0000-000000000000';

describe('Fixed partner look-ahead, late teams and forfeits', () => {
  let db: Database;
  let scheduler: SchedulingService;

  beforeEach(async () => {
    db = Database.getInstance();
    await db.clear();
    scheduler = new SchedulingService();
  });

  async function createLeague(teamCount: number, target: number, courts: number) {
    const event = await db.createEvent('League', target, courts, OWNER, 'FIXED_PARTNER_DOUBLES');
    const teams: Player[][] = [];
    for (let i = 0; i < teamCount; i++) {
      const a = await db.createPlayer(`T${i} A`, OWNER);
      const b = await db.createPlayer(`T${i} B`, OWNER);
      event.addTeam(a, b);
      teams.push([a, b]);
    }
    event.start();
    return { event, teams };
  }

  const ids = (team: Player[]) => team.map(p => p.id);
  const idOf = (team: Player[]) => teamKey(team[0].id, team[1].id);
  const sideId = (side: string[]) => teamKey(side[0], side[1]);

  /** Record a finished game directly (bypassing allotment). */
  function playFinished(event: Event, a: Player[], b: Player[], startedAt = new Date()) {
    const game = createGame(event.id, 1, ids(a), ids(b));
    game.started = true;
    game.startedAt = startedAt;
    game.completed = true;
    game.completedAt = startedAt;
    game.scores = [11, 5];
    event.gameHistory.push(game);
    for (const team of [a, b]) {
      const reg = event.getRegistration(team[0].id)!;
      const count = reg.gamesPlayedCount + 1;
      event.syncTeamRegistration(team[0].id, {
        gamesPlayedCount: count,
        status: count >= reg.targetGames ? 'AWAY' : 'WAITING',
        priority: 5,
      });
    }
  }

  /** Put a game on court (started, not finished). */
  function playOnCourt(event: Event, courtId: number, a: Player[], b: Player[]) {
    const game = createGame(event.id, courtId, ids(a), ids(b));
    game.started = true;
    game.startedAt = new Date();
    event.games.push(game);
    for (const team of [a, b]) event.setTeamStatus(team[0].id, 'PLAYING');
    return game;
  }

  it('canComplete finds a rematch-free finish and spots a dead end', () => {
    const rem = new Map([['A', 1], ['B', 1], ['C', 1], ['D', 1]]);
    expect(canComplete(rem, new Set([matchupKey('A', 'B')]), 0)).toBe(true); // A-C, B-D
    expect(canComplete(rem, new Set([matchupKey('A', 'B'), matchupKey('A', 'C'), matchupKey('A', 'D')]), 0)).toBe(false);
  });

  it('replays the "Deleteme" decision and avoids the forced rematch', async () => {
    // 12 teams, 5 games each, 4 courts — the real game order up to the bad decision.
    const { event, teams } = await createLeague(12, 5, 4);
    const [Ch, Cr, Ar, Ha, Ko, Hs, Ad, Ra, Go, Sa, Ja, Pr] = teams;
    const finished: Array<[Player[], Player[]]> = [
      [Ch, Cr], [Ar, Ha], [Ko, Hs], [Ad, Ra], [Go, Sa], [Ar, Ch], [Ja, Pr], [Ad, Cr],
      [Go, Ha], [Ko, Ch], [Ja, Hs], [Pr, Cr], [Ra, Ha], [Sa, Ko], [Pr, Ad], [Hs, Go],
      [Ra, Sa], [Ar, Ja], [Ra, Ch], [Go, Cr], [Ar, Ko], [Ad, Ja], [Ha, Ch], [Hs, Ha],
      [Pr, Ko],
    ];
    for (const [a, b] of finished) playFinished(event, a, b);
    playOnCourt(event, 2, Sa, Pr);
    playOnCourt(event, 3, Cr, Ar);
    playOnCourt(event, 4, Ja, Ra);

    // Waiting: Harish/Naren, Adhithya/Anish, Gopal/Achyuth (4 games each).
    // The old scheduler paired Harish vs Adhithya, leaving Gopal vs Sahil — a rematch.
    const result = scheduler.assignNextGame(event.id, 1);
    expect(result.success).toBe(true);
    const pair = new Set([sideId(result.game!.players.team1), sideId(result.game!.players.team2)]);
    expect(pair).toEqual(new Set([idOf(Go), idOf(Ad)]));
    expect(result.warning).toBeUndefined();
  });

  it('runs whole leagues with no rematch and every team reaching its target', async () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };

    for (const [teamCount, target, courts] of [[12, 5, 4], [10, 5, 3], [8, 7, 2], [12, 11, 4], [9, 4, 2]]) {
      for (let run = 0; run < 6; run++) {
        await db.clear();
        const { event } = await createLeague(teamCount, target, courts);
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
        for (const g of event.gameHistory) {
          const key = matchupKey(sideId(g.players.team1), sideId(g.players.team2));
          meetings.set(key, (meetings.get(key) || 0) + 1);
        }
        expect(Math.max(...meetings.values())).toBe(1);
        const short = event.getTeams().filter(t => t.gamesPlayed < target).length;
        expect(short).toBeLessThanOrEqual((teamCount * target) % 2);
      }
    }
  });

  it('records a forfeit: the team that turned up wins 11-5, the absent team stays away', async () => {
    const { event, teams } = await createLeague(4, 3, 2);
    const result = scheduler.assignNextGame(event.id, 1);
    const game = result.game!;
    const absentSide = 'team2';
    // Both teams here: no forfeit possible.
    expect(scheduler.forfeitGame(event.id, game.id, absentSide).success).toBe(false);
    game.awaySides = ['team2'];
    // Only the away side can forfeit.
    expect(scheduler.forfeitGame(event.id, game.id, 'team1').success).toBe(false);
    expect(scheduler.forfeitGame(event.id, game.id, 'both').success).toBe(false);
    const forfeit = scheduler.forfeitGame(event.id, game.id, absentSide);
    expect(forfeit.success).toBe(true);
    expect(game.scores).toEqual([11, 5]);
    expect(game.forfeit).toBe('team2');
    expect(event.gameHistory).toHaveLength(1);

    const present = event.getRegistration(game.players.team1[0])!;
    const absent = event.getRegistration(game.players.team2[0])!;
    expect(present.gamesPlayedCount).toBe(1);
    expect(absent.gamesPlayedCount).toBe(1);
    expect(present.status).toBe('WAITING');
    expect(absent.status).toBe('AWAY');
    expect(event.getRegistration(game.players.team2[1])!.status).toBe('AWAY');

    // They count as having met: the forecast treats the pair as played.
    const forecast = new FixedPartnerForecast(event);
    expect(forecast.played.has(matchupKey(sideId(game.players.team1), sideId(game.players.team2)))).toBe(true);
    expect(teams).toHaveLength(4);
  });

  it('records a double forfeit: both teams lose a game and stay away', async () => {
    const { event } = await createLeague(4, 3, 2);
    const game = scheduler.assignNextGame(event.id, 1).game!;
    game.awaySides = ['team1', 'team2'];
    expect(scheduler.forfeitGame(event.id, game.id, 'both').success).toBe(true);
    expect(game.forfeit).toBe('both');
    for (const pid of [...game.players.team1, ...game.players.team2]) {
      const reg = event.getRegistration(pid)!;
      expect(reg.gamesPlayedCount).toBe(1);
      expect(reg.status).toBe('AWAY');
    }
  });

  it('rejects forfeits outside fixed partner doubles', async () => {
    const event = await db.createEvent('Rotating', 5, 1, OWNER);
    for (let i = 0; i < 4; i++) event.addPlayer(await db.createPlayer(`P${i}`, OWNER));
    event.start();
    const game = scheduler.assignNextGame(event.id, 1).game!;
    game.awaySides = ['team1'];
    expect(scheduler.forfeitGame(event.id, game.id, 'team1').success).toBe(false);
  });

  it('pulls a late team in only after the 15-minute grace, once it has fallen behind', async () => {
    const { event, teams } = await createLeague(4, 3, 2);
    const late = teams[3];
    event.setTeamStatus(late[0].id, 'AWAY');

    const longAgo = new Date(Date.now() - LATE_GRACE_MS - 60_000);
    const recently = new Date(Date.now() - 5 * 60_000);

    // Within grace: the late team is not considered even though it is behind.
    playFinished(event, teams[0], teams[1], recently);
    playFinished(event, teams[2], teams[0], recently);
    playFinished(event, teams[1], teams[2], recently);
    expect(new FixedPartnerForecast(event).neededAbsentTeams()).toHaveLength(0);

    // After grace the late team is needed and gets allotted, flagged as away.
    event.gameHistory[0].startedAt = longAgo;
    expect(new FixedPartnerForecast(event).neededAbsentTeams().map(t => t.id)).toEqual([idOf(late)]);
    const result = scheduler.assignNextGame(event.id, 1);
    expect(result.success).toBe(true);
    const game = result.game!;
    const lateSide = sideId(game.players.team1) === idOf(late) ? 'team1' : 'team2';
    expect(game.awaySides).toEqual([lateSide]);
    expect(result.warning).toBeUndefined();

    // Cancelling the allotment sends the late team back to AWAY, the other team to WAITING.
    expect(scheduler.cancelGame(event.id, game.id).success).toBe(true);
    expect(event.getRegistration(late[0].id)!.status).toBe('AWAY');
    const otherSide = lateSide === 'team1' ? 'team2' : 'team1';
    expect(event.getRegistration(game.players[otherSide][0])!.status).toBe('WAITING');
  });

  it('Mark Available clears the away flag so cancelling no longer sends the team away, and forfeit is refused', async () => {
    const { event, teams } = await createLeague(4, 3, 2);
    const game = scheduler.assignNextGame(event.id, 1).game!;
    game.awaySides = ['team1'];
    expect(scheduler.markSideAvailable(event.id, game.id, 'team2').success).toBe(false);
    expect(scheduler.markSideAvailable(event.id, game.id, 'team1').success).toBe(true);
    expect(game.awaySides).toBeUndefined();
    expect(scheduler.forfeitGame(event.id, game.id, 'team1').success).toBe(false);
    expect(scheduler.cancelGame(event.id, game.id).success).toBe(true);
    expect(event.getRegistration(game.players.team1[0])!.status).toBe('WAITING');
    expect(teams).toHaveLength(4);
  });

  it('starting the game clears the away flag', async () => {
    const { event } = await createLeague(4, 3, 2);
    const game = scheduler.assignNextGame(event.id, 1).game!;
    game.awaySides = ['team2'];
    expect(scheduler.startGame(event.id, game.id).success).toBe(true);
    expect(game.awaySides).toBeUndefined();
    expect(scheduler.forfeitGame(event.id, game.id, 'team2').success).toBe(false);
  });

  it('does not pull a team on a break until it runs out of spare rounds', async () => {
    const { event, teams } = await createLeague(6, 5, 2);
    playFinished(event, teams[0], teams[1]);
    event.setTeamStatus(teams[0][0].id, 'AWAY'); // took a break after one game
    // 6 teams × 5 = 15 games on 2 courts = 8 rounds; team 0 needs 4 more: spare rounds left.
    expect(new FixedPartnerForecast(event).neededAbsentTeams()).toHaveLength(0);
  });

  it('waits for a team on court rather than forcing a rematch', async () => {
    const { event, teams } = await createLeague(4, 3, 2);
    const [A, B, C, D] = teams;
    playFinished(event, A, B);
    playFinished(event, C, D);
    playFinished(event, A, C);
    playOnCourt(event, 2, B, D);
    // Waiting: A and C (already met). After B-D ends, A-D and B-C finish everyone.
    const result = scheduler.assignNextGame(event.id, 1);
    expect(result.success).toBe(false);
    expect(result.shouldWait).toBe(true);
    expect(result.reason).toMatch(/rematch/);
  });
});
