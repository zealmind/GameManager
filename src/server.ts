import express from 'express';
import cors from 'cors';
import eventRoutes from './routes/eventRoutes';
import playerRoutes from './routes/playerRoutes';
import gameRoutes from './routes/gameRoutes';
import authRoutes from './routes/authRoutes';
import kocRoutes from './routes/kocRoutes';
import signupRoutes, { publicSignupRoutes } from './routes/signupRoutes';
import profileRoutes from './routes/profileRoutes';
import leaderboardRoutes from './routes/leaderboardRoutes';
import importRoutes from './routes/importRoutes';
import leaderboardReviewRoutes from './routes/leaderboardReviewRoutes';
import { myOrganizerRoutes, organizerAdminRoutes } from './routes/organizerRoutes';
import path from 'node:path';

import { Database } from './storage/Database';

const app = express();
const PORT = process.env.PORT || 0;

app.use(cors());

// Results sheets can exceed the default body limit, so this route parses its own body first.
app.use('/admin/import', express.json({ limit: '5mb' }), importRoutes);

// 1mb allows a payment QR image on the signup sheet
app.use(express.json({ limit: '1mb' }));

// Public token resolution
app.get('/share/:token', (req, res) => {
  try {
    const token = req.params.token as string;
    const db = Database.getInstance();
    const access = db.resolveShareToken(token);
    if (!access) {
      return res.status(404).json({ error: 'Invalid or expired share link' });
    }
    res.json({ eventId: access.eventId, permission: access.permission });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Public signup sheet (no login; signed-in players can enrol with their profile)
app.use('/public/signups', publicSignupRoutes);

// A signed-in player's own profile, and their request to become an organiser
app.use('/me/profile', profileRoutes);
app.use('/me/organizer', myOrganizerRoutes);

// Super user: approve organiser requests
app.use('/admin/organizers', organizerAdminRoutes);

// Public leaderboard across all events (no login)
app.use('/public/leaderboard', leaderboardRoutes);

// Super user: approve ended events for the leaderboard
app.use('/admin/leaderboard', leaderboardReviewRoutes);

// Serve static frontend
app.use(express.static(path.join(process.cwd(), 'public')));

// Public auth routes
app.use('/auth', authRoutes);

// API info endpoint
app.get('/api', (req, res) => {
  let version = 'unknown';
  try {
    const versionData = JSON.parse(require('fs').readFileSync(path.join(process.cwd(), 'public', 'version.json'), 'utf8'));
    version = `${versionData.major}.${versionData.minor}.${versionData.patch}`;
  } catch {}
  res.json({
    message: 'GameManager API is running',
    version,
    endpoints: {
      auth: {
        register: 'POST /auth/register',
        login: 'POST /auth/login',
        me: 'GET /auth/me',
        google: 'GET /auth/google'
      },
      events: {
        create: 'POST /events',
        list: 'GET /events',
        get: 'GET /events/:eventId',
        rename: 'PATCH /events/:eventId',
        copy: 'POST /events/:eventId/copy',
        status: 'GET /events/:eventId/status'
      },
      players: {
        create: 'POST /players',
        get: 'GET /players/:playerId',
        update: 'PATCH /players/:playerId',
        register: 'POST /events/:eventId/players',
        updateStatus: 'PATCH /events/:eventId/players/:playerId'
      },
      games: {
        schedule: 'POST /events/:eventId/schedule',
        score: 'POST /events/:eventId/games/:gameId/score',
        list: 'GET /events/:eventId/games'
      }
    }
  });
});

app.use('/events', eventRoutes);
app.use('/players', playerRoutes);
app.use('/events', playerRoutes);
app.use('/events', gameRoutes);
app.use('/events', kocRoutes);
app.use('/events', signupRoutes);

// Serve app shell for SPA routes (skip if it looks like an asset request)
app.get('*', (req, res) => {
  if (req.path.includes('.')) {
    return res.status(404).send('Not found');
  }
  res.sendFile(path.join(process.cwd(), 'public', 'index.html'));
});

export default app;
