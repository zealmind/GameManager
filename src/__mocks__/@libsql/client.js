class MockClient {
  constructor() {
    this.data = {
      players: [],
      events: [],
      registrations: [],
      games: [],
      shared_access: [],
      users: [],
      user_access_log: [],
      signup_sheets: [],
      signup_entries: [],
      player_profiles: [],
      organizer_access: [],
    };
  }

  executeMultiple() {
    return Promise.resolve();
  }

  async batch(stmts) {
    for (const s of stmts) {
      await this.execute(s.sql, s.args || []);
    }
    return [];
  }

  execute(sql, args = []) {
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith('CREATE TABLE') || trimmed.startsWith('ALTER TABLE')) {
      return Promise.resolve({ rows: [], rowsAffected: 0, lastInsertRowid: 0, columns: [] });
    }
    if (trimmed.startsWith('DELETE')) {
      this._delete(sql, args);
      return Promise.resolve({ rows: [], rowsAffected: 0, lastInsertRowid: 0, columns: [] });
    }
    if (trimmed.startsWith('INSERT')) {
      this._upsert(sql, args);
      return Promise.resolve({ rows: [], rowsAffected: 1, lastInsertRowid: 0, columns: [] });
    }
    if (trimmed.startsWith('SELECT')) {
      return Promise.resolve({
        rows: this._select(sql, args),
        rowsAffected: 0,
        lastInsertRowid: 0,
        columns: [],
      });
    }
    if (trimmed.startsWith('UPDATE')) {
      return Promise.resolve({ rows: [], rowsAffected: 1, lastInsertRowid: 0, columns: [] });
    }
    return Promise.resolve({ rows: [], rowsAffected: 0, lastInsertRowid: 0, columns: [] });
  }

  _delete(sql, args) {
    if (sql.includes('FROM user_access_log')) {
      this.data.user_access_log = [];
      return;
    }
    if (sql.includes('FROM signup_sheets')) {
      this.data.signup_sheets = args.length ? this.data.signup_sheets.filter(r => r.event_id !== args[0]) : [];
      return;
    }
    if (sql.includes('FROM signup_entries')) {
      if (!args.length) this.data.signup_entries = [];
      else if (sql.includes('event_id')) this.data.signup_entries = this.data.signup_entries.filter(r => r.event_id !== args[0]);
      else this.data.signup_entries = this.data.signup_entries.filter(r => r.id !== args[0]);
      return;
    }
    if (sql.includes('FROM shared_access')) {
      if (!args.length) this.data.shared_access = [];
      else if (sql.includes('token NOT IN')) {
        const keep = new Set(args.slice(1));
        this.data.shared_access = this.data.shared_access.filter(
          r => r.event_id !== args[0] || keep.has(r.token)
        );
      } else if (sql.includes('event_id')) {
        this.data.shared_access = this.data.shared_access.filter(r => r.event_id !== args[0]);
      } else {
        this.data.shared_access = [];
      }
    } else if (sql.includes('FROM games')) {
      if (!args.length) this.data.games = [];
      else if (sql.includes('id NOT IN')) {
        const keep = new Set(args.slice(1));
        this.data.games = this.data.games.filter(r => r.eventId !== args[0] || keep.has(r.id));
      } else if (sql.includes('eventId')) {
        this.data.games = this.data.games.filter(r => r.eventId !== args[0]);
      } else {
        this.data.games = [];
      }
    } else if (sql.includes('FROM registrations')) {
      if (!args.length) this.data.registrations = [];
      else if (sql.includes('playerId NOT IN')) {
        const keep = new Set(args.slice(1));
        this.data.registrations = this.data.registrations.filter(
          r => r.eventId !== args[0] || keep.has(r.playerId)
        );
      } else if (sql.includes('playerId')) {
        this.data.registrations = this.data.registrations.filter(r => r.playerId !== args[0]);
      } else if (sql.includes('eventId')) {
        this.data.registrations = this.data.registrations.filter(r => r.eventId !== args[0]);
      } else {
        this.data.registrations = [];
      }
    } else if (sql.includes('FROM players')) {
      if (!args.length) this.data.players = [];
      else this.data.players = this.data.players.filter(r => r.id !== args[0]);
    } else if (sql.includes('FROM events')) {
      if (!args.length) this.data.events = [];
      else this.data.events = this.data.events.filter(r => r.id !== args[0]);
    }
  }

  _upsert(sql, args) {
    if (sql.includes('INTO user_access_log')) {
      this.data.user_access_log.push({ user_id: args[0], at: args[1], kind: args[2], method: args[3] ?? null });
      return;
    }
    if (sql.includes('INTO signup_sheets')) {
      const cols = ['event_id', 'token', 'title', 'event_date', 'event_time', 'format_text', 'details', 'fee',
        'payment_info', 'payment_qr', 'capacity', 'is_open', 'created_at', 'updated_at', 'end_time', 'venue', 'city', 'dupr_required'];
      const row = Object.fromEntries(cols.map((c, i) => [c, args[i] ?? null]));
      const idx = this.data.signup_sheets.findIndex(r => r.event_id === row.event_id);
      if (idx >= 0) this.data.signup_sheets[idx] = { ...row, created_at: this.data.signup_sheets[idx].created_at };
      else this.data.signup_sheets.push(row);
      return;
    }
    if (sql.includes('INTO signup_entries')) {
      const cols = ['id', 'event_id', 'name', 'phone', 'payment_status', 'edit_key_hash', 'created_at', 'updated_at', 'paid_at', 'source', 'player_id', 'utr', 'user_id', 'dupr_id'];
      const row = Object.fromEntries(cols.map((c, i) => [c, args[i] ?? null]));
      const idx = this.data.signup_entries.findIndex(r => r.id === row.id);
      if (idx >= 0) this.data.signup_entries[idx] = { ...this.data.signup_entries[idx], ...row, created_at: this.data.signup_entries[idx].created_at };
      else this.data.signup_entries.push(row);
      return;
    }
    if (sql.includes('INTO organizer_access')) {
      const cols = ['user_id', 'status', 'requested_at', 'decided_at', 'decided_by', 'note'];
      const row = Object.fromEntries(cols.map((c, i) => [c, args[i] ?? null]));
      const idx = this.data.organizer_access.findIndex(r => r.user_id === row.user_id);
      if (idx >= 0) this.data.organizer_access[idx] = row;
      else this.data.organizer_access.push(row);
      return;
    }
    if (sql.includes('INTO player_profiles')) {
      const cols = ['user_id', 'name', 'phone', 'dupr_id', 'email', 'created_at', 'updated_at'];
      const row = Object.fromEntries(cols.map((c, i) => [c, args[i] ?? null]));
      const idx = this.data.player_profiles.findIndex(r => r.user_id === row.user_id);
      if (idx >= 0) this.data.player_profiles[idx] = { ...row, created_at: this.data.player_profiles[idx].created_at };
      else this.data.player_profiles.push(row);
      return;
    }
    if (sql.includes('shared_access')) {
      const row = {
        token: args[0],
        event_id: args[1],
        permission: args[2],
        invited_by: args[3],
        created_at: args[4],
      };
      const idx = this.data.shared_access.findIndex(i => i.token === row.token);
      if (idx >= 0) this.data.shared_access[idx] = row;
      else this.data.shared_access.push(row);
    } else if (sql.includes('INTO players')) {
      const row = {
        id: args[0], name: args[1], nick_name: args[2], owner_id: args[3], dupr_id: args[4] ?? null,
        user_id: args[5] ?? null, phone: args[6] ?? null, email: args[7] ?? null,
      };
      const idx = this.data.players.findIndex(i => i.id === row.id);
      if (idx >= 0) this.data.players[idx] = row;
      else this.data.players.push(row);
    } else if (sql.includes('INTO events')) {
      const row = {
        id: args[0],
        name: args[1],
        courts: args[2],
        totalGamesToPlay: args[3],
        startedAt: args[4],
        endedAt: args[5],
        owner_id: args[6],
        format: args[7] ?? 'ROTATING_DOUBLES',
        createdAt: args[8] ?? null,
        koc_state: args[9] ?? null,
        city: args[10] ?? null,
        source: args[11] ?? null,
        leaderboard_review: args[12] ?? null,
        knockout_state: args[13] ?? null,
      };
      const idx = this.data.events.findIndex(i => i.id === row.id);
      if (idx >= 0) this.data.events[idx] = row;
      else this.data.events.push(row);
    } else if (sql.includes('INTO registrations')) {
      const row = {
        eventId: args[0],
        playerId: args[1],
        gamesPlayedCount: args[2],
        status: args[3],
        targetGames: args[4],
        partners: args[5],
        priority: args[6],
        nick_name: args[7] ?? null,
        fixed_partner_id: args[8] ?? null,
        consecutive_games_played: args[9] ?? 0,
        forfeited_games: args[10] ?? 0,
        skip_allotments: args[11] ?? 0,
      };
      const idx = this.data.registrations.findIndex(
        i => i.eventId === row.eventId && i.playerId === row.playerId
      );
      if (idx >= 0) this.data.registrations[idx] = row;
      else this.data.registrations.push(row);
    } else if (sql.includes('INTO games')) {
      const row = {
        id: args[0],
        eventId: args[1],
        gameNumber: args[2],
        courtId: args[3],
        players: args[4],
        scores: args[5],
        createdAt: args[6],
        completed: args[7],
        started: args[8],
        startedAt: args[9],
        completedAt: args[10],
        in_history: args[11],
        round_number: args[12] ?? null,
        winner_team: args[13] ?? null,
        forfeit: args[14] ?? null,
      };
      const idx = this.data.games.findIndex(i => i.id === row.id);
      if (idx >= 0) this.data.games[idx] = row;
      else this.data.games.push(row);
    } else if (sql.includes('INTO users')) {
      const hasProvider = sql.includes('provider_id');
      this.data.users.push({
        id: args[0], email: args[1], name: args[2],
        provider: hasProvider ? args[3] : (args[4] ?? args[3]),
        provider_id: hasProvider ? args[4] : null,
      });
    }
  }

  transaction() {
    return Promise.resolve({
      execute: (sql, args) => this.execute(sql, args),
      batch: (stmts) => this.batch(stmts),
      executeMultiple: () => this.executeMultiple(),
      commit: () => Promise.resolve(),
      rollback: () => Promise.resolve(),
      close: () => {},
      closed: false,
    });
  }

  close() {
    return Promise.resolve();
  }

  _select(sql, args) {
    if (sql.includes('FROM user_access_log')) {
      return this.data.user_access_log
        .filter(r => r.user_id === args[0])
        .sort((a, b) => a.at.localeCompare(b.at));
    }
    if (sql.includes('FROM signup_sheets')) return this.data.signup_sheets;
    if (sql.includes('FROM signup_entries')) return this.data.signup_entries;
    if (sql.includes('FROM player_profiles')) return this.data.player_profiles;
    if (sql.includes('FROM organizer_access')) return this.data.organizer_access;
    if (sql.includes('FROM players')) return this.data.players;
    if (sql.includes('FROM events')) return this.data.events;
    if (sql.includes('FROM registrations')) return this.data.registrations;
    if (sql.includes('FROM games')) return this.data.games;
    if (sql.includes('FROM shared_access')) return this.data.shared_access;
    if (sql.includes('FROM users')) {
      if (sql.includes('provider_id = ?')) {
        return this.data.users.filter(u => u.provider === args[0] && u.provider_id === args[1]);
      }
      if (sql.includes('LOWER(email) = LOWER(?)')) {
        return this.data.users.filter(u => String(u.email).toLowerCase() === String(args[0]).toLowerCase());
      }
      if (args?.[0]) {
        return this.data.users.filter(u => u.email === args[0] || u.id === args[0]);
      }
      return this.data.users;
    }
    return [];
  }
}

function createClient() {
  return new MockClient();
}

module.exports = {
  createClient,
  MockClient,
};
