import { Database } from '../storage/Database';
import { SchedulingService } from '../services/SchedulingService';
import { buildKnockoutSummary, knockoutMatches, knockoutPlacements, leagueStandings } from '../services/KnockoutService';
import { buildEventStatus } from '../services/eventStatus';
import { createGame, type Game } from '../models/Game';
import { teamKey, type Event } from '../models/Event';
import type { Player } from '../models/Player';

const OWNER = 'test-owner-0000-0000-0000-000000000000';

describe('Knockouts (fixed partner doubles)', () => {
  let db: Database;
  let scheduler: SchedulingService;

  beforeEach(async () => {
    db = Database.getInstance();
    await db.clear();
    scheduler = new SchedulingService();
  });

  async function createLeague(teamCount: number, courts: number, target = 3) {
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

  /** Record a finished league game. */
  function played(event: Event, a: Player[], b: Player[], scores: [number, number]) {
    const game = createGame(event.id, 1, ids(a), ids(b));
    game.gameNumber = event.nextGameNumber++;
    game.started = true;
    game.startedAt = new Date();
    game.completed = true;
    game.completedAt = new Date();
    game.scores = scores;
    event.gameHistory.push(game);
    for (const team of [a, b]) {
      const reg = event.getRegistration(team[0].id)!;
      const count = reg.gamesPlayedCount + 1;
      event.syncTeamRegistration(team[0].id, { gamesPlayedCount: count, status: count >= reg.targetGames ? 'AWAY' : 'WAITING' });
    }
  }

  /**
   * League where T0 > T1 > T2 > T3 > T4 by wins:
   * T0 3 wins, T1 2, T2 2 (worse diff), T3 1, T4 0.
   */
  async function rankedLeague(courts: number) {
    const { event, teams } = await createLeague(5, courts);
    const [T0, T1, T2, T3, T4] = teams;
    played(event, T0, T1, [11, 9]);
    played(event, T0, T2, [11, 5]);
    played(event, T0, T3, [11, 3]);
    played(event, T1, T4, [11, 2]);
    played(event, T1, T3, [11, 8]);
    played(event, T2, T4, [11, 9]);
    played(event, T2, T3, [7, 11]);
    played(event, T3, T4, [9, 11]);
    played(event, T2, T4, [11, 9]);
    return { event, teams };
  }

  /** Start and finish a game with the given score (team1 first). */
  function finish(event: Event, game: Game, scores: [number, number]) {
    expect(scheduler.startGame(event.id, game.id).success).toBe(true);
    return scheduler.endGame(event.id, game.id, { score_team1: scores[0], score_team2: scores[1] });
  }

  const activeOn = (event: Event, courtId: number) => event.games.find(g => !g.completed && g.courtId === courtId);

  it('ranks the league by wins, then point difference, then points scored', async () => {
    const { event, teams } = await rankedLeague(2);
    expect(leagueStandings(event).map(s => s.teamId)).toEqual(
      [idOf(teams[0]), idOf(teams[1]), idOf(teams[2]), idOf(teams[3]), idOf(teams[4])],
    );
  });

  it('semi-finals: 1v4 on court 1, 2v3 on court 2, then the final and 3rd place match follow', async () => {
    const { event, teams } = await rankedLeague(3);
    const [T0, T1, T2, T3] = teams;
    const res = scheduler.startKnockouts(event.id, 'SEMIFINAL', true);
    expect(res.success).toBe(true);
    expect(res.newGames.map(g => [g.knockoutStage, g.courtId])).toEqual([['SF1', 1], ['SF2', 2]]);

    const sf1 = activeOn(event, 1)!;
    const sf2 = activeOn(event, 2)!;
    expect([sideId(sf1.players.team1), sideId(sf1.players.team2)]).toEqual([idOf(T0), idOf(T3)]);
    expect([sideId(sf2.players.team1), sideId(sf2.players.team2)]).toEqual([idOf(T1), idOf(T2)]);

    // League allotment is closed: the spare court has nothing to play, manual allot is refused.
    const spare = scheduler.assignNextGame(event.id, 3);
    expect(spare.success).toBe(false);
    expect(spare.shouldWait).toBe(true);
    expect(scheduler.completePartialGame(event.id, 3, ids(teams[4]), ids(T0)).success).toBe(false);

    // T3 upsets T0; the final waits for the other semi.
    expect(finish(event, sf1, [9, 11]).newGames).toBeUndefined();
    const afterSf2 = finish(event, sf2, [11, 6]);
    expect(afterSf2.newGames!.map(g => [g.knockoutStage, g.courtId])).toEqual([['F', 1], ['3P', 2]]);

    const final = activeOn(event, 1)!;
    const third = activeOn(event, 2)!;
    expect([sideId(final.players.team1), sideId(final.players.team2)]).toEqual([idOf(T3), idOf(T1)]);
    expect([sideId(third.players.team1), sideId(third.players.team2)]).toEqual([idOf(T0), idOf(T2)]);

    finish(event, final, [11, 7]);
    finish(event, third, [11, 4]);
    expect(knockoutPlacements(event)).toEqual({ first: idOf(T3), second: idOf(T1), third: [idOf(T0)] });
    expect(buildKnockoutSummary(event).complete).toBe(true);
    // Knockout results do not change the league table.
    expect(leagueStandings(event)[0].teamId).toBe(idOf(T0));
  });

  it('semi-finals on one court: semi-final 2 follows on court 1, without a 3rd place match', async () => {
    const { event, teams } = await rankedLeague(1);
    const res = scheduler.startKnockouts(event.id, 'SEMIFINAL', false);
    expect(res.newGames.map(g => g.knockoutStage)).toEqual(['SF1']);
    const r1 = finish(event, activeOn(event, 1)!, [11, 5]);
    expect(r1.newGames!.map(g => [g.knockoutStage, g.courtId])).toEqual([['SF2', 1]]);
    const r2 = finish(event, activeOn(event, 1)!, [5, 11]);
    expect(r2.newGames!.map(g => g.knockoutStage)).toEqual(['F']);
    expect(knockoutMatches(event).map(m => m.stage)).toEqual(['SF1', 'SF2', 'F']);
    finish(event, activeOn(event, 1)!, [11, 9]);
    // Without a 3rd place match both losing semi-finalists share 3rd.
    expect(knockoutPlacements(event)).toEqual({ first: idOf(teams[0]), second: idOf(teams[2]), third: [idOf(teams[3]), idOf(teams[1])] });
  });

  it('eliminator: 2v3 first, the winner plays 1st in the final', async () => {
    const { event, teams } = await rankedLeague(2);
    const [T0, T1, T2] = teams;
    const res = scheduler.startKnockouts(event.id, 'ELIMINATOR', true);
    expect(event.knockout!.thirdPlace).toBe(false);
    expect(res.newGames.map(g => [g.knockoutStage, g.courtId])).toEqual([['EL', 1]]);
    const el = activeOn(event, 1)!;
    expect([sideId(el.players.team1), sideId(el.players.team2)]).toEqual([idOf(T1), idOf(T2)]);

    const after = finish(event, el, [8, 11]);
    expect(after.newGames!.map(g => [g.knockoutStage, g.courtId])).toEqual([['F', 1]]);
    const final = activeOn(event, 1)!;
    expect([sideId(final.players.team1), sideId(final.players.team2)]).toEqual([idOf(T0), idOf(T2)]);
    finish(event, final, [11, 13]);
    expect(knockoutPlacements(event)).toEqual({ first: idOf(T2), second: idOf(T0), third: [idOf(T1)] });
  });

  it('finals: the top 2 play on court 1', async () => {
    const { event, teams } = await rankedLeague(4);
    const res = scheduler.startKnockouts(event.id, 'FINAL', false);
    expect(res.newGames.map(g => [g.knockoutStage, g.courtId])).toEqual([['F', 1]]);
    const final = activeOn(event, 1)!;
    expect([sideId(final.players.team1), sideId(final.players.team2)]).toEqual([idOf(teams[0]), idOf(teams[1])]);
    expect(event.getRegistration(teams[0][0].id)!.status).toBe('PLAYING');
  });

  it('waits for games in progress, cancels allotments that have not started', async () => {
    const { event, teams } = await rankedLeague(3);
    const inPlay = createGame(event.id, 2, ids(teams[3]), ids(teams[4]));
    inPlay.started = true;
    event.games.push(inPlay);
    expect(scheduler.startKnockouts(event.id, 'FINAL', false)).toMatchObject({
      success: false,
      reason: 'Finish the game in progress on court 2 first',
    });

    inPlay.started = false; // only allotted now
    event.setTeamStatus(teams[3][0].id, 'PLAYING');
    event.setTeamStatus(teams[4][0].id, 'PLAYING');
    const res = scheduler.startKnockouts(event.id, 'FINAL', false);
    expect(res.success).toBe(true);
    expect(res.removedGames.map(g => g.id)).toEqual([inPlay.id]);
    expect(event.games.some(g => g.id === inPlay.id)).toBe(false);
    expect(event.getRegistration(teams[3][0].id)!.status).toBe('WAITING');
  });

  it('needs enough ranked teams and only runs once', async () => {
    const { event, teams } = await createLeague(4, 2);
    played(event, teams[0], teams[1], [11, 5]);
    played(event, teams[2], teams[1], [11, 5]);
    expect(scheduler.startKnockouts(event.id, 'SEMIFINAL', false).reason).toBe('Needs 4 ranked teams — only 3 teams have played');
    expect(scheduler.startKnockouts(event.id, 'ELIMINATOR', false).success).toBe(true);
    expect(scheduler.startKnockouts(event.id, 'FINAL', false).reason).toBe('Knockouts have already started');
  });

  it('a corrected semi-final result re-allots the final; once the final starts it is locked', async () => {
    const { event, teams } = await rankedLeague(2);
    const [T0, T1, , T3] = teams;
    scheduler.startKnockouts(event.id, 'SEMIFINAL', false);
    const sf1 = activeOn(event, 1)!;
    finish(event, sf1, [11, 5]);
    finish(event, activeOn(event, 2)!, [11, 5]);
    let final = activeOn(event, 1)!;
    expect(sideId(final.players.team1)).toBe(idOf(T0));

    const sf1Done = event.gameHistory.find(g => g.id === sf1.id)!;
    expect(scheduler.editKnockoutScore(event.id, sf1Done, [11, 11]).success).toBe(false); // needs a winner
    const fixed = scheduler.editKnockoutScore(event.id, sf1Done, [5, 11]);
    expect(fixed.success).toBe(true);
    expect(fixed.removedGames!.map(g => g.id)).toEqual([final.id]);
    final = activeOn(event, 1)!;
    expect([sideId(final.players.team1), sideId(final.players.team2)]).toEqual([idOf(T3), idOf(T1)]);
    expect(event.getRegistration(T0[0].id)!.status).not.toBe('PLAYING');

    scheduler.startGame(event.id, final.id);
    expect(scheduler.editKnockoutScore(event.id, sf1Done, [11, 5]).reason).toMatch(/already started/);
    // Same winner, different score: still fine.
    expect(scheduler.editKnockoutScore(event.id, sf1Done, [7, 11]).success).toBe(true);
  });

  it('can go back to the league until a knockout match starts', async () => {
    const { event, teams } = await rankedLeague(2);
    scheduler.startKnockouts(event.id, 'SEMIFINAL', false);
    const back = scheduler.cancelKnockouts(event.id);
    expect(back.success).toBe(true);
    expect(back.removedGames).toHaveLength(2);
    expect(event.knockout).toBeUndefined();
    expect(event.games.filter(g => !g.completed)).toHaveLength(0);
    expect(event.getRegistration(teams[0][0].id)!.status).toBe('AWAY'); // T0 had played its 3 games

    scheduler.startKnockouts(event.id, 'FINAL', false);
    scheduler.startGame(event.id, activeOn(event, 1)!.id);
    expect(scheduler.cancelKnockouts(event.id).reason).toBe('A knockout match has already started');
  });

  describe('singles', () => {
    async function singlesLeague(count: number, courts: number) {
      const event = await db.createEvent('Singles', 3, courts, OWNER, 'SINGLES_ROUND_ROBIN');
      const players: Player[] = [];
      for (let i = 0; i < count; i++) {
        const p = await db.createPlayer(`P${i}`, OWNER);
        event.addPlayer(p);
        players.push(p);
      }
      event.start();
      return { event, players };
    }

    /** Finished 1v1 league game. */
    function playedSingles(event: Event, a: Player, b: Player, scores: [number, number]) {
      const game = createGame(event.id, 1, [a.id], [b.id]);
      game.started = true;
      game.completed = true;
      game.scores = scores;
      event.gameHistory.push(game);
      for (const p of [a, b]) event.getRegistration(p.id)!.gamesPlayedCount++;
    }

    it('seeds players and runs semi-finals with a 3rd place match', async () => {
      const { event, players } = await singlesLeague(5, 2);
      const [P0, P1, P2, P3, P4] = players;
      // P0 3 wins, P1 2, P2 1 (+), P3 1 (−), P4 0.
      playedSingles(event, P0, P1, [11, 9]);
      playedSingles(event, P0, P2, [11, 5]);
      playedSingles(event, P0, P3, [11, 3]);
      playedSingles(event, P1, P4, [11, 2]);
      playedSingles(event, P1, P3, [11, 8]);
      playedSingles(event, P2, P4, [11, 1]);
      playedSingles(event, P3, P4, [11, 9]);
      expect(leagueStandings(event).map(s => s.teamId)).toEqual([P0.id, P1.id, P2.id, P3.id, P4.id]);

      const res = scheduler.startKnockouts(event.id, 'SEMIFINAL', true);
      expect(res.success).toBe(true);
      const sf1 = activeOn(event, 1)!;
      const sf2 = activeOn(event, 2)!;
      expect(sf1.players).toEqual({ team1: [P0.id], team2: [P3.id] });
      expect(sf2.players).toEqual({ team1: [P1.id], team2: [P2.id] });
      expect(event.getRegistration(P0.id)!.status).toBe('PLAYING');
      expect(scheduler.assignNextGame(event.id, 1).success).toBe(false); // league allotment closed

      finish(event, sf1, [11, 7]);
      const after = finish(event, sf2, [6, 11]);
      expect(after.newGames!.map(g => [g.knockoutStage, g.courtId, g.players.team1[0], g.players.team2[0]])).toEqual([
        ['F', 1, P0.id, P2.id],
        ['3P', 2, P3.id, P1.id],
      ]);
      finish(event, activeOn(event, 1)!, [11, 9]);
      finish(event, activeOn(event, 2)!, [4, 11]);
      expect(knockoutPlacements(event)).toEqual({ first: P0.id, second: P2.id, third: [P1.id] });
      expect(buildEventStatus(event).knockout.complete).toBe(true);
    });

    it('runs an eliminator and says "players" when too few have played', async () => {
      const { event, players } = await singlesLeague(3, 1);
      const [P0, P1, P2] = players;
      playedSingles(event, P0, P1, [11, 4]);
      expect(scheduler.startKnockouts(event.id, 'ELIMINATOR', false).reason).toBe('Needs 3 ranked players — only 2 players have played');
      playedSingles(event, P1, P2, [11, 6]);
      scheduler.startKnockouts(event.id, 'ELIMINATOR', false);
      const el = activeOn(event, 1)!;
      expect(el.players).toEqual({ team1: [P1.id], team2: [P2.id] });
      const after = finish(event, el, [11, 13]);
      expect(after.newGames![0].players).toEqual({ team1: [P0.id], team2: [P2.id] });
    });
  });

  it('is not offered for rotating doubles', async () => {
    const event = await db.createEvent('Rotating', 3, 2, OWNER, 'ROTATING_DOUBLES');
    event.start();
    expect(buildEventStatus(event).knockout).toBeUndefined();
    expect(scheduler.startKnockouts(event.id, 'FINAL', false).success).toBe(false);
  });

  it('persists the knockout state and stages across a reload', async () => {
    const { event } = await rankedLeague(2);
    scheduler.startKnockouts(event.id, 'SEMIFINAL', true);
    finish(event, activeOn(event, 1)!, [11, 4]);
    await db.persistEvent(event.id);

    await (db as any).load();
    const reloaded = db.getEvent(event.id)!;
    expect(reloaded.knockout).toMatchObject({ format: 'SEMIFINAL', thirdPlace: true, seeds: event.knockout!.seeds });
    expect(knockoutMatches(reloaded).map(m => [m.stage, !!m.game, !!m.winner])).toEqual([
      ['SF1', true, true], ['SF2', true, false], ['3P', false, false], ['F', false, false],
    ]);
    const status = buildEventStatus(reloaded);
    expect(status.knockout.active).toBe(true);
    expect(status.courts.find((c: any) => c.courtId === 2).game.knockoutStage).toBe('SF2');
  });
});
