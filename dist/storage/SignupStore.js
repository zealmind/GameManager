"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SignupStore = void 0;
exports.hashEditKey = hashEditKey;
const node_crypto_1 = __importDefault(require("node:crypto"));
const SignupSheet_1 = require("../models/SignupSheet");
function hashEditKey(key) {
    return node_crypto_1.default.createHash('sha256').update(key).digest('hex');
}
function nowIso() {
    return new Date().toISOString();
}
function newToken() {
    return node_crypto_1.default.randomBytes(12).toString('base64url');
}
/**
 * Signup sheets (one per event) and their enrolments.
 * Kept in memory like the rest of the app's state, written through to the database.
 */
class SignupStore {
    static instance;
    client = null;
    sheets = new Map(); // eventId -> sheet
    sheetsByToken = new Map(); // token -> eventId
    entries = new Map(); // eventId -> entryId -> entry
    static getInstance() {
        if (!SignupStore.instance)
            SignupStore.instance = new SignupStore();
        return SignupStore.instance;
    }
    async init(client) {
        this.client = client;
        await client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS signup_sheets (
        event_id TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        event_date TEXT,
        event_time TEXT,
        format_text TEXT,
        details TEXT,
        fee TEXT,
        payment_info TEXT,
        payment_qr TEXT,
        capacity INTEGER,
        is_open INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signup_entries (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        payment_status TEXT NOT NULL DEFAULT 'UNPAID',
        edit_key_hash TEXT NOT NULL,
        paid_at TEXT,
        source TEXT NOT NULL DEFAULT 'SIGNUP',
        player_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_signup_entries_event ON signup_entries(event_id);
    `);
        for (const sql of [
            'ALTER TABLE signup_entries ADD COLUMN paid_at TEXT',
            "ALTER TABLE signup_entries ADD COLUMN source TEXT NOT NULL DEFAULT 'SIGNUP'",
            'ALTER TABLE signup_entries ADD COLUMN player_id TEXT',
        ]) {
            try {
                await client.execute(sql);
            }
            catch {
                // column already exists
            }
        }
        await this.load();
    }
    db() {
        if (!this.client)
            throw new Error('SignupStore not initialised');
        return this.client;
    }
    async load() {
        this.sheets.clear();
        this.sheetsByToken.clear();
        this.entries.clear();
        const sheetRows = await this.db().execute('SELECT * FROM signup_sheets');
        for (const r of sheetRows.rows) {
            const sheet = {
                eventId: r.event_id,
                token: r.token,
                title: r.title,
                date: r.event_date || '',
                time: r.event_time || '',
                format: r.format_text || '',
                details: r.details || '',
                fee: r.fee || '',
                paymentInfo: r.payment_info || '',
                paymentQr: r.payment_qr || null,
                capacity: r.capacity == null ? null : Number(r.capacity),
                open: Number(r.is_open) !== 0,
                createdAt: r.created_at,
                updatedAt: r.updated_at,
            };
            this.sheets.set(sheet.eventId, sheet);
            this.sheetsByToken.set(sheet.token, sheet.eventId);
        }
        const entryRows = await this.db().execute('SELECT * FROM signup_entries');
        for (const r of entryRows.rows) {
            const entry = {
                id: r.id,
                eventId: r.event_id,
                name: r.name,
                phone: r.phone || '',
                source: r.source === 'ORGANIZER' ? 'ORGANIZER' : 'SIGNUP',
                playerId: r.player_id || null,
                // 'PAY_AT_VENUE' from before the two-status model counts as not paid.
                paymentStatus: (SignupSheet_1.SIGNUP_PAYMENT_STATUSES.includes(r.payment_status) ? r.payment_status : 'UNPAID'),
                editKeyHash: r.edit_key_hash,
                paidAt: (0, SignupSheet_1.isConfirmedPayment)(r.payment_status) ? (r.paid_at || r.created_at) : null,
                createdAt: r.created_at,
                updatedAt: r.updated_at,
            };
            this.entryMap(entry.eventId).set(entry.id, entry);
        }
    }
    entryMap(eventId) {
        let map = this.entries.get(eventId);
        if (!map) {
            map = new Map();
            this.entries.set(eventId, map);
        }
        return map;
    }
    async saveSheet(s) {
        await this.db().execute(`INSERT INTO signup_sheets (event_id, token, title, event_date, event_time, format_text, details, fee,
         payment_info, payment_qr, capacity, is_open, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_id) DO UPDATE SET
         token = excluded.token,
         title = excluded.title,
         event_date = excluded.event_date,
         event_time = excluded.event_time,
         format_text = excluded.format_text,
         details = excluded.details,
         fee = excluded.fee,
         payment_info = excluded.payment_info,
         payment_qr = excluded.payment_qr,
         capacity = excluded.capacity,
         is_open = excluded.is_open,
         updated_at = excluded.updated_at`, [s.eventId, s.token, s.title, s.date, s.time, s.format, s.details, s.fee,
            s.paymentInfo, s.paymentQr, s.capacity, s.open ? 1 : 0, s.createdAt, s.updatedAt]);
    }
    async saveEntry(e) {
        await this.db().execute(`INSERT INTO signup_entries (id, event_id, name, phone, payment_status, edit_key_hash, created_at, updated_at, paid_at, source, player_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         phone = excluded.phone,
         payment_status = excluded.payment_status,
         updated_at = excluded.updated_at,
         paid_at = excluded.paid_at,
         player_id = excluded.player_id`, [e.id, e.eventId, e.name, e.phone, e.paymentStatus, e.editKeyHash, e.createdAt, e.updatedAt, e.paidAt,
            e.source, e.playerId]);
    }
    // ---- Sheets ----
    getSheet(eventId) {
        return this.sheets.get(eventId);
    }
    getSheetByToken(token) {
        const eventId = this.sheetsByToken.get(token);
        return eventId ? this.sheets.get(eventId) : undefined;
    }
    /** Create the event's sheet, or update the given fields of the existing one. */
    async upsertSheet(eventId, input, defaults) {
        const existing = this.sheets.get(eventId);
        const now = nowIso();
        const sheet = existing
            ? { ...existing, ...input, updatedAt: now }
            : {
                eventId,
                token: newToken(),
                title: defaults.title,
                date: '',
                time: '',
                format: defaults.format,
                details: '',
                fee: '',
                paymentInfo: '',
                paymentQr: null,
                capacity: null,
                open: true,
                createdAt: now,
                ...input,
                updatedAt: now,
            };
        if (!sheet.title)
            sheet.title = defaults.title;
        await this.saveSheet(sheet);
        this.sheets.set(eventId, sheet);
        this.sheetsByToken.set(sheet.token, eventId);
        return sheet;
    }
    /** Replace the share token; the old link stops working. */
    async refreshToken(eventId) {
        const sheet = this.sheets.get(eventId);
        if (!sheet)
            return undefined;
        const next = { ...sheet, token: newToken(), updatedAt: nowIso() };
        await this.saveSheet(next);
        this.sheetsByToken.delete(sheet.token);
        this.sheetsByToken.set(next.token, eventId);
        this.sheets.set(eventId, next);
        return next;
    }
    /** Remove the sheet and all of its enrolments. */
    async deleteForEvent(eventId) {
        const sheet = this.sheets.get(eventId);
        if (sheet)
            this.sheetsByToken.delete(sheet.token);
        this.sheets.delete(eventId);
        this.entries.delete(eventId);
        await this.db().execute('DELETE FROM signup_entries WHERE event_id = ?', [eventId]);
        await this.db().execute('DELETE FROM signup_sheets WHERE event_id = ?', [eventId]);
    }
    // ---- Entries ----
    listEntries(eventId) {
        const sheet = this.sheets.get(eventId);
        if (!sheet)
            return [];
        return (0, SignupSheet_1.orderEntries)(sheet, Array.from(this.entryMap(eventId).values()));
    }
    getEntry(eventId, entryId) {
        return this.entries.get(eventId)?.get(entryId);
    }
    findDuplicate(eventId, name, phone, excludeId) {
        const key = name.toLowerCase();
        return Array.from(this.entryMap(eventId).values()).find(e => e.id !== excludeId && e.phone === phone && e.name.toLowerCase() === key);
    }
    /** Add an enrolment. Returns the entry and the one-time edit key for the enrolling device. */
    async addEntry(eventId, input) {
        const map = this.entryMap(eventId);
        if (map.size >= SignupSheet_1.SIGNUP_LIMITS.maxEntries) {
            return { ok: false, error: 'This signup sheet is full' };
        }
        if (this.findDuplicate(eventId, input.name, input.phone)) {
            return { ok: false, error: `${input.name} is already enrolled with this phone number`, status: 409 };
        }
        // The organiser already added this person on the event page: the signup takes over
        // that row (keeping a Paid mark the organiser set and its place in the paid order).
        const nameKey = input.name.toLowerCase();
        const organizerRow = Array.from(map.values()).find(e => e.source === 'ORGANIZER' && e.name.toLowerCase() === nameKey);
        const editKey = node_crypto_1.default.randomBytes(24).toString('base64url');
        const now = nowIso();
        const entry = {
            id: node_crypto_1.default.randomUUID(),
            eventId,
            name: input.name,
            phone: input.phone,
            source: 'SIGNUP',
            playerId: null,
            paymentStatus: input.paymentStatus,
            editKeyHash: hashEditKey(editKey),
            paidAt: (0, SignupSheet_1.isConfirmedPayment)(input.paymentStatus) ? now : null,
            createdAt: now,
            updatedAt: now,
        };
        if (organizerRow) {
            entry.playerId = organizerRow.playerId;
            entry.createdAt = organizerRow.createdAt;
            if ((0, SignupSheet_1.isConfirmedPayment)(organizerRow.paymentStatus) && !(0, SignupSheet_1.isConfirmedPayment)(entry.paymentStatus)) {
                entry.paymentStatus = organizerRow.paymentStatus;
                entry.paidAt = organizerRow.paidAt;
            }
            else if ((0, SignupSheet_1.isConfirmedPayment)(organizerRow.paymentStatus)) {
                entry.paidAt = organizerRow.paidAt;
            }
            map.delete(organizerRow.id);
            await this.db().execute('DELETE FROM signup_entries WHERE id = ?', [organizerRow.id]);
        }
        await this.saveEntry(entry);
        map.set(entry.id, entry);
        return { ok: true, value: { entry, editKey } };
    }
    async updateEntry(eventId, entryId, input) {
        const existing = this.getEntry(eventId, entryId);
        if (!existing)
            return { ok: false, error: 'Enrolment not found', status: 404 };
        const now = nowIso();
        const next = { ...existing, ...input, updatedAt: now };
        // Switching between Paid and Pay at venue keeps the spot; only becoming confirmed sets the time.
        if (!(0, SignupSheet_1.isConfirmedPayment)(next.paymentStatus))
            next.paidAt = null;
        else if (!(0, SignupSheet_1.isConfirmedPayment)(existing.paymentStatus))
            next.paidAt = now;
        if (this.findDuplicate(eventId, next.name, next.phone, entryId)) {
            return { ok: false, error: `${next.name} is already enrolled with this phone number`, status: 409 };
        }
        await this.saveEntry(next);
        this.entryMap(eventId).set(entryId, next);
        return { ok: true, value: next };
    }
    async removeEntry(eventId, entryId) {
        const map = this.entries.get(eventId);
        if (!map?.has(entryId))
            return false;
        await this.db().execute('DELETE FROM signup_entries WHERE id = ?', [entryId]);
        map.delete(entryId);
        return true;
    }
    /**
     * Mirror the event's players onto the sheet: each player without an entry (matched by
     * player id, else by name) gets an organiser entry, Not paid. Organiser entries whose
     * player has left the event are removed. Signup entries are never touched.
     */
    async syncEventPlayers(eventId, players) {
        if (!this.sheets.has(eventId))
            return;
        const map = this.entryMap(eventId);
        const entries = Array.from(map.values());
        const playerIds = new Set(players.map(p => p.id));
        const writes = [];
        for (const e of entries) {
            if (e.source === 'ORGANIZER' && (!e.playerId || !playerIds.has(e.playerId))) {
                map.delete(e.id);
                writes.push(this.db().execute('DELETE FROM signup_entries WHERE id = ?', [e.id]));
            }
        }
        for (const p of players) {
            const byId = entries.find(e => e.playerId === p.id && map.has(e.id));
            if (byId) {
                if (byId.source === 'ORGANIZER' && byId.name !== p.name) {
                    const renamed = { ...byId, name: p.name, updatedAt: nowIso() };
                    map.set(renamed.id, renamed);
                    writes.push(this.saveEntry(renamed));
                }
                continue;
            }
            const key = p.name.trim().toLowerCase();
            if (entries.some(e => map.has(e.id) && e.name.toLowerCase() === key))
                continue;
            const now = nowIso();
            const entry = {
                id: node_crypto_1.default.randomUUID(),
                eventId,
                name: p.name,
                phone: '',
                source: 'ORGANIZER',
                playerId: p.id,
                paymentStatus: 'UNPAID',
                // Random, never handed out: nobody can edit this entry from the public page.
                editKeyHash: hashEditKey(node_crypto_1.default.randomBytes(24).toString('base64url')),
                paidAt: null,
                createdAt: now,
                updatedAt: now,
            };
            map.set(entry.id, entry); // before the write, so a concurrent sync does not add it twice
            entries.push(entry);
            writes.push(this.saveEntry(entry));
        }
        await Promise.all(writes);
    }
    /** True when `editKey` is the key issued for this entry. */
    canEdit(entry, editKey) {
        if (!editKey)
            return false;
        const a = Buffer.from(hashEditKey(editKey));
        const b = Buffer.from(entry.editKeyHash);
        return a.length === b.length && node_crypto_1.default.timingSafeEqual(a, b);
    }
    /** Test helper. */
    reset() {
        this.sheets.clear();
        this.sheetsByToken.clear();
        this.entries.clear();
    }
}
exports.SignupStore = SignupStore;
//# sourceMappingURL=SignupStore.js.map