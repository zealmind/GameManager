import { Router, Request, Response, NextFunction } from 'express';
import { Database } from '../storage/Database';
import { Event } from '../models/Event';
import {
  authenticate, requireOrganizer, requireSuperUser, AuthenticatedRequest, type AuthUser, ShareAccess,
} from '../middleware/auth';
import type { Player } from '../models/Player';
import { maskPhone } from '../models/SignupSheet';
import { maskEmail } from '../utils/contact';
import { withEventAccess, loadEvent } from '../middleware/eventAccess';
import { withEventStatus } from '../services/eventStatus';

const router = Router();
const db = Database.getInstance();

function isOwnerOrModerator(event: any, req: any): boolean {
  const user = req.user as { id: string } | undefined;
  const shareAccess = req.shareAccess as ShareAccess | undefined;
  if (user && event.ownerId === user.id) return true;
  if (shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator') return true;
  return false;
}

// POST /players - Create a global player
router.post('/', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const { name, duprId, phone, email } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'Missing required field: name' });
    }
    // createPlayer upper-cases and strips spaces from the DUPR ID.
    const player = await db.createPlayer(name, req.user!.id, duprId == null ? undefined : String(duprId), {
      phone: typeof phone === 'string' ? phone : undefined,
      email: typeof email === 'string' ? email : undefined,
    });
    res.status(201).json(player);
  } catch (err: any) {
    if (err?.message?.includes('already exists') || err?.message?.includes('cannot be empty')) {
      return res.status(409).json({ error: err.message });
    }
    res.status(500).json({ error: 'Internal server error' });
  }
});

type MatchedBy = 'dupr' | 'phone' | 'email' | 'name';

/** A signed-up player as organisers see them: contact details only masked. */
function accountView(account: Player, matchedBy: MatchedBy) {
  return {
    id: account.id,
    userId: account.userId,
    name: account.name,
    duprId: account.duprId ?? null,
    account: true,
    matchedBy,
    contactHint: (matchedBy === 'email' ? maskEmail(account.email) : maskPhone(account.phone || ''))
      || maskEmail(account.email) || null,
  };
}

/** Organisers manage their own players; super users (as themselves) anyone's. */
function canManagePlayer(player: Player, user: AuthUser): boolean {
  return player.ownerId === user.id || user.isSuperUser;
}

// GET /players - List my players, each with who it is linked to, or signed-up players it may be.
router.get('/', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const players = db.getPlayersByOwner(req.user!.id).map(p => {
      const linked = p.userId ? db.getAccountPlayer(p.userId) : undefined;
      return {
        ...p.toJSON(),
        linkedTo: linked ? { userId: linked.userId, name: linked.name, duprId: linked.duprId ?? null } : null,
        suggestions: p.userId ? [] : db.suggestAccountsFor(p).map(s => accountView(s.player, s.matchedBy)),
      };
    });
    res.json(players);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /players/:playerId/link { userId } - this player is that signed-up person
router.post('/:playerId/link', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const player = db.getPlayer(req.params.playerId as string);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (!canManagePlayer(player, req.user!)) return res.status(403).json({ error: 'Forbidden' });
    const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
    if (!userId) return res.status(400).json({ error: 'Missing required field: userId' });
    const r = await db.linkPlayerToUser(player.id, userId);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    console.log(`[players] ${req.user!.email} linked player ${player.id} to user ${userId}${r.merged ? ' (merged)' : ''}`);
    res.json({ player: r.player, merged: r.merged });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /players/:playerId/unlink - undo a link
router.post('/:playerId/unlink', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const player = db.getPlayer(req.params.playerId as string);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    if (!canManagePlayer(player, req.user!)) return res.status(403).json({ error: 'Forbidden' });
    const r = await db.unlinkPlayer(player.id);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    res.json({ player: r.player });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /players/duplicates - super users: organisers' players that look like a signed-up person
router.get('/duplicates', authenticate, requireSuperUser, async (_req: AuthenticatedRequest, res) => {
  try {
    const users = await db.client.execute('SELECT id, name, email FROM users');
    const accountsById = new Map((users.rows as any[]).map(u => [u.id as string, u]));
    const owners = (id?: string) => (id ? accountsById.get(id) : undefined);
    res.json(db.findDuplicatePlayers().map(({ account, players }) => ({
      account: accountView(account, 'name'),
      players: players.map(({ player, matchedBy }) => ({
        id: player.id,
        name: player.name,
        duprId: player.duprId ?? null,
        matchedBy,
        owner: owners(player.ownerId)?.name || 'Unknown organiser',
        events: db.eventsWithPlayer(player.id).length,
      })),
    })));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /players/all - My players plus everyone's players that have a DUPR ID
router.get('/all', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const players = db.getPlayersVisibleTo(req.user!.id);
    res.json(players);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /players/lookup?q= - Signed-up players matching a DUPR ID, phone, email or name.
// Organisers already hold their own and shared players; this adds people who signed up themselves.
// Contact details are only ever returned masked.
router.get('/lookup', authenticate, requireOrganizer, (req: AuthenticatedRequest, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    res.json(db.findAccountPlayers(q).map(({ player, matchedBy }) => accountView(player, matchedBy)));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /players/:playerId - Retrieve player details
router.get('/:playerId', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const player = db.getPlayer(req.params.playerId as string);
    if (!player) {
      return res.status(404).json({ error: 'Player not found' });
    }
    if (player.ownerId !== req.user!.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    res.json(player);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /players/:playerId - Update player details (name, DUPR ID)
router.patch('/:playerId', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const player = db.getPlayer(req.params.playerId as string);
    if (!player) {
      return res.status(404).json({ error: 'Player not found' });
    }
    if (player.ownerId !== req.user!.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { name, duprId } = req.body;
    if (name === undefined && duprId === undefined) {
      return res.status(400).json({ error: 'Provide at least one of: name, duprId' });
    }

    const updates: { name?: string; duprId?: string | null } = {};
    if (name !== undefined) updates.name = name;
    if (duprId !== undefined) updates.duprId = duprId;

    const updated = await db.updatePlayer(player.id, updates);
    res.json(updated);
  } catch (err: any) {
    if (err?.message?.includes('already exists') || err?.message?.includes('cannot be empty')) {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /events/:eventId/players - Register a player for an event
router.post('/:eventId/players', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { player_id, name } = req.body;

    let player;
    if (player_id) {
      player = db.getPlayer(player_id);
      if (!player) {
        return res.status(404).json({ error: 'Player not found' });
      }
      // Private players (no DUPR ID) are usable only by their owner's events; signed-up players by any.
      if (!db.canRegisterPlayer(player, req.user?.id, event.ownerId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
    } else if (name) {
      const userId = req.user?.id;
      const scopeOwner = userId || event.ownerId;
      const existing =
        db.findPlayerByName(name, scopeOwner) ||
        db.findPlayerByDuprId(name, scopeOwner);
      if (existing) {
        player = existing;
      } else {
        if (!userId) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        player = await db.createPlayer(name, userId);
      }
    } else {
      return res.status(400).json({ error: 'Either player_id or name must be provided' });
    }

    if (event.isFixedPartnerDoubles()) {
      return res.status(400).json({ error: 'Use POST /events/:eventId/teams to add fixed partner teams' });
    }
    if (event.isKingOfCourts() && event.isStarted()) {
      return res.status(400).json({ error: 'Players cannot be added after a King of the Courts event has started' });
    }

    const existingReg = event.getRegistration(player.id);
    if (existingReg) {
      return res.status(409).json({ error: 'Player already registered for this event' });
    }

    event.addPlayer(player);
    await db.persistEvent(event.id);
    res.status(201).json({ player, registration: event.getRegistration(player.id) });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /events/:eventId/players/:playerId - Update player status for the event
router.patch('/:eventId/players/:playerId', withEventAccess as any, loadEvent as any, async (req: any, res: any) => {
  try {
    const event = req.event;
    if (!isOwnerOrModerator(event, req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { status } = req.body;
    if (!status) {
      return res.status(400).json({ error: 'Missing required field: status' });
    }
    const validStatuses = ['WAITING', 'PLAYING', 'UNAVAILABLE', 'AWAY', 'RETIRED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Must be WAITING, PLAYING, UNAVAILABLE, AWAY, or RETIRED' });
    }

    if (event.isKingOfCourts()) {
      return res.status(400).json({ error: 'Player status cannot be changed in a King of the Courts event' });
    }

    const playerId = req.params.playerId as string;
    const updated = event.getRegistration(playerId);
    if (!updated) {
      return res.status(404).json({ error: 'Player registration not found for this event' });
    }

    if (event.isFixedPartnerDoubles()) {
      event.setTeamStatus(playerId, status);
    } else {
      event.updateRegistration(playerId, { status });
    }

    if (status === 'WAITING') {
      event.recalculateTargetGames();
      const reg = event.getRegistration(playerId);
      if (reg && reg.priority <= 0) {
        if (event.isFixedPartnerDoubles()) {
          event.syncTeamRegistration(playerId, { priority: 5 });
        } else {
          event.updateRegistration(playerId, { priority: 5 });
        }
      }
    }

    const affectedIds = event.isFixedPartnerDoubles()
      ? [playerId, event.getTeamMate(playerId)].filter((id): id is string => !!id)
      : [playerId];

    if (status === 'WAITING') {
      await db.persistEvent(event.id);
    } else {
      await db.persistRegistrations(event.id, affectedIds);
    }
    res.json(withEventStatus(req, event.getRegistration(playerId) || updated));
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /players/:playerId - Delete a global player
router.delete('/:playerId', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const player = db.getPlayer(req.params.playerId as string);
    if (!player) {
      return res.status(404).json({ error: 'Player not found' });
    }
    if (player.ownerId !== req.user!.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (player.userId && db.eventsWithPlayer(player.id).length > 0) {
      return res.status(409).json({
        error: `${player.name} is linked to a signed-up player and has played in events; deleting would lose that history. Unlink first if this is wrong.`,
      });
    }
    await db.deletePlayer(req.params.playerId as string);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
