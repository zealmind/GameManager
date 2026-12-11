import { Database } from '../storage/Database';
import { Event, teamKey, type EventTeam, type KnockoutFormat } from '../models/Event';
import { Game, createGame, FORFEIT_LOSER_POINTS, FORFEIT_WINNER_POINTS, type GameSide } from '../models/Game';
import { Player } from '../models/Player';
import { isValidGameScore } from '../utils/scoreValidation';
import { FixedPartnerForecast } from './FixedPartnerForecast';
import {
  KNOCKOUT_FORMATS,
  KNOCKOUT_TEAMS,
  allotKnockoutOnCourt,
  allotReadyKnockouts,
  dependentStages,
  knockoutEntryNoun,
  leagueStandings,
  sideTeamId,
  supportsKnockouts,
} from './KnockoutService';

export interface ScheduleResult {
  success: boolean;
  game?: Game;
  reason?: string;
  blockingConstraints?: string[];
  shouldWait?: boolean;
  /** Soft constraint notice when the best available grouping is imperfect */
  warning?: string;
  /** Knockouts: games allotted automatically as a result of this action. */
  newGames?: Game[];
  /** Knockouts: unstarted allotments removed by this action. */
  removedGames?: Game[];
}

export interface KnockoutResult {
  success: boolean;
  reason?: string;
  /** Knockout games allotted. */
  newGames: Game[];
  /** Allotments (league or knockout) removed. */
  removedGames: Game[];
}

interface ScoredAssignment {
  team1: string[];
  team2: string[];
  /** Rank 1: fewer unique-partner violations is always better */
  partnerRepeats: number;
  /** Rank 2: lower matrix cost is better (co-play spread) */
  matrixCost: number;
  maxCoPlay: number;
  zeroPairs: number;
  /** Rank 3: higher priority / fewer games played */
  prioritySum: number;
  gamesPlayedSum: number;
}

interface FixedAssignment extends ScoredAssignment {
  /** Sides whose team is away right now (pulled in because they are needed). */
  awaySides: GameSide[];
}

export class SchedulingService {
  private db: Database;

  constructor() {
    this.db = Database.getInstance();
  }

  getPlayerPriority(playerId: string, event: Event): number {
    const reg = event.getRegistration(playerId);
    if (!reg) return 0;
    if (reg.gamesPlayedCount === 0) return 10;
    if (reg.gamesPlayedCount >= reg.targetGames) {
      // Fulfilled players who explicitly returned to WAITING may play one more game;
      // targetGames / fulfilled state stay unchanged, and endGame sends them AWAY again.
      if (reg.status === 'WAITING') return Math.max(reg.priority, 5);
      return 0;
    }
    return reg.priority;
  }

  private getAvailableFixedTeams(event: Event): EventTeam[] {
    const teams: EventTeam[] = [];
    for (const team of event.getTeams()) {
      const [a, b] = team.playerIds;
      const regA = event.getRegistration(a);
      const regB = event.getRegistration(b);
      if (!regA || !regB) continue;
      if (regA.status !== 'WAITING' || regB.status !== 'WAITING') continue;
      if (this.getPlayerPriority(a, event) <= 0 || this.getPlayerPriority(b, event) <= 0) continue;
      teams.push(team);
    }
    return teams.sort((t1, t2) => {
      if (t1.gamesPlayed !== t2.gamesPlayed) return t1.gamesPlayed - t2.gamesPlayed;
      return t2.priority - t1.priority;
    });
  }

  /**
   * Undo an allotment's status change: players go back to WAITING, except teams
   * that were pulled in while away, which go back to AWAY.
   */
  private releaseGamePlayers(event: Event, game: Game): void {
    const awaySides = new Set(game.awaySides || []);
    for (const side of ['team1', 'team2'] as const) {
      const status = awaySides.has(side) ? 'AWAY' : 'WAITING';
      for (const pid of game.players[side]) {
        const reg = event.getRegistration(pid);
        if (reg) reg.status = status;
      }
    }
  }

  /**
   * Fixed partner doubles allotment with look-ahead:
   *  1. Pair waiting teams (plus absent teams that are needed now) so that every team
   *     can still finish with no rematch.
   *  2. If only a team that is on court right now would do, wait for it.
   *  3. Otherwise pull in an absent team that makes a no-rematch pairing possible.
   *  4. As a last resort, use the best available pairing (with a rematch warning).
   */
  private assignFixedGame(event: Event, eventId: string, courtId: number): ScheduleResult {
    const forecast = new FixedPartnerForecast(event);
    const waiting = this.getAvailableFixedTeams(event);
    const waitingIds = new Set(waiting.map(t => t.id));
    const needed = forecast.neededAbsentTeams().filter(t => !waitingIds.has(t.id));
    const pool = [...waiting, ...needed];

    const pick = (teams: EventTeam[], mustInclude?: Set<string>) =>
      this.findBestFixedMatchup(teams, event, forecast, { requireCompletable: true, mustInclude });

    let best = pool.length >= 2 ? pick(pool) : null;

    if (!best) {
      // A team on court now could make a clean pairing: better to wait a few minutes.
      const busy = [...forecast.teams.values()].filter(t => t.onCourt && t.remaining > 0).map(t => t.team);
      const helper = pool.some(t => busy.some(b => forecast.keepsCompletable(t.id, b.id)));
      if (helper) {
        return pool.length >= 2
          ? {
              success: false,
              reason: 'Waiting for a game to finish — pairing now would cause a rematch',
              blockingConstraints: ['No rematch-free pairing among waiting teams yet'],
              shouldWait: true,
            }
          : { success: false, reason: 'No teams available to play next game yet', blockingConstraints: ['Need at least 2 waiting teams'], shouldWait: true };
      }

      // Pull in other absent teams (late teams only after the grace period).
      const graceOver = forecast.graceOver();
      const poolIds = new Set(pool.map(t => t.id));
      const extra = [...forecast.teams.values()]
        .filter(t => t.remaining > 0 && forecast.isAbsent(t.team.id) && !poolIds.has(t.team.id))
        .filter(t => t.arrived || graceOver)
        .map(t => t.team);
      if (pool.length >= 1 && extra.length && forecast.firstGameStart()) {
        best = pick([...pool, ...extra], new Set(extra.map(t => t.id)));
      }
    }

    if (!best) {
      if (pool.length < 2) {
        return { success: false, reason: 'No teams available to play next game yet', blockingConstraints: ['Need at least 2 waiting teams'], shouldWait: true };
      }
      best = this.findBestFixedMatchup(pool, event, forecast, { requireCompletable: false });
      if (!best) {
        return { success: false, reason: 'Unable to pair waiting teams', blockingConstraints: ['Try releasing some teams from AWAY/RETIRED'], shouldWait: true };
      }
    }

    return this.commitFixedAssignment(event, eventId, courtId, best, forecast);
  }

  private matchupKey(teamA: string[], teamB: string[]): string {
    const k1 = teamKey(teamA[0], teamA[1]);
    const k2 = teamKey(teamB[0], teamB[1]);
    return k1 < k2 ? `${k1}::${k2}` : `${k2}::${k1}`;
  }

  private buildTeamRematchCounts(event: Event): Map<string, number> {
    const counts = new Map<string, number>();
    for (const game of event.gameHistory) {
      if (game.players.team1.length !== 2 || game.players.team2.length !== 2) continue;
      const key = this.matchupKey(game.players.team1, game.players.team2);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }

  /**
   * Best pairing among the given teams. With requireCompletable, only pairings that
   * still let every team finish without a rematch are considered. mustInclude limits
   * the search to pairings that use at least one of those teams.
   */
  private findBestFixedMatchup(
    teams: EventTeam[],
    event: Event,
    forecast: FixedPartnerForecast,
    opts: { requireCompletable: boolean; mustInclude?: Set<string> }
  ): FixedAssignment | null {
    if (teams.length < 2) return null;

    const rematches = this.buildTeamRematchCounts(event);
    let best: FixedAssignment | null = null;

    for (let i = 0; i < teams.length; i++) {
      for (let j = i + 1; j < teams.length; j++) {
        const a = teams[i];
        const b = teams[j];
        if (opts.mustInclude && !opts.mustInclude.has(a.id) && !opts.mustInclude.has(b.id)) continue;
        const team1 = [...a.playerIds];
        const team2 = [...b.playerIds];
        const rematchCount = rematches.get(this.matchupKey(team1, team2)) || 0;
        if (opts.requireCompletable && (rematchCount > 0 || !forecast.keepsCompletable(a.id, b.id))) continue;
        const awaySides: GameSide[] = [];
        if (forecast.isAbsent(a.id)) awaySides.push('team1');
        if (forecast.isAbsent(b.id)) awaySides.push('team2');
        const scored: FixedAssignment = {
          team1,
          team2,
          partnerRepeats: rematchCount > 0 ? 1 : 0,
          matrixCost: rematchCount,
          maxCoPlay: rematchCount,
          zeroPairs: rematchCount === 0 ? 1 : 0,
          prioritySum: a.priority + b.priority,
          gamesPlayedSum: a.gamesPlayed + b.gamesPlayed,
          awaySides,
        };
        if (!best || this.compareFixedAssignments(scored, best) < 0) {
          best = scored;
        }
      }
    }

    return best;
  }

  /**
   * Fewer rematches first; never two absent teams if avoidable; then a needed absent
   * team before present ones (it has to play now); then the usual priority / fairness.
   */
  private compareFixedAssignments(a: FixedAssignment, b: FixedAssignment): number {
    if (a.matrixCost !== b.matrixCost) return a.matrixCost - b.matrixCost;
    const bothAwayA = a.awaySides.length === 2 ? 1 : 0;
    const bothAwayB = b.awaySides.length === 2 ? 1 : 0;
    if (bothAwayA !== bothAwayB) return bothAwayA - bothAwayB;
    if (a.awaySides.length !== b.awaySides.length) return b.awaySides.length - a.awaySides.length;
    if (a.prioritySum !== b.prioritySum) return b.prioritySum - a.prioritySum;
    if (a.gamesPlayedSum !== b.gamesPlayedSum) return a.gamesPlayedSum - b.gamesPlayedSum;
    return 0;
  }

  private buildFixedWarning(best: ScoredAssignment): string | undefined {
    if (best.matrixCost <= 0) return undefined;
    return `Best available matchup used — these teams have already faced each other ${best.matrixCost} time(s)`;
  }

  private buildSinglesWarning(best: ScoredAssignment): string | undefined {
    if (best.partnerRepeats > 0) {
      return 'Best available matchup used — repeat opponent (no unused opponents available)';
    }
    if (best.matrixCost > 0) {
      return `Best available matchup used — these players have already faced each other ${best.matrixCost} time(s)`;
    }
    return undefined;
  }

  private compareSinglesAssignments(a: ScoredAssignment, b: ScoredAssignment): number {
    if (a.partnerRepeats !== b.partnerRepeats) return a.partnerRepeats - b.partnerRepeats;
    if (a.matrixCost !== b.matrixCost) return a.matrixCost - b.matrixCost;
    if (a.gamesPlayedSum !== b.gamesPlayedSum) return a.gamesPlayedSum - b.gamesPlayedSum;
    if (a.prioritySum !== b.prioritySum) return b.prioritySum - a.prioritySum;
    return 0;
  }

  private static readonly SINGLES_MAX_CONSECUTIVE_GAMES = 2;
  private static readonly SINGLES_BACK_TO_BACK_PROMOTE_CHANCE = 0.25;

  private isSinglesResting(reg: { consecutiveGamesPlayed?: number }): boolean {
    return (reg.consecutiveGamesPlayed ?? 0) >= SchedulingService.SINGLES_MAX_CONSECUTIVE_GAMES;
  }

  private resetSinglesRestStreaks(event: Event, selectedIds: Set<string>): void {
    if (!event.isSinglesRoundRobin()) return;
    for (const reg of event.registrations.values()) {
      if (reg.status !== 'WAITING') continue;
      if (selectedIds.has(reg.playerId)) continue;
      reg.consecutiveGamesPlayed = 0;
    }
  }

  /** Singles only: 25% chance to promote one finisher; never re-promote wasBackToBack; prefer fewer games. */
  private applySinglesEndGamePriority(event: Event, justFinishedIds: string[]): void {
    const wasBackToBack = new Set<string>();
    for (const pid of justFinishedIds) {
      const reg = event.getRegistration(pid);
      if (reg && reg.priority === 7) {
        wasBackToBack.add(pid);
      }
    }

    for (const pid of justFinishedIds) {
      const reg = event.getRegistration(pid);
      if (reg && reg.status === 'WAITING') {
        reg.priority = 5;
      }
    }

    const newPlayerCount = event.getAvailablePlayers().filter(p => this.getPlayerPriority(p.id, event) === 10).length;
    if (newPlayerCount !== 0 && newPlayerCount >= 3) return;
    if (Math.random() >= SchedulingService.SINGLES_BACK_TO_BACK_PROMOTE_CHANCE) return;

    const eligible = justFinishedIds.filter(pid => {
      const reg = event.getRegistration(pid);
      return reg && reg.status === 'WAITING' && !wasBackToBack.has(pid);
    });
    if (eligible.length === 0) return;

    eligible.sort((a, b) => {
      const ga = event.getRegistration(a)!.gamesPlayedCount;
      const gb = event.getRegistration(b)!.gamesPlayedCount;
      if (ga !== gb) return ga - gb;
      return Math.random() - 0.5;
    });

    event.getRegistration(eligible[0])!.priority = 7;
  }

  /**
   * Find the best 1v1 among waiting players. Minimize opponent repeats, then fairness.
   */
  private findBest1v1(available: Player[], event: Event): ScoredAssignment | null {
    if (available.length < 2) return null;

    const coPlay = this.buildCoPlayCounts(event);
    const pool = available.slice(0, Math.min(available.length, 14));
    let best: ScoredAssignment | null = null;

    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        const p1 = pool[i].id;
        const p2 = pool[j].id;
        const opponentRepeat = this.hasPlayedTogether(p1, p2, event) ? 1 : 0;
        const rematchCount = this.getCoPlay(coPlay, p1, p2);
        const scored: ScoredAssignment = {
          team1: [p1],
          team2: [p2],
          partnerRepeats: opponentRepeat,
          matrixCost: rematchCount,
          maxCoPlay: rematchCount,
          zeroPairs: rematchCount === 0 ? 1 : 0,
          prioritySum: this.getPlayerPriority(p1, event) + this.getPlayerPriority(p2, event),
          gamesPlayedSum:
            (event.getRegistration(p1)?.gamesPlayedCount ?? 0) +
            (event.getRegistration(p2)?.gamesPlayedCount ?? 0),
        };
        if (!best || this.compareSinglesAssignments(scored, best) < 0) best = scored;
      }
    }

    return best;
  }

  private commitSinglesAssignment(
    event: Event,
    eventId: string,
    courtId: number,
    assignment: ScoredAssignment
  ): ScheduleResult {
    const game = createGame(eventId, courtId, assignment.team1, assignment.team2);
    const warning = this.buildSinglesWarning(assignment);
    if (warning) game.allotmentWarning = warning;
    const selectedIds = new Set([...assignment.team1, ...assignment.team2]);
    for (const pid of selectedIds) {
      event.updateRegistration(pid, { status: 'PLAYING' });
    }
    this.resetSinglesRestStreaks(event, selectedIds);
    event.games.push(game);
    return { success: true, game, warning };
  }

  private commitFixedAssignment(
    event: Event,
    eventId: string,
    courtId: number,
    assignment: FixedAssignment,
    forecast: FixedPartnerForecast
  ): ScheduleResult {
    const game = createGame(eventId, courtId, assignment.team1, assignment.team2);
    const notes: string[] = [];
    const rematchWarning = this.buildFixedWarning(assignment);
    if (rematchWarning) {
      notes.push(rematchWarning);
    } else {
      const idA = teamKey(assignment.team1[0], assignment.team1[1]);
      const idB = teamKey(assignment.team2[0], assignment.team2[1]);
      if (!forecast.keepsCompletable(idA, idB)) {
        notes.push('This pairing will force a rematch later in the event');
      }
    }
    // Away teams are shown on the court card from game.awaySides (with Mark Available / Forfeit),
    // so they are not part of the warning text.
    if (assignment.awaySides.length) game.awaySides = [...assignment.awaySides];
    const warning = notes.length ? notes.join('. ') : undefined;
    if (warning) game.allotmentWarning = warning;
    for (const pid of [...assignment.team1, ...assignment.team2]) {
      event.updateRegistration(pid, { status: 'PLAYING' });
      const mateId = event.getTeamMate(pid);
      if (mateId) {
        event.updateRegistration(mateId, { status: 'PLAYING' });
      }
    }
    event.games.push(game);
    return { success: true, game, warning };
  }

  getAvailablePlayers(event: Event) {
    if (event.isFixedPartnerDoubles()) {
      const teams = this.getAvailableFixedTeams(event);
      const players: Player[] = [];
      for (const team of teams) {
        for (const pid of team.playerIds) {
          const player = event.getPlayer(pid);
          if (player) players.push(player);
        }
      }
      return players;
    }

    const allPlayers = Array.from(event.players.values());
    return allPlayers
      .filter(p => {
        const reg = event.getRegistration(p.id);
        if (!reg || reg.status !== 'WAITING') return false;
        if (event.isSinglesRoundRobin() && this.isSinglesResting(reg)) return false;
        const priority = this.getPlayerPriority(p.id, event);
        return priority > 0;
      })
      .sort((a, b) => {
        const priorityA = this.getPlayerPriority(a.id, event);
        const priorityB = this.getPlayerPriority(b.id, event);
        if (priorityB !== priorityA) return priorityB - priorityA;
        const regA = event.getRegistration(a.id)!;
        const regB = event.getRegistration(b.id)!;
        if (regA.gamesPlayedCount !== regB.gamesPlayedCount) return regA.gamesPlayedCount - regB.gamesPlayedCount;
        return Math.random() - 0.5;
      });
  }

  hasPlayedTogether(player1Id: string, player2Id: string, event: Event): boolean {
    const reg1 = event.getRegistration(player1Id);
    return reg1 ? reg1.partners.includes(player2Id) : false;
  }

  /** Undirected pair key for co-play counts */
  private pairKey(a: string, b: string): string {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  /**
   * Counts how often each pair has shared a court (teammates or opponents),
   * matching the "Who Played with Who" matrix.
   */
  buildCoPlayCounts(event: Event): Map<string, number> {
    const counts = new Map<string, number>();
    for (const game of event.gameHistory) {
      const ids = [...game.players.team1, ...game.players.team2];
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const key = this.pairKey(ids[i], ids[j]);
          counts.set(key, (counts.get(key) || 0) + 1);
        }
      }
    }
    return counts;
  }

  private getCoPlay(counts: Map<string, number>, a: string, b: string): number {
    return counts.get(this.pairKey(a, b)) || 0;
  }

  private combinations<T>(arr: T[], k: number): T[][] {
    const result: T[][] = [];
    const n = arr.length;
    if (k === 0) return [[]];
    if (k > n || k < 0) return result;

    const indices = Array.from({ length: k }, (_, i) => i);
    while (true) {
      result.push(indices.map(i => arr[i]));
      let i = k - 1;
      while (i >= 0 && indices[i] === i + n - k) i--;
      if (i < 0) break;
      indices[i]++;
      for (let j = i + 1; j < k; j++) indices[j] = indices[j - 1] + 1;
    }
    return result;
  }

  /**
   * Score a concrete team assignment.
   * Comparison order (lexicographic):
   *   1. unique partners (minimize partner repeats)
   *   2. matrix-aware co-play spread
   *   3. priority / games-played fairness
   * Soft-fail: still return the best option even when partner repeats are unavoidable.
   */
  private scoreAssignment(
    team1: string[],
    team2: string[],
    event: Event,
    coPlay: Map<string, number>
  ): ScoredAssignment {
    const ids = [...team1, ...team2];
    let prioritySum = 0;
    let gamesPlayedSum = 0;
    for (const id of ids) {
      prioritySum += this.getPlayerPriority(id, event);
      gamesPlayedSum += event.getRegistration(id)?.gamesPlayedCount ?? 0;
    }

    let partnerRepeats = 0;
    if (team1.length === 2 && this.hasPlayedTogether(team1[0], team1[1], event)) partnerRepeats++;
    if (team2.length === 2 && this.hasPlayedTogether(team2[0], team2[1], event)) partnerRepeats++;

    const team1Set = new Set(team1);
    let coPlayCost = 0;
    let maxCoPlay = 0;
    let zeroPairs = 0;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const c = this.getCoPlay(coPlay, ids[i], ids[j]);
        maxCoPlay = Math.max(maxCoPlay, c);
        if (c === 0) zeroPairs++;
        const sameTeam =
          (team1Set.has(ids[i]) && team1Set.has(ids[j])) ||
          (!team1Set.has(ids[i]) && !team1Set.has(ids[j]));
        // Teammate co-play hurts more than opponent co-play
        const weight = sameTeam ? 25 : 10;
        coPlayCost += weight * c * c;
      }
    }

    const matrixCost = coPlayCost + maxCoPlay * 30 - zeroPairs * 20;

    return {
      team1,
      team2,
      partnerRepeats,
      matrixCost,
      maxCoPlay,
      zeroPairs,
      prioritySum,
      gamesPlayedSum,
    };
  }

  /** Negative => a is better than b, per the rank order above */
  private compareAssignments(a: ScoredAssignment, b: ScoredAssignment): number {
    if (a.partnerRepeats !== b.partnerRepeats) return a.partnerRepeats - b.partnerRepeats;
    if (a.matrixCost !== b.matrixCost) return a.matrixCost - b.matrixCost;
    if (a.prioritySum !== b.prioritySum) return b.prioritySum - a.prioritySum;
    if (a.gamesPlayedSum !== b.gamesPlayedSum) return a.gamesPlayedSum - b.gamesPlayedSum;
    return 0;
  }

  /** Three unique ways to split four players into two pairs */
  private teamPartitions(ids: [string, string, string, string]): Array<{ team1: string[]; team2: string[] }> {
    const [a, b, c, d] = ids;
    return [
      { team1: [a, b], team2: [c, d] },
      { team1: [a, c], team2: [b, d] },
      { team1: [a, d], team2: [b, c] },
    ];
  }

  private buildWarning(best: ScoredAssignment): string | undefined {
    const parts: string[] = [];
    if (best.partnerRepeats > 0) {
      parts.push('repeat partners (no unused partnerships available)');
    }
    // This game increments every pair in the foursome by 1.
    // Warn when any pair is already at 2+ so the result would be 3+.
    if (best.maxCoPlay >= 2) {
      parts.push(
        `some players will share a court ${best.maxCoPlay + 1}+ times — cancel and wait if more players become available`
      );
    }
    if (parts.length === 0) return undefined;
    return `Best available grouping used — ${parts.join('; ')}`;
  }

  /**
   * Find the best 2v2 among waiting players. Always returns a grouping when
   * at least 4 players are available (soft-allows partner repeats).
   */
  private findBest2v2(
    available: Player[],
    event: Event,
    lockedTeam1: string[] = [],
    lockedTeam2: string[] = []
  ): ScoredAssignment | null {
    if (available.length + lockedTeam1.length + lockedTeam2.length < 4) return null;

    const coPlay = this.buildCoPlayCounts(event);
    const lockedCount = lockedTeam1.length + lockedTeam2.length;
    const need = 4 - lockedCount;
    if (need < 0) return null;
    if (need === 0) {
      return this.scoreAssignment(lockedTeam1, lockedTeam2, event, coPlay);
    }

    // Cap enumeration size; pool is already priority-sorted
    const pool = available.slice(0, Math.min(available.length, 14));
    if (pool.length < need) return null;

    let best: ScoredAssignment | null = null;
    const fillCombos = this.combinations(pool, need);

    for (const fill of fillCombos) {
      const fillIds = fill.map(p => p.id);
      const candidates = this.enumerateCompletions(lockedTeam1, lockedTeam2, fillIds);
      for (const { team1, team2 } of candidates) {
        if (team1.length + team2.length !== 4) continue;
        if (team1.length === 0 || team2.length === 0) continue;
        // Prefer true 2v2 when possible
        if (team1.length !== 2 || team2.length !== 2) continue;
        const scored = this.scoreAssignment(team1, team2, event, coPlay);
        if (!best || this.compareAssignments(scored, best) < 0) best = scored;
      }
    }

    return best;
  }

  /**
   * Place unlocked player IDs into empty team slots / complete both teams as 2v2.
   */
  private enumerateCompletions(
    lockedTeam1: string[],
    lockedTeam2: string[],
    fillIds: string[]
  ): Array<{ team1: string[]; team2: string[] }> {
    const t1Need = Math.max(0, 2 - lockedTeam1.length);
    const t2Need = Math.max(0, 2 - lockedTeam2.length);
    const results: Array<{ team1: string[]; team2: string[] }> = [];

    if (lockedTeam1.length === 0 && lockedTeam2.length === 0 && fillIds.length === 4) {
      return this.teamPartitions(fillIds as [string, string, string, string]);
    }

    // Choose which fill players go to team1 vs team2
    const t1Combos = this.combinations(fillIds, t1Need);
    for (const t1Extra of t1Combos) {
      const t1Set = new Set(t1Extra);
      const t2Extra = fillIds.filter(id => !t1Set.has(id));
      if (t2Extra.length !== t2Need) continue;
      results.push({
        team1: [...lockedTeam1, ...t1Extra],
        team2: [...lockedTeam2, ...t2Extra],
      });
    }

    return results;
  }

  private findBest1v2(available: Player[], event: Event): ScoredAssignment | null {
    if (available.length < 3) return null;
    const coPlay = this.buildCoPlayCounts(event);
    const pool = available.slice(0, Math.min(available.length, 10));
    let best: ScoredAssignment | null = null;

    for (let i = 0; i < pool.length; i++) {
      for (let j = 0; j < pool.length; j++) {
        if (j === i) continue;
        for (let k = j + 1; k < pool.length; k++) {
          if (k === i) continue;
          const solo = pool[i].id;
          const pair = [pool[j].id, pool[k].id];
          const scored = this.scoreAssignment([solo], pair, event, coPlay);
          if (!best || this.compareAssignments(scored, best) < 0) best = scored;
        }
      }
    }
    return best;
  }

  private commitAssignment(
    event: Event,
    eventId: string,
    courtId: number,
    assignment: ScoredAssignment
  ): ScheduleResult {
    const game = createGame(eventId, courtId, assignment.team1, assignment.team2);
    const warning = this.buildWarning(assignment);
    if (warning) game.allotmentWarning = warning;
    for (const pid of [...assignment.team1, ...assignment.team2]) {
      event.updateRegistration(pid, { status: 'PLAYING' });
    }
    event.games.push(game);
    return {
      success: true,
      game,
      warning,
    };
  }

  assignNextGame(eventId: string, courtId: number): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event) {
      return { success: false, reason: 'Event not found', blockingConstraints: ['Event does not exist'] };
    }
    if (event.isComplete()) {
      return { success: false, reason: 'Event has been ended', blockingConstraints: ['No more games can be scheduled'] };
    }
    if (courtId < 1 || courtId > event.courts) {
      return { success: false, reason: 'Invalid court number', blockingConstraints: [`Court ${courtId} does not exist`] };
    }
    if (event.knockout) {
      const { game, reason } = allotKnockoutOnCourt(event, courtId);
      if (!game) return { success: false, reason, blockingConstraints: [reason || 'No knockout match is ready'], shouldWait: true };
      return { success: true, game };
    }
    const alreadyActive = event.games.find(g => !g.completed && g.courtId === courtId);
    if (alreadyActive) {
      if (alreadyActive.started) {
        return { success: false, reason: `Court ${courtId} game has already started`, blockingConstraints: [`Court ${courtId} is currently in play`] };
      }
      this.releaseGamePlayers(event, alreadyActive);
      event.games = event.games.filter(g => !(!g.completed && g.courtId === courtId));
    }

    let available = this.getAvailablePlayers(event);
    if (alreadyActive && available.length > 4) {
      const others = available.filter(p => !new Set([...alreadyActive.players.team1, ...alreadyActive.players.team2]).has(p.id));
      if (others.length >= 4) {
        available = others;
      }
    }

    if (event.isFixedPartnerDoubles()) {
      return this.assignFixedGame(event, eventId, courtId);
    }

    if (event.isSinglesRoundRobin()) {
      if (available.length < 2) {
        return { success: false, reason: 'No players available to play next game yet', blockingConstraints: ['Need at least 2 waiting players'], shouldWait: true };
      }
      const best = this.findBest1v1(available, event);
      if (!best) {
        return { success: false, reason: 'Unable to pair waiting players', blockingConstraints: ['Try releasing some players from AWAY/RETIRED'], shouldWait: true };
      }
      return this.commitSinglesAssignment(event, eventId, courtId, best);
    }

    if (available.length < 3) {
      return { success: false, reason: 'No players available to play next game yet or unable to do pairing among waiting players', blockingConstraints: ['Insufficient available players'], shouldWait: true };
    }

    // Prefer best-balanced 2v2 (soft partner constraint) when 4+ waiting
    if (available.length >= 4) {
      const best = this.findBest2v2(available, event);
      if (best) {
        return this.commitAssignment(event, eventId, courtId, best);
      }
    }

    // Fallback: best 1v2 when only 3 players (or 2v2 somehow unavailable)
    const best1v2 = this.findBest1v2(available, event);
    if (best1v2) {
      return this.commitAssignment(event, eventId, courtId, best1v2);
    }

    return { success: false, reason: 'No players available to play next game yet or unable to do pairing among waiting players', blockingConstraints: ['Try releasing some players from AWAY/RETIRED'], shouldWait: true };
  }

  completePartialGame(eventId: string, courtId: number, team1: string[], team2: string[]): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event) {
      return { success: false, reason: 'Event not found', blockingConstraints: ['Event does not exist'] };
    }
    if (event.isComplete()) {
      return { success: false, reason: 'Event has been ended', blockingConstraints: ['No more games can be scheduled'] };
    }
    if (courtId < 1 || courtId > event.courts) {
      return { success: false, reason: 'Invalid court number', blockingConstraints: [`Court ${courtId} does not exist`] };
    }
    if (event.knockout) {
      return { success: false, reason: 'Knockouts are in progress — matches are allotted automatically', blockingConstraints: ['Knockouts in progress'] };
    }

    const alreadyActive = event.games.find(g => !g.completed && g.courtId === courtId);
    if (alreadyActive) {
      if (alreadyActive.started) {
        return { success: false, reason: `Court ${courtId} game has already started`, blockingConstraints: [`Court ${courtId} is currently in play`] };
      }
      this.releaseGamePlayers(event, alreadyActive);
      event.games = event.games.filter(g => !(!g.completed && g.courtId === courtId));
    }

    const selectedIds = new Set([...team1, ...team2]);
    if (selectedIds.size !== team1.length + team2.length) {
      return { success: false, reason: 'Duplicate players in selection', blockingConstraints: ['Players must be distinct'] };
    }

    for (const pid of selectedIds) {
      const reg = event.getRegistration(pid);
      if (!reg) {
        return { success: false, reason: `Player ${pid} is not registered for this event`, blockingConstraints: ['Invalid player'] };
      }
      if (reg.status !== 'WAITING') {
        return { success: false, reason: `Player is not available`, blockingConstraints: ['Player not WAITING'] };
      }
    }

    const totalSelected = team1.length + team2.length;

    if (event.isFixedPartnerDoubles()) {
      if (totalSelected >= 4) {
        if (!event.isRegisteredPair(team1) || !event.isRegisteredPair(team2)) {
          return { success: false, reason: 'Each side must be a registered fixed partner team', blockingConstraints: ['Invalid team pairing'] };
        }
        const rematchCount = this.buildTeamRematchCounts(event).get(this.matchupKey(team1, team2)) || 0;
        const assignment: FixedAssignment = {
          team1: [...team1],
          team2: [...team2],
          partnerRepeats: rematchCount > 0 ? 1 : 0,
          matrixCost: rematchCount,
          maxCoPlay: rematchCount,
          zeroPairs: rematchCount === 0 ? 1 : 0,
          prioritySum: 0,
          gamesPlayedSum: 0,
          awaySides: [],
        };
        return this.commitFixedAssignment(event, eventId, courtId, assignment, new FixedPartnerForecast(event));
      }
      return { success: false, reason: 'Select two complete teams for manual allotment', blockingConstraints: ['Need 2 fixed teams (4 players)'], shouldWait: true };
    }

    if (event.isSinglesRoundRobin()) {
      if (team1.length === 1 && team2.length === 1) {
        const coPlay = this.buildCoPlayCounts(event);
        const [p1, p2] = [team1[0], team2[0]];
        const opponentRepeat = this.hasPlayedTogether(p1, p2, event) ? 1 : 0;
        const rematchCount = this.getCoPlay(coPlay, p1, p2);
        const assignment: ScoredAssignment = {
          team1: [...team1],
          team2: [...team2],
          partnerRepeats: opponentRepeat,
          matrixCost: rematchCount,
          maxCoPlay: rematchCount,
          zeroPairs: rematchCount === 0 ? 1 : 0,
          prioritySum: 0,
          gamesPlayedSum: 0,
        };
        return this.commitSinglesAssignment(event, eventId, courtId, assignment);
      }
      return { success: false, reason: 'Select one player per side for manual allotment', blockingConstraints: ['Need 2 players (1v1)'], shouldWait: true };
    }

    if (totalSelected >= 4) {
      const coPlay = this.buildCoPlayCounts(event);
      const scored = this.scoreAssignment(team1, team2, event, coPlay);
      return this.commitAssignment(event, eventId, courtId, scored);
    }

    const remainingNeeded = 4 - totalSelected;
    const available = this.getAvailablePlayers(event).filter(p => !selectedIds.has(p.id));

    if (available.length < remainingNeeded) {
      return { success: false, reason: 'Not enough available players to complete the game', blockingConstraints: ['Insufficient available players'], shouldWait: true };
    }

    const best = this.findBest2v2(available, event, team1, team2);
    if (best) {
      return this.commitAssignment(event, eventId, courtId, best);
    }

    return { success: false, reason: 'No players available to play next game yet or unable to do pairing among waiting players', blockingConstraints: ['Try releasing some players from AWAY/RETIRED'], shouldWait: true };
  }

  cancelGame(eventId: string, gameId: string): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event) return { success: false, reason: 'Event not found' };
    const gameIndex = event.games.findIndex(g => g.id === gameId);
    if (gameIndex === -1) return { success: false, reason: 'Game not found' };
    const game = event.games[gameIndex];
    if (game.completed) return { success: false, reason: 'Game already completed' };

    const awaySides = new Set(game.awaySides || []);
    for (const side of ['team1', 'team2'] as const) {
      const status = awaySides.has(side) ? 'AWAY' : 'WAITING';
      for (const pid of game.players[side]) {
        if (event.isFixedPartnerDoubles()) {
          event.setTeamStatus(pid, status);
        } else {
          const reg = event.getRegistration(pid);
          if (reg) reg.status = status;
        }
      }
    }

    event.games.splice(gameIndex, 1);
    return { success: true, game };
  }

  /** An away team pulled into an allotment has turned up: it is no longer away for this game. */
  markSideAvailable(eventId: string, gameId: string, side: GameSide): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event) return { success: false, reason: 'Event not found' };
    if (side !== 'team1' && side !== 'team2') return { success: false, reason: 'Choose a team' };
    const game = event.games.find(g => g.id === gameId && !g.completed);
    if (!game) return { success: false, reason: 'Game not found' };
    if (!game.awaySides?.includes(side)) return { success: false, reason: 'That team is not marked away' };
    game.awaySides = game.awaySides.filter(s => s !== side);
    if (!game.awaySides.length) delete game.awaySides;
    return { success: true, game };
  }

  /**
   * Fixed partner doubles: record a forfeit for an allotted game whose team(s) are away.
   *  - One side absent: the team that turned up wins 11-5.
   *  - Both absent: both teams lose 5-11 (point difference −6 each).
   * The game counts as played for both teams, so they never meet again.
   * Absent teams stay AWAY; the team that turned up goes back to waiting.
   */
  forfeitGame(eventId: string, gameId: string, absent: GameSide | 'both'): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event) return { success: false, reason: 'Event not found' };
    if (!event.isFixedPartnerDoubles()) return { success: false, reason: 'Forfeits are only available for fixed partner doubles' };
    if (event.isComplete()) return { success: false, reason: 'Event has been ended' };
    if (!['team1', 'team2', 'both'].includes(absent)) return { success: false, reason: 'Choose which team is absent' };
    const game = event.games.find(g => g.id === gameId);
    if (!game) return { success: false, reason: 'Game not found' };
    if (game.completed) return { success: false, reason: 'Game already completed' };
    if (game.started) return { success: false, reason: 'Game has already started' };
    if (!event.isRegisteredPair(game.players.team1) || !event.isRegisteredPair(game.players.team2)) {
      return { success: false, reason: 'Each side must be a registered fixed partner team' };
    }
    // Forfeit only applies to teams that were away when the game was allotted.
    const away = new Set(game.awaySides || []);
    const allowed = absent === 'both' ? away.size === 2 : away.has(absent);
    if (!allowed) {
      return { success: false, reason: away.size ? 'Only a team marked away can forfeit' : 'Both teams are here — no forfeit needed' };
    }

    const now = new Date();
    if (!game.started) {
      game.gameNumber = event.nextGameNumber++;
      game.started = true;
      game.startedAt = now;
    }
    game.forfeit = absent;
    game.scores = absent === 'team1'
      ? [FORFEIT_LOSER_POINTS, FORFEIT_WINNER_POINTS]
      : absent === 'team2'
        ? [FORFEIT_WINNER_POINTS, FORFEIT_LOSER_POINTS]
        : [FORFEIT_LOSER_POINTS, FORFEIT_LOSER_POINTS];
    game.completed = true;
    game.completedAt = now;
    delete game.allotmentWarning;

    event.gameHistory.push({ ...game, players: { team1: [...game.players.team1], team2: [...game.players.team2] } });

    for (const side of ['team1', 'team2'] as const) {
      const pid = game.players[side][0];
      const reg = event.getRegistration(pid);
      if (!reg) continue;
      const newCount = reg.gamesPlayedCount + 1;
      const wasAbsent = absent === 'both' || absent === side;
      const status = newCount >= reg.targetGames || wasAbsent ? 'AWAY' : 'WAITING';
      event.syncTeamRegistration(pid, { gamesPlayedCount: newCount, status, priority: 5 });
    }

    return { success: true, game };
  }

  startGame(eventId: string, gameId: string): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event) return { success: false, reason: 'Event not found' };
    const game = event.games.find(g => g.id === gameId);
    if (!game) return { success: false, reason: 'Game not found' };
    if (game.completed) return { success: false, reason: 'Game already completed' };
    if (game.started) return { success: false, reason: 'Game has already started' };
    const requiredSideSize = event.isSinglesRoundRobin() ? 1 : 2;
    if (game.players.team1.length !== requiredSideSize || game.players.team2.length !== requiredSideSize) {
      for (const pid of [...game.players.team1, ...game.players.team2]) {
        if (event.isFixedPartnerDoubles()) {
          event.setTeamStatus(pid, 'WAITING');
        } else {
          const reg = event.getRegistration(pid);
          if (reg) reg.status = 'WAITING';
        }
      }
      event.games = event.games.filter(g => g.id !== gameId);
      const sizeLabel = event.isSinglesRoundRobin() ? '1v1' : '2v2';
      return {
        success: false,
        reason: `Both sides must have exactly ${requiredSideSize} player(s) to start the game`,
        blockingConstraints: [`Team size must be ${sizeLabel}`],
      };
    }
    if (event.isFixedPartnerDoubles()) {
      if (!event.isRegisteredPair(game.players.team1) || !event.isRegisteredPair(game.players.team2)) {
        for (const pid of [...game.players.team1, ...game.players.team2]) {
          event.setTeamStatus(pid, 'WAITING');
        }
        event.games = event.games.filter(g => g.id !== gameId);
        return { success: false, reason: 'Each side must be a registered fixed partner team', blockingConstraints: ['Invalid team pairing'] };
      }
    }
    game.gameNumber = event.nextGameNumber++;
    game.started = true;
    game.startedAt = new Date();
    // Starting the game means everyone turned up.
    delete game.awaySides;
    return { success: true, game };
  }

  endGame(eventId: string, gameId: string, scores?: { score_team1?: number; score_team2?: number }): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event) return { success: false, reason: 'Event not found' };
    const game = event.games.find(g => g.id === gameId);
    if (!game) return { success: false, reason: 'Game not found' };
    if (game.completed) return { success: false, reason: 'Game already completed' };
    if (!game.started) return { success: false, reason: 'Game has not started yet' };

    if (scores?.score_team1 !== undefined && scores?.score_team2 !== undefined) {
      game.scores = [scores.score_team1, scores.score_team2];
    }
    if (game.scores === undefined) {
      return { success: false, reason: 'Scores have not been provided yet', blockingConstraints: ['Score is required'] };
    }

    const [team1, team2] = game.scores;
    if (!isValidGameScore(team1, team2)) {
      return {
        success: false,
        reason: 'Invalid score: one team must reach 11 and win by 2 (11-10 golden point is allowed)',
        blockingConstraints: ['Score validation failed'],
      };
    }

    game.completed = true;
    game.completedAt = new Date();

    event.gameHistory.push({ ...game, players: { ...game.players, team1: [...game.players.team1], team2: [...game.players.team2] } });

    const allPlayerIds = [...game.players.team1, ...game.players.team2];
    const team1Ids = new Set(game.players.team1);
    const processedTeams = new Set<string>();

    for (const playerId of allPlayerIds) {
      const reg = event.getRegistration(playerId);
      if (!reg) continue;

      if (event.isFixedPartnerDoubles()) {
        const mateId = event.getTeamMate(playerId);
        const teamId = mateId ? teamKey(playerId, mateId) : playerId;
        if (processedTeams.has(teamId)) continue;
        processedTeams.add(teamId);

        const newCount = reg.gamesPlayedCount + 1;
        const newStatus = newCount >= reg.targetGames ? 'AWAY' : 'WAITING';
        event.syncTeamRegistration(playerId, {
          gamesPlayedCount: newCount,
          status: newStatus,
        });
        continue;
      }

      reg.gamesPlayedCount++;
      if (event.isSinglesRoundRobin()) {
        reg.consecutiveGamesPlayed = (reg.consecutiveGamesPlayed ?? 0) + 1;
      }
      if (reg.gamesPlayedCount >= reg.targetGames) {
        reg.status = 'AWAY';
      } else {
        reg.status = 'WAITING';
      }
      const relatedPlayer = allPlayerIds.find(pid => {
        if (pid === playerId) return false;
        if (event.isSinglesRoundRobin()) {
          return team1Ids.has(pid) !== team1Ids.has(playerId);
        }
        return team1Ids.has(pid) === team1Ids.has(playerId);
      });
      if (relatedPlayer && !reg.partners.includes(relatedPlayer)) {
        reg.partners.push(relatedPlayer);
      }
    }

    // Priority recency check (Step 6)
    const justFinishedIds = allPlayerIds;
    if (event.isSinglesRoundRobin()) {
      this.applySinglesEndGamePriority(event, justFinishedIds);
    } else {
      const wasBackToBack = new Set<string>();
      for (const pid of justFinishedIds) {
        const reg = event.getRegistration(pid);
        if (reg && this.getPlayerPriority(pid, event) === 7) {
          wasBackToBack.add(pid);
        }
      }
      for (const pid of justFinishedIds) {
        const reg = event.getRegistration(pid);
        if (reg && reg.status === 'WAITING') {
          if (event.isFixedPartnerDoubles()) {
            event.syncTeamRegistration(pid, { priority: 5 });
          } else {
            reg.priority = 5;
          }
        }
      }
      const newPlayerCount = event.getAvailablePlayers().filter(p => this.getPlayerPriority(p.id, event) === 10).length;
      if (newPlayerCount === 0 || newPlayerCount < 3) {
        const promoteCount = Math.random() < 0.5 ? 1 : 2;
        let promoted = 0;
        const promotedIds = new Set<string>();
        for (const pid of justFinishedIds) {
          if (!wasBackToBack.has(pid)) {
            const reg = event.getRegistration(pid);
            if (reg && reg.status === 'WAITING') {
              if (event.isFixedPartnerDoubles()) {
                event.syncTeamRegistration(pid, { priority: 7 });
              } else {
                reg.priority = 7;
              }
              promoted++;
              promotedIds.add(pid);
              if (promoted >= promoteCount) break;
            }
          }
        }
        if (promoted < promoteCount) {
          for (const pid of justFinishedIds) {
            if (promotedIds.has(pid)) continue;
            const reg = event.getRegistration(pid);
            if (reg && reg.status === 'WAITING') {
              if (event.isFixedPartnerDoubles()) {
                event.syncTeamRegistration(pid, { priority: 7 });
              } else {
                reg.priority = 7;
              }
              promoted++;
              if (promoted >= promoteCount) break;
            }
          }
        }
      }
    }

    // Knockouts move on by themselves: the next match goes on court as soon as its teams are known.
    const newGames = game.knockoutStage ? allotReadyKnockouts(event) : [];
    return { success: true, game, ...(newGames.length ? { newGames } : {}) };
  }

  /**
   * Move from the league to knockouts. Teams are seeded by league standings.
   * Games in progress must finish first; allotments that have not started are cancelled.
   * The first knockout match(es) are allotted straight away (court 1, then court 2).
   */
  startKnockouts(eventId: string, format: KnockoutFormat, thirdPlace: boolean): KnockoutResult {
    const fail = (reason: string): KnockoutResult => ({ success: false, reason, newGames: [], removedGames: [] });
    const event = this.db.getEvent(eventId);
    if (!event) return fail('Event not found');
    if (!supportsKnockouts(event)) return fail('Knockouts are only available for fixed partner doubles and singles');
    if (!event.isStarted()) return fail('Event has not started yet');
    if (event.isEnded()) return fail('Event has been ended');
    if (event.knockout) return fail('Knockouts have already started');
    if (!KNOCKOUT_FORMATS.includes(format)) return fail('Choose Finals, Semi-finals or Eliminator');

    const inPlay = event.games.filter(g => !g.completed && g.started).map(g => g.courtId).sort((a, b) => a - b);
    if (inPlay.length) {
      return fail(`Finish the game${inPlay.length > 1 ? 's' : ''} in progress on court ${inPlay.join(', ')} first`);
    }
    const standings = leagueStandings(event);
    const needed = KNOCKOUT_TEAMS[format];
    if (standings.length < needed) {
      const have = standings.length;
      return fail(`Needs ${needed} ranked ${knockoutEntryNoun(event, needed)} — only ${have} ${knockoutEntryNoun(event, have)} ${have === 1 ? 'has' : 'have'} played`);
    }

    const removedGames = event.games.filter(g => !g.completed);
    for (const g of removedGames) this.releaseGamePlayers(event, g);
    event.games = event.games.filter(g => g.completed);

    event.knockout = {
      format,
      thirdPlace: format === 'SEMIFINAL' && !!thirdPlace,
      seeds: standings.slice(0, needed).map(s => s.teamId),
      startedAt: new Date().toISOString(),
    };
    return { success: true, newGames: allotReadyKnockouts(event), removedGames };
  }

  /** Back out of knockouts, allowed only while no knockout match has started. */
  cancelKnockouts(eventId: string): KnockoutResult {
    const fail = (reason: string): KnockoutResult => ({ success: false, reason, newGames: [], removedGames: [] });
    const event = this.db.getEvent(eventId);
    if (!event) return fail('Event not found');
    if (!event.knockout) return fail('Knockouts have not started');
    if (event.isEnded()) return fail('Event has been ended');
    const played = [...event.games, ...event.gameHistory].some(g => g.knockoutStage && (g.started || g.completed));
    if (played) return fail('A knockout match has already started');

    const removedGames = event.games.filter(g => !g.completed && g.knockoutStage);
    for (const g of removedGames) {
      for (const side of [g.players.team1, g.players.team2]) {
        const reg = event.getRegistration(side[0]);
        const status = reg && reg.gamesPlayedCount >= reg.targetGames ? 'AWAY' : 'WAITING';
        event.setTeamStatus(side[0], status);
      }
    }
    event.games = event.games.filter(g => !removedGames.includes(g));
    delete event.knockout;
    return { success: true, newGames: [], removedGames };
  }

  /**
   * Edit the score of a completed knockout game. If the winner changes, later matches
   * that were allotted (not started) are re-allotted with the right team; once a later
   * match has started the winner can no longer change.
   */
  editKnockoutScore(eventId: string, game: Game, scores: [number, number]): ScheduleResult {
    const event = this.db.getEvent(eventId);
    if (!event || !game.knockoutStage) return { success: false, reason: 'Game not found' };
    if (!isValidGameScore(scores[0], scores[1])) {
      return { success: false, reason: 'Invalid score: one team must reach 11 and win by 2 (11-10 golden point is allowed)' };
    }
    const winnerOf = (s: [number, number] | undefined) =>
      s ? sideTeamId(s[0] > s[1] ? game.players.team1 : game.players.team2) : undefined;
    const winnerChanges = winnerOf(game.scores) !== winnerOf(scores);

    let removedGames: Game[] = [];
    if (winnerChanges) {
      const deps = new Set(dependentStages(game.knockoutStage));
      const later = [...event.games, ...event.gameHistory].filter(g => g.knockoutStage && deps.has(g.knockoutStage));
      if (later.some(g => g.started || g.completed)) {
        return { success: false, reason: 'The next knockout match has already started — the winner can no longer change' };
      }
      removedGames = event.games.filter(g => !g.completed && g.knockoutStage && deps.has(g.knockoutStage));
      for (const g of removedGames) this.releaseGamePlayers(event, g);
      event.games = event.games.filter(g => !removedGames.includes(g));
    }

    for (const g of [...event.games, ...event.gameHistory]) {
      if (g.id === game.id) g.scores = [...scores];
    }
    const newGames = winnerChanges ? allotReadyKnockouts(event) : [];
    return { success: true, game, newGames, removedGames };
  }
}
