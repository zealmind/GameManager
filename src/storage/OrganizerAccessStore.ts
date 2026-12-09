import type { createClient } from '@libsql/client';

type Client = ReturnType<typeof createClient>;

/** NONE = never asked. PENDING = waiting for a super user. REJECTED also covers revoked access. */
export type OrganizerStatus = 'NONE' | 'PENDING' | 'APPROVED' | 'REJECTED';

export interface OrganizerAccess {
  userId: string;
  status: Exclude<OrganizerStatus, 'NONE'>;
  requestedAt: string;
  decidedAt: string | null;
  /** "Name <email>" of the super user who decided, or a note for automatic grants. */
  decidedBy: string | null;
  /** Reason given when rejecting or revoking; shown to the player. */
  note: string | null;
}

/**
 * Who may create events. Every account can play; organising needs a super user's
 * approval. Kept in memory and written through to the database.
 */
export class OrganizerAccessStore {
  private static instance: OrganizerAccessStore;
  private client: Client | null = null;
  private access = new Map<string, OrganizerAccess>();

  static getInstance(): OrganizerAccessStore {
    if (!OrganizerAccessStore.instance) OrganizerAccessStore.instance = new OrganizerAccessStore();
    return OrganizerAccessStore.instance;
  }

  /**
   * `existingOrganizerIds`: owners of events created before approval was needed. They
   * are approved automatically, once; a later rejection or revoke is kept.
   */
  async init(client: Client, existingOrganizerIds: Iterable<string>): Promise<void> {
    this.client = client;
    await client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS organizer_access (
        user_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT,
        note TEXT
      );
    `);
    this.access.clear();
    const rows = await client.execute('SELECT * FROM organizer_access');
    for (const r of rows.rows as any[]) {
      if (!['PENDING', 'APPROVED', 'REJECTED'].includes(r.status)) continue;
      this.access.set(r.user_id, {
        userId: r.user_id,
        status: r.status,
        requestedAt: r.requested_at,
        decidedAt: r.decided_at || null,
        decidedBy: r.decided_by || null,
        note: r.note || null,
      });
    }
    const now = new Date().toISOString();
    for (const userId of new Set(existingOrganizerIds)) {
      if (!userId || this.access.has(userId)) continue;
      await this.save({
        userId, status: 'APPROVED', requestedAt: now, decidedAt: now,
        decidedBy: 'Automatic: already organising events', note: null,
      });
    }
  }

  private async save(a: OrganizerAccess): Promise<void> {
    if (!this.client) throw new Error('OrganizerAccessStore not initialised');
    await this.client.execute(
      `INSERT INTO organizer_access (user_id, status, requested_at, decided_at, decided_by, note)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         status = excluded.status,
         requested_at = excluded.requested_at,
         decided_at = excluded.decided_at,
         decided_by = excluded.decided_by,
         note = excluded.note`,
      [a.userId, a.status, a.requestedAt, a.decidedAt, a.decidedBy, a.note],
    );
    this.access.set(a.userId, a);
  }

  get(userId: string): OrganizerAccess | undefined {
    return this.access.get(userId);
  }

  status(userId: string): OrganizerStatus {
    return this.access.get(userId)?.status ?? 'NONE';
  }

  list(): OrganizerAccess[] {
    return Array.from(this.access.values());
  }

  /** Ask for organiser access (again, after a rejection). */
  async request(userId: string): Promise<OrganizerAccess> {
    const a: OrganizerAccess = {
      userId, status: 'PENDING', requestedAt: new Date().toISOString(), decidedAt: null, decidedBy: null, note: null,
    };
    await this.save(a);
    return a;
  }

  /** A super user approves, rejects or revokes (REJECTED). */
  async decide(userId: string, status: 'APPROVED' | 'REJECTED', by: string, note: string | null): Promise<OrganizerAccess> {
    const existing = this.access.get(userId);
    const now = new Date().toISOString();
    const a: OrganizerAccess = {
      userId,
      status,
      requestedAt: existing?.requestedAt ?? now,
      decidedAt: now,
      decidedBy: by,
      note: status === 'REJECTED' ? note : null,
    };
    await this.save(a);
    return a;
  }

  /** Test helper. */
  reset(): void {
    this.access.clear();
  }
}
