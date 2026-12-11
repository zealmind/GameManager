import { createClient } from "@libsql/client";
import { Player } from '../models/Player';
import { Event, teamKey, type EventFormat } from '../models/Event';
import type { EventPlayerRegistration } from '../models/EventPlayerRegistration';
import { KNOCKOUT_STAGES, type Game } from '../models/Game';
import crypto from 'node:crypto';
import { SignupStore } from './SignupStore';
import { PlayerProfileStore } from './PlayerProfileStore';
import { OrganizerAccessStore } from './OrganizerAccessStore';
import { normalizeDuprId } from '../utils/dupr';
import { emailKey, phoneKey } from '../utils/contact';

type ShareAccess = { token: string; permission: 'viewer' | 'moderator'; invitedBy: string; createdAt: string };

export class Database {
  private static instance: Database;
  private players: Map<string, Player>;
  private events: Map<string, Event>;
  private eventRegistrations: Map<string, EventPlayerRegistration>;
  public client: ReturnType<typeof createClient>;

  private constructor() {
    this.players = new Map<string, Player>();
    this.events = new Map<string, Event>();
    this.eventRegistrations = new Map<string, EventPlayerRegistration>();

    const dbUrl = process.env.TURSO_DATABASE_URL;
    if (!dbUrl && process.env.NODE_ENV !== 'test') {
      throw new Error('TURSO_DATABASE_URL is required');
    }
    this.client = createClient({
      url: dbUrl || 'libsql://test',
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
  }

  static getInstance(): Database {
    if (!Database.instance) {
      Database.instance = new Database();
    }
    return Database.instance;
  }

  async init(): Promise<void> {
    await this.client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT,
        provider TEXT NOT NULL DEFAULT 'local',
        provider_id TEXT,
        avatar_url TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        nick_name TEXT,
        owner_id TEXT,
        dupr_id TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        courts INTEGER NOT NULL,
        totalGamesToPlay INTEGER NOT NULL,
        startedAt TEXT,
        endedAt TEXT,
        createdAt TEXT,
        owner_id TEXT
      );
      CREATE TABLE IF NOT EXISTS registrations (
        eventId TEXT NOT NULL,
        playerId TEXT NOT NULL,
        gamesPlayedCount INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'WAITING',
        targetGames INTEGER NOT NULL DEFAULT 6,
        partners TEXT NOT NULL DEFAULT '[]',
        priority INTEGER NOT NULL DEFAULT 10,
        nick_name TEXT,
        PRIMARY KEY (eventId, playerId)
      );
      CREATE TABLE IF NOT EXISTS games (
        id TEXT PRIMARY KEY,
        eventId TEXT NOT NULL,
        gameNumber INTEGER NOT NULL DEFAULT 0,
        courtId INTEGER NOT NULL,
        players TEXT NOT NULL,
        scores TEXT,
        createdAt TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,
        started INTEGER NOT NULL DEFAULT 0,
        startedAt TEXT,
        completedAt TEXT,
        in_history INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS shared_access (
        token TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        permission TEXT NOT NULL,
        invited_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    await this.migrateAddDuprId();
    await this.migrateAddPlayerAccount();
    await this.migrateAddRegistrationNickName();
    await this.migrateAddEventFormat();
    await this.migrateAddFixedPartnerId();
    await this.migrateAddConsecutiveGamesPlayed();
    await this.migrateAddEventCreatedAt();
    await this.migrateAddKingOfCourts();
    await this.migrateAddEventCity();
    await this.migrateAddUserActivity();
    await this.load();
    await SignupStore.getInstance().init(this.client);
    const profiles = PlayerProfileStore.getInstance();
    await profiles.init(this.client);
    // Every profile change flows to the account's player.
    profiles.onSaved = profile => this.syncAccountPlayer(profile.userId, profile).then(() => undefined);
    await this.backfillAccountPlayers();
    await OrganizerAccessStore.getInstance().init(
      this.client,
      this.getAllEvents().map((e: any) => e.ownerId as string),
    );
  }

  /** King of the Courts: ladder state on events, round + winner on games. */
  private async migrateAddKingOfCourts(): Promise<void> {
    const stmts = [
      'ALTER TABLE events ADD COLUMN koc_state TEXT',
      'ALTER TABLE games ADD COLUMN round_number INTEGER',
      'ALTER TABLE games ADD COLUMN winner_team INTEGER',
      'ALTER TABLE games ADD COLUMN forfeit TEXT',
      'ALTER TABLE events ADD COLUMN knockout_state TEXT',
    ];
    for (const sql of stmts) {
      try {
        await this.client.execute(sql);
      } catch {
        // column already exists
      }
    }
  }

  /** Login / visit tracking for the super user account statistics. */
  private async migrateAddUserActivity(): Promise<void> {
    await this.client.execute(`
      CREATE TABLE IF NOT EXISTS user_access_log (
        user_id TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        method TEXT
      )`);
    await this.client.execute(
      'CREATE INDEX IF NOT EXISTS idx_user_access_log_user ON user_access_log (user_id, at)'
    );
    try {
      await this.client.execute('ALTER TABLE users ADD COLUMN last_seen_at TEXT');
    } catch {
      // column already exists
    }
  }

  /** userId -> epoch ms of the last last_seen_at write, to avoid a DB write per request. */
  private lastSeenWrites = new Map<string, number>();
  private static readonly SEEN_WRITE_INTERVAL_MS = 60_000;
  /** A gap longer than this between requests starts a new "visit". */
  static readonly VISIT_GAP_MS = 30 * 60_000;

  /** Record a successful sign-in (password, Google, GitHub, registration). */
  async recordLogin(userId: string, method: string): Promise<void> {
    const now = new Date();
    this.lastSeenWrites.set(userId, now.getTime());
    await this.batch([
      {
        sql: 'INSERT INTO user_access_log (user_id, at, kind, method) VALUES (?, ?, ?, ?)',
        args: [userId, now.toISOString(), 'login', method]
      },
      { sql: 'UPDATE users SET last_seen_at = ? WHERE id = ?', args: [now.toISOString(), userId] }
    ]);
  }

  /**
   * Note that the user made an authenticated request. Cheap: writes at most once a minute per user,
   * and logs a new "visit" when the user returns after VISIT_GAP_MS of inactivity.
   */
  noteUserActivity(userId: string, lastSeenAt: string | null | undefined): void {
    const now = Date.now();
    const parsed = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
    const prev = this.lastSeenWrites.get(userId) ?? (Number.isNaN(parsed) ? 0 : parsed);
    if (now - prev < Database.SEEN_WRITE_INTERVAL_MS) return;
    this.lastSeenWrites.set(userId, now);
    const iso = new Date(now).toISOString();
    const stmts: Array<{ sql: string; args?: any[] }> = [
      { sql: 'UPDATE users SET last_seen_at = ? WHERE id = ?', args: [iso, userId] }
    ];
    if (now - prev >= Database.VISIT_GAP_MS) {
      stmts.push({
        sql: 'INSERT INTO user_access_log (user_id, at, kind, method) VALUES (?, ?, ?, ?)',
        args: [userId, iso, 'visit', null]
      });
    }
    this.batch(stmts).catch(err => console.error('[activity] failed to record', err));
  }

  async getUserAccessLog(userId: string): Promise<Array<{ at: string; kind: string; method: string | null }>> {
    const result = await this.client.execute(
      'SELECT at, kind, method FROM user_access_log WHERE user_id = ? ORDER BY at',
      [userId]
    );
    return result.rows.map((r: any) => ({ at: r.at, kind: r.kind, method: r.method ?? null }));
  }

  /** City where the event was played (leaderboard filter). */
  private async migrateAddEventCity(): Promise<void> {
    for (const sql of [
      'ALTER TABLE events ADD COLUMN city TEXT',
      'ALTER TABLE events ADD COLUMN source TEXT',
      'ALTER TABLE events ADD COLUMN leaderboard_review TEXT',
    ]) {
      try {
        await this.client.execute(sql);
      } catch {
        // column already exists
      }
    }
  }

  /** Add dupr_id to existing players tables that predate the column. */
  private async migrateAddDuprId(): Promise<void> {
    try {
      await this.client.execute('ALTER TABLE players ADD COLUMN dupr_id TEXT');
    } catch {
      // column already exists
    }
  }

  /** Players tied to sign-in accounts (user_id), plus contact details used to match them. */
  private async migrateAddPlayerAccount(): Promise<void> {
    for (const sql of [
      'ALTER TABLE players ADD COLUMN user_id TEXT',
      'ALTER TABLE players ADD COLUMN phone TEXT',
      'ALTER TABLE players ADD COLUMN email TEXT',
    ]) {
      try {
        await this.client.execute(sql);
      } catch {
        // column already exists
      }
    }
    await this.client.execute('CREATE INDEX IF NOT EXISTS idx_players_user ON players (user_id)');
  }

  /** Add nick_name to existing registrations tables (per-event, not on shared players). */
  private async migrateAddRegistrationNickName(): Promise<void> {
    try {
      await this.client.execute('ALTER TABLE registrations ADD COLUMN nick_name TEXT');
    } catch {
      // column already exists
    }
  }

  private async migrateAddEventFormat(): Promise<void> {
    try {
      await this.client.execute("ALTER TABLE events ADD COLUMN format TEXT NOT NULL DEFAULT 'ROTATING_DOUBLES'");
    } catch {
      // column already exists
    }
  }

  private async migrateAddFixedPartnerId(): Promise<void> {
    try {
      await this.client.execute('ALTER TABLE registrations ADD COLUMN fixed_partner_id TEXT');
    } catch {
      // column already exists
    }
  }

  private async migrateAddConsecutiveGamesPlayed(): Promise<void> {
    const stmts = [
      'ALTER TABLE registrations ADD COLUMN consecutive_games_played INTEGER NOT NULL DEFAULT 0',
      // Rotating doubles late forfeits.
      'ALTER TABLE registrations ADD COLUMN forfeited_games INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE registrations ADD COLUMN skip_allotments INTEGER NOT NULL DEFAULT 0',
    ];
    for (const sql of stmts) {
      try {
        await this.client.execute(sql);
      } catch {
        // column already exists
      }
    }
  }

  private async migrateAddEventCreatedAt(): Promise<void> {
    try {
      await this.client.execute('ALTER TABLE events ADD COLUMN createdAt TEXT');
    } catch {
      // column already exists
    }
    try {
      await this.client.execute(
        `UPDATE events SET createdAt = COALESCE(createdAt, startedAt, endedAt)
         WHERE createdAt IS NULL OR createdAt = ''`
      );
    } catch {
      // ignore backfill failures on empty/new databases
    }
  }

  private syncRegistrationIndex(event?: Event): void {
    if (event) {
      for (const key of Array.from(this.eventRegistrations.keys())) {
        if (key.startsWith(`${event.id}_`)) this.eventRegistrations.delete(key);
      }
      for (const reg of event.registrations.values()) {
        this.eventRegistrations.set(`${reg.eventId}_${reg.playerId}`, reg);
      }
      return;
    }
    this.eventRegistrations.clear();
    for (const e of this.events.values()) {
      for (const reg of e.registrations.values()) {
        this.eventRegistrations.set(`${reg.eventId}_${reg.playerId}`, reg);
      }
    }
  }

  private async batch(stmts: Array<{ sql: string; args?: any[] }>): Promise<void> {
    if (stmts.length === 0) return;
    if (typeof (this.client as any).batch === 'function') {
      await (this.client as any).batch(
        stmts.map(s => ({ sql: s.sql, args: s.args ?? [] })),
        'write'
      );
    } else {
      for (const s of stmts) {
        await this.client.execute(s.sql, s.args ?? []);
      }
    }
  }

  private playerUpsertStmt(player: Player): { sql: string; args: any[] } {
    return {
      sql: `INSERT INTO players (id, name, nick_name, owner_id, dupr_id, user_id, phone, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              nick_name = NULL,
              owner_id = excluded.owner_id,
              dupr_id = excluded.dupr_id,
              user_id = excluded.user_id,
              phone = excluded.phone,
              email = excluded.email`,
      args: [
        player.id,
        player.name,
        null,
        player.ownerId ?? null,
        player.duprId ?? null,
        player.userId ?? null,
        player.phone ?? null,
        player.email ?? null,
      ],
    };
  }

  private registrationUpsertStmt(r: EventPlayerRegistration): { sql: string; args: any[] } {
    return {
      sql: `INSERT INTO registrations (eventId, playerId, gamesPlayedCount, status, targetGames, partners, priority, nick_name, fixed_partner_id, consecutive_games_played, forfeited_games, skip_allotments)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(eventId, playerId) DO UPDATE SET
              forfeited_games = excluded.forfeited_games,
              skip_allotments = excluded.skip_allotments,
              gamesPlayedCount = excluded.gamesPlayedCount,
              status = excluded.status,
              targetGames = excluded.targetGames,
              partners = excluded.partners,
              priority = excluded.priority,
              nick_name = excluded.nick_name,
              fixed_partner_id = excluded.fixed_partner_id,
              consecutive_games_played = excluded.consecutive_games_played`,
      args: [
        r.eventId,
        r.playerId,
        r.gamesPlayedCount,
        r.status,
        r.targetGames,
        JSON.stringify(r.partners || []),
        r.priority ?? 10,
        r.nickName ?? null,
        r.fixedPartnerId ?? null,
        r.consecutiveGamesPlayed ?? 0,
        r.forfeitedGames ?? 0,
        r.skipAllotments ?? 0,
      ],
    };
  }

  private gameUpsertStmt(g: Game, inHistory: boolean): { sql: string; args: any[] } {
    return {
      sql: `INSERT INTO games (
              id, eventId, gameNumber, courtId, players, scores, createdAt,
              completed, started, startedAt, completedAt, in_history, round_number, winner_team, forfeit
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              eventId = excluded.eventId,
              gameNumber = excluded.gameNumber,
              courtId = excluded.courtId,
              players = excluded.players,
              scores = excluded.scores,
              createdAt = excluded.createdAt,
              completed = excluded.completed,
              started = excluded.started,
              startedAt = excluded.startedAt,
              completedAt = excluded.completedAt,
              in_history = excluded.in_history,
              round_number = excluded.round_number,
              winner_team = excluded.winner_team,
              forfeit = excluded.forfeit`,
      args: [
        g.id,
        g.eventId,
        g.gameNumber ?? 0,
        g.courtId,
        JSON.stringify({
          ...g.players,
          ...(g.allotmentWarning ? { allotmentWarning: g.allotmentWarning } : {}),
          ...(g.awaySides?.length ? { awaySides: g.awaySides } : {}),
          ...(g.awayPlayerIds?.length ? { awayPlayerIds: g.awayPlayerIds } : {}),
          ...(g.knockoutStage ? { knockoutStage: g.knockoutStage } : {}),
        }),
        g.scores != null ? JSON.stringify(g.scores) : null,
        g.createdAt instanceof Date ? g.createdAt.toISOString() : g.createdAt,
        g.completed ? 1 : 0,
        g.started ? 1 : 0,
        g.startedAt ? (g.startedAt instanceof Date ? g.startedAt.toISOString() : g.startedAt) : null,
        g.completedAt ? (g.completedAt instanceof Date ? g.completedAt.toISOString() : g.completedAt) : null,
        inHistory ? 1 : 0,
        g.roundNumber ?? null,
        g.winnerTeam ?? null,
        g.forfeit ?? null,
      ],
    };
  }

  /** Persist a single player row. */
  async savePlayer(player: Player): Promise<void> {
    const stmt = this.playerUpsertStmt(player);
    await this.client.execute(stmt.sql, stmt.args);
  }

  /**
   * Targeted write: update only the scores column of one game row.
   * Use this instead of persistEvent() when only a score changed.
   */
  async persistGameScore(gameId: string, scores: [number, number] | undefined): Promise<void> {
    await this.client.execute(
      'UPDATE games SET scores = ? WHERE id = ?',
      [scores != null ? JSON.stringify(scores) : null, gameId]
    );
  }

  /**
   * Targeted write: update all mutable state columns of one game row
   * (scores, completed, started, startedAt, completedAt, in_history).
   * Use this instead of persistEvent() when a game starts or ends.
   */
  async persistGameState(game: Game, inHistory: boolean): Promise<void> {
    await this.client.execute(
      `UPDATE games SET
        gameNumber  = ?,
        scores      = ?,
        completed   = ?,
        started     = ?,
        startedAt   = ?,
        completedAt = ?,
        in_history  = ?
       WHERE id = ?`,
      [
        game.gameNumber ?? 0,
        game.scores != null ? JSON.stringify(game.scores) : null,
        game.completed ? 1 : 0,
        game.started ? 1 : 0,
        game.startedAt ? (game.startedAt instanceof Date ? game.startedAt.toISOString() : game.startedAt) : null,
        game.completedAt ? (game.completedAt instanceof Date ? game.completedAt.toISOString() : game.completedAt) : null,
        inHistory ? 1 : 0,
        game.id,
      ]
    );
  }

  /**
   * Targeted write: upsert only specific registration rows by playerId.
   * Use this instead of persistEvent() when only player statuses changed.
   */
  async persistRegistrations(eventId: string, playerIds: string[]): Promise<void> {
    const event = this.events.get(eventId);
    if (!event) return;
    const stmts = playerIds
      .map(pid => event.registrations.get(pid))
      .filter((r): r is EventPlayerRegistration => r !== undefined)
      .map(r => this.registrationUpsertStmt(r));
    if (stmts.length > 0) await this.batch(stmts);
  }

  /**
   * Targeted write: insert a brand-new game row (allot / schedule).
   * Use this instead of persistEvent() when a single new game is created.
   */
  async persistNewGame(game: Game, inHistory: boolean): Promise<void> {
    const stmt = this.gameUpsertStmt(game, inHistory);
    await this.client.execute(stmt.sql, stmt.args);
  }

  /**
   * Persist one event and its related rows only (registrations, games, shares),
   * plus any players attached to the event.
   * Other events are left untouched for better concurrency.
   */
  async persistEvent(eventId: string): Promise<void> {
    const event = this.events.get(eventId);
    if (!event) throw new Error('Event not found');
    this.syncRegistrationIndex(event);

    const stmts: Array<{ sql: string; args?: any[] }> = [];

    for (const player of event.players.values()) {
      stmts.push(this.playerUpsertStmt(player));
    }

    stmts.push({
      sql: `INSERT INTO events (id, name, courts, totalGamesToPlay, startedAt, endedAt, owner_id, format, createdAt, koc_state, city, source, leaderboard_review, knockout_state)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              knockout_state = excluded.knockout_state,
              name = excluded.name,
              city = excluded.city,
              source = excluded.source,
              leaderboard_review = excluded.leaderboard_review,
              courts = excluded.courts,
              totalGamesToPlay = excluded.totalGamesToPlay,
              startedAt = excluded.startedAt,
              endedAt = excluded.endedAt,
              owner_id = excluded.owner_id,
              format = excluded.format,
              createdAt = excluded.createdAt,
              koc_state = excluded.koc_state`,
      args: [
        event.id,
        event.name,
        event.courts,
        event.totalGamesToPlay,
        event.startedAt ? event.startedAt.toISOString() : null,
        event.endedAt ? event.endedAt.toISOString() : null,
        (event as any).ownerId || null,
        event.format || 'ROTATING_DOUBLES',
        event.createdAt ? event.createdAt.toISOString() : new Date().toISOString(),
        event.koc ? JSON.stringify(event.koc) : null,
        event.city ?? null,
        event.source ?? null,
        event.leaderboardReview ? JSON.stringify(event.leaderboardReview) : null,
        event.knockout ? JSON.stringify(event.knockout) : null,
      ],
    });

    const regPlayerIds = Array.from(event.registrations.keys());
    if (regPlayerIds.length === 0) {
      stmts.push({ sql: 'DELETE FROM registrations WHERE eventId = ?', args: [event.id] });
    } else {
      stmts.push({
        sql: `DELETE FROM registrations WHERE eventId = ? AND playerId NOT IN (${regPlayerIds.map(() => '?').join(',')})`,
        args: [event.id, ...regPlayerIds],
      });
    }
    for (const reg of event.registrations.values()) {
      stmts.push(this.registrationUpsertStmt(reg));
    }

    const gamesById = new Map<string, { game: Game; inHistory: boolean }>();
    for (const g of event.games) {
      gamesById.set(g.id, { game: g, inHistory: !!g.completed });
    }
    for (const g of event.gameHistory) {
      gamesById.set(g.id, { game: g, inHistory: true });
    }
    const gameIds = Array.from(gamesById.keys());
    if (gameIds.length === 0) {
      stmts.push({ sql: 'DELETE FROM games WHERE eventId = ?', args: [event.id] });
    } else {
      stmts.push({
        sql: `DELETE FROM games WHERE eventId = ? AND id NOT IN (${gameIds.map(() => '?').join(',')})`,
        args: [event.id, ...gameIds],
      });
    }
    for (const { game, inHistory } of gamesById.values()) {
      stmts.push(this.gameUpsertStmt(game, inHistory));
    }

    const tokens = (event.sharedAccess || []).map(a => a.token);
    if (tokens.length === 0) {
      stmts.push({ sql: 'DELETE FROM shared_access WHERE event_id = ?', args: [event.id] });
    } else {
      stmts.push({
        sql: `DELETE FROM shared_access WHERE event_id = ? AND token NOT IN (${tokens.map(() => '?').join(',')})`,
        args: [event.id, ...tokens],
      });
    }
    for (const a of event.sharedAccess || []) {
      stmts.push({
        sql: `INSERT INTO shared_access (token, event_id, permission, invited_by, created_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(token) DO UPDATE SET
                event_id = excluded.event_id,
                permission = excluded.permission,
                invited_by = excluded.invited_by,
                created_at = excluded.created_at`,
        args: [a.token, event.id, a.permission, a.invitedBy, a.createdAt],
      });
    }

    await this.batch(stmts);
  }

  private async load(): Promise<void> {
    try {
      this.players.clear();
      this.events.clear();
      this.eventRegistrations.clear();

      const playerRows = await this.client.execute(
        'SELECT id, name, nick_name, owner_id, dupr_id, user_id, phone, email FROM players'
      );
      const duprFixes: Player[] = [];
      const duprSeen = new Set<string>(); // ownerId + normalized DUPR ID
      for (const row of playerRows.rows as any[]) {
        const player = new Player(row.name as string, row.id as string);
        player.ownerId = row.owner_id ?? undefined;
        if (row.user_id) player.userId = row.user_id as string;
        if (row.phone) player.phone = row.phone as string;
        if (row.email) player.email = row.email as string;
        const stored = (row.dupr_id as string | null) ?? '';
        let dupr = normalizeDuprId(stored);
        // Older rows were saved only trimmed; two of one owner's players may differ only by case.
        // Keep the first, drop the DUPR ID from the other rather than fail to start.
        const seenKey = `${player.ownerId ?? ''}|${dupr}`;
        if (dupr && duprSeen.has(seenKey)) {
          console.warn(`Player ${player.id} ("${player.name}"): DUPR ID "${stored}" duplicates another of the owner's players; cleared`);
          dupr = '';
        }
        if (dupr) duprSeen.add(seenKey);
        if (dupr) player.duprId = dupr;
        // Write back rows whose stored value changes (blank '' becomes NULL).
        if ((player.duprId ?? null) !== (row.dupr_id ?? null)) duprFixes.push(player);
        this.players.set(player.id, player);
      }
      if (duprFixes.length > 0) await this.batch(duprFixes.map(p => this.playerUpsertStmt(p)));

      const eventRows = await this.client.execute(
        'SELECT id, name, courts, totalGamesToPlay, startedAt, endedAt, owner_id, format, createdAt, koc_state, city, source, leaderboard_review, knockout_state FROM events'
      );
      const regRows = await this.client.execute(
        'SELECT eventId, playerId, gamesPlayedCount, status, targetGames, partners, priority, nick_name, fixed_partner_id, consecutive_games_played, forfeited_games, skip_allotments FROM registrations'
      );
      const gameRows = await this.client.execute(
        `SELECT id, eventId, gameNumber, courtId, players, scores, createdAt,
                completed, started, startedAt, completedAt, in_history, round_number, winner_team, forfeit FROM games`
      );
      const shareRows = await this.client.execute(
        'SELECT token, event_id, permission, invited_by, created_at FROM shared_access'
      );

      const regsByEvent = new Map<string, EventPlayerRegistration[]>();
      for (const row of regRows.rows as any[]) {
        const partners = typeof row.partners === 'string' ? JSON.parse(row.partners) : (row.partners || []);
        const reg: EventPlayerRegistration = {
          eventId: row.eventId,
          playerId: row.playerId,
          gamesPlayedCount: Number(row.gamesPlayedCount) || 0,
          status: row.status,
          targetGames: Number(row.targetGames) || 0,
          partners,
          priority: row.priority != null ? Number(row.priority) : 10,
          nickName: row.nick_name || undefined,
          fixedPartnerId: row.fixed_partner_id || undefined,
          consecutiveGamesPlayed: row.consecutive_games_played != null
            ? Number(row.consecutive_games_played)
            : 0,
          ...(Number(row.forfeited_games) > 0 ? { forfeitedGames: Number(row.forfeited_games) } : {}),
          ...(Number(row.skip_allotments) > 0 ? { skipAllotments: Number(row.skip_allotments) } : {}),
        };
        const list = regsByEvent.get(reg.eventId) || [];
        list.push(reg);
        regsByEvent.set(reg.eventId, list);
        this.eventRegistrations.set(`${reg.eventId}_${reg.playerId}`, reg);
      }

      const gamesByEvent = new Map<string, { active: Game[]; history: Game[] }>();
      for (const row of gameRows.rows as any[]) {
        const playersRaw = typeof row.players === 'string' ? JSON.parse(row.players) : row.players;
        const allotmentWarning =
          typeof playersRaw?.allotmentWarning === 'string' ? playersRaw.allotmentWarning : undefined;
        const players = {
          team1: playersRaw?.team1 || [],
          team2: playersRaw?.team2 || [],
        };
        const awaySides = Array.isArray(playersRaw?.awaySides)
          ? playersRaw.awaySides.filter((s: any) => s === 'team1' || s === 'team2')
          : [];
        const forfeit = row.forfeit === 'team1' || row.forfeit === 'team2' || row.forfeit === 'both'
          ? row.forfeit
          : undefined;
        const awayPlayerIds = Array.isArray(playersRaw?.awayPlayerIds)
          ? playersRaw.awayPlayerIds.filter((s: any) => typeof s === 'string')
          : [];
        const knockoutStage = KNOCKOUT_STAGES.includes(playersRaw?.knockoutStage) ? playersRaw.knockoutStage : undefined;
        const scores = row.scores == null
          ? undefined
          : (typeof row.scores === 'string' ? JSON.parse(row.scores) : row.scores);
        const game: Game = {
          id: row.id,
          eventId: row.eventId,
          gameNumber: Number(row.gameNumber) || 0,
          courtId: Number(row.courtId),
          players,
          scores,
          createdAt: new Date(row.createdAt),
          completed: Boolean(row.completed),
          started: Boolean(row.started),
          startedAt: row.startedAt ? new Date(row.startedAt) : undefined,
          completedAt: row.completedAt ? new Date(row.completedAt) : undefined,
          ...(allotmentWarning ? { allotmentWarning } : {}),
          ...(row.round_number != null ? { roundNumber: Number(row.round_number) } : {}),
          ...(row.winner_team === 1 || row.winner_team === 2 || row.winner_team === '1' || row.winner_team === '2'
            ? { winnerTeam: Number(row.winner_team) as 1 | 2 }
            : {}),
          ...(awaySides.length ? { awaySides } : {}),
          ...(awayPlayerIds.length ? { awayPlayerIds } : {}),
          ...(forfeit ? { forfeit } : {}),
          ...(knockoutStage ? { knockoutStage } : {}),
        };
        const bucket = gamesByEvent.get(game.eventId) || { active: [], history: [] };
        if (row.in_history) bucket.history.push(game);
        else bucket.active.push(game);
        gamesByEvent.set(game.eventId, bucket);
      }

      const sharesByEvent = new Map<string, ShareAccess[]>();
      for (const row of shareRows.rows as any[]) {
        const access: ShareAccess = {
          token: row.token,
          permission: row.permission,
          invitedBy: row.invited_by,
          createdAt: row.created_at,
        };
        const list = sharesByEvent.get(row.event_id) || [];
        list.push(access);
        sharesByEvent.set(row.event_id, list);
      }

      for (const row of eventRows.rows as any[]) {
        const format = (row.format as EventFormat) || 'ROTATING_DOUBLES';
        const event = new Event(row.name, Number(row.totalGamesToPlay), Number(row.courts), format);
        event.id = row.id;
        if (row.city) event.city = row.city as string;
        if (row.source === 'IMPORT') event.source = 'IMPORT';
        if (row.leaderboard_review) {
          try {
            const review = JSON.parse(row.leaderboard_review as string);
            if (review?.status === 'APPROVED' || review?.status === 'REJECTED') event.leaderboardReview = review;
          } catch {
            // unreadable review → treated as pending
          }
        }
        event.startedAt = row.startedAt ? new Date(row.startedAt) : undefined;
        event.endedAt = row.endedAt ? new Date(row.endedAt) : undefined;
        event.createdAt = row.createdAt
          ? new Date(row.createdAt)
          : (event.startedAt || event.endedAt || new Date(0));
        (event as any).ownerId = row.owner_id || '';
        event.sharedAccess = sharesByEvent.get(event.id) || [];
        if (row.koc_state) {
          try {
            const parsed = JSON.parse(row.koc_state as string);
            event.koc = { ...event.getKocState(), ...parsed };
          } catch {
            // keep default ladder state
          }
        }
        if (row.knockout_state) {
          try {
            const ko = JSON.parse(row.knockout_state as string);
            if (['FINAL', 'SEMIFINAL', 'ELIMINATOR'].includes(ko?.format) && Array.isArray(ko.seeds)) {
              event.knockout = {
                format: ko.format,
                thirdPlace: !!ko.thirdPlace,
                seeds: ko.seeds.filter((s: unknown) => typeof s === 'string'),
                startedAt: String(ko.startedAt || ''),
              };
            }
          } catch {
            // unreadable → no knockouts
          }
        }

        const regs = regsByEvent.get(event.id) || [];
        for (const r of regs) {
          event.registrations.set(r.playerId, r);
          const player = this.players.get(r.playerId);
          if (player) event.players.set(player.id, player);
        }

        const games = gamesByEvent.get(event.id) || { active: [], history: [] };
        event.games = games.active;
        event.gameHistory = games.history;

        const allGameNumbers = [...event.games, ...event.gameHistory]
          .map(g => g.gameNumber)
          .filter((n): n is number => typeof n === 'number');
        event.nextGameNumber = allGameNumbers.length > 0 ? Math.max(...allGameNumbers) + 1 : 1;

        this.events.set(event.id, event);
      }
    } catch (err) {
      console.error('Failed to load database', err);
    }
  }

  // User operations
  async createUser(email: string, name: string, provider: string, providerId?: string, avatarUrl?: string): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    await this.client.execute(
      'INSERT INTO users (id, email, name, provider, provider_id, avatar_url) VALUES (?, ?, ?, ?, ?, ?)',
      [id, email, name, provider, providerId || null, avatarUrl || null]
    );
    // Everyone who signs up is a player.
    await this.ensureAccountPlayer(id, { name, email });
    return { id };
  }

  async getUserByEmail(email: string): Promise<{ id: string; email: string; name: string; provider: string; password_hash?: string } | undefined> {
    const result = await this.client.execute('SELECT id, email, name, provider, password_hash FROM users WHERE email = ?', [email]);
    if (result.rows.length === 0) return undefined;
    const row = result.rows[0] as any;
    return { id: row.id, email: row.email, name: row.name, provider: row.provider, password_hash: row.password_hash };
  }

  async getUserByProvider(provider: string, providerId: string): Promise<{ id: string; email: string; name: string; provider: string } | undefined> {
    const result = await this.client.execute('SELECT id, email, name, provider FROM users WHERE provider = ? AND provider_id = ?', [provider, providerId]);
    if (result.rows.length === 0) return undefined;
    const row = result.rows[0] as any;
    return { id: row.id, email: row.email, name: row.name, provider: row.provider };
  }

  async getUserById(id: string): Promise<{ id: string; email: string; name: string; provider: string; avatar_url?: string } | undefined> {
    const result = await this.client.execute('SELECT id, email, name, provider, avatar_url FROM users WHERE id = ?', [id]);
    if (result.rows.length === 0) return undefined;
    const row = result.rows[0] as any;
    return { id: row.id, email: row.email, name: row.name, provider: row.provider, avatar_url: row.avatar_url };
  }

  async updateUserPassword(userId: string, passwordHash: string): Promise<void> {
    await this.client.execute('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, userId]);
  }

  // Player operations
  getPlayer(playerId: string): Player | undefined {
    return this.players.get(playerId);
  }

  getAllPlayers(): Player[] {
    return Array.from(this.players.values());
  }

  getPlayersByOwner(ownerId: string): Player[] {
    return Array.from(this.players.values()).filter(p => p.ownerId === ownerId);
  }

  // Players with a DUPR ID are shared across users; others stay private to their owner.
  // Account players are found through the account lookup, not these shared lists.
  isPlayerVisibleTo(player: Player, userId: string | undefined): boolean {
    if (Database.isAccountPlayer(player)) return false;
    if (userId && player.ownerId === userId) return true;
    return !!player.duprId && player.duprId.trim() !== '';
  }

  // ---- Account players: the player each signed-up user is ----

  /** The player a signed-up user is: tied to the account, owned by no organiser. */
  static isAccountPlayer(player: Player): boolean {
    return !!player.userId && !player.ownerId;
  }

  getAccountPlayer(userId: string): Player | undefined {
    for (const p of this.players.values()) {
      if (p.userId === userId && Database.isAccountPlayer(p)) return p;
    }
    return undefined;
  }

  /**
   * Make the account's player match these details (from the profile, which is the source of truth),
   * creating it if the account has none. Writes only when something changed.
   */
  async syncAccountPlayer(
    userId: string,
    details: { name: string; email?: string; phone?: string; duprId?: string | null }
  ): Promise<Player> {
    const existing = this.getAccountPlayer(userId);
    const name = details.name.replace(/\s+/g, ' ').trim() || existing?.name || 'Player';
    const duprId = normalizeDuprId(details.duprId) || undefined;
    const phone = details.phone || undefined;
    const email = details.email || undefined;
    if (existing && existing.name === name && existing.duprId === duprId
        && existing.phone === phone && existing.email === email) {
      return existing;
    }
    const player = existing ?? new Player(name);
    player.userId = userId;
    player.ownerId = undefined;
    player.name = name;
    player.duprId = duprId;
    player.phone = phone;
    player.email = email;
    this.players.set(player.id, player);
    await this.savePlayer(player);
    return player;
  }

  /**
   * Signed-up players matching what an organiser typed: exact DUPR ID, phone (last 10 digits) or email,
   * or a name / word-in-name prefix. Exact contact matches come first.
   */
  findAccountPlayers(query: string, limit = 10): Array<{ player: Player; matchedBy: 'dupr' | 'phone' | 'email' | 'name' }> {
    const q = query.replace(/\s+/g, ' ').trim();
    if (q.length < 3) return [];
    const dupr = normalizeDuprId(q);
    const phone = /^[+\d\s()-]+$/.test(q) ? phoneKey(q) : '';
    const email = q.includes('@') ? emailKey(q) : '';
    const name = q.toLowerCase();
    const rank = { dupr: 0, phone: 1, email: 2, name: 3 } as const;
    const found: Array<{ player: Player; matchedBy: 'dupr' | 'phone' | 'email' | 'name' }> = [];
    for (const p of this.players.values()) {
      if (!Database.isAccountPlayer(p)) continue;
      const pName = p.name.toLowerCase();
      const matchedBy =
        dupr && p.duprId === dupr ? 'dupr'
        : phone && phoneKey(p.phone) === phone ? 'phone'
        : email && emailKey(p.email) === email ? 'email'
        : (pName.startsWith(name) || pName.split(' ').some(w => w.startsWith(name))) ? 'name'
        : null;
      if (matchedBy) found.push({ player: p, matchedBy });
    }
    return found
      .sort((a, b) => rank[a.matchedBy] - rank[b.matchedBy] || a.player.name.localeCompare(b.player.name))
      .slice(0, limit);
  }

  /** Whether an event's people may register this player: account players anywhere, others per visibility. */
  canRegisterPlayer(player: Player, userId: string | undefined, eventOwnerId: string | undefined): boolean {
    return Database.isAccountPlayer(player)
      || this.isPlayerVisibleTo(player, userId)
      || this.isPlayerVisibleTo(player, eventOwnerId);
  }

  // ---- Linking organisers' players to the people who signed up ----

  /** Every row that is this person: their account player plus organisers' players linked to them. */
  getPlayersOfUser(userId: string): Player[] {
    return Array.from(this.players.values()).filter(p => p.userId === userId);
  }

  /** Events this player is registered in or has played a game in. */
  eventsWithPlayer(playerId: string): Event[] {
    const inGame = (g: Game) => g.players.team1.includes(playerId) || g.players.team2.includes(playerId);
    return Array.from(this.events.values()).filter(e =>
      e.players.has(playerId) || e.registrations.has(playerId)
      || e.games.some(inGame) || e.gameHistory.some(inGame));
  }

  /**
   * Signed-up players an organiser's (unlinked) player may be, best first:
   * same DUPR ID, phone, email, then the same full name.
   */
  suggestAccountsFor(player: Player, limit = 5): Array<{ player: Player; matchedBy: 'dupr' | 'phone' | 'email' | 'name' }> {
    if (player.userId) return [];
    const dupr = normalizeDuprId(player.duprId);
    const phone = phoneKey(player.phone);
    const email = emailKey(player.email);
    const name = player.name.replace(/\s+/g, ' ').trim().toLowerCase();
    const rank = { dupr: 0, phone: 1, email: 2, name: 3 } as const;
    const found: Array<{ player: Player; matchedBy: 'dupr' | 'phone' | 'email' | 'name' }> = [];
    for (const p of this.players.values()) {
      if (!Database.isAccountPlayer(p)) continue;
      const matchedBy =
        dupr && p.duprId === dupr ? 'dupr'
        : phone && phoneKey(p.phone) === phone ? 'phone'
        : email && emailKey(p.email) === email ? 'email'
        : name && p.name.replace(/\s+/g, ' ').trim().toLowerCase() === name ? 'name'
        : null;
      if (matchedBy) found.push({ player: p, matchedBy });
    }
    return found
      .sort((a, b) => rank[a.matchedBy] - rank[b.matchedBy] || a.player.name.localeCompare(b.player.name))
      .slice(0, limit);
  }

  /**
   * Record that an organiser's player is this signed-up person. A player with no events is simply
   * removed (the account player replaces it); one with events keeps its id, so its games, registrations
   * and partners stay intact, and is stamped with the account. Missing DUPR ID / phone are copied to the
   * person's profile, never overwriting what they entered.
   */
  async linkPlayerToUser(
    playerId: string,
    userId: string
  ): Promise<{ ok: true; player: Player; merged: boolean } | { ok: false; status: number; error: string }> {
    const player = this.players.get(playerId);
    if (!player) return { ok: false, status: 404, error: 'Player not found' };
    if (Database.isAccountPlayer(player)) {
      return { ok: false, status: 400, error: "This is a signed-up player's own player; only organisers' players can be linked" };
    }
    if (player.userId === userId) return { ok: true, player, merged: false };
    if (player.userId) {
      return { ok: false, status: 409, error: 'This player is already linked to someone else. Unlink it first.' };
    }
    const account = this.getAccountPlayer(userId);
    if (!account) return { ok: false, status: 404, error: 'No signed-up player with this account' };

    // The same person twice in one event would play against themselves: make the organiser fix that first.
    const events = this.eventsWithPlayer(playerId);
    for (const other of this.getPlayersOfUser(userId)) {
      const clash = this.eventsWithPlayer(other.id).find(e => events.includes(e));
      if (clash) {
        return {
          ok: false, status: 409,
          error: `${player.name} and ${account.name} are both in "${clash.name}". Remove one of them from that event first.`,
        };
      }
    }

    await this.fillProfileGaps(userId, account, player);

    if (events.length === 0) {
      this.players.delete(playerId);
      await this.client.execute('DELETE FROM players WHERE id = ?', [playerId]);
      return { ok: true, player: account, merged: true };
    }
    player.userId = userId;
    await this.savePlayer(player);
    return { ok: true, player, merged: false };
  }

  /** Copy a DUPR ID / phone the organiser had onto the person's profile where the profile has none. */
  private async fillProfileGaps(userId: string, account: Player, from: Player): Promise<void> {
    const profiles = PlayerProfileStore.getInstance();
    const profile = profiles.get(userId);
    const current = { name: profile?.name ?? account.name, phone: profile?.phone ?? '', duprId: profile?.duprId ?? '' };
    const next = { ...current };
    const dupr = normalizeDuprId(from.duprId);
    if (!next.duprId && dupr && !profiles.findOtherByDuprId(dupr, userId)) next.duprId = dupr;
    if (!next.phone && phoneKey(from.phone)) next.phone = from.phone!.trim();
    if (next.duprId === current.duprId && next.phone === current.phone) return;
    await profiles.save(userId, profile?.email ?? account.email ?? '', next);
  }

  /** Undo a link: the organiser's player stands on its own again. */
  async unlinkPlayer(playerId: string): Promise<{ ok: true; player: Player } | { ok: false; status: number; error: string }> {
    const player = this.players.get(playerId);
    if (!player) return { ok: false, status: 404, error: 'Player not found' };
    if (!player.userId || Database.isAccountPlayer(player)) {
      return { ok: false, status: 400, error: 'This player is not linked to a signed-up player' };
    }
    player.userId = undefined;
    await this.savePlayer(player);
    return { ok: true, player };
  }

  /**
   * For super users: organisers' unlinked players that look like a signed-up person by DUPR ID, phone or
   * email (name alone is too weak across organisers), grouped by that person.
   */
  findDuplicatePlayers(): Array<{ account: Player; players: Array<{ player: Player; matchedBy: 'dupr' | 'phone' | 'email' }> }> {
    const byAccount = new Map<string, { account: Player; players: Array<{ player: Player; matchedBy: 'dupr' | 'phone' | 'email' }> }>();
    for (const p of this.players.values()) {
      if (p.userId) continue;
      const best = this.suggestAccountsFor(p, 1)[0];
      if (!best || best.matchedBy === 'name') continue;
      const group = byAccount.get(best.player.id) ?? { account: best.player, players: [] };
      group.players.push({ player: p, matchedBy: best.matchedBy });
      byAccount.set(best.player.id, group);
    }
    return Array.from(byAccount.values()).sort((a, b) => a.account.name.localeCompare(b.account.name));
  }

  /** The account's player, created from the account's name and email if it has none yet. */
  async ensureAccountPlayer(userId: string, account: { name: string; email?: string }): Promise<Player> {
    return this.getAccountPlayer(userId) ?? this.syncAccountPlayer(userId, account);
  }

  /** Accounts made before account players existed: give each one, from its profile when it has one. */
  private async backfillAccountPlayers(): Promise<void> {
    try {
      const profiles = PlayerProfileStore.getInstance();
      const users = await this.client.execute('SELECT id, email, name FROM users');
      for (const u of users.rows as any[]) {
        const profile = profiles.get(u.id);
        if (profile) await this.syncAccountPlayer(u.id, profile);
        else await this.ensureAccountPlayer(u.id, { name: u.name, email: u.email });
      }
    } catch (err) {
      console.error('Failed to create account players', err);
    }
  }

  getPlayersVisibleTo(userId: string): Player[] {
    return Array.from(this.players.values()).filter(p => this.isPlayerVisibleTo(p, userId));
  }

  private assertUniquePlayerIdentity(
    ownerId: string,
    name: string,
    duprId: string | undefined,
    excludePlayerId?: string
  ): void {
    const nameKey = name.trim().toLowerCase();
    const duprKey = normalizeDuprId(duprId);

    for (const p of this.players.values()) {
      if (p.ownerId !== ownerId) continue;
      if (excludePlayerId && p.id === excludePlayerId) continue;

      if (p.name.trim().toLowerCase() === nameKey) {
        throw new Error(`Player "${name.trim()}" already exists`);
      }
      if (duprKey && normalizeDuprId(p.duprId) === duprKey) {
        throw new Error(`DUPR ID "${duprKey}" already exists`);
      }
    }
  }

  async createPlayer(
    name: string,
    ownerId: string,
    duprId?: string,
    contact?: { phone?: string; email?: string }
  ): Promise<Player> {
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error('Player name cannot be empty');
    const trimmedDuprId = normalizeDuprId(duprId) || undefined;
    this.assertUniquePlayerIdentity(ownerId, trimmedName, trimmedDuprId);

    const player = new Player(trimmedName);
    player.ownerId = ownerId;
    if (trimmedDuprId) player.duprId = trimmedDuprId;
    // Kept only to match this player to an account later.
    if (phoneKey(contact?.phone)) player.phone = contact!.phone!.trim();
    if (emailKey(contact?.email).includes('@')) player.email = contact!.email!.trim();
    this.players.set(player.id, player);
    await this.savePlayer(player);
    return player;
  }

  async updatePlayer(
    playerId: string,
    updates: { name?: string; duprId?: string | null }
  ): Promise<Player | undefined> {
    const player = this.players.get(playerId);
    if (!player) return undefined;

    const nextName =
      updates.name !== undefined ? updates.name.trim() : player.name;
    if (!nextName) throw new Error('Player name cannot be empty');

    let nextDuprId: string | undefined = player.duprId;
    if (updates.duprId !== undefined) {
      nextDuprId = normalizeDuprId(updates.duprId == null ? '' : String(updates.duprId)) || undefined;
    }

    this.assertUniquePlayerIdentity(player.ownerId || '', nextName, nextDuprId, playerId);

    player.name = nextName;
    player.duprId = nextDuprId;

    await this.savePlayer(player);
    return player;
  }

  // Name lookup stays within one owner's players: names aren't unique across users.
  findPlayerByName(name: string, ownerId: string): Player | undefined {
    const key = name.trim().toLowerCase();
    return Array.from(this.players.values()).find(
      p => p.ownerId === ownerId && p.name.trim().toLowerCase() === key
    );
  }

  // Prefers the owner's own player, then falls back to any shared (DUPR) player.
  findPlayerByDuprId(duprId: string, ownerId?: string): Player | undefined {
    const key = normalizeDuprId(duprId);
    if (!key) return undefined;
    const matches = Array.from(this.players.values()).filter(
      p => !Database.isAccountPlayer(p) && normalizeDuprId(p.duprId) === key
    );
    return (ownerId && matches.find(p => p.ownerId === ownerId)) || matches[0];
  }

  // Event operations
  getEvent(eventId: string): Event | undefined {
    return this.events.get(eventId);
  }

  getAllEvents(): Event[] {
    return Array.from(this.events.values());
  }

  getEventsByOwner(ownerId: string): Event[] {
    return Array.from(this.events.values()).filter((e: any) => e.ownerId === ownerId);
  }

  async createEvent(
    name: string,
    totalGamesToPlay: number,
    numCourts: number,
    ownerId: string,
    format: EventFormat = 'ROTATING_DOUBLES',
    city?: string
  ): Promise<Event> {
    const event = new Event(name, totalGamesToPlay, numCourts, format);
    (event as any).ownerId = ownerId;
    if (city) event.city = city;
    event.sharedAccess = [];
    this.events.set(event.id, event);
    await this.client.execute(
      'INSERT INTO events (id, name, courts, totalGamesToPlay, startedAt, endedAt, owner_id, format, createdAt, koc_state, city) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [event.id, event.name, event.courts, event.totalGamesToPlay, null, null, ownerId, event.format, event.createdAt.toISOString(), event.koc ? JSON.stringify(event.koc) : null, event.city ?? null]
    );
    return event;
  }

  /** Register a fully built event (e.g. from a results import) and persist it with its games. */
  async saveNewEvent(event: Event, ownerId: string): Promise<void> {
    (event as any).ownerId = ownerId;
    event.sharedAccess = event.sharedAccess || [];
    this.events.set(event.id, event);
    await this.persistEvent(event.id);
  }

  /**
   * Create an unstarted copy of an event that imports only registered players
   * (no games, history, start/end state, or share links).
   */
  async copyEvent(sourceEventId: string, name: string, ownerId: string): Promise<Event> {
    const source = this.events.get(sourceEventId);
    if (!source) throw new Error('Event not found');

    const event = await this.createEvent(
      name,
      source.totalGamesToPlay,
      source.courts,
      ownerId,
      source.format,
      source.city
    );
    if (source.isKingOfCourts() && source.koc) {
      event.koc = {
        settings: { ...source.koc.settings },
        autoSettings: source.koc.autoSettings,
        round: 0,
        waitAreas: {},
      };
    }
    if (source.isFixedPartnerDoubles()) {
      const seen = new Set<string>();
      for (const reg of source.registrations.values()) {
        if (!reg.fixedPartnerId) continue;
        const key = teamKey(reg.playerId, reg.fixedPartnerId);
        if (seen.has(key)) continue;
        seen.add(key);
        const playerA = this.players.get(reg.playerId) || source.players.get(reg.playerId)!;
        const playerB = this.players.get(reg.fixedPartnerId) || source.players.get(reg.fixedPartnerId)!;
        event.addTeam(playerA, playerB);
      }
    } else {
      for (const player of source.players.values()) {
        const canonical = this.players.get(player.id) || player;
        event.addPlayer(canonical);
      }
    }
    await this.persistEvent(event.id);
    return event;
  }

  private pruneShareTokens(
    event: Event,
    permission: 'viewer' | 'moderator',
    keep?: ShareAccess
  ): void {
    const others = event.sharedAccess.filter(a => a.permission !== permission);
    event.sharedAccess = keep ? [...others, keep] : others;
  }

  async getOrCreateShareToken(
    eventId: string,
    permission: 'viewer' | 'moderator',
    invitedBy: string
  ): Promise<{ token: string; created: boolean }> {
    const event = this.events.get(eventId);
    if (!event) throw new Error('Event not found');

    const existing = event.sharedAccess.filter(a => a.permission === permission);
    if (existing.length > 0) {
      const keep = [...existing].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (existing.length > 1) {
        this.pruneShareTokens(event, permission, keep);
        await this.persistEvent(eventId);
      }
      return { token: keep.token, created: false };
    }

    const access: ShareAccess = {
      token: crypto.randomBytes(16).toString('hex'),
      permission,
      invitedBy,
      createdAt: new Date().toISOString(),
    };
    this.pruneShareTokens(event, permission, access);
    await this.persistEvent(eventId);
    return { token: access.token, created: true };
  }

  async refreshShareToken(
    eventId: string,
    permission: 'viewer' | 'moderator',
    invitedBy: string
  ): Promise<{ token: string }> {
    const event = this.events.get(eventId);
    if (!event) throw new Error('Event not found');

    const access: ShareAccess = {
      token: crypto.randomBytes(16).toString('hex'),
      permission,
      invitedBy,
      createdAt: new Date().toISOString(),
    };
    this.pruneShareTokens(event, permission, access);
    await this.persistEvent(eventId);
    return { token: access.token };
  }

  async generateShareToken(eventId: string, permission: 'viewer' | 'moderator', invitedBy: string): Promise<{ token: string }> {
    const result = await this.getOrCreateShareToken(eventId, permission, invitedBy);
    return { token: result.token };
  }

  resolveShareToken(token: string): { eventId: string; permission: 'viewer' | 'moderator' } | null {
    for (const event of this.events.values()) {
      const access = event.sharedAccess.find(a => a.token === token);
      if (access) {
        return { eventId: event.id, permission: access.permission };
      }
    }
    return null;
  }

  getEventsForUser(userId: string): Event[] {
    return Array.from(this.events.values()).filter((e: any) => e.ownerId === userId);
  }

  getModeratedEvents(_userId: string): Event[] {
    return [];
  }

  getEventRegistration(eventId: string, playerId: string): EventPlayerRegistration | undefined {
    return this.eventRegistrations.get(`${eventId}_${playerId}`);
  }

  getAllEventRegistrations(eventId: string): EventPlayerRegistration[] {
    return Array.from(this.eventRegistrations.values()).filter(r => r.eventId === eventId);
  }

  async createEventRegistration(eventId: string, playerId: string, targetGames: number): Promise<EventPlayerRegistration> {
    const key = `${eventId}_${playerId}`;
    const registration: EventPlayerRegistration = {
      eventId,
      playerId,
      gamesPlayedCount: 0,
      status: 'WAITING',
      targetGames,
      partners: [],
      priority: 10,
      consecutiveGamesPlayed: 0,
    };
    this.eventRegistrations.set(key, registration);
    const event = this.events.get(eventId);
    if (event) {
      event.registrations.set(playerId, registration);
      const player = this.players.get(playerId);
      if (player) event.players.set(player.id, player);
      await this.persistEvent(eventId);
    } else {
      const stmt = this.registrationUpsertStmt(registration);
      await this.client.execute(stmt.sql, stmt.args);
    }
    return registration;
  }

  async updateEventRegistration(eventId: string, playerId: string, updates: Partial<Omit<EventPlayerRegistration, 'eventId' | 'playerId'>>): Promise<EventPlayerRegistration | undefined> {
    const key = `${eventId}_${playerId}`;
    const existing = this.eventRegistrations.get(key);
    if (!existing) return undefined;

    const updated = { ...existing, ...updates };
    this.eventRegistrations.set(key, updated);
    const event = this.events.get(eventId);
    if (event) {
      event.registrations.set(playerId, updated);
      await this.persistEvent(eventId);
    } else {
      const stmt = this.registrationUpsertStmt(updated);
      await this.client.execute(stmt.sql, stmt.args);
    }
    return updated;
  }

  getCompletedGames(eventId: string): Game[] {
    const event = this.events.get(eventId);
    return event?.gameHistory || [];
  }

  async deletePlayer(playerId: string): Promise<void> {
    const affectedEventIds: string[] = [];
    for (const event of this.events.values()) {
      if (event.players.has(playerId) || event.registrations.has(playerId)) {
        affectedEventIds.push(event.id);
        try {
          event.removePlayer(playerId);
        } catch {
          // If playing, still force-remove from maps for delete
          event.players.delete(playerId);
          event.registrations.delete(playerId);
        }
      }
    }
    this.players.delete(playerId);
    for (const key of Array.from(this.eventRegistrations.keys())) {
      if (key.endsWith(`_${playerId}`)) this.eventRegistrations.delete(key);
    }

    await this.batch([
      { sql: 'DELETE FROM registrations WHERE playerId = ?', args: [playerId] },
      { sql: 'DELETE FROM players WHERE id = ?', args: [playerId] },
    ]);

    for (const eventId of affectedEventIds) {
      await this.persistEvent(eventId);
    }
  }

  async deleteEvent(eventId: string): Promise<void> {
    this.events.delete(eventId);
    for (const key of Array.from(this.eventRegistrations.keys())) {
      if (key.startsWith(`${eventId}_`)) this.eventRegistrations.delete(key);
    }
    await this.batch([
      { sql: 'DELETE FROM shared_access WHERE event_id = ?', args: [eventId] },
      { sql: 'DELETE FROM games WHERE eventId = ?', args: [eventId] },
      { sql: 'DELETE FROM registrations WHERE eventId = ?', args: [eventId] },
      { sql: 'DELETE FROM events WHERE id = ?', args: [eventId] },
    ]);
    await SignupStore.getInstance().deleteForEvent(eventId);
  }

  async clear(): Promise<void> {
    this.players.clear();
    this.events.clear();
    this.eventRegistrations.clear();
    this.lastSeenWrites.clear();
    await this.batch([
      { sql: 'DELETE FROM user_access_log' },
      { sql: 'DELETE FROM shared_access' },
      { sql: 'DELETE FROM games' },
      { sql: 'DELETE FROM registrations' },
      { sql: 'DELETE FROM players' },
      { sql: 'DELETE FROM events' },
    ]);
  }
}
