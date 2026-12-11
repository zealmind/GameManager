import { randomUUID } from 'node:crypto';
import { Player } from './Player';
import type { Game } from './Game';
import type { EventPlayerRegistration, PlayerStatus } from './EventPlayerRegistration';
import {
  KOC_MIN_COURTS,
  checkPlayerCount,
  createKocState,
  normalizeKocSettings,
  recommendKocSettings,
  redistributeWaitAreas,
  type KocSettings,
  type KocState,
} from './KingOfCourts';

export type EventFormat = 'ROTATING_DOUBLES' | 'FIXED_PARTNER_DOUBLES' | 'SINGLES_ROUND_ROBIN' | 'KING_OF_COURTS';

export interface EventTeam {
  id: string;
  playerIds: [string, string];
  gamesPlayed: number;
  targetGames: number;
  status: PlayerStatus;
  priority: number;
}

export const CITY_MAX_LENGTH = 60;

/** Trim and collapse whitespace; empty becomes undefined. Returns 'invalid' when too long. */
export function normalizeCity(raw: unknown): string | undefined | 'invalid' {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return 'invalid';
  const city = raw.trim().replace(/\s+/g, ' ');
  if (!city) return undefined;
  return city.length > CITY_MAX_LENGTH ? 'invalid' : city;
}

/** A super user's decision on whether an ended event's games count on the public leaderboard. */
export interface LeaderboardReview {
  status: 'APPROVED' | 'REJECTED';
  /** Reviewer's name (and email) at the time of review. */
  by: string;
  at: string; // ISO timestamp
  note?: string;
}

export type LeaderboardStatus = 'NOT_ENDED' | 'PENDING' | 'APPROVED' | 'REJECTED';

/**
 * Knockouts after the qualification (league) games: fixed partner doubles (a side is a team)
 * and singles round robin (a side is a player).
 *  - FINAL:      seed 1 v seed 2.
 *  - SEMIFINAL:  1 v 4 and 2 v 3; winners play the final, losers optionally play for 3rd place.
 *  - ELIMINATOR: 2 v 3; the winner plays seed 1 in the final.
 */
export type KnockoutFormat = 'FINAL' | 'SEMIFINAL' | 'ELIMINATOR';

export interface KnockoutState {
  format: KnockoutFormat;
  /** Semi-finals only: the semi-final losers play for 3rd place. */
  thirdPlace: boolean;
  /** Qualified team ids (player ids in singles), best league rank first. */
  seeds: string[];
  startedAt: string; // ISO timestamp
}

/** No review yet on an ended event means it is waiting for a super user. */
export function leaderboardStatus(event: { isEnded(): boolean; leaderboardReview?: LeaderboardReview }): LeaderboardStatus {
  if (!event.isEnded()) return 'NOT_ENDED';
  return event.leaderboardReview?.status || 'PENDING';
}

export function teamKey(playerIdA: string, playerIdB: string): string {
  return playerIdA < playerIdB ? `${playerIdA}|${playerIdB}` : `${playerIdB}|${playerIdA}`;
}

export class Event {
  id: string;
  name: string;
  /** Where the event was played; used to filter the public leaderboard. */
  city?: string;
  /** Set to 'IMPORT' for events created from an uploaded DUPR results sheet. */
  source?: 'IMPORT';
  /** Super-user approval for the public leaderboard; absent = pending review. */
  leaderboardReview?: LeaderboardReview;
  format: EventFormat;
  players: Map<string, Player>; // playerId -> Player (registered in this event)
  registrations: Map<string, EventPlayerRegistration>; // playerId -> EventPlayerRegistration
  games: Game[];
  courts: number;
  totalGamesToPlay: number;
  gameHistory: Game[]; // completed games
  nextGameNumber: number;
  createdAt: Date;
  startedAt?: Date;
  endedAt?: Date;
  sharedAccess: Array<{ token: string; permission: 'viewer' | 'moderator'; invitedBy: string; createdAt: string }>;
  /** King of the Courts ladder state (only for KING_OF_COURTS events). */
  koc?: KocState;
  /** Knockout stage (fixed partner doubles / singles), set once the organizer moves on from the league. */
  knockout?: KnockoutState;

  constructor(name: string, totalGamesToPlay: number, numCourts: number, format: EventFormat = 'ROTATING_DOUBLES') {
    this.id = randomUUID();
    this.name = name;
    this.format = format;
    this.players = new Map<string, Player>();
    this.registrations = new Map<string, EventPlayerRegistration>();
    this.games = []; // currently active games (max courts)
    this.courts = numCourts;
    this.totalGamesToPlay = totalGamesToPlay;
    this.gameHistory = []; // completed games
    this.nextGameNumber = 1;
    this.createdAt = new Date();
    this.sharedAccess = [];
    if (format === 'KING_OF_COURTS') {
      this.koc = createKocState();
    }
  }

  isKingOfCourts(): boolean {
    return this.format === 'KING_OF_COURTS';
  }

  /** KOC: ensure state exists and return it. */
  getKocState(): KocState {
    if (!this.koc) this.koc = createKocState();
    return this.koc;
  }

  /** KOC: while settings are automatic, follow the recommendation for the current player count. */
  applyKocRecommendation(): void {
    if (!this.isKingOfCourts() || this.isStarted()) return;
    const state = this.getKocState();
    if (!state.autoSettings) return;
    const rec = recommendKocSettings(this.courts, this.registrations.size, state.settings.crownStartRound);
    if (rec) state.settings = rec;
  }

  /**
   * KOC: update settings. Explicit wait settings switch off automatic mode.
   * After the start, wait settings can still change if the player count fits them;
   * the waiting players then move into the new wait areas.
   */
  updateKocSettings(input: Partial<KocSettings> & { autoSettings?: boolean }): { ok: boolean; error?: string } {
    if (!this.isKingOfCourts()) return { ok: false, error: 'Not a King of the Courts event' };
    const state = this.getKocState();
    const waitKeys: Array<keyof KocSettings> = ['courtDemotionWait', 'topWinnerWait', 'bottomLoserWait', 'demoteToBottomWait'];
    const changesWaits = waitKeys.some(k => input[k] !== undefined);
    if (this.isEnded() && (changesWaits || input.autoSettings !== undefined || input.crownStartRound !== undefined)) {
      return { ok: false, error: 'Cannot edit event parameters after the event has ended' };
    }
    if (input.crownStartRound !== undefined) {
      if (!Number.isInteger(input.crownStartRound) || input.crownStartRound < 1) {
        return { ok: false, error: 'Crown points start round must be at least 1' };
      }
    }
    let next: KocSettings = { ...state.settings };
    for (const k of waitKeys) {
      if (input[k] !== undefined) (next as any)[k] = !!input[k];
    }
    if (input.crownStartRound !== undefined) next.crownStartRound = input.crownStartRound;
    next = normalizeKocSettings(next);

    if (this.isStarted()) {
      if (input.autoSettings === true) {
        const rec = recommendKocSettings(this.courts, this.registrations.size, next.crownStartRound);
        if (!rec) return { ok: false, error: 'No wait settings fit this player count' };
        next = rec;
      }
      const check = checkPlayerCount(next, this.courts, this.registrations.size);
      if (!check.ok) return { ok: false, error: check.error };
      state.waitAreas = redistributeWaitAreas(next, this.courts, state.waitAreas || {});
      if (state.prevWaitAreas) {
        state.prevWaitAreas = redistributeWaitAreas(next, this.courts, state.prevWaitAreas);
      }
    }

    state.settings = next;
    if (input.autoSettings !== undefined) {
      state.autoSettings = !!input.autoSettings;
    } else if (changesWaits) {
      state.autoSettings = false;
    }
    this.applyKocRecommendation();
    return { ok: true };
  }

  isFixedPartnerDoubles(): boolean {
    return this.format === 'FIXED_PARTNER_DOUBLES';
  }

  isSinglesRoundRobin(): boolean {
    return this.format === 'SINGLES_ROUND_ROBIN';
  }

  isStarted(): boolean {
    return !!this.startedAt;
  }

  isEnded(): boolean {
    return !!this.endedAt;
  }

  start(): void {
    if (this.isStarted()) return;
    this.startedAt = new Date();
    for (const reg of this.registrations.values()) {
      if (reg.status !== 'RETIRED') {
        reg.status = 'WAITING';
      }
    }
    this.assignNickNames();
  }

  validateCanStart(): { ok: boolean; error?: string } {
    if (this.isKingOfCourts()) {
      if (this.courts < KOC_MIN_COURTS) {
        return { ok: false, error: `King of the Courts needs at least ${KOC_MIN_COURTS} courts` };
      }
      const check = checkPlayerCount(this.getKocState().settings, this.courts, this.registrations.size);
      return check.ok ? { ok: true } : { ok: false, error: check.error };
    }
    if (this.isFixedPartnerDoubles()) {
      const teams = this.getTeams();
      if (teams.length < 2) {
        return { ok: false, error: 'Need at least 2 teams to start' };
      }
      if (this.registrations.size % 2 !== 0) {
        return { ok: false, error: 'Every player must have a partner' };
      }
      for (const reg of this.registrations.values()) {
        if (!reg.fixedPartnerId || !this.registrations.has(reg.fixedPartnerId)) {
          return { ok: false, error: 'Every player must have a partner' };
        }
        if (reg.fixedPartnerId === reg.playerId) {
          return { ok: false, error: 'Every player must have a partner' };
        }
      }
      return { ok: true };
    }
    if (this.registrations.size < 4) {
      return { ok: false, error: 'Need at least 4 players to start' };
    }
    return { ok: true };
  }

  /** Assign unique per-event nicknames on registrations. Returns true if any changed. */
  assignNickNames(): boolean {
    const regs = Array.from(this.registrations.values());
    const nickCounts = new Map<string, number>();
    for (const reg of regs) {
      if (!reg.nickName) continue;
      nickCounts.set(reg.nickName, (nickCounts.get(reg.nickName) || 0) + 1);
    }
    let changed = false;
    // Collisions (e.g. migrated global nicknames) — clear and reassign all
    if ([...nickCounts.values()].some(c => c > 1)) {
      for (const reg of regs) delete reg.nickName;
      changed = true;
    }

    const usedLetters = new Set(
      regs.map(r => r.nickName).filter((n): n is string => !!n)
    );
    const unassigned = regs.filter(r => !r.nickName);
    if (unassigned.length === 0) return changed;

    let nextCode = 65;
    const nextLetter = (): string => {
      while (usedLetters.has(String.fromCharCode(nextCode))) nextCode++;
      const letter = String.fromCharCode(nextCode);
      usedLetters.add(letter);
      nextCode++;
      return letter;
    };

    const shuffled = [...unassigned];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    shuffled.forEach(r => { r.nickName = nextLetter(); });
    return true;
  }

  getTeamMate(playerId: string): string | undefined {
    const reg = this.registrations.get(playerId);
    return reg?.fixedPartnerId;
  }

  getTeams(): EventTeam[] {
    if (!this.isFixedPartnerDoubles()) return [];

    const seen = new Set<string>();
    const teams: EventTeam[] = [];

    for (const reg of this.registrations.values()) {
      if (!reg.fixedPartnerId) continue;
      const key = teamKey(reg.playerId, reg.fixedPartnerId);
      if (seen.has(key)) continue;
      seen.add(key);

      const mateReg = this.registrations.get(reg.fixedPartnerId);
      const gamesPlayed = reg.gamesPlayedCount;
      const targetGames = reg.targetGames;
      const status = reg.status;
      const priority = reg.priority;

      teams.push({
        id: key,
        playerIds: reg.playerId < reg.fixedPartnerId
          ? [reg.playerId, reg.fixedPartnerId]
          : [reg.fixedPartnerId, reg.playerId],
        gamesPlayed,
        targetGames,
        status: mateReg && mateReg.status !== status ? this.mergeTeamStatus(reg.status, mateReg.status) : status,
        priority: Math.max(priority, mateReg?.priority ?? priority),
      });
    }

    return teams;
  }

  private mergeTeamStatus(a: PlayerStatus, b: PlayerStatus): PlayerStatus {
    const order: PlayerStatus[] = ['PLAYING', 'WAITING', 'FULLFILLED', 'AWAY', 'UNAVAILABLE', 'RETIRED'];
    const rank = (s: PlayerStatus) => order.indexOf(s);
    return rank(a) <= rank(b) ? a : b;
  }

  isRegisteredPair(playerIds: string[]): boolean {
    if (playerIds.length !== 2) return false;
    const [a, b] = playerIds;
    const regA = this.registrations.get(a);
    const regB = this.registrations.get(b);
    return !!regA && !!regB && regA.fixedPartnerId === b && regB.fixedPartnerId === a;
  }

  addTeam(playerA: Player, playerB: Player): void {
    if (playerA.id === playerB.id) {
      throw new Error('A team cannot include the same player twice');
    }
    this.addPlayer(playerA);
    this.addPlayer(playerB);

    const regA = this.registrations.get(playerA.id)!;
    const regB = this.registrations.get(playerB.id)!;
    regA.fixedPartnerId = playerB.id;
    regB.fixedPartnerId = playerA.id;
  }

  // Player registration
  addPlayer(player: Player): void {
    if (!this.players.has(player.id)) {
      this.players.set(player.id, player);
      const registration: EventPlayerRegistration = {
        eventId: this.id,
        playerId: player.id,
        gamesPlayedCount: 0,
        status: this.isStarted() ? 'WAITING' : 'WAITING',
        targetGames: this.calculateInitialTargetGames(),
        partners: [],
        priority: 10,
        consecutiveGamesPlayed: 0,
      };
      this.registrations.set(player.id, registration);
      this.applyKocRecommendation();
    }
  }

  removeTeam(playerId: string): void {
    const mateId = this.getTeamMate(playerId);
    if (this.isStarted()) {
      const reg = this.registrations.get(playerId);
      const mateReg = mateId ? this.registrations.get(mateId) : undefined;
      if ((reg && reg.status === 'PLAYING') || (mateReg && mateReg.status === 'PLAYING')) {
        throw new Error('Cannot remove a team that is currently playing');
      }
      if (reg) reg.status = 'RETIRED';
      if (mateReg) mateReg.status = 'RETIRED';
      return;
    }

    this.players.delete(playerId);
    this.registrations.delete(playerId);
    if (mateId) {
      this.players.delete(mateId);
      this.registrations.delete(mateId);
    }
  }

  removePlayer(playerId: string): void {
    if (this.isFixedPartnerDoubles()) {
      this.removeTeam(playerId);
      return;
    }

    if (this.isStarted()) {
      const reg = this.registrations.get(playerId);
      if (reg && reg.status === 'PLAYING') {
        throw new Error('Cannot remove a player who is currently playing');
      }
      this.registrations.get(playerId) && (this.registrations.get(playerId)!.status = 'RETIRED');
      return;
    }
    this.players.delete(playerId);
    this.registrations.delete(playerId);
    this.applyKocRecommendation();
  }

  setTeamStatus(playerId: string, status: PlayerStatus, extra?: Partial<EventPlayerRegistration>): void {
    const mateId = this.getTeamMate(playerId);
    const ids = mateId ? [playerId, mateId] : [playerId];
    for (const id of ids) {
      this.updateRegistration(id, { status, ...extra });
    }
  }

  syncTeamRegistration(playerId: string, fields: Partial<Omit<EventPlayerRegistration, 'eventId' | 'playerId'>>): void {
    const mateId = this.getTeamMate(playerId);
    this.updateRegistration(playerId, fields);
    if (mateId) {
      this.updateRegistration(mateId, fields);
    }
  }

  getPlayer(playerId: string): Player | undefined {
    return this.players.get(playerId);
  }

  getRegistration(playerId: string): EventPlayerRegistration | undefined {
    return this.registrations.get(playerId);
  }

  updateRegistration(playerId: string, updates: Partial<Omit<EventPlayerRegistration, 'eventId' | 'playerId'>>): EventPlayerRegistration | undefined {
    const registration = this.registrations.get(playerId);
    if (!registration) return undefined;

    const updated = { ...registration, ...updates };
    this.registrations.set(playerId, updated);
    return updated;
  }

  private calculateInitialTargetGames(): number {
    return this.totalGamesToPlay;
  }

  recalculateTargetGames(): void {
    const availablePlayers = Array.from(this.registrations.values()).filter(r => !['UNAVAILABLE', 'AWAY', 'RETIRED'].includes(r.status));

    availablePlayers.forEach(reg => {
      // Games lost to late forfeits (rotating doubles) stay lost.
      this.updateRegistration(reg.playerId, { targetGames: Math.max(0, this.totalGamesToPlay - (reg.forfeitedGames ?? 0)) });
    });
  }

  /**
   * Update operational event parameters before the event is ended.
   * Court count cannot drop below a court that still has an active game.
   */
  updateParameters(params: { courts?: number; totalGamesToPlay?: number }): { ok: boolean; error?: string } {
    if (this.isEnded()) {
      return { ok: false, error: 'Cannot edit event parameters after the event has ended' };
    }

    if (this.isKingOfCourts() && params.totalGamesToPlay !== undefined) {
      return { ok: false, error: 'King of the Courts has no allowed number of games per player' };
    }

    if (params.courts !== undefined) {
      if (!Number.isInteger(params.courts) || params.courts < 1) {
        return { ok: false, error: 'Court count must be at least 1' };
      }
      if (this.isKingOfCourts()) {
        if (params.courts < KOC_MIN_COURTS) {
          return { ok: false, error: `King of the Courts needs at least ${KOC_MIN_COURTS} courts` };
        }
        if (this.isStarted() && params.courts !== this.courts) {
          return { ok: false, error: 'Court count is fixed once a King of the Courts event has started' };
        }
        this.courts = params.courts;
        this.applyKocRecommendation();
        return { ok: true };
      }
      const blockingCourts = [...new Set(
        this.games
          .filter(g => !g.completed && g.courtId > params.courts!)
          .map(g => g.courtId)
      )].sort((a, b) => a - b);
      if (blockingCourts.length > 0) {
        const label = blockingCourts.length === 1 ? 'court' : 'courts';
        return {
          ok: false,
          error: `Cannot reduce courts while games are active on ${label} ${blockingCourts.join(', ')}`,
        };
      }
      this.courts = params.courts;
    }

    if (params.totalGamesToPlay !== undefined) {
      if (!Number.isInteger(params.totalGamesToPlay) || params.totalGamesToPlay < 1) {
        return { ok: false, error: 'Allowed number of games must be at least 1' };
      }
      this.applyTargetGamesChange(params.totalGamesToPlay);
    }

    return { ok: true };
  }

  private applyTargetGamesChange(newTarget: number): void {
    this.totalGamesToPlay = newTarget;

    for (const reg of this.registrations.values()) {
      if (reg.status === 'RETIRED') continue;

      const wasFulfilled = reg.gamesPlayedCount >= reg.targetGames || reg.status === 'FULLFILLED';
      // Games lost to late forfeits (rotating doubles) stay lost.
      const playerTarget = Math.max(0, newTarget - (reg.forfeitedGames ?? 0));
      this.updateRegistration(reg.playerId, { targetGames: playerTarget });
      const updated = this.registrations.get(reg.playerId);
      if (!updated) continue;
      if (updated.status === 'PLAYING' || updated.status === 'UNAVAILABLE') continue;

      if (updated.gamesPlayedCount >= playerTarget) {
        if (updated.status === 'WAITING' || updated.status === 'FULLFILLED') {
          updated.status = 'AWAY';
        }
      } else if (wasFulfilled && (updated.status === 'AWAY' || updated.status === 'FULLFILLED')) {
        updated.status = 'WAITING';
      }
    }
  }

  getAvailablePlayers(): Player[] {
    if (this.isFixedPartnerDoubles()) {
      const teams = this.getTeams().filter(t => t.status === 'WAITING');
      const players: Player[] = [];
      for (const team of teams) {
        for (const pid of team.playerIds) {
          const player = this.players.get(pid);
          if (player) players.push(player);
        }
      }
      return players;
    }

    return Array.from(this.players.values())
      .filter(player => {
        const reg = this.registrations.get(player.id);
        return reg && reg.status === 'WAITING';
      });
  }

  getAverageGamesPlayed(): number {
    if (this.isFixedPartnerDoubles()) {
      const teams = this.getTeams();
      if (teams.length === 0) return 0;
      const total = teams.reduce((sum, team) => sum + team.gamesPlayed, 0);
      return total / teams.length;
    }

    const registrations = Array.from(this.registrations.values());
    if (registrations.length === 0) return 0;
    const total = registrations.reduce((sum, reg) => sum + reg.gamesPlayedCount, 0);
    return total / registrations.length;
  }

  getPlayersSortedByDeficit(): Player[] {
    const avg = this.getAverageGamesPlayed();
    const availableRegs = Array.from(this.registrations.values())
      .filter(reg => !['UNAVAILABLE', 'AWAY', 'RETIRED'].includes(reg.status));

    return availableRegs
      .map(reg => this.players.get(reg.playerId)!)
      .sort((a, b) => {
        const regA = this.registrations.get(a.id)!;
        const regB = this.registrations.get(b.id)!;
        const deficitA = avg - regA.gamesPlayedCount;
        const deficitB = avg - regB.gamesPlayedCount;
        return deficitB - deficitA;
      });
  }

  isComplete(): boolean {
    return this.isEnded();
  }
}
