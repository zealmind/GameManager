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
  /**
   * Fixed partner doubles: sides whose team was away when the game was allotted
   * (pulled in because they were needed). Cancelling the allotment sends them back to AWAY.
   */
  awaySides?: GameSide[];
  /**
   * Rotating doubles: the player(s) on the away side(s) who are actually away (their
   * partner for this game is present). Absent for formats with fixed sides.
   */
  awayPlayerIds?: string[];
  /** Fixed partner doubles: the side(s) that forfeited. The game counts as played for both teams. */
  forfeit?: GameSide | 'both';
  /** Fixed partner doubles / singles: knockout match this game belongs to (absent for league games). */
  knockoutStage?: KnockoutStage;
}

export type GameSide = 'team1' | 'team2';

/** SF1/SF2 semi-finals, EL eliminator, 3P third-place match, F final. */
export type KnockoutStage = 'SF1' | 'SF2' | 'EL' | '3P' | 'F';
export const KNOCKOUT_STAGES: KnockoutStage[] = ['SF1', 'SF2', 'EL', '3P', 'F'];

/** Forfeit scoring: the team that turned up gets 11, an absent team gets 5. */
export const FORFEIT_WINNER_POINTS = 11;
export const FORFEIT_LOSER_POINTS = 5;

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