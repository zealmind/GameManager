import { Router, Request, Response, NextFunction } from 'express';
import { Database } from '../storage/Database';
import { Event, normalizeCity, leaderboardStatus, CITY_MAX_LENGTH, type EventFormat } from '../models/Event';
import { Player } from '../models/Player';
import { authenticate, requireOrganizer, AuthenticatedRequest, ShareAccess } from '../middleware/auth';
import { withEventAccess, loadEvent } from '../middleware/eventAccess';
import { KOC_MIN_COURTS, type KocSettings } from '../models/KingOfCourts';
import { buildKocSummary } from '../services/KingOfCourtsService';

const router = Router();
const db = Database.getInstance();

const VALID_EVENT_FORMATS: EventFormat[] = ['ROTATING_DOUBLES', 'FIXED_PARTNER_DOUBLES', 'SINGLES_ROUND_ROBIN', 'KING_OF_COURTS'];

function isOwnerOrModerator(event: any, req: any): boolean {
  const user = req.user as { id: string } | undefined;
  const shareAccess = req.shareAccess as ShareAccess | undefined;
  if (user && event.ownerId === user.id) return true;
  if (shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator') return true;
  return false;
}

function parsePositiveInt(value: unknown): number | undefined | 'invalid' {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(n) || n < 1) return 'invalid';
  return n;
}

/** Whitelist KOC settings fields from a request body. */
function pickKocSettings(raw: any): Partial<KocSettings> & { autoSettings?: boolean } {
  const out: Partial<KocSettings> & { autoSettings?: boolean } = {};
  for (const key of ['courtDemotionWait', 'topWinnerWait', 'bottomLoserWait', 'demoteToBottomWait', 'autoSettings'] as const) {
    if (typeof raw[key] === 'boolean') (out as any)[key] = raw[key];
  }
  if (raw.crownStartRound !== undefined) {
    const n = Number(raw.crownStartRound);
    out.crownStartRound = Number.isInteger(n) ? n : NaN;
  }
  return out;
}

function sortEventsNewestFirst<T extends { createdAt?: Date | string; startedAt?: Date | string; endedAt?: Date | string }>(events: T[]): T[] {
  const recency = (e: T) => {
    const raw = e.createdAt || e.startedAt || e.endedAt;
    const t = raw ? new Date(raw).getTime() : 0;
    return Number.isFinite(t) ? t : 0;
  };
  return [...events].sort((a, b) => recency(b) - recency(a));
}

function prepareEventResponse(event: Event) {
  const ev = event as any;
  return {
    id: event.id,
    name: event.name,
    city: event.city,
    source: event.source,
    leaderboardStatus: leaderboardStatus(event),
    leaderboardReview: event.leaderboardReview,
    format: event.format,
    courts: event.courts,
    totalGamesToPlay: event.totalGamesToPlay,
    createdAt: event.createdAt,
    startedAt: event.startedAt,
    endedAt: event.endedAt,
    ownerId: ev.ownerId,
    players: Array.from(event.players.values()).map((p: any) => {
      const reg = event.registrations.get(p.id);
      return {
        id: p.id,
        name: p.name,
        nickName: reg?.nickName,
        duprId: p.duprId,
        ownerId: p.ownerId,
      };
    }),
    registrations: Array.from(event.registrations.values()),
    games: event.games,
    gameHistory: event.gameHistory,
    sharedAccess: event.sharedAccess,
    ...(event.isKingOfCourts() ? { koc: buildKocSummary(event) } : {}),
  };
}

// POST /events - Create a new event
router.post('/', authenticate, requireOrganizer, async (req: AuthenticatedRequest, res) => {
  try {
    const { name, totalGamesToPlay, numCourts, format, kocSettings } = req.body;
    const city = normalizeCity(req.body?.city);
    if (city === 'invalid') {
      return res.status(400).json({ error: `City must be text of at most ${CITY_MAX_LENGTH} characters` });
    }
    const eventFormat: EventFormat = format || 'ROTATING_DOUBLES';
    if (!VALID_EVENT_FORMATS.includes(eventFormat)) {
      return res.status(400).json({ error: 'Invalid format. Must be ROTATING_DOUBLES, FIXED_PARTNER_DOUBLES, SINGLES_ROUND_ROBIN, or KING_OF_COURTS' });
    }
    const isKoc = eventFormat === 'KING_OF_COURTS';
    if (!name || numCourts === undefined || (!isKoc && totalGamesToPlay === undefined)) {
      return res.status(400).json({ error: 'Missing required fields: name, totalGamesToPlay, numCourts' });
    }
    if (isKoc) {
      const courts = parsePositiveInt(numCourts);
      if (courts === undefined || courts === 'invalid' || courts < KOC_MIN_COURTS) {
        return res.status(400).json({ error: `King of the Courts needs at least ${KOC_MIN_COURTS} courts` });
      }
    }
    const ownerId = req.user!.id;
    const event = await db.createEvent(name, isKoc ? 0 : totalGamesToPlay, numCourts, ownerId, eventFormat, city);
    if (isKoc && kocSettings && typeof kocSettings === 'object') {
      const result = event.updateKocSettings(pickKocSettings(kocSettings));
      if (result.ok) await db.persistEvent(event.id);
    }
    res.status(201).json(prepareEventResponse(event));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /events - List my events + events I moderate
router.get('/', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const events = sortEventsNewestFirst(db.getEventsForUser(req.user!.id));
    res.json(events.map(prepareEventResponse));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /events/shared - List events shared with me (I am not the owner)
router.get('/shared', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const events = sortEventsNewestFirst(db.getModeratedEvents(req.user!.id));
    res.json(events.map(prepareEventResponse));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /events/:eventId - Get event details (owner or share token)
router.get('/:eventId', withEventAccess as any, async (req: any, res: any) => {
  try {
    const event = db.getEvent(req.params.eventId as string);
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const user = req.user;
    const shareAccess = req.shareAccess as ShareAccess | undefined;

    if (user && (event as any).ownerId === user.id) {
      return res.json(prepareEventResponse(event));
    }

    if (shareAccess && shareAccess.eventId === event.id) {
      return res.json(prepareEventResponse(event));
    }

    return res.status(403).json({ error: 'Forbidden' });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /events/:eventId/share - Revoke all share tokens (owner only)
router.delete('/:eventId/share', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const event = db.getEvent(req.params.eventId as string);
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }
    if ((event as any).ownerId !== req.user!.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    event.sharedAccess = [];
    await db.persistEvent(event.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /events/:eventId - Update name (owner) and/or courts & games-per-player (owner or moderator) before End Event
router.patch('/:eventId', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event as Event;
    const user = req.user as { id: string } | undefined;
    const isOwner = !!(user && (event as any).ownerId === user.id);
    const isModerator = isOwnerOrModerator(event, req);

    if (!isOwner && !isModerator) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const hasName = Object.prototype.hasOwnProperty.call(req.body || {}, 'name');
    const hasCourts = Object.prototype.hasOwnProperty.call(req.body || {}, 'courts')
      || Object.prototype.hasOwnProperty.call(req.body || {}, 'numCourts');
    const hasGames = Object.prototype.hasOwnProperty.call(req.body || {}, 'totalGamesToPlay');
    const hasKoc = Object.prototype.hasOwnProperty.call(req.body || {}, 'kocSettings');
    const hasCity = Object.prototype.hasOwnProperty.call(req.body || {}, 'city');

    if (!hasName && !hasCourts && !hasGames && !hasKoc && !hasCity) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }
    if (hasKoc && !event.isKingOfCourts()) {
      return res.status(400).json({ error: 'This event is not King of the Courts' });
    }

    if (hasName) {
      if (!isOwner) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!name) {
        return res.status(400).json({ error: 'Missing required field: name' });
      }
      event.name = name;
    }

    // City is owner-only and stays editable after the event ends (to tag past events).
    if (hasCity) {
      if (!isOwner) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const city = normalizeCity(req.body.city);
      if (city === 'invalid') {
        return res.status(400).json({ error: `City must be text of at most ${CITY_MAX_LENGTH} characters` });
      }
      event.city = city;
    }

    const paramUpdate: { courts?: number; totalGamesToPlay?: number } = {};
    if (hasCourts) {
      const courts = parsePositiveInt(req.body?.courts ?? req.body?.numCourts);
      if (courts === undefined || courts === 'invalid') {
        return res.status(400).json({ error: 'Court count must be at least 1' });
      }
      paramUpdate.courts = courts;
    }
    if (hasGames) {
      const totalGamesToPlay = parsePositiveInt(req.body?.totalGamesToPlay);
      if (totalGamesToPlay === undefined || totalGamesToPlay === 'invalid') {
        return res.status(400).json({ error: 'Allowed number of games must be at least 1' });
      }
      paramUpdate.totalGamesToPlay = totalGamesToPlay;
    }

    if (paramUpdate.courts !== undefined || paramUpdate.totalGamesToPlay !== undefined) {
      const result = event.updateParameters(paramUpdate);
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
    }

    if (hasKoc) {
      const raw = req.body.kocSettings;
      if (!raw || typeof raw !== 'object') {
        return res.status(400).json({ error: 'kocSettings must be an object' });
      }
      const result = event.updateKocSettings(pickKocSettings(raw));
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }
    }

    await db.persistEvent(event.id);
    res.json(prepareEventResponse(event));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/copy - Copy an event with players only, unstarted (owner only)
router.post('/:eventId/copy', authenticate, requireOrganizer, async (req: AuthenticatedRequest, res) => {
  try {
    const source = await requireEventOwner(req, res);
    if (!source) return;

    const requestedName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const name = requestedName || `Copy of ${source.name}`;

    const event = await db.copyEvent(source.id, name, req.user!.id);
    res.status(201).json(prepareEventResponse(event));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /events/:eventId - Delete an event (owner only)
router.delete('/:eventId', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const event = db.getEvent(req.params.eventId as string);
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }
    if ((event as any).ownerId !== req.user!.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    await db.deleteEvent(req.params.eventId as string);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/start - Start an event (owner or moderator)
router.post('/:eventId/start', withEventAccess as any, async (req: any, res: any) => {
  try {
    const event = db.getEvent(req.params.eventId as string);
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const user = req.user;
    const shareAccess = req.shareAccess as ShareAccess | undefined;

    const isOwner = user && (event as any).ownerId === user.id;
    const isModerator = shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator';

    if (!isOwner && !isModerator) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (event.isStarted()) {
      return res.status(400).json({ error: 'Event has already started' });
    }
    const validation = event.validateCanStart();
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    event.start();
    await db.persistEvent(event.id);
    res.json({ success: true, startedAt: event.startedAt });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

async function requireEventOwner(req: AuthenticatedRequest, res: any): Promise<Event | null> {
  const event = db.getEvent(req.params.eventId as string);
  if (!event) {
    res.status(404).json({ error: 'Event not found' });
    return null;
  }
  if ((event as any).ownerId !== req.user!.id) {
    res.status(403).json({ error: 'Forbidden' });
    return null;
  }
  return event;
}

// POST /events/:eventId/share - Get or create the viewer share link (one token)
router.post('/:eventId/share', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const event = await requireEventOwner(req, res);
    if (!event) return;
    const result = await db.getOrCreateShareToken(event.id, 'viewer', req.user!.id);
    res.json({ token: result.token, permission: 'viewer', created: result.created });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/share/refresh - Revoke viewer token and issue a new one
router.post('/:eventId/share/refresh', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const event = await requireEventOwner(req, res);
    if (!event) return;
    const result = await db.refreshShareToken(event.id, 'viewer', req.user!.id);
    res.json({ token: result.token, permission: 'viewer' });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/invite-moderator - Get or create the moderator invite link (one token)
router.post('/:eventId/invite-moderator', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const event = await requireEventOwner(req, res);
    if (!event) return;
    const result = await db.getOrCreateShareToken(event.id, 'moderator', req.user!.id);
    res.json({ token: result.token, permission: 'moderator', created: result.created });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/invite-moderator/refresh - Revoke moderator token and issue a new one
router.post('/:eventId/invite-moderator/refresh', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const event = await requireEventOwner(req, res);
    if (!event) return;
    const result = await db.refreshShareToken(event.id, 'moderator', req.user!.id);
    res.json({ token: result.token, permission: 'moderator' });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

async function resolveEventPlayer(
  req: any,
  playerId?: string,
  name?: string
): Promise<Player | { error: string; status: number }> {
  if (playerId) {
    const player = db.getPlayer(playerId);
    if (!player) {
      return { error: 'Player not found', status: 404 };
    }
    // Private players (no DUPR ID) are usable only by their owner's events.
    const eventOwnerId = req.event?.ownerId;
    if (!db.isPlayerVisibleTo(player, req.user?.id) && !db.isPlayerVisibleTo(player, eventOwnerId)) {
      return { error: 'Forbidden', status: 403 };
    }
    return player;
  }

  if (name) {
    const userId = req.user?.id;
    const scopeOwner = userId || req.event?.ownerId;
    const existing =
      (scopeOwner ? db.findPlayerByName(name, scopeOwner) : undefined) ||
      db.findPlayerByDuprId(name, scopeOwner);
    if (existing) {
      return existing;
    }
    if (!userId) {
      return { error: 'Forbidden', status: 403 };
    }
    return await db.createPlayer(name, userId);
  }

  return { error: 'Either player_id or name must be provided', status: 400 };
}

// POST /events/:eventId/teams - Register a fixed partner team
router.post('/:eventId/teams', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!event.isFixedPartnerDoubles()) {
      return res.status(400).json({ error: 'This event does not use fixed partner teams' });
    }
    const user = req.user;
    const shareAccess = req.shareAccess as ShareAccess | undefined;
    const isOwner = user && (event as any).ownerId === user.id;
    const isModerator = shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator';
    if (!isOwner && !isModerator) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { player1_id, player1_name, player2_id, player2_name } = req.body;
    const resolved1 = await resolveEventPlayer(req, player1_id, player1_name);
    if ('error' in resolved1) {
      return res.status(resolved1.status).json({ error: resolved1.error });
    }
    const resolved2 = await resolveEventPlayer(req, player2_id, player2_name);
    if ('error' in resolved2) {
      return res.status(resolved2.status).json({ error: resolved2.error });
    }

    if (resolved1.id === resolved2.id) {
      return res.status(400).json({ error: 'A team cannot include the same player twice' });
    }
    if (event.getRegistration(resolved1.id) || event.getRegistration(resolved2.id)) {
      return res.status(409).json({ error: 'One or both players are already registered for this event' });
    }

    event.addTeam(resolved1, resolved2);
    await db.persistEvent(event.id);
    res.status(201).json({
      players: [resolved1, resolved2],
      registrations: [
        event.getRegistration(resolved1.id),
        event.getRegistration(resolved2.id),
      ],
    });
  } catch (err: any) {
    if (err?.message?.includes('same player twice')) {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /events/:eventId/players/:playerId - Unregister a player from an event (pre-start only, owner or moderator)
router.delete('/:eventId/players/:playerId', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const user = req.user;
    const shareAccess = req.shareAccess as ShareAccess | undefined;

    const isOwner = user && (event as any).ownerId === user.id;
    const isModerator = shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator';

    if (!isOwner && !isModerator) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (event.isStarted()) {
      return res.status(400).json({ error: 'Cannot unregister after event has started' });
    }
    event.removePlayer(req.params.playerId as string);
    await db.persistEvent(event.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
