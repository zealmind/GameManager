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
      'ALTER TABLE signup_sheets ADD COLUMN end_time TEXT',
      'ALTER TABLE signup_sheets ADD COLUMN venue TEXT',
      'ALTER TABLE signup_sheets ADD COLUMN city TEXT',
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
        // 'PAY_AT_VENUE' from before the two-status model counts as not paid.
        paymentStatus: (SIGNUP_PAYMENT_STATUSES.includes(r.payment_status) ? r.payment_status : 'UNPAID') as SignupPaymentStatus,
        editKeyHash: r.edit_key_hash,
        paidAt: isConfirmedPayment(r.payment_status) ? (r.paid_at || r.created_at) : null,
        utr: r.utr || null,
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
         payment_info, payment_qr, capacity, is_open, created_at, updated_at, end_time, venue, city)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         city = excluded.city`,
      [s.eventId, s.token, s.title, s.date, s.time, s.format, s.details, s.fee,
        s.paymentInfo, s.paymentQr, s.capacity, s.open ? 1 : 0, s.createdAt, s.updatedAt, s.endTime, s.venue, s.city],
    );
  }

  private async saveEntry(e: SignupEntry): Promise<void> {
    await this.db().execute(
      `INSERT INTO signup_entries (id, event_id, name, phone, payment_status, edit_key_hash, created_at, updated_at, paid_at, source, player_id, utr)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         phone = excluded.phone,
         payment_status = excluded.payment_status,
         updated_at = excluded.updated_at,
         paid_at = excluded.paid_at,
         player_id = excluded.player_id,
         utr = excluded.utr`,
      [e.id, e.eventId, e.name, e.phone, e.paymentStatus, e.editKeyHash, e.createdAt, e.updatedAt, e.paidAt,
        e.source, e.playerId, e.utr],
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

  private findDuplicate(eventId: string, name: string, phone: string, excludeId?: string): SignupEntry | undefined {
    const key = name.toLowerCase();
    return Array.from(this.entryMap(eventId).values()).find(e =>
      e.id !== excludeId && e.phone === phone && e.name.toLowerCase() === key);
  }

  /** Add an enrolment. Returns the entry and the one-time edit key for the enrolling device. */
  async addEntry(eventId: string, input: Required<EntryInput>): Promise<Result<{ entry: SignupEntry; editKey: string }>> {
    const map = this.entryMap(eventId);
    if (map.size >= SIGNUP_LIMITS.maxEntries) {
      return { ok: false, error: 'This signup sheet is full' };
    }
    if (this.findDuplicate(eventId, input.name, input.phone)) {
      return { ok: false, error: `${input.name} is already enrolled with this phone number`, status: 409 };
    }
    // The organiser already added this person on the event page: the signup takes over
    // that row (keeping a Paid mark the organiser set and its place in the paid order).
    const nameKey = input.name.toLowerCase();
    const organizerRow = Array.from(map.values()).find(e => e.source === 'ORGANIZER' && e.name.toLowerCase() === nameKey);
    const editKey = crypto.randomBytes(24).toString('base64url');
    const now = nowIso();
    const entry: SignupEntry = {
      id: crypto.randomUUID(),
      eventId,
      name: input.name,
      phone: input.phone,
      source: 'SIGNUP',
      playerId: null,
      paymentStatus: input.paymentStatus,
      editKeyHash: hashEditKey(editKey),
      paidAt: isConfirmedPayment(input.paymentStatus) ? now : null,
      utr: isConfirmedPayment(input.paymentStatus) ? (input.utr ?? null) : null,
      createdAt: now,
      updatedAt: now,
    };
    if (organizerRow) {
      entry.playerId = organizerRow.playerId;
      entry.createdAt = organizerRow.createdAt;
      if (isConfirmedPayment(organizerRow.paymentStatus) && !isConfirmedPayment(entry.paymentStatus)) {
        entry.paymentStatus = organizerRow.paymentStatus;
        entry.paidAt = organizerRow.paidAt;
      } else if (isConfirmedPayment(organizerRow.paymentStatus)) {
        entry.paidAt = organizerRow.paidAt;
      }
      map.delete(organizerRow.id);
      await this.db().execute('DELETE FROM signup_entries WHERE id = ?', [organizerRow.id]);
    }
    await this.saveEntry(entry);
    map.set(entry.id, entry);
    return { ok: true, value: { entry, editKey } };
  }

  async updateEntry(eventId: string, entryId: string, input: EntryInput): Promise<Result<SignupEntry>> {
    const existing = this.getEntry(eventId, entryId);
    if (!existing) return { ok: false, error: 'Enrolment not found', status: 404 };
    const now = nowIso();
    const next: SignupEntry = { ...existing, ...input, updatedAt: now };
    // Switching between Paid and Pay at venue keeps the spot; only becoming confirmed sets the time.
    if (!isConfirmedPayment(next.paymentStatus)) {
      next.paidAt = null;
      next.utr = null; // a transaction ID only means something on a paid entry
    } else if (!isConfirmedPayment(existing.paymentStatus)) next.paidAt = now;
    if (this.findDuplicate(eventId, next.name, next.phone, entryId)) {
      return { ok: false, error: `${next.name} is already enrolled with this phone number`, status: 409 };
    }
    await this.saveEntry(next);
    this.entryMap(eventId).set(entryId, next);
    return { ok: true, value: next };
  }

  async removeEntry(eventId: string, entryId: string): Promise<boolean> {
    const map = this.entries.get(eventId);
    if (!map?.has(entryId)) return false;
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
      if (entries.some(e => map.has(e.id) && e.name.toLowerCase() === key)) continue;
      const now = new Date(base + added++).toISOString();
      const entry: SignupEntry = {
        id: crypto.randomUUID(),
        eventId,
        name: p.name,
        phone: '',
        source: 'ORGANIZER',
        playerId: p.id,
        paymentStatus: 'UNPAID',
        // Random, never handed out: nobody can edit this entry from the public page.
        editKeyHash: hashEditKey(crypto.randomBytes(24).toString('base64url')),
        paidAt: null,
        utr: null,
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
