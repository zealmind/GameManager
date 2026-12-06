import { Router } from 'express';
import { Database } from '../storage/Database';
import { authenticate, requireSuperUser, AuthenticatedRequest } from '../middleware/auth';
import { leaderboardStatus, type Event, type LeaderboardStatus } from '../models/Event';

/**
 * Super-user review of ended events for the public leaderboard.
 * Only APPROVED events count; ended events start as PENDING.
 */
const router = Router();
const db = Database.getInstance();

const REVIEWABLE: LeaderboardStatus[] = ['PENDING', 'APPROVED', 'REJECTED'];

function summarize(event: Event, owners: Map<string, { name: string; email: string }>) {
  const ownerId = (event as any).ownerId as string;
  const owner = owners.get(ownerId);
  const playerIds = new Set(event.gameHistory.flatMap(g => [...(g.players?.team1 || []), ...(g.players?.team2 || [])]));
  const withDupr = [...playerIds].filter(id => !!db.getPlayer(id)?.duprId?.trim()).length;
  return {
    id: event.id,
    name: event.name,
    format: event.format,
    city: event.city || '',
    source: event.source,
    owner: owner ? { name: owner.name, email: owner.email } : { name: 'Unknown', email: '' },
    startedAt: event.startedAt,
    endedAt: event.endedAt,
    games: event.gameHistory.filter(g => g.completed).length,
    players: playerIds.size,
    playersWithDupr: withDupr,
    status: leaderboardStatus(event),
    review: event.leaderboardReview,
  };
}

// GET /admin/leaderboard/events?status=PENDING|APPROVED|REJECTED
router.get('/events', authenticate, requireSuperUser, async (req, res) => {
  try {
    const status = String(req.query.status || 'PENDING').toUpperCase() as LeaderboardStatus;
    if (!REVIEWABLE.includes(status)) {
      return res.status(400).json({ error: 'status must be PENDING, APPROVED or REJECTED' });
    }
    const users = await db.client.execute('SELECT id, name, email FROM users');
    const owners = new Map<string, { name: string; email: string }>(
      (users.rows as any[]).map(r => [r.id as string, { name: r.name as string, email: r.email as string }])
    );
    const all = db.getAllEvents().filter(e => leaderboardStatus(e) !== 'NOT_ENDED');
    const counts = Object.fromEntries(REVIEWABLE.map(s => [s, all.filter(e => leaderboardStatus(e) === s).length]));
    const events = all
      .filter(e => leaderboardStatus(e) === status)
      .sort((a, b) => (b.endedAt?.getTime() || 0) - (a.endedAt?.getTime() || 0))
      .map(e => summarize(e, owners));
    res.json({ status, counts, events });
  } catch (err) {
    console.error('List leaderboard reviews failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /admin/leaderboard/events/:eventId/review  { status: APPROVED|REJECTED|PENDING, note?: string }
router.post('/events/:eventId/review', authenticate, requireSuperUser, async (req: AuthenticatedRequest, res) => {
  try {
    const event = db.getEvent(req.params.eventId as string);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.isEnded()) return res.status(400).json({ error: 'Only ended events can be reviewed' });

    const status = String(req.body?.status || '').toUpperCase();
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    if (status === 'PENDING') {
      event.leaderboardReview = undefined;
    } else if (status === 'APPROVED' || status === 'REJECTED') {
      event.leaderboardReview = {
        status,
        by: `${req.user!.name} <${req.user!.email}>`,
        at: new Date().toISOString(),
        ...(note ? { note } : {}),
      };
    } else {
      return res.status(400).json({ error: 'status must be APPROVED, REJECTED or PENDING' });
    }
    await db.persistEvent(event.id);
    res.json({ id: event.id, status: leaderboardStatus(event), review: event.leaderboardReview });
  } catch (err) {
    console.error('Leaderboard review failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
