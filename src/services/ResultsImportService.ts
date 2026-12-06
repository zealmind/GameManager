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
 * All rows of one upload go into ONE event, named by the importer. If the importer
 * already has an imported event with that name, the games are added to it.
 * Each game keeps its own date, so year/quarter leaderboard filters stay exact.
 *
 * Duplicates are skipped: a game with the same day, venue, players on each side,
 * game number and score as one already in the sheet or in ANY offline event
 * (whatever its name) is reported and not imported again.
 */

export const IMPORT_MAX_ROWS = 5000;
export const EVENT_NAME_MAX_LENGTH = 120;
const MAX_GAMES_PER_MATCH = 5;

export type ImportRow = Record<string, unknown>;

export interface ImportOptions {
  /** Name of the event all games go into (created if it doesn't exist). */
  eventName: string;
  /** Overrides the city derived from the sheet's location column. */
  city?: string;
  /** Who is importing (recorded as the leaderboard approver of a new event). */
  reviewer?: string;
}

interface SidePlayer { name: string; duprId: string }

interface ParsedMatch {
  line: number;
  date: string; // YYYY-MM-DD
  /** Normalised location text; part of the duplicate check. */
  venue: string;
  singles: boolean;
  sideA: SidePlayer[];
  sideB: SidePlayer[];
  games: Array<[number, number]>;
  city?: string;
}

export interface ImportSummary {
  committed: boolean;
  errors: Array<{ line: number; message: string }>;
  event: {
    name: string;
    exists: boolean;
    type: 'Singles' | 'Doubles' | 'Singles & Doubles' | '';
    city: string;
    dateFrom: string;
    dateTo: string;
  };
  players: {
    matched: number;
    created: Array<{ name: string; duprId: string }>;
    withoutDupr: string[];
  };
  totals: { rows: number; games: number; newGames: number; duplicateGames: number };
  /** Games skipped as duplicates (first 200), so the importer can see why. */
  duplicates: Array<{ line: number; match: string; score: string; reason: string }>;
}

const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex');
const nameKey = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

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

function parseRows(rows: ImportRow[]): { matches: ParsedMatch[]; errors: ImportSummary['errors'] } {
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

    const ids = [...sideA, ...sideB].map(playerKey);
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

    matches.push({
      line,
      venue: nameKey(cell(row, 'location')),
      date,
      singles,
      sideA,
      sideB,
      games,
      city: cityFromLocation(cell(row, 'location')),
    });
  });

  return { matches, errors };
}

function playerKey(p: SidePlayer): string {
  return p.duprId ? `d:${p.duprId}` : `n:${p.name.toLowerCase()}`;
}

const dayStart = (date: string) => new Date(`${date}T06:00:00Z`);

/** The importer's existing event with this name (case/space-insensitive), if any. */
function findOwnEventByName(db: Database, ownerId: string, name: string): Event | undefined {
  const key = nameKey(name);
  return db.getEventsByOwner(ownerId).find(e => nameKey(e.name) === key);
}

export async function importResults(
  db: Database,
  ownerId: string,
  rows: ImportRow[],
  options: ImportOptions,
  commit: boolean
): Promise<ImportSummary> {
  const eventName = (options.eventName || '').trim().replace(/\s+/g, ' ');
  const summary: ImportSummary = {
    committed: false,
    errors: [],
    event: { name: eventName, exists: false, type: '', city: '', dateFrom: '', dateTo: '' },
    players: { matched: 0, created: [], withoutDupr: [] },
    totals: { rows: rows.length, games: 0, newGames: 0, duplicateGames: 0 },
    duplicates: [],
  };

  if (!eventName) {
    summary.errors.push({ line: 0, message: 'Enter an event name' });
    return summary;
  }
  if (eventName.length > EVENT_NAME_MAX_LENGTH) {
    summary.errors.push({ line: 0, message: `Event name must be at most ${EVENT_NAME_MAX_LENGTH} characters` });
    return summary;
  }
  let cityOverride: string | undefined;
  if (options.city !== undefined) {
    const city = normalizeCity(options.city);
    if (city === 'invalid') {
      summary.errors.push({ line: 0, message: `City must be at most ${CITY_MAX_LENGTH} characters` });
      return summary;
    }
    cityOverride = city;
  }

  const existing = findOwnEventByName(db, ownerId, eventName);
  if (existing && existing.source !== 'IMPORT') {
    summary.errors.push({
      line: 0,
      message: `"${existing.name}" is an event run in the app. Choose a different name so imported games stay separate.`,
    });
    return summary;
  }
  const eventId = existing?.id || `imp-${sha(`${ownerId}|${nameKey(eventName)}`).slice(0, 24)}`;

  const { matches, errors } = parseRows(rows);
  summary.errors.push(...errors);

  // Players: match by DUPR ID across all users, else by name among the importer's players.
  const resolved = new Map<string, Player | undefined>();
  const toCreate = new Map<string, SidePlayer>();
  for (const m of matches) {
    for (const p of [...m.sideA, ...m.sideB]) {
      const key = playerKey(p);
      if (resolved.has(key)) continue;
      const found = p.duprId ? db.findPlayerByDuprId(p.duprId, ownerId) : db.findPlayerByName(p.name, ownerId);
      resolved.set(key, found);
      if (!found) toCreate.set(key, p);
    }
  }
  summary.players.matched = [...resolved.values()].filter(Boolean).length;
  summary.players.created = [...toCreate.values()].map(p => ({ name: p.name, duprId: p.duprId }));
  summary.players.withoutDupr = [...new Set(matches.flatMap(m => [...m.sideA, ...m.sideB]).filter(p => !p.duprId).map(p => p.name))];

  // A game is a duplicate when the same day, venue, players on each side, game number
  // and score were already imported — in this sheet or in ANY offline event, whatever
  // its name. The game id is derived from exactly those facts.
  interface PlannedGame { id: string; match: ParsedMatch; scores: [number, number]; isNew: boolean }
  const importedIn = new Map<string, string>(); // game id → event name
  for (const e of db.getAllEvents()) {
    if (e.source !== 'IMPORT') continue;
    for (const g of e.gameHistory) importedIn.set(g.id, e.name);
  }
  const seenInSheet = new Map<string, number>(); // game id → first line
  const planned: PlannedGame[] = [];
  const describe = (m: ParsedMatch) =>
    `${m.sideA.map(p => p.name).join(' / ')} vs ${m.sideB.map(p => p.name).join(' / ')}`;
  for (const m of matches) {
    const a = m.sideA.map(playerKey).sort().join('+');
    const b = m.sideB.map(playerKey).sort().join('+');
    m.games.forEach((scores, gi) => {
      // Order sides so the same match entered as B-vs-A is still a duplicate.
      const [left, right, ls, rs] = a <= b ? [a, b, scores[0], scores[1]] : [b, a, scores[1], scores[0]];
      const id = `imp-g-${sha(`${m.date}|${m.venue}|${left}|${right}|${gi + 1}|${ls}-${rs}`).slice(0, 24)}`;
      let reason = '';
      if (seenInSheet.has(id)) reason = `same as line ${seenInSheet.get(id)} of this sheet`;
      else if (importedIn.has(id)) reason = `already imported in "${importedIn.get(id)}"`;
      else seenInSheet.set(id, m.line);
      if (reason && summary.duplicates.length < 200) {
        summary.duplicates.push({
          line: m.line,
          match: describe(m),
          score: `${scores[0]}-${scores[1]}${m.games.length > 1 ? ` (game ${gi + 1})` : ''}`,
          reason,
        });
      }
      planned.push({ id, match: m, scores, isNew: !reason });
    });
  }

  // Only players and dates of games that will actually be added matter from here on.
  const newGames = planned.filter(g => g.isNew);
  const neededKeys = new Set(newGames.flatMap(g => [...g.match.sideA, ...g.match.sideB].map(playerKey)));
  for (const key of [...toCreate.keys()]) if (!neededKeys.has(key)) toCreate.delete(key);
  summary.players.created = [...toCreate.values()].map(p => ({ name: p.name, duprId: p.duprId }));

  const dates = (newGames.length ? newGames.map(g => g.match.date) : matches.map(m => m.date)).sort();
  // Shown range = the event's span after import (existing days + new games' days).
  const isoDay = (d?: Date) => (d ? new Date(d).toISOString().slice(0, 10) : undefined);
  const spanDates = [...dates, isoDay(existing?.startedAt), isoDay(existing?.endedAt)]
    .filter((d): d is string => !!d)
    .sort();
  const hasSingles = matches.some(m => m.singles);
  const hasDoubles = matches.some(m => !m.singles);
  summary.event = {
    name: existing?.name || eventName,
    exists: !!existing,
    type: hasSingles && hasDoubles ? 'Singles & Doubles' : hasSingles ? 'Singles' : hasDoubles ? 'Doubles' : '',
    city: cityOverride || existing?.city || matches.find(m => m.city)?.city || '',
    dateFrom: spanDates[0] || '',
    dateTo: spanDates[spanDates.length - 1] || '',
  };
  summary.totals.games = planned.length;
  summary.totals.newGames = newGames.length;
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

  let event = existing;
  if (!event) {
    const format: EventFormat = hasSingles && !hasDoubles ? 'SINGLES_ROUND_ROBIN' : 'ROTATING_DOUBLES';
    event = new Event(eventName, 1, 1, format);
    event.id = eventId;
    event.source = 'IMPORT';
    // Only super users can import, so a new offline event is approved for the leaderboard by its importer.
    event.leaderboardReview = {
      status: 'APPROVED',
      by: options.reviewer || 'Importer',
      at: new Date().toISOString(),
      note: 'Approved on import',
    };
  }
  if (summary.event.city) event.city = summary.event.city;

  // Event spans its earliest to latest game day.
  const first = dayStart(dates[0]);
  const last = dayStart(dates[dates.length - 1]);
  if (!event.startedAt || first < event.startedAt) event.startedAt = first;
  if (!event.endedAt || last > event.endedAt) event.endedAt = last;
  if (!existing) event.createdAt = event.startedAt;

  for (const p of newGames) {
    const team1 = p.match.sideA.map(s => resolved.get(playerKey(s))!);
    const team2 = p.match.sideB.map(s => resolved.get(playerKey(s))!);
    for (const player of [...team1, ...team2]) {
      if (!event.players.has(player.id)) event.addPlayer(player);
    }
    const gameNumber = event.nextGameNumber++;
    // Sheet order within the day; each game keeps its own date for leaderboard filters.
    const at = new Date(dayStart(p.match.date).getTime() + gameNumber * 60000);
    const game: Game = {
      id: p.id,
      eventId: event.id,
      gameNumber,
      courtId: 1,
      players: { team1: team1.map(x => x.id), team2: team2.map(x => x.id) },
      scores: p.scores,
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

  if (existing) await db.persistEvent(event.id);
  else await db.saveNewEvent(event, ownerId);

  summary.committed = true;
  return summary;
}
