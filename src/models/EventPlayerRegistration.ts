export type PlayerStatus = 'WAITING' | 'PLAYING' | 'UNAVAILABLE' | 'AWAY' | 'RETIRED' | 'FULLFILLED';

export interface EventPlayerRegistration {
  eventId: string;
  playerId: string;
  gamesPlayedCount: number;
  status: PlayerStatus;
  targetGames: number;
  partners: string[];
  priority: number;
  /** Singles: games played back-to-back without sitting out an allotment round. */
  consecutiveGamesPlayed?: number;
  /**
   * Rotating doubles: games taken off this player's allowance by late forfeits.
   * targetGames already has them subtracted; kept so a change of the event's
   * games-per-player re-applies the deduction.
   */
  forfeitedGames?: number;
  /** Rotating doubles: allotments this player still sits out after a late forfeit. */
  skipAllotments?: number;
  /** Per-event display letter; independent of the shared Player. */
  nickName?: string;
  /** Fixed partner doubles: permanent teammate for this event. */
  fixedPartnerId?: string;
}
