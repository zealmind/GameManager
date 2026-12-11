import { leaderboardStatus, type Event } from '../models/Event';
import type { Game } from '../models/Game';
import type { Player } from '../models/Player';

/**
 * Public, cross-user leaderboard built from every completed game in memory.
 *
 * - Players are identified by DUPR ID (normalised), so the same person added by
 *   different organisers is merged. Players without a DUPR ID still take part in
 *   the rating maths (as opponents/partners) but are never listed.
 * - Ranking is an Elo-style rating computed only over the games inside the
 *   selected window (year / quarter / city / singles-vs-doubles). Doubles uses the
 *   team's average rating; both partners gain or lose the same amount.
 * - King of the Courts games count via their recorded winner (no points).
 * - Forfeits (fixed partner doubles no-shows) are left out: nothing was played.
 * - Only ended events approved by a super user count (see Event.leaderboardReview).
 */

export type LeaderboardType = 'doubles' | 'singles';

export interface LeaderboardFilters {
  year?: number;
  quarter?: 1 | 2 | 3 | 4;
  /** Case-insensitive city match. */
  city?: string;
  type: LeaderboardType;
}

export interface LeaderboardEntry {
  rank: number | null;
  name: string;
  rating: number;
  games: number;
  wins: number;
  losses: number;
  winPct: number;
  /** Points for minus points against, from scored games only (King of the Courts has no points). */
  pointDiff: number;
  scoredGames: number;
  events: number;
  lastPlayed: string;
  provisional: boolean;
}

export interface LeaderboardResult {
  filters: LeaderboardFilters;
  options: { years: number[]; cities: string[] };
  minGames: number;
  totalGames: number;
  ranked: LeaderboardEntry[];
  provisional: LeaderboardEntry[];
}

export const ELO_START = 1000;
export const ELO_K = 32;
export const MIN_RANKED_GAMES = 5;

interface ResultGame {
  eventId: string;
  playedAt: Date;
  order: number;
  team1: string[];
  team2: string[];
  winner: 1 | 2;
  scores?: [number, number];
}

interface Stat {
  rating: number;
  games: number;
  wins: number;
  losses: number;
  pointDiff: number;
  scoredGames: number;
  events: Set<string>;
  lastPlayed: Date;
  name: string;
}

import { normalizeDuprId } from '../utils/dupr';
export { normalizeDuprId };

function cityKey(city: string | undefined): string {
  return (city || '').trim().toLowerCase();
}

export function quarterOf(date: Date): 1 | 2 | 3 | 4 {
  return (Math.floor(date.getUTCMonth() / 3) + 1) as 1 | 2 | 3 | 4;
}

function gameWinner(game: Game): 1 | 2 | undefined {
  if (game.winnerTeam === 1 || game.winnerTeam === 2) return game.winnerTeam;
  if (Array.isArray(game.scores) && game.scores.length === 2) {
    const [a, b] = game.scores.map(Number);
    if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a > b ? 1 : 2;
  }
  return undefined;
}

function gameDate(game: Game, event: Event): Date | undefined {
  const raw = game.completedAt || game.startedAt || event.startedAt || event.createdAt;
  if (!raw) return undefined;
  const d = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Every completed game with a clear winner and equal, non-empty sides — only from
 * events that have ENDED and been APPROVED by a super user. Active, pending and
 * rejected events (often test events) are ignored.
 */
function collectResultGames(events: Event[]): Array<ResultGame & { event: Event }> {
  const out: Array<ResultGame & { event: Event }> = [];
  for (const event of events) {
    if (leaderboardStatus(event) !== 'APPROVED') continue;
    for (const game of event.gameHistory || []) {
      if (!game.completed) continue;
      // A forfeit was never played: it counts in the event standings, not in ratings.
      if (game.forfeit) continue;
      const winner = gameWinner(game);
      if (!winner) continue;
      const team1 = game.players?.team1 || [];
      const team2 = game.players?.team2 || [];
      if (team1.length === 0 || team1.length !== team2.length || team1.length > 2) continue;
      const playedAt = gameDate(game, event);
      if (!playedAt) continue;
      out.push({
        event,
        eventId: event.id,
        playedAt,
        order: game.gameNumber || 0,
        team1,
        team2,
        winner,
        scores: game.winnerTeam ? undefined : (game.scores as [number, number] | undefined),
      });
    }
  }
  return out;
}

export function buildLeaderboard(
  events: Event[],
  getPlayer: (playerId: string) => Player | undefined,
  filters: LeaderboardFilters,
  /** The signed-up person's own player, so organisers' players linked to them count as them. */
  getAccountPlayer: (userId: string) => Player | undefined = () => undefined
): LeaderboardResult {
  const all = collectResultGames(events);

  // Filter options come from every game, so the dropdowns don't shrink as you filter.
  const years = new Set<number>();
  const cities = new Map<string, string>();
  for (const g of all) {
    years.add(g.playedAt.getUTCFullYear());
    const key = cityKey(g.event.city);
    if (key && !cities.has(key)) cities.set(key, g.event.city!.trim());
  }

  const wantCity = cityKey(filters.city);
  const wantSize = filters.type === 'singles' ? 1 : 2;
  const games = all
    .filter(g => g.team1.length === wantSize)
    .filter(g => filters.year === undefined || g.playedAt.getUTCFullYear() === filters.year)
    .filter(g => filters.quarter === undefined || quarterOf(g.playedAt) === filters.quarter)
    .filter(g => !wantCity || cityKey(g.event.city) === wantCity)
    .sort((a, b) => (a.playedAt.getTime() - b.playedAt.getTime()) || (a.order - b.order));

  // Rating key: one per person. A player tied to a signed-up account counts as that person
  // (their DUPR ID, else their account); otherwise the DUPR ID merges organisers' copies; else the local id.
  const keyOf = (playerId: string): { key: string; listed: boolean; name: string } => {
    const player = getPlayer(playerId);
    const account = player?.userId ? getAccountPlayer(player.userId) : undefined;
    if (account) {
      const dupr = normalizeDuprId(account.duprId);
      return dupr
        ? { key: `dupr:${dupr}`, listed: true, name: account.name }
        : { key: `user:${account.userId}`, listed: false, name: account.name };
    }
    const dupr = normalizeDuprId(player?.duprId);
    return dupr
      ? { key: `dupr:${dupr}`, listed: true, name: player!.name }
      : { key: `local:${playerId}`, listed: false, name: player?.name || '' };
  };

  const stats = new Map<string, Stat>();
  const listed = new Set<string>();
  const statFor = (key: string, name: string, at: Date): Stat => {
    let s = stats.get(key);
    if (!s) {
      s = { rating: ELO_START, games: 0, wins: 0, losses: 0, pointDiff: 0, scoredGames: 0, events: new Set(), lastPlayed: at, name };
      stats.set(key, s);
    }
    return s;
  };

  for (const g of games) {
    const side1 = g.team1.map(keyOf);
    const side2 = g.team2.map(keyOf);
    // Same person on both sides (bad data) — skip rather than corrupt ratings.
    const keys1 = new Set(side1.map(p => p.key));
    if (side2.some(p => keys1.has(p.key)) || keys1.size !== side1.length) continue;

    const s1 = side1.map(p => statFor(p.key, p.name, g.playedAt));
    const s2 = side2.map(p => statFor(p.key, p.name, g.playedAt));
    const avg = (arr: Stat[]) => arr.reduce((sum, s) => sum + s.rating, 0) / arr.length;
    const expected1 = 1 / (1 + Math.pow(10, (avg(s2) - avg(s1)) / 400));
    const actual1 = g.winner === 1 ? 1 : 0;
    const delta = ELO_K * (actual1 - expected1);

    const apply = (side: typeof side1, sideStats: Stat[], won: boolean, change: number, diff?: number) => {
      side.forEach((p, i) => {
        const s = sideStats[i];
        s.rating += change;
        s.games += 1;
        if (won) s.wins += 1; else s.losses += 1;
        if (diff !== undefined) { s.pointDiff += diff; s.scoredGames += 1; }
        s.events.add(g.eventId);
        if (g.playedAt >= s.lastPlayed) { s.lastPlayed = g.playedAt; if (p.name) s.name = p.name; }
        if (p.listed) listed.add(p.key);
      });
    };
    const diff1 = g.scores ? Number(g.scores[0]) - Number(g.scores[1]) : undefined;
    apply(side1, s1, g.winner === 1, delta, diff1);
    apply(side2, s2, g.winner === 2, -delta, diff1 === undefined ? undefined : -diff1);
  }

  const entries: LeaderboardEntry[] = [...listed].map(key => {
    const s = stats.get(key)!;
    return {
      rank: null,
      name: s.name,
      rating: Math.round(s.rating),
      games: s.games,
      wins: s.wins,
      losses: s.losses,
      winPct: s.games ? Math.round((s.wins / s.games) * 1000) / 10 : 0,
      pointDiff: s.pointDiff,
      scoredGames: s.scoredGames,
      events: s.events.size,
      lastPlayed: s.lastPlayed.toISOString(),
      provisional: s.games < MIN_RANKED_GAMES,
    };
  });

  const byStanding = (a: LeaderboardEntry, b: LeaderboardEntry) =>
    (b.rating - a.rating) || (b.winPct - a.winPct) || (b.games - a.games) || a.name.localeCompare(b.name);
  const ranked = entries.filter(e => !e.provisional).sort(byStanding);
  ranked.forEach((e, i) => { e.rank = i + 1; });
  const provisional = entries.filter(e => e.provisional).sort(byStanding);

  return {
    filters,
    options: {
      years: [...years].sort((a, b) => b - a),
      cities: [...cities.values()].sort((a, b) => a.localeCompare(b)),
    },
    minGames: MIN_RANKED_GAMES,
    totalGames: games.length,
    ranked,
    provisional,
  };
}
