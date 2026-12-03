export interface Game {
    id: string;
    eventId: string;
    gameNumber: number;
    courtId: number;
    players: {
        team1: string[];
        team2: string[];
    };
    scores?: [number, number];
    createdAt: Date;
    completed: boolean;
    started: boolean;
    startedAt?: Date;
    completedAt?: Date;
    /** Soft-constraint notice from auto/manual allotment (shown until start/cancel) */
    allotmentWarning?: string;
    /** King of the Courts: round this game belongs to. */
    roundNumber?: number;
    /** King of the Courts: winning side (no scores are kept). */
    winnerTeam?: 1 | 2;
}
export declare function createGame(eventId: string, courtId: number, team1: string[], team2: string[]): Game;
//# sourceMappingURL=Game.d.ts.map