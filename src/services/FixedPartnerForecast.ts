import { teamKey, type Event } from '../models/Event';
import type { Game, GameSide } from '../models/Game';
import type { PlayerStatus } from '../models/EventPlayerRegistration';

/**
 * Look-ahead for formats with fixed sides: fixed partner doubles (a side is a team)
 * and singles round robin (a side is one player). "Team" below means either.
 *
 * The scheduler allots one court at a time. Without looking ahead it can leave the
 * last teams needing games only against opponents they already met (a forced
 * rematch). This module answers, for the current event state:
 *
 *  - Can every team still reach its game target without anyone meeting twice?
 *    (a degree-constrained matching over the matchups not yet played)
 *  - Which absent teams are needed now: late teams after the grace period once they
 *    fall behind the field, and any absent team that has run out of spare rounds.
 */

/** One side of a game: a fixed team, or a player in singles. EventTeam fits this shape. */
export interface ForecastSide {
  /** Team key for a pair, player id in singles. */
  id: string;
  playerIds: string[];
  gamesPlayed: number;
  targetGames: number;
  status: PlayerStatus;
  priority: number;
}

/** The sides of an event that uses fixed sides (empty for other formats). */
export function eventSides(event: Event): ForecastSide[] {
  if (event.isFixedPartnerDoubles()) return event.getTeams();
  if (event.isSinglesRoundRobin()) {
    return Array.from(event.registrations.values()).map(r => ({
      id: r.playerId,
      playerIds: [r.playerId],
      gamesPlayed: r.gamesPlayedCount,
      targetGames: r.targetGames,
      status: r.status,
      priority: r.priority,
    }));
  }
  return [];
}

/** Late teams are only pulled into allotments this long after the first game started. */
export const LATE_GRACE_MS = 15 * 60 * 1000;

/** Teams whose status means they are not at the courts right now (but still in the event). */
const ABSENT_STATUSES = new Set(['AWAY', 'UNAVAILABLE']);

/** Search effort per feasibility check; past this the answer is treated as "feasible" (never blocks). */
const SEARCH_BUDGET = 20000;

/** Extra unmet games tried when the event cannot finish exactly (e.g. after a retirement). */
const MAX_EXTRA_DEFICIT = 4;

export interface ForecastTeam {
  team: ForecastSide;
  /** Games still to be allotted (target − played − on court now). */
  remaining: number;
  onCourt: boolean;
  present: boolean;
  /** Has actually played (not just forfeited) or is at the courts now. */
  arrived: boolean;
}

/** When the first game of the event started (the late grace clock starts here). */
export function firstGameStartOf(event: Event): Date | undefined {
  let first: number | undefined;
  for (const g of [...event.gameHistory, ...event.games]) {
    if (!g.startedAt) continue;
    const t = new Date(g.startedAt).getTime();
    if (Number.isFinite(t) && (first === undefined || t < first)) first = t;
  }
  return first === undefined ? undefined : new Date(first);
}

/** The 15 minutes from the first game's start are up. */
export function lateGraceOver(event: Event, now: Date = new Date()): boolean {
  const first = firstGameStartOf(event);
  return !!first && now.getTime() - first.getTime() >= LATE_GRACE_MS;
}

export function matchupKey(teamIdA: string, teamIdB: string): string {
  return teamIdA < teamIdB ? `${teamIdA}::${teamIdB}` : `${teamIdB}::${teamIdA}`;
}

/** Side id of a game side: the team key for a pair, the player id in singles. */
export function gameTeamId(side: string[]): string | null {
  if (side.length === 2) return teamKey(side[0], side[1]);
  if (side.length === 1) return side[0];
  return null;
}

function sideForfeited(game: Game, side: GameSide): boolean {
  return game.forfeit === 'both' || game.forfeit === side;
}

export class FixedPartnerForecast {
  readonly teams = new Map<string, ForecastTeam>();
  /** Matchups already played or on court now. */
  readonly played = new Set<string>();
  private baselineDeficit: number | null | undefined;

  constructor(private readonly event: Event, private readonly now: Date = new Date()) {
    const activeGames = event.games.filter(g => !g.completed);
    const onCourt = new Set<string>();
    for (const g of activeGames) {
      for (const side of [g.players.team1, g.players.team2]) {
        const id = gameTeamId(side);
        if (id) onCourt.add(id);
      }
    }

    const arrived = new Set<string>();
    for (const g of [...event.gameHistory, ...activeGames]) {
      const t1 = gameTeamId(g.players.team1);
      const t2 = gameTeamId(g.players.team2);
      if (t1 && t2) this.played.add(matchupKey(t1, t2));
      if (!g.completed) continue;
      if (t1 && !sideForfeited(g, 'team1')) arrived.add(t1);
      if (t2 && !sideForfeited(g, 'team2')) arrived.add(t2);
    }

    // Singles also keeps each player's past opponents on the registration.
    if (event.isSinglesRoundRobin()) {
      for (const reg of event.registrations.values()) {
        for (const other of reg.partners || []) this.played.add(matchupKey(reg.playerId, other));
      }
    }

    for (const team of eventSides(event)) {
      if (team.status === 'RETIRED') continue;
      const isOnCourt = onCourt.has(team.id);
      const present = team.status === 'WAITING' || team.status === 'PLAYING';
      this.teams.set(team.id, {
        team,
        remaining: Math.max(0, team.targetGames - team.gamesPlayed - (isOnCourt ? 1 : 0)),
        onCourt: isOnCourt,
        present,
        arrived: present || arrived.has(team.id),
      });
    }
  }

  /** When the first game of the event started (the grace clock starts here). */
  firstGameStart(): Date | undefined {
    return firstGameStartOf(this.event);
  }

  graceOver(): boolean {
    return lateGraceOver(this.event, this.now);
  }

  /** Games left to allot in the whole event, and the rounds they need on these courts. */
  remainingRounds(): number {
    let units = 0;
    for (const t of this.teams.values()) units += t.remaining;
    const games = Math.floor(units / 2);
    return Math.ceil(games / Math.max(1, this.event.courts));
  }

  isAbsent(teamId: string): boolean {
    const t = this.teams.get(teamId);
    return !!t && !t.onCourt && ABSENT_STATUSES.has(t.team.status);
  }

  /**
   * Absent teams that should be considered for the next allotment:
   *  - a late team (never turned up) once the grace period is over and it has fallen
   *    behind every team at the courts, so it gets at most one forfeit per lap;
   *  - any absent team with no spare rounds left (it must play in every remaining round).
   */
  neededAbsentTeams(): ForecastSide[] {
    if (!this.firstGameStart()) return [];
    const graceOver = this.graceOver();
    const rounds = this.remainingRounds();

    let fieldMin = Infinity;
    for (const t of this.teams.values()) {
      if (!t.present || t.remaining <= 0) continue;
      fieldMin = Math.min(fieldMin, t.team.targetGames - t.remaining);
    }

    const needed: ForecastSide[] = [];
    for (const t of this.teams.values()) {
      if (t.remaining <= 0 || !this.isAbsent(t.team.id)) continue;
      const committed = t.team.targetGames - t.remaining;
      const late = !t.arrived;
      const behind = committed < fieldMin;
      const due = t.remaining >= rounds;
      if (late && graceOver && (behind || due)) needed.push(t.team);
      else if (!late && due) needed.push(t.team);
    }
    return needed;
  }

  /** Unmet games the event can't avoid right now (0 = everyone can still finish with no rematch). */
  private currentDeficit(): number | null {
    if (this.baselineDeficit === undefined) {
      this.baselineDeficit = this.minDeficit(this.remainingMap(), this.played);
    }
    return this.baselineDeficit;
  }

  /**
   * True when allotting teamA vs teamB now still lets every team finish without a
   * rematch (or no worse than the event already is). Unknown answers count as true.
   */
  keepsCompletable(teamA: string, teamB: string): boolean {
    const baseline = this.currentDeficit();
    if (baseline === null) return true;
    const rem = this.remainingMap();
    const a = rem.get(teamA);
    const b = rem.get(teamB);
    if (a === undefined || b === undefined) return true;
    const key = matchupKey(teamA, teamB);
    if (this.played.has(key)) return false;
    rem.set(teamA, Math.max(0, a - 1));
    rem.set(teamB, Math.max(0, b - 1));
    const played = new Set(this.played);
    played.add(key);
    const result = canComplete(rem, played, baseline);
    return result !== false;
  }

  private remainingMap(): Map<string, number> {
    const rem = new Map<string, number>();
    for (const [id, t] of this.teams) rem.set(id, t.remaining);
    return rem;
  }

  private minDeficit(rem: Map<string, number>, played: Set<string>): number | null {
    let units = 0;
    for (const r of rem.values()) units += r;
    for (let d = units % 2; d <= (units % 2) + MAX_EXTRA_DEFICIT; d += 2) {
      const result = canComplete(rem, played, d);
      if (result === null) return null;
      if (result) return d;
    }
    return null;
  }
}

/**
 * Can the remaining games be laid out with no pair meeting twice, leaving at most
 * `maxDeficit` team-games unplayed? Returns null when the search budget runs out.
 */
export function canComplete(
  remaining: Map<string, number>,
  played: Set<string>,
  maxDeficit: number
): boolean | null {
  const rem = new Map(remaining);
  const budget = { left: SEARCH_BUDGET };
  try {
    return search(rem, played, maxDeficit, budget);
  } catch (err) {
    if (err === BUDGET_EXHAUSTED) return null;
    throw err;
  }
}

const BUDGET_EXHAUSTED = Symbol('budget');

function search(
  rem: Map<string, number>,
  played: Set<string>,
  deficit: number,
  budget: { left: number }
): boolean {
  if (--budget.left < 0) throw BUDGET_EXHAUSTED;

  // Most constrained team first: fewest spare opponents for the games it still needs.
  let pick: string | null = null;
  let pickOptions: string[] = [];
  let pickSlack = Infinity;
  for (const [id, r] of rem) {
    if (r <= 0) continue;
    const options: string[] = [];
    for (const [other, ro] of rem) {
      if (other !== id && ro > 0 && !played.has(matchupKey(id, other))) options.push(other);
    }
    if (options.length + deficit < r) return false;
    const slack = options.length - r;
    if (slack < pickSlack) {
      pick = id;
      pickOptions = options;
      pickSlack = slack;
    }
  }
  if (pick === null) return true;

  const need = rem.get(pick)!;
  // Prefer opponents who still need many games.
  pickOptions.sort((x, y) => rem.get(y)! - rem.get(x)!);

  for (let drop = 0; drop <= Math.min(deficit, need); drop++) {
    const k = need - drop;
    if (k > pickOptions.length) continue;
    for (const combo of combinations(pickOptions, k)) {
      rem.set(pick, 0);
      for (const o of combo) rem.set(o, rem.get(o)! - 1);
      const ok = search(rem, played, deficit - drop, budget);
      for (const o of combo) rem.set(o, rem.get(o)! + 1);
      rem.set(pick, need);
      if (ok) return true;
    }
  }
  return false;
}

function* combinations<T>(items: T[], k: number, start = 0, acc: T[] = []): Generator<T[]> {
  if (acc.length === k) {
    yield [...acc];
    return;
  }
  for (let i = start; i <= items.length - (k - acc.length); i++) {
    acc.push(items[i]);
    yield* combinations(items, k, i + 1, acc);
    acc.pop();
  }
}
