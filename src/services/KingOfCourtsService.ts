import { Event } from '../models/Event';
import { createGame, type Game } from '../models/Game';
import {
  buildPartnerHistory,
  computeKocStandings,
  computeNextLineup,
  seedFirstRound,
  splitKocTeams,
  checkPlayerCount,
  recommendKocSettings,
  seatCapacity,
  waitSeatsForCourt,
  type KocCourtResult,
  type KocStanding,
  type Rng,
} from '../models/KingOfCourts';

export type KocPhase = 'IDLE' | 'ALLOTTED' | 'PLAYING';

export type KocResult = { ok: true } | { ok: false; error: string };

function fail(error: string): KocResult {
  return { ok: false, error };
}

export function getKocPhase(event: Event): KocPhase {
  const active = event.games.filter(g => !g.completed);
  if (active.length === 0) return 'IDLE';
  return active.some(g => g.started) ? 'PLAYING' : 'ALLOTTED';
}

function activeGames(event: Event): Game[] {
  return event.games.filter(g => !g.completed).sort((a, b) => a.courtId - b.courtId);
}

function requireRunning(event: Event): KocResult {
  if (!event.isKingOfCourts()) return fail('This event is not King of the Courts');
  if (!event.isStarted()) return fail('Event has not started yet');
  if (event.isEnded()) return fail('Event has ended');
  return { ok: true };
}

function cloneWaitAreas(w: Record<number, string[]>): Record<number, string[]> {
  const out: Record<number, string[]> = {};
  for (const [k, v] of Object.entries(w || {})) out[Number(k)] = [...v];
  return out;
}

/** Allot the next round on every court (round 1 is random; later rounds follow the ladder). */
export function allotKocRound(event: Event, rng: Rng = Math.random): KocResult {
  const running = requireRunning(event);
  if (!running.ok) return running;
  if (getKocPhase(event) !== 'IDLE') return fail('The current round has not finished yet');

  const state = event.getKocState();
  const courts = event.courts;
  let lineup;
  try {
    if (state.round === 0) {
      lineup = seedFirstRound(state.settings, courts, Array.from(event.registrations.keys()), rng);
    } else {
      const results = buildRoundResults(event, state.round);
      lineup = computeNextLineup(state.settings, courts, results, state.waitAreas);
    }
  } catch (err: any) {
    return fail(err?.message || 'Could not allot the round');
  }

  const { lastPartner, partnerCounts } = buildPartnerHistory(event.gameHistory);
  const nextRound = state.round + 1;
  const newGames: Game[] = [];
  for (let c = 1; c <= courts; c++) {
    const { team1, team2 } = splitKocTeams(lineup.courtPlayers[c], lastPartner, partnerCounts, rng);
    const game = createGame(event.id, c, team1, team2);
    game.roundNumber = nextRound;
    newGames.push(game);
  }

  state.prevWaitAreas = cloneWaitAreas(state.waitAreas);
  state.waitAreas = lineup.waitAreas;
  state.round = nextRound;
  event.games = [...event.games.filter(g => g.completed), ...newGames];
  syncStatuses(event);
  return { ok: true };
}

function buildRoundResults(event: Event, round: number): KocCourtResult[] {
  const games = event.gameHistory.filter(g => g.roundNumber === round);
  return games.map(g => {
    if (!g.winnerTeam) throw new Error(`Court ${g.courtId} has no winner for round ${round}`);
    const winners = g.winnerTeam === 1 ? g.players.team1 : g.players.team2;
    const losers = g.winnerTeam === 1 ? g.players.team2 : g.players.team1;
    return { courtId: g.courtId, winners: [...winners], losers: [...losers] };
  });
}

/** Undo an allotment that has not started. */
export function cancelKocAllotment(event: Event): KocResult {
  const running = requireRunning(event);
  if (!running.ok) return running;
  if (getKocPhase(event) !== 'ALLOTTED') return fail('There is no unstarted allotment to cancel');
  const state = event.getKocState();
  event.games = event.games.filter(g => g.completed);
  state.waitAreas = cloneWaitAreas(state.prevWaitAreas || {});
  state.prevWaitAreas = undefined;
  state.round = Math.max(0, state.round - 1);
  syncStatuses(event);
  return { ok: true };
}

type Slot =
  | { kind: 'game'; game: Game; team: 'team1' | 'team2'; index: number }
  | { kind: 'wait'; courtId: number; index: number };

function findSlot(event: Event, playerId: string): Slot | null {
  for (const game of activeGames(event)) {
    for (const team of ['team1', 'team2'] as const) {
      const index = game.players[team].indexOf(playerId);
      if (index >= 0) return { kind: 'game', game, team, index };
    }
  }
  const waits = event.getKocState().waitAreas;
  for (const [court, ids] of Object.entries(waits)) {
    const index = ids.indexOf(playerId);
    if (index >= 0) return { kind: 'wait', courtId: Number(court), index };
  }
  return null;
}

function writeSlot(event: Event, slot: Slot, playerId: string): void {
  if (slot.kind === 'game') {
    slot.game.players[slot.team][slot.index] = playerId;
  } else {
    event.getKocState().waitAreas[slot.courtId][slot.index] = playerId;
  }
}

/** Round 1 only: swap any two players between courts, sides and wait areas before starting. */
export function swapKocPlayers(event: Event, playerA: string, playerB: string): KocResult {
  const running = requireRunning(event);
  if (!running.ok) return running;
  const state = event.getKocState();
  if (state.round !== 1 || getKocPhase(event) !== 'ALLOTTED') {
    return fail('Players can only be adjusted in round 1 before it starts');
  }
  if (playerA === playerB) return fail('Choose two different players');
  const a = findSlot(event, playerA);
  const b = findSlot(event, playerB);
  if (!a || !b) return fail('Player is not placed in this round');
  writeSlot(event, a, playerB);
  writeSlot(event, b, playerA);
  syncStatuses(event);
  return { ok: true };
}

export function startKocRound(event: Event): KocResult {
  const running = requireRunning(event);
  if (!running.ok) return running;
  if (getKocPhase(event) !== 'ALLOTTED') return fail('Allot the round before starting it');
  const now = new Date();
  for (const game of activeGames(event)) {
    game.gameNumber = event.nextGameNumber++;
    game.started = true;
    game.startedAt = now;
  }
  return { ok: true };
}

/**
 * Record (or clear with null) the winner of a court. Allowed while the round is in
 * progress, or for the last finished round until the next round is allotted.
 */
export function setKocWinner(event: Event, gameId: string, team: 1 | 2 | null): KocResult & { game?: Game } {
  const running = requireRunning(event);
  if (!running.ok) return running;
  const phase = getKocPhase(event);
  const state = event.getKocState();

  const active = event.games.find(g => g.id === gameId && !g.completed);
  if (active) {
    if (!active.started) return fail('Start the round before recording winners');
    if (team === null) delete active.winnerTeam;
    else active.winnerTeam = team;
    return { ok: true, game: active };
  }

  const done = event.gameHistory.find(g => g.id === gameId);
  if (!done) return fail('Game not found');
  if (phase !== 'IDLE' || done.roundNumber !== state.round) {
    return fail('Only the last finished round can be corrected, before the next round is allotted');
  }
  if (team === null) return fail('A finished game must have a winner');
  if (done.winnerTeam !== team) {
    done.winnerTeam = team;
    const copy = event.games.find(g => g.id === gameId);
    if (copy) copy.winnerTeam = team;
    rebuildPlayerTallies(event);
  }
  return { ok: true, game: done };
}

/** End the round on all courts. Every court must have a winner. */
export function endKocRound(event: Event): KocResult {
  const running = requireRunning(event);
  if (!running.ok) return running;
  if (getKocPhase(event) !== 'PLAYING') return fail('The round has not started');
  const games = activeGames(event);
  const missing = games.filter(g => !g.winnerTeam).map(g => g.courtId);
  if (missing.length) {
    return fail(`Pick the winner on court${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`);
  }
  const now = new Date();
  for (const game of games) {
    game.completed = true;
    game.completedAt = now;
    event.gameHistory.push({
      ...game,
      players: { team1: [...game.players.team1], team2: [...game.players.team2] },
    });
  }
  event.games = event.games.filter(g => !g.completed);
  event.getKocState().prevWaitAreas = undefined;
  rebuildPlayerTallies(event);
  syncStatuses(event);
  return { ok: true };
}

/** Recompute games played and partner lists from history. */
function rebuildPlayerTallies(event: Event): void {
  for (const reg of event.registrations.values()) {
    reg.gamesPlayedCount = 0;
    reg.partners = [];
  }
  for (const g of event.gameHistory) {
    for (const team of [g.players.team1, g.players.team2]) {
      for (const pid of team) {
        const reg = event.registrations.get(pid);
        if (!reg) continue;
        reg.gamesPlayedCount++;
        for (const mate of team) {
          if (mate !== pid && !reg.partners.includes(mate)) reg.partners.push(mate);
        }
      }
    }
  }
}

/** PLAYING for players on a court in the current allotment, WAITING otherwise. */
function syncStatuses(event: Event): void {
  const onCourt = new Set<string>();
  for (const g of event.games.filter(x => !x.completed)) {
    for (const pid of [...g.players.team1, ...g.players.team2]) onCourt.add(pid);
  }
  for (const reg of event.registrations.values()) {
    reg.status = onCourt.has(reg.playerId) ? 'PLAYING' : 'WAITING';
  }
}

export interface KocSummary {
  settings: ReturnType<Event['getKocState']>['settings'];
  autoSettings: boolean;
  round: number;
  phase: KocPhase;
  seats: number;
  waitSeats: Record<number, number>;
  playerCount: { ok: boolean; error?: string; extras: number };
  recommended: ReturnType<typeof recommendKocSettings>;
  waitAreas: Record<number, string[]>;
  standings: KocStanding[];
}

/** Everything the UI needs about the ladder. */
export function buildKocSummary(event: Event): KocSummary {
  const state = event.getKocState();
  const players = event.registrations.size;
  const check = checkPlayerCount(state.settings, event.courts, players);
  const waitSeats: Record<number, number> = {};
  const waitAreas: Record<number, string[]> = {};
  for (let c = 1; c <= event.courts; c++) {
    waitSeats[c] = waitSeatsForCourt(state.settings, event.courts, c);
    waitAreas[c] = [...(state.waitAreas[c] || [])];
  }
  return {
    settings: state.settings,
    autoSettings: state.autoSettings,
    round: state.round,
    phase: getKocPhase(event),
    seats: seatCapacity(state.settings, event.courts),
    waitSeats,
    playerCount: { ok: check.ok, error: check.error, extras: check.extras },
    recommended: recommendKocSettings(event.courts, players, state.settings.crownStartRound),
    waitAreas,
    standings: computeKocStandings(
      event.gameHistory,
      Array.from(event.registrations.keys()),
      event.courts,
      state.settings.crownStartRound
    ),
  };
}
