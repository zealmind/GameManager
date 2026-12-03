/**
 * King of the Courts — pure ladder engine (no I/O).
 *
 * Courts are numbered 1 (top) … n (bottom). Each round every court plays one
 * doubles game; winners move up, losers move down, and wait areas hold players
 * who sit out a game according to the event settings.
 */
export declare const KOC_MIN_COURTS = 3;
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
export declare const DEFAULT_KOC_SETTINGS: KocSettings;
export declare function createKocState(settings?: Partial<KocSettings>): KocState;
/** Apply the dependency rule: demote-to-bottom wait requires both demotion wait and bottom-loser wait. */
export declare function normalizeKocSettings(s: KocSettings): KocSettings;
/** Nominal wait seats for a court (bottom court may additionally queue extra players). */
export declare function waitSeatsForCourt(settings: KocSettings, courts: number, courtId: number): number;
/** Exact number of players needed to fill every court and every wait seat. */
export declare function seatCapacity(settings: KocSettings, courts: number): number;
export interface KocPlayerCountCheck {
    ok: boolean;
    seats: number;
    players: number;
    /** Players beyond the seat count (queue at the bottom court). */
    extras: number;
    error?: string;
}
export declare function checkPlayerCount(settings: KocSettings, courts: number, players: number): KocPlayerCountCheck;
/**
 * Recommend wait settings for a player count. Prefers an exact seat match; otherwise the
 * largest seat count below the player count that lets extras queue at the bottom.
 * Returns null when no combination fits (too few players).
 */
export declare function recommendKocSettings(courts: number, players: number, crownStartRound?: number): KocSettings | null;
/** Smallest player count that can run with the given settings. */
export declare function minimumPlayers(settings: KocSettings, courts: number): number;
/** Round 1: random placement on courts, then wait seats top-down, extras queue at the bottom. */
export declare function seedFirstRound(settings: KocSettings, courts: number, playerIds: string[], rng?: Rng): KocLineup;
/** Compute who plays where in the next round from the last round's results. */
export declare function computeNextLineup(settings: KocSettings, courts: number, results: KocCourtResult[], waitAreas: KocWaitAreas): KocLineup;
/**
 * Split four players into two teams. Never pair a player with their most recent
 * partner when avoidable, then minimise repeat partnerships, random tie-break.
 */
export declare function splitKocTeams(players: string[], lastPartner: Map<string, string>, partnerCounts: Map<string, number>, rng?: Rng): {
    team1: string[];
    team2: string[];
};
export interface KocGameLike {
    courtId: number;
    roundNumber?: number;
    winnerTeam?: 1 | 2;
    completed: boolean;
    players: {
        team1: string[];
        team2: string[];
    };
    completedAt?: Date | string;
}
/** Most recent partner per player and partnership counts, from completed games in round order. */
export declare function buildPartnerHistory(games: KocGameLike[]): {
    lastPartner: Map<string, string>;
    partnerCounts: Map<string, number>;
};
export interface KocStanding {
    playerId: string;
    crownPoints: number;
    /** Wins per court (index = court id) counted from the crown start round. */
    courtWins: number[];
    totalWins: number;
    gamesPlayed: number;
}
export declare function computeKocStandings(games: KocGameLike[], playerIds: string[], courts: number, crownStartRound: number): KocStanding[];
//# sourceMappingURL=KingOfCourts.d.ts.map