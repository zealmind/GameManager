import crypto from 'node:crypto';
import { Event, normalizeCity, CITY_MAX_LENGTH, type EventFormat } from '../models/Event';
import type { Game } from '../models/Game';
import type { Player } from '../models/Player';
import type { Database } from '../storage/Database';

/**
 * Import match results in DUPR's bulk-upload layout (one match per row):
 *   matchType, event, date, playerA1, playerA1DuprId, …, playerB2DuprId,
 *   teamAGame1, teamBGame1 … teamAGame5, teamBGame5, location, scoreType
 *
 * Rows with the same event name + date become one ended event (source = IMPORT).
 * Every game in a match row becomes one completed game, so it feeds the public
 * leaderboard exactly like games played in the app.
 *
 * Re-importing is safe: event and game ids are derived from their content, so
 * games already imported are reported as duplicates and skipped.
 */

export const IMPORT_MAX_ROWS = 5000;
const MAX_GAMES_PER_MATCH = 5;

export type ImportRow = Record<string, unknown>;

export interface ImportOptions {
  /** Overrides the city derived from each row's location. */
  city?: string;
}

interface SidePlayer { name: string; duprId: string }

interface ParsedMatch {
  line: number;
  eventName: string;
  date: string; // YYYY-MM-DD
  singles: boolean;
  sideA: SidePlayer[];
  sideB: SidePlayer[];
  games: Array<[number, number]>;
  city?: string;
}

export interface ImportSummary {
  committed: boolean;
  errors: Array<{ line: number; message: string }>;
  events: Array<{
    name: string;
    date: string;
    type: 'Singles' | 'Doubles';
    city: string;
    games: number;
    newGames: number;
    duplicateGames: number;
    exists: boolean;
  }>;
  players: {
    matched: number;
    created: Array<{ name: string; duprId: string }>;
    withoutDupr: string[];
  };
  totals: { rows: number; games: number; newGames: number; duplicateGames: number };
}

const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

function cell(row: Record<string, unknown>, key: string): string {
  const v = row[key.toLowerCase()];
  if (v === undefined || v === null) return '';
  return String(v).replace(/�/g, '-').replace(/\s+/g, ' ').trim();
}

/** Accepts YYYY-MM-DD (or with /), DD-MM-YYYY / DD/MM/YYYY, and Excel serial day numbers. */
export function parseImportDate(raw: string): string | undefined {
  const s = raw.trim();
  let y: number, m: number, d: number;
  let match = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) {
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if (/^\d{5}(\.\d+)?$/.test(s)) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86400000);
    [y, m, d] = [dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()];
  } else {
    return undefined;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined;
  if (y < 2000 || y > 2100) return undefined;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "goPlay sports hub, Chennai" → Chennai; "goPlay, Chennai, India" → Chennai. */
export function cityFromLocation(location: string): string | undefined {
  const parts = location.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) return undefined;
  const city = parts.length >= 3 ? parts[parts.length - 2] : parts[parts.length - 1];
  const normalized = normalizeCity(city);
  return normalized === 'invalid' ? undefined : normalized;
}

function parseScore(raw: string): number | undefined {
  if (!/^\d{1,3}$/.test(raw)) return undefined;
  return Number(raw);
}

function parseRows(rows: ImportRow[], options: ImportOptions): { matches: ParsedMatch[]; errors: ImportSummary['errors'] } {
  const matches: ParsedMatch[] = [];
  const errors: ImportSummary['errors'] = [];

  rows.forEach((original, i) => {
    const line = i + 2; // header is line 1
    const row: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(original || {})) row[String(k).trim().toLowerCase()] = v;
    if (Object.values(row).every(v => String(v ?? '').trim() === '')) return; // blank line

    const fail = (message: string) => errors.push({ line, message });

    const typeRaw = cell(row, 'matchType').toUpperCase();
    const singles = typeRaw === 'S' || typeRaw === 'SINGLES';
    if (!singles && typeRaw !== 'D' && typeRaw !== 'DOUBLES') return fail('matchType must be S or D');

    const eventName = cell(row, 'event');
    if (!eventName) return fail('event name is missing');
    if (eventName.length > 120) return fail('event name is longer than 120 characters');

    const date = parseImportDate(cell(row, 'date'));
    if (!date) return fail(`date "${cell(row, 'date')}" is not a valid date (use YYYY-MM-DD)`);

    const side = (slots: string[]): SidePlayer[] | string => {
      const out: SidePlayer[] = [];
      for (const slot of slots) {
        const name = cell(row, slot);
        const duprId = cell(row, `${slot}DuprId`).toUpperCase();
        if (!name && !duprId) return `${slot} is missing`;
        if (name.length > 80) return `${slot} name is too long`;
        out.push({ name: name || duprId, duprId });
      }
      return out;
    };
    const sideA = side(singles ? ['playerA1'] : ['playerA1', 'playerA2']);
    if (typeof sideA === 'string') return fail(sideA);
    const sideB = side(singles ? ['playerB1'] : ['playerB1', 'playerB2']);
    if (typeof sideB === 'string') return fail(sideB);
    if (singles && (cell(row, 'playerA2') || cell(row, 'playerB2'))) {
      return fail('singles match has a second player on a side');
    }

    const ids = [...sideA, ...sideB].map(p => (p.duprId ? `d:${p.duprId}` : `n:${p.name.toLowerCase()}`));
    if (new Set(ids).size !== ids.length) return fail('the same player appears twice in this match');

    const games: Array<[number, number]> = [];
    for (let g = 1; g <= MAX_GAMES_PER_MATCH; g++) {
      const aRaw = cell(row, `teamAGame${g}`);
      const bRaw = cell(row, `teamBGame${g}`);
      if (!aRaw && !bRaw) continue;
      const a = parseScore(aRaw);
      const b = parseScore(bRaw);
      if (a === undefined || b === undefined) return fail(`game ${g} needs a whole-number score for both teams`);
      if (a === b) return fail(`game ${g} is a tie (${a}-${b})`);
      games.push([a, b]);
    }
    if (!games.length) return fail('no game scores');

    const city = options.city || cityFromLocation(cell(row, 'location'));
    matches.push({ line, eventName, date, singles, sideA, sideB, games, city });
  });

  return { matches, errors };
}

const eventKey = (m: ParsedMatch) => `${m.eventName.toLowerCase()}|${m.date}|${m.singles ? 'S' : 'D'}`;
const eventIdFor = (key: string) => `imp-${sha(key).slice(0, 24)}`;
const playerKey = (p: SidePlayer) => (p.duprId ? `d:${p.duprId}` : `n:${p.name.toLowerCase()}`);

export async function importResults(
  db: Database,
  ownerId: string,
  rows: ImportRow[],
  options: ImportOptions,
  commit: boolean
): Promise<ImportSummary> {
  const summary: ImportSummary = {
    committed: false,
    errors: [],
    events: [],
    players: { matched: 0, created: [], withoutDupr: [] },
    totals: { rows: rows.length, games: 0, newGames: 0, duplicateGames: 0 },
  };

  if (options.city !== undefined) {
    const city = normalizeCity(options.city);
    if (city === 'invalid') {
      summary.errors.push({ line: 0, message: `City must be at most ${CITY_MAX_LENGTH} characters` });
      return summary;
    }
    options = { ...options, city };
  }

  const { matches, errors } = parseRows(rows, options);
  summary.errors = errors;

  // Players: match by DUPR ID across all users, else by name among the importer's players.
  const resolved = new Map<string, Player | undefined>();
  const toCreate = new Map<string, SidePlayer>();
  for (const m of matches) {
    for (const p of [...m.sideA, ...m.sideB]) {
      const key = playerKey(p);
      if (resolved.has(key)) continue;
      const existing = p.duprId ? db.findPlayerByDuprId(p.duprId, ownerId) : db.findPlayerByName(p.name, ownerId);
      resolved.set(key, existing);
      if (!existing) toCreate.set(key, p);
    }
  }
  summary.players.matched = [...resolved.values()].filter(Boolean).length;
  summary.players.created = [...toCreate.values()].map(p => ({ name: p.name, duprId: p.duprId }));
  summary.players.withoutDupr = [...new Set(matches.flatMap(m => [...m.sideA, ...m.sideB]).filter(p => !p.duprId).map(p => p.name))];

  // Plan games per event; ids come from content so a re-upload finds the same ids.
  interface PlannedGame { id: string; match: ParsedMatch; scores: [number, number]; isNew: boolean }
  const groups = new Map<string, { first: ParsedMatch; games: PlannedGame[] }>();
  const occurrences = new Map<string, number>();
  for (const m of matches) {
    const key = eventKey(m);
    const group = groups.get(key) || { first: m, games: [] };
    groups.set(key, group);
    const existingEvent = db.getEvent(eventIdFor(key));
    const existingIds = new Set((existingEvent?.gameHistory || []).map(g => g.id));
    const a = m.sideA.map(playerKey).sort().join('+');
    const b = m.sideB.map(playerKey).sort().join('+');
    m.games.forEach((scores, gi) => {
      // Order sides so the same match entered as B-vs-A is still a duplicate.
      const [left, right, ls, rs] = a <= b ? [a, b, scores[0], scores[1]] : [b, a, scores[1], scores[0]];
      const fingerprint = `${key}|${left}|${right}|${gi + 1}|${ls}-${rs}`;
      const n = (occurrences.get(fingerprint) || 0) + 1;
      occurrences.set(fingerprint, n);
      const id = `imp-g-${sha(`${fingerprint}#${n}`).slice(0, 24)}`;
      group.games.push({ id, match: m, scores, isNew: !existingIds.has(id) });
    });
  }

  for (const [key, group] of groups) {
    const newGames = group.games.filter(g => g.isNew).length;
    summary.events.push({
      name: group.first.eventName,
      date: group.first.date,
      type: group.first.singles ? 'Singles' : 'Doubles',
      city: db.getEvent(eventIdFor(key))?.city || group.first.city || '',
      games: group.games.length,
      newGames,
      duplicateGames: group.games.length - newGames,
      exists: !!db.getEvent(eventIdFor(key)),
    });
    summary.totals.games += group.games.length;
    summary.totals.newGames += newGames;
  }
  summary.totals.duplicateGames = summary.totals.games - summary.totals.newGames;

  // All-or-nothing: fix the sheet and re-upload rather than half-importing.
  if (!commit || summary.errors.length > 0 || summary.totals.newGames === 0) return summary;

  for (const [key, p] of toCreate) {
    let player: Player;
    try {
      player = await db.createPlayer(p.name, ownerId, p.duprId || undefined);
    } catch {
      // Importer already has a different player with this name.
      player = await db.createPlayer(`${p.name} (${p.duprId || 'import'})`, ownerId, p.duprId || undefined);
    }
    resolved.set(key, player);
  }

  for (const [key, group] of groups) {
    const fresh = group.games.filter(g => g.isNew);
    if (!fresh.length) continue;

    const id = eventIdFor(key);
    let event = db.getEvent(id);
    const isNewEvent = !event;
    if (!event) {
      const format: EventFormat = group.first.singles ? 'SINGLES_ROUND_ROBIN' : 'ROTATING_DOUBLES';
      event = new Event(group.first.eventName, 1, 1, format);
      event.id = id;
      event.source = 'IMPORT';
      if (group.first.city) event.city = group.first.city;
      const day = new Date(`${group.first.date}T06:00:00Z`);
      event.createdAt = day;
      event.startedAt = day;
      event.endedAt = day;
    }

    const base = new Date(`${group.first.date}T06:00:00Z`).getTime();
    for (const planned of fresh) {
      const team1 = planned.match.sideA.map(p => resolved.get(playerKey(p))!);
      const team2 = planned.match.sideB.map(p => resolved.get(playerKey(p))!);
      for (const player of [...team1, ...team2]) {
        if (!event.players.has(player.id)) event.addPlayer(player);
      }
      const gameNumber = event.nextGameNumber++;
      const at = new Date(base + gameNumber * 60000);
      const game: Game = {
        id: planned.id,
        eventId: event.id,
        gameNumber,
        courtId: 1,
        players: { team1: team1.map(p => p.id), team2: team2.map(p => p.id) },
        scores: planned.scores,
        createdAt: at,
        completed: true,
        started: true,
        startedAt: at,
        completedAt: at,
      };
      event.gameHistory.push(game);
      for (const pid of [...game.players.team1, ...game.players.team2]) {
        const reg = event.registrations.get(pid)!;
        reg.gamesPlayedCount += 1;
        reg.status = 'FULLFILLED';
      }
    }
    const maxGames = Math.max(1, ...[...event.registrations.values()].map(r => r.gamesPlayedCount));
    event.totalGamesToPlay = maxGames;
    for (const reg of event.registrations.values()) reg.targetGames = maxGames;
    event.assignNickNames();

    if (isNewEvent) await db.saveNewEvent(event, ownerId);
    else await db.persistEvent(event.id);
  }

  summary.committed = true;
  return summary;
}
