import { Router } from 'express';
import { Database } from '../storage/Database';
import { buildLeaderboard, type LeaderboardFilters } from '../services/LeaderboardService';

/** Public (no login) leaderboard across all users' events, DUPR-ID players only. */
const router = Router();

function parseFilters(query: Record<string, unknown>): LeaderboardFilters | { error: string } {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

  const type = str(query.type) || 'doubles';
  if (type !== 'doubles' && type !== 'singles') return { error: 'type must be doubles or singles' };

  const filters: LeaderboardFilters = { type };

  const yearRaw = str(query.year);
  if (yearRaw) {
    const year = Number(yearRaw);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return { error: 'Invalid year' };
    filters.year = year;
  }

  const quarterRaw = str(query.quarter);
  if (quarterRaw) {
    const quarter = Number(quarterRaw);
    if (![1, 2, 3, 4].includes(quarter)) return { error: 'quarter must be 1-4' };
    if (filters.year === undefined) return { error: 'Choose a year to filter by quarter' };
    filters.quarter = quarter as 1 | 2 | 3 | 4;
  }

  const city = str(query.city);
  if (city) {
    if (city.length > 60) return { error: 'Invalid city' };
    filters.city = city;
  }

  return filters;
}

router.get('/', (req, res) => {
  try {
    const filters = parseFilters(req.query as Record<string, unknown>);
    if ('error' in filters) return res.status(400).json({ error: filters.error });
    const db = Database.getInstance();
    const result = buildLeaderboard(db.getAllEvents(), id => db.getPlayer(id), filters, userId => db.getAccountPlayer(userId));
    res.set('Cache-Control', 'public, max-age=60');
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
