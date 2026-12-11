import { leaderboardStatus, type Event, type EventTeam } from '../models/Event';
import type { Game } from '../models/Game';
import { buildKocSummary } from './KingOfCourtsService';
import { buildKnockoutSummary, supportsKnockouts } from './KnockoutService';

/** Full event snapshot served by GET /events/:eventId/status. */
export function buildEventStatus(event: Event): any {
  const ev = event as any;
  const regs = Array.from(event.registrations.values()) as any[];
  const countStatus = (s: string) => regs.filter(r => r.status === s).length;
  const playerName = (id: string) => event.players.get(id)?.name || id.slice(0, 8);

  const courts: any[] = [];
  for (let c = 1; c <= event.courts; c++) {
    const active = event.games.find((g: Game) => !g.completed && g.courtId === c);
    courts.push({
      courtId: c,
      isAvailable: !active,
      game: active ? {
        id: active.id,
        gameNumber: active.gameNumber,
        team1: active.players.team1.map((id: string) => ({ id, name: playerName(id) })),
        team2: active.players.team2.map((id: string) => ({ id, name: playerName(id) })),
        started: active.started,
        scores: active.scores,
        allotmentWarning: active.allotmentWarning || null,
        awaySides: active.awaySides || [],
        awayPlayerIds: active.awayPlayerIds || [],
        knockoutStage: active.knockoutStage || null,
      } : null
    });
  }

  const activeGames = event.games.filter((g: Game) => !g.completed);

  const teams = event.isFixedPartnerDoubles()
    ? event.getTeams().map((team: EventTeam) => ({
        id: team.id,
        playerIds: team.playerIds,
        gamesPlayed: team.gamesPlayed,
        targetGames: team.targetGames,
        status: team.status,
        priority: team.priority,
        players: team.playerIds.map((pid: string) => ({
          id: pid,
          name: playerName(pid),
          nickName: event.registrations.get(pid)?.nickName,
        })),
      }))
    : [];

  return {
    // --- identity / metadata (replaces separate GET /events/:id call) ---
    id: event.id,
    name: event.name,
    format: event.format,
    ownerId: ev.ownerId,
    numCourts: event.courts,
    totalGamesToPlay: event.totalGamesToPlay,
    teams,
    ...(event.isKingOfCourts() ? { koc: buildKocSummary(event) } : {}),
    ...(supportsKnockouts(event) ? { knockout: buildKnockoutSummary(event) } : {}),
    sharedAccess: event.sharedAccess,
    registrations: regs,
    games: event.games,
    gameHistory: event.gameHistory,
    // --- legacy alias kept for any callers that used eventId ---
    eventId: event.id,
    eventName: event.name,
    // --- live counts ---
    gamesPlayed: event.gameHistory.length,
    gamesRemaining: event.totalGamesToPlay - event.gameHistory.length,
    averageGamesPlayed: event.getAverageGamesPlayed(),
    availablePlayers: event.getAvailablePlayers().length,
    waitingPlayers: countStatus('WAITING'),
    playingPlayers: countStatus('PLAYING'),
    awayPlayers: countStatus('AWAY'),
    retiredPlayers: countStatus('RETIRED'),
    unavailablePlayers: countStatus('UNAVAILABLE'),
    fulfilledPlayers: regs.filter(r => r.gamesPlayedCount >= r.targetGames).length,
    isComplete: event.isComplete(),
    isStarted: event.isStarted(),
    startedAt: event.startedAt,
    isEnded: event.isEnded(),
    endedAt: event.endedAt,
    city: event.city,
    source: event.source,
    leaderboardStatus: leaderboardStatus(event),
    leaderboardReview: event.leaderboardReview,
    courts,
    players: Array.from(event.players.values()).map((p: any) => {
      const reg = event.registrations.get(p.id);
      const partnerIds = reg?.partners || [];
      const fixedPartnerId = reg?.fixedPartnerId;
      const fixedPartner = fixedPartnerId ? event.players.get(fixedPartnerId) : undefined;
      return {
        id: p.id,
        name: p.name,
        nickName: reg?.nickName,
        duprId: p.duprId,
        ownerId: p.ownerId,
        gamesPlayed: reg?.gamesPlayedCount || 0,
        targetGames: reg?.targetGames || 0,
        status: reg?.status || 'UNKNOWN',
        // Rotating doubles late forfeits.
        ...(reg?.skipAllotments ? { skipAllotments: reg.skipAllotments } : {}),
        ...(reg?.forfeitedGames ? { forfeitedGames: reg.forfeitedGames } : {}),
        partners: partnerIds.map(playerName),
        partnerIds,
        fixedPartnerId,
        fixedPartnerName: fixedPartner?.name,
      };
    }),
    activeGames: activeGames.map((g: Game) => ({
      id: g.id,
      courtId: g.courtId,
      team1: { ids: g.players.team1, names: g.players.team1.map(playerName) },
      team2: { ids: g.players.team2, names: g.players.team2.map(playerName) },
      started: g.started,
      scores: g.scores
    }))
  };
}

/**
 * When the client asks with ?includeStatus=1, attach the post-mutation event snapshot
 * so it can render without a follow-up GET /status round trip.
 */
export function withEventStatus(req: any, body: any): any {
  if (req.query?.includeStatus !== '1' || !req.event) return body;
  return { ...body, eventStatus: buildEventStatus(req.event) };
}
