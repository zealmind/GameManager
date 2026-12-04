"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Database = void 0;
const client_1 = require("@libsql/client");
const Player_1 = require("../models/Player");
const Event_1 = require("../models/Event");
const node_crypto_1 = __importDefault(require("node:crypto"));
const SignupStore_1 = require("./SignupStore");
class Database {
    static instance;
    players;
    events;
    eventRegistrations;
    client;
    constructor() {
        this.players = new Map();
        this.events = new Map();
        this.eventRegistrations = new Map();
        const dbUrl = process.env.TURSO_DATABASE_URL;
        if (!dbUrl && process.env.NODE_ENV !== 'test') {
            throw new Error('TURSO_DATABASE_URL is required');
        }
        this.client = (0, client_1.createClient)({
            url: dbUrl || 'libsql://test',
            authToken: process.env.TURSO_AUTH_TOKEN,
        });
    }
    static getInstance() {
        if (!Database.instance) {
            Database.instance = new Database();
        }
        return Database.instance;
    }
    async init() {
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
        await this.migrateAddRegistrationNickName();
        await this.migrateAddEventFormat();
        await this.migrateAddFixedPartnerId();
        await this.migrateAddConsecutiveGamesPlayed();
        await this.migrateAddEventCreatedAt();
        await this.migrateAddKingOfCourts();
        await this.load();
        await SignupStore_1.SignupStore.getInstance().init(this.client);
    }
    /** King of the Courts: ladder state on events, round + winner on games. */
    async migrateAddKingOfCourts() {
        const stmts = [
            'ALTER TABLE events ADD COLUMN koc_state TEXT',
            'ALTER TABLE games ADD COLUMN round_number INTEGER',
            'ALTER TABLE games ADD COLUMN winner_team INTEGER',
        ];
        for (const sql of stmts) {
            try {
                await this.client.execute(sql);
            }
            catch {
                // column already exists
            }
        }
    }
    /** Add dupr_id to existing players tables that predate the column. */
    async migrateAddDuprId() {
        try {
            await this.client.execute('ALTER TABLE players ADD COLUMN dupr_id TEXT');
        }
        catch {
            // column already exists
        }
    }
    /** Add nick_name to existing registrations tables (per-event, not on shared players). */
    async migrateAddRegistrationNickName() {
        try {
            await this.client.execute('ALTER TABLE registrations ADD COLUMN nick_name TEXT');
        }
        catch {
            // column already exists
        }
    }
    async migrateAddEventFormat() {
        try {
            await this.client.execute("ALTER TABLE events ADD COLUMN format TEXT NOT NULL DEFAULT 'ROTATING_DOUBLES'");
        }
        catch {
            // column already exists
        }
    }
    async migrateAddFixedPartnerId() {
        try {
            await this.client.execute('ALTER TABLE registrations ADD COLUMN fixed_partner_id TEXT');
        }
        catch {
            // column already exists
        }
    }
    async migrateAddConsecutiveGamesPlayed() {
        try {
            await this.client.execute('ALTER TABLE registrations ADD COLUMN consecutive_games_played INTEGER NOT NULL DEFAULT 0');
        }
        catch {
            // column already exists
        }
    }
    async migrateAddEventCreatedAt() {
        try {
            await this.client.execute('ALTER TABLE events ADD COLUMN createdAt TEXT');
        }
        catch {
            // column already exists
        }
        try {
            await this.client.execute(`UPDATE events SET createdAt = COALESCE(createdAt, startedAt, endedAt)
         WHERE createdAt IS NULL OR createdAt = ''`);
        }
        catch {
            // ignore backfill failures on empty/new databases
        }
    }
    syncRegistrationIndex(event) {
        if (event) {
            for (const key of Array.from(this.eventRegistrations.keys())) {
                if (key.startsWith(`${event.id}_`))
                    this.eventRegistrations.delete(key);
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
    async batch(stmts) {
        if (stmts.length === 0)
            return;
        if (typeof this.client.batch === 'function') {
            await this.client.batch(stmts.map(s => ({ sql: s.sql, args: s.args ?? [] })), 'write');
        }
        else {
            for (const s of stmts) {
                await this.client.execute(s.sql, s.args ?? []);
            }
        }
    }
    playerUpsertStmt(player) {
        return {
            sql: `INSERT INTO players (id, name, nick_name, owner_id, dupr_id) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              nick_name = NULL,
              owner_id = excluded.owner_id,
              dupr_id = excluded.dupr_id`,
            args: [
                player.id,
                player.name,
                null,
                player.ownerId ?? null,
                player.duprId ?? null,
            ],
        };
    }
    registrationUpsertStmt(r) {
        return {
            sql: `INSERT INTO registrations (eventId, playerId, gamesPlayedCount, status, targetGames, partners, priority, nick_name, fixed_partner_id, consecutive_games_played)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(eventId, playerId) DO UPDATE SET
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
            ],
        };
    }
    gameUpsertStmt(g, inHistory) {
        return {
            sql: `INSERT INTO games (
              id, eventId, gameNumber, courtId, players, scores, createdAt,
              completed, started, startedAt, completedAt, in_history, round_number, winner_team
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
              winner_team = excluded.winner_team`,
            args: [
                g.id,
                g.eventId,
                g.gameNumber ?? 0,
                g.courtId,
                JSON.stringify({
                    ...g.players,
                    ...(g.allotmentWarning ? { allotmentWarning: g.allotmentWarning } : {}),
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
            ],
        };
    }
    /** Persist a single player row. */
    async savePlayer(player) {
        const stmt = this.playerUpsertStmt(player);
        await this.client.execute(stmt.sql, stmt.args);
    }
    /**
     * Targeted write: update only the scores column of one game row.
     * Use this instead of persistEvent() when only a score changed.
     */
    async persistGameScore(gameId, scores) {
        await this.client.execute('UPDATE games SET scores = ? WHERE id = ?', [scores != null ? JSON.stringify(scores) : null, gameId]);
    }
    /**
     * Targeted write: update all mutable state columns of one game row
     * (scores, completed, started, startedAt, completedAt, in_history).
     * Use this instead of persistEvent() when a game starts or ends.
     */
    async persistGameState(game, inHistory) {
        await this.client.execute(`UPDATE games SET
        scores      = ?,
        completed   = ?,
        started     = ?,
        startedAt   = ?,
        completedAt = ?,
        in_history  = ?
       WHERE id = ?`, [
            game.scores != null ? JSON.stringify(game.scores) : null,
            game.completed ? 1 : 0,
            game.started ? 1 : 0,
            game.startedAt ? (game.startedAt instanceof Date ? game.startedAt.toISOString() : game.startedAt) : null,
            game.completedAt ? (game.completedAt instanceof Date ? game.completedAt.toISOString() : game.completedAt) : null,
            inHistory ? 1 : 0,
            game.id,
        ]);
    }
    /**
     * Targeted write: upsert only specific registration rows by playerId.
     * Use this instead of persistEvent() when only player statuses changed.
     */
    async persistRegistrations(eventId, playerIds) {
        const event = this.events.get(eventId);
        if (!event)
            return;
        const stmts = playerIds
            .map(pid => event.registrations.get(pid))
            .filter((r) => r !== undefined)
            .map(r => this.registrationUpsertStmt(r));
        if (stmts.length > 0)
            await this.batch(stmts);
    }
    /**
     * Targeted write: insert a brand-new game row (allot / schedule).
     * Use this instead of persistEvent() when a single new game is created.
     */
    async persistNewGame(game, inHistory) {
        const stmt = this.gameUpsertStmt(game, inHistory);
        await this.client.execute(stmt.sql, stmt.args);
    }
    /**
     * Persist one event and its related rows only (registrations, games, shares),
     * plus any players attached to the event.
     * Other events are left untouched for better concurrency.
     */
    async persistEvent(eventId) {
        const event = this.events.get(eventId);
        if (!event)
            throw new Error('Event not found');
        this.syncRegistrationIndex(event);
        const stmts = [];
        for (const player of event.players.values()) {
            stmts.push(this.playerUpsertStmt(player));
        }
        stmts.push({
            sql: `INSERT INTO events (id, name, courts, totalGamesToPlay, startedAt, endedAt, owner_id, format, createdAt, koc_state)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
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
                event.ownerId || null,
                event.format || 'ROTATING_DOUBLES',
                event.createdAt ? event.createdAt.toISOString() : new Date().toISOString(),
                event.koc ? JSON.stringify(event.koc) : null,
            ],
        });
        const regPlayerIds = Array.from(event.registrations.keys());
        if (regPlayerIds.length === 0) {
            stmts.push({ sql: 'DELETE FROM registrations WHERE eventId = ?', args: [event.id] });
        }
        else {
            stmts.push({
                sql: `DELETE FROM registrations WHERE eventId = ? AND playerId NOT IN (${regPlayerIds.map(() => '?').join(',')})`,
                args: [event.id, ...regPlayerIds],
            });
        }
        for (const reg of event.registrations.values()) {
            stmts.push(this.registrationUpsertStmt(reg));
        }
        const gamesById = new Map();
        for (const g of event.games) {
            gamesById.set(g.id, { game: g, inHistory: !!g.completed });
        }
        for (const g of event.gameHistory) {
            gamesById.set(g.id, { game: g, inHistory: true });
        }
        const gameIds = Array.from(gamesById.keys());
        if (gameIds.length === 0) {
            stmts.push({ sql: 'DELETE FROM games WHERE eventId = ?', args: [event.id] });
        }
        else {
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
        }
        else {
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
    async load() {
        try {
            this.players.clear();
            this.events.clear();
            this.eventRegistrations.clear();
            const playerRows = await this.client.execute('SELECT id, name, nick_name, owner_id, dupr_id FROM players');
            for (const row of playerRows.rows) {
                const player = new Player_1.Player(row.name, row.id);
                player.ownerId = row.owner_id ?? undefined;
                if (row.dupr_id)
                    player.duprId = row.dupr_id;
                this.players.set(player.id, player);
            }
            const eventRows = await this.client.execute('SELECT id, name, courts, totalGamesToPlay, startedAt, endedAt, owner_id, format, createdAt, koc_state FROM events');
            const regRows = await this.client.execute('SELECT eventId, playerId, gamesPlayedCount, status, targetGames, partners, priority, nick_name, fixed_partner_id, consecutive_games_played FROM registrations');
            const gameRows = await this.client.execute(`SELECT id, eventId, gameNumber, courtId, players, scores, createdAt,
                completed, started, startedAt, completedAt, in_history, round_number, winner_team FROM games`);
            const shareRows = await this.client.execute('SELECT token, event_id, permission, invited_by, created_at FROM shared_access');
            const regsByEvent = new Map();
            for (const row of regRows.rows) {
                const partners = typeof row.partners === 'string' ? JSON.parse(row.partners) : (row.partners || []);
                const reg = {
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
                };
                const list = regsByEvent.get(reg.eventId) || [];
                list.push(reg);
                regsByEvent.set(reg.eventId, list);
                this.eventRegistrations.set(`${reg.eventId}_${reg.playerId}`, reg);
            }
            const gamesByEvent = new Map();
            for (const row of gameRows.rows) {
                const playersRaw = typeof row.players === 'string' ? JSON.parse(row.players) : row.players;
                const allotmentWarning = typeof playersRaw?.allotmentWarning === 'string' ? playersRaw.allotmentWarning : undefined;
                const players = {
                    team1: playersRaw?.team1 || [],
                    team2: playersRaw?.team2 || [],
                };
                const scores = row.scores == null
                    ? undefined
                    : (typeof row.scores === 'string' ? JSON.parse(row.scores) : row.scores);
                const game = {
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
                        ? { winnerTeam: Number(row.winner_team) }
                        : {}),
                };
                const bucket = gamesByEvent.get(game.eventId) || { active: [], history: [] };
                if (row.in_history)
                    bucket.history.push(game);
                else
                    bucket.active.push(game);
                gamesByEvent.set(game.eventId, bucket);
            }
            const sharesByEvent = new Map();
            for (const row of shareRows.rows) {
                const access = {
                    token: row.token,
                    permission: row.permission,
                    invitedBy: row.invited_by,
                    createdAt: row.created_at,
                };
                const list = sharesByEvent.get(row.event_id) || [];
                list.push(access);
                sharesByEvent.set(row.event_id, list);
            }
            for (const row of eventRows.rows) {
                const format = row.format || 'ROTATING_DOUBLES';
                const event = new Event_1.Event(row.name, Number(row.totalGamesToPlay), Number(row.courts), format);
                event.id = row.id;
                event.startedAt = row.startedAt ? new Date(row.startedAt) : undefined;
                event.endedAt = row.endedAt ? new Date(row.endedAt) : undefined;
                event.createdAt = row.createdAt
                    ? new Date(row.createdAt)
                    : (event.startedAt || event.endedAt || new Date(0));
                event.ownerId = row.owner_id || '';
                event.sharedAccess = sharesByEvent.get(event.id) || [];
                if (row.koc_state) {
                    try {
                        const parsed = JSON.parse(row.koc_state);
                        event.koc = { ...event.getKocState(), ...parsed };
                    }
                    catch {
                        // keep default ladder state
                    }
                }
                const regs = regsByEvent.get(event.id) || [];
                for (const r of regs) {
                    event.registrations.set(r.playerId, r);
                    const player = this.players.get(r.playerId);
                    if (player)
                        event.players.set(player.id, player);
                }
                const games = gamesByEvent.get(event.id) || { active: [], history: [] };
                event.games = games.active;
                event.gameHistory = games.history;
                const allGameNumbers = [...event.games, ...event.gameHistory]
                    .map(g => g.gameNumber)
                    .filter((n) => typeof n === 'number');
                event.nextGameNumber = allGameNumbers.length > 0 ? Math.max(...allGameNumbers) + 1 : 1;
                this.events.set(event.id, event);
            }
        }
        catch (err) {
            console.error('Failed to load database', err);
        }
    }
    // User operations
    async createUser(email, name, provider, providerId, avatarUrl) {
        const id = node_crypto_1.default.randomUUID();
        await this.client.execute('INSERT INTO users (id, email, name, provider, provider_id, avatar_url) VALUES (?, ?, ?, ?, ?, ?)', [id, email, name, provider, providerId || null, avatarUrl || null]);
        return { id };
    }
    async getUserByEmail(email) {
        const result = await this.client.execute('SELECT id, email, name, provider, password_hash FROM users WHERE email = ?', [email]);
        if (result.rows.length === 0)
            return undefined;
        const row = result.rows[0];
        return { id: row.id, email: row.email, name: row.name, provider: row.provider, password_hash: row.password_hash };
    }
    async getUserByProvider(provider, providerId) {
        const result = await this.client.execute('SELECT id, email, name, provider FROM users WHERE provider = ? AND provider_id = ?', [provider, providerId]);
        if (result.rows.length === 0)
            return undefined;
        const row = result.rows[0];
        return { id: row.id, email: row.email, name: row.name, provider: row.provider };
    }
    async getUserById(id) {
        const result = await this.client.execute('SELECT id, email, name, provider, avatar_url FROM users WHERE id = ?', [id]);
        if (result.rows.length === 0)
            return undefined;
        const row = result.rows[0];
        return { id: row.id, email: row.email, name: row.name, provider: row.provider, avatar_url: row.avatar_url };
    }
    async updateUserPassword(userId, passwordHash) {
        await this.client.execute('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, userId]);
    }
    // Player operations
    getPlayer(playerId) {
        return this.players.get(playerId);
    }
    getAllPlayers() {
        return Array.from(this.players.values());
    }
    getPlayersByOwner(ownerId) {
        return Array.from(this.players.values()).filter(p => p.ownerId === ownerId);
    }
    // Players with a DUPR ID are shared across users; others stay private to their owner.
    isPlayerVisibleTo(player, userId) {
        if (userId && player.ownerId === userId)
            return true;
        return !!player.duprId && player.duprId.trim() !== '';
    }
    getPlayersVisibleTo(userId) {
        return Array.from(this.players.values()).filter(p => this.isPlayerVisibleTo(p, userId));
    }
    assertUniquePlayerIdentity(ownerId, name, duprId, excludePlayerId) {
        const nameKey = name.trim().toLowerCase();
        const duprKey = duprId ? duprId.trim().toLowerCase() : '';
        for (const p of this.players.values()) {
            if (p.ownerId !== ownerId)
                continue;
            if (excludePlayerId && p.id === excludePlayerId)
                continue;
            if (p.name.trim().toLowerCase() === nameKey) {
                throw new Error(`Player "${name.trim()}" already exists`);
            }
            if (duprKey && p.duprId && p.duprId.trim().toLowerCase() === duprKey) {
                throw new Error(`DUPR ID "${duprId.trim()}" already exists`);
            }
        }
    }
    async createPlayer(name, ownerId, duprId) {
        const trimmedName = name.trim();
        if (!trimmedName)
            throw new Error('Player name cannot be empty');
        const trimmedDuprId = duprId?.trim() || undefined;
        this.assertUniquePlayerIdentity(ownerId, trimmedName, trimmedDuprId);
        const player = new Player_1.Player(trimmedName);
        player.ownerId = ownerId;
        if (trimmedDuprId)
            player.duprId = trimmedDuprId;
        this.players.set(player.id, player);
        await this.savePlayer(player);
        return player;
    }
    async updatePlayer(playerId, updates) {
        const player = this.players.get(playerId);
        if (!player)
            return undefined;
        const nextName = updates.name !== undefined ? updates.name.trim() : player.name;
        if (!nextName)
            throw new Error('Player name cannot be empty');
        let nextDuprId = player.duprId;
        if (updates.duprId !== undefined) {
            const trimmed = updates.duprId == null ? '' : String(updates.duprId).trim();
            nextDuprId = trimmed || undefined;
        }
        this.assertUniquePlayerIdentity(player.ownerId || '', nextName, nextDuprId, playerId);
        player.name = nextName;
        player.duprId = nextDuprId;
        await this.savePlayer(player);
        return player;
    }
    // Name lookup stays within one owner's players: names aren't unique across users.
    findPlayerByName(name, ownerId) {
        const key = name.trim().toLowerCase();
        return Array.from(this.players.values()).find(p => p.ownerId === ownerId && p.name.trim().toLowerCase() === key);
    }
    // Prefers the owner's own player, then falls back to any shared (DUPR) player.
    findPlayerByDuprId(duprId, ownerId) {
        const key = duprId.trim().toLowerCase();
        if (!key)
            return undefined;
        const matches = Array.from(this.players.values()).filter(p => !!p.duprId && p.duprId.trim().toLowerCase() === key);
        return (ownerId && matches.find(p => p.ownerId === ownerId)) || matches[0];
    }
    // Event operations
    getEvent(eventId) {
        return this.events.get(eventId);
    }
    getAllEvents() {
        return Array.from(this.events.values());
    }
    getEventsByOwner(ownerId) {
        return Array.from(this.events.values()).filter((e) => e.ownerId === ownerId);
    }
    async createEvent(name, totalGamesToPlay, numCourts, ownerId, format = 'ROTATING_DOUBLES') {
        const event = new Event_1.Event(name, totalGamesToPlay, numCourts, format);
        event.ownerId = ownerId;
        event.sharedAccess = [];
        this.events.set(event.id, event);
        await this.client.execute('INSERT INTO events (id, name, courts, totalGamesToPlay, startedAt, endedAt, owner_id, format, createdAt, koc_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [event.id, event.name, event.courts, event.totalGamesToPlay, null, null, ownerId, event.format, event.createdAt.toISOString(), event.koc ? JSON.stringify(event.koc) : null]);
        return event;
    }
    /**
     * Create an unstarted copy of an event that imports only registered players
     * (no games, history, start/end state, or share links).
     */
    async copyEvent(sourceEventId, name, ownerId) {
        const source = this.events.get(sourceEventId);
        if (!source)
            throw new Error('Event not found');
        const event = await this.createEvent(name, source.totalGamesToPlay, source.courts, ownerId, source.format);
        if (source.isKingOfCourts() && source.koc) {
            event.koc = {
                settings: { ...source.koc.settings },
                autoSettings: source.koc.autoSettings,
                round: 0,
                waitAreas: {},
            };
        }
        if (source.isFixedPartnerDoubles()) {
            const seen = new Set();
            for (const reg of source.registrations.values()) {
                if (!reg.fixedPartnerId)
                    continue;
                const key = (0, Event_1.teamKey)(reg.playerId, reg.fixedPartnerId);
                if (seen.has(key))
                    continue;
                seen.add(key);
                const playerA = this.players.get(reg.playerId) || source.players.get(reg.playerId);
                const playerB = this.players.get(reg.fixedPartnerId) || source.players.get(reg.fixedPartnerId);
                event.addTeam(playerA, playerB);
            }
        }
        else {
            for (const player of source.players.values()) {
                const canonical = this.players.get(player.id) || player;
                event.addPlayer(canonical);
            }
        }
        await this.persistEvent(event.id);
        return event;
    }
    pruneShareTokens(event, permission, keep) {
        const others = event.sharedAccess.filter(a => a.permission !== permission);
        event.sharedAccess = keep ? [...others, keep] : others;
    }
    async getOrCreateShareToken(eventId, permission, invitedBy) {
        const event = this.events.get(eventId);
        if (!event)
            throw new Error('Event not found');
        const existing = event.sharedAccess.filter(a => a.permission === permission);
        if (existing.length > 0) {
            const keep = [...existing].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
            if (existing.length > 1) {
                this.pruneShareTokens(event, permission, keep);
                await this.persistEvent(eventId);
            }
            return { token: keep.token, created: false };
        }
        const access = {
            token: node_crypto_1.default.randomBytes(16).toString('hex'),
            permission,
            invitedBy,
            createdAt: new Date().toISOString(),
        };
        this.pruneShareTokens(event, permission, access);
        await this.persistEvent(eventId);
        return { token: access.token, created: true };
    }
    async refreshShareToken(eventId, permission, invitedBy) {
        const event = this.events.get(eventId);
        if (!event)
            throw new Error('Event not found');
        const access = {
            token: node_crypto_1.default.randomBytes(16).toString('hex'),
            permission,
            invitedBy,
            createdAt: new Date().toISOString(),
        };
        this.pruneShareTokens(event, permission, access);
        await this.persistEvent(eventId);
        return { token: access.token };
    }
    async generateShareToken(eventId, permission, invitedBy) {
        const result = await this.getOrCreateShareToken(eventId, permission, invitedBy);
        return { token: result.token };
    }
    resolveShareToken(token) {
        for (const event of this.events.values()) {
            const access = event.sharedAccess.find(a => a.token === token);
            if (access) {
                return { eventId: event.id, permission: access.permission };
            }
        }
        return null;
    }
    getEventsForUser(userId) {
        return Array.from(this.events.values()).filter((e) => e.ownerId === userId);
    }
    getModeratedEvents(_userId) {
        return [];
    }
    getEventRegistration(eventId, playerId) {
        return this.eventRegistrations.get(`${eventId}_${playerId}`);
    }
    getAllEventRegistrations(eventId) {
        return Array.from(this.eventRegistrations.values()).filter(r => r.eventId === eventId);
    }
    async createEventRegistration(eventId, playerId, targetGames) {
        const key = `${eventId}_${playerId}`;
        const registration = {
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
            if (player)
                event.players.set(player.id, player);
            await this.persistEvent(eventId);
        }
        else {
            const stmt = this.registrationUpsertStmt(registration);
            await this.client.execute(stmt.sql, stmt.args);
        }
        return registration;
    }
    async updateEventRegistration(eventId, playerId, updates) {
        const key = `${eventId}_${playerId}`;
        const existing = this.eventRegistrations.get(key);
        if (!existing)
            return undefined;
        const updated = { ...existing, ...updates };
        this.eventRegistrations.set(key, updated);
        const event = this.events.get(eventId);
        if (event) {
            event.registrations.set(playerId, updated);
            await this.persistEvent(eventId);
        }
        else {
            const stmt = this.registrationUpsertStmt(updated);
            await this.client.execute(stmt.sql, stmt.args);
        }
        return updated;
    }
    getCompletedGames(eventId) {
        const event = this.events.get(eventId);
        return event?.gameHistory || [];
    }
    async deletePlayer(playerId) {
        const affectedEventIds = [];
        for (const event of this.events.values()) {
            if (event.players.has(playerId) || event.registrations.has(playerId)) {
                affectedEventIds.push(event.id);
                try {
                    event.removePlayer(playerId);
                }
                catch {
                    // If playing, still force-remove from maps for delete
                    event.players.delete(playerId);
                    event.registrations.delete(playerId);
                }
            }
        }
        this.players.delete(playerId);
        for (const key of Array.from(this.eventRegistrations.keys())) {
            if (key.endsWith(`_${playerId}`))
                this.eventRegistrations.delete(key);
        }
        await this.batch([
            { sql: 'DELETE FROM registrations WHERE playerId = ?', args: [playerId] },
            { sql: 'DELETE FROM players WHERE id = ?', args: [playerId] },
        ]);
        for (const eventId of affectedEventIds) {
            await this.persistEvent(eventId);
        }
    }
    async deleteEvent(eventId) {
        this.events.delete(eventId);
        for (const key of Array.from(this.eventRegistrations.keys())) {
            if (key.startsWith(`${eventId}_`))
                this.eventRegistrations.delete(key);
        }
        await this.batch([
            { sql: 'DELETE FROM shared_access WHERE event_id = ?', args: [eventId] },
            { sql: 'DELETE FROM games WHERE eventId = ?', args: [eventId] },
            { sql: 'DELETE FROM registrations WHERE eventId = ?', args: [eventId] },
            { sql: 'DELETE FROM events WHERE id = ?', args: [eventId] },
        ]);
        await SignupStore_1.SignupStore.getInstance().deleteForEvent(eventId);
    }
    async clear() {
        this.players.clear();
        this.events.clear();
        this.eventRegistrations.clear();
        await this.batch([
            { sql: 'DELETE FROM shared_access' },
            { sql: 'DELETE FROM games' },
            { sql: 'DELETE FROM registrations' },
            { sql: 'DELETE FROM players' },
            { sql: 'DELETE FROM events' },
        ]);
    }
}
exports.Database = Database;
//# sourceMappingURL=Database.js.map