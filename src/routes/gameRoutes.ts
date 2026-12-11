import { Router } from 'express';
import { Database } from '../storage/Database';
import { SchedulingService } from '../services/SchedulingService';
import { createGame, Game } from '../models/Game';
import { leaderboardStatus } from '../models/Event';
import { authenticate, AuthenticatedRequest, ShareAccess } from '../middleware/auth';
import { withEventAccess, requireOwnerOrModerator, loadEvent } from '../middleware/eventAccess';
import { buildEventStatus, withEventStatus } from '../services/eventStatus';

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
    res.json(withEventStatus(req, { success: true }));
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
    const playerIds = [...game.players.team1, ...game.players.team2, ...(result.updatedRegistrations || [])];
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

    // Fixed partner doubles always goes through the scheduler (team checks + rematch look-ahead warnings).
    if (team1Clean.length + team2Clean.length < 4 || event.isFixedPartnerDoubles()) {
      const result = schedulingService.completePartialGame(req.params.eventId as string, courtId, team1Clean, team2Clean);
      if (!result.success || !result.game) {
        return res.status(409).json({
          error: result.reason,
          blockingConstraints: result.blockingConstraints
        });
      }
      // completePartialGame already set PLAYING and pushed the game
      const partialPlayerIds = [...result.game.players.team1, ...result.game.players.team2, ...(result.updatedRegistrations || [])];
      await Promise.all([
        db.persistNewGame(result.game, false),
        db.persistRegistrations(req.params.eventId as string, partialPlayerIds),
      ]);
      return res.status(201).json(withEventStatus(req, {
        ...result.game,
        ...(result.warning ? { warning: result.warning } : {})
      }));
    }

    const game = createGame(req.params.eventId as string, courtId, team1Clean, team2Clean);
    const allGamePlayers = [...game.players.team1, ...game.players.team2];
    for (const pid of allGamePlayers) {
      event.updateRegistration(pid, { status: 'PLAYING' });
    }

    event.games.push(game);
    // Rotating doubles: players sitting out after a late forfeit count this allotment too.
    const skipped = schedulingService.countDownSkippedAllotments(event);
    await Promise.all([
      db.persistNewGame(game, false),
      db.persistRegistrations(req.params.eventId as string, [...allGamePlayers, ...skipped]),
    ]);
    res.status(201).json(withEventStatus(req, game));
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
        return res.status(200).json(withEventStatus(req, {
          message: result.reason,
          blockingConstraints: result.blockingConstraints,
          status: 'WAITING'
        }));
      }
      return res.status(409).json({
        error: result.reason,
        blockingConstraints: result.blockingConstraints
      });
    }

    const game = result.game!;
    const playerIds = [...game.players.team1, ...game.players.team2, ...(result.updatedRegistrations || [])];
    // New game row + updated player registrations (WAITING→PLAYING)
    await Promise.all([
      db.persistNewGame(game, false),
      db.persistRegistrations(req.params.eventId as string, playerIds),
    ]);
    res.status(201).json(withEventStatus(req, {
      ...game,
      ...(result.warning ? { warning: result.warning } : {})
    }));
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
    const hadAwaySides = !!event.games.find((g: Game) => g.id === req.params.gameId)?.awaySides?.length;
    const result = schedulingService.startGame(req.params.eventId as string, req.params.gameId as string);
    if (!result.success) {
      return res.status(400).json({ error: result.reason });
    }
    // Only the one game row changed — skip full persistEvent.
    // Starting clears the away flags (kept in the players JSON), so rewrite the whole row then.
    if (hadAwaySides) await db.persistNewGame(result.game!, false);
    else await db.persistGameState(result.game!, false);
    res.json(withEventStatus(req, result.game));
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
    const newGames = result.newGames || [];
    const playerIds = [game, ...newGames].flatMap(g => [...g.players.team1, ...g.players.team2]);
    await Promise.all([
      db.persistGameState(game, true),
      // Knockouts: the next match was allotted automatically.
      ...newGames.map(g => db.persistNewGame(g, false)),
      db.persistRegistrations(req.params.eventId as string, [...new Set(playerIds)]),
    ]);
    res.json(withEventStatus(req, {
      ...game,
      ...(newGames.length ? { newGames: newGames.map(g => ({ id: g.id, courtId: g.courtId, knockoutStage: g.knockoutStage })) } : {}),
    }));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/games/:gameId/available  body: { side: 'team1' | 'team2' }
// An away team pulled into an allotment has arrived.
router.post('/:eventId/games/:gameId/available', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const result = schedulingService.markSideAvailable(req.params.eventId as string, req.params.gameId as string, req.body?.side);
    if (!result.success) {
      return res.status(400).json({ error: result.reason });
    }
    await db.persistNewGame(result.game!, false);
    res.json(withEventStatus(req, result.game));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/games/:gameId/forfeit  body: { absent: 'team1' | 'team2' | 'both' }
router.post('/:eventId/games/:gameId/forfeit', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const absent = req.body?.absent;
    const result = schedulingService.forfeitGame(req.params.eventId as string, req.params.gameId as string, absent);
    if (!result.success) {
      return res.status(400).json({ error: result.reason });
    }
    const game = result.game!;
    const playerIds = [...game.players.team1, ...game.players.team2];
    await Promise.all([
      // Rotating doubles: the match is cancelled rather than recorded.
      result.cancelled
        ? db.client.execute('DELETE FROM games WHERE id = ?', [game.id])
        : db.persistNewGame(game, true),
      db.persistRegistrations(req.params.eventId as string, playerIds),
    ]);
    res.json(withEventStatus(req, { ...game, ...(result.cancelled ? { cancelled: true } : {}) }));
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

    // Approved results are on the public leaderboard: lock them so they can't change after review.
    if (leaderboardStatus(event) === 'APPROVED') {
      return res.status(409).json({
        error: 'Scores are locked because this event is approved for the leaderboard. Ask a super user to move it back to review first.',
      });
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
      return res.json(withEventStatus(req, activeGame));
    }

    // Completed game: update history (and any leftover active copy)
    const completedGame = historyGame || (activeGame?.completed ? activeGame : null);
    if (!completedGame) return res.status(404).json({ error: 'Game not found' });
    if (completedGame.forfeit) return res.status(400).json({ error: 'A forfeit result cannot be edited' });

    // Knockout result: needs a winner, and a changed winner moves on to the next match.
    if (completedGame.knockoutStage) {
      const result = schedulingService.editKnockoutScore(req.params.eventId as string, completedGame, scores);
      if (!result.success) return res.status(400).json({ error: result.reason });
      if (result.newGames?.length || result.removedGames?.length) {
        await db.persistEvent(req.params.eventId as string);
      } else {
        await db.persistGameScore(gameId, scores);
      }
      return res.json(withEventStatus(req, completedGame));
    }

    completedGame.scores = scores;
    if (historyGame) historyGame.scores = scores;
    if (activeGame?.completed) activeGame.scores = scores;

    // Targeted write: only the scores column on this one game row
    await db.persistGameScore(gameId, scores);
    res.json(withEventStatus(req, completedGame));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/knockout  body: { format: 'FINAL' | 'SEMIFINAL' | 'ELIMINATOR', thirdPlace?: boolean }
// Move from the league to knockouts and allot the first knockout match(es).
router.post('/:eventId/knockout', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { format, thirdPlace } = req.body || {};
    const result = schedulingService.startKnockouts(req.params.eventId as string, format, !!thirdPlace);
    if (!result.success) {
      return res.status(400).json({ error: result.reason });
    }
    await db.persistEvent(req.params.eventId as string);
    res.status(201).json(withEventStatus(req, {
      success: true,
      knockout: event.knockout,
      games: result.newGames.map(g => ({ id: g.id, courtId: g.courtId, knockoutStage: g.knockoutStage })),
      cancelledAllotments: result.removedGames.length,
    }));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /events/:eventId/knockout — back to the league while no knockout match has started.
router.delete('/:eventId/knockout', withEventAccess as any, loadEvent as any, rejectKingOfCourts, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const result = schedulingService.cancelKnockouts(req.params.eventId as string);
    if (!result.success) {
      return res.status(400).json({ error: result.reason });
    }
    await db.persistEvent(req.params.eventId as string);
    res.json(withEventStatus(req, { success: true }));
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

    res.json(buildEventStatus(event));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
