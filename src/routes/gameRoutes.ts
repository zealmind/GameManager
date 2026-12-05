import { Router } from 'express';
import { Database } from '../storage/Database';
import { SchedulingService } from '../services/SchedulingService';
import { createGame, Game } from '../models/Game';
import type { EventTeam } from '../models/Event';
import { authenticate, AuthenticatedRequest, ShareAccess } from '../middleware/auth';
import { withEventAccess, requireOwnerOrModerator, loadEvent } from '../middleware/eventAccess';
import { buildKocSummary } from '../services/KingOfCourtsService';

const router = Router();
const db = Database.getInstance();
const schedulingService = new SchedulingService();

function isOwnerOrModerator(event: any, req: any): boolean {
  const user = req.user as { id: string } | undefined;
  const shareAccess = req.shareAccess as ShareAccess | undefined;
  if (user && event.ownerId === user.id) return true;
  if (shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator') return true;
  return false;
}

/** King of the Courts runs whole rounds via /koc routes; per-court game routes do not apply. */
function rejectKingOfCourts(req: any, res: any, next: any) {
  if (req.event?.isKingOfCourts?.()) {
    return res.status(400).json({ error: 'King of the Courts events are run by round. Use the round controls.' });
  }
  next();
}

// DELETE /events/:eventId/courts/:courtId/allot
router.delete('/:eventId/courts/:courtId/allot', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const courtId = parseInt(req.params.courtId as string, 10);
    const active = event.games.find((g: Game) => !g.completed && g.courtId === courtId);
    if (!active) {
      return res.status(404).json({ error: 'No active allotment on this court' });
    }

    const playerIds = [...active.players.team1, ...active.players.team2];
    const result = schedulingService.cancelGame(req.params.eventId as string, active.id);
    if (!result.success) {
      return res.status(400).json({ error: result.reason });
    }

    // Delete the game row + update player registrations (PLAYING→WAITING)
    await Promise.all([
      db.client.execute('DELETE FROM games WHERE id = ?', [active.id]),
      db.persistRegistrations(req.params.eventId as string, playerIds),
    ]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/schedule
router.post('/:eventId/schedule', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const result = schedulingService.assignNextGame(req.params.eventId as string, 1);
    
    if (!result.success) {
      if (result.shouldWait) {
        return res.status(200).json({
          message: result.reason,
          blockingConstraints: result.blockingConstraints,
          status: 'WAITING'
        });
      }
      return res.status(409).json({
        error: result.reason,
        blockingConstraints: result.blockingConstraints
      });
    }

    const game = result.game!;
    const playerIds = [...game.players.team1, ...game.players.team2];
    await Promise.all([
      db.persistNewGame(game, false),
      db.persistRegistrations(req.params.eventId as string, playerIds),
    ]);
    res.status(201).json({
      ...game,
      ...(result.warning ? { warning: result.warning } : {})
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/end
router.post('/:eventId/end', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event;
    const user = req.user as { id: string } | undefined;
    const shareAccess = req.shareAccess as ShareAccess | undefined;

    const isOwner = user && event.ownerId === user.id;
    const isModerator = shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator';

    if (!isOwner) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!event.isStarted()) {
      return res.status(400).json({ error: 'Event has not started yet' });
    }
    if (event.isEnded()) {
      return res.status(400).json({ error: 'Event has already been ended' });
    }
    event.endedAt = new Date();
    await db.persistEvent(req.params.eventId as string);
    res.json({ success: true, endedAt: event.endedAt });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/courts/:courtId/allot-manual
router.post('/:eventId/courts/:courtId/allot-manual', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!event.isStarted()) {
      return res.status(400).json({ error: 'Event has not started yet' });
    }
    const courtId = parseInt(req.params.courtId as string, 10);
    const alreadyActive = event.games.find((g: Game) => !g.completed && g.courtId === courtId);
    if (alreadyActive) {
      return res.status(400).json({ error: `Court ${courtId} is already allotted` });
    }

    const { team1, team2 } = req.body || {};
    if ((!team1 || !Array.isArray(team1) || team1.length < 1) &&
        (!team2 || !Array.isArray(team2) || team2.length < 1)) {
      return res.status(400).json({ error: 'Must provide at least 1 player in team1 or team2' });
    }

    const allPlayerIds = [...team1, ...team2].filter(Boolean);
    if (new Set(allPlayerIds).size !== allPlayerIds.length) {
      return res.status(400).json({ error: 'All players must be distinct' });
    }

    for (const pid of allPlayerIds) {
      const reg = event.getRegistration(pid);
      if (!reg) {
        return res.status(400).json({ error: `Player is not registered for this event` });
      }
      if (reg.status !== 'WAITING') {
        return res.status(400).json({ error: `Player is not available (status: ${reg.status})` });
      }
    }

    const team1Clean = team1.filter(Boolean);
    const team2Clean = team2.filter(Boolean);

    if (team1Clean.length + team2Clean.length < 4) {
      const result = schedulingService.completePartialGame(req.params.eventId as string, courtId, team1Clean, team2Clean);
      if (!result.success || !result.game) {
        return res.status(409).json({
          error: result.reason,
          blockingConstraints: result.blockingConstraints
        });
      }
      // completePartialGame already set PLAYING and pushed the game
      const partialPlayerIds = [...result.game.players.team1, ...result.game.players.team2];
      await Promise.all([
        db.persistNewGame(result.game, false),
        db.persistRegistrations(req.params.eventId as string, partialPlayerIds),
      ]);
      return res.status(201).json({
        ...result.game,
        ...(result.warning ? { warning: result.warning } : {})
      });
    }

    const game = createGame(req.params.eventId as string, courtId, team1Clean, team2Clean);
    const allGamePlayers = [...game.players.team1, ...game.players.team2];
    for (const pid of allGamePlayers) {
      event.updateRegistration(pid, { status: 'PLAYING' });
    }

    event.games.push(game);
    await Promise.all([
      db.persistNewGame(game, false),
      db.persistRegistrations(req.params.eventId as string, allGamePlayers),
    ]);
    res.status(201).json(game);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/courts/:courtId/allot
router.post('/:eventId/courts/:courtId/allot', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!event.isStarted()) {
      return res.status(400).json({ error: 'Event has not started yet' });
    }
    const courtId = parseInt(req.params.courtId as string, 10);
    const result = schedulingService.assignNextGame(req.params.eventId as string, courtId);
    
    if (!result.success) {
      if (result.shouldWait) {
        return res.status(200).json({
          message: result.reason,
          blockingConstraints: result.blockingConstraints,
          status: 'WAITING'
        });
      }
      return res.status(409).json({
        error: result.reason,
        blockingConstraints: result.blockingConstraints
      });
    }

    const game = result.game!;
    const playerIds = [...game.players.team1, ...game.players.team2];
    // New game row + updated player registrations (WAITING→PLAYING)
    await Promise.all([
      db.persistNewGame(game, false),
      db.persistRegistrations(req.params.eventId as string, playerIds),
    ]);
    res.status(201).json({
      ...game,
      ...(result.warning ? { warning: result.warning } : {})
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/games/:gameId/start
router.post('/:eventId/games/:gameId/start', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const result = schedulingService.startGame(req.params.eventId as string, req.params.gameId as string);
    if (!result.success) {
      return res.status(400).json({ error: result.reason });
    }
    // Only the one game row changed — skip full persistEvent
    await db.persistGameState(result.game!, false);
    res.json(result.game);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/games/:gameId/end
router.post('/:eventId/games/:gameId/end', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { score_team1, score_team2 } = req.body || {};
    const result = schedulingService.endGame(req.params.eventId as string, req.params.gameId as string, {
      score_team1: score_team1 !== undefined ? Number(score_team1) : undefined,
      score_team2: score_team2 !== undefined ? Number(score_team2) : undefined
    });
    if (!result.success) {
      return res.status(400).json({ error: result.reason, blockingConstraints: result.blockingConstraints });
    }
    // Game row changed + player registrations changed (status PLAYING→WAITING, gamesPlayedCount++)
    // Targeted writes instead of full persistEvent
    const game = result.game!;
    const playerIds = [...game.players.team1, ...game.players.team2];
    await Promise.all([
      db.persistGameState(game, true),
      db.persistRegistrations(req.params.eventId as string, playerIds),
    ]);
    res.json(game);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/games/:gameId/score
router.post('/:eventId/games/:gameId/score', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const { score_team1, score_team2 } = req.body;
    if (score_team1 === undefined || score_team2 === undefined) {
      return res.status(400).json({ error: 'Both scores are required' });
    }

    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const gameId = req.params.gameId as string;
    const scores: [number, number] = [Number(score_team1), Number(score_team2)];
    const activeGame = event.games.find((g: Game) => g.id === gameId);
    const historyGame = event.gameHistory.find((g: Game) => g.id === gameId);

    // In-progress game: update live scores
    if (activeGame && !activeGame.completed) {
      if (!activeGame.started) return res.status(400).json({ error: 'Game has not started yet' });
      activeGame.scores = scores;
      // Targeted write: only the scores column on this one game row
      await db.persistGameScore(gameId, scores);
      return res.json(activeGame);
    }

    // Completed game: update history (and any leftover active copy)
    const completedGame = historyGame || (activeGame?.completed ? activeGame : null);
    if (!completedGame) return res.status(404).json({ error: 'Game not found' });

    completedGame.scores = scores;
    if (historyGame) historyGame.scores = scores;
    if (activeGame?.completed) activeGame.scores = scores;

    // Targeted write: only the scores column on this one game row
    await db.persistGameScore(gameId, scores);
    res.json(completedGame);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /events/:eventId/games
router.get('/:eventId/games', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event;
    const shareAccess = req.shareAccess as ShareAccess | undefined;

    if (shareAccess && shareAccess.eventId === event.id) {
      return res.json(event.gameHistory);
    }

    return res.json(event.gameHistory);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /events/:eventId/status
router.get('/:eventId/status', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event;

    if (event.isStarted() && event.assignNickNames()) {
      await db.persistEvent(req.params.eventId as string);
    }

    const avgGames = event.getAverageGamesPlayed();
    const availablePlayers = event.getAvailablePlayers();
    const playingPlayersCount = Array.from(event.registrations.values()).filter((r: any) => r.status === 'PLAYING').length;
    const waitingPlayersCount = Array.from(event.registrations.values()).filter((r: any) => r.status === 'WAITING').length;
    const awayPlayersCount = Array.from(event.registrations.values()).filter((r: any) => r.status === 'AWAY').length;
    const retiredPlayersCount = Array.from(event.registrations.values()).filter((r: any) => r.status === 'RETIRED').length;
    const unavailablePlayersCount = Array.from(event.registrations.values()).filter((r: any) => r.status === 'UNAVAILABLE').length;
    const fulfilledPlayersCount = Array.from(event.registrations.values()).filter((r: any) => r.gamesPlayedCount >= r.targetGames).length;

    const courts: any[] = [];
    for (let c = 1; c <= event.courts; c++) {
      const active = event.games.find((g: Game) => !g.completed && g.courtId === c);
      courts.push({
        courtId: c,
        isAvailable: !active,
        game: active ? {
          id: active.id,
          gameNumber: active.gameNumber,
           team1: active.players.team1.map((id: string) => ({
             id,
             name: event.players.get(id)?.name || id.slice(0,8)
           })),
           team2: active.players.team2.map((id: string) => ({
             id,
             name: event.players.get(id)?.name || id.slice(0,8)
           })),
          started: active.started,
          scores: active.scores,
          allotmentWarning: active.allotmentWarning || null
        } : null
      });
    }

    const activeGames = event.games.filter((g: Game) => !g.completed);

    const ev = event as any;
    const teams = event.isFixedPartnerDoubles()
      ? event.getTeams().map((team: EventTeam) => ({
          id: team.id,
          playerIds: team.playerIds,
          gamesPlayed: team.gamesPlayed,
          targetGames: team.targetGames,
          status: team.status,
          priority: team.priority,
          players: team.playerIds.map((pid: string) => {
            const p = event.players.get(pid);
            const reg = event.registrations.get(pid);
            return {
              id: pid,
              name: p?.name || pid.slice(0, 8),
              nickName: reg?.nickName,
            };
          }),
        }))
      : [];

    res.json({
      // --- identity / metadata (replaces separate GET /events/:id call) ---
      id: event.id,
      name: event.name,
      format: event.format,
      ownerId: ev.ownerId,
      numCourts: event.courts,
      totalGamesToPlay: event.totalGamesToPlay,
      teams,
      ...(event.isKingOfCourts() ? { koc: buildKocSummary(event) } : {}),
      sharedAccess: event.sharedAccess,
      registrations: Array.from(event.registrations.values()),
      games: event.games,
      gameHistory: event.gameHistory,
      // --- legacy alias kept for any callers that used eventId ---
      eventId: event.id,
      eventName: event.name,
      // --- live counts ---
      gamesPlayed: event.gameHistory.length,
      gamesRemaining: event.totalGamesToPlay - event.gameHistory.length,
      averageGamesPlayed: avgGames,
      availablePlayers: availablePlayers.length,
      waitingPlayers: waitingPlayersCount,
      playingPlayers: playingPlayersCount,
      awayPlayers: awayPlayersCount,
      retiredPlayers: retiredPlayersCount,
      unavailablePlayers: unavailablePlayersCount,
      fulfilledPlayers: fulfilledPlayersCount,
      isComplete: event.isComplete(),
      isStarted: event.isStarted(),
      startedAt: event.startedAt,
      isEnded: event.isEnded(),
      endedAt: event.endedAt,
      city: event.city,
      source: event.source,
      courts,
      players: Array.from(event.players.values()).map((p: any) => {
        const reg = event.registrations.get(p.id);
        const partnerIds = reg?.partners || [];
        const partnerNames = partnerIds.map((pid: string) => {
          const partner = event.players.get(pid);
          return partner ? partner.name : pid.slice(0, 8);
        });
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
          partners: partnerNames,
          partnerIds,
          fixedPartnerId,
          fixedPartnerName: fixedPartner?.name,
        };
      }),
      activeGames: activeGames.map((g: Game) => ({
        id: g.id,
        courtId: g.courtId,
        team1: {
          ids: g.players.team1,
          names: g.players.team1.map((id: string) => {
            const p = event.players.get(id);
            return p ? p.name : id.slice(0,8);
          })
        },
        team2: {
          ids: g.players.team2,
          names: g.players.team2.map((id: string) => {
            const p = event.players.get(id);
            return p ? p.name : id.slice(0,8);
          })
        },
        started: g.started,
        scores: g.scores
      }))
    });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
