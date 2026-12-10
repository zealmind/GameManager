import type { createClient } from '@libsql/client';
import type { PlayerProfile, ProfileInput } from '../models/PlayerProfile';
import { normalizeDuprId } from '../utils/dupr';

type Client = ReturnType<typeof createClient>;

/** Player profiles (one per sign-in account), kept in memory and written through to the database. */
export class PlayerProfileStore {
  private static instance: PlayerProfileStore;
  private client: Client | null = null;
  private profiles = new Map<string, PlayerProfile>(); // userId -> profile
  /** Called after every save; the Database uses it to keep the account's player in step. */
  onSaved: ((profile: PlayerProfile) => Promise<void>) | null = null;

  static getInstance(): PlayerProfileStore {
    if (!PlayerProfileStore.instance) PlayerProfileStore.instance = new PlayerProfileStore();
    return PlayerProfileStore.instance;
  }

  async init(client: Client): Promise<void> {
    this.client = client;
    await client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS player_profiles (
        user_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        dupr_id TEXT,
        email TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    this.profiles.clear();
    const rows = await client.execute('SELECT * FROM player_profiles');
    const duprFixes: PlayerProfile[] = [];
    for (const r of rows.rows as any[]) {
      const profile: PlayerProfile = {
        userId: r.user_id,
        name: r.name,
        phone: r.phone || '',
        duprId: normalizeDuprId(r.dupr_id),
        email: r.email || '',
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
      // Profiles saved before DUPR IDs were upper-cased: store the normalized form.
      if (profile.duprId && profile.duprId !== r.dupr_id) duprFixes.push(profile);
      this.profiles.set(r.user_id, profile);
    }
    for (const p of duprFixes) await this.write(p);
  }

  get(userId: string): PlayerProfile | undefined {
    return this.profiles.get(userId);
  }

  /** Another account's profile already using this DUPR ID (compared uppercased), if any. */
  findOtherByDuprId(duprId: string, userId: string): PlayerProfile | undefined {
    const key = normalizeDuprId(duprId);
    if (!key) return undefined;
    for (const p of this.profiles.values()) {
      if (p.userId !== userId && p.duprId === key) return p;
    }
    return undefined;
  }

  async save(userId: string, email: string, input: ProfileInput): Promise<PlayerProfile> {
    if (!this.client) throw new Error('PlayerProfileStore not initialised');
    const now = new Date().toISOString();
    const existing = this.profiles.get(userId);
    const profile: PlayerProfile = {
      userId,
      ...input,
      duprId: normalizeDuprId(input.duprId),
      email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.write(profile);
    this.profiles.set(userId, profile);
    if (this.onSaved) await this.onSaved(profile);
    return profile;
  }

  private async write(profile: PlayerProfile): Promise<void> {
    if (!this.client) throw new Error('PlayerProfileStore not initialised');
    await this.client.execute(
      `INSERT INTO player_profiles (user_id, name, phone, dupr_id, email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         name = excluded.name,
         phone = excluded.phone,
         dupr_id = excluded.dupr_id,
         email = excluded.email,
         updated_at = excluded.updated_at`,
      [profile.userId, profile.name, profile.phone, profile.duprId, profile.email, profile.createdAt, profile.updatedAt],
    );
  }

  /** Test helper. */
  reset(): void {
    this.profiles.clear();
  }
}
