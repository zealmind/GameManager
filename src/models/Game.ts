import { randomUUID } from 'node:crypto';

export interface Game {
  id: string; // UUID
  eventId: string; // UUID
  gameNumber: number;
  courtId: number;
  players: {
    team1: string[]; // player IDs
    team2: string[]; // player IDs
  };
  scores?: [number, number]; // team1 score, team2 score (undefined if not completed)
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

export function createGame(
  eventId: string,
  courtId: number,
  team1: string[],
  team2: string[]
): Game {
  return {
    id: randomUUID(),
    eventId,
    gameNumber: 0,
    courtId,
    players: {
      team1,
      team2,
    },
    scores: undefined,
    createdAt: new Date(),
    completed: false,
    started: false,
  };
}