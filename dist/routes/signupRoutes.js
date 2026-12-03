"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.publicSignupRoutes = void 0;
const express_1 = require("express");
const Database_1 = require("../storage/Database");
const SignupStore_1 = require("../storage/SignupStore");
const eventAccess_1 = require("../middleware/eventAccess");
const SignupSheet_1 = require("../models/SignupSheet");
const db = Database_1.Database.getInstance();
const store = SignupStore_1.SignupStore.getInstance();
const FORMAT_LABELS = {
    ROTATING_DOUBLES: 'Rotating Doubles',
    FIXED_PARTNER_DOUBLES: 'Fixed Partner Doubles',
    SINGLES_ROUND_ROBIN: 'Singles Round Robin',
    KING_OF_COURTS: 'King of the Courts',
};
function isOwnerOrModerator(event, req) {
    const user = req.user;
    const shareAccess = req.shareAccess;
    if (user && event.ownerId === user.id)
        return true;
    if (shareAccess && shareAccess.eventId === event.id && shareAccess.permission === 'moderator')
        return true;
    return false;
}
/** Sheet fields safe to show anyone with the link (QR served separately). */
function publicSheet(sheet, event) {
    return {
        token: sheet.token,
        title: sheet.title,
        date: sheet.date,
        time: sheet.time,
        format: sheet.format,
        details: sheet.details,
        fee: sheet.fee,
        paymentInfo: sheet.paymentInfo,
        hasPaymentQr: !!sheet.paymentQr,
        qrVersion: sheet.updatedAt,
        capacity: sheet.capacity,
        open: isAcceptingSignups(sheet, event),
        closedReason: closedReason(sheet, event),
        updatedAt: sheet.updatedAt,
    };
}
function isAcceptingSignups(sheet, event) {
    return closedReason(sheet, event) === null;
}
function closedReason(sheet, event) {
    if (!event || event.isEnded())
        return 'This event has ended.';
    if (!sheet.open)
        return 'Signups are closed.';
    return null;
}
/** Bring players the organiser added on the event page onto the sheet. */
async function syncPlayers(event) {
    if (!event)
        return;
    const players = Array.from(event.players.values())
        .filter(p => event.registrations.get(p.id)?.status !== 'RETIRED')
        .map(p => ({ id: p.id, name: p.name }));
    await store.syncEventPlayers(event.id, players);
}
function ownerEntry(e) {
    return {
        id: e.id,
        name: e.name,
        phone: e.phone,
        addedByOrganizer: e.source === 'ORGANIZER',
        paymentStatus: e.paymentStatus,
        waitlisted: e.waitlisted,
        createdAt: e.createdAt,
        updatedAt: e.updatedAt,
    };
}
async function ownerView(event) {
    await syncPlayers(event);
    const sheet = store.getSheet(event.id);
    if (!sheet)
        return { sheet: null, entries: [] };
    const registeredNames = new Set(Array.from(event.players.values()).map(p => p.name.trim().toLowerCase()));
    return {
        sheet: { ...publicSheet(sheet, event), openSetting: sheet.open },
        entries: store.listEntries(event.id).map(e => ({
            ...ownerEntry(e),
            inEvent: registeredNames.has(e.name.toLowerCase()),
        })),
    };
}
function sendError(res, result) {
    return res.status(result.status ?? 400).json({ error: result.error });
}
// ---------------------------------------------------------------------------
// Owner / moderator routes, mounted under /events
// ---------------------------------------------------------------------------
const router = (0, express_1.Router)();
const guards = [eventAccess_1.withEventAccess, eventAccess_1.loadEvent];
function ownerAction(handler) {
    return async (req, res) => {
        try {
            const event = req.event;
            if (!isOwnerOrModerator(event, req))
                return res.status(403).json({ error: 'Forbidden' });
            await handler(event, req, res);
        }
        catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    };
}
// GET /events/:eventId/signup - sheet with full enrolment details (or sheet: null)
router.get('/:eventId/signup', ...guards, ownerAction(async (event, _req, res) => {
    res.json(await ownerView(event));
}));
// PUT /events/:eventId/signup - create the sheet or update its fields
router.put('/:eventId/signup', ...guards, ownerAction(async (event, req, res) => {
    const parsed = (0, SignupSheet_1.validateSheetInput)(req.body);
    if (!parsed.ok)
        return sendError(res, parsed);
    await store.upsertSheet(event.id, parsed.value, {
        title: event.name,
        format: FORMAT_LABELS[event.format] || '',
    });
    res.json(await ownerView(event));
}));
// DELETE /events/:eventId/signup - remove the sheet and all enrolments
router.delete('/:eventId/signup', ...guards, ownerAction(async (event, _req, res) => {
    await store.deleteForEvent(event.id);
    res.json({ success: true });
}));
// POST /events/:eventId/signup/refresh-link - new link; the old one stops working
router.post('/:eventId/signup/refresh-link', ...guards, ownerAction(async (event, _req, res) => {
    const sheet = await store.refreshToken(event.id);
    if (!sheet)
        return res.status(404).json({ error: 'No signup sheet for this event' });
    res.json(await ownerView(event));
}));
// PATCH /events/:eventId/signup/entries/:entryId - organiser edits an enrolment
router.patch('/:eventId/signup/entries/:entryId', ...guards, ownerAction(async (event, req, res) => {
    const parsed = (0, SignupSheet_1.validateEntryInput)(req.body, { partial: true, statuses: SignupSheet_1.SIGNUP_PAYMENT_STATUSES });
    if (!parsed.ok)
        return sendError(res, parsed);
    const result = await store.updateEntry(event.id, req.params.entryId, parsed.value);
    if (!result.ok)
        return sendError(res, result);
    res.json(await ownerView(event));
}));
// DELETE /events/:eventId/signup/entries/:entryId - organiser removes an enrolment
router.delete('/:eventId/signup/entries/:entryId', ...guards, ownerAction(async (event, req, res) => {
    if (store.getEntry(event.id, req.params.entryId)?.source === 'ORGANIZER') {
        return res.status(400).json({ error: 'This player was added on the event page — remove them there' });
    }
    const removed = await store.removeEntry(event.id, req.params.entryId);
    if (!removed)
        return res.status(404).json({ error: 'Enrolment not found' });
    res.json(await ownerView(event));
}));
// POST /events/:eventId/signup/import - add enrolled (non-waitlisted) people as event players
router.post('/:eventId/signup/import', ...guards, ownerAction(async (event, req, res) => {
    const userId = req.user?.id;
    const ownerId = event.ownerId;
    if (!userId || userId !== ownerId) {
        return res.status(403).json({ error: 'Only the event owner can add enrolments as players' });
    }
    if (event.isFixedPartnerDoubles()) {
        return res.status(400).json({ error: 'Fixed partner events need teams — add them from the Players tab' });
    }
    if (event.isEnded()) {
        return res.status(400).json({ error: 'The event has ended' });
    }
    if (event.isKingOfCourts() && event.isStarted()) {
        return res.status(400).json({ error: 'Players cannot be added after a King of the Courts event has started' });
    }
    const includeWaitlist = req.body?.includeWaitlist === true;
    const candidates = store.listEntries(event.id).filter(e => includeWaitlist || !e.waitlisted);
    const ownPlayers = db.getPlayersByOwner(userId);
    const added = [];
    for (const entry of candidates) {
        const key = entry.name.toLowerCase();
        let player = ownPlayers.find(p => p.name.trim().toLowerCase() === key);
        if (!player) {
            player = await db.createPlayer(entry.name, userId);
            ownPlayers.push(player);
        }
        if (event.getRegistration(player.id))
            continue;
        event.addPlayer(player);
        added.push(player.name);
    }
    if (added.length > 0)
        await db.persistEvent(event.id);
    res.json({ added, ...(await ownerView(event)) });
}));
exports.default = router;
// ---------------------------------------------------------------------------
// Public routes, mounted under /public/signups (no login; the token is the access)
// ---------------------------------------------------------------------------
exports.publicSignupRoutes = (0, express_1.Router)();
/** Parse "X-Edit-Keys: id:key,id:key" into a map. */
function parseEditKeys(header) {
    const map = new Map();
    if (typeof header !== 'string')
        return map;
    for (const part of header.split(',').slice(0, 50)) {
        const idx = part.indexOf(':');
        if (idx > 0)
            map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
    return map;
}
async function publicView(sheet, editKeys) {
    const event = db.getEvent(sheet.eventId);
    await syncPlayers(event);
    const entries = store.listEntries(sheet.eventId).map(e => {
        const mine = store.canEdit(e, editKeys.get(e.id));
        return {
            id: e.id,
            name: e.name,
            phone: mine ? e.phone : (0, SignupSheet_1.maskPhone)(e.phone),
            paymentStatus: e.paymentStatus,
            waitlisted: e.waitlisted,
            addedByOrganizer: e.source === 'ORGANIZER',
            createdAt: e.createdAt,
            mine,
        };
    });
    return { sheet: publicSheet(sheet, event), entries };
}
function publicAction(handler) {
    return async (req, res) => {
        try {
            const sheet = store.getSheetByToken(String(req.params.token));
            if (!sheet)
                return res.status(404).json({ error: 'This signup link is invalid or has been replaced' });
            await handler(sheet, req, res);
        }
        catch (err) {
            res.status(500).json({ error: 'Internal server error' });
        }
    };
}
function requireOpen(sheet, res) {
    const reason = closedReason(sheet, db.getEvent(sheet.eventId));
    if (reason) {
        res.status(403).json({ error: reason });
        return false;
    }
    return true;
}
// GET /public/signups/:token - event details + who has enrolled
exports.publicSignupRoutes.get('/:token', publicAction(async (sheet, req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await publicView(sheet, parseEditKeys(req.headers['x-edit-keys'])));
}));
// GET /public/signups/:token/qr - payment QR image
exports.publicSignupRoutes.get('/:token/qr', publicAction(async (sheet, _req, res) => {
    const match = sheet.paymentQr?.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
    if (!match)
        return res.status(404).json({ error: 'No payment QR code' });
    res.set('Content-Type', match[1]);
    res.set('Cache-Control', 'public, max-age=300');
    res.send(Buffer.from(match[2], 'base64'));
}));
// POST /public/signups/:token/entries - enrol { name, phone, paymentStatus }
exports.publicSignupRoutes.post('/:token/entries', publicAction(async (sheet, req, res) => {
    if (!requireOpen(sheet, res))
        return;
    const parsed = (0, SignupSheet_1.validateEntryInput)(req.body);
    if (!parsed.ok)
        return sendError(res, parsed);
    const result = await store.addEntry(sheet.eventId, parsed.value);
    if (!result.ok)
        return sendError(res, result);
    const { entry, editKey } = result.value;
    const keys = parseEditKeys(req.headers['x-edit-keys']);
    keys.set(entry.id, editKey);
    res.status(201).json({ entryId: entry.id, editKey, ...(await publicView(sheet, keys)) });
}));
// PATCH /public/signups/:token/entries/:entryId - edit own enrolment (X-Edit-Key)
exports.publicSignupRoutes.patch('/:token/entries/:entryId', publicAction(async (sheet, req, res) => {
    const entry = store.getEntry(sheet.eventId, req.params.entryId);
    if (!entry)
        return res.status(404).json({ error: 'Enrolment not found' });
    if (!store.canEdit(entry, req.headers['x-edit-key'])) {
        return res.status(403).json({ error: 'You can only change enrolments made from this device' });
    }
    if (!requireOpen(sheet, res))
        return;
    const parsed = (0, SignupSheet_1.validateEntryInput)(req.body, { partial: true, statuses: SignupSheet_1.SIGNUP_PAYMENT_STATUSES });
    if (!parsed.ok)
        return sendError(res, parsed);
    // Pay at venue is the organiser's call: it can be kept, not chosen.
    if (parsed.value.paymentStatus === 'PAY_AT_VENUE' && entry.paymentStatus !== 'PAY_AT_VENUE') {
        return res.status(400).json({ error: 'Only the organiser can set Pay at venue' });
    }
    const result = await store.updateEntry(sheet.eventId, entry.id, parsed.value);
    if (!result.ok)
        return sendError(res, result);
    res.json(await publicView(sheet, parseEditKeys(req.headers['x-edit-keys'])));
}));
// DELETE /public/signups/:token/entries/:entryId - withdraw own enrolment (X-Edit-Key)
exports.publicSignupRoutes.delete('/:token/entries/:entryId', publicAction(async (sheet, req, res) => {
    const entry = store.getEntry(sheet.eventId, req.params.entryId);
    if (!entry)
        return res.status(404).json({ error: 'Enrolment not found' });
    if (!store.canEdit(entry, req.headers['x-edit-key'])) {
        return res.status(403).json({ error: 'You can only change enrolments made from this device' });
    }
    if (!requireOpen(sheet, res))
        return;
    await store.removeEntry(sheet.eventId, entry.id);
    res.json(await publicView(sheet, parseEditKeys(req.headers['x-edit-keys'])));
}));
//# sourceMappingURL=signupRoutes.js.map