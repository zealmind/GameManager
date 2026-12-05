import { Database } from '../storage/Database';
import {
  DEFAULT_KOC_SETTINGS,
  checkPlayerCount,
  computeKocStandings,
  computeNextLineup,
  normalizeKocSettings,
  recommendKocSettings,
  seatCapacity,
  seedFirstRound,
  splitKocTeams,
  type KocCourtResult,
  type KocSettings,
} from '../models/KingOfCourts';
import {
  allotKocRound,
  cancelKocAllotment,
  endKocRound,
  getKocPhase,
  buildKocSummary,
  clearKocPlan,
  setKocPlacement,
  setKocWinner,
  startKocRound,
  swapKocPlayers,
} from '../services/KingOfCourtsService';
import type { Event } from '../models/Event';

const OWNER = 'test-owner-koc';

/** Deterministic RNG (mulberry32). */
function seeded(seed: number) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function allCombos(): KocSettings[] {
  const out: KocSettings[] = [];
  for (const courtDemotionWait of [true, false])
    for (const topWinnerWait of [true, false])
      for (const bottomLoserWait of [true, false])
        for (const demoteToBottomWait of [true, false]) {
          const s = normalizeKocSettings({ courtDemotionWait, topWinnerWait, bottomLoserWait, demoteToBottomWait, crownStartRound: 1 });
          if (!out.some(o => JSON.stringify(o) === JSON.stringify(s))) out.push(s);
        }
  return out;
}

describe('King of the Courts engine', () => {
  it('computes seat capacity for 3 courts', () => {
    const s = (o: Partial<KocSettings>) => normalizeKocSettings({ ...DEFAULT_KOC_SETTINGS, ...o });
    expect(seatCapacity(s({}), 3)).toBe(20);
    expect(seatCapacity(s({ topWinnerWait: false }), 3)).toBe(18);
    expect(seatCapacity(s({ demoteToBottomWait: false }), 3)).toBe(18);
    expect(seatCapacity(s({ courtDemotionWait: false }), 3)).toBe(16);
    expect(seatCapacity(s({ courtDemotionWait: false, topWinnerWait: false, bottomLoserWait: false }), 3)).toBe(12);
  });

  it('forces demote-to-bottom to No wait when demotion or bottom loser is No wait', () => {
    expect(normalizeKocSettings({ ...DEFAULT_KOC_SETTINGS, courtDemotionWait: false }).demoteToBottomWait).toBe(false);
    expect(normalizeKocSettings({ ...DEFAULT_KOC_SETTINGS, bottomLoserWait: false }).demoteToBottomWait).toBe(false);
  });

  it('validates player counts', () => {
    expect(checkPlayerCount(DEFAULT_KOC_SETTINGS, 3, 19).ok).toBe(false);
    expect(checkPlayerCount(DEFAULT_KOC_SETTINGS, 3, 20).ok).toBe(true);
    expect(checkPlayerCount(DEFAULT_KOC_SETTINGS, 3, 23)).toMatchObject({ ok: true, extras: 3 });
    const noBottomWait = normalizeKocSettings({ ...DEFAULT_KOC_SETTINGS, bottomLoserWait: false });
    expect(checkPlayerCount(noBottomWait, 3, seatCapacity(noBottomWait, 3) + 1).ok).toBe(false);
    expect(checkPlayerCount(DEFAULT_KOC_SETTINGS, 2, 40).ok).toBe(false);
  });

  it('recommends settings that fit the player count', () => {
    for (let players = 12; players <= 30; players++) {
      const rec = recommendKocSettings(3, players);
      if (players === 13) {
        expect(rec).toBeNull();
        continue;
      }
      expect(rec).not.toBeNull();
      expect(checkPlayerCount(rec!, 3, players).ok).toBe(true);
    }
    expect(recommendKocSettings(3, 11)).toBeNull();
    expect(seatCapacity(recommendKocSettings(3, 18)!, 3)).toBe(18);
    expect(recommendKocSettings(3, 25)).toMatchObject({ courtDemotionWait: true, topWinnerWait: true, bottomLoserWait: true, demoteToBottomWait: true });
  });

  it('never pairs last-round partners when avoidable', () => {
    const last = new Map([['a', 'b'], ['b', 'a'], ['c', 'd'], ['d', 'c']]);
    for (let i = 0; i < 20; i++) {
      const { team1, team2 } = splitKocTeams(['a', 'b', 'c', 'd'], last, new Map(), seeded(i));
      for (const t of [team1, team2]) {
        const set = new Set(t);
        expect(set.has('a') && set.has('b')).toBe(false);
        expect(set.has('c') && set.has('d')).toBe(false);
      }
    }
  });

  describe.each(allCombos().map(s => [JSON.stringify(s), s] as const))('ladder invariants %s', (_label, settings) => {
    for (const extras of [0, 3]) {
      const courts = 4;
      const seats = seatCapacity(settings, courts);
      const players = seats + (settings.bottomLoserWait ? extras : 0);
      if (extras > 0 && !settings.bottomLoserWait) continue;

      it(`keeps every player placed exactly once over many rounds (${players} players)`, () => {
        const ids = Array.from({ length: players }, (_, i) => `p${i}`);
        const rng = seeded(players * 7 + extras);
        let lineup = seedFirstRound(settings, courts, ids, rng);
        for (let round = 0; round < 25; round++) {
          const placed = [
            ...Object.values(lineup.courtPlayers).flat(),
            ...Object.values(lineup.waitAreas).flat(),
          ];
          expect(placed.sort()).toEqual([...ids].sort());
          for (let c = 1; c <= courts; c++) {
            expect(lineup.courtPlayers[c]).toHaveLength(4);
          }

          const results: KocCourtResult[] = [];
          for (let c = 1; c <= courts; c++) {
            const four = lineup.courtPlayers[c];
            const firstWins = rng() < 0.5;
            results.push({
              courtId: c,
              winners: firstWins ? four.slice(0, 2) : four.slice(2),
              losers: firstWins ? four.slice(2) : four.slice(0, 2),
            });
          }
          const next = computeNextLineup(settings, courts, results, lineup.waitAreas);
          const W = (c: number) => results[c - 1].winners;
          const L = (c: number) => results[c - 1].losers;

          // Winners of court k (k > 1) play on court k-1 next round.
          for (let c = 2; c <= courts; c++) {
            expect(next.courtPlayers[c - 1]).toEqual(expect.arrayContaining(W(c)));
          }
          // Top court winners wait or stay.
          if (settings.topWinnerWait) expect(next.waitAreas[1]).toEqual(W(1));
          else expect(next.courtPlayers[1]).toEqual(expect.arrayContaining(W(1)));
          // Middle court losers move down one court (waiting first if demotion waits).
          for (let c = 1; c < courts - 1; c++) {
            if (settings.courtDemotionWait) expect(next.waitAreas[c + 1]).toEqual(L(c));
            else expect(next.courtPlayers[c + 1]).toEqual(expect.arrayContaining(L(c)));
          }
          // Losers of court n-1 reach the bottom court.
          if (settings.demoteToBottomWait) expect(next.waitAreas[courts]).toEqual(expect.arrayContaining(L(courts - 1)));
          else expect(next.courtPlayers[courts]).toEqual(expect.arrayContaining(L(courts - 1)));
          // Bottom court losers wait or play again.
          if (settings.bottomLoserWait) expect(next.waitAreas[courts]).toEqual(expect.arrayContaining(L(courts)));
          else expect(next.courtPlayers[courts]).toEqual(expect.arrayContaining(L(courts)));

          lineup = next;
        }
      });
    }
  });

  it('ranks by crown points, then court wins top-down, then total wins', () => {
    const g = (round: number, courtId: number, winners: string[], losers: string[]) => ({
      courtId,
      roundNumber: round,
      winnerTeam: 1 as const,
      completed: true,
      players: { team1: winners, team2: losers },
    });
    const games = [
      g(1, 1, ['a', 'x'], ['y', 'z']), // before crown round: only counts in total wins
      g(2, 1, ['b', 'x'], ['y', 'z']),
      g(2, 2, ['c', 'd'], ['e', 'f']),
      g(3, 3, ['c', 'e'], ['a', 'f']),
      g(3, 2, ['e', 'z'], ['b', 'd']),
    ];
    const standings = computeKocStandings(games, ['a', 'b', 'c', 'd', 'e', 'f', 'x', 'y', 'z'], 3, 2);
    const byId = new Map(standings.map(s => [s.playerId, s]));
    expect(byId.get('a')).toMatchObject({ crownPoints: 0, totalWins: 1 });
    expect(byId.get('x')).toMatchObject({ crownPoints: 1, totalWins: 2 });
    const order = standings.map(s => s.playerId);
    expect(order[0]).toBe('x'); // crown 1, total 2
    expect(order[1]).toBe('b'); // crown 1, total 1
    expect(new Set(order.slice(2, 4))).toEqual(new Set(['c', 'e'])); // court 2 + court 3 wins
    expect(new Set(order.slice(4, 6))).toEqual(new Set(['d', 'z'])); // court 2 win only
    expect(order[6]).toBe('a'); // only a pre-crown win (total wins tie-break)
  });
});

describe('King of the Courts service', () => {
  let db: Database;

  beforeEach(async () => {
    db = Database.getInstance();
    await db.clear();
  });

  async function makeEvent(playerCount: number, courts = 3): Promise<Event> {
    const event = await db.createEvent('KOC', 0, courts, OWNER, 'KING_OF_COURTS');
    for (let i = 0; i < playerCount; i++) {
      event.addPlayer(await db.createPlayer(`P${i}`, OWNER));
    }
    return event;
  }

  it('auto-recommends settings as players are added and validates start', async () => {
    const event = await makeEvent(18);
    expect(seatCapacity(event.koc!.settings, 3)).toBe(18);
    expect(event.validateCanStart().ok).toBe(true);

    event.updateKocSettings({ topWinnerWait: true, demoteToBottomWait: true });
    expect(event.koc!.autoSettings).toBe(false);
    expect(event.validateCanStart().ok).toBe(false);

    event.updateKocSettings({ autoSettings: true });
    expect(event.validateCanStart().ok).toBe(true);
  });

  it('runs rounds: allot, swap (round 1 only), start, winners, end', async () => {
    const event = await makeEvent(20);
    event.start();

    expect(allotKocRound(event, seeded(1)).ok).toBe(true);
    expect(getKocPhase(event)).toBe('ALLOTTED');
    expect(event.games).toHaveLength(3);

    const onCourt = event.games[0].players.team1[0];
    const waiting = event.koc!.waitAreas[1][0];
    expect(swapKocPlayers(event, onCourt, waiting).ok).toBe(true);
    expect(event.games[0].players.team1[0]).toBe(waiting);
    expect(event.koc!.waitAreas[1][0]).toBe(onCourt);

    expect(endKocRound(event).ok).toBe(false);
    expect(startKocRound(event).ok).toBe(true);
    expect(endKocRound(event)).toMatchObject({ ok: false });

    for (const g of event.games) expect(setKocWinner(event, g.id, 1).ok).toBe(true);
    expect(endKocRound(event).ok).toBe(true);
    expect(event.gameHistory).toHaveLength(3);
    expect(getKocPhase(event)).toBe('IDLE');

    // correct the last round before allotting the next one
    const last = event.gameHistory[0];
    expect(setKocWinner(event, last.id, 2).ok).toBe(true);

    expect(allotKocRound(event, seeded(2)).ok).toBe(true);
    expect(event.koc!.round).toBe(2);
    const g2 = event.games[0];
    expect(swapKocPlayers(event, g2.players.team1[0], g2.players.team2[0]).ok).toBe(false);
    expect(setKocWinner(event, last.id, 1).ok).toBe(false);

    // cancel restores the previous wait areas
    const before = JSON.stringify(event.koc!.prevWaitAreas);
    expect(cancelKocAllotment(event).ok).toBe(true);
    expect(JSON.stringify(event.koc!.waitAreas)).toBe(before);
    expect(event.koc!.round).toBe(1);
  });

  function placedIds(event: Event): string[] {
    const ids: string[] = [];
    for (const g of event.games.filter(x => !x.completed)) ids.push(...g.players.team1, ...g.players.team2);
    for (const list of Object.values(event.koc!.waitAreas)) ids.push(...list);
    return ids;
  }

  it('keeps hand-placed round 1 players in their exact spots and fills the rest at random', async () => {
    const event = await makeEvent(20); // exact fit: every wait area on
    const ids = Array.from(event.registrations.keys());
    expect(setKocPlacement(event, ids[0], 'court', 1, 0).ok).toBe(false); // event not started

    event.start();
    expect(setKocPlacement(event, ids[0], 'court', 1, 0).ok).toBe(true); // Team 1
    expect(setKocPlacement(event, ids[1], 'court', 1, 2).ok).toBe(true); // Team 2
    expect(setKocPlacement(event, ids[2], 'wait', 2, 1).ok).toBe(true);
    expect(setKocPlacement(event, ids[3], 'court', 2, 4)).toMatchObject({ ok: false }); // no such spot
    expect(setKocPlacement(event, ids[3], 'wait', 1, 2)).toMatchObject({ ok: false }); // top wait has 2 spots

    // placing on a taken spot swaps the two players
    expect(setKocPlacement(event, ids[2], 'court', 1, 0).ok).toBe(true);
    expect(event.koc!.plan!.courts[1][0]).toBe(ids[2]);
    expect(event.koc!.plan!.waits[2][1]).toBe(ids[0]);
    // an unplaced player sends the occupant back to the unplaced list
    expect(setKocPlacement(event, ids[4], 'wait', 2, 1).ok).toBe(true);
    expect(event.koc!.plan!.waits[2][1]).toBe(ids[4]);
    expect(JSON.stringify(event.koc!.plan)).not.toContain(ids[0]);
    // back to unplaced
    expect(setKocPlacement(event, ids[4], 'pool').ok).toBe(true);
    expect(event.koc!.plan!.waits[2][1]).toBeNull();
    expect(setKocPlacement(event, ids[5], 'wait', 3, 3).ok).toBe(true); // bottom has 4 spots

    expect(allotKocRound(event, seeded(6)).ok).toBe(true);
    const court1 = event.games.find(g => g.courtId === 1)!;
    expect(court1.players.team1[0]).toBe(ids[2]);
    expect(court1.players.team2[0]).toBe(ids[1]);
    expect(event.koc!.waitAreas[3]).toContain(ids[5]);
    expect(new Set(placedIds(event)).size).toBe(20);

    // placement is closed once round 1 is allotted
    expect(setKocPlacement(event, ids[7], 'court', 2, 0).ok).toBe(false);
    expect(clearKocPlan(event).ok).toBe(false);
    // cancelling round 1 keeps the placements for another try
    expect(cancelKocAllotment(event).ok).toBe(true);
    expect(event.koc!.plan!.courts[1][0]).toBe(ids[2]);
    expect(clearKocPlan(event).ok).toBe(true);
    expect(JSON.stringify(event.koc!.plan)).not.toContain(ids[2]);
  });

  it('sizes wait areas by the settings and queues extra players at random', async () => {
    const event = await makeEvent(22); // all waits: 2 per court, 4 at the bottom, + 2 extras
    event.start();
    const plan = buildKocSummary(event).plan;
    expect([1, 2, 3].map(c => plan.waits[c].length)).toEqual([2, 2, 4]);

    const ids = Array.from(event.registrations.keys());
    expect(setKocPlacement(event, ids[0], 'wait', 3, 3).ok).toBe(true); // last bottom seat
    expect(setKocPlacement(event, ids[1], 'wait', 3, 4)).toMatchObject({ ok: false }); // no queue spots
    expect(allotKocRound(event, seeded(10)).ok).toBe(true);
    const queue = event.koc!.waitAreas[3];
    expect(queue).toHaveLength(6);
    expect(queue[3]).toBe(ids[0]);
    expect(new Set(placedIds(event)).size).toBe(22);
  });

  it('changes wait settings during the event and moves the waiting players', async () => {
    const event = await makeEvent(18);
    // the setup from the screenshot: only the bottom court has a wait area (2 seats + 4 queued)
    event.updateKocSettings({ courtDemotionWait: false, topWinnerWait: false, bottomLoserWait: true, demoteToBottomWait: false });
    event.start();
    expect(allotKocRound(event, seeded(11)).ok).toBe(true);
    startKocRound(event);
    const waiting = [...event.koc!.waitAreas[3]];
    expect(waiting).toHaveLength(6);

    // mid-round fix: use the recommended settings (2 / 2 / 2)
    expect(event.updateKocSettings({ autoSettings: true }).ok).toBe(true);
    expect(event.koc!.waitAreas).toEqual({ 1: waiting.slice(0, 2), 2: waiting.slice(2, 4), 3: waiting.slice(4) });

    // a setting that doesn't fit the player count is refused and nothing moves
    expect(event.updateKocSettings({ bottomLoserWait: false }).ok).toBe(false);
    expect(event.koc!.settings.bottomLoserWait).toBe(true);

    for (const g of event.games) setKocWinner(event, g.id, 1);
    expect(endKocRound(event).ok).toBe(true);
    expect(allotKocRound(event, seeded(12)).ok).toBe(true);
    const court1 = event.games.find(g => g.courtId === 1)!;
    expect([...court1.players.team1, ...court1.players.team2]).toEqual(expect.arrayContaining(waiting.slice(0, 2)));
    expect(new Set(placedIds(event)).size).toBe(18);
  });

  it('shows no wait area where the settings have none', async () => {
    const event = await makeEvent(16);
    event.updateKocSettings({ courtDemotionWait: false, topWinnerWait: true, bottomLoserWait: true, demoteToBottomWait: false });
    event.start();
    const plan = buildKocSummary(event).plan;
    expect([1, 2, 3].map(c => plan.waits[c].length)).toEqual([2, 0, 2]);
    expect(setKocPlacement(event, Array.from(event.registrations.keys())[0], 'wait', 2, 0)).toMatchObject({ ok: false });
  });

  it('persists and reloads ladder state, rounds and winners', async () => {
    const event = await makeEvent(18);
    event.start();
    allotKocRound(event, seeded(3));
    startKocRound(event);
    for (const g of event.games) setKocWinner(event, g.id, 2);
    endKocRound(event);
    await db.persistEvent(event.id);

    await (db as any).load();
    const reloaded = db.getEvent(event.id)!;
    expect(reloaded.isKingOfCourts()).toBe(true);
    expect(reloaded.koc!.round).toBe(1);
    expect(reloaded.gameHistory.every(g => g.roundNumber === 1 && g.winnerTeam === 2)).toBe(true);
    expect(allotKocRound(reloaded, seeded(4)).ok).toBe(true);
  });
});
