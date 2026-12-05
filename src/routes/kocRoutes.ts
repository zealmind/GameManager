import { Router } from 'express';
import { Database } from '../storage/Database';
import type { ShareAccess } from '../middleware/auth';
import { withEventAccess, loadEvent } from '../middleware/eventAccess';
import type { Event } from '../models/Event';
import {
  allotKocRound,
  cancelKocAllotment,
  endKocRound,
  setKocWinner,
  startKocRound,
  swapKocPlayers,
  buildKocSummary,
  clearKocPlan,
  setKocPlacement,
  type KocPlanArea,
  type KocResult,
} from '../services/KingOfCourtsService';

const router = Router();
const db = Database.getInstance();

function isOwnerOrModerator(event: any, req: any): boolean {
  const user = req.user as { id: string } | undefined;
  const shareAccess = req.shareAccess as ShareAccess | undefined;
  if (user && event.ownerId === user.id) return true;
  if (shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator') return true;
  return false;
}

/** Shared wrapper: access check, KOC check, run the action, persist, return the ladder summary. */
function kocAction(action: (event: Event, req: any) => KocResult) {
  return async (req: any, res: any) => {
    try {
      const event = req.event as Event;
      if (!isOwnerOrModerator(event, req)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (!event.isKingOfCourts()) {
        return res.status(400).json({ error: 'This event is not King of the Courts' });
      }
      const result = action(event, req);
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
      await db.persistEvent(event.id);
      res.json({ success: true, koc: buildKocSummary(event) });
    } catch (err) {
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

const guards = [withEventAccess as any, loadEvent as any];

// POST /events/:eventId/koc/allot - allot the next round on all courts
router.post('/:eventId/koc/allot', ...guards, kocAction(event => allotKocRound(event)));

// DELETE /events/:eventId/koc/allot - cancel an unstarted allotment
router.delete('/:eventId/koc/allot', ...guards, kocAction(event => cancelKocAllotment(event)));

// POST /events/:eventId/koc/swap - round 1 manual adjustment { playerA, playerB }
router.post('/:eventId/koc/swap', ...guards, kocAction((event, req) => {
  const { playerA, playerB } = req.body || {};
  if (typeof playerA !== 'string' || typeof playerB !== 'string') {
    return { ok: false, error: 'playerA and playerB are required' };
  }
  return swapKocPlayers(event, playerA, playerB);
}));

// POST /events/:eventId/koc/place - round 1 only: { playerId, area: 'court'|'wait'|'pool', courtId?, slot? }
router.post('/:eventId/koc/place', ...guards, kocAction((event, req) => {
  const { playerId, area, courtId, slot } = req.body || {};
  if (typeof playerId !== 'string' || typeof area !== 'string') {
    return { ok: false, error: 'playerId and area are required' };
  }
  const num = (v: unknown) => (v === undefined || v === null ? undefined : Number(v));
  return setKocPlacement(event, playerId, area as KocPlanArea, num(courtId), num(slot));
}));

// DELETE /events/:eventId/koc/place - round 1 only: clear every hand-placed spot
router.delete('/:eventId/koc/place', ...guards, kocAction(event => clearKocPlan(event)));

// POST /events/:eventId/koc/start - start the round on all courts
router.post('/:eventId/koc/start', ...guards, kocAction(event => startKocRound(event)));

// POST /events/:eventId/koc/games/:gameId/winner - { team: 1 | 2 | null }
router.post('/:eventId/koc/games/:gameId/winner', ...guards, kocAction((event, req) => {
  const raw = req.body?.team;
  const team = raw === null ? null : Number(raw);
  if (team !== null && team !== 1 && team !== 2) {
    return { ok: false, error: 'team must be 1, 2 or null' };
  }
  return setKocWinner(event, req.params.gameId as string, team as 1 | 2 | null);
}));

// POST /events/:eventId/koc/end-round - end the round on all courts
router.post('/:eventId/koc/end-round', ...guards, kocAction(event => endKocRound(event)));

export default router;
