import crypto from 'node:crypto';
import type { createClient } from '@libsql/client';
import {
  SIGNUP_LIMITS,
  SIGNUP_PAYMENT_STATUSES,
  isConfirmedPayment,
  orderEntries,
  type EntryInput,
  type SheetInput,
  type SignupEntry,
  type SignupPaymentStatus,
  type SignupSheet,
  type VerificationInput,
} from '../models/SignupSheet';

type Client = ReturnType<typeof createClient>;
type Result<T> = { ok: true; value: T } | { ok: false; error: string; status?: number };

export function hashEditKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function nowIso(): string {
  return new Date().toISOString();
}

function newToken(): string {
  return crypto.randomBytes(12).toString('base64url');
}

/**
 * Signup sheets (one per event) and their enrolments.
 * Kept in memory like the rest of the app's state, written through to the database.
 */
export class SignupStore {
  private static instance: SignupStore;
  private client: Client | null = null;
  private sheets = new Map<string, SignupSheet>(); // eventId -> sheet
  private sheetsByToken = new Map<string, string>(); // token -> eventId
  private entries = new Map<string, Map<string, SignupEntry>>(); // eventId -> entryId -> entry

  static getInstance(): SignupStore {
    if (!SignupStore.instance) SignupStore.instance = new SignupStore();
    return SignupStore.instance;
  }

  async init(client: Client): Promise<void> {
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
      'ALTER TABLE signup_entries ADD COLUMN utr TEXT',
      'ALTER TABLE signup_entries ADD COLUMN user_id TEXT',
      'ALTER TABLE signup_sheets ADD COLUMN end_time TEXT',
      'ALTER TABLE signup_sheets ADD COLUMN venue TEXT',
      'ALTER TABLE signup_sheets ADD COLUMN city TEXT',
      'ALTER TABLE signup_sheets ADD COLUMN dupr_required INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE signup_entries ADD COLUMN dupr_id TEXT',
      // Enrolments from before organiser verification existed count as verified.
      'ALTER TABLE signup_entries ADD COLUMN approved INTEGER NOT NULL DEFAULT 1',
      'ALTER TABLE signup_entries ADD COLUMN payment_verified INTEGER NOT NULL DEFAULT 1',
      'ALTER TABLE signup_entries ADD COLUMN partner_request TEXT',
      'ALTER TABLE signup_entries ADD COLUMN dupr_rating REAL',
      'ALTER TABLE signup_entries ADD COLUMN paired_with_id TEXT',
      'ALTER TABLE signup_entries ADD COLUMN team_approved INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE signup_entries ADD COLUMN partner_request_id TEXT',
    ]) {
      try {
        await client.execute(sql);
      } catch {
        // column already exists
      }
    }
    await this.load();
  }

  private db(): Client {
    if (!this.client) throw new Error('SignupStore not initialised');
    return this.client;
  }

  private async load(): Promise<void> {
    this.sheets.clear();
    this.sheetsByToken.clear();
    this.entries.clear();
    const sheetRows = await this.db().execute('SELECT * FROM signup_sheets');
    for (const r of sheetRows.rows as any[]) {
      const sheet: SignupSheet = {
        eventId: r.event_id,
        token: r.token,
        title: r.title,
        date: r.event_date || '',
        time: r.event_time || '',
        endTime: r.end_time || '',
        venue: r.venue || '',
        city: r.city || '',
        format: r.format_text || '',
        details: r.details || '',
        fee: r.fee || '',
        paymentInfo: r.payment_info || '',
        paymentQr: r.payment_qr || null,
        capacity: r.capacity == null ? null : Number(r.capacity),
        open: Number(r.is_open) !== 0,
        duprRequired: Number(r.dupr_required) === 1,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
      this.sheets.set(sheet.eventId, sheet);
      this.sheetsByToken.set(sheet.token, sheet.eventId);
    }
    const entryRows = await this.db().execute('SELECT * FROM signup_entries');
    for (const r of entryRows.rows as any[]) {
      const entry: SignupEntry = {
        id: r.id,
        eventId: r.event_id,
        name: r.name,
        phone: r.phone || '',
        source: r.source === 'ORGANIZER' ? 'ORGANIZER' : 'SIGNUP',
        playerId: r.player_id || null,
        userId: r.user_id || null,
        // 'PAY_AT_VENUE' from before the two-status model counts as not paid.
        paymentStatus: (SIGNUP_PAYMENT_STATUSES.includes(r.payment_status) ? r.payment_status : 'UNPAID') as SignupPaymentStatus,
        editKeyHash: r.edit_key_hash,
        paidAt: isConfirmedPayment(r.payment_status) ? (r.paid_at || r.created_at) : null,
        utr: r.utr || null,
        duprId: r.dupr_id || null,
        approved: r.approved == null || Number(r.approved) !== 0,
        paymentVerified: r.payment_verified == null || Number(r.payment_verified) !== 0,
        partnerRequest: r.partner_request || null,
        partnerRequestId: r.partner_request_id || null,
        duprRating: r.dupr_rating == null ? null : Number(r.dupr_rating),
        pairedWithId: r.paired_with_id || null,
        teamApproved: Number(r.team_approved) === 1,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
      this.entryMap(entry.eventId).set(entry.id, entry);
    }
  }

  private entryMap(eventId: string): Map<string, SignupEntry> {
    let map = this.entries.get(eventId);
    if (!map) {
      map = new Map();
      this.entries.set(eventId, map);
    }
    return map;
  }

  private async saveSheet(s: SignupSheet): Promise<void> {
    await this.db().execute(
      `INSERT INTO signup_sheets (event_id, token, title, event_date, event_time, format_text, details, fee,
         payment_info, payment_qr, capacity, is_open, created_at, updated_at, end_time, venue, city, dupr_required)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         updated_at = excluded.updated_at,
         end_time = excluded.end_time,
         venue = excluded.venue,
         city = excluded.city,
         dupr_required = excluded.dupr_required`,
      [s.eventId, s.token, s.title, s.date, s.time, s.format, s.details, s.fee,
        s.paymentInfo, s.paymentQr, s.capacity, s.open ? 1 : 0, s.createdAt, s.updatedAt, s.endTime, s.venue, s.city,
        s.duprRequired ? 1 : 0],
    );
  }

  private async saveEntry(e: SignupEntry): Promise<void> {
    await this.db().execute(
      `INSERT INTO signup_entries (id, event_id, name, phone, payment_status, edit_key_hash, created_at, updated_at, paid_at, source, player_id, utr, user_id, dupr_id,
         approved, payment_verified, partner_request, dupr_rating, paired_with_id, team_approved,
         partner_request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         phone = excluded.phone,
         payment_status = excluded.payment_status,
         source = excluded.source,
         updated_at = excluded.updated_at,
         paid_at = excluded.paid_at,
         player_id = excluded.player_id,
         utr = excluded.utr,
         user_id = excluded.user_id,
         dupr_id = excluded.dupr_id,
         approved = excluded.approved,
         payment_verified = excluded.payment_verified,
         partner_request = excluded.partner_request,
         dupr_rating = excluded.dupr_rating,
         paired_with_id = excluded.paired_with_id,
         team_approved = excluded.team_approved,
         partner_request_id = excluded.partner_request_id`,
      [e.id, e.eventId, e.name, e.phone, e.paymentStatus, e.editKeyHash, e.createdAt, e.updatedAt, e.paidAt,
        e.source, e.playerId, e.utr, e.userId, e.duprId, e.approved ? 1 : 0, e.paymentVerified ? 1 : 0,
        e.partnerRequest, e.duprRating, e.pairedWithId, e.teamApproved ? 1 : 0,
        e.partnerRequestId],
    );
  }

  // ---- Sheets ----

  getSheet(eventId: string): SignupSheet | undefined {
    return this.sheets.get(eventId);
  }

  getSheetByToken(token: string): SignupSheet | undefined {
    const eventId = this.sheetsByToken.get(token);
    return eventId ? this.sheets.get(eventId) : undefined;
  }

  /** Create the event's sheet, or update the given fields of the existing one. */
  async upsertSheet(eventId: string, input: SheetInput, defaults: { title: string; format: string; city: string }): Promise<SignupSheet> {
    const existing = this.sheets.get(eventId);
    const now = nowIso();
    const sheet: SignupSheet = existing
      ? { ...existing, ...input, updatedAt: now }
      : {
        eventId,
        token: newToken(),
        title: defaults.title,
        date: '',
        time: '',
        endTime: '',
        venue: '',
        city: defaults.city,
        format: defaults.format,
        details: '',
        fee: '',
        paymentInfo: '',
        paymentQr: null,
        capacity: null,
        open: true,
        duprRequired: false,
        createdAt: now,
        ...input,
        updatedAt: now,
      };
    if (!sheet.title) sheet.title = defaults.title;
    await this.saveSheet(sheet);
    this.sheets.set(eventId, sheet);
    this.sheetsByToken.set(sheet.token, eventId);
    return sheet;
  }

  /** Replace the share token; the old link stops working. */
  async refreshToken(eventId: string): Promise<SignupSheet | undefined> {
    const sheet = this.sheets.get(eventId);
    if (!sheet) return undefined;
    const next = { ...sheet, token: newToken(), updatedAt: nowIso() };
    await this.saveSheet(next);
    this.sheetsByToken.delete(sheet.token);
    this.sheetsByToken.set(next.token, eventId);
    this.sheets.set(eventId, next);
    return next;
  }

  /** Remove the sheet and all of its enrolments. */
  async deleteForEvent(eventId: string): Promise<void> {
    const sheet = this.sheets.get(eventId);
    if (sheet) this.sheetsByToken.delete(sheet.token);
    this.sheets.delete(eventId);
    this.entries.delete(eventId);
    await this.db().execute('DELETE FROM signup_entries WHERE event_id = ?', [eventId]);
    await this.db().execute('DELETE FROM signup_sheets WHERE event_id = ?', [eventId]);
  }

  // ---- Entries ----

  listEntries(eventId: string) {
    const sheet = this.sheets.get(eventId);
    if (!sheet) return [];
    return orderEntries(sheet, Array.from(this.entryMap(eventId).values()));
  }

  getEntry(eventId: string, entryId: string): SignupEntry | undefined {
    return this.entries.get(eventId)?.get(entryId);
  }

  /** The entry a signed-in player made on this sheet, if any. */
  findEntryByUser(eventId: string, userId: string): SignupEntry | undefined {
    return Array.from(this.entryMap(eventId).values()).find(e => e.userId === userId);
  }

  private findDuplicate(eventId: string, name: string, phone: string, excludeId?: string): SignupEntry | undefined {
    // Signed-in players may leave the phone empty; they are kept unique per account instead.
    if (!phone) return undefined;
    const key = name.toLowerCase();
    return Array.from(this.entryMap(eventId).values()).find(e =>
      e.id !== excludeId && e.phone === phone && e.name.toLowerCase() === key);
  }

  /** Another entry on this sheet with the same DUPR ID: one person can't hold two spots. */
  private findDuprDuplicate(eventId: string, duprId: string | null | undefined, excludeId?: string): SignupEntry | undefined {
    if (!duprId) return undefined;
    return Array.from(this.entryMap(eventId).values()).find(e => e.id !== excludeId && e.duprId === duprId);
  }

  /**
   * Add an enrolment. Returns the entry and the one-time edit key for the enrolling device.
   * With `userId` the entry belongs to that signed-in player (one per player per sheet).
   * `takeOverId` names an existing row that is this same person (matched by the caller);
   * the new entry replaces it.
   */
  async addEntry(
    eventId: string,
    input: Required<EntryInput>,
    { userId = null, takeOverId }: { userId?: string | null; takeOverId?: string } = {},
  ): Promise<Result<{ entry: SignupEntry; editKey: string }>> {
    const map = this.entryMap(eventId);
    if (userId && this.findEntryByUser(eventId, userId)) {
      return { ok: false, error: 'You are already enrolled on this sheet', status: 409 };
    }
    // The organiser already added this person on the event page (or the caller found their
    // earlier row): the signup takes over that row, keeping a Paid mark and its place in the order.
    const nameKey = input.name.toLowerCase();
    const replaced = (takeOverId ? map.get(takeOverId) : undefined)
      ?? Array.from(map.values()).find(e => e.source === 'ORGANIZER' && e.name.toLowerCase() === nameKey);
    if (!replaced && map.size >= SIGNUP_LIMITS.maxEntries) {
      return { ok: false, error: 'This signup sheet is full' };
    }
    if (this.findDuplicate(eventId, input.name, input.phone, replaced?.id)) {
      return { ok: false, error: `${input.name} is already enrolled with this phone number`, status: 409 };
    }
    if (this.findDuprDuplicate(eventId, input.duprId, replaced?.id)) {
      return { ok: false, error: `DUPR ID ${input.duprId} is already enrolled on this sheet`, status: 409 };
    }
    const editKey = crypto.randomBytes(24).toString('base64url');
    const now = nowIso();
    const entry: SignupEntry = {
      id: crypto.randomUUID(),
      eventId,
      name: input.name,
      phone: input.phone,
      source: 'SIGNUP',
      playerId: null,
      userId,
      paymentStatus: input.paymentStatus,
      editKeyHash: hashEditKey(editKey),
      paidAt: isConfirmedPayment(input.paymentStatus) ? now : null,
      utr: isConfirmedPayment(input.paymentStatus) ? (input.utr ?? null) : null,
      duprId: input.duprId ?? null,
      // Self-enrolment and a self-reported payment both wait for the organiser.
      approved: false,
      paymentVerified: false,
      partnerRequest: input.partnerRequest ?? null,
      partnerRequestId: input.partnerRequestId ?? null,
      duprRating: input.duprRating ?? null,
      pairedWithId: null,
      teamApproved: false,
      createdAt: now,
      updatedAt: now,
    };
    const writes: Array<Promise<unknown>> = [];
    if (replaced) {
      // Anyone who asked to pair with the replaced row now asks for this entry.
      for (const other of map.values()) {
        if (other.partnerRequestId !== replaced.id) continue;
        const next = { ...other, partnerRequestId: entry.id, updatedAt: now };
        map.set(other.id, next);
        writes.push(this.saveEntry(next));
      }
      // Keep the team the replaced row was in: the partner now points at this entry.
      const mate = replaced.pairedWithId ? map.get(replaced.pairedWithId) : undefined;
      if (mate) {
        entry.pairedWithId = mate.id;
        entry.teamApproved = replaced.teamApproved;
        const nextMate = { ...mate, pairedWithId: entry.id, updatedAt: now };
        map.set(mate.id, nextMate);
        writes.push(this.saveEntry(nextMate));
      }
      entry.playerId = replaced.playerId;
      entry.createdAt = replaced.createdAt;
      // The organiser already knows this person (added them, or approved the earlier row).
      entry.approved = replaced.source === 'ORGANIZER' || replaced.approved;
      if (isConfirmedPayment(replaced.paymentStatus) && !isConfirmedPayment(entry.paymentStatus)) {
        entry.paymentStatus = replaced.paymentStatus;
        entry.paidAt = replaced.paidAt;
        entry.utr = replaced.utr;
        entry.paymentVerified = replaced.paymentVerified;
      } else if (isConfirmedPayment(replaced.paymentStatus)) {
        entry.paidAt = replaced.paidAt;
        entry.utr = entry.utr ?? replaced.utr;
        // Still the payment the organiser saw, unless it is now claimed as a different one.
        entry.paymentVerified = replaced.paymentVerified
          && entry.paymentStatus === replaced.paymentStatus && entry.utr === replaced.utr;
      }
      map.delete(replaced.id);
      await this.db().execute('DELETE FROM signup_entries WHERE id = ?', [replaced.id]);
    }
    await this.saveEntry(entry);
    map.set(entry.id, entry);
    await Promise.all(writes);
    return { ok: true, value: { entry, editKey } };
  }

  /**
   * Change an enrolment. `by` says who: the organiser's own payment changes count as confirmed,
   * while the person changing who they are, or what they paid, needs the organiser to look again.
   */
  async updateEntry(
    eventId: string,
    entryId: string,
    input: EntryInput & VerificationInput,
    by: 'ORGANIZER' | 'ENTRANT',
  ): Promise<Result<SignupEntry>> {
    const existing = this.getEntry(eventId, entryId);
    if (!existing) return { ok: false, error: 'Enrolment not found', status: 404 };
    if (by === 'ENTRANT') {
      delete input.approved;
      delete input.paymentVerified;
    }
    const now = nowIso();
    const next: SignupEntry = { ...existing, ...input, updatedAt: now };
    // Switching between Paid and Pay at venue keeps the spot; only becoming confirmed sets the time.
    if (!isConfirmedPayment(next.paymentStatus)) {
      next.paidAt = null;
      next.utr = null; // a transaction ID only means something on a paid entry
    } else if (!isConfirmedPayment(existing.paymentStatus)) next.paidAt = now;

    const paymentChanged = next.paymentStatus !== existing.paymentStatus || next.utr !== existing.utr;
    if (by === 'ORGANIZER') {
      if (input.paymentVerified === true && next.paymentStatus === 'UNPAID') {
        return { ok: false, error: 'This enrolment is not marked as paid' };
      }
      // The organiser setting a payment status is the confirmation.
      if (input.paymentVerified === undefined && next.paymentStatus !== existing.paymentStatus) {
        next.paymentVerified = isConfirmedPayment(next.paymentStatus);
      }
    } else {
      if (paymentChanged) next.paymentVerified = next.paymentStatus === 'PAY_AT_VENUE' && existing.paymentVerified;
      // A guest's name, phone and DUPR ID are what the organiser approved.
      if (next.name !== existing.name || next.phone !== existing.phone || next.duprId !== existing.duprId) {
        next.approved = false;
        next.teamApproved = false;
      }
    }
    if (next.paymentStatus === 'UNPAID') next.paymentVerified = false;
    // Team approval is held on both partners.
    const mate = next.pairedWithId ? this.getEntry(eventId, next.pairedWithId) : undefined;
    if (mate && mate.teamApproved !== next.teamApproved) {
      const nextMate = { ...mate, teamApproved: next.teamApproved, updatedAt: now };
      this.entryMap(eventId).set(mate.id, nextMate);
      await this.saveEntry(nextMate);
    }
    if (this.findDuplicate(eventId, next.name, next.phone, entryId)) {
      return { ok: false, error: `${next.name} is already enrolled with this phone number`, status: 409 };
    }
    if (this.findDuprDuplicate(eventId, next.duprId, entryId)) {
      return { ok: false, error: `DUPR ID ${next.duprId} is already enrolled on this sheet`, status: 409 };
    }
    await this.saveEntry(next);
    this.entryMap(eventId).set(entryId, next);
    return { ok: true, value: next };
  }

  listSheets(): SignupSheet[] {
    return Array.from(this.sheets.values());
  }

  /** Every enrolment of this signed-in player, with its sheet and place in the list. */
  listUserEntries(userId: string): Array<{ sheet: SignupSheet; entry: SignupEntry & { waitlisted: boolean } }> {
    const out: Array<{ sheet: SignupSheet; entry: SignupEntry & { waitlisted: boolean } }> = [];
    for (const [eventId, map] of this.entries) {
      const sheet = this.sheets.get(eventId);
      if (!sheet || !Array.from(map.values()).some(e => e.userId === userId)) continue;
      const entry = this.listEntries(eventId).find(e => e.userId === userId);
      if (entry) out.push({ sheet, entry });
    }
    return out;
  }

  /** Sheets where this signed-in player is enrolled and a DUPR ID is required. */
  duprSheetsOfUser(userId: string): SignupSheet[] {
    const out: SignupSheet[] = [];
    for (const [eventId, map] of this.entries) {
      const sheet = this.sheets.get(eventId);
      if (sheet?.duprRequired && Array.from(map.values()).some(e => e.userId === userId)) out.push(sheet);
    }
    return out;
  }

  /** A player edited their profile: carry the new name, phone and DUPR ID onto their enrolments. */
  async updateUserEntries(
    userId: string,
    { name, phone, duprId }: { name: string; phone: string; duprId: string | null },
  ): Promise<void> {
    const writes: Array<Promise<unknown>> = [];
    for (const map of this.entries.values()) {
      for (const e of map.values()) {
        if (e.userId !== userId || (e.name === name && e.phone === phone && e.duprId === duprId)) continue;
        const next = { ...e, name, phone, duprId, updatedAt: nowIso() };
        map.set(e.id, next);
        writes.push(this.saveEntry(next));
      }
    }
    await Promise.all(writes);
  }

  /** Approve every enrolment still waiting for approval. Returns how many changed. */
  async approveAll(eventId: string): Promise<number> {
    const map = this.entryMap(eventId);
    const pending = Array.from(map.values()).filter(e => !e.approved);
    const now = nowIso();
    await Promise.all(pending.map(e => {
      const next = { ...e, approved: true, updatedAt: now };
      map.set(e.id, next);
      return this.saveEntry(next);
    }));
    return pending.length;
  }

  async removeEntry(eventId: string, entryId: string): Promise<boolean> {
    const map = this.entries.get(eventId);
    if (!map?.has(entryId)) return false;
    const writes = this.releaseMate(map, map.get(entryId)!);
    // Requests for someone who left are dropped: whoever asked is back to choosing.
    for (const other of map.values()) {
      if (other.partnerRequestId !== entryId) continue;
      const next = { ...other, partnerRequestId: null, partnerRequest: null, updatedAt: nowIso() };
      map.set(other.id, next);
      writes.push(this.saveEntry(next));
    }
    await Promise.all(writes);
    await this.db().execute('DELETE FROM signup_entries WHERE id = ?', [entryId]);
    map.delete(entryId);
    return true;
  }

  /**
   * Mirror the event's players onto the sheet: each player without an entry (matched by
   * player id, else by name) gets an organiser entry, Not paid. Organiser entries whose
   * player has left the event are removed. Signup entries are never touched.
   */
  async syncEventPlayers(eventId: string, players: Array<{ id: string; name: string }>): Promise<void> {
    if (!this.sheets.has(eventId)) return;
    const map = this.entryMap(eventId);
    const entries = Array.from(map.values());
    const playerIds = new Set(players.map(p => p.id));
    const writes: Array<Promise<unknown>> = [];

    for (const e of entries) {
      if (e.source === 'ORGANIZER' && (!e.playerId || !playerIds.has(e.playerId))) {
        writes.push(...this.releaseMate(map, e));
        map.delete(e.id);
        writes.push(this.db().execute('DELETE FROM signup_entries WHERE id = ?', [e.id]));
      }
    }

    // Players added in one pass get timestamps 1 ms apart, so they keep the event page's
    // order instead of tying and being sorted by their random ids.
    const base = Date.now();
    let added = 0;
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
      const byName = entries.find(e => map.has(e.id) && e.name.toLowerCase() === key);
      if (byName) {
        // The person enrolled through the link before the organiser added them: tie the row to
        // the event player, so a team made on the event page shows on the sheet too.
        const current = map.get(byName.id)!;
        if (!current.playerId) {
          const linked = { ...current, playerId: p.id, updatedAt: nowIso() };
          map.set(linked.id, linked);
          writes.push(this.saveEntry(linked));
        }
        continue;
      }
      const now = new Date(base + added++).toISOString();
      const entry: SignupEntry = {
        id: crypto.randomUUID(),
        eventId,
        name: p.name,
        phone: '',
        source: 'ORGANIZER',
        playerId: p.id,
        userId: null,
        paymentStatus: 'UNPAID',
        // Random, never handed out: nobody can edit this entry from the public page.
        editKeyHash: hashEditKey(crypto.randomBytes(24).toString('base64url')),
        paidAt: null,
        utr: null,
        duprId: null, // the event player's own DUPR ID is on the player record
        approved: true, // the organiser added them
        paymentVerified: false,
        partnerRequest: null,
        partnerRequestId: null,
        duprRating: null,
        pairedWithId: null,
        teamApproved: false,
        createdAt: now,
        updatedAt: now,
      };
      map.set(entry.id, entry); // before the write, so a concurrent sync does not add it twice
      entries.push(entry);
      writes.push(this.saveEntry(entry));
    }
    await Promise.all(writes);
  }

  // ---- Teams (fixed-partner events) ----

  /** Unpair `entry`'s partner, if any (the entry itself is being removed). */
  private releaseMate(map: Map<string, SignupEntry>, entry: SignupEntry): Array<Promise<unknown>> {
    const mate = entry.pairedWithId ? map.get(entry.pairedWithId) : undefined;
    if (!mate || mate.pairedWithId !== entry.id) return [];
    const next = { ...mate, pairedWithId: null, teamApproved: false, updatedAt: nowIso() };
    map.set(mate.id, next);
    return [this.saveEntry(next)];
  }

  private async savePair(map: Map<string, SignupEntry>, a: SignupEntry, b: SignupEntry | null, teamApproved: boolean): Promise<void> {
    const now = nowIso();
    const nextA = { ...a, pairedWithId: b?.id ?? null, teamApproved, updatedAt: now };
    map.set(a.id, nextA);
    const writes = [this.saveEntry(nextA)];
    if (b) {
      const nextB = { ...b, pairedWithId: a.id, teamApproved, updatedAt: now };
      map.set(b.id, nextB);
      writes.push(this.saveEntry(nextB));
    }
    await Promise.all(writes);
  }

  /**
   * Keep an organiser-added row on the sheet after its player leaves the event (their partner
   * withdrew): it becomes an ordinary enrolment, still approved, looking for a partner.
   */
  async keepOnSheet(eventId: string, entryId: string): Promise<void> {
    const e = this.getEntry(eventId, entryId);
    if (!e || e.source !== 'ORGANIZER') return;
    const next = { ...e, source: 'SIGNUP' as const, approved: true, updatedAt: nowIso() };
    this.entryMap(eventId).set(entryId, next);
    await this.saveEntry(next);
  }

  /** Tie enrolments to the event players they were added as. */
  async linkPlayers(eventId: string, links: Array<[string, string]>): Promise<void> {
    const map = this.entryMap(eventId);
    await Promise.all(links.map(([entryId, playerId]) => {
      const e = map.get(entryId);
      if (!e || e.playerId === playerId) return undefined;
      const next = { ...e, playerId, updatedAt: nowIso() };
      map.set(entryId, next);
      return this.saveEntry(next);
    }));
  }

  /** Pair two unpaired enrolments as a team, waiting for approval unless `approve`. */
  async pair(eventId: string, aId: string, bId: string, approve = false): Promise<Result<void>> {
    const map = this.entryMap(eventId);
    const a = map.get(aId);
    const b = map.get(bId);
    if (!a || !b) return { ok: false, error: 'Enrolment not found', status: 404 };
    if (a.id === b.id) return { ok: false, error: 'Pick two different players' };
    for (const e of [a, b]) {
      if (e.pairedWithId) return { ok: false, error: `${e.name} already has a partner — unpair them first`, status: 409 };
    }
    await this.savePair(map, a, b, approve);
    if (approve) await this.approveMembers(map, [a.id, b.id]);
    return { ok: true, value: undefined };
  }

  /** Split a team; both go back to looking for a partner. */
  async unpair(eventId: string, entryId: string): Promise<Result<void>> {
    const map = this.entryMap(eventId);
    const a = map.get(entryId);
    if (!a) return { ok: false, error: 'Enrolment not found', status: 404 };
    if (!a.pairedWithId) return { ok: false, error: `${a.name} has no partner`, status: 409 };
    const b = map.get(a.pairedWithId);
    await this.savePair(map, a, null, false);
    if (b) await this.savePair(map, b, null, false);
    return { ok: true, value: undefined };
  }

  /** Approve (or withdraw approval of) a team. Approving a team also approves both players. */
  async setTeamApproved(eventId: string, entryId: string, approved: boolean): Promise<Result<void>> {
    const map = this.entryMap(eventId);
    const a = map.get(entryId);
    if (!a) return { ok: false, error: 'Enrolment not found', status: 404 };
    const b = a.pairedWithId ? map.get(a.pairedWithId) : undefined;
    if (!b) return { ok: false, error: `${a.name} has no partner`, status: 409 };
    await this.savePair(map, a, b, approved);
    if (approved) await this.approveMembers(map, [a.id, b.id]);
    return { ok: true, value: undefined };
  }

  private async approveMembers(map: Map<string, SignupEntry>, ids: string[]): Promise<void> {
    await Promise.all(ids.map(id => {
      const e = map.get(id);
      if (!e || e.approved) return undefined;
      const next = { ...e, approved: true, updatedAt: nowIso() };
      map.set(id, next);
      return this.saveEntry(next);
    }));
  }

  /**
   * Mirror teams made on the event page: entries tied to the two players are paired and
   * approved (the organiser made the team). Pairs made only on the sheet are left alone.
   */
  async syncEventTeams(eventId: string, teams: Array<[string, string]>): Promise<void> {
    if (!this.sheets.has(eventId)) return;
    const map = this.entryMap(eventId);
    for (const [pa, pb] of teams) {
      const a = Array.from(map.values()).find(e => e.playerId === pa);
      const b = Array.from(map.values()).find(e => e.playerId === pb);
      if (!a || !b) continue;
      if (a.pairedWithId === b.id && b.pairedWithId === a.id && a.teamApproved && b.teamApproved
        && a.approved && b.approved) continue;
      for (const e of [a, b]) {
        const current = map.get(e.id)!;
        const mate = current.pairedWithId && current.pairedWithId !== (e === a ? b.id : a.id)
          ? map.get(current.pairedWithId) : undefined;
        if (mate) await this.savePair(map, mate, null, false);
      }
      await this.savePair(map, map.get(a.id)!, map.get(b.id)!, true);
      await this.approveMembers(map, [a.id, b.id]);
    }
  }

  /** True when `editKey` is the key issued for this entry. */
  canEdit(entry: SignupEntry, editKey: string | undefined): boolean {
    if (!editKey) return false;
    const a = Buffer.from(hashEditKey(editKey));
    const b = Buffer.from(entry.editKeyHash);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** Test helper. */
  reset(): void {
    this.sheets.clear();
    this.sheetsByToken.clear();
    this.entries.clear();
  }
}
