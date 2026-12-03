"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const Database_1 = require("../storage/Database");
const eventAccess_1 = require("../middleware/eventAccess");
const KingOfCourtsService_1 = require("../services/KingOfCourtsService");
const router = (0, express_1.Router)();
const db = Database_1.Database.getInstance();
function isOwnerOrModerator(event, req) {
    const user = req.user;
    const shareAccess = req.shareAccess;
    if (user && event.ownerId === user.id)
        return true;
    if (shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator')
        return true;
    return false;
}
/** Shared wrapper: access check, KOC check, run the action, persist, return the ladder summary. */
function kocAction(action) {
    return async (req, res) => {
        try {
            const event = req.event;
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
            res.json({ success: true, koc: (0, KingOfCourtsService_1.buildKocSummary)(event) });
        }
        catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    };
}
const guards = [eventAccess_1.withEventAccess, eventAccess_1.loadEvent];
// POST /events/:eventId/koc/allot - allot the next round on all courts
router.post('/:eventId/koc/allot', ...guards, kocAction(event => (0, KingOfCourtsService_1.allotKocRound)(event)));
// DELETE /events/:eventId/koc/allot - cancel an unstarted allotment
router.delete('/:eventId/koc/allot', ...guards, kocAction(event => (0, KingOfCourtsService_1.cancelKocAllotment)(event)));
// POST /events/:eventId/koc/swap - round 1 manual adjustment { playerA, playerB }
router.post('/:eventId/koc/swap', ...guards, kocAction((event, req) => {
    const { playerA, playerB } = req.body || {};
    if (typeof playerA !== 'string' || typeof playerB !== 'string') {
        return { ok: false, error: 'playerA and playerB are required' };
    }
    return (0, KingOfCourtsService_1.swapKocPlayers)(event, playerA, playerB);
}));
// POST /events/:eventId/koc/start - start the round on all courts
router.post('/:eventId/koc/start', ...guards, kocAction(event => (0, KingOfCourtsService_1.startKocRound)(event)));
// POST /events/:eventId/koc/games/:gameId/winner - { team: 1 | 2 | null }
router.post('/:eventId/koc/games/:gameId/winner', ...guards, kocAction((event, req) => {
    const raw = req.body?.team;
    const team = raw === null ? null : Number(raw);
    if (team !== null && team !== 1 && team !== 2) {
        return { ok: false, error: 'team must be 1, 2 or null' };
    }
    return (0, KingOfCourtsService_1.setKocWinner)(event, req.params.gameId, team);
}));
// POST /events/:eventId/koc/end-round - end the round on all courts
router.post('/:eventId/koc/end-round', ...guards, kocAction(event => (0, KingOfCourtsService_1.endKocRound)(event)));
exports.default = router;
//# sourceMappingURL=kocRoutes.js.map