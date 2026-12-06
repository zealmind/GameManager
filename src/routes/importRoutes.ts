import { Router } from 'express';
import { Database } from '../storage/Database';
import { authenticate, requireSuperUser, AuthenticatedRequest } from '../middleware/auth';
import { importResults, IMPORT_MAX_ROWS } from '../services/ResultsImportService';

/** Super-user import of DUPR-format results sheets into ended events. */
const router = Router();

// POST /admin/import/results  { eventName: string, rows: object[], city?: string, commit?: boolean }
// All rows go into one event (created, or added to if the importer already has an
// imported event with that name). commit=false (default) returns a preview;
// commit=true writes, all-or-nothing.
router.post('/results', authenticate, requireSuperUser, async (req: AuthenticatedRequest, res) => {
  try {
    const { rows, city, commit, eventName } = req.body || {};
    if (typeof eventName !== 'string' || !eventName.trim()) {
      return res.status(400).json({ error: 'Enter an event name' });
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'No rows found in the sheet' });
    }
    if (rows.length > IMPORT_MAX_ROWS) {
      return res.status(400).json({ error: `A sheet can have at most ${IMPORT_MAX_ROWS} rows` });
    }
    if (city !== undefined && city !== null && typeof city !== 'string') {
      return res.status(400).json({ error: 'city must be text' });
    }
    const reviewer = `${req.user!.name} <${req.user!.email}>`;
    const summary = await importResults(
      Database.getInstance(),
      req.user!.id,
      rows,
      city ? { eventName, city, reviewer } : { eventName, reviewer },
      commit === true
    );
    res.json(summary);
  } catch (err) {
    console.error('Results import failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
