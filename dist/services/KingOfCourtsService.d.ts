import { Event } from '../models/Event';
import { type Game } from '../models/Game';
import { recommendKocSettings, type KocStanding, type Rng } from '../models/KingOfCourts';
export type KocPhase = 'IDLE' | 'ALLOTTED' | 'PLAYING';
export type KocResult = {
    ok: true;
} | {
    ok: false;
    error: string;
};
export declare function getKocPhase(event: Event): KocPhase;
/** Allot the next round on every court (round 1 is random; later rounds follow the ladder). */
export declare function allotKocRound(event: Event, rng?: Rng): KocResult;
/** Undo an allotment that has not started. */
export declare function cancelKocAllotment(event: Event): KocResult;
/** Round 1 only: swap any two players between courts, sides and wait areas before starting. */
export declare function swapKocPlayers(event: Event, playerA: string, playerB: string): KocResult;
export declare function startKocRound(event: Event): KocResult;
/**
 * Record (or clear with null) the winner of a court. Allowed while the round is in
 * progress, or for the last finished round until the next round is allotted.
 */
export declare function setKocWinner(event: Event, gameId: string, team: 1 | 2 | null): KocResult & {
    game?: Game;
};
/** End the round on all courts. Every court must have a winner. */
export declare function endKocRound(event: Event): KocResult;
export interface KocSummary {
    settings: ReturnType<Event['getKocState']>['settings'];
    autoSettings: boolean;
    round: number;
    phase: KocPhase;
    seats: number;
    waitSeats: Record<number, number>;
    playerCount: {
        ok: boolean;
        error?: string;
        extras: number;
    };
    recommended: ReturnType<typeof recommendKocSettings>;
    waitAreas: Record<number, string[]>;
    standings: KocStanding[];
}
/** Everything the UI needs about the ladder. */
export declare function buildKocSummary(event: Event): KocSummary;
//# sourceMappingURL=KingOfCourtsService.d.ts.map