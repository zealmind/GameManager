/**
 * King of the Courts — pure ladder engine (no I/O).
 *
 * Courts are numbered 1 (top) … n (bottom). Each round every court plays one
 * doubles game; winners move up, losers move down, and wait areas hold players
 * who sit out a game according to the event settings.
 */

export const KOC_MIN_COURTS = 3;

export interface KocSettings {
  /** Losers demoted to a lower court sit one game in that court's wait area. */
  courtDemotionWait: boolean;
  /** Top court winners sit one game in the top wait area. */
  topWinnerWait: boolean;
  /** Bottom court losers sit one game in the bottom wait area. */
  bottomLoserWait: boolean;
  /** Losers demoted from court n-1 to the bottom court also sit one game. */
  demoteToBottomWait: boolean;
  /** Top court wins from this round onwards earn a crown point. */
  crownStartRound: number;
}

export type KocWaitAreas = Record<number, string[]>;

export interface KocState {
  settings: KocSettings;
  /** When true, settings follow the recommendation for the registered player count. */
  autoSettings: boolean;
  /** Last allotted round number (0 = nothing allotted yet). */
  round: number;
  /** Wait area occupants per court. Bottom court's list is a FIFO queue. */
  waitAreas: KocWaitAreas;
  /** Wait areas before the current allotment (used to cancel an allotment). */
  prevWaitAreas?: KocWaitAreas;
  /** Round 1 placements chosen by hand; allotting round 1 fills the remaining spots at random. */
  plan?: KocPlan;
}

/**
 * Round 1 spots. Each court has 4 spots: 0-1 are Team 1, 2-3 are Team 2.
 * Each wait area has one spot per seat (the bottom one also has a spot per extra player).
 * An empty spot is null.
 */
export interface KocPlan {
  courts: Record<number, Array<string | null>>;
  waits: Record<number, Array<string | null>>;
}

export function emptyKocPlan(): KocPlan {
  return { courts: {}, waits: {} };
}

export interface KocCourtResult {
  courtId: number;
  winners: string[];
  losers: string[];
}

export interface KocLineup {
  /** Four players per court (not yet split into teams). */
  courtPlayers: Record<number, string[]>;
  waitAreas: KocWaitAreas;
}

export type Rng = () => number;

export const DEFAULT_KOC_SETTINGS: KocSettings = {
  courtDemotionWait: true,
  topWinnerWait: true,
  bottomLoserWait: true,
  demoteToBottomWait: true,
  crownStartRound: 1,
};

export function createKocState(settings?: Partial<KocSettings>): KocState {
  return {
    settings: normalizeKocSettings({ ...DEFAULT_KOC_SETTINGS, ...(settings || {}) }),
    autoSettings: true,
    round: 0,
    waitAreas: {},
    plan: emptyKocPlan(),
  };
}

/** Apply the dependency rule: demote-to-bottom wait requires both demotion wait and bottom-loser wait. */
export function normalizeKocSettings(s: KocSettings): KocSettings {
  const crown = Number.isInteger(s.crownStartRound) && s.crownStartRound >= 1 ? s.crownStartRound : 1;
  return {
    courtDemotionWait: !!s.courtDemotionWait,
    topWinnerWait: !!s.topWinnerWait,
    bottomLoserWait: !!s.bottomLoserWait,
    demoteToBottomWait: !!s.demoteToBottomWait && !!s.courtDemotionWait && !!s.bottomLoserWait,
    crownStartRound: crown,
  };
}

/** Nominal wait seats for a court (bottom court may additionally queue extra players). */
export function waitSeatsForCourt(settings: KocSettings, courts: number, courtId: number): number {
  const s = normalizeKocSettings(settings);
  if (courtId === 1) return s.topWinnerWait ? 2 : 0;
  if (courtId === courts) {
    if (!s.bottomLoserWait) return 0;
    return s.demoteToBottomWait ? 4 : 2;
  }
  return s.courtDemotionWait ? 2 : 0;
}

/** Exact number of players needed to fill every court and every wait seat. */
export function seatCapacity(settings: KocSettings, courts: number): number {
  let total = courts * 4;
  for (let c = 1; c <= courts; c++) total += waitSeatsForCourt(settings, courts, c);
  return total;
}

export interface KocPlayerCountCheck {
  ok: boolean;
  seats: number;
  players: number;
  /** Players beyond the seat count (queue at the bottom court). */
  extras: number;
  error?: string;
}

export function checkPlayerCount(settings: KocSettings, courts: number, players: number): KocPlayerCountCheck {
  const s = normalizeKocSettings(settings);
  const seats = seatCapacity(s, courts);
  if (courts < KOC_MIN_COURTS) {
    return { ok: false, seats, players, extras: 0, error: `King of the Courts needs at least ${KOC_MIN_COURTS} courts` };
  }
  if (players < seats) {
    return { ok: false, seats, players, extras: 0, error: `These settings need ${seats} players (${players} registered)` };
  }
  if (players > seats && !s.bottomLoserWait) {
    return {
      ok: false,
      seats,
      players,
      extras: 0,
      error: `These settings need exactly ${seats} players (${players} registered). Extra players can only queue when Bottom court loser is set to Wait`,
    };
  }
  return { ok: true, seats, players, extras: players - seats };
}

/** All distinct valid wait-setting combinations. */
function settingCombinations(crownStartRound: number): KocSettings[] {
  const out: KocSettings[] = [];
  for (const courtDemotionWait of [true, false]) {
    for (const bottomLoserWait of [true, false]) {
      for (const topWinnerWait of [true, false]) {
        const dbOptions = courtDemotionWait && bottomLoserWait ? [true, false] : [false];
        for (const demoteToBottomWait of dbOptions) {
          out.push({ courtDemotionWait, bottomLoserWait, topWinnerWait, demoteToBottomWait, crownStartRound });
        }
      }
    }
  }
  return out;
}

function preferenceScore(s: KocSettings): number {
  return (s.courtDemotionWait ? 8 : 0) + (s.bottomLoserWait ? 4 : 0) + (s.topWinnerWait ? 2 : 0) + (s.demoteToBottomWait ? 1 : 0);
}

/**
 * Recommend wait settings for a player count. Prefers an exact seat match; otherwise the
 * largest seat count below the player count that lets extras queue at the bottom.
 * Returns null when no combination fits (too few players).
 */
export function recommendKocSettings(courts: number, players: number, crownStartRound = 1): KocSettings | null {
  const combos = settingCombinations(crownStartRound);
  const byPreference = (a: KocSettings, b: KocSettings) => preferenceScore(b) - preferenceScore(a);

  const exact = combos.filter(c => seatCapacity(c, courts) === players).sort(byPreference);
  if (exact.length) return exact[0];

  const queueing = combos
    .filter(c => c.bottomLoserWait && seatCapacity(c, courts) < players)
    .sort((a, b) => (seatCapacity(b, courts) - seatCapacity(a, courts)) || byPreference(a, b));
  return queueing[0] || null;
}

/** Smallest player count that can run with the given settings. */
export function minimumPlayers(settings: KocSettings, courts: number): number {
  return seatCapacity(settings, courts);
}

function shuffle<T>(items: T[], rng: Rng): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * How many round 1 spots an area has: 4 on a court, and the wait seats the settings
 * give that court. Extra players beyond the seats are not placed by hand; they
 * queue at the bottom court at random.
 */
export function planAreaCapacity(
  settings: KocSettings,
  courts: number,
  _players: number,
  area: 'court' | 'wait',
  courtId: number
): number {
  if (area === 'court') return 4;
  return waitSeatsForCourt(settings, courts, courtId);
}

/**
 * Round 1: keep every hand-placed player in their spot, then fill the empty court
 * spots, then the empty wait spots top-down, at random. Extras queue at the bottom.
 * Court players come back in spot order: [Team 1, Team 1, Team 2, Team 2].
 */
export function seedFirstRound(
  settings: KocSettings,
  courts: number,
  playerIds: string[],
  rng: Rng = Math.random,
  plan?: KocPlan
): KocLineup {
  const check = checkPlayerCount(settings, courts, playerIds.length);
  if (!check.ok) throw new Error(check.error);

  const eligible = new Set(playerIds);
  const placed = new Set<string>();
  const keep = (spots: Array<string | null> | undefined, size: number): Array<string | null> => {
    const out: Array<string | null> = [];
    for (let i = 0; i < size; i++) {
      const id = spots?.[i] ?? null;
      if (id && eligible.has(id) && !placed.has(id)) {
        placed.add(id);
        out.push(id);
      } else {
        out.push(null);
      }
    }
    return out;
  };

  const courtSpots: Record<number, Array<string | null>> = {};
  const waitSpots: Record<number, Array<string | null>> = {};
  for (let c = 1; c <= courts; c++) courtSpots[c] = keep(plan?.courts[c], 4);
  for (let c = 1; c <= courts; c++) {
    waitSpots[c] = keep(plan?.waits[c], planAreaCapacity(settings, courts, playerIds.length, 'wait', c));
  }

  const pool = shuffle(playerIds.filter(id => !placed.has(id)), rng);
  const fill = (spots: Array<string | null>, limit: number) => {
    for (let i = 0; i < limit; i++) {
      if (spots[i] === null && pool.length) spots[i] = pool.shift()!;
    }
  };
  for (let c = 1; c <= courts; c++) fill(courtSpots[c], 4);
  for (let c = 1; c <= courts; c++) fill(waitSpots[c], waitSpots[c].length);

  const courtPlayers: Record<number, string[]> = {};
  const waitAreas: KocWaitAreas = {};
  for (let c = 1; c <= courts; c++) {
    if (courtSpots[c].some(id => id === null)) throw new Error(`Not enough players to fill court ${c}`);
    courtPlayers[c] = courtSpots[c] as string[];
    waitAreas[c] = waitSpots[c].filter((id): id is string => id !== null);
    if (waitAreas[c].length < waitSeatsForCourt(settings, courts, c)) {
      throw new Error(`Not enough players to fill the wait area at court ${c}`);
    }
  }
  // Extra players queue behind the bottom wait seats
  waitAreas[courts] = [...waitAreas[courts], ...pool];
  return { courtPlayers, waitAreas };
}

/**
 * After a wait-settings change: move the waiting players into the new wait areas,
 * keeping their order (top court first, bottom queue last). Seats fill top-down and
 * anyone left over queues at the bottom court.
 */
export function redistributeWaitAreas(settings: KocSettings, courts: number, waitAreas: KocWaitAreas): KocWaitAreas {
  const queue: string[] = [];
  for (let c = 1; c <= courts; c++) queue.push(...(waitAreas[c] || []));
  const out: KocWaitAreas = {};
  for (let c = 1; c <= courts; c++) out[c] = queue.splice(0, waitSeatsForCourt(settings, courts, c));
  out[courts] = [...out[courts], ...queue];
  return out;
}

/** Compute who plays where in the next round from the last round's results. */
export function computeNextLineup(
  settings: KocSettings,
  courts: number,
  results: KocCourtResult[],
  waitAreas: KocWaitAreas
): KocLineup {
  const s = normalizeKocSettings(settings);
  const W = new Map<number, string[]>();
  const L = new Map<number, string[]>();
  for (const r of results) {
    W.set(r.courtId, [...r.winners]);
    L.set(r.courtId, [...r.losers]);
  }
  for (let c = 1; c <= courts; c++) {
    if (!W.has(c) || !L.has(c)) throw new Error(`Missing result for court ${c}`);
    if (W.get(c)!.length !== 2 || L.get(c)!.length !== 2) throw new Error(`Court ${c} must have 2 winners and 2 losers`);
  }
  const wa = (c: number) => [...(waitAreas[c] || [])];

  const courtPlayers: Record<number, string[]> = {};
  const nextWait: KocWaitAreas = {};

  // Top court
  if (s.topWinnerWait) {
    courtPlayers[1] = [...W.get(2)!, ...wa(1)];
    nextWait[1] = W.get(1)!;
  } else {
    courtPlayers[1] = [...W.get(2)!, ...W.get(1)!];
    nextWait[1] = [];
  }

  // Middle courts
  for (let k = 2; k < courts; k++) {
    if (s.courtDemotionWait) {
      courtPlayers[k] = [...W.get(k + 1)!, ...wa(k)];
      nextWait[k] = L.get(k - 1)!;
    } else {
      courtPlayers[k] = [...W.get(k + 1)!, ...L.get(k - 1)!];
      nextWait[k] = [];
    }
  }

  // Bottom court (wait area is a FIFO queue that may hold extra players)
  const n = courts;
  const queue = wa(n);
  if (!s.bottomLoserWait) {
    courtPlayers[n] = [...L.get(n - 1)!, ...L.get(n)!];
    nextWait[n] = queue; // always empty when settings are valid
  } else if (s.demoteToBottomWait) {
    courtPlayers[n] = queue.slice(0, 4);
    nextWait[n] = [...queue.slice(4), ...L.get(n - 1)!, ...L.get(n)!];
  } else {
    courtPlayers[n] = [...L.get(n - 1)!, ...queue.slice(0, 2)];
    nextWait[n] = [...queue.slice(2), ...L.get(n)!];
  }

  for (let c = 1; c <= courts; c++) {
    if (courtPlayers[c].length !== 4) {
      throw new Error(`Court ${c} would have ${courtPlayers[c].length} players; check the player count and wait settings`);
    }
  }
  return { courtPlayers, waitAreas: nextWait };
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Split four players into two teams. Never pair a player with their most recent
 * partner when avoidable, then minimise repeat partnerships, random tie-break.
 */
export function splitKocTeams(
  players: string[],
  lastPartner: Map<string, string>,
  partnerCounts: Map<string, number>,
  rng: Rng = Math.random
): { team1: string[]; team2: string[] } {
  if (players.length !== 4) throw new Error('A court needs exactly 4 players');
  const [a, b, c, d] = players;
  const partitions = [
    { team1: [a, b], team2: [c, d] },
    { team1: [a, c], team2: [b, d] },
    { team1: [a, d], team2: [b, c] },
  ];
  const teamPenalty = ([x, y]: string[]) =>
    (lastPartner.get(x) === y || lastPartner.get(y) === x ? 1000 : 0) + (partnerCounts.get(pairKey(x, y)) || 0);
  const scored = partitions.map(p => ({ p, score: teamPenalty(p.team1) + teamPenalty(p.team2), tie: rng() }));
  scored.sort((x, y) => (x.score - y.score) || (x.tie - y.tie));
  return scored[0].p;
}

export interface KocGameLike {
  courtId: number;
  roundNumber?: number;
  winnerTeam?: 1 | 2;
  completed: boolean;
  players: { team1: string[]; team2: string[] };
  completedAt?: Date | string;
}

/** Most recent partner per player and partnership counts, from completed games in round order. */
export function buildPartnerHistory(games: KocGameLike[]): { lastPartner: Map<string, string>; partnerCounts: Map<string, number> } {
  const lastPartner = new Map<string, string>();
  const partnerCounts = new Map<string, number>();
  const ordered = [...games].sort((x, y) => (x.roundNumber || 0) - (y.roundNumber || 0));
  for (const g of ordered) {
    for (const team of [g.players.team1, g.players.team2]) {
      if (team.length !== 2) continue;
      const [x, y] = team;
      lastPartner.set(x, y);
      lastPartner.set(y, x);
      const key = pairKey(x, y);
      partnerCounts.set(key, (partnerCounts.get(key) || 0) + 1);
    }
  }
  return { lastPartner, partnerCounts };
}

export interface KocStanding {
  playerId: string;
  crownPoints: number;
  /** Wins per court (index = court id) counted from the crown start round. */
  courtWins: number[];
  totalWins: number;
  gamesPlayed: number;
}

export function computeKocStandings(
  games: KocGameLike[],
  playerIds: string[],
  courts: number,
  crownStartRound: number
): KocStanding[] {
  const map = new Map<string, KocStanding>();
  for (const id of playerIds) {
    map.set(id, { playerId: id, crownPoints: 0, courtWins: new Array(courts + 1).fill(0), totalWins: 0, gamesPlayed: 0 });
  }
  for (const g of games) {
    if (!g.completed || !g.winnerTeam) continue;
    const winners = g.winnerTeam === 1 ? g.players.team1 : g.players.team2;
    const round = g.roundNumber || 0;
    for (const pid of [...g.players.team1, ...g.players.team2]) {
      const s = map.get(pid);
      if (s) s.gamesPlayed++;
    }
    for (const pid of winners) {
      const s = map.get(pid);
      if (!s) continue;
      s.totalWins++;
      if (round >= crownStartRound) {
        if (g.courtId >= 1 && g.courtId <= courts) s.courtWins[g.courtId]++;
        if (g.courtId === 1) s.crownPoints++;
      }
    }
  }
  const list = [...map.values()];
  list.sort((a, b) => {
    if (b.crownPoints !== a.crownPoints) return b.crownPoints - a.crownPoints;
    for (let c = 1; c <= courts; c++) {
      if (b.courtWins[c] !== a.courtWins[c]) return b.courtWins[c] - a.courtWins[c];
    }
    return b.totalWins - a.totalWins;
  });
  return list;
}
