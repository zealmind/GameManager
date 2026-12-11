const API_BASE = (window.__API_BASE__ && window.__API_BASE__.replace(/\/$/, '')) || window.location.origin;
let currentEventId = null;
const deadlockCourtErrors = new Map();
const allotmentCourtWarnings = new Map();
let currentCompletedGamesFilter = '';
let currentUser = null;
let accessMode = null; // null | 'viewer' | 'moderator'
let accessToken = null;
let eventDetailPollInterval = null;
/** Prevents overlapping event-detail fetches from stacking during poll. */
let eventDetailLoadInFlight = false;
/** Active event-detail tab id (field | leaderboard | players | stats | matchups). */
let currentEventDetailTab = null;
const localGameScores = new Map();
/** Completed-game score edit panel currently open (blocks poll refresh). */
let editingCompletedScoreGameId = null;
/** In-progress court score editor currently open (blocks poll refresh). */
let editingCourtScoreGameId = null;
/** Snapshot of scores when court editor opened (for discard). */
let courtScoreEditSnapshot = null;
/** Native Game Stats <select> pickers often blur while open; pause polls until this time. */
let gameStatsFilterBusyUntil = 0;
const GAME_STATS_FILTER_BUSY_MS = 30000;

const THUMB_UP_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M2 10h5v12H2zM9 22h8.2c1 0 1.9-.7 2.1-1.7l1.5-8.2c.3-1.4-.8-2.6-2.2-2.6H14V5.2C14 3.4 12.6 2 10.8 2c-.3 0-.6.2-.7.5L7.3 9.2A3 3 0 0 0 9 11.2V22z"/></svg>';
const THUMB_DOWN_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M22 14h-5V2h5zM15 2H6.8c-1 0-1.9.7-2.1 1.7L3.2 11.9c-.3 1.4.8 2.6 2.2 2.6H10v4.3C10 20.6 11.4 22 13.2 22c.3 0 .6-.2.7-.5l2.8-6.7A3 3 0 0 0 15 12.8V2z"/></svg>';
const ENDED_EVENT_LOCK_SVG = '<svg class="event-ended-lock-icon" viewBox="0 0 24 24" width="44" height="44" aria-hidden="true"><path fill="currentColor" d="M17 8h-1V6a4 4 0 0 0-8 0v2H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-3-2a2 2 0 0 1 4 0v2h-4V6zm-1 9a2 2 0 1 1-4 0 2 2 0 0 1 4 0z"/></svg>';

function getGameLocalScore(gameId, teamIndex) {
    const entry = localGameScores.get(gameId);
    if (entry !== undefined) {
        const val = teamIndex === 0 ? entry.team1 : entry.team2;
        return val !== undefined && val !== null ? val : null;
    }
    return null;
}

function setGameLocalScore(gameId, team1, team2) {
    const existing = localGameScores.get(gameId) || {};
    if (team1 !== undefined) existing.team1 = team1;
    if (team2 !== undefined) existing.team2 = team2;
    localGameScores.set(gameId, existing);
}

function isScoreEditingActive() {
    if (editingCompletedScoreGameId || editingCourtScoreGameId) return true;
    const el = document.activeElement;
    return !!(el && el.classList?.contains('score-input') && el.closest('#event-detail'));
}

function markGameStatsFilterBusy() {
    gameStatsFilterBusyUntil = Date.now() + GAME_STATS_FILTER_BUSY_MS;
}

function clearGameStatsFilterBusy() {
    gameStatsFilterBusyUntil = 0;
}

function isGameStatsFilterActive() {
    if (Date.now() < gameStatsFilterBusyUntil) return true;
    const el = document.activeElement;
    return !!(el && el.id === 'completed-games-player-filter');
}

function bindCompletedGamesPlayerFilter(eventId) {
    const completedGamesFilter = document.getElementById('completed-games-player-filter');
    if (!completedGamesFilter) return;
    const markBusy = () => markGameStatsFilterBusy();
    completedGamesFilter.addEventListener('pointerdown', markBusy);
    completedGamesFilter.addEventListener('focus', markBusy);
    completedGamesFilter.addEventListener('keydown', markBusy);
    completedGamesFilter.addEventListener('change', (e) => {
        clearGameStatsFilterBusy();
        currentCompletedGamesFilter = e.target.value;
        loadEventDetail(eventId);
    });
}

/** Skip background refresh while the user is editing scores or choosing a Game Stats player. */
function shouldSkipEventDetailRefresh() {
    return isScoreEditingActive() || isGameStatsFilterActive();
}

/**
 * Put a button into a loading state and optionally show a spinner + label.
 * Returns a restore function — call it to undo the loading state.
 *   const restore = setButtonLoading(btn, 'Saving...');
 *   try { ... } finally { restore(); }
 */
function setButtonLoading(btn, label) {
    if (!btn) return () => {};
    const prevText = btn.innerHTML;
    const prevDisabled = btn.disabled;
    const spinnerClass = btn.classList.contains('btn-primary') ||
                         btn.classList.contains('btn-success') ||
                         btn.classList.contains('btn-danger') ||
                         btn.classList.contains('btn-warning')
        ? 'btn-spinner'
        : 'btn-spinner btn-spinner--dark';
    btn.disabled = true;
    btn.classList.add('btn-loading');
    if (label) {
        btn.innerHTML = `<span class="${spinnerClass}"></span> ${label}`;
    } else {
        btn.innerHTML = `<span class="${spinnerClass}"></span>`;
    }
    return function restore() {
        btn.disabled = prevDisabled;
        btn.classList.remove('btn-loading');
        btn.innerHTML = prevText;
    };
}

/**
 * Set the whole page to "wait" cursor while an async action is in-flight.
 * Returns a restore function.
 */
function beginActionFlight() {
    document.body.classList.add('action-in-flight');
    return function end() {
        document.body.classList.remove('action-in-flight');
    };
}

function readScorePairFromEditor(root, gameId) {
    const inputs = root.querySelectorAll(`.score-input[data-game-id="${gameId}"]`);
    const score1 = parseInt(inputs[0]?.value, 10);
    const score2 = parseInt(inputs[1]?.value, 10);
    return {
        score1: Number.isFinite(score1) ? score1 : 0,
        score2: Number.isFinite(score2) ? score2 : 0,
    };
}

function renderScoreEditor(gameId, score1, score2) {
    return `
        <div class="score-editor" data-game-id="${gameId}">
            <div class="score-stepper">
                <span class="score-team-tag">T1</span>
                <button type="button" class="score-step-btn" data-game-id="${gameId}" data-team="1" data-delta="-1" aria-label="Decrease team 1 score">−</button>
                <input type="number" class="score-input" data-game-id="${gameId}" data-team="1" value="${score1}" min="0" inputmode="numeric" enterkeyhint="done">
                <button type="button" class="score-step-btn" data-game-id="${gameId}" data-team="1" data-delta="1" aria-label="Increase team 1 score">+</button>
            </div>
            <span class="score-vs" aria-hidden="true">:</span>
            <div class="score-stepper">
                <span class="score-team-tag">T2</span>
                <button type="button" class="score-step-btn" data-game-id="${gameId}" data-team="2" data-delta="-1" aria-label="Decrease team 2 score">−</button>
                <input type="number" class="score-input" data-game-id="${gameId}" data-team="2" value="${score2}" min="0" inputmode="numeric" enterkeyhint="done">
                <button type="button" class="score-step-btn" data-game-id="${gameId}" data-team="2" data-delta="1" aria-label="Increase team 2 score">+</button>
            </div>
        </div>
    `;
}

function renderScoreConfirmActions(gameId, { confirmClass = 'score-confirm-btn', discardClass = 'score-discard-btn' } = {}) {
    return `
        <div class="score-confirm-actions">
            <button type="button" class="score-icon-btn score-icon-confirm ${confirmClass}" data-game-id="${gameId}" title="Save score" aria-label="Save score">✓</button>
            <button type="button" class="score-icon-btn score-icon-discard ${discardClass}" data-game-id="${gameId}" title="Cancel" aria-label="Cancel score edit">✕</button>
        </div>
    `;
}

function renderCourtScores(gameId, score1, score2) {
    return `
        <div class="court-scores" data-game-id="${gameId}">
            <div class="court-score-compact">
                <button type="button" class="court-score-display" data-game-id="${gameId}" title="Edit score" aria-label="Edit score">
                    <span class="court-score-value">${score1}-${score2}</span>
                    <span class="court-score-edit-hint">Edit</span>
                </button>
            </div>
            <div class="court-score-expanded hidden" data-game-id="${gameId}">
                <div class="score-editor-row">
                    ${renderScoreEditor(gameId, score1, score2)}
                    ${renderScoreConfirmActions(gameId)}
                </div>
            </div>
        </div>
    `;
}

function renderCourtSide(label, playerNames, sideClass) {
    const names = Array.isArray(playerNames) ? playerNames : [];
    const top = names[0] || '';
    const bottom = names[1] || (names.length === 1 ? '' : names.slice(1).join(', '));
    return `
        <div class="court-side ${sideClass}">
            <div class="court-team-label">${label}</div>
            <div class="court-service-half">
                ${top ? `<div class="court-player-name">${top}</div>` : ''}
            </div>
            <div class="court-service-line" aria-hidden="true"></div>
            <div class="court-service-half">
                ${bottom ? `<div class="court-player-name">${bottom}</div>` : ''}
            </div>
        </div>
    `;
}

function renderCourtMatchSurface(team1Players, team2Players, { empty = false, centerHtml = '', sideLabels = null } = {}) {
    const labels = sideLabels || { sideA: 'Team 1', sideB: 'Team 2' };
    if (empty) {
        return `
            <div class="court-match court-match--empty">
                <div class="court-play">
                    ${renderCourtSide('', [], 'court-side-a')}
                    <div class="court-kitchen" aria-hidden="true"></div>
                    <div class="court-divider" aria-hidden="true"><div class="court-net-post"></div></div>
                    <div class="court-kitchen" aria-hidden="true"></div>
                    ${renderCourtSide('', [], 'court-side-b')}
                </div>
                <div class="court-empty-label">Open court</div>
            </div>
        `;
    }
    return `
        <div class="court-match">
            <div class="court-play">
                ${renderCourtSide(labels.sideA, team1Players, 'court-side-a')}
                <div class="court-kitchen" aria-hidden="true"></div>
                <div class="court-divider">
                    ${centerHtml || '<div class="court-net-badge">NET</div>'}
                    <div class="court-net-post" aria-hidden="true"></div>
                </div>
                <div class="court-kitchen" aria-hidden="true"></div>
                ${renderCourtSide(labels.sideB, team2Players, 'court-side-b')}
            </div>
        </div>
    `;
}

function syncCourtScoreCompactDisplay(root, gameId) {
    const { score1, score2 } = readScorePairFromEditor(root, gameId);
    const valueEl = root.querySelector(`.court-score-compact .court-score-value`);
    if (valueEl) valueEl.textContent = `${score1}-${score2}`;
    return { score1, score2 };
}

function openCourtScoreEditor(gameId) {
    if (editingCourtScoreGameId && editingCourtScoreGameId !== gameId) {
        closeCourtScoreEditor(editingCourtScoreGameId, { save: false });
    }
    editingCourtScoreGameId = gameId;
    const card = document.querySelector(`.court-game-card[data-game-id="${gameId}"]`);
    const scores = card?.querySelector(`.court-scores[data-game-id="${gameId}"]`);
    if (!scores) return;
    const pair = readScorePairFromEditor(scores, gameId);
    courtScoreEditSnapshot = { gameId, score1: pair.score1, score2: pair.score2 };
    scores.querySelector('.court-score-compact')?.classList.add('hidden');
    scores.querySelector('.court-score-expanded')?.classList.remove('hidden');
    card?.classList.add('is-editing-score');
    const discardBtn = scores.querySelector('.score-icon-discard');
    try { discardBtn?.focus(); } catch {}
}

function applyScorePairToEditor(root, gameId, score1, score2) {
    const inputs = root.querySelectorAll(`.score-input[data-game-id="${gameId}"]`);
    if (inputs[0]) inputs[0].value = String(score1);
    if (inputs[1]) inputs[1].value = String(score2);
    const valueEl = root.querySelector(`.court-score-compact .court-score-value`);
    if (valueEl) valueEl.textContent = `${score1}-${score2}`;
}

function closeCourtScoreEditor(gameId, { save = true, eventId = null } = {}) {
    const card = document.querySelector(`.court-game-card[data-game-id="${gameId}"]`);
    const scores = card?.querySelector(`.court-scores[data-game-id="${gameId}"]`);
    let toSave = null;
    if (scores) {
        if (!save && courtScoreEditSnapshot?.gameId === gameId) {
            applyScorePairToEditor(scores, gameId, courtScoreEditSnapshot.score1, courtScoreEditSnapshot.score2);
            setGameLocalScore(gameId, courtScoreEditSnapshot.score1, courtScoreEditSnapshot.score2);
        } else {
            const { score1, score2 } = syncCourtScoreCompactDisplay(scores, gameId);
            setGameLocalScore(gameId, score1, score2);
            if (save && eventId) toSave = [score1, score2];
        }
        scores.querySelector('.court-score-expanded')?.classList.add('hidden');
        scores.querySelector('.court-score-compact')?.classList.remove('hidden');
    }
    card?.classList.remove('is-editing-score');
    if (courtScoreEditSnapshot?.gameId === gameId) courtScoreEditSnapshot = null;
    if (editingCourtScoreGameId === gameId) editingCourtScoreGameId = null;

    // Editor is closed before queuing so the optimistic re-render doesn't reopen it.
    // The court stays usable; the save is ordered with any End Game clicked after it.
    if (toSave) {
        const [score1, score2] = toSave;
        runEventMutation(eventId, {
            apply: draft => {
                const court = (draft.courts || []).find(c => c.game && c.game.id === gameId);
                if (court) court.game.scores = [score1, score2];
                const game = (draft.games || []).find(g => g.id === gameId);
                if (game) game.scores = [score1, score2];
            },
            request: () => api(mutationUrl(`/events/${eventId}/games/${gameId}/score`), {
                method: 'POST',
                body: JSON.stringify({ score_team1: score1, score_team2: score2 })
            }),
            onSuccess: () => {
                // Only drop the local draft if it wasn't changed again since this save.
                const s1 = getGameLocalScore(gameId, 0);
                const s2 = getGameLocalScore(gameId, 1);
                if (s1 === score1 && s2 === score2) localGameScores.delete(gameId);
            },
            // The local draft is kept, so the court still shows (and End Game still sends) it.
            onError: err => showToast(`Score not saved: ${err.message}`),
        });
    }
}

function bindScoreEditor(container, eventId, { autoSaveOnBlur = false } = {}) {
    container.querySelectorAll('.score-step-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const gameId = btn.dataset.gameId;
            const team = parseInt(btn.dataset.team, 10);
            const delta = parseInt(btn.dataset.delta, 10);
            const input = container.querySelector(`.score-input[data-game-id="${gameId}"][data-team="${team}"]`);
            if (!input) return;
            const next = Math.max(0, (parseInt(input.value, 10) || 0) + delta);
            input.value = String(next);
            const pair = readScorePairFromEditor(container, gameId);
            setGameLocalScore(gameId, pair.score1, pair.score2);
            syncCourtScoreCompactDisplay(container.closest('.court-scores') || container, gameId);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
    });

    container.querySelectorAll('.score-input').forEach(input => {
        input.addEventListener('focus', () => {
            try { input.select(); } catch {}
        });
        input.addEventListener('input', () => {
            const gameId = input.getAttribute('data-game-id');
            const pair = readScorePairFromEditor(container, gameId);
            setGameLocalScore(gameId, pair.score1, pair.score2);
            syncCourtScoreCompactDisplay(container.closest('.court-scores') || container, gameId);
        });
        input.addEventListener('keydown', (e) => {
            const gameId = input.getAttribute('data-game-id');
            if (!gameId) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                if (container.closest('.court-scores')) {
                    closeCourtScoreEditor(gameId, { save: true, eventId });
                } else {
                    container.querySelector(`.save-score-btn[data-game-id="${gameId}"]`)?.click();
                }
            } else if (e.key === 'Escape') {
                e.preventDefault();
                if (container.closest('.court-scores')) {
                    closeCourtScoreEditor(gameId, { save: false });
                } else {
                    container.querySelector(`.cancel-score-btn[data-game-id="${gameId}"]`)?.click();
                }
            }
        });
        if (autoSaveOnBlur) {
            input.addEventListener('blur', () => {
                setTimeout(() => {
                    const gameId = input.getAttribute('data-game-id');
                    const scoresRoot = container.closest('.court-scores') || container;
                    const editor = scoresRoot.querySelector(`.score-editor[data-game-id="${gameId}"]`);
                    if (!editor) return;
                    // Still interacting with this court score UI — stay expanded
                    if (scoresRoot.contains(document.activeElement)) return;
                    closeCourtScoreEditor(gameId, { save: true, eventId });
                }, 150);
            });
        }
    });
}

function bindCourtScoreExpand(container, eventId) {
    container.querySelectorAll('.court-score-display').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openCourtScoreEditor(btn.dataset.gameId);
        });
    });

    container.querySelectorAll('.score-confirm-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeCourtScoreEditor(btn.dataset.gameId, { save: true, eventId });
        });
    });

    container.querySelectorAll('.score-discard-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeCourtScoreEditor(btn.dataset.gameId, { save: false });
        });
    });
}

const app = document.getElementById('main-content');
const navBtns = document.querySelectorAll('.nav-btn[data-view]');

function getToken() {
  return localStorage.getItem('gm_token');
}

function setUser(user) {
  currentUser = user;
}

// While a super user is acting as another user, their own token is parked here
// and gm_token holds the impersonation token, so every other API call just works.
const SUPER_TOKEN_KEY = 'gm_super_token';

function clearUser() {
  currentUser = null;
  localStorage.removeItem('gm_token');
  localStorage.removeItem(SUPER_TOKEN_KEY);
}

function getSuperToken() {
  return localStorage.getItem(SUPER_TOKEN_KEY);
}

function resetPerUserState() {
    if (eventDetailPollInterval) {
        clearInterval(eventDetailPollInterval);
        eventDetailPollInterval = null;
    }
    currentEventId = null;
    deadlockCourtErrors.clear();
    allotmentCourtWarnings.clear();
    localGameScores.clear();
    editingCompletedScoreGameId = null;
    editingCourtScoreGameId = null;
    courtScoreEditSnapshot = null;
}

/** Super user: switch the whole app to act as the given user. */
async function actAsUser(userId) {
    const superToken = getSuperToken() || getToken();
    const res = await api(`${API_BASE}/auth/impersonate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` },
        body: JSON.stringify({ userId })
    });
    resetPerUserState();
    if (res.user && !res.user.impersonator) {
        // Picked themselves — no impersonation needed.
        localStorage.setItem('gm_token', superToken);
        localStorage.removeItem(SUPER_TOKEN_KEY);
    } else {
        localStorage.setItem(SUPER_TOKEN_KEY, superToken);
        localStorage.setItem('gm_token', res.token);
    }
    setUser(null);
    switchView('dashboard');
    showToast(`Now acting as ${res.user?.name || 'user'}`);
}

/** Return from acting-as mode to the super user's own account. */
function exitActAs() {
    const superToken = getSuperToken();
    if (!superToken) return;
    resetPerUserState();
    localStorage.setItem('gm_token', superToken);
    localStorage.removeItem(SUPER_TOKEN_KEY);
    setUser(null);
    switchView('dashboard');
    showToast('Back to your own account');
}

function renderSuperUserBar(user) {
    const canPick = user.isSuperUser || !!user.impersonator;
    if (!canPick) return '';
    const banner = user.impersonator ? `
        <div class="act-as-banner">
            <span>Acting as <strong>${escapeHtml(user.name)}</strong> (signed in as ${escapeHtml(user.impersonator.name)})</span>
            <button class="btn btn-secondary btn-sm" id="exit-act-as-btn">Exit</button>
        </div>
        <details class="act-as-stats" open>
            <summary>Account statistics</summary>
            <div id="act-as-stats-body" class="act-as-stats-body">Loading…</div>
        </details>` : '';
    return `
        <div class="super-user-bar">
            ${banner}
            <label class="act-as-picker">
                <span>View as user</span>
                <select id="act-as-select"><option value="">Loading users…</option></select>
            </label>
            ${user.isSuperUser ? `
            <div class="super-user-actions">
                <button class="btn btn-secondary btn-sm" id="organizer-requests-btn">Organiser requests <span class="review-count" id="organizer-pending-count"></span></button>
                <button class="btn btn-secondary btn-sm" id="leaderboard-review-btn">Leaderboard approvals <span class="review-count" id="review-pending-count"></span></button>
                <button class="btn btn-secondary btn-sm" id="import-results-btn">Import results (DUPR sheet)</button>
                <button class="btn btn-secondary btn-sm" id="duplicate-players-btn">Duplicate players</button>
            </div>` : ''}
        </div>`;
}

function formatAgo(iso) {
    if (!iso) return '';
    const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 48) return `${hrs} h ago`;
    return `${Math.round(hrs / 24)} days ago`;
}

function formatStatDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })} (${formatAgo(iso)})`;
}

const LOGIN_METHOD_LABELS = { password: 'email & password', google: 'Google', github: 'GitHub', register: 'sign-up' };
const ACTIVITY_STATUS_LABELS = {
    online: ['Online now', 'online'],
    recent: ['Active in last 30 min', 'recent'],
    offline: ['Offline', 'offline'],
    never: ['No activity recorded', 'offline']
};

async function loadActAsStats(userId) {
    const body = document.getElementById('act-as-stats-body');
    if (!body) return;
    try {
        const s = await api(`${API_BASE}/auth/users/${encodeURIComponent(userId)}/stats`, {
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getSuperToken()}` }
        });
        const [statusText, statusClass] = ACTIVITY_STATUS_LABELS[s.status] || ACTIVITY_STATUS_LABELS.never;
        const lastLogin = s.lastLogin
            ? `${formatStatDate(s.lastLogin.at)} via ${escapeHtml(LOGIN_METHOD_LABELS[s.lastLogin.method] || s.lastLogin.method || 'unknown')}`
            : '—';
        const rows = [
            ['Status', `<span class="activity-dot ${statusClass}"></span>${statusText}`],
            ['Account created', `${formatStatDate(s.createdAt)} · ${escapeHtml(s.user.provider)}`],
            ['Last login', lastLogin],
            ['Last active', formatStatDate(s.lastSeenAt)],
            ['Logins', `${s.logins.total} total · ${s.logins.last30Days} in last 30 days`],
            ['Visits', `${s.visits.last7Days} in 7 days · ${s.visits.last30Days} in 30 days · ~${s.visits.perWeek}/week`],
            ['Active days', `${s.visits.activeDaysLast30} of last 30`],
            ['Content', `${s.content.events} events (${s.content.activeEvents} active, ${s.content.endedEvents} ended) · ${s.content.players} players`]
        ];
        body.innerHTML = `
            <dl class="act-as-stats-list">
                ${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}
            </dl>
            <div class="act-as-stats-note">${s.trackingSince
                ? `Login and visit counts since ${escapeHtml(new Date(s.trackingSince).toLocaleDateString())}.`
                : 'No logins or visits recorded yet.'} Your own browsing while acting as this user is not counted.</div>`;
    } catch (err) {
        body.textContent = `Could not load statistics: ${err.message}`;
    }
}

async function wireSuperUserBar(user) {
    const exitBtn = document.getElementById('exit-act-as-btn');
    if (exitBtn) exitBtn.addEventListener('click', exitActAs);
    if (user.impersonator) loadActAsStats(user.id);
    document.getElementById('import-results-btn')?.addEventListener('click', openImportResultsModal);
    document.getElementById('duplicate-players-btn')?.addEventListener('click', openDuplicatePlayersModal);
    const organizerBtn = document.getElementById('organizer-requests-btn');
    if (organizerBtn) {
        organizerBtn.addEventListener('click', openOrganizerRequestsModal);
        refreshPendingOrganizerCount();
    }
    const reviewBtn = document.getElementById('leaderboard-review-btn');
    if (reviewBtn) {
        reviewBtn.addEventListener('click', () => openLeaderboardReviewModal());
        refreshPendingReviewCount();
    }
    const select = document.getElementById('act-as-select');
    if (!select) return;
    try {
        const superToken = getSuperToken() || getToken();
        const data = await api(`${API_BASE}/auth/users`, {
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}` }
        });
        select.innerHTML = data.users.map(u =>
            `<option value="${escapeHtml(u.id)}"${u.id === user.id ? ' selected' : ''}>${escapeHtml(u.name)} — ${escapeHtml(u.email)}</option>`
        ).join('');
    } catch (err) {
        select.innerHTML = `<option value="">Could not load users</option>`;
        return;
    }
    select.addEventListener('change', async () => {
        if (!select.value || select.value === user.id) return;
        select.disabled = true;
        try {
            await actAsUser(select.value);
        } catch (err) {
            select.disabled = false;
            select.value = user.id;
            showToast(`Could not switch user: ${err.message}`);
        }
    });
}

// ---------- Leaderboard approval: only ended events approved by a super user count ----------

const LEADERBOARD_STATUS_LABELS = {
    PENDING: { text: 'Leaderboard: pending review', cls: 'lb-review-pending' },
    APPROVED: { text: 'On leaderboard', cls: 'lb-review-approved' },
    REJECTED: { text: 'Not on leaderboard', cls: 'lb-review-rejected' },
};

/** Badge for an ended event's leaderboard review state (nothing for events still running). */
function leaderboardStatusBadge(event) {
    const label = LEADERBOARD_STATUS_LABELS[event?.leaderboardStatus];
    if (!label) return '';
    const review = event.leaderboardReview;
    const title = review
        ? `${review.status === 'APPROVED' ? 'Approved' : 'Rejected'} by ${review.by}${review.note ? ` — ${review.note}` : ''}`
        : 'Waiting for a super user to approve this event for the public leaderboard';
    return ` <span class="lb-review-badge ${label.cls}" title="${escapeHtml(title)}">${label.text}</span>`;
}

async function refreshPendingReviewCount() {
    const el = document.getElementById('review-pending-count');
    if (!el) return;
    try {
        const data = await api(`${API_BASE}/admin/leaderboard/events?status=PENDING`);
        el.textContent = data.counts.PENDING ? String(data.counts.PENDING) : '';
    } catch {
        el.textContent = '';
    }
}

function openLeaderboardReviewModal(initialStatus = 'PENDING') {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal review-modal">
            <div class="modal-header">
                <div class="modal-title">Leaderboard approvals</div>
                <button class="modal-close">&times;</button>
            </div>
            <p class="text-muted" style="font-size:13px; margin:0 0 10px;">Only approved events count on the public leaderboard. Approving locks the event's scores.</p>
            <div class="review-tabs" role="tablist">
                <button class="review-tab" data-status="PENDING">Pending</button>
                <button class="review-tab" data-status="APPROVED">Approved</button>
                <button class="review-tab" data-status="REJECTED">Rejected</button>
            </div>
            <div id="review-list" class="review-list">Loading…</div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => { overlay.remove(); refreshPendingReviewCount(); };
    overlay.querySelector('.modal-close').addEventListener('click', close);
    closeOnBackdropClick(overlay, close);

    const list = overlay.querySelector('#review-list');
    let current = initialStatus;

    const actionsFor = (status) => ({
        PENDING: [['APPROVED', 'Approve', 'btn-primary'], ['REJECTED', 'Reject', 'btn-secondary']],
        APPROVED: [['PENDING', 'Move back to review', 'btn-secondary']],
        REJECTED: [['APPROVED', 'Approve', 'btn-primary'], ['PENDING', 'Move back to review', 'btn-secondary']],
    }[status]);

    async function load() {
        overlay.querySelectorAll('.review-tab').forEach(t => t.classList.toggle('active', t.dataset.status === current));
        list.innerHTML = 'Loading…';
        try {
            const data = await api(`${API_BASE}/admin/leaderboard/events?status=${current}`);
            overlay.querySelectorAll('.review-tab').forEach(t => {
                const n = data.counts[t.dataset.status] || 0;
                t.textContent = `${t.dataset.status.charAt(0)}${t.dataset.status.slice(1).toLowerCase()} (${n})`;
            });
            if (!data.events.length) {
                list.innerHTML = `<div class="text-muted" style="padding:16px 0; text-align:center;">No ${current.toLowerCase()} events.</div>`;
                return;
            }
            list.innerHTML = data.events.map(e => {
                const when = formatOfflineDate(e.endedAt);
                const dupr = `${e.playersWithDupr}/${e.players} players with DUPR ID`;
                const review = e.review ? `<div class="review-meta">${e.review.status === 'APPROVED' ? 'Approved' : 'Rejected'} by ${escapeHtml(e.review.by)} · ${escapeHtml(formatOfflineDate(e.review.at))}${e.review.note ? ` · “${escapeHtml(e.review.note)}”` : ''}</div>` : '';
                return `
                    <div class="review-item" data-id="${escapeHtml(e.id)}">
                        <div class="review-title">${escapeHtml(e.name)}${e.source === 'IMPORT' ? ` ${OFFLINE_BADGE_HTML}` : ''}</div>
                        <div class="review-meta">${[when, e.city, getEventFormatLabel(e), `${e.games} games`, dupr].filter(Boolean).map(escapeHtml).join(' · ')}</div>
                        <div class="review-meta">Organiser: ${escapeHtml(e.owner.name)}${e.owner.email ? ` (${escapeHtml(e.owner.email)})` : ''}</div>
                        ${review}
                        ${e.games === 0 ? '<div class="review-meta text-danger">No completed games — nothing would be added to the leaderboard.</div>' : ''}
                        <div class="review-actions">
                            ${actionsFor(current).map(([to, label, cls]) => `<button class="btn ${cls} btn-sm" data-to="${to}">${label}</button>`).join('')}
                        </div>
                    </div>`;
            }).join('');
            list.querySelectorAll('.review-item button[data-to]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const item = btn.closest('.review-item');
                    const to = btn.dataset.to;
                    let note;
                    if (to === 'REJECTED') {
                        note = prompt('Reason for rejecting (optional, visible to the organiser):', '');
                        if (note === null) return;
                    }
                    const restore = setButtonLoading(btn, '…');
                    try {
                        await api(`${API_BASE}/admin/leaderboard/events/${encodeURIComponent(item.dataset.id)}/review`, {
                            method: 'POST',
                            body: JSON.stringify({ status: to, note }),
                        });
                        showToast(to === 'APPROVED' ? 'Approved for the leaderboard' : to === 'REJECTED' ? 'Rejected' : 'Moved back to review');
                        load();
                    } catch (err) {
                        restore();
                        showToast(err.message);
                    }
                });
            });
        } catch (err) {
            list.innerHTML = `<div class="text-danger">${escapeHtml(err.message)}</div>`;
        }
    }

    overlay.querySelectorAll('.review-tab').forEach(t => t.addEventListener('click', () => {
        current = t.dataset.status;
        load();
    }));
    load();
}

// ---------- Offline events: results imported from a spreadsheet, not played live in the app ----------

const OFFLINE_BADGE_HTML = '<span class="offline-badge" title="Offline event: results imported from a spreadsheet">Offline</span>';

function isOfflineEvent(event) {
    return event?.source === 'IMPORT';
}

function renderOfflineEventBanner(event) {
    const start = formatOfflineDate(event.startedAt);
    const end = formatOfflineDate(event.endedAt);
    const when = start && end && start !== end ? `${start} – ${end}` : start;
    return `
        <div class="offline-event-banner">
            <strong>Offline event</strong>
            <span>Played outside the app${when ? ` on ${escapeHtml(when)}` : ''}${event.city ? ` in ${escapeHtml(event.city)}` : ''}. Results were imported from a score sheet; there was no live scheduling, courts or scoring in GameManager.</span>
        </div>`;
}

function formatOfflineDate(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// ---------- Results import (super user): DUPR bulk-upload sheet → ended events ----------

/** Parse CSV text into objects keyed by the header row (quotes, "" escapes, CRLF). */
function parseCsvToObjects(text) {
    const records = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
            else if (ch === '"') quoted = false;
            else field += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ',') { row.push(field); field = ''; }
        else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(field); records.push(row); row = []; field = '';
        } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); records.push(row); }
    const nonEmpty = records.filter(r => r.some(v => v.trim() !== ''));
    if (!nonEmpty.length) return [];
    const header = nonEmpty[0].map(h => h.trim());
    return nonEmpty.slice(1).map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

/** UTF-8 when valid, else Windows-1252 (Excel's default CSV encoding on Windows). */
function decodeSheetText(buffer) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^﻿/, '');
    } catch {
        return new TextDecoder('windows-1252').decode(buffer);
    }
}

let sheetJsLoading = null;
function loadSheetJs() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (!sheetJsLoading) {
        sheetJsLoading = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
            s.onload = () => resolve(window.XLSX);
            s.onerror = () => { sheetJsLoading = null; reject(new Error('Could not load the Excel reader. Save the sheet as CSV and try again.')); };
            document.head.appendChild(s);
        });
    }
    return sheetJsLoading;
}

async function readResultsFile(file) {
    const buffer = await file.arrayBuffer();
    if (/\.csv$/i.test(file.name)) return parseCsvToObjects(decodeSheetText(buffer));
    const XLSX = await loadSheetJs();
    const wb = XLSX.read(buffer, { type: 'array' });
    // Prefer the sheet our own Excel export names "DUPR Import"; else the first sheet.
    const name = wb.SheetNames.find(n => n.trim().toLowerCase() === 'dupr import') || wb.SheetNames[0];
    return XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '', raw: true });
}

function renderImportSummary(s) {
    const errors = s.errors.length ? `
        <div class="import-errors">
            <strong>${s.errors.length} row${s.errors.length === 1 ? '' : 's'} need fixing — nothing will be imported until the sheet is corrected:</strong>
            <ul>${s.errors.slice(0, 50).map(e => `<li>${e.line ? `Line ${e.line}: ` : ''}${escapeHtml(e.message)}</li>`).join('')}</ul>
            ${s.errors.length > 50 ? `<div class="text-muted">…and ${s.errors.length - 50} more</div>` : ''}
        </div>` : '';
    const ev = s.event;
    const dates = ev.dateFrom && ev.dateTo && ev.dateFrom !== ev.dateTo ? `${ev.dateFrom} to ${ev.dateTo}` : (ev.dateFrom || '');
    const eventInfo = ev.name && s.totals.games ? `
        <div class="import-event">
            <strong>${escapeHtml(ev.name)}</strong>
            ${OFFLINE_BADGE_HTML}
            <span class="shared-badge">${ev.exists ? 'adding to existing event' : 'new event'}</span>
            <div class="text-muted" style="font-size:12px;">${[dates, ev.type, ev.city || 'no city'].filter(Boolean).map(escapeHtml).join(' · ')}</div>
        </div>` : '';
    const created = s.players.created;
    return `
        ${errors}
        ${eventInfo}
        <div class="import-totals">${s.totals.rows} rows · ${s.totals.games} games · <strong>${s.totals.newGames} new</strong>${s.totals.duplicateGames ? ` · ${s.totals.duplicateGames} duplicate${s.totals.duplicateGames === 1 ? '' : 's'} skipped` : ''}</div>
        ${(s.duplicates || []).length ? `
        <details class="import-duplicates">
            <summary>Show skipped duplicates (same day, venue, players and score)</summary>
            <ul>${s.duplicates.map(d => `<li>Line ${d.line}: ${escapeHtml(d.match)} ${escapeHtml(d.score)} — ${escapeHtml(d.reason)}</li>`).join('')}</ul>
            ${s.totals.duplicateGames > s.duplicates.length ? `<div class="text-muted">…and ${s.totals.duplicateGames - s.duplicates.length} more</div>` : ''}
        </details>` : ''}
        <div class="import-players">
            ${s.players.matched} existing player${s.players.matched === 1 ? '' : 's'} matched by DUPR ID.
            ${created.length ? `<br>${created.length} new player${created.length === 1 ? '' : 's'} will be added: ${created.map(p => escapeHtml(p.name)).join(', ')}.` : ''}
            ${s.players.withoutDupr.length ? `<br><span class="text-danger">No DUPR ID (won't be listed on the leaderboard): ${s.players.withoutDupr.map(escapeHtml).join(', ')}</span>` : ''}
        </div>`;
}

function openImportResultsModal() {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Import results</div>
                <button class="modal-close">&times;</button>
            </div>
            <p class="text-muted" style="font-size:13px; margin:0 0 12px;">Upload a DUPR bulk-upload sheet (.csv or .xlsx) for games played offline. All its games go into the <strong>offline event</strong> you name below and count on the public leaderboard. Use the name of an earlier import to add games to it. Duplicates (same day, venue, players and score as a game already imported, under any event name) are skipped.</p>
            <form id="import-results-form">
                <div class="form-group">
                    <label>Event name</label>
                    <input type="text" name="eventName" required maxlength="120" list="import-event-names" placeholder="e.g. Q-Series Singles Aug 2026">
                    <datalist id="import-event-names"></datalist>
                </div>
                <div class="form-group">
                    <label>Results sheet</label>
                    <input type="file" name="file" accept=".csv,.xlsx,.xls" required>
                </div>
                <div class="form-group">
                    <label>City <span class="text-muted" style="font-weight:400;">(optional — overrides the sheet's location)</span></label>
                    <input type="text" name="city" maxlength="60" placeholder="Taken from the location column">
                </div>
                <button type="submit" class="btn btn-secondary">Preview</button>
            </form>
            <div id="import-preview" class="import-preview"></div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector('.modal-close').addEventListener('click', close);
    closeOnBackdropClick(overlay, close);

    const form = overlay.querySelector('#import-results-form');
    const preview = overlay.querySelector('#import-preview');
    let rows = null;

    const eventNameInput = form.querySelector('input[name="eventName"]');
    const send = (commit) => api(`${API_BASE}/admin/import/results`, {
        method: 'POST',
        timeoutMs: 60000,
        body: JSON.stringify({
            eventName: eventNameInput.value.trim(),
            rows,
            city: readCityField(new FormData(form)) || undefined,
            commit,
        }),
    });

    // Suggest earlier imports so games can be added to the same event.
    api(`${API_BASE}/events`).then(list => {
        const names = [...new Set((list || []).filter(e => e.source === 'IMPORT').map(e => e.name))];
        overlay.querySelector('#import-event-names').innerHTML = names.map(n => `<option value="${escapeHtml(n)}"></option>`).join('');
    }).catch(() => {});

    form.querySelector('input[name="file"]').addEventListener('change', () => { rows = null; preview.innerHTML = ''; });
    [eventNameInput, form.querySelector('input[name="city"]')].forEach(input =>
        input.addEventListener('input', () => { preview.innerHTML = ''; }));

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const file = form.querySelector('input[name="file"]').files[0];
        if (!file || !eventNameInput.value.trim()) return;
        const btn = form.querySelector('button[type="submit"]');
        const restore = setButtonLoading(btn, 'Checking...');
        try {
            rows = await readResultsFile(file);
            if (!rows.length) throw new Error('No rows found in the sheet');
            const summary = await send(false);
            const canImport = !summary.errors.length && summary.totals.newGames > 0;
            preview.innerHTML = renderImportSummary(summary) + (canImport
                ? `<button class="btn btn-primary" id="import-commit-btn">Import ${summary.totals.newGames} game${summary.totals.newGames === 1 ? '' : 's'}</button>`
                : (!summary.errors.length ? '<div class="text-muted">Nothing new to import.</div>' : ''));
            overlay.querySelector('#import-commit-btn')?.addEventListener('click', async (ev) => {
                const restoreCommit = setButtonLoading(ev.currentTarget, 'Importing...');
                try {
                    const done = await send(true);
                    if (!done.committed) {
                        restoreCommit();
                        preview.innerHTML = renderImportSummary(done);
                        return;
                    }
                    close();
                    showToast(`Imported ${done.totals.newGames} games into "${done.event.name}"`);
                    loadEventsList();
                } catch (err) {
                    restoreCommit();
                    showToast(err.message);
                }
            });
        } catch (err) {
            preview.innerHTML = `<div class="import-errors">${escapeHtml(err.message)}</div>`;
        } finally {
            restore();
        }
    });
}

function isLoggedIn() {
    return !!getToken();
}

function confirmStrong(message, answer = '') {
    const response = prompt(message);
    if (response !== answer) {
        showToast('Confirmation aborted');
        return false;
    }
    return true;
}

function showToast(msg, opts = {}) {
    let toast = document.querySelector('.toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.className = 'toast';
        document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.toggle('toast-warning', !!opts.warning);
    toast.classList.add('show');
    const duration = opts.warning ? 5000 : 3000;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => toast.classList.remove('show'), duration);
}

let currentNickNameMap = new Map();

function buildNickNameMap(players) {
    if (!players || !players.length) return new Map();
    const key = players.map(p => p.id).sort().join(',');
    if (currentNickNameMap.size > 0 && currentNickNameMap.get('__key__') === key) {
        return currentNickNameMap;
    }
    const map = new Map();
    map.set('__key__', key);
    players.forEach(p => map.set(p.id, p.nickName || ''));
    currentNickNameMap = map;
    return map;
}

function getPlayerNickName(playerId, nickNameMap) {
    return nickNameMap.get(playerId) || '';
}

function sortPlayersByNickName(players, nickNameMap) {
    return [...players].sort((a, b) => {
        const nickA = nickNameMap.get(a.id) || a.nickName || '';
        const nickB = nickNameMap.get(b.id) || b.nickName || '';
        if (nickA !== nickB) return nickA.localeCompare(nickB);
        return a.name.localeCompare(b.name);
    });
}

function getPlayerLabel(player, nickNameMap, showNickNames) {
    if (!showNickNames) return player.name;
    const nick = getPlayerNickName(player.id, nickNameMap);
    return nick ? `(${nick}) ` + player.name : player.name;
}

/** Append " - DUPR ID" when the player has one. */
function withDuprId(label, player) {
    if (!player?.duprId) return label;
    return `${label} - ${player.duprId}`;
}

const ACCOUNT_LOOKUP_MIN_CHARS = 3;

/**
 * Debounced search for people who signed up themselves (organisers only). Calls onResults(matches, query)
 * for the latest query only; matches are [] for short queries, share-link users and errors.
 */
function createAccountLookup(onResults, delayMs = 250) {
    let timer = null;
    let seq = 0;
    return (query) => {
        clearTimeout(timer);
        const mine = ++seq;
        const q = (query || '').trim();
        if (q.length < ACCOUNT_LOOKUP_MIN_CHARS || !getToken()) {
            onResults([], q);
            return;
        }
        timer = setTimeout(async () => {
            const results = await api(`${API_BASE}/players/lookup?q=${encodeURIComponent(q)}`).catch(() => []);
            if (mine === seq) onResults(Array.isArray(results) ? results : [], q);
        }, delayMs);
    };
}

/** A signed-up player found by DUPR ID, phone or email is an exact match for what was typed. */
function isExactAccountMatch(player, query) {
    const q = query.trim().toLowerCase();
    return player.matchedBy !== 'name' || player.name.trim().toLowerCase() === q;
}

function accountPlayerLabelHtml(player) {
    const hint = player.contactHint ? ` <span class="account-hint">${escapeHtml(player.contactHint)}</span>` : '';
    return `${escapeHtml(withDuprId(player.name, player))} <span class="badge badge-account">Signed up</span>${hint}`;
}

function getPlayerDisplayName(player, nickNameMap, showNickNames, statusMap) {
    const label = getPlayerLabel(player, nickNameMap, showNickNames);
    const escapedLabel = escapeHtml(label);
    if (player.targetGames > 0 && player.gamesPlayed >= player.targetGames) {
        return `<span class="fulfilled-indicator"></span>${escapedLabel}`;
    }
    return escapedLabel;
}

/** Player-list display: nickname + name, plus DUPR ID when set. */
function getPlayerListDisplayName(player, nickNameMap, showNickNames) {
    const label = withDuprId(getPlayerLabel(player, nickNameMap, showNickNames), player);
    const escapedLabel = escapeHtml(label);
    if (player.targetGames > 0 && player.gamesPlayed >= player.targetGames) {
        return `<span class="fulfilled-indicator"></span>${escapedLabel}`;
    }
    return escapedLabel;
}

function getGamePlayerDisplayName(playerId, status, nickNameMap) {
    const player = status.players.find(p => p.id === playerId);
    if (!player) return escapeHtml(playerId.slice(0, 8));
    const label = getPlayerLabel(player, nickNameMap, true);
    const escapedLabel = escapeHtml(label);
    if (player.targetGames > 0 && player.gamesPlayed >= player.targetGames) {
        return `<span class="fulfilled-indicator"></span>${escapedLabel}`;
    }
    return escapedLabel;
}

function isFixedPartnerEvent(eventOrStatus) {
    return (eventOrStatus?.format || 'ROTATING_DOUBLES') === 'FIXED_PARTNER_DOUBLES';
}

function isSinglesEvent(eventOrStatus) {
    return (eventOrStatus?.format || 'ROTATING_DOUBLES') === 'SINGLES_ROUND_ROBIN';
}

function isKocEvent(eventOrStatus) {
    return (eventOrStatus?.format || 'ROTATING_DOUBLES') === 'KING_OF_COURTS';
}

function getEventFormatLabel(eventOrStatus) {
    if (isKocEvent(eventOrStatus)) return 'King of the Courts';
    if (isFixedPartnerEvent(eventOrStatus)) return 'Fixed partners';
    if (isSinglesEvent(eventOrStatus)) return 'Singles';
    return 'Rotating';
}

function getEventListStatus(event) {
    if (event?.endedAt) return 'ended';
    if (event?.startedAt) return 'active';
    return 'upcoming';
}

function eventListRecency(event) {
    const raw = event?.createdAt || event?.startedAt || event?.endedAt;
    const t = raw ? new Date(raw).getTime() : 0;
    return Number.isFinite(t) ? t : 0;
}

function formatEventCreatedAt(event) {
    const raw = event?.createdAt || event?.startedAt;
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime()) || d.getTime() === 0) return '';
    return d.toLocaleString([], {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    });
}

const EVENT_LIST_GROUPS = [
    { key: 'active', label: 'Active' },
    { key: 'upcoming', label: 'Not started' },
    { key: 'ended', label: 'Ended' },
];

function groupEventsByStatus(events) {
    const groups = new Map(EVENT_LIST_GROUPS.map(g => [g.key, []]));
    for (const event of events) {
        const status = getEventListStatus(event);
        groups.get(status)?.push(event);
    }
    for (const list of groups.values()) {
        list.sort((a, b) => eventListRecency(b) - eventListRecency(a));
    }
    return EVENT_LIST_GROUPS
        .map(g => ({ ...g, events: groups.get(g.key) || [] }))
        .filter(g => g.events.length > 0);
}

function getCourtSideLabels(eventOrStatus) {
    if (isSinglesEvent(eventOrStatus)) {
        return { sideA: 'Player A', sideB: 'Player B' };
    }
    return { sideA: 'Team 1', sideB: 'Team 2' };
}

function getMatchupMetaLabel(eventOrStatus) {
    if (isFixedPartnerEvent(eventOrStatus)) return 'Team Matchups';
    if (isSinglesEvent(eventOrStatus)) return 'Who Played Against Who';
    return 'Who Played with Who';
}

function getRelatedPlayersLabel(eventOrStatus) {
    return isSinglesEvent(eventOrStatus) ? 'Opponents' : 'Partners';
}

function getEventTeams(status) {
    return status.teams || [];
}

function teamKeyFromPlayerIds(playerIds) {
    const sorted = [...playerIds].sort();
    return `${sorted[0]}|${sorted[1]}`;
}

function getTeamPlayer(status, playerId) {
    return (status.players || []).find(p => p.id === playerId);
}

function formatTeamNames(team, status, nickNameMap, showNickNames = true) {
    const names = (team.playerIds || []).map(pid => {
        const player = getTeamPlayer(status, pid) || team.players?.find(p => p.id === pid);
        if (!player) return pid.slice(0, 8);
        return getPlayerLabel(player, nickNameMap, showNickNames);
    });
    return names.join(' / ');
}

function getTeamListDisplayName(team, status, nickNameMap, showNickNames = true) {
    const label = formatTeamNames(team, status, nickNameMap, showNickNames);
    const escapedLabel = escapeHtml(label);
    if ((team.gamesPlayed || 0) >= (team.targetGames || 0)) {
        return `<span class="fulfilled-indicator"></span>${escapedLabel}`;
    }
    return escapedLabel;
}

function getTeamGamePlayerDisplayName(playerIds, status, nickNameMap) {
    return (playerIds || []).map(pid => getGamePlayerDisplayName(pid, status, nickNameMap)).join(' / ');
}

async function api(url, options = {}) {
    const token = getToken();
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs || 6000;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const headers = {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
        };
        if (accessToken) {
            headers['X-Share-Token'] = accessToken;
        }
        const res = await fetch(url, {
            headers,
            signal: controller.signal,
            ...options
        });
        clearTimeout(timeoutId);
        if (!res.ok) {
            const err = await res.json().catch(() => ({ error: 'Request failed' }));
            throw new Error(err.error || `HTTP ${res.status}`);
        }
        return res.json();
    } catch (err) {
        clearTimeout(timeoutId);
        if (err.name === 'AbortError') {
            throw new Error('Request timed out');
        }
        throw err;
    }
}

function switchView(view) {
    // Shared/moderator users have no dashboard or other views — send them back to root.
    if (accessMode === 'viewer' || accessMode === 'moderator') {
        window.location.href = '/';
        return;
    }
    navBtns.forEach(b => b.classList.toggle('active', b.dataset.view === view));
    document.body.classList.remove('hide-bottom-nav');
    if (eventDetailPollInterval) {
        clearInterval(eventDetailPollInterval);
        eventDetailPollInterval = null;
    }
    eventDetailLoadInFlight = false;
    currentEventId = null;
    editingCompletedScoreGameId = null;
    editingCourtScoreGameId = null;
    courtScoreEditSnapshot = null;
    if (view === 'dashboard') {
        renderDashboard(); // async, intentionally not awaited — renders incrementally
    } else if (view === 'events') {
        renderEvents();
    } else if (view === 'players') {
        // The player directory is for organisers.
        if (currentUser && !currentUser.canOrganize) return switchView('dashboard');
        renderPlayers();
    }
}

function getAccessMode() {
    const params = new URLSearchParams(window.location.search);
    const viewer = params.get('viewer');
    const moderator = params.get('moderator');
    if (viewer) return { mode: 'viewer', token: viewer };
    if (moderator) return { mode: 'moderator', token: moderator };
    // Don't restore a stored share token when the user is logged in —
    // their JWT takes precedence and the share session should not persist
    // across a regular login navigation.
    // However, only suppress the share session if the JWT is present AND
    // there is no share token in the URL (already handled above) — this
    // prevents an expired JWT from blocking a fresh share-link visit.
    if (getToken()) {
        sessionStorage.removeItem('gm_access');
        return null;
    }
    const stored = sessionStorage.getItem('gm_access');
    if (stored) {
        try {
            const parsed = JSON.parse(stored);
            if (parsed.token && parsed.mode) return parsed;
        } catch {}
    }
    return null;
}

function setAccessMode(mode, token) {
    accessMode = mode;
    accessToken = token;
    if (mode && token) {
        sessionStorage.setItem('gm_access', JSON.stringify({ mode, token }));
    } else {
        sessionStorage.removeItem('gm_access');
    }
}

function clearAccessMode() {
    accessMode = null;
    accessToken = null;
    sessionStorage.removeItem('gm_access');
}

function clearShareParamsFromUrl() {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('viewer') && !url.searchParams.has('moderator')) return;
    url.searchParams.delete('viewer');
    url.searchParams.delete('moderator');
    const next = url.pathname + (url.searchParams.toString() ? `?${url.searchParams}` : '') + url.hash;
    window.history.replaceState({}, '', next);
}

function showWelcomeError(message) {
    const el = document.getElementById('welcome-error');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
}

function clearWelcomeError() {
    const el = document.getElementById('welcome-error');
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
}

function setEnterBtnLoading(loading) {
    const btn = document.getElementById('enter-btn');
    if (!btn) return;
    if (loading) {
        btn.textContent = 'Loading...';
        btn.disabled = true;
        btn.classList.add('loading');
        btn.setAttribute('aria-busy', 'true');
    } else {
        btn.disabled = false;
        btn.classList.remove('loading');
        btn.removeAttribute('aria-busy');
    }
}

/**
 * Poll the backend until it responds so Render cold starts can finish
 * before auth/share checks run.
 */
async function waitForBackend() {
    if (!API_BASE || API_BASE === 'null') {
        throw new Error('Cannot connect — open via http://localhost:4444');
    }

    const maxAttempts = 4;
    const attemptTimeoutMs = 30000;
    const retryDelayMs = 2000;

    setEnterBtnLoading(true);
    setDebug('Connecting to server...');

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            setDebug(attempt === 1
                ? 'Waking up server...'
                : `Still connecting... (try ${attempt})`);
            console.log('[welcome] backend ping', { attempt, API_BASE });
            await api(`${API_BASE}/api`, { timeoutMs: attemptTimeoutMs });
            console.log('[welcome] backend ready');
            setDebug('Server ready');
            return;
        } catch (err) {
            console.warn(`[welcome] backend ping attempt ${attempt} failed:`, err.message);
            if (attempt >= maxAttempts) {
                throw new Error('Server unavailable — please try again');
            }
            await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        }
    }
}

async function handleInvalidShareAccess(err, mode) {
    clearAccessMode();
    clearShareParamsFromUrl();
    showWelcomeError('Invalid or expired access. Please obtain access from Event Administrator');
    setDebug(`${mode === 'moderator' ? 'Moderator invite' : 'Share'} link invalid — use Login / Enter`);
    const btn = document.getElementById('enter-btn');
    if (btn) btn.classList.remove('hidden');
    await checkAuthState();
}

async function initWelcomeScreen() {
    const screen = document.getElementById('welcome-screen');
    const video = document.getElementById('welcome-video');
    const btn = document.getElementById('enter-btn');

    if (!screen || !video || !btn) return;

    const access = getAccessMode();
    let videoPlayBlocked = false;

    console.log('[welcome] init start', { API_BASE, hasToken: !!getToken(), accessMode: access?.mode });

    setEnterBtnLoading(true);
    video.muted = true;
    video.volume = 0;
    video.play().catch(() => {
        console.log('[welcome] video autoplay blocked');
        videoPlayBlocked = true;
    });

    btn.onclick = async () => {
        if (btn.disabled || btn.classList.contains('loading')) return;
        console.log('[welcome] button clicked', { isLoggedIn: isLoggedIn(), accessMode, accessToken });
        if (btn.textContent === 'Enter Site' || btn.textContent === '▶ Play & Enter') {
            if (accessToken) {
                const mode = accessMode;
                try {
                    console.log('[welcome] validating share token:', accessToken);
                    const res = await api(`${API_BASE}/share/${accessToken}`);
                    console.log('[welcome] share validation response:', res);
                    clearWelcomeError();
                    setAccessMode(accessMode, accessToken);
                    dismissWelcomeScreen();
                    openEventDetail(res.eventId, true);
                } catch (err) {
                    console.error('[welcome] share validation error:', err);
                    await handleInvalidShareAccess(err, mode);
                }
            } else {
                clearWelcomeError();
                clearAccessMode(); // discard any stale share token from a previous session
                dismissWelcomeScreen();
                switchView('dashboard');
            }
        } else if (btn.textContent === 'Retry') {
            clearWelcomeError();
            await finishWelcomeReady(access, videoPlayBlocked);
        } else {
            clearWelcomeError();
            btn.classList.add('hidden');
            showLoginModal();
        }
    };

    await finishWelcomeReady(access, videoPlayBlocked);
}

async function finishWelcomeReady(access, videoPlayBlocked) {
    const btn = document.getElementById('enter-btn');
    const screen = document.getElementById('welcome-screen');
    if (!btn || !screen) return;

    try {
        await waitForBackend();
    } catch (err) {
        console.error('[welcome] backend warm-up failed:', err);
        setEnterBtnLoading(false);
        btn.textContent = 'Retry';
        setDebug(err.message || 'Server unavailable');
        showWelcomeError('Server is starting up or unavailable. Tap Retry.');
        return;
    }

    clearWelcomeError();

    if (access) {
        setAccessMode(access.mode, access.token);
        setDebug(access.mode === 'moderator' ? 'Checking moderator invite...' : 'Checking share link...');
        screen.classList.add('active');
        try {
            await api(`${API_BASE}/share/${access.token}`, { timeoutMs: 8000 });
            clearWelcomeError();
            setEnterBtnLoading(false);
            btn.textContent = videoPlayBlocked ? '▶ Play & Enter' : 'Enter Site';
            setDebug(access.mode === 'moderator'
                ? 'Moderator access — no login required'
                : 'Shared access — no login required');
        } catch (err) {
            console.error('[welcome] share validation on init failed:', err);
            await handleInvalidShareAccess(err, access.mode);
        }
        return;
    }

    clearWelcomeError();
    await checkAuthState();

    // Sent here from a signup sheet: skip the welcome screen.
    if (readSignupReturn()) {
        if (isLoggedIn()) {
            dismissWelcomeScreen();
            if (await resumeSignupReturn()) return;
        } else {
            btn.classList.add('hidden');
            showLoginModal();
            return;
        }
    }
    if (videoPlayBlocked && btn.textContent === 'Enter Site') {
        btn.textContent = '▶ Play & Enter';
    }
}

function setDebug(msg) {
    const debug = document.getElementById('auth-debug');
    if (!debug) return;
    debug.textContent = msg;
    console.log('[auth-debug]', msg);
}

async function checkAuthState() {
    const btn = document.getElementById('enter-btn');
    if (!btn) return;

    const token = getToken();
    console.log('[auth] check start', { token: !!token, API_BASE });

    if (!token) {
        console.log('[auth] no token -> Login/Sign Up');
        setEnterBtnLoading(false);
        btn.textContent = 'Login / Sign Up';
        setDebug('No session found');
        return;
    }

    if (!API_BASE || API_BASE === 'null') {
        console.log('[auth] no API_BASE -> Login/Sign Up');
        setEnterBtnLoading(false);
        btn.textContent = 'Login / Sign Up';
        setDebug('Cannot connect — open via http://localhost:4444');
        return;
    }

    try {
        setDebug('Verifying session...');
        console.log('[auth] calling /auth/me at', `${API_BASE}/auth/me`);
        const user = await api(`${API_BASE}/auth/me`, { timeoutMs: 8000 });
        console.log('[auth] session valid', user.user.name);
        setUser(user.user);
        setEnterBtnLoading(false);
        btn.textContent = 'Enter Site';
        setDebug(`Logged in as ${user.user.name}`);
    } catch (err) {
        console.warn('[auth] session check failed:', err.message);
        clearUser();
        setEnterBtnLoading(false);
        btn.textContent = 'Login / Sign Up';
        setDebug(`Session invalid: ${err.message}`);
    }
}

function logout() {
    clearUser();
    clearAccessMode();
    clearShareParamsFromUrl();
    if (eventDetailPollInterval) {
        clearInterval(eventDetailPollInterval);
        eventDetailPollInterval = null;
    }
    currentEventId = null;
    deadlockCourtErrors.clear();
    allotmentCourtWarnings.clear();
    localGameScores.clear();
    editingCompletedScoreGameId = null;
    editingCourtScoreGameId = null;
    courtScoreEditSnapshot = null;

    const screen = document.getElementById('welcome-screen');
    const video = document.getElementById('welcome-video');
    const btn = document.getElementById('enter-btn');
    if (screen) {
        screen.style.display = '';  // undo the display:none set by dismissWelcomeScreen
        screen.classList.add('active');
    }
    if (video) {
        video.currentTime = 0;
        video.play().catch(() => {});
    }
    if (btn) {
        btn.classList.remove('hidden');
        btn.textContent = 'Login / Sign Up';
    }
    clearWelcomeError();
    setDebug('Logged out');
    if (app) app.innerHTML = '';
    navBtns.forEach(b => b.classList.toggle('active', b.dataset.view === 'dashboard'));
    showToast('Logged out');
}

function dismissWelcomeScreen() {
    const screen = document.getElementById('welcome-screen');
    const video = document.getElementById('welcome-video');
    if (screen) {
        screen.classList.remove('active');
        // Fully remove from layout so it cannot intercept touches on any device
        screen.style.display = 'none';
    }
    if (video) video.pause();
}

async function showLoginModal() {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.id = 'login-modal';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Welcome</div>
                <button class="modal-close" onclick="closeLoginModal()">&times;</button>
            </div>
            <div class="auth-tabs">
                <button class="auth-tab active" id="tab-login" onclick="switchAuthTab('login')">Login</button>
                <button class="auth-tab" id="tab-signup" onclick="switchAuthTab('signup')">Sign Up</button>
            </div>
            <form id="login-form">
                <div class="form-group">
                    <label>Email</label>
                    <input type="email" id="login-email" required placeholder="you@example.com">
                </div>
                <div class="form-group">
                    <label>Password</label>
                    <input type="password" id="login-password" required placeholder="••••••">
                </div>
                <button type="submit" class="btn btn-primary">Login</button>
            </form>
            <form id="signup-form" class="hidden">
                <div class="form-group">
                    <label>Name</label>
                    <input type="text" id="signup-name" required placeholder="Your name">
                </div>
                <div class="form-group">
                    <label>Email</label>
                    <input type="email" id="signup-email" required placeholder="you@example.com">
                </div>
                <div class="form-group">
                    <label>Password</label>
                    <input type="password" id="signup-password" required placeholder="At least 6 characters">
                </div>
                <div class="form-group">
                    <label for="signup-phone">Phone number <span class="text-muted signup-need">(optional)</span></label>
                    <input type="tel" id="signup-phone" inputmode="tel" autocomplete="tel" maxlength="20" placeholder="e.g. 98765 43210">
                </div>
                <div class="form-group">
                    <label for="signup-dupr">DUPR ID <span class="text-muted signup-need">(optional)</span></label>
                    <input type="text" id="signup-dupr" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" placeholder="e.g. 9XQ4LK">
                </div>
                <label class="signup-check auth-organizer-check"><input type="checkbox" id="signup-organizer"> I want to organise events</label>
                <p class="auth-hint" id="signup-organizer-hint">Everyone can enrol and play. To create and run events, tick this: a super user checks your email, phone and DUPR ID, then approves you.</p>
                <button type="submit" class="btn btn-primary">Sign Up</button>
            </form>
            <div class="auth-divider"><span>or</span></div>
            <div class="social-login">
                <button class="btn btn-social btn-google" id="btn-google-login">
                    <span class="social-icon">&#127758;</span> Continue with Google
                </button>
            </div>
            <p class="auth-hint auth-hint-center">Signed in with Google? You can request organiser access from your dashboard.</p>
            <div id="auth-error" class="auth-error hidden"></div>
        </div>
    `;
    document.body.appendChild(overlay);

    // Came from a signup sheet: say why they are signing in, and offer the way back.
    const signupReturn = readSignupReturn();
    if (signupReturn) {
        const note = document.createElement('p');
        note.className = 'auth-hint';
        note.textContent = 'Sign in to continue to the event signup.';
        overlay.querySelector('.auth-tabs').before(note);
        const back = document.createElement('a');
        back.className = 'auth-back-link';
        back.href = signupReturn.next;
        back.textContent = '← Back to signup sheet';
        back.addEventListener('click', () => clearSignupReturn());
        overlay.querySelector('.modal').append(back);
    }

    // Asking to organise makes phone and DUPR ID required.
    const organizerBox = document.getElementById('signup-organizer');
    organizerBox.addEventListener('change', () => {
        overlay.querySelectorAll('.signup-need').forEach(el => { el.textContent = organizerBox.checked ? '(required)' : '(optional)'; });
        document.getElementById('signup-phone').required = organizerBox.checked;
        document.getElementById('signup-dupr').required = organizerBox.checked;
    });

    const authError = document.getElementById('auth-error');
    const loginForm = document.getElementById('login-form');
    const signupForm = document.getElementById('signup-form');

    if (!API_BASE || API_BASE === 'null') {
        authError.textContent = 'Cannot connect to server. Open the app via http://localhost:4444 or deploy it.';
        authError.classList.remove('hidden');
        loginForm.querySelectorAll('input, button[type="submit"]').forEach(el => el.disabled = true);
        signupForm.querySelectorAll('input, button[type="submit"]').forEach(el => el.disabled = true);
        return;
    }

    // OAuth returns to this page; the pending signup sheet (if any) is kept in sessionStorage.
    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        authError.classList.add('hidden');
        const email = document.getElementById('login-email').value;
        const password = document.getElementById('login-password').value;
        try {
            const res = await api(`${API_BASE}/auth/login`, {
                method: 'POST',
                body: JSON.stringify({ email, password })
            });
            localStorage.setItem('gm_token', res.token);
            setUser(res.user);
            closeLoginModal();
            dismissWelcomeScreen();
            if (await resumeSignupReturn()) return;
            switchView('dashboard');
            showToast('Welcome back!');
        } catch (err) {
            authError.textContent = err.message;
            authError.classList.remove('hidden');
        }
    });

    signupForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        authError.classList.add('hidden');
        const name = document.getElementById('signup-name').value;
        const email = document.getElementById('signup-email').value;
        const password = document.getElementById('signup-password').value;
        const phone = document.getElementById('signup-phone').value.trim();
        const duprId = cleanDuprIdInput(document.getElementById('signup-dupr').value);
        const requestOrganizer = document.getElementById('signup-organizer').checked;
        const problem = playerDetailsProblem({ phone, duprId, required: requestOrganizer });
        if (problem) {
            authError.textContent = requestOrganizer ? `${problem} To organise events we need your phone and DUPR ID.` : problem;
            authError.classList.remove('hidden');
            return;
        }
        try {
            const res = await api(`${API_BASE}/auth/register`, {
                method: 'POST',
                body: JSON.stringify({ name, email, password, phone, duprId, requestOrganizer })
            });
            localStorage.setItem('gm_token', res.token);
            setUser(res.user);
            closeLoginModal();
            dismissWelcomeScreen();
            if (await resumeSignupReturn()) return;
            switchView('dashboard');
            showToast(requestOrganizer ? 'Account created — organiser request sent for approval' : 'Account created!');
        } catch (err) {
            authError.textContent = err.message;
            authError.classList.remove('hidden');
        }
    });

    document.getElementById('btn-google-login').addEventListener('click', () => {
        window.location.href = `${API_BASE}/auth/google?redirect_to=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    });
}

function closeLoginModal() {
    const modal = document.getElementById('login-modal');
    if (modal) modal.remove();
    if (!isLoggedIn()) {
        const btn = document.getElementById('enter-btn');
        if (btn) btn.classList.remove('hidden');
    }
}

function switchAuthTab(tab) {
    const loginForm = document.getElementById('login-form');
    const signupForm = document.getElementById('signup-form');
    const loginTab = document.getElementById('tab-login');
    const signupTab = document.getElementById('tab-signup');
    if (tab === 'login') {
        loginForm.classList.remove('hidden');
        signupForm.classList.add('hidden');
        loginTab.classList.add('active');
        signupTab.classList.remove('active');
    } else {
        loginForm.classList.add('hidden');
        signupForm.classList.remove('hidden');
        loginTab.classList.remove('active');
        signupTab.classList.add('active');
    }
    document.getElementById('auth-error').classList.add('hidden');
}

async function renderDashboard() {
    // currentUser may be null if we transitioned from share/guest mode.
    // Fetch the logged-in user before rendering so the name and avatar are correct.
    if (!currentUser && getToken()) {
        try {
            const data = await api(`${API_BASE}/auth/me`, { timeoutMs: 8000 });
            setUser(data.user);
        } catch (err) {
            // Token invalid — clear it and bail out to login
            clearUser();
            showLoginModal();
            return;
        }
    }

    const user = currentUser || { name: 'Player', email: '' };
    setOrganizerNav(!!user.canOrganize);
    if (!user.canOrganize) {
        renderPlayerDashboard(user);
        return;
    }
    app.innerHTML = `
        <div class="dashboard-header">
            <div class="user-info">
                <div class="user-avatar">${escapeHtml(user.name.charAt(0).toUpperCase())}</div>
                <div class="user-meta">
                    <div class="user-name">${escapeHtml(user.name)}</div>
                    <div class="user-email">${escapeHtml(user.email || '')}</div>
                </div>
            </div>
            <div class="header-actions">
                <button class="btn btn-secondary btn-sm" id="my-profile-btn">My profile</button>
                <button class="btn btn-secondary btn-sm" id="logout-btn">Logout</button>
            </div>
        </div>
        ${renderSuperUserBar(user)}
        <div class="flex justify-between items-center mb-2">
            <h2 class="card-title">My Events</h2>
            <button class="btn btn-primary btn-sm" id="create-event-btn">+ New</button>
        </div>
        <div id="events-list">Loading...</div>
    `;
    document.getElementById('create-event-btn').addEventListener('click', openCreateEventModal);
    document.getElementById('my-profile-btn').addEventListener('click', () => openProfileModal());
    document.getElementById('logout-btn').addEventListener('click', () => {
        if (confirm('Logout? You will need to sign in again to access your events and players.')) {
            logout();
        }
    });
    wireSuperUserBar(user);
    loadEventsList();
}

// ---------- Players: everyone who signs in. Organisers also create events. ----------

/** Players have no player directory; that tab is for organisers. */
function setOrganizerNav(canOrganize) {
    const playersBtn = document.querySelector('.nav-btn[data-view="players"]');
    if (playersBtn) playersBtn.hidden = !canOrganize;
}

const DUPR_ID_RE = /^[A-Z0-9]{4,20}$/;
function cleanDuprIdInput(raw) {
    return String(raw || '').replace(/\s/g, '').toUpperCase();
}

/** Client-side check of phone / DUPR ID; the server checks again. Returns a message or ''. */
function playerDetailsProblem({ phone, duprId, required = false, requireDupr = false }) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (required && !digits) return 'Please enter your phone number.';
    if (digits && (digits.length < 7 || digits.length > 15)) return 'Enter a valid phone number (7 to 15 digits).';
    if ((required || requireDupr) && !duprId) return 'Please enter your DUPR ID.';
    if (duprId && !DUPR_ID_RE.test(duprId)) return 'DUPR ID should be 4 to 20 letters or digits.';
    return '';
}

// A signup sheet sends people here to sign in (or edit their profile), then back:
// /?next=/signup.html?s=TOKEN[&profile=1][&dupr=1]. Kept in sessionStorage so it
// survives the Google sign-in round trip.
const SIGNUP_RETURN_KEY = 'gm_signup_return';

function readSignupReturn() {
    try { return JSON.parse(sessionStorage.getItem(SIGNUP_RETURN_KEY) || 'null'); } catch { return null; }
}
function clearSignupReturn() {
    try { sessionStorage.removeItem(SIGNUP_RETURN_KEY); } catch {}
}

(function captureSignupReturn() {
    const url = new URL(window.location.href);
    const next = url.searchParams.get('next') || '';
    if (!next) return;
    // Only ever send people back to one of our signup sheets.
    if (/^\/signup\.html\?s=[\w-]+$/.test(next)) {
        try {
            sessionStorage.setItem(SIGNUP_RETURN_KEY, JSON.stringify({
                next,
                profile: url.searchParams.get('profile') === '1',
                dupr: url.searchParams.get('dupr') === '1',
            }));
        } catch {}
    }
    ['next', 'profile', 'dupr'].forEach(k => url.searchParams.delete(k));
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
})();

/**
 * Signed in and came from a signup sheet: finish what the sheet asked for (profile,
 * DUPR ID), then go back to it. Returns true when it took over.
 */
async function resumeSignupReturn() {
    const ret = readSignupReturn();
    if (!ret) return false;
    const goBack = () => { clearSignupReturn(); window.location.href = ret.next; };
    if (!ret.profile && !ret.dupr) {
        goBack();
        return true;
    }
    let profile = null;
    try { profile = (await api(`${API_BASE}/me/profile`, { timeoutMs: 15000 })).profile; } catch {}
    if (!ret.profile && profile && profile.duprId) {
        goBack();
        return true;
    }
    switchView('dashboard'); // something behind the dialog
    openProfileModal({ requireDupr: ret.dupr, onDone: goBack });
    return true;
}

/** Edit name / phone / DUPR ID. `onDone` runs after saving or cancelling (signup sheet return). */
async function openProfileModal({ requireDupr = false, onDone = null } = {}) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">My player profile</div>
                <button class="modal-close" aria-label="Close">&times;</button>
            </div>
            <div class="modal-body-slot">Loading…</div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => { overlay.remove(); if (onDone) onDone(); };
    overlay.querySelector('.modal-close').addEventListener('click', close);
    if (!onDone) closeOnBackdropClick(overlay, close);
    const slot = overlay.querySelector('.modal-body-slot');

    let data;
    try {
        data = await api(`${API_BASE}/me/profile`, { timeoutMs: 15000 });
    } catch (err) {
        slot.innerHTML = `<p class="text-danger">${escapeHtml(err.message)}</p>`;
        return;
    }
    const p = data.profile || { name: data.accountName || '', phone: '', duprId: '' };

    // Organiser access is asked for here (and on the sign-up form), not advertised elsewhere.
    const me = currentUser || {};
    const orgStatus = me.organizerStatus || 'NONE';
    const canAsk = !me.canOrganize && !me.impersonator && orgStatus !== 'PENDING';
    let rejectNote = '';
    if (orgStatus === 'REJECTED') {
        try { rejectNote = (await api(`${API_BASE}/me/organizer`)).note || ''; } catch {}
    }
    const organizerHtml = me.canOrganize ? ''
        : orgStatus === 'PENDING'
            ? '<p class="auth-hint profile-org-status">Organiser access requested — waiting for a super user to approve it.</p>'
            : canAsk ? `
                <label class="signup-check auth-organizer-check"><input type="checkbox" id="pf-organizer">
                    ${orgStatus === 'REJECTED' ? 'Ask again to organise events' : 'I want to organise events'}</label>
                <p class="auth-hint">${orgStatus === 'REJECTED'
                    ? `Your earlier request was not approved${rejectNote ? `: ${escapeHtml(rejectNote)}` : '.'} `
                    : ''}A super user checks your email, phone and DUPR ID before approving.</p>` : '';

    slot.innerHTML = `
        ${requireDupr ? '<div class="auth-context">The event you are enrolling in is a DUPR game: please add your DUPR ID.</div>' : ''}
        <form id="profile-form" novalidate>
            <div class="form-group"><label for="pf-name">Name</label>
                <input id="pf-name" name="name" maxlength="60" autocomplete="name" required value="${escapeHtml(p.name)}"></div>
            <div class="form-group"><label for="pf-phone">Phone number <span class="text-muted">(optional)</span></label>
                <input id="pf-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="20" value="${escapeHtml(p.phone)}"></div>
            <div class="form-group"><label for="pf-dupr">DUPR ID ${requireDupr ? '' : '<span class="text-muted">(optional)</span>'}</label>
                <input id="pf-dupr" name="duprId" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20"
                    value="${escapeHtml(p.duprId)}" placeholder="e.g. 9XQ4LK"></div>
            <p class="auth-hint">Email: ${escapeHtml(data.email)}</p>
            ${organizerHtml}
            <div id="pf-error" class="auth-error hidden"></div>
            <div class="share-modal-actions profile-actions">
                <button type="button" class="btn btn-secondary" id="pf-back">Back</button>
                <button type="button" class="btn btn-secondary profile-signout" id="pf-signout">Sign out</button>
                <button type="submit" class="btn btn-primary">Save</button>
            </div>
        </form>`;
    slot.querySelector('#pf-back').addEventListener('click', close);
    slot.querySelector('#pf-signout').addEventListener('click', () => {
        if (!confirm('Sign out of GameManager on this device?')) return;
        overlay.remove();
        if (onDone) {
            // Came from a signup sheet: go back to it, signed out.
            clearUser();
            onDone();
        } else {
            logout();
        }
    });
    const form = slot.querySelector('#profile-form');
    (requireDupr && !p.duprId ? form.elements.duprId : form.elements.name).focus();
    // Asking to organise makes phone and DUPR ID required.
    const organizerBox = slot.querySelector('#pf-organizer');
    organizerBox?.addEventListener('change', () => {
        slot.querySelectorAll('label[for="pf-phone"] .text-muted, label[for="pf-dupr"] .text-muted')
            .forEach(el => { el.textContent = organizerBox.checked ? '(required)' : '(optional)'; });
    });
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errorEl = slot.querySelector('#pf-error');
        const body = {
            name: form.elements.name.value.trim(),
            phone: form.elements.phone.value.trim(),
            duprId: cleanDuprIdInput(form.elements.duprId.value),
        };
        const askOrganizer = !!organizerBox?.checked;
        const problem = !body.name ? 'Please enter your name.'
            : playerDetailsProblem({ ...body, requireDupr, required: askOrganizer });
        if (problem) {
            // A missing (not malformed) phone or DUPR ID: say why it's needed.
            errorEl.textContent = askOrganizer && body.name && problem.startsWith('Please')
                ? `${problem} To organise events we need your phone and DUPR ID.` : problem;
            errorEl.classList.remove('hidden');
            return;
        }
        const btn = form.querySelector('button[type="submit"]');
        const restore = setButtonLoading(btn, 'Saving…');
        try {
            await api(`${API_BASE}/me/profile`, { method: 'PUT', body: JSON.stringify(body), timeoutMs: 15000 });
            if (askOrganizer) {
                const res = await api(`${API_BASE}/me/organizer/request`, {
                    method: 'POST', body: JSON.stringify({ phone: body.phone, duprId: body.duprId }), timeoutMs: 15000,
                });
                if (currentUser) currentUser.organizerStatus = res.status;
            }
            overlay.remove();
            showToast(askOrganizer ? 'Profile saved — organiser request sent for approval' : 'Profile saved');
            if (onDone) onDone();
            else if (document.getElementById('player-profile-card')) loadPlayerProfileCard();
        } catch (err) {
            if (typeof restore === 'function') restore();
            errorEl.textContent = err.message;
            errorEl.classList.remove('hidden');
        }
    });
}

function renderPlayerDashboard(user) {
    app.innerHTML = `
        <div class="dashboard-header">
            <div class="user-info">
                <div class="user-avatar">${escapeHtml(user.name.charAt(0).toUpperCase())}</div>
                <div class="user-meta">
                    <div class="user-name">${escapeHtml(user.name)}</div>
                    <div class="user-email">${escapeHtml(user.email || '')}</div>
                </div>
            </div>
            <div class="header-actions">
                <button class="btn btn-secondary btn-sm" id="logout-btn">Logout</button>
            </div>
        </div>
        ${renderSuperUserBar(user)}
        <section class="card player-card" id="player-profile-card"><div class="text-muted">Loading your profile…</div></section>
        <h2 class="card-title player-section-title">My enrolments</h2>
        <div id="enrolments-list"><div class="text-muted">Loading…</div></div>
        <h2 class="card-title player-section-title">Upcoming events</h2>
        <div id="upcoming-list"><div class="text-muted">Loading…</div></div>
        <div id="player-events-wrap" class="hidden">
            <h2 class="card-title player-section-title">Your events</h2>
            <div id="events-list"></div>
        </div>`;
    document.getElementById('logout-btn').addEventListener('click', () => {
        if (confirm('Logout?')) logout();
    });
    wireSuperUserBar(user);
    if (user.organizerStatus === 'PENDING') {
        // Approved since this page loaded? Switch to the organiser dashboard.
        api(`${API_BASE}/auth/me`, { timeoutMs: 8000 }).then(({ user: fresh }) => {
            if (fresh && fresh.canOrganize && document.getElementById('player-profile-card')) {
                setUser(fresh);
                showToast('Your organiser access was approved — you can now create events');
                renderDashboard();
            }
        }).catch(() => {});
    }
    loadPlayerProfileCard();
    loadEnrolments();
    loadUpcomingEvents();
    // Events shared with them, or events they ran before access was revoked.
    loadEventsList({
        onEmpty: () => document.getElementById('player-events-wrap')?.classList.add('hidden'),
        onLoaded: () => document.getElementById('player-events-wrap')?.classList.remove('hidden'),
    });
}

async function loadPlayerProfileCard() {
    const card = document.getElementById('player-profile-card');
    if (!card) return;
    try {
        const data = await api(`${API_BASE}/me/profile`, { timeoutMs: 15000 });
        const p = data.profile || { name: data.accountName || '', phone: '', duprId: '' };
        const missing = '<span class="text-muted">Not added</span>';
        card.innerHTML = `
            <div class="player-card-head">
                <div>
                    <div class="player-card-title">Player profile</div>
                    <div class="player-card-sub">Used when you tap Enrol me on a signup sheet</div>
                </div>
                <button class="btn btn-secondary btn-sm" id="edit-profile-btn">Edit</button>
            </div>
            <dl class="player-facts">
                <div><dt>Name</dt><dd>${escapeHtml(p.name)}</dd></div>
                <div><dt>Phone</dt><dd>${p.phone ? escapeHtml(p.phone) : missing}</dd></div>
                <div><dt>DUPR ID</dt><dd>${p.duprId ? escapeHtml(p.duprId) : missing}</dd></div>
                <div><dt>Email</dt><dd>${escapeHtml(data.email)}</dd></div>
            </dl>`;
        card.querySelector('#edit-profile-btn').addEventListener('click', () => openProfileModal());
    } catch (err) {
        card.innerHTML = `<div class="text-danger">Could not load your profile: ${escapeHtml(err.message)}</div>`;
    }
}

const ENROLMENT_LABELS = { PAID: 'Paid', UNPAID: 'Not paid', PAY_AT_VENUE: 'Pay at venue' };

function formatEventWhen(e) {
    const clock = (hm) => new Date(`2000-01-01T${hm}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const time = e.time && (e.endTime ? `${clock(e.time)}–${clock(e.endTime)}` : clock(e.time));
    return [e.date && new Date(`${e.date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }),
        time, [e.venue, e.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
}

/** Events open for signup that the player hasn't joined yet. */
async function loadUpcomingEvents() {
    const list = document.getElementById('upcoming-list');
    if (!list) return;
    try {
        const { events } = await api(`${API_BASE}/me/profile/upcoming`, { timeoutMs: 15000 });
        if (!events.length) {
            list.innerHTML = '<div class="empty-state player-empty"><p>No events are open for signup right now.</p></div>';
            return;
        }
        list.innerHTML = events.map(e => {
            const spots = e.spotsLeft == null ? '' : e.spotsLeft === 0 ? 'Full · waitlist' : `${e.spotsLeft} spot${e.spotsLeft === 1 ? '' : 's'} left`;
            return `
                <a class="list-item enrolment-item" href="signup.html?s=${encodeURIComponent(e.token)}">
                    <div style="flex:1; min-width:0">
                        <div class="list-item-title">${escapeHtml(e.title)}</div>
                        <div class="list-item-meta">${escapeHtml(formatEventWhen(e) || 'Date to be announced')}</div>
                        <div class="list-item-meta">${escapeHtml([e.format, e.duprRequired && 'DUPR game'].filter(Boolean).join(' · '))}</div>
                    </div>
                    <div class="enrolment-status">
                        ${e.fee ? `<span class="upcoming-fee">${escapeHtml(e.fee)}</span>` : ''}
                        ${spots ? `<span class="text-muted">${escapeHtml(spots)}</span>` : ''}
                        <span class="upcoming-cta">Enrol ›</span>
                    </div>
                </a>`;
        }).join('');
    } catch (err) {
        list.innerHTML = `<div class="text-danger">Could not load upcoming events: ${escapeHtml(err.message)}</div>`;
    }
}

async function loadEnrolments() {
    const list = document.getElementById('enrolments-list');
    if (!list) return;
    try {
        const { enrolments } = await api(`${API_BASE}/me/profile/enrolments`, { timeoutMs: 15000 });
        if (!enrolments.length) {
            list.innerHTML = `<div class="empty-state player-empty">
                <p>You haven't enrolled in any events yet. When an organiser shares a signup link, open it and tap <strong>Enrol me</strong>.</p>
            </div>`;
            return;
        }
        const clock = (hm) => new Date(`2000-01-01T${hm}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        list.innerHTML = enrolments.map(e => {
            const when = [e.date && new Date(`${e.date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }),
                e.time && clock(e.time), [e.venue, e.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
            const standing = e.ended ? 'Ended' : e.waitlisted ? 'Waitlist' : 'Enrolled';
            // Events an organiser added you to may have no signup link to open.
            const tag = e.token ? 'a' : 'div';
            const href = e.token ? ` href="signup.html?s=${encodeURIComponent(e.token)}"` : '';
            return `
                <${tag} class="list-item enrolment-item${e.ended ? ' is-ended' : ''}"${href}>
                    <div style="flex:1">
                        <div class="list-item-title">${escapeHtml(e.title)}</div>
                        <div class="list-item-meta">${escapeHtml(when || (e.addedByOrganizer ? '' : 'Date to be announced'))}</div>
                        ${e.addedByOrganizer ? '<div class="list-item-meta">Added by the organiser</div>' : ''}
                    </div>
                    <div class="enrolment-status">
                        <span class="enrolment-standing enrolment-${standing.toLowerCase()}">${standing}</span>
                        <span class="text-muted">${ENROLMENT_LABELS[e.paymentStatus] || ''}</span>
                        ${!e.ended && (!e.approved || !e.paymentVerified) ? `<span class="enrolment-pending">${!e.approved ? 'Awaiting organiser approval' : 'Payment awaiting confirmation'}</span>` : ''}
                    </div>
                </${tag}>`;
        }).join('');
    } catch (err) {
        list.innerHTML = `<div class="text-danger">Could not load your enrolments: ${escapeHtml(err.message)}</div>`;
    }
}

// ---------- Super user: organiser requests ----------

async function refreshPendingOrganizerCount() {
    const el = document.getElementById('organizer-pending-count');
    if (!el) return;
    try {
        const data = await api(`${API_BASE}/admin/organizers?status=PENDING`);
        el.textContent = data.counts.PENDING ? String(data.counts.PENDING) : '';
    } catch {
        el.textContent = '';
    }
}

function openOrganizerRequestsModal() {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal review-modal">
            <div class="modal-header">
                <div class="modal-title">Organiser requests</div>
                <button class="modal-close" aria-label="Close">&times;</button>
            </div>
            <p class="text-muted" style="font-size:13px; margin:0 0 10px;">Check the email, phone and DUPR ID before approving. Approved people can create events; revoking stops new events but keeps their existing ones.</p>
            <div class="review-tabs" role="tablist">
                <button class="review-tab" data-status="PENDING">Pending</button>
                <button class="review-tab" data-status="APPROVED">Approved</button>
                <button class="review-tab" data-status="REJECTED">Rejected</button>
            </div>
            <div id="organizer-request-list" class="review-list">Loading…</div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => { overlay.remove(); refreshPendingOrganizerCount(); };
    overlay.querySelector('.modal-close').addEventListener('click', close);
    closeOnBackdropClick(overlay, close);

    const list = overlay.querySelector('#organizer-request-list');
    let current = 'PENDING';
    const actionsFor = {
        PENDING: [['APPROVED', 'Approve', 'btn-primary'], ['REJECTED', 'Reject', 'btn-secondary']],
        APPROVED: [['REJECTED', 'Revoke', 'btn-secondary']],
        REJECTED: [['APPROVED', 'Approve', 'btn-primary']],
    };
    const label = (s) => `${s.charAt(0)}${s.slice(1).toLowerCase()}`;

    async function load() {
        overlay.querySelectorAll('.review-tab').forEach(t => t.classList.toggle('active', t.dataset.status === current));
        list.innerHTML = 'Loading…';
        try {
            const data = await api(`${API_BASE}/admin/organizers?status=${current}`);
            overlay.querySelectorAll('.review-tab').forEach(t => {
                t.textContent = `${label(t.dataset.status)} (${data.counts[t.dataset.status] || 0})`;
            });
            if (!data.requests.length) {
                list.innerHTML = `<div class="text-muted" style="padding:16px 0; text-align:center;">No ${current.toLowerCase()} requests.</div>`;
                return;
            }
            list.innerHTML = data.requests.map(r => `
                <div class="review-item" data-id="${escapeHtml(r.userId)}">
                    <div class="review-title">${escapeHtml(r.name)}${r.accountName && r.accountName !== r.name ? ` <span class="text-muted">(account: ${escapeHtml(r.accountName)})</span>` : ''}</div>
                    <div class="review-meta">Email: ${r.email ? `<a href="mailto:${escapeHtml(r.email)}">${escapeHtml(r.email)}</a>` : '—'} · signed up with ${escapeHtml(LOGIN_METHOD_LABELS[r.provider] || (r.provider === 'local' ? 'email & password' : r.provider || 'unknown'))}</div>
                    <div class="review-meta">Phone: ${r.phone ? `<a href="tel:${escapeHtml(r.phone)}">${escapeHtml(r.phone)}</a>` : '—'} · DUPR ID: <strong>${escapeHtml(r.duprId || '—')}</strong></div>
                    <div class="review-meta">Requested ${escapeHtml(formatStatDate(r.requestedAt))}${r.events ? ` · owns ${r.events} event${r.events === 1 ? '' : 's'}` : ''}</div>
                    ${r.decidedBy ? `<div class="review-meta">${label(r.status)} by ${escapeHtml(r.decidedBy)}${r.decidedAt ? ` · ${escapeHtml(formatStatDate(r.decidedAt))}` : ''}${r.note ? ` · “${escapeHtml(r.note)}”` : ''}</div>` : ''}
                    <div class="review-actions">
                        ${actionsFor[current].map(([to, text, cls]) => `<button class="btn ${cls} btn-sm" data-to="${to}">${text}</button>`).join('')}
                    </div>
                </div>`).join('');
            list.querySelectorAll('.review-item button[data-to]').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const item = btn.closest('.review-item');
                    const to = btn.dataset.to;
                    let note;
                    if (to === 'REJECTED') {
                        note = prompt(current === 'APPROVED'
                            ? 'Reason for revoking organiser access (optional, shown to them):'
                            : 'Reason for rejecting (optional, shown to them):', '');
                        if (note === null) return;
                    }
                    const restore = setButtonLoading(btn, '…');
                    try {
                        await api(`${API_BASE}/admin/organizers/${encodeURIComponent(item.dataset.id)}/decision`, {
                            method: 'POST',
                            body: JSON.stringify({ status: to, note }),
                        });
                        showToast(to === 'APPROVED' ? 'Approved — they can now create events' : current === 'APPROVED' ? 'Organiser access revoked' : 'Request rejected');
                        load();
                    } catch (err) {
                        if (typeof restore === 'function') restore();
                        showToast(err.message);
                    }
                });
            });
        } catch (err) {
            list.innerHTML = `<div class="text-danger">${escapeHtml(err.message)}</div>`;
        }
    }

    overlay.querySelectorAll('.review-tab').forEach(t => t.addEventListener('click', () => { current = t.dataset.status; load(); }));
    load();
}

// ---------- Super user: organisers' players that look like someone who signed up ----------

function openDuplicatePlayersModal() {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal review-modal">
            <div class="modal-header">
                <div class="modal-title">Duplicate players</div>
                <button class="modal-close" aria-label="Close">&times;</button>
            </div>
            <p class="text-muted" style="font-size:13px; margin:0 0 10px;">Players organisers added who have the same DUPR ID, phone or email as someone who signed up. Linking keeps their past games and counts them for that person; players with no events are replaced outright.</p>
            <div id="duplicate-players-list" class="review-list">Loading…</div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector('.modal-close').addEventListener('click', close);
    closeOnBackdropClick(overlay, close);
    const list = overlay.querySelector('#duplicate-players-list');

    async function load() {
        list.innerHTML = 'Loading…';
        try {
            const groups = await api(`${API_BASE}/players/duplicates`);
            if (!groups.length) {
                list.innerHTML = '<div class="text-muted" style="padding:16px 0; text-align:center;">No likely duplicates.</div>';
                return;
            }
            list.innerHTML = groups.map(g => `
                <div class="review-item">
                    <div class="review-title">${accountPlayerLabelHtml(g.account)}</div>
                    ${g.players.map(p => `
                        <div class="player-link-row">
                            ${escapeHtml(withDuprId(p.name, p))}
                            <span class="account-hint">by ${escapeHtml(p.owner)} · ${MATCHED_BY_LABELS[p.matchedBy] || p.matchedBy} · ${p.events} event${p.events === 1 ? '' : 's'}</span>
                            <button type="button" class="link-btn" data-link="${p.id}" data-user-id="${escapeHtml(g.account.userId)}" data-name="${escapeHtml(g.account.name)}" data-from="${escapeHtml(p.name)}">Link</button>
                        </div>`).join('')}
                </div>`).join('');
            bindPlayerLinkButtons(list, load);
        } catch (err) {
            list.innerHTML = `<div class="text-danger">${escapeHtml(err.message)}</div>`;
        }
    }
    load();
}

navBtns.forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
});

function showBackButton() {
    return `<button class="icon-btn" id="back-btn">&#8592;</button>`;
}

function renderEvents() {
    app.innerHTML = `
        <div class="flex justify-between items-center mb-2">
            <h2 class="card-title">Events</h2>
            <button class="btn btn-primary btn-sm" id="create-event-btn">+ New</button>
        </div>
        <div id="events-list">Loading...</div>
    `;
    document.getElementById('create-event-btn').addEventListener('click', openCreateEventModal);
    loadEventsList();
}

/** `onEmpty` / `onLoaded`: the player dashboard shows the list only when there is something in it. */
async function loadEventsList({ onEmpty = null, onLoaded = null } = {}) {
    try {
        const [ownedEvents, sharedEvents] = await Promise.all([
            api(`${API_BASE}/events`).catch(() => []),
            api(`${API_BASE}/events/shared`).catch(() => [])
        ]);
        const allEvents = [...(ownedEvents || []), ...(sharedEvents || [])];
        const container = document.getElementById('events-list');
        if (!container) return;
        if (!allEvents.length && onEmpty) return onEmpty();
        if (onLoaded) onLoaded();
        if (!allEvents.length) {
            container.innerHTML = `
                <div class="empty-state">
                    <div class="empty-state-icon">&#128197;</div>
                    <p>No events yet. Create one to get started!</p>
                </div>`;
            return;
        }
        const sharedIds = new Set((sharedEvents || []).map(e => e.id));
        const renderEventCard = (e) => {
            const isShared = sharedIds.has(e.id) || (e.sharedAccess && e.sharedAccess.length > 0);
            const isOwner = currentUser && e.ownerId === currentUser.id;
            let actionHtml = '';
            if (isOwner) {
                const unshare = isShared
                    ? `<span class="delete-link unshare-btn" data-event-id="${e.id}">Unshare</span> `
                    : '';
                actionHtml = `
                    ${e.endedAt
                        ? `<span class="delete-link rename-event-btn" data-event-id="${e.id}" data-event-name="${escapeHtml(e.name)}">Rename</span>`
                        : `<span class="delete-link edit-event-btn" data-event-id="${e.id}" data-event-name="${escapeHtml(e.name)}" data-event-courts="${e.courts || 0}" data-event-games="${e.totalGamesToPlay}" data-event-format="${e.format || 'ROTATING_DOUBLES'}" data-event-owner="${e.ownerId || ''}">Edit</span>`}
                    <span class="delete-link copy-event-btn" data-event-id="${e.id}" data-event-name="${escapeHtml(e.name)}">Copy</span>
                    ${unshare}<span class="delete-link delete-event-btn" data-event-id="${e.id}">Delete</span>`;
            } else {
                actionHtml = '<span class="text-muted" style="font-size:11px;">Shared</span>';
            }
            const lifecycle = getEventListStatus(e);
            const statusLabel = lifecycle === 'active' ? 'Active' : lifecycle === 'ended' ? 'Ended' : 'Not started';
            const createdLabel = formatEventCreatedAt(e);
            const endedOverlay = lifecycle === 'ended'
                ? `<div class="event-ended-lock-overlay" aria-hidden="true">${ENDED_EVENT_LOCK_SVG}</div>`
                : '';
            return `
            <div class="list-item event-status-${lifecycle}" data-event-id="${e.id}">
                ${endedOverlay}
                <div style="flex:1">
                    <div class="list-item-title">${escapeHtml(e.name)}${isOfflineEvent(e) ? ` ${OFFLINE_BADGE_HTML}` : ''}${isShared ? ' <span class="shared-badge">Shared</span>' : ''} <span class="event-status-badge event-status-badge-${lifecycle}">${statusLabel}</span>${leaderboardStatusBadge(e)}</div>
                    <div class="list-item-meta">${isOfflineEvent(e)
                        ? [formatOfflineDate(e.startedAt), e.city, getEventFormatLabel(e), `${(e.gameHistory || []).length} games imported from score sheet`].filter(Boolean).map(escapeHtml).join(' | ')
                        : `${createdLabel ? `Created ${createdLabel} | ` : ''}${e.city ? `${escapeHtml(e.city)} | ` : ''}${getEventFormatLabel(e)}${isKocEvent(e) ? '' : ` | ${e.totalGamesToPlay} games`} | ${e.courts || 0} courts`}</div>
                </div>
                <div class="list-item-actions">${actionHtml}</div>
            </div>
        `;
        };
        container.innerHTML = groupEventsByStatus(allEvents).map(group => `
            <section class="events-list-group">
                <h3 class="events-list-group-title events-list-group-title-${group.key}">${group.label}</h3>
                ${group.events.map(renderEventCard).join('')}
            </section>
        `).join('');
        container.querySelectorAll('.list-item').forEach(item => {
            item.addEventListener('click', (e) => {
                if (e.target.closest('.list-item-actions')) return;
                openEventDetail(item.dataset.eventId);
            });
        });
        container.querySelectorAll('.rename-event-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                openRenameEventModal(
                    btn.dataset.eventId,
                    btn.dataset.eventName || '',
                    allEvents.find(x => x.id === btn.dataset.eventId)?.city || ''
                );
            });
        });
        container.querySelectorAll('.edit-event-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                openEditEventSettingsModal({
                    id: btn.dataset.eventId,
                    name: btn.dataset.eventName || '',
                    courts: parseInt(btn.dataset.eventCourts, 10) || 1,
                    totalGamesToPlay: parseInt(btn.dataset.eventGames, 10) || 1,
                    format: btn.dataset.eventFormat || 'ROTATING_DOUBLES',
                    ownerId: btn.dataset.eventOwner || '',
                    city: allEvents.find(x => x.id === btn.dataset.eventId)?.city,
                    startedAt: allEvents.find(x => x.id === btn.dataset.eventId)?.startedAt,
                    koc: allEvents.find(x => x.id === btn.dataset.eventId)?.koc,
                }, { onSaved: () => loadEventsList() });
            });
        });
        container.querySelectorAll('.copy-event-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                openCopyEventModal(btn.dataset.eventId, btn.dataset.eventName || '');
            });
        });
        container.querySelectorAll('.delete-event-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const eventId = btn.dataset.eventId;
                if (!confirm('Delete this event? This cannot be undone.')) return;
                try {
                    await api(`${API_BASE}/events/${eventId}`, { method: 'DELETE' });
                    showToast('Event deleted');
                    loadEventsList();
                } catch (err) {
                    showToast(err.message);
                }
            });
        });
        container.querySelectorAll('.unshare-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const eventId = btn.dataset.eventId;
                if (!confirm('Remove all share links for this event?')) return;
                try {
                    await api(`${API_BASE}/events/${eventId}/share`, { method: 'DELETE' });
                    showToast('All share links removed');
                    loadEventsList();
                } catch (err) {
                    showToast(err.message);
                }
            });
        });
    } catch (err) {
        app.innerHTML = `<div class="empty-state"><p class="text-danger">Failed to load events</p><p class="text-muted">${escapeHtml(err.message)}</p></div>`;
    }
}

/**
 * Close a modal when the user clicks its backdrop. Only closes if the press
 * AND the release both happen on the backdrop, so drag-selecting text in an
 * input and releasing outside the dialog does not dismiss it.
 */
function closeOnBackdropClick(overlay, close) {
    let pressedOnBackdrop = false;
    overlay.addEventListener('mousedown', (e) => { pressedOnBackdrop = e.target === overlay; });
    overlay.addEventListener('click', (e) => {
        if (pressedOnBackdrop && e.target === overlay) close();
        pressedOnBackdrop = false;
    });
}

function openCreateEventModal() {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Create Event</div>
                <button class="modal-close">&times;</button>
            </div>
            <form id="create-event-form">
                <div class="form-group">
                    <label>Event Name</label>
                    <input type="text" name="name" required placeholder="e.g. Friday Night Pickleball">
                </div>
                <div class="form-group">
                    <label>Event Format</label>
                    <select name="format" id="event-format-select">
                        <option value="ROTATING_DOUBLES">Rotating Doubles</option>
                        <option value="FIXED_PARTNER_DOUBLES">Fixed Partner Doubles</option>
                        <option value="SINGLES_ROUND_ROBIN">Singles Round Robin</option>
                        <option value="KING_OF_COURTS">King of the Courts (Doubles)</option>
                    </select>
                </div>
                <div class="form-group" id="games-per-group">
                    <label id="games-per-label">Allowed number of Games per player</label>
                    <input type="number" name="totalGamesToPlay" required min="1" value="6">
                </div>
                <div class="form-group">
                    <label>Number of Courts</label>
                    <input type="number" name="numCourts" id="create-num-courts" required min="1" value="2">
                </div>
                <div class="form-group hidden" id="koc-crown-group">
                    <label>Crown points start from round #</label>
                    <input type="number" name="crownStartRound" min="1" value="1">
                    <div class="form-hint">Wait-area settings are recommended from the player count. You review them before starting the event.</div>
                </div>
                <button type="submit" class="btn btn-primary">Create Event</button>
            </form>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());
    const formatSelect = document.getElementById('event-format-select');
    const gamesPerLabel = document.getElementById('games-per-label');
    const gamesPerGroup = document.getElementById('games-per-group');
    const gamesInput = gamesPerGroup.querySelector('input');
    const courtsInput = document.getElementById('create-num-courts');
    const crownGroup = document.getElementById('koc-crown-group');
    const syncFormatFields = () => {
        const koc = formatSelect.value === 'KING_OF_COURTS';
        gamesPerLabel.textContent = gamesPerPlayerLabel(formatSelect.value);
        gamesPerGroup.classList.toggle('hidden', koc);
        gamesInput.required = !koc;
        crownGroup.classList.toggle('hidden', !koc);
        courtsInput.min = koc ? '3' : '1';
        if (koc && (parseInt(courtsInput.value, 10) || 0) < 3) courtsInput.value = '3';
    };
    formatSelect.addEventListener('change', syncFormatFields);
    syncFormatFields();

    document.getElementById('create-event-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const name = (fd.get('name') || '').trim();
        const totalGamesToPlay = parseInt(fd.get('totalGamesToPlay'));
        const numCourts = parseInt(fd.get('numCourts'));
        const format = fd.get('format') || 'ROTATING_DOUBLES';
        const isKoc = format === 'KING_OF_COURTS';
        const crownStartRound = parseInt(fd.get('crownStartRound'), 10);

        if (!name) {
            showToast('Event Name is required');
            return;
        }
        if (isKoc) {
            if (!numCourts || numCourts < 3) {
                showToast('King of the Courts needs at least 3 courts');
                return;
            }
            if (!crownStartRound || crownStartRound < 1) {
                showToast('Crown points start round must be at least 1');
                return;
            }
        } else if (!totalGamesToPlay || totalGamesToPlay < 1) {
            showToast(format === 'FIXED_PARTNER_DOUBLES'
                ? 'Allowed Games per Team must be at least 1'
                : 'Allowed Games per Player must be at least 1');
            return;
        }
        if (!numCourts || numCourts < 1) {
            showToast('Court Count must be at least 1');
            return;
        }

        try {
            await api(`${API_BASE}/events`, {
                method: 'POST',
                body: JSON.stringify(isKoc
                    ? { name, numCourts, format, kocSettings: { crownStartRound } }
                    : { name, totalGamesToPlay, numCourts, format })
            });
            overlay.remove();
            loadEventsList();
            showToast('Event created!');
        } catch (err) {
            showToast(err.message);
        }
    });
}

/** City input shared by the create / edit / rename event forms (owner-only; feeds the public leaderboard). */
function cityFieldHtml(value) {
    return `
                <div class="form-group">
                    <label>City <span class="text-muted" style="font-weight:400;">(optional, used by the leaderboard)</span></label>
                    <input type="text" name="city" maxlength="60" placeholder="e.g. Bengaluru" value="${escapeHtml(value || '')}">
                </div>`;
}

function readCityField(fd) {
    return String(fd.get('city') || '').trim().replace(/\s+/g, ' ');
}

function gamesPerPlayerLabel(format) {
    if (format === 'KING_OF_COURTS') return 'No game limit per player';
    return format === 'FIXED_PARTNER_DOUBLES'
        ? 'Allowed number of Games per team'
        : 'Allowed number of Games per player';
}

function canEditEventSettings(event, status) {
    if (status?.isEnded || event?.endedAt) return false;
    if (accessMode === 'viewer') return false;
    if (accessMode === 'moderator') return true;
    return !!(currentUser && event?.ownerId === currentUser.id);
}

function openEditEventSettingsModal(event, { onSaved } = {}) {
    if (isKocEvent(event)) {
        openEditKocEventModal(event, { onSaved });
        return;
    }
    const isOwner = !!(currentUser && event.ownerId === currentUser.id);
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Edit Event</div>
                <button class="modal-close">&times;</button>
            </div>
            <form id="edit-event-form">
                ${isOwner ? `
                <div class="form-group">
                    <label>Event Name</label>
                    <input type="text" name="name" required value="${escapeHtml(event.name || '')}">
                </div>
                ${cityFieldHtml(event.city)}` : ''}
                <div class="form-group">
                    <label>Event Format</label>
                    <input type="text" value="${escapeHtml(getEventFormatLabel(event))}" disabled>
                </div>
                <div class="form-group">
                    <label>${gamesPerPlayerLabel(event.format)}</label>
                    <input type="number" name="totalGamesToPlay" required min="1" value="${event.totalGamesToPlay || 1}">
                </div>
                <div class="form-group">
                    <label>Number of Courts</label>
                    <input type="number" name="numCourts" required min="1" value="${event.courts || 1}">
                </div>
                <button type="submit" class="btn btn-primary">Save</button>
            </form>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());
    const firstInput = overlay.querySelector('input:not([disabled])');
    if (firstInput) {
        firstInput.focus();
        if (firstInput.type === 'text') firstInput.select();
    }
    document.getElementById('edit-event-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = {};
        if (isOwner) {
            const name = (fd.get('name') || '').trim();
            if (!name) {
                showToast('Event Name is required');
                return;
            }
            body.name = name;
            body.city = readCityField(fd);
        }
        const totalGamesToPlay = parseInt(fd.get('totalGamesToPlay'), 10);
        const numCourts = parseInt(fd.get('numCourts'), 10);
        if (!totalGamesToPlay || totalGamesToPlay < 1) {
            showToast(event.format === 'FIXED_PARTNER_DOUBLES'
                ? 'Allowed Games per Team must be at least 1'
                : 'Allowed Games per Player must be at least 1');
            return;
        }
        if (!numCourts || numCourts < 1) {
            showToast('Court Count must be at least 1');
            return;
        }
        body.totalGamesToPlay = totalGamesToPlay;
        body.numCourts = numCourts;
        const submitBtn = overlay.querySelector('button[type="submit"]');
        const restore = setButtonLoading(submitBtn, 'Saving...');
        try {
            await api(`${API_BASE}/events/${event.id}`, {
                method: 'PATCH',
                body: JSON.stringify(body)
            });
            overlay.remove();
            showToast('Event updated');
            if (onSaved) onSaved();
        } catch (err) {
            restore();
            showToast(err.message);
        }
    });
}

/** King of the Courts: name, courts (before start only) and crown points start round. */
function openEditKocEventModal(event, { onSaved } = {}) {
    const isOwner = !!(currentUser && event.ownerId === currentUser.id);
    const started = !!event.startedAt;
    const crown = event.koc?.settings?.crownStartRound || 1;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Edit Event</div>
                <button class="modal-close">&times;</button>
            </div>
            <form id="edit-koc-event-form">
                ${isOwner ? `
                <div class="form-group">
                    <label>Event Name</label>
                    <input type="text" name="name" required value="${escapeHtml(event.name || '')}">
                </div>
                ${cityFieldHtml(event.city)}` : ''}
                <div class="form-group">
                    <label>Event Format</label>
                    <input type="text" value="King of the Courts" disabled>
                </div>
                <div class="form-group">
                    <label>Number of Courts${started ? ' (fixed after start)' : ''}</label>
                    <input type="number" name="numCourts" min="3" value="${event.courts || 3}" ${started ? 'disabled' : 'required'}>
                </div>
                <div class="form-group">
                    <label>Crown points start from round #</label>
                    <input type="number" name="crownStartRound" min="1" required value="${crown}">
                </div>
                ${!started ? '<div class="form-hint mb-2">Wait-area settings are reviewed on the event page before starting.</div>' : ''}
                <button type="submit" class="btn btn-primary">Save</button>
            </form>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());
    overlay.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = {};
        if (isOwner) {
            const name = (fd.get('name') || '').trim();
            if (!name) { showToast('Event Name is required'); return; }
            body.name = name;
            body.city = readCityField(fd);
        }
        if (!started) {
            const numCourts = parseInt(fd.get('numCourts'), 10);
            if (!numCourts || numCourts < 3) { showToast('King of the Courts needs at least 3 courts'); return; }
            body.numCourts = numCourts;
        }
        const crownStartRound = parseInt(fd.get('crownStartRound'), 10);
        if (!crownStartRound || crownStartRound < 1) { showToast('Crown points start round must be at least 1'); return; }
        body.kocSettings = { crownStartRound };
        const submitBtn = overlay.querySelector('button[type="submit"]');
        const restore = setButtonLoading(submitBtn, 'Saving...');
        try {
            await api(`${API_BASE}/events/${event.id}`, { method: 'PATCH', body: JSON.stringify(body) });
            overlay.remove();
            showToast('Event updated');
            if (onSaved) onSaved();
        } catch (err) {
            restore();
            showToast(err.message);
        }
    });
}

function openRenameEventModal(eventId, currentName, currentCity = '') {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Rename Event</div>
                <button class="modal-close">&times;</button>
            </div>
            <form id="rename-event-form">
                <div class="form-group">
                    <label>Event Name</label>
                    <input type="text" name="name" required value="${escapeHtml(currentName)}">
                </div>
                ${cityFieldHtml(currentCity)}
                <button type="submit" class="btn btn-primary">Save</button>
            </form>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());
    const nameInput = overlay.querySelector('input[name="name"]');
    if (nameInput) {
        nameInput.focus();
        nameInput.select();
    }
    document.getElementById('rename-event-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const name = (fd.get('name') || '').trim();
        if (!name) {
            showToast('Event Name is required');
            return;
        }
        try {
            await api(`${API_BASE}/events/${eventId}`, {
                method: 'PATCH',
                body: JSON.stringify({ name, city: readCityField(fd) })
            });
            overlay.remove();
            loadEventsList();
            showToast('Event renamed');
        } catch (err) {
            showToast(err.message);
        }
    });
}

function openCopyEventModal(eventId, currentName) {
    const defaultName = currentName ? `Copy of ${currentName}` : 'Copy of Event';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Copy Event</div>
                <button class="modal-close">&times;</button>
            </div>
            <p class="text-muted" style="font-size:13px; margin:0 0 12px;">Creates a new unstarted event with the same players. Games and scores are not copied.</p>
            <form id="copy-event-form">
                <div class="form-group">
                    <label>New Event Name</label>
                    <input type="text" name="name" required value="${escapeHtml(defaultName)}">
                </div>
                <button type="submit" class="btn btn-primary">Create Copy</button>
            </form>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());
    const nameInput = overlay.querySelector('input[name="name"]');
    if (nameInput) {
        nameInput.focus();
        nameInput.select();
    }
    document.getElementById('copy-event-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = (new FormData(e.target).get('name') || '').trim();
        if (!name) {
            showToast('Event Name is required');
            return;
        }
        try {
            await api(`${API_BASE}/events/${eventId}/copy`, {
                method: 'POST',
                body: JSON.stringify({ name })
            });
            overlay.remove();
            loadEventsList();
            showToast('Event copied');
        } catch (err) {
            showToast(err.message);
        }
    });
}

async function openEventDetail(eventId, fromShare = false) {
    currentEventId = eventId;
    currentEventDetailTab = null;
    navBtns.forEach(b => b.classList.remove('active'));
    // Hide the bottom nav for shared/moderator access — Dashboard and Players
    // are irrelevant and inaccessible without a full account.
    if (accessMode === 'viewer' || accessMode === 'moderator') {
        document.body.classList.add('hide-bottom-nav');
    }
    app.innerHTML = `
        <div class="event-sticky-top">
            <div class="app-header">
                ${showBackButton()}
                <div style="flex:1; min-width:0;">
                    <h1 id="event-title" style="font-size:15px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Event Detail</h1>
                    <div id="event-status" class="card-subtitle" style="font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;"></div>
                </div>
                ${fromShare ? `<div class="shared-badge">Shared</div>` : ''}
                ${accessMode === 'viewer' ? '<div class="shared-badge" style="background:#6b7280;">Viewing</div>' : ''}
                ${accessMode === 'moderator' ? '<div class="shared-badge" style="background:#d97706;">Moderator</div>' : ''}
                <div id="event-actions" style="display:flex; gap:4px;"></div>
            </div>
            ${accessMode === 'viewer' ? '<div class="view-only-banner">You are viewing this event. All actions are disabled.</div>' : ''}
            <nav class="event-tabs" id="event-tabs" hidden role="tablist" aria-label="Event sections"></nav>
        </div>
        <div id="event-detail">Loading...</div>
    `;
    document.getElementById('back-btn').addEventListener('click', () => switchView('dashboard'));
    await loadEventDetail(eventId);

    // Auto-refresh event details every 5 seconds (skip while editing scores or filtering Game Stats)
    if (eventDetailPollInterval) clearInterval(eventDetailPollInterval);
    eventDetailPollInterval = setInterval(() => {
        if (currentEventId && !shouldSkipEventDetailRefresh()) {
            loadEventDetail(currentEventId, false, { silent: true });
        }
    }, 5000);
}

async function loadEventDetail(eventId, fromShare = false, options = {}) {
    const silent = !!options.silent;
    if (eventDetailLoadInFlight) return;
    eventDetailLoadInFlight = true;
    const mutationEpochAtStart = mutationEpoch;
    try {
        // Single request: /status now includes all metadata (gameHistory, registrations, etc.)
        const status = await api(`${API_BASE}/events/${eventId}/status`, { timeoutMs: 12000 });

        // Optimistic actions are still syncing, or one settled after this fetch began:
        // this snapshot may predate them. The model already holds a newer state and
        // re-renders (or refetches) itself when the queue drains.
        if (hasPendingMutations(eventId) || mutationEpochAtStart !== mutationEpoch) {
            return;
        }

        mutationBase = { eventId, status, fromShare };
        renderEventDetail(eventId, status, fromShare, silent);
    } catch (err) {
        // Background polls must not wipe the already-rendered event on transient timeouts.
        if (silent) {
            console.warn('[poll] event detail refresh failed:', err.message);
            return;
        }
        app.innerHTML = `<div class="empty-state"><p class="text-danger">Failed to load event</p><p class="text-muted">${escapeHtml(err.message)}</p></div>`;
    } finally {
        eventDetailLoadInFlight = false;
    }
}

/** Render the event detail page from a /status payload (server-confirmed or optimistic). */
function renderEventDetail(eventId, status, fromShare = false, silent = false) {
    // Build a lightweight 'event' object from the combined status response so the
    // rest of the rendering code continues to work without changes.
    const event = {
        id: status.id,
        name: status.name,
        format: status.format || 'ROTATING_DOUBLES',
        ownerId: status.ownerId,
        courts: status.numCourts,
        totalGamesToPlay: status.totalGamesToPlay,
        sharedAccess: status.sharedAccess || [],
        registrations: status.registrations || [],
        games: status.games || [],
        gameHistory: status.gameHistory || [],
        players: status.players || [],
        teams: status.teams || [],
        startedAt: status.startedAt,
        endedAt: status.endedAt,
        koc: status.koc,
        city: status.city,
        source: status.source,
        leaderboardStatus: status.leaderboardStatus,
        leaderboardReview: status.leaderboardReview,
    };
    const offline = isOfflineEvent(event);

    const container = document.getElementById('event-detail');
    if (!container) return;

    if (accessMode === 'viewer') {
        container.setAttribute('data-readonly', 'true');
    } else {
        container.removeAttribute('data-readonly');
    }

    const activeGames = (event.games || []).filter(g => !g.completed);
    const completedGames = event.gameHistory || [];

    const titleEl = document.getElementById('event-title');
    const statusEl = document.getElementById('event-status');
    if (titleEl) {
        titleEl.innerHTML = `${escapeHtml(event.name)}${offline ? ` ${OFFLINE_BADGE_HTML}` : ''}${leaderboardStatusBadge(event)}`;
    }
    if (statusEl && offline) {
        const games = completedGames.length;
        statusEl.textContent = [`Offline · ${getEventFormatLabel(event)}`, `${games} game${games === 1 ? '' : 's'}`, event.city]
            .filter(Boolean).join(' · ');
    } else if (statusEl) {
        let phaseText = 'Registration';
        if (status.isStarted && !status.isEnded) phaseText = 'In Progress';
        else if (status.isEnded) phaseText = 'Ended';
        const gamesLabel = isKocEvent(event)
            ? `Round ${status.koc?.round || 0} · crown from round ${status.koc?.settings?.crownStartRound || 1}`
            : isFixedPartnerEvent(event)
                ? `${event.totalGamesToPlay} games/team`
                : `${event.totalGamesToPlay} games/player`;
        statusEl.textContent = `${phaseText} · ${getEventFormatLabel(event)} · ${gamesLabel} · ${event.courts || 0} courts`;
    }

    let phaseHtml = '';
    if (!status.isStarted) {
        phaseHtml = isKocEvent(event)
            ? renderKocRegistrationPhase(event, status)
            : renderRegistrationPhase(event, status);
    } else {
        phaseHtml = renderGamePhase(event, status, activeGames, completedGames, fromShare);
    }

    // Poll may have started before the user opened the Game Stats filter or a score field.
    if (silent && shouldSkipEventDetailRefresh()) {
        return;
    }

    const activeEl = document.activeElement;
    let preservedInput = null;
    if (activeEl && activeEl.closest('#event-detail') && activeEl.classList.contains('score-input')) {
        preservedInput = {
            gameId: activeEl.getAttribute('data-game-id'),
            team: activeEl.getAttribute('data-team'),
            value: activeEl.value,
            selectionStart: activeEl.selectionStart,
            selectionEnd: activeEl.selectionEnd,
        };
    }

    container.innerHTML = (offline ? renderOfflineEventBanner(event) : '') + phaseHtml;

    if (preservedInput) {
        const input = container.querySelector(`.score-input[data-game-id="${preservedInput.gameId}"][data-team="${preservedInput.team}"]`);
        if (input) {
            input.value = preservedInput.value;
            try { input.focus(); } catch {}
            try {
                if (typeof preservedInput.selectionStart === 'number') {
                    input.setSelectionRange(preservedInput.selectionStart, preservedInput.selectionEnd);
                }
            } catch {}
        }
    }

    if (status.isStarted && !status.isEnded && accessMode !== 'viewer') {
        // Knockouts: fixed partner and singles events, any time the organizer decides (once, before ending).
        const goKnockouts = supportsKnockouts(event) && status.knockout && !status.knockout.active
            ? '<button class="btn btn-primary" id="go-knockouts-btn">Go Knockouts</button>'
            : '';
        const endEvent = accessMode !== 'moderator'
            ? '<button class="btn btn-danger" id="end-event-btn">End Event</button>'
            : '';
        if (goKnockouts || endEvent) {
            const endBtn = document.createElement('div');
            endBtn.className = 'event-end-actions';
            endBtn.innerHTML = `${goKnockouts}${endEvent}`;
            container.appendChild(endBtn);
        }
    }

    bindEventDetailActions(eventId, event, status);
    if (isKocEvent(event)) bindKocActions(eventId, event, status);
    bindCollapsibleSections(eventId, status);
    bindPlayedWithExpand(event);
    bindEventDetailTabs(event, status, fromShare);

    const actionsEl = document.getElementById('event-actions');
    if (actionsEl) {
        const settingsBtn = canEditEventSettings(event, status) ? `
            <button type="button" class="action-icon-btn" id="edit-event-settings-action" title="Edit event" aria-label="Edit event">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="3"/>
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09A1.65 1.65 0 0 0 15 4.6a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
                </svg>
            </button>` : '';
        const ownerBtns = event.ownerId === (currentUser?.id || '') ? `
            <button type="button" class="action-icon-btn" id="share-view-btn" title="Share" aria-label="Share">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>
                    <path d="M8.59 13.51l6.83 3.98M15.41 6.51l-6.82 3.98"/>
                </svg>
            </button>
            <button type="button" class="action-icon-btn" id="share-moderate-btn" title="Organize" aria-label="Organize">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="9" cy="7" r="3.5"/>
                    <path d="M2.5 20v-1.2A4.8 4.8 0 0 1 7.3 14h3.4"/>
                    <rect x="13" y="8" width="8.5" height="11" rx="1.5"/>
                    <path d="M15.5 8V6.8a1.2 1.2 0 0 1 1.2-1.2h1.6a1.2 1.2 0 0 1 1.2 1.2V8"/>
                    <path d="M15.2 13h4.1"/>
                    <path d="M15.2 16.2h4.1"/>
                </svg>
            </button>
            <button type="button" class="action-icon-btn" id="download-excel-btn" title="Download Excel" aria-label="Download Excel">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                    <polyline points="7 10 12 15 17 10"/>
                    <line x1="12" y1="15" x2="12" y2="3"/>
                </svg>
            </button>` : '';
        const canManageSignup = accessMode === 'moderator' || event.ownerId === (currentUser?.id || '');
        const signupBtn = canManageSignup ? `
            <button type="button" class="action-icon-btn" id="signup-sheet-btn" title="Signup sheet" aria-label="Signup sheet">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="5" y="4" width="14" height="17" rx="2"/>
                    <path d="M9 4V3h6v1"/>
                    <path d="M9 10l1.5 1.5L13 9"/>
                    <path d="M9 16h6"/>
                </svg>
            </button>` : '';
        actionsEl.innerHTML = `${signupBtn}${settingsBtn}${ownerBtns}`;
        document.getElementById('signup-sheet-btn')?.addEventListener('click', () => {
            openSignupSheetModal(event, { onPlayersAdded: () => loadEventDetail(eventId) });
        });
        document.getElementById('edit-event-settings-action')?.addEventListener('click', () => {
            openEditEventSettingsModal(event, { onSaved: () => loadEventDetail(eventId) });
        });
        document.getElementById('share-view-btn')?.addEventListener('click', () => openShareModal(eventId, 'viewer'));
        document.getElementById('share-moderate-btn')?.addEventListener('click', () => openShareModal(eventId, 'moderator'));
        document.getElementById('download-excel-btn')?.addEventListener('click', () => {
            downloadEventExcel(event, status, completedGames);
        });
    }
}

function renderRegistrationPhase(event, status) {
    const fixed = isFixedPartnerEvent(status);
    const teams = getEventTeams(status);
    const registeredCount = fixed ? teams.length : status.players.length;
    const canStart = fixed ? teams.length >= 2 : status.players.length >= 4;
    const startHint = fixed ? 'Need at least 2 teams to start' : 'Need at least 4 players to start';

    const listHtml = fixed
        ? (teams.length ? teams.map(team => `
            <div class="player-row">
                <div class="player-info">
                    <div class="player-name">${escapeHtml(formatTeamNames(team, status, buildNickNameMap(status.players), false))}<span class="games-played-badge">${team.gamesPlayed || 0}</span></div>
                </div>
                <button class="btn btn-danger btn-sm unregister-btn" data-player-id="${team.playerIds[0]}">Unregister Team</button>
            </div>
        `).join('') : '<div class="text-muted">No teams registered yet</div>')
        : (status.players.length ? status.players.map(p => `
            <div class="player-row">
                <div class="player-info">
                    <div class="player-name">${escapeHtml(p.name)}<span class="games-played-badge">${p.gamesPlayed || 0}</span></div>
                </div>
                <button class="btn btn-danger btn-sm unregister-btn" data-player-id="${p.id}">Unregister</button>
            </div>
        `).join('') : '<div class="text-muted">No players registered yet</div>');

    return `
        <div class="card">
            <div class="card-subtitle mb-2">Progress</div>
            <div class="status-bar">
                <div class="status-chip">
                    <div class="status-value">${registeredCount}</div>
                    <div class="status-label">${fixed ? 'Teams' : 'Registered'}</div>
                </div>
            </div>
        </div>

        <div class="card">
            <div class="flex justify-between items-center mb-2">
                <div class="card-title" style="font-size:16px;">${fixed ? 'Teams' : 'Players'}</div>
                <button class="btn btn-primary btn-sm" id="add-players-btn">${fixed ? '+ Add Team' : '+ Add Players'}</button>
            </div>
            <div id="players-list">
                ${listHtml}
            </div>
        </div>

        <button class="btn btn-success" id="start-event-btn" ${!canStart ? 'disabled style="opacity:0.6;"' : ''}>
            Start Event
        </button>
        ${!canStart ? `<div class="text-center text-muted mt-2">${startHint}</div>` : ''}
    `;
}

/* ─────────────────────────── King of the Courts ─────────────────────────── */

/** Round 1 manual adjustment: first tapped player id (survives poll re-renders). */
let kocSwapSelection = null;
/** Player picked in the round 1 lineup planner, waiting for a destination tap. */
let kocPlanSelection = null;

const KOC_SETTING_DEFS = [
    { key: 'courtDemotionWait', label: 'Court demotion', hint: 'Losers moving down a court sit one game first' },
    { key: 'topWinnerWait', label: 'Top court winner', hint: 'Top court winners sit one game, then return to court 1' },
    { key: 'bottomLoserWait', label: 'Bottom court loser', hint: 'Bottom court losers sit one game' },
    { key: 'demoteToBottomWait', label: 'Demote to bottom court', hint: 'Losers dropping to the bottom court also sit one game' },
];

function kocWaitLabel(value) {
    return value ? 'Wait' : 'No wait';
}

function kocSettingsSummary(settings) {
    return KOC_SETTING_DEFS.map(d => `${d.label}: ${kocWaitLabel(settings[d.key])}`).join(' · ');
}

function kocSameWaits(a, b) {
    return !!a && !!b && KOC_SETTING_DEFS.every(d => !!a[d.key] === !!b[d.key]);
}

function kocCourtLabel(courtId, courts) {
    if (courtId === 1) return 'Court 1 · Top';
    if (courtId === courts) return `Court ${courtId} · Bottom`;
    return `Court ${courtId}`;
}

function renderKocSetupPanel(event, status) {
    const koc = status.koc;
    if (!koc) return '';
    const s = koc.settings;
    const players = (status.players || []).length;
    const courts = event.courts || 3;
    const demoteLocked = !s.courtDemotionWait || !s.bottomLoserWait;

    let messageHtml = '';
    if (koc.playerCount.ok) {
        const extra = koc.playerCount.extras;
        messageHtml += `<div class="koc-msg koc-msg-ok">Ready: ${players} players fill ${courts} courts and ${koc.seats - courts * 4} wait seats.${extra ? ` ${extra} extra player${extra > 1 ? 's' : ''} queue at the bottom court.` : ''}</div>`;
    } else {
        const tips = [];
        if (players < koc.seats) {
            tips.push(`Recommended player count for these settings: <b>${koc.seats}</b> (add ${koc.seats - players}).`);
        } else if (players > koc.seats && !s.bottomLoserWait) {
            tips.push(`Recommended player count for these settings: <b>exactly ${koc.seats}</b> (remove ${players - koc.seats}), or set Bottom court loser to Wait so extra players queue.`);
        }
        if (koc.recommended && !kocSameWaits(koc.recommended, s)) {
            tips.push(`Recommended settings for ${players} players: ${escapeHtml(kocSettingsSummary(koc.recommended))}.`);
        } else if (!koc.recommended) {
            tips.push(`${players} players is too few for ${courts} courts. Add players (at least ${courts * 4 + 2}, or exactly ${courts * 4} with no waits).`);
        }
        messageHtml += `<div class="koc-msg koc-msg-warn">${escapeHtml(koc.playerCount.error || 'Player count does not match the settings')}<div class="koc-msg-tips">${tips.map(t => `<div>${t}</div>`).join('')}</div></div>`;
    }

    const settingRows = KOC_SETTING_DEFS.map(d => {
        const locked = d.key === 'demoteToBottomWait' && demoteLocked;
        const value = !!s[d.key];
        return `
            <div class="koc-setting-row${locked ? ' is-locked' : ''}">
                <div class="koc-setting-text">
                    <div class="koc-setting-label">${d.label}</div>
                    <div class="koc-setting-hint">${locked ? 'No wait (implied by the settings above)' : d.hint}</div>
                </div>
                <div class="koc-toggle" role="group" aria-label="${d.label}">
                    <button type="button" class="koc-setting-btn${value ? ' is-on' : ''}" data-key="${d.key}" data-value="true" ${locked ? 'disabled' : ''} aria-pressed="${value}">Wait</button>
                    <button type="button" class="koc-setting-btn${!value ? ' is-on' : ''}" data-key="${d.key}" data-value="false" ${locked ? 'disabled' : ''} aria-pressed="${!value}">No wait</button>
                </div>
            </div>
        `;
    }).join('');

    const seatLines = Array.from({ length: courts }, (_, i) => i + 1).map(c => {
        const seats = koc.waitSeats[c] || 0;
        const queue = c === courts && koc.playerCount.extras ? ` + ${koc.playerCount.extras} queued` : '';
        return `<div class="koc-seat-line"><span>${kocCourtLabel(c, courts)}</span><span>4 playing · ${seats} waiting${queue}</span></div>`;
    }).join('');

    const usingRecommended = koc.autoSettings && koc.recommended && kocSameWaits(koc.recommended, s);
    return `
        <div class="card koc-setup">
            <div class="flex justify-between items-center mb-2">
                <div class="card-title" style="font-size:16px;">Ladder setup</div>
                <span class="koc-mode-pill ${usingRecommended ? 'is-auto' : 'is-custom'}">${usingRecommended ? 'Recommended' : 'Custom'}</span>
            </div>
            <div class="status-bar">
                <div class="status-chip"><div class="status-value">${players}</div><div class="status-label">Players</div></div>
                <div class="status-chip"><div class="status-value">${koc.seats}</div><div class="status-label">Seats needed</div></div>
                <div class="status-chip"><div class="status-value">${courts}</div><div class="status-label">Courts</div></div>
            </div>
            ${messageHtml}
            <div class="koc-settings">${settingRows}</div>
            <div class="koc-setting-row">
                <div class="koc-setting-text">
                    <div class="koc-setting-label">Crown points from round #</div>
                    <div class="koc-setting-hint">Top court wins from this round on earn a crown point</div>
                </div>
                <input type="number" min="1" class="koc-crown-input" id="koc-crown-input" value="${s.crownStartRound}">
            </div>
            <div class="koc-seats">${seatLines}</div>
            ${!usingRecommended && koc.recommended ? '<button type="button" class="btn btn-secondary btn-sm mt-2" id="koc-use-recommended">Use recommended settings</button>' : ''}
        </div>
    `;
}

/** Remembers whether the in-event Wait settings section is expanded. */
let kocLiveSettingsOpen = false;

/** During the event: current wait settings, editable by organisers (waiting players move to the new wait areas). */
function renderKocLiveSettings(event, status) {
    const koc = status.koc;
    if (!koc || status.isEnded) return '';
    const summary = escapeHtml(kocSettingsSummary(koc.settings));
    if (accessMode === 'viewer') {
        return `<div class="koc-live-settings-line">Wait settings: ${summary}</div>`;
    }
    return `
        <details class="koc-live-settings" ${kocLiveSettingsOpen ? 'open' : ''}>
            <summary>Wait settings <span class="koc-live-settings-summary">${summary}</span></summary>
            <div class="koc-live-settings-note">Changing a wait setting moves the waiting players into the new wait areas, in their current order (top court first). Players on court are not moved.</div>
            ${renderKocSetupPanel({ courts: status.numCourts }, status)}
        </details>`;
}

function renderKocRegistrationPhase(event, status) {
    const canStart = !!status.koc?.playerCount?.ok;
    const listHtml = status.players.length ? sortPlayersByNickName(status.players, buildNickNameMap(status.players)).map(p => `
        <div class="player-row">
            <div class="player-info">
                <div class="player-name">${escapeHtml(p.name)}</div>
            </div>
            <button class="btn btn-danger btn-sm unregister-btn" data-player-id="${p.id}">Unregister</button>
        </div>
    `).join('') : '<div class="text-muted">No players registered yet</div>';

    return `
        ${renderKocSetupPanel(event, status)}
        <div class="card">
            <div class="flex justify-between items-center mb-2">
                <div class="card-title" style="font-size:16px;">Players (${status.players.length})</div>
                <button class="btn btn-primary btn-sm" id="add-players-btn">+ Add Players</button>
            </div>
            <div id="players-list">${listHtml}</div>
        </div>
        <button class="btn btn-success" id="start-event-btn" ${!canStart ? 'disabled style="opacity:0.6;"' : ''}>Start Event</button>
        ${!canStart ? '<div class="text-center text-muted mt-2">Fix the player count or settings in Ladder setup to start</div>' : '<div class="text-center text-muted mt-2">Players and courts cannot change after the event starts</div>'}
    `;
}

function kocPlayerChip(playerId, status, nickMap, { swappable = false, prefix = '' } = {}) {
    const label = `${prefix}${getGamePlayerDisplayName(playerId, status, nickMap)}`;
    if (!swappable) return `<span class="koc-player-chip">${label}</span>`;
    const selected = kocSwapSelection === playerId ? ' is-selected' : '';
    return `<button type="button" class="koc-player koc-player-chip${selected}" data-player-id="${playerId}">${label}</button>`;
}

function kocCourtNames(ids, status, nickMap, swappable) {
    return ids.map(id => swappable
        ? kocPlayerChip(id, status, nickMap, { swappable: true })
        : getGamePlayerDisplayName(id, status, nickMap));
}

/**
 * Win/lose control that sits on the net: one icon per side.
 * Unpicked = faint thumbs-up; winner = green thumbs-up; loser = red thumbs-down.
 * CSS swaps the icon from the is-winner / is-loser classes, so a tap can update it instantly.
 */
function renderKocNetResult(game, { correction = false } = {}) {
    const w = game.winnerTeam;
    const btn = (team) => {
        const cls = w === team ? ' is-winner' : (w ? ' is-loser' : '');
        const label = w === team ? `Team ${team} won` : (w ? `Team ${team} lost, tap to make them the winner` : `Mark Team ${team} as winner`);
        return `<button type="button" class="koc-win-btn${cls}" data-game-id="${game.id}" data-team="${team}" data-correction="${correction ? '1' : ''}" aria-pressed="${w === team}" title="${label}" aria-label="${label}">
            <span class="koc-thumb koc-thumb-up">${THUMB_UP_SVG}</span>
            <span class="koc-thumb koc-thumb-down">${THUMB_DOWN_SVG}</span>
        </button>`;
    };
    return `<div class="koc-win-row">${btn(1)}${btn(2)}</div>`;
}

const KOC_PLAN_HINT = 'Optional: tap a player, then tap the spot for them (court side or wait area). Allot fills the empty spots at random.';

function kocPlanHint(name) {
    return name
        ? `Now tap a spot for ${name}. A taken spot swaps the two players; tap Unplaced to take them out.`
        : KOC_PLAN_HINT;
}

/** One round 1 spot: a placed player or an empty "Random" spot. */
function kocPlanSpot(playerId, area, courtId, slot, status, nickMap, label = '') {
    const selected = playerId && kocPlanSelection === playerId ? ' is-selected' : '';
    const text = playerId ? getGamePlayerDisplayName(playerId, status, nickMap) : (label || 'Random');
    return `<button type="button" class="koc-player-chip koc-spot${playerId ? ' is-filled' : ''}${selected}"
        data-area="${area}" data-court-id="${courtId}" data-slot="${slot}" ${playerId ? `data-player-id="${playerId}"` : ''}>${text}</button>`;
}

/** Round 1 only: place players in exact spots on courts and wait areas; the rest is filled at random. */
function renderKocPlanner(status, nickMap) {
    const koc = status.koc;
    const courts = status.numCourts || 3;
    const plan = koc.plan || { courts: {}, waits: {} };
    const placed = new Set();
    let openSpots = 0;
    for (let c = 1; c <= courts; c++) {
        for (const id of [...(plan.courts[c] || []), ...(plan.waits[c] || [])]) {
            if (id) placed.add(id); else openSpots++;
        }
    }
    const unplaced = sortPlayersByNickName(status.players, nickMap).map(p => p.id).filter(id => !placed.has(id));
    if (kocPlanSelection && !status.players.some(p => p.id === kocPlanSelection)) kocPlanSelection = null;
    const selectedName = kocPlanSelection ? getGamePlayerDisplayName(kocPlanSelection, status, nickMap) : '';
    const canAllot = !!koc.playerCount?.ok;

    const unplacedChips = unplaced.length
        ? unplaced.map(id => `<button type="button" class="koc-player-chip koc-plan-player${kocPlanSelection === id ? ' is-selected' : ''}" data-player-id="${id}">${getGamePlayerDisplayName(id, status, nickMap)}</button>`).join('')
        : '<span class="text-muted">Everyone is placed</span>';

    let html = `
        <div class="koc-round-bar">
            <div>
                <div class="koc-round-title">Round 1 <span class="koc-round-phase">Lineup</span></div>
                <div class="koc-round-hint">${escapeHtml(kocPlanHint(selectedName))}</div>
            </div>
            <div class="koc-round-actions">
                ${placed.size ? '<button type="button" class="btn btn-secondary btn-sm" id="koc-plan-clear">Clear</button>' : ''}
                <button type="button" class="btn btn-primary btn-sm" id="koc-allot-btn" ${canAllot ? '' : 'disabled'}>${placed.size ? `Allot Round 1 · fill ${openSpots}` : 'Allot Round 1'}</button>
            </div>
        </div>
        ${canAllot ? '' : `<div class="koc-msg koc-msg-warn">${escapeHtml(koc.playerCount?.error || 'Player count does not match the settings')}</div>`}
        <div class="koc-wait-area koc-plan-pool" data-area="pool">
            <div class="koc-wait-title">Unplaced (${unplaced.length}) · filled in at random</div>
            <div class="koc-wait-chips">${unplacedChips}</div>
        </div>
    `;

    for (let c = 1; c <= courts; c++) {
        const spots = plan.courts[c] || [null, null, null, null];
        const spot = (i) => kocPlanSpot(spots[i], 'court', c, i, status, nickMap);
        const filled = spots.filter(Boolean).length;
        html += `<div class="court-card koc-court is-available" data-court-id="${c}">
            <div class="court-row">
                <div class="court-header">${c === 1 ? '👑 ' : ''}${kocCourtLabel(c, courts)}</div>
                <div class="court-status"><span class="court-state-pill court-state-available">${filled}/4 placed</span></div>
            </div>
            ${renderCourtMatchSurface([spot(0), spot(1)], [spot(2), spot(3)], { sideLabels: { sideA: 'Team 1', sideB: 'Team 2' } })}`;
        // Seats come from the wait settings for this court (2 per court, 2 or 4 at the bottom)
        const waits = (plan.waits[c] || []).slice(0, koc.waitSeats[c] || 0);
        const extras = c === courts ? (koc.playerCount?.extras || 0) : 0;
        if (waits.length) {
            const chips = waits.map((id, i) => kocPlanSpot(id, 'wait', c, i, status, nickMap)).join('');
            html += `
                <div class="koc-wait-area">
                    <div class="koc-wait-title">Wait area · ${waits.length} seat${waits.length === 1 ? '' : 's'}</div>
                    <div class="koc-wait-chips">${chips}</div>
                    ${extras ? `<div class="koc-wait-note">${extras} extra player${extras > 1 ? 's' : ''} will queue behind these seats at random</div>` : ''}
                </div>`;
        }
        html += '</div>';
    }
    return html;
}

function renderKocField(status) {
    const koc = status.koc;
    if (!koc) return '';
    const courts = status.numCourts || 3;
    const nickMap = buildNickNameMap(status.players);
    const phase = koc.phase;
    const round = koc.round || 0;
    if (phase === 'IDLE' && round === 0 && accessMode !== 'viewer') {
        kocSwapSelection = null;
        return renderKocPlanner(status, nickMap);
    }
    kocPlanSelection = null;
    const active = (status.games || []).filter(g => !g.completed);
    const lastRound = (status.gameHistory || []).filter(g => g.roundNumber === round);
    const swappable = phase === 'ALLOTTED' && round === 1;
    if (!swappable) kocSwapSelection = null;
    const allWinners = active.length > 0 && active.every(g => g.winnerTeam);

    let controls = '';
    let hint = '';
    if (phase === 'IDLE') {
        controls = `<button type="button" class="btn btn-primary btn-sm" id="koc-allot-btn">Allot Round ${round + 1}</button>`;
        hint = round === 0
            ? 'Allot round 1 to place players randomly. You can then swap players before starting.'
            : `Round ${round} finished. To fix a result, tap the 👎 on the side that actually won, before allotting the next round.`;
    } else if (phase === 'ALLOTTED') {
        controls = `
            <button type="button" class="btn btn-secondary btn-sm" id="koc-cancel-btn">Cancel</button>
            <button type="button" class="btn btn-success btn-sm" id="koc-start-btn">Start Round ${round}</button>`;
        hint = swappable
            ? (kocSwapSelection ? 'Now tap the player to swap with.' : 'Tap two players to swap them (courts, sides or wait areas).')
            : 'Review the allotment, then start the round.';
    } else {
        const missing = active.filter(g => !g.winnerTeam).length;
        controls = `<button type="button" class="btn btn-success btn-sm" id="koc-end-btn" ${allWinners ? '' : 'disabled'}>End Round ${round}</button>`;
        hint = allWinners ? 'All winners picked. End the round to move players.' : `Tap 👍 next to the net on the winning side of each court (${missing} left).`;
    }

    const phaseLabel = phase === 'PLAYING' ? 'In progress' : phase === 'ALLOTTED' ? 'Allotted' : (round ? 'Finished' : 'Not started');
    let html = `
        <div class="koc-round-bar">
            <div>
                <div class="koc-round-title">Round ${round || '–'} <span class="koc-round-phase">${phaseLabel}</span></div>
                <div class="koc-round-hint">${hint}</div>
            </div>
            <div class="koc-round-actions">${controls}</div>
        </div>
    `;

    for (let c = 1; c <= courts; c++) {
        const game = active.find(g => g.courtId === c);
        const done = !game && phase === 'IDLE' ? lastRound.find(g => g.courtId === c) : null;
        const shown = game || done;
        const pill = game
            ? (game.started ? '<span class="court-state-pill court-state-playing">In Progress</span>' : '<span class="court-state-pill court-state-allotted">Allotted</span>')
            : (done ? `<span class="court-state-pill court-state-available">Round ${round} result</span>` : '<span class="court-state-pill court-state-available">Open</span>');

        html += `<div class="court-card koc-court ${game ? (game.started ? 'is-playing' : 'is-allotted') : 'is-available'}" data-court-id="${c}">
            <div class="court-row">
                <div class="court-header">${c === 1 ? '👑 ' : ''}${kocCourtLabel(c, courts)}</div>
                ${game?.started ? `<div class="court-game-number">Game #${game.gameNumber}</div>` : ''}
                <div class="court-status">${pill}</div>
            </div>`;
        if (shown) {
            const resultSource = game?.started ? game : done;
            const centerHtml = resultSource
                ? renderKocNetResult(resultSource, { correction: !game })
                : '';
            html += renderCourtMatchSurface(
                kocCourtNames(shown.players.team1, status, nickMap, swappable),
                kocCourtNames(shown.players.team2, status, nickMap, swappable),
                { sideLabels: { sideA: 'Team 1', sideB: 'Team 2' }, centerHtml }
            );
        } else {
            html += renderCourtMatchSurface([], [], { empty: true });
        }

        const waiting = koc.waitAreas[c] || [];
        const seats = koc.waitSeats[c] || 0;
        if (seats > 0 || waiting.length) {
            const isBottom = c === courts;
            const chips = waiting.length
                ? waiting.map((id, i) => kocPlayerChip(id, status, nickMap, { swappable, prefix: isBottom && waiting.length > seats ? `${i + 1}. ` : '' })).join('')
                : '<span class="text-muted">Empty</span>';
            html += `
                <div class="koc-wait-area">
                    <div class="koc-wait-title">Waiting${isBottom && waiting.length > seats ? ' (queue order)' : ''} · ${seats} seat${seats === 1 ? '' : 's'}</div>
                    <div class="koc-wait-chips">${chips}</div>
                </div>`;
        }
        html += '</div>';
    }
    return html;
}

function kocPlayerPositions(status) {
    const koc = status.koc;
    const pos = new Map();
    if (!koc) return pos;
    for (const g of (status.games || []).filter(x => !x.completed)) {
        for (const pid of [...g.players.team1, ...g.players.team2]) pos.set(pid, { order: g.courtId * 2, text: `Court ${g.courtId}` });
    }
    for (const [court, ids] of Object.entries(koc.waitAreas || {})) {
        ids.forEach((pid, i) => pos.set(pid, { order: Number(court) * 2 + 1, text: `Waiting at court ${court}${ids.length > (koc.waitSeats[court] || 0) ? ` (#${i + 1})` : ''}` }));
    }
    return pos;
}

function renderKocPlayersList(status) {
    const nickMap = buildNickNameMap(status.players);
    const pos = kocPlayerPositions(status);
    const standings = new Map((status.koc?.standings || []).map(s => [s.playerId, s]));
    const players = sortPlayersByNickName(status.players, nickMap)
        .sort((a, b) => (pos.get(a.id)?.order ?? 999) - (pos.get(b.id)?.order ?? 999));
    if (!players.length) return '<div class="text-muted">No players</div>';
    return players.map(p => {
        const s = standings.get(p.id);
        const where = pos.get(p.id)?.text || '—';
        return `
            <div class="player-row">
                <div class="player-info">
                    <div class="player-name">${getPlayerListDisplayName(p, nickMap, true)}<span class="games-played-badge">${p.gamesPlayed || 0}</span></div>
                    <div class="player-meta">${escapeHtml(where)} · ${s?.totalWins || 0} wins · ${s?.crownPoints || 0} 👑</div>
                </div>
            </div>
        `;
    }).join('');
}

function kocCourtWinsText(standing, courts) {
    const parts = [];
    for (let c = 1; c <= courts; c++) parts.push(`C${c} ${standing.courtWins?.[c] || 0}`);
    return parts.join(' · ');
}

function renderKocLeaderboardRow(standing, idx, playerMap, nickMap, courts) {
    const player = playerMap.get(standing.playerId);
    const label = player ? getPlayerDisplayName(player, nickMap, true) : escapeHtml(standing.playerId.slice(0, 8));
    return `
        <div class="leaderboard-row">
            ${getLeaderboardRankBadge(idx)}
            <div class="leaderboard-player">
                <div class="player-name">${label}</div>
                <div class="player-meta">Games: ${standing.gamesPlayed} | Wins ${kocCourtWinsText(standing, courts)}</div>
            </div>
            <div class="leaderboard-stat">${standing.crownPoints} <span class="text-muted">👑</span></div>
            <div class="leaderboard-stat">${standing.totalWins} <span class="text-muted">wins</span></div>
        </div>
    `;
}

function renderKocLeaderboard(status) {
    const standings = (status.koc?.standings || []).filter(s => s.gamesPlayed > 0);
    if (!standings.length) return '<div class="text-muted">No players have played any games yet</div>';
    const courts = status.numCourts || 3;
    const nickMap = buildNickNameMap(status.players);
    const playerMap = new Map(status.players.map(p => [p.id, p]));
    const crownFrom = status.koc.settings.crownStartRound;
    const rows = standings.map((s, i) => renderKocLeaderboardRow(s, i, playerMap, nickMap, courts));
    const rest = rows.slice(3);
    return `
        <div class="koc-rank-note">Ranked by crown points (court 1 wins from round ${crownFrom}), then wins on court 1 → ${courts} from round ${crownFrom}, then total wins.</div>
        <div class="leaderboard">
            <div class="leaderboard-top">${rows.slice(0, 3).join('')}</div>
            ${rest.length ? `
            <div class="leaderboard-rest">${rest.join('')}</div>
            <button type="button" class="leaderboard-expand-btn" data-rest-count="${rest.length}" aria-expanded="false">
                Show all ${rest.length} more &#9662;
            </button>` : ''}
        </div>
    `;
}

function renderKocCompletedGameCard(g, status, nickMap, resultBadge) {
    const names = (ids) => ids.map(id => getGamePlayerDisplayName(id, status, nickMap)).join(', ');
    const won = (team) => g.winnerTeam === team ? ' koc-team-won' : '';
    return `
        <div class="game-card completed-game-card" data-game-id="${g.id}">
            <div class="game-teams">
                <div class="game-team${won(1)}">${g.winnerTeam === 1 ? '🏆 ' : ''}Team 1: ${names(g.players.team1)}</div>
                <div class="game-team${won(2)}">${g.winnerTeam === 2 ? '🏆 ' : ''}Team 2: ${names(g.players.team2)}</div>
                <div class="game-status status-completed">Round ${g.roundNumber || '?'} · Game #${g.gameNumber}</div>
                <div class="game-meta">
                    court ${g.courtId}${g.startedAt ? ` | Start: ${new Date(g.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
                    ${g.startedAt && g.completedAt ? ` | Duration: ${formatDuration(new Date(g.completedAt).getTime() - new Date(g.startedAt).getTime())}` : ''}
                </div>
            </div>
            <div class="game-score-side"><div class="game-score-stack">${resultBadge}</div></div>
        </div>
    `;
}

/** Bind setup panel and round controls. Viewers get no handlers. */
function bindKocActions(eventId, event, status) {
    if (accessMode === 'viewer') return;
    const container = document.getElementById('event-detail');
    if (!container) return;

    const run = async (btn, label, request, successMsg) => {
        const restore = btn ? setButtonLoading(btn, label) : () => {};
        const endFlight = beginActionFlight();
        try {
            await request();
            if (successMsg) showToast(successMsg);
            loadEventDetail(eventId);
        } catch (err) {
            restore();
            showToast(err.message);
        } finally {
            endFlight();
        }
    };
    const patchSettings = (kocSettings) => api(`${API_BASE}/events/${eventId}`, {
        method: 'PATCH',
        body: JSON.stringify({ kocSettings }),
    });
    const post = (path, body) => api(`${API_BASE}/events/${eventId}/koc/${path}`, {
        method: 'POST',
        ...(body ? { body: JSON.stringify(body) } : {}),
    });

    // Setup panel (before start)
    const started = !!event.startedAt;
    const confirmMove = () => !started || confirm('Waiting players will be moved into the new wait areas. Continue?');
    container.querySelector('.koc-live-settings')?.addEventListener('toggle', (e) => {
        kocLiveSettingsOpen = e.currentTarget.open;
    });
    container.querySelectorAll('.koc-setting-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            if (btn.classList.contains('is-on')) return;
            if (!confirmMove()) return;
            run(btn, '', () => patchSettings({ [btn.dataset.key]: btn.dataset.value === 'true' }),
                started ? 'Wait settings updated, waiting players moved' : '');
        });
    });
    document.getElementById('koc-use-recommended')?.addEventListener('click', (e) => {
        if (!confirmMove()) return;
        run(e.currentTarget, 'Applying...', () => patchSettings({ autoSettings: true }), 'Recommended settings applied');
    });
    const crownInput = document.getElementById('koc-crown-input');
    crownInput?.addEventListener('change', () => {
        const value = parseInt(crownInput.value, 10);
        if (!value || value < 1) {
            showToast('Crown points start round must be at least 1');
            return;
        }
        run(null, '', () => patchSettings({ crownStartRound: value }), 'Crown points round updated');
    });

    // Round controls
    document.getElementById('koc-allot-btn')?.addEventListener('click', (e) => {
        run(e.currentTarget, 'Allotting...', () => post('allot'), 'Round allotted');
    });
    document.getElementById('koc-start-btn')?.addEventListener('click', (e) => {
        kocSwapSelection = null;
        run(e.currentTarget, 'Starting...', () => post('start'), 'Round started');
    });
    document.getElementById('koc-cancel-btn')?.addEventListener('click', (e) => {
        kocSwapSelection = null;
        run(e.currentTarget, 'Cancelling...', () => api(`${API_BASE}/events/${eventId}/koc/allot`, { method: 'DELETE' }), 'Allotment cancelled');
    });
    document.getElementById('koc-end-btn')?.addEventListener('click', (e) => {
        run(e.currentTarget, 'Ending...', () => post('end-round'), 'Round ended');
    });

    // One-click winner (tap again to clear while the round is in progress)
    container.querySelectorAll('.koc-win-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const team = Number(btn.dataset.team);
            const isCorrection = btn.dataset.correction === '1';
            const already = btn.classList.contains('is-winner');
            if (already && isCorrection) return;
            const row = btn.closest('.koc-win-row');
            row?.querySelectorAll('.koc-win-btn').forEach(b => b.classList.remove('is-winner', 'is-loser'));
            if (!already) {
                btn.classList.add('is-winner');
                row?.querySelectorAll('.koc-win-btn').forEach(b => { if (b !== btn) b.classList.add('is-loser'); });
            }
            run(null, '', () => post(`games/${btn.dataset.gameId}/winner`, { team: already ? null : team }),
                isCorrection ? 'Result corrected' : '');
        });
    });

    // Round 1 lineup: tap a player, then tap a spot (a taken spot swaps), or Unplaced to take them out
    const place = (playerId, area, courtId, slot) => post('place', {
        playerId, area, ...(courtId ? { courtId } : {}), ...(slot !== undefined ? { slot } : {}),
    });
    const selectForPlan = (pid) => {
        kocPlanSelection = kocPlanSelection === pid ? null : pid;
        container.querySelectorAll('.koc-plan-player, .koc-spot').forEach(b => {
            b.classList.toggle('is-selected', !!kocPlanSelection && b.dataset.playerId === kocPlanSelection);
        });
        container.querySelector('.koc-plan-pool')?.classList.toggle('is-droppable', !!kocPlanSelection);
        const hintEl = container.querySelector('.koc-round-hint');
        if (hintEl) {
            const chip = kocPlanSelection ? container.querySelector(`[data-player-id="${kocPlanSelection}"]`) : null;
            hintEl.textContent = kocPlanHint(chip ? chip.textContent.trim() : '');
        }
    };
    container.querySelectorAll('.koc-plan-player').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            selectForPlan(btn.dataset.playerId);
        });
    });
    container.querySelectorAll('.koc-spot').forEach(btn => {
        btn.addEventListener('click', () => {
            const occupant = btn.dataset.playerId || null;
            if (!kocPlanSelection || kocPlanSelection === occupant) {
                if (occupant) selectForPlan(occupant);
                return;
            }
            const pid = kocPlanSelection;
            kocPlanSelection = null;
            run(null, '', () => place(pid, btn.dataset.area, Number(btn.dataset.courtId), Number(btn.dataset.slot)));
        });
    });
    container.querySelector('.koc-plan-pool')?.addEventListener('click', () => {
        if (!kocPlanSelection) return;
        const pid = kocPlanSelection;
        if (container.querySelector(`.koc-plan-player[data-player-id="${pid}"]`)) {
            selectForPlan(pid); // already unplaced: just deselect
            return;
        }
        kocPlanSelection = null;
        run(null, '', () => place(pid, 'pool'));
    });
    document.getElementById('koc-plan-clear')?.addEventListener('click', (e) => {
        kocPlanSelection = null;
        run(e.currentTarget, 'Clearing...', () => api(`${API_BASE}/events/${eventId}/koc/place`, { method: 'DELETE' }), 'Lineup cleared');
    });


    // Round 1 swaps
    container.querySelectorAll('.koc-player').forEach(btn => {
        btn.addEventListener('click', () => {
            const pid = btn.dataset.playerId;
            if (!kocSwapSelection) {
                kocSwapSelection = pid;
                container.querySelectorAll(`.koc-player[data-player-id="${pid}"]`).forEach(b => b.classList.add('is-selected'));
                const hintEl = container.querySelector('.koc-round-hint');
                if (hintEl) hintEl.textContent = 'Now tap the player to swap with.';
                return;
            }
            if (kocSwapSelection === pid) {
                kocSwapSelection = null;
                container.querySelectorAll('.koc-player.is-selected').forEach(b => b.classList.remove('is-selected'));
                return;
            }
            const first = kocSwapSelection;
            kocSwapSelection = null;
            run(null, '', () => post('swap', { playerA: first, playerB: pid }), 'Players swapped');
        });
    });
}

function renderGamePhase(event, status, activeGames, completedGames, fromShare = false) {
    const maxCourt = event.courts || 1;
    const playerStatusMap = new Map(status.players.map(p => [p.id, p.status]));
    const nickMap = buildNickNameMap(status.players);
    const courtSideLabels = getCourtSideLabels(status);
    const kocMode = isKocEvent(status);
    const knockoutMode = isKnockoutActive(status);
    // Knockouts allot themselves; a free court only offers the next ready match.
    const nextKnockout = knockoutMode ? readyKnockoutMatches(status)[0] : null;
    let courtsHtml = kocMode ? renderKocField(status) + renderKocLiveSettings(event, status) : '';
    (kocMode ? [] : status.courts).forEach(court => {
        const deadlockError = deadlockCourtErrors.get(court.courtId);
        const hasGame = !!court.game;
        const isPlaying = hasGame && court.game.started;
        const isAllotted = hasGame && !court.game.started;
        const allotmentWarning = isAllotted
            ? (court.game.allotmentWarning || allotmentCourtWarnings.get(court.courtId) || '')
            : '';
        if (isAllotted && court.game.allotmentWarning) {
            allotmentCourtWarnings.set(court.courtId, court.game.allotmentWarning);
        }
        if (!isAllotted) {
            allotmentCourtWarnings.delete(court.courtId);
        }
        const stateClass = isPlaying ? 'is-playing' : isAllotted ? 'is-allotted' : 'is-available';
        const allotPending = !hasGame && !!court.pendingAllot;

        courtsHtml += `<div class="court-card ${stateClass}${allotPending ? ' action-pending' : ''}" data-court-id="${court.courtId}">
            <div class="court-row">
                <div class="court-header">Court ${court.courtId}</div>
                ${isPlaying ? `<div class="court-game-number">Game #${court.game.gameNumber}</div>` : ''}
                ${hasGame && court.game.knockoutStage ? `<span class="court-state-pill ko-stage-pill">${escapeHtml(KNOCKOUT_STAGE_LABELS[court.game.knockoutStage] || 'Knockout')}</span>` : ''}
                <div class="court-status">
                    ${isPlaying ? '<span class="court-state-pill court-state-playing">In Progress</span>' : ''}
                    ${isAllotted ? '<span class="court-state-pill court-state-allotted">Allotted</span>' : ''}
                    ${!hasGame ? `<span class="court-state-pill court-state-available">${allotPending ? '<span class="btn-spinner btn-spinner--dark"></span> Allotting…' : 'Available'}</span>` : ''}
                    ${!hasGame && !deadlockError && !allotPending && !knockoutMode ? `
                        <button class="btn btn-primary btn-sm manual-allot-btn" data-court-id="${court.courtId}">Manual Allot</button>
                        <button class="btn btn-primary btn-sm allot-btn" data-court-id="${court.courtId}">Auto Allot</button>
                    ` : ''}
                    ${!hasGame && !allotPending && nextKnockout ? `
                        <button class="btn btn-primary btn-sm allot-btn" data-court-id="${court.courtId}">Allot ${escapeHtml(KNOCKOUT_STAGE_LABELS[nextKnockout.stage])}</button>
                    ` : ''}
                </div>
            </div>
            ${deadlockError ? `<div class="court-msg">${escapeHtml(deadlockError)}</div>` : ''}`;

        if (isAllotted) {
            const g = court.game;
            const team1Players = g.team1.map(p => getGamePlayerDisplayName(p.id, status, nickMap));
            const team2Players = g.team2.map(p => getGamePlayerDisplayName(p.id, status, nickMap));
            const awaySides = g.awaySides || [];
            // Rotating doubles names the late player (their partner for this game is here).
            const awayPlayerIds = g.awayPlayerIds || [];
            const rotatingLate = awayPlayerIds.length > 0;
            const awayRows = awaySides.map(side => {
                const who = rotatingLate
                    ? (g[side] || []).filter(p => awayPlayerIds.includes(p.id)).map(p => getGamePlayerDisplayName(p.id, status, nickMap)).join(' / ')
                    : courtGameTeamName(g, side, status, nickMap);
                const why = rotatingLate ? 'is 15+ minutes late' : 'is away — needed now to avoid a rematch';
                return `
                <div class="court-allot-warning court-away-row">
                    <span><strong>${escapeHtml(who)}</strong> ${why}</span>
                    <button class="btn btn-success btn-sm mark-available-btn" data-game-id="${g.id}" data-court-id="${court.courtId}" data-side="${side}">Mark Available</button>
                </div>`;
            }).join('');
            const forfeitLabel = rotatingLate
                ? 'Forfeit — cancel match'
                : awaySides.length === 2
                    ? 'Forfeit (both away)'
                    : awaySides.length === 1
                        ? `Forfeit — ${escapeHtml(courtGameTeamName(g, awaySides[0] === 'team1' ? 'team2' : 'team1', status, nickMap))} ${isSinglesEvent(status) ? 'wins' : 'win'} 11–5`
                        : '';
            courtsHtml += `
                <div class="game-card court-game-card" data-game-id="${g.id}">
                    ${allotmentWarning ? `<div class="court-allot-warning">${escapeHtml(allotmentWarning)}</div>` : ''}
                    ${awayRows}
                    ${renderCourtMatchSurface(team1Players, team2Players, { sideLabels: courtSideLabels })}
                    <div class="court-footer">
                        <button class="btn btn-success btn-sm start-game-btn" data-game-id="${g.id}">Start Game</button>
                        <button class="btn btn-secondary btn-sm cancel-allot-btn" data-court-id="${court.courtId}">Cancel Allotment</button>
                        ${awaySides.length ? `<button class="btn btn-warning btn-sm forfeit-game-btn" data-game-id="${g.id}" data-court-id="${court.courtId}" data-absent="${awaySides.length === 2 ? 'both' : awaySides[0]}"${rotatingLate ? ' data-rotating="1"' : ''}>${forfeitLabel}</button>` : ''}
                    </div>
                </div>
            `;
        } else if (isPlaying) {
            const g = court.game;
            const team1Players = g.team1.map(p => getGamePlayerDisplayName(p.id, status, nickMap));
            const team2Players = g.team2.map(p => getGamePlayerDisplayName(p.id, status, nickMap));
            const s1 = getGameLocalScore(g.id, 0);
            const s2 = getGameLocalScore(g.id, 1);
            const score1 = s1 !== null ? s1 : (g.scores ? g.scores[0] : 0);
            const score2 = s2 !== null ? s2 : (g.scores ? g.scores[1] : 0);
            courtsHtml += `
                <div class="game-card court-game-card" data-game-id="${g.id}" data-court-id="${court.courtId}">
                    <div class="court-scores" data-game-id="${g.id}">
                        ${renderCourtMatchSurface(team1Players, team2Players, {
                            sideLabels: courtSideLabels,
                            centerHtml: `
                                <div class="court-score-compact">
                                    <button type="button" class="court-score-display" data-game-id="${g.id}" title="Edit score" aria-label="Edit score">
                                        <span class="court-score-value">${score1}-${score2}</span>
                                        <span class="court-score-edit-hint">Edit</span>
                                    </button>
                                </div>
                            `
                        })}
                        <div class="court-score-expanded hidden" data-game-id="${g.id}">
                            <div class="score-editor-row">
                                ${renderScoreEditor(g.id, score1, score2)}
                                ${renderScoreConfirmActions(g.id)}
                            </div>
                        </div>
                    </div>
                    <div class="court-footer">
                        <button class="btn btn-success btn-sm end-game-btn" data-game-id="${g.id}">End Game</button>
                        <button class="btn btn-danger btn-sm cancel-game-btn" data-game-id="${g.id}">Cancel Game</button>
                    </div>
                </div>
            `;
        } else {
            courtsHtml += renderCourtMatchSurface([], [], { empty: true });
        }
        courtsHtml += `</div>`;
    });
    
    const fixed = isFixedPartnerEvent(status);
    const nickNameMap = nickMap;

    let playersSectionHtml = '';
    if (kocMode) {
        playersSectionHtml = renderKocPlayersList(status);
    } else if (fixed) {
        const teams = getEventTeams(status);
        const waitingTeams = teams.filter(t => t.status === 'WAITING');
        const playingTeams = teams.filter(t => t.status === 'PLAYING');
        const awayTeams = teams.filter(t => t.status === 'AWAY');
        const retiredTeams = teams.filter(t => t.status === 'RETIRED');
        const fulfilledTeams = teams.filter(t => (t.gamesPlayed || 0) >= (t.targetGames || 0) && t.status !== 'RETIRED');

        const renderTeamGroup = (title, teamList, showActions) => {
            if (!teamList.length) return '';
            const sorted = [...teamList].sort((a, b) => formatTeamNames(a, status, nickNameMap, true).localeCompare(formatTeamNames(b, status, nickNameMap, true)));
            return `
                <div class="player-group" data-group-key="${title.toLowerCase()}">
                    <div class="card-subtitle" style="font-weight:600; margin-bottom:4px; cursor:pointer;" onclick="togglePlayerGroup(this)">${title} (${teamList.length}) &#9662;</div>
                    <div class="player-group-content">
                        ${sorted.map(team => `
                            <div class="player-row${team.pending ? ' status-pending' : ''}">
                                <div class="player-info">
                                    <div class="player-name">${getTeamListDisplayName(team, status, nickNameMap, true)}<span class="games-played-badge">${team.gamesPlayed || 0}</span></div>
                                </div>
                                ${showActions ? getPlayerActionButtons({ id: team.playerIds[0], status: team.status, gamesPlayed: team.gamesPlayed, targetGames: team.targetGames }) : ''}
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;
        };

        playersSectionHtml = `
            ${renderTeamGroup('Waiting', waitingTeams, true)}
            ${renderTeamGroup('Playing', playingTeams, false)}
            ${renderTeamGroup('Fulfilled', fulfilledTeams, true)}
            ${renderTeamGroup('Away', awayTeams, true)}
            ${renderTeamGroup('Retired', retiredTeams, false)}
        `;
    } else {
        const waiting = status.players.filter(p => p.status === 'WAITING');
        const playing = status.players.filter(p => p.status === 'PLAYING');
        const away = status.players.filter(p => p.status === 'AWAY');
        const retired = status.players.filter(p => p.status === 'RETIRED');
        const fulfilled = status.players.filter(p => p.status === 'FULLFILLED');

        const renderPlayerGroup = (title, players, showActions) => {
            if (!players.length) return '';
            const sorted = sortPlayersByNickName(players, nickNameMap);
            return `
                <div class="player-group" data-group-key="${title.toLowerCase()}">
                    <div class="card-subtitle" style="font-weight:600; margin-bottom:4px; cursor:pointer;" onclick="togglePlayerGroup(this)">${title} (${players.length}) &#9662;</div>
                    <div class="player-group-content">
                        ${sorted.map(p => `
                            <div class="player-row${p.pending ? ' status-pending' : ''}">
                                <div class="player-info">
                                    <div class="player-name">${getPlayerListDisplayName(p, nickNameMap, true)}<span class="games-played-badge">${p.gamesPlayed || 0}</span></div>
                                    ${p.skipAllotments ? `<div class="player-sitout-note">Late forfeit — sits out ${p.skipAllotments} more allotment${p.skipAllotments === 1 ? '' : 's'}</div>` : ''}
                                </div>
                                ${showActions ? getPlayerActionButtons(p) : ''}
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;
        };

        playersSectionHtml = `
            ${renderPlayerGroup('Waiting', waiting, true)}
            ${renderPlayerGroup('Playing', playing, false)}
            ${renderPlayerGroup('Fulfilled', fulfilled, true)}
            ${renderPlayerGroup('Away', away, true)}
            ${renderPlayerGroup('Retired', retired, false)}
        `;
    }

    const filterOptions = fixed
        ? getEventTeams(status)
            .slice()
            .sort((a, b) => formatTeamNames(a, status, nickNameMap, true).localeCompare(formatTeamNames(b, status, nickNameMap, true)))
            .map(team => `<option value="${team.id}" ${currentCompletedGamesFilter === team.id ? 'selected' : ''}>${escapeHtml(formatTeamNames(team, status, nickNameMap, true))}</option>`)
            .join('')
        : sortPlayersByNickName(status.players, nickNameMap)
            .map(p => `<option value="${p.id}" ${currentCompletedGamesFilter === p.id ? 'selected' : ''}>${getPlayerDisplayName(p, nickNameMap, true, playerStatusMap)}</option>`)
            .join('');

    const playedWithHtml = renderPlayedWithCard(event);
    const gameStatsGames = [...completedGames].sort((a, b) => {
        const byNumber = (b.gameNumber || 0) - (a.gameNumber || 0);
        if (byNumber) return byNumber;
        return new Date(b.completedAt || 0).getTime() - new Date(a.completedAt || 0).getTime();
    });

    return `
        ${!status.isEnded && !fromShare ? `
        <div class="event-tab-panel" data-tab-panel="field">
            ${renderKnockoutCard(status, { manage: accessMode !== 'viewer' })}
            <div class="card game-field-card">
                <div class="game-field">
                    ${courtsHtml}
                </div>
            </div>
        </div>
        ` : ''}

        <div class="event-tab-panel" data-tab-panel="leaderboard">
            ${renderKnockoutCard(status)}
            <div class="card">
                ${knockoutMode ? '<div class="card-title" style="font-size:16px; margin-bottom:8px;">League standings</div>' : ''}
                <div id="leaderboard-list">
                    ${kocMode ? renderKocLeaderboard(status) : renderLeaderboard(status, completedGames)}
                </div>
            </div>
        </div>

        <div class="event-tab-panel" data-tab-panel="players">
            <div class="card">
                ${!status.isStarted ? `
                <div class="flex justify-between items-center mb-2">
                    <div class="card-title" style="font-size:16px;">${fixed ? 'Teams' : 'Players'}</div>
                    <button class="btn btn-primary btn-sm" id="add-players-btn">${fixed ? '+ Add Team' : '+ Add Players'}</button>
                </div>
                ` : ''}
                <div id="players-list">
                    ${playersSectionHtml}
                </div>
            </div>
        </div>

        <div class="event-tab-panel" data-tab-panel="stats">
            <div class="card">
                <div class="flex justify-between items-center mb-2">
                    <div class="card-title" style="font-size:16px;">Game Stats</div>
                    <select id="completed-games-player-filter" class="player-filter-select">
                        <option value="">${fixed ? 'All Teams' : 'All Players'}</option>
                        ${filterOptions}
                    </select>
                </div>
                <div id="completed-games-list">
                    ${gameStatsGames.length ? gameStatsGames.filter(g => {
                        if (!currentCompletedGamesFilter) return true;
                        if (fixed) {
                            const t1 = teamKeyFromPlayerIds(g.players.team1 || []);
                            const t2 = teamKeyFromPlayerIds(g.players.team2 || []);
                            return t1 === currentCompletedGamesFilter || t2 === currentCompletedGamesFilter;
                        }
                        return (g.players.team1 || []).includes(currentCompletedGamesFilter) || (g.players.team2 || []).includes(currentCompletedGamesFilter);
                    }).map(g => {
                        const isEditing = editingCompletedScoreGameId === g.id;
                        const local1 = getGameLocalScore(g.id, 0);
                        const local2 = getGameLocalScore(g.id, 1);
                        const score1 = local1 !== null ? local1 : (g.scores ? g.scores[0] : 0);
                        const score2 = local2 !== null ? local2 : (g.scores ? g.scores[1] : 0);
                        let resultBadge = '';
                        if (currentCompletedGamesFilter) {
                            const onTeam1 = fixed
                                ? teamKeyFromPlayerIds(g.players.team1 || []) === currentCompletedGamesFilter
                                : (g.players.team1 || []).includes(currentCompletedGamesFilter);
                            const decided = kocMode ? !!g.winnerTeam : (score1 !== score2 || g.forfeit === 'both');
                            if (decided) {
                                const won = g.forfeit === 'both' ? false : kocMode
                                    ? (onTeam1 ? g.winnerTeam === 1 : g.winnerTeam === 2)
                                    : (onTeam1 ? score1 > score2 : score2 > score1);
                                resultBadge = won
                                    ? `<span class="game-result-thumb game-result-win" title="Won" aria-label="Won">${THUMB_UP_SVG}</span>`
                                    : `<span class="game-result-thumb game-result-loss" title="Lost" aria-label="Lost">${THUMB_DOWN_SVG}</span>`;
                            }
                        }
                        if (kocMode) {
                            return renderKocCompletedGameCard(g, status, nickNameMap, resultBadge);
                        }
                        return `
                        <div class="game-card completed-game-card${isEditing ? ' is-editing-score' : ''}" data-game-id="${g.id}">
                            <div class="game-teams">
                                <div class="game-team">${courtSideLabels.sideA}: ${fixed ? getTeamGamePlayerDisplayName(g.players.team1, status, nickNameMap) : g.players.team1.map(id => getGamePlayerDisplayName(id, status, nickNameMap)).join(', ')}</div>
                                <div class="game-team">${courtSideLabels.sideB}: ${fixed ? getTeamGamePlayerDisplayName(g.players.team2, status, nickNameMap) : g.players.team2.map(id => getGamePlayerDisplayName(id, status, nickNameMap)).join(', ')}</div>
                                <div class="game-status status-completed">Game #${g.gameNumber}${g.knockoutStage ? ` · <span class="ko-stage-inline">${escapeHtml(KNOCKOUT_STAGE_LABELS[g.knockoutStage] || 'Knockout')}</span>` : ''}</div>
                                <div class="game-meta">
                                    court ${g.courtId} | ${g.startedAt ? `Start: ${new Date(g.startedAt).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}` : ''}
                                    ${g.completedAt ? ` | End: ${new Date(g.completedAt).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}` : ''}
                                    ${g.startedAt && g.completedAt ? ` | Duration: ${formatDuration(new Date(g.completedAt).getTime() - new Date(g.startedAt).getTime())}` : ''}
                                </div>
                            </div>
                            <div class="game-score-side">
                                <div class="game-score-row${isEditing ? ' hidden' : ''}" data-game-id="${g.id}">
                                    <div class="game-score-stack">
                                        ${g.forfeit === 'both'
                                            ? '<span class="game-score">5-11 each</span>'
                                            : `<span class="game-score">${g.scores?.[0] || 0}-${g.scores?.[1] || 0}</span>`}
                                        ${resultBadge}
                                    </div>
                                    ${g.forfeit
                                        ? `<span class="court-state-pill court-state-allotted" title="Recorded as a forfeit">${g.forfeit === 'both' ? 'Both absent' : 'Forfeit'}</span>`
                                        : `<button class="btn btn-secondary btn-sm edit-score-btn" data-game-id="${g.id}">Edit Score</button>`}
                                </div>
                                <div class="game-score-edit${isEditing ? '' : ' hidden'}" data-game-id="${g.id}">
                                    <div class="score-editor-row">
                                        ${renderScoreEditor(g.id, score1, score2)}
                                        ${renderScoreConfirmActions(g.id, { confirmClass: 'save-score-btn', discardClass: 'cancel-score-btn' })}
                                    </div>
                                </div>
                            </div>
                        </div>
                    `;
                    }).join('') : '<div class="text-muted">No completed games yet</div>'}
                </div>
            </div>
        </div>
        ${playedWithHtml ? `<div class="event-tab-panel" data-tab-panel="matchups">${playedWithHtml}</div>` : ''}
     `;
}

function buildPlayedWithTableHtml(playerIds, matrix, players, { useFullNames = false, labels = [], isTeamMatrix = false } = {}) {
    const playerMap = new Map(players.map(p => [p.id, p]));
    const nickNameMap = buildNickNameMap(players);
    const indexMap = new Map(playerIds.map((id, i) => [id, i]));
    const labelMap = new Map(playerIds.map((id, i) => [id, labels[i] || id]));

    const order = isTeamMatrix
        ? [...playerIds]
        : [...playerIds].sort((a, b) => {
            const nickA = nickNameMap.get(a) || '';
            const nickB = nickNameMap.get(b) || '';
            return nickA.localeCompare(nickB);
        });

    const getLabel = (id) => {
        if (isTeamMatrix) {
            return labelMap.get(id) || id.slice(0, 8);
        }
        const player = playerMap.get(id);
        if (useFullNames) {
            return player?.name || id.slice(0, 8);
        }
        return nickNameMap.get(id) || id.slice(0, 8);
    };

    const headerCells = order.map(id =>
        `<th class="played-with-col-header"><span class="played-with-col-label">${escapeHtml(getLabel(id))}</span></th>`
    ).join('');
    const rows = order.map(rowId => {
        const cells = order.map(colId => {
            const i = indexMap.get(rowId);
            const j = indexMap.get(colId);
            const count = matrix[i][j];
            const isDiagonal = rowId === colId;
            let cellClass = '';
            if (isDiagonal) {
                cellClass = 'played-with-self';
            } else if (count === 0) {
                cellClass = 'played-with-zero';
            } else if (count === 1) {
                cellClass = 'played-with-one';
            } else if (count === 2) {
                cellClass = 'played-with-two';
            } else if (count === 3) {
                cellClass = 'played-with-three';
            } else {
                cellClass = 'played-with-high';
            }
            return `<td class="${cellClass}">${isDiagonal ? '-' : count}</td>`;
        }).join('');
        return `<tr><th class="played-with-row-header">${escapeHtml(getLabel(rowId))}</th>${cells}</tr>`;
    }).join('');

    return `
        <table class="played-with-matrix${useFullNames ? ' played-with-matrix-names' : ''}">
            <thead>
                <tr><th></th>${headerCells}</tr>
            </thead>
            <tbody>
                ${rows}
            </tbody>
        </table>
    `;
}

/** King of the Courts: completed games per player per court (rows sorted by nickname). */
function computeKocCourtCounts(event) {
    const players = event.players || [];
    const courts = event.courts || 3;
    const nickNameMap = buildNickNameMap(players);
    const counts = new Map(players.map(p => [p.id, new Array(courts + 1).fill(0)]));
    for (const g of (event.gameHistory || [])) {
        if (!g.completed) continue;
        for (const pid of [...(g.players?.team1 || []), ...(g.players?.team2 || [])]) {
            const row = counts.get(pid);
            if (row && g.courtId >= 1 && g.courtId <= courts) row[g.courtId]++;
        }
    }
    const order = [...players].sort((a, b) =>
        (nickNameMap.get(a.id) || a.name).localeCompare(nickNameMap.get(b.id) || b.name));
    return { courts, players: order, counts, nickNameMap };
}

/** Neutral blue intensity scale: more games on a court = darker cell. */
function kocCountCellClass(count) {
    return `koc-count-${Math.min(count, 4)}`;
}

function buildKocCourtCountTableHtml(event, { useFullNames = false } = {}) {
    const { courts, players, counts, nickNameMap } = computeKocCourtCounts(event);
    const courtIds = Array.from({ length: courts }, (_, i) => i + 1);
    const header = courtIds.map(c =>
        `<th class="played-with-col-header koc-count-col">${c === 1 ? '👑 C1' : `C${c}`}</th>`).join('');
    const rows = players.map(p => {
        const row = counts.get(p.id);
        const total = courtIds.reduce((sum, c) => sum + row[c], 0);
        const label = useFullNames ? p.name : (nickNameMap.get(p.id) || p.name);
        const cells = courtIds.map(c => `<td class="${kocCountCellClass(row[c])}">${row[c]}</td>`).join('');
        return `<tr><th class="played-with-row-header">${escapeHtml(label)}</th>${cells}<td class="koc-count-total">${total}</td></tr>`;
    }).join('');
    return `
        <table class="played-with-matrix koc-court-count${useFullNames ? ' played-with-matrix-names' : ''}">
            <thead><tr><th></th>${header}<th class="played-with-col-header koc-count-col">Total</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
    `;
}

function renderPlayedWithCard(event) {
    if (isKocEvent(event)) {
        if (!(event.players || []).length) return '';
        return `
            <div class="card">
                <div class="played-with-header">
                    <div class="card-title" style="font-size:16px; margin:0; flex:1;">Games per Court</div>
                    <button type="button" class="btn btn-sm btn-secondary played-with-expand-btn" id="played-with-expand" title="Expand full screen" aria-label="Expand games per court">⛶</button>
                </div>
                <div id="played-with-list">
                    <div class="played-with-matrix-container">${buildKocCourtCountTableHtml(event)}</div>
                </div>
            </div>
        `;
    }
    const { playerIds, matrix, players, isTeamMatrix, labels } = computePlayedWithMatrix(event);

    if (playerIds.length === 0) {
        return '';
    }

    const matrixTitle = isTeamMatrix ? 'Team Matchups' : 'Who Played with Who';

    return `
        <div class="card">
            <div class="played-with-header">
                <div class="card-title" style="font-size:16px; margin:0; flex:1;">${matrixTitle}</div>
                <button type="button" class="btn btn-sm btn-secondary played-with-expand-btn" id="played-with-expand" title="Expand full screen" aria-label="Expand Who Played with Who">⛶</button>
            </div>
            <div id="played-with-list">
                <div class="played-with-matrix-container">
                    ${buildPlayedWithTableHtml(playerIds, matrix, players, { useFullNames: false, labels, isTeamMatrix })}
                </div>
            </div>
        </div>
    `;
}

function requestElementFullscreen(el) {
    const req = el.requestFullscreen || el.webkitRequestFullscreen || el.msRequestFullscreen;
    if (!req) return Promise.resolve(false);
    return Promise.resolve(req.call(el)).then(() => true).catch(() => false);
}

function exitDocumentFullscreen() {
    const doc = document;
    if (!doc.fullscreenElement && !doc.webkitFullscreenElement && !doc.msFullscreenElement) return;
    const exit = doc.exitFullscreen || doc.webkitExitFullscreen || doc.msExitFullscreen;
    try { exit?.call(doc); } catch {}
}

function lockLandscapeOrientation() {
    try {
        if (screen.orientation?.lock) {
            return screen.orientation.lock('landscape').then(() => true).catch(() => false);
        }
    } catch {}
    return Promise.resolve(false);
}

function unlockOrientation() {
    try { screen.orientation?.unlock?.(); } catch {}
}

function isPortraitMobile() {
    return window.matchMedia('(orientation: portrait) and (max-width: 900px)').matches;
}

async function openPlayedWithFullscreen(event) {
    const existing = document.getElementById('played-with-fullscreen');
    if (existing) existing.remove();

    const kocMode = isKocEvent(event);
    const { playerIds, matrix, players, isTeamMatrix, labels } = kocMode
        ? { playerIds: (event.players || []).map(p => p.id) }
        : computePlayedWithMatrix(event);
    if (playerIds.length === 0) return;

    const matrixTitle = kocMode ? 'Games per Court' : (isTeamMatrix ? 'Team Matchups' : 'Who Played with Who');
    const tableHtml = kocMode
        ? buildKocCourtCountTableHtml(event, { useFullNames: true })
        : buildPlayedWithTableHtml(playerIds, matrix, players, { useFullNames: true, labels, isTeamMatrix });

    const overlay = document.createElement('div');
    overlay.id = 'played-with-fullscreen';
    overlay.className = 'played-with-fullscreen';
    overlay.innerHTML = `
        <div class="played-with-fullscreen-panel">
            <div class="played-with-fullscreen-header">
                <div class="played-with-fullscreen-title">${matrixTitle}</div>
                <button type="button" class="modal-close" id="played-with-fullscreen-close" aria-label="Close">&times;</button>
            </div>
            <div class="played-with-rotate-hint" id="played-with-rotate-hint" hidden>Rotate to landscape for the best view</div>
            <div class="played-with-matrix-container played-with-fullscreen-body">
                ${tableHtml}
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    const hint = overlay.querySelector('#played-with-rotate-hint');
    const updateRotateHint = () => {
        if (!hint) return;
        hint.hidden = !isPortraitMobile();
    };

    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        document.removeEventListener('keydown', onKeyDown);
        document.removeEventListener('fullscreenchange', onFullscreenChange);
        document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
        orientationMql?.removeEventListener?.('change', updateRotateHint);
        unlockOrientation();
        exitDocumentFullscreen();
        overlay.remove();
    };

    const onKeyDown = (e) => {
        if (e.key === 'Escape') close();
    };
    const onFullscreenChange = () => {
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement;
        if (!fsEl) close();
    };

    const orientationMql = window.matchMedia('(orientation: portrait)');
    orientationMql.addEventListener?.('change', updateRotateHint);
    updateRotateHint();

    overlay.querySelector('#played-with-fullscreen-close').addEventListener('click', close);
    closeOnBackdropClick(overlay, close);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);

    const enteredFs = await requestElementFullscreen(overlay);
    if (enteredFs) {
        await lockLandscapeOrientation();
        updateRotateHint();
    }
}

function getPlayerActionButtons(player) {
    if (player.status === 'WAITING') {
        return `
            <button class="btn btn-warning btn-sm status-action-btn" data-player-id="${player.id}" data-status="AWAY">Take Break</button>
            <button class="btn btn-danger btn-sm status-action-btn" data-player-id="${player.id}" data-status="RETIRED">Retire</button>
        `;
    } else if (player.status === 'FULLFILLED' || player.status === 'AWAY') {
        return `<button class="btn btn-success btn-sm status-action-btn" data-player-id="${player.id}" data-status="WAITING">I'm Ready</button>`;
    }
    return '';
}

// ── Optimistic event mutations (player status + court actions) ─────────────
// The page renders `mutationBase.status` (last server-confirmed /status payload)
// with every still-pending action's `apply` replayed on top, so clicks show up
// instantly. Requests run one at a time in click order; each response carries a
// fresh snapshot (?includeStatus=1) that becomes the new base, so no follow-up
// GET is needed. A failed action simply drops out of the replay (reverting it on
// screen); if no snapshot came back, one GET runs once the queue drains.
let mutationBase = { eventId: null, status: null, fromShare: false };
let pendingMutations = [];
let mutationQueue = Promise.resolve();
/** Bumped whenever a mutation settles; lets loadEventDetail discard fetches that raced one. */
let mutationEpoch = 0;
const mutationRefetchNeeded = new Set();

function hasPendingMutations(eventId) {
    return pendingMutations.some(m => m.eventId === eventId);
}

function mutationUrl(path) {
    return `${API_BASE}${path}${path.includes('?') ? '&' : '?'}includeStatus=1`;
}

function withPendingMutations(eventId, status) {
    const ops = pendingMutations.filter(m => m.eventId === eventId && m.apply);
    if (!ops.length) return status;
    const draft = structuredClone(status);
    for (const op of ops) {
        try { op.apply(draft); } catch (err) { console.warn('[optimistic] apply failed', err); }
    }
    return draft;
}

/** silent: background re-render that yields to an open score editor / stats filter (like the poll). */
function rerenderFromMutationModel(eventId, { silent = false } = {}) {
    if (currentEventId !== eventId || mutationBase.eventId !== eventId || !mutationBase.status) return;
    if (silent && shouldSkipEventDetailRefresh()) return;
    try {
        renderEventDetail(eventId, withPendingMutations(eventId, mutationBase.status), mutationBase.fromShare, silent);
    } catch (err) {
        console.error('[optimistic] render failed', err);
        mutationRefetchNeeded.add(eventId);
    }
}

function refetchAfterMutations(eventId) {
    if (hasPendingMutations(eventId) || currentEventId !== eventId) return;
    if (eventDetailLoadInFlight) {
        setTimeout(() => refetchAfterMutations(eventId), 200);
        return;
    }
    mutationRefetchNeeded.delete(eventId);
    loadEventDetail(eventId, false, { silent: true });
}

/**
 * Queue a server action with an optional optimistic preview.
 *   apply(statusDraft)  – mutate a /status-shaped draft to show the expected result
 *   request()           – perform the API call (use mutationUrl for a snapshot back)
 *   onSuccess(res) / onError(err) – side effects (toasts, court messages) before re-render
 */
function runEventMutation(eventId, { apply, request, onSuccess, onError }) {
    const op = { eventId, apply };
    pendingMutations.push(op);
    if (apply) rerenderFromMutationModel(eventId);

    mutationQueue = mutationQueue.then(async () => {
        let res = null;
        let error = null;
        try {
            res = await request();
        } catch (err) {
            error = err;
        }
        pendingMutations = pendingMutations.filter(m => m !== op);
        mutationEpoch++;

        if (res && res.eventStatus && mutationBase.eventId === eventId) {
            mutationBase = { ...mutationBase, status: res.eventStatus };
        } else {
            mutationRefetchNeeded.add(eventId);
        }
        try {
            if (error) onError?.(error); else onSuccess?.(res);
        } catch (err) {
            console.error(err);
        }

        rerenderFromMutationModel(eventId, { silent: true });
        if (!hasPendingMutations(eventId) && mutationRefetchNeeded.has(eventId)) {
            refetchAfterMutations(eventId);
        }
    });
}

// ── Optimistic draft helpers (mirror the server's state transitions) ──

function isValidGameScoreClient(a, b) {
    const high = Math.max(a, b);
    const low = Math.min(a, b);
    if (high < 11) return false;
    if (high - low >= 2) return true;
    return high === 11 && low === 10;
}

function findDraftCourt(draft, courtId) {
    return (draft.courts || []).find(c => String(c.courtId) === String(courtId));
}

function findDraftTeam(draft, playerId) {
    return (draft.teams || []).find(t => (t.playerIds || []).includes(playerId));
}

/** Set a player's (or, in fixed-partner events, their team's) status in a draft. */
function setDraftPlayerStatus(draft, playerId, status, { pending = false, gamePlayed = false } = {}) {
    const team = isFixedPartnerEvent(draft) ? findDraftTeam(draft, playerId) : null;
    const ids = team ? team.playerIds : [playerId];
    if (team) {
        if (gamePlayed) team.gamesPlayed = (team.gamesPlayed || 0) + 1;
        team.status = typeof status === 'function' ? status(team) : status;
        if (pending) team.pending = true;
    }
    ids.forEach(id => {
        const p = (draft.players || []).find(x => x.id === id);
        if (!p) return;
        if (gamePlayed) p.gamesPlayed = (p.gamesPlayed || 0) + 1;
        p.status = team ? team.status : (typeof status === 'function' ? status(p) : status);
        if (pending) p.pending = true;
    });
}

/** Clear a court's game in a draft; ending counts the game and records it in history. */
function freeDraftCourt(draft, courtId, { endedScores = null } = {}) {
    const court = findDraftCourt(draft, courtId);
    if (!court || !court.game) return;
    const gameId = court.game.id;
    const playerIds = [...court.game.team1, ...court.game.team2].map(p => p.id);
    court.game = null;
    court.isAvailable = true;

    const ended = !!endedScores;
    const done = new Set();
    playerIds.forEach(id => {
        const team = isFixedPartnerEvent(draft) ? findDraftTeam(draft, id) : null;
        const key = team ? team.id : id;
        if (done.has(key)) return;
        done.add(key);
        // Server: reaching the target on end-game sends the player/team AWAY.
        setDraftPlayerStatus(draft, id,
            ended ? (x => ((x.gamesPlayed || 0) >= (x.targetGames || 0) ? 'AWAY' : 'WAITING')) : 'WAITING',
            { gamePlayed: ended });
    });

    const game = (draft.games || []).find(g => g.id === gameId);
    draft.games = (draft.games || []).filter(g => g.id !== gameId);
    if (ended && game) {
        draft.gameHistory = [...(draft.gameHistory || []), {
            ...game, completed: true, completedAt: new Date().toISOString(), scores: endedScores,
        }];
    }
}

/** Plain-text team name for one side of a court game ({ team1: [{id, name}], team2: [...] }). */
function courtGameTeamName(courtGame, side, status, nickMap) {
    const members = courtGame[side] || [];
    return formatTeamNames({ playerIds: members.map(p => p.id), players: members }, status, nickMap, true);
}

const STATUS_TOAST_LABEL = { WAITING: 'ready', AWAY: 'on a break', RETIRED: 'retired' };

function bindStatusActionButton(btn, eventId) {
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const playerId = btn.dataset.playerId;
        const newStatus = btn.dataset.status;
        const name = btn.closest('.player-row')?.querySelector('.player-name')?.firstChild?.textContent?.trim() || 'Player';
        showToast(`${name} marked ${STATUS_TOAST_LABEL[newStatus] || newStatus}`);
        runEventMutation(eventId, {
            apply: draft => setDraftPlayerStatus(draft, playerId, newStatus, { pending: true }),
            request: () => api(mutationUrl(`/events/${eventId}/players/${playerId}`), {
                method: 'PATCH',
                body: JSON.stringify({ status: newStatus })
            }),
            onError: err => showToast(`Couldn't update ${name}: ${err.message}`),
        });
    });
}

function togglePlayerGroup(header) {
    const content = header.nextElementSibling;
    if (content && content.classList.contains('player-group-content')) {
        const isHidden = content.style.display === 'none';
        content.style.display = isHidden ? 'block' : 'none';
        // Strip both the HTML entity form and the rendered unicode character form
        header.innerHTML = header.innerHTML.replace(/ (?:&#9662;|&#9652;|\u25BE|\u25B4|\u25BC|\u25B2|\u25BE|\u25B4)/g, '') + (isHidden ? ' &#9662;' : ' &#9652;');
        // Persist collapsed state
        const group = header.closest('[data-group-key]');
        if (group && currentEventId) {
            const key = `gm_event_${currentEventId}_group_${group.dataset.groupKey}_collapsed`;
            localStorage.setItem(key, String(!isHidden));
        }
    }
}

function bindPlayedWithExpand(event) {
    const expandBtn = document.getElementById('played-with-expand');
    if (!expandBtn) return;
    expandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPlayedWithFullscreen(event);
    });
}

function bindLeaderboardExpand(eventId) {
    const board = document.querySelector('#leaderboard-list .leaderboard');
    const btn = board?.querySelector('.leaderboard-expand-btn');
    if (!board || !btn) return;

    const storageKey = `gm_event_${eventId}_leaderboard_collapsed`;
    const restCount = Number(btn.dataset.restCount || 0);
    const stored = localStorage.getItem(storageKey);
    // Default collapsed (top 3 only); stored "true" = collapsed, "false" = expanded
    const isCollapsed = stored === null ? true : stored === 'true';

    board.classList.toggle('leaderboard--expanded', !isCollapsed);
    btn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
    btn.innerHTML = isCollapsed
        ? `Show all ${restCount} more &#9662;`
        : 'Show top 3 &#9652;';

    btn.addEventListener('click', () => {
        const expanded = board.classList.toggle('leaderboard--expanded');
        btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        btn.innerHTML = expanded
            ? 'Show top 3 &#9652;'
            : `Show all ${restCount} more &#9662;`;
        localStorage.setItem(storageKey, String(!expanded));
    });
}

function getEventDetailTabs(event, status, fromShare = false) {
    const tabs = [];
    if (status.isStarted && !status.isEnded && !fromShare) {
        tabs.push({ id: 'field', label: 'Courts', icon: '🏟️' });
    }
    if (status.isStarted) {
        tabs.push({ id: 'leaderboard', label: 'Rank', icon: '🏆' });
        tabs.push({
            id: 'players',
            label: isFixedPartnerEvent(status) ? 'Teams' : 'Players',
            icon: isFixedPartnerEvent(status) ? '👫' : '👥',
        });
        tabs.push({ id: 'stats', label: 'Games', icon: '📊' });
        if (document.querySelector('[data-tab-panel="matchups"]')) {
            tabs.push(isKocEvent(status)
                ? { id: 'matchups', label: 'Per Court', icon: '🎯' }
                : { id: 'matchups', label: 'Played', icon: '🤝' });
        }
    }
    return tabs;
}

function activateEventDetailTab(tabId, { persist = true, scroll = false } = {}) {
    currentEventDetailTab = tabId;
    if (persist && currentEventId) {
        try { localStorage.setItem(`gm_event_${currentEventId}_tab`, tabId); } catch {}
    }

    document.querySelectorAll('#event-tabs [data-tab]').forEach(btn => {
        const selected = btn.dataset.tab === tabId;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
        btn.tabIndex = selected ? 0 : -1;
    });
    document.querySelectorAll('#event-detail [data-tab-panel]').forEach(panel => {
        panel.classList.toggle('is-active', panel.dataset.tabPanel === tabId);
        panel.hidden = panel.dataset.tabPanel !== tabId;
    });

    if (scroll) {
        const main = document.getElementById('main-content');
        if (main) main.scrollTop = 0;
    }
}

function bindEventDetailTabs(event, status, fromShare = false) {
    const tabsEl = document.getElementById('event-tabs');
    if (!tabsEl) return;

    const tabs = getEventDetailTabs(event, status, fromShare);
    if (!tabs.length) {
        tabsEl.hidden = true;
        tabsEl.innerHTML = '';
        return;
    }

    const stored = (() => {
        try { return localStorage.getItem(`gm_event_${event.id}_tab`); } catch { return null; }
    })();
    const available = tabs.map(t => t.id);
    const selected = available.includes(currentEventDetailTab)
        ? currentEventDetailTab
        : (available.includes(stored) ? stored : available[0]);

    tabsEl.hidden = false;
    tabsEl.innerHTML = tabs.map(tab => `
        <button type="button" class="event-tab" role="tab" data-tab="${tab.id}" aria-selected="false" tabindex="-1">
            <span class="event-tab-icon" aria-hidden="true">${tab.icon}</span>
            <span class="event-tab-label">${escapeHtml(tab.label)}</span>
        </button>
    `).join('');

    tabsEl.querySelectorAll('[data-tab]').forEach(btn => {
        btn.addEventListener('click', () => activateEventDetailTab(btn.dataset.tab, { scroll: true }));
    });

    activateEventDetailTab(selected, { persist: true, scroll: false });
}

function bindCollapsibleSections(eventId, status) {
    bindLeaderboardExpand(eventId);

    // Restore per-group collapsed state (Waiting, Playing, Away, etc.)
    document.querySelectorAll('#players-list [data-group-key]').forEach(group => {
        const key = `gm_event_${eventId}_group_${group.dataset.groupKey}_collapsed`;
        const stored = localStorage.getItem(key);
        if (stored === 'true') {
            const content = group.querySelector('.player-group-content');
            const header = group.querySelector('.card-subtitle');
            if (content) content.style.display = 'none';
            if (header) header.innerHTML = header.innerHTML.replace(/ (?:&#9662;|&#9652;|\u25BE|\u25B4|\u25BC|\u25B2)/g, '') + ' &#9652;';
        }
    });
}

function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes > 0) {
        return `${minutes}m ${seconds}s`;
    }
    return `${seconds}s`;
}

function randomValidScore() {
    // Winner at 11; opponent 0–9 so score wins by 2 (server validation)
    const winner = 11;
    const loser = Math.floor(Math.random() * 10); // 0–9
    return Math.random() < 0.5 ? [winner, loser] : [loser, winner];
}

function computeLeaderboardStats(status, completedGames) {
    const fixed = isFixedPartnerEvent(status);

    if (fixed) {
        const teams = getEventTeams(status);
        const stats = {};
        for (const team of teams) {
            stats[team.id] = { wins: 0, scoreDiff: 0, pointsFor: 0, played: 0 };
        }

        // League standings only: knockout games are shown in the knockout bracket.
        // Same order the server seeds knockouts with: wins, point difference, points scored.
        for (const g of (completedGames || [])) {
            if (!g.scores || g.scores.length < 2 || g.knockoutStage) continue;
            const t1 = teamKeyFromPlayerIds(g.players.team1 || []);
            const t2 = teamKeyFromPlayerIds(g.players.team2 || []);
            if (stats[t1]) stats[t1].played++;
            if (stats[t2]) stats[t2].played++;
            if (g.forfeit === 'both') {
                // Both teams absent: both lose 5-11.
                for (const t of [t1, t2]) {
                    if (!stats[t]) continue;
                    stats[t].scoreDiff -= 6;
                    stats[t].pointsFor += 5;
                }
                continue;
            }
            const [score1, score2] = g.scores;
            const team1Won = score1 > score2;
            const team2Won = score2 > score1;
            if (stats[t1]) {
                if (team1Won) stats[t1].wins++;
                stats[t1].scoreDiff += (score1 - score2);
                stats[t1].pointsFor += score1;
            }
            if (stats[t2]) {
                if (team2Won) stats[t2].wins++;
                stats[t2].scoreDiff += (score2 - score1);
                stats[t2].pointsFor += score2;
            }
        }

        const sorted = teams.filter(t => (stats[t.id]?.played || 0) > 0).sort((a, b) => {
            const wa = stats[a.id]?.wins || 0;
            const wb = stats[b.id]?.wins || 0;
            if (wb !== wa) return wb - wa;
            const da = stats[a.id]?.scoreDiff || 0;
            const db = stats[b.id]?.scoreDiff || 0;
            if (db !== da) return db - da;
            return (stats[b.id]?.pointsFor || 0) - (stats[a.id]?.pointsFor || 0);
        });

        return { stats, sorted, isTeam: true };
    }

    // Singles can go to knockouts: the table is league games only, ranked the way the
    // server seeds (wins, point difference, points scored). Rotating doubles is unchanged.
    const singles = isSinglesEvent(status);
    const stats = {};
    for (const p of (status.players || [])) {
        stats[p.id] = { wins: 0, scoreDiff: 0, pointsFor: 0, played: 0 };
    }

    for (const g of (completedGames || [])) {
        if (!g.scores || g.scores.length < 2 || g.knockoutStage) continue;
        if (g.forfeit === 'both') {
            // Singles: both players absent, both lose 5-11.
            for (const pid of [...(g.players.team1 || []), ...(g.players.team2 || [])]) {
                if (!stats[pid]) continue;
                stats[pid].scoreDiff -= 6;
                stats[pid].pointsFor += 5;
                stats[pid].played++;
            }
            continue;
        }
        const [score1, score2] = g.scores;
        const team1Won = score1 > score2;
        const team2Won = score2 > score1;

        for (const pid of g.players.team1) {
            if (stats[pid]) {
                if (team1Won) stats[pid].wins++;
                stats[pid].scoreDiff += (score1 - score2);
                stats[pid].pointsFor += score1;
                stats[pid].played++;
            }
        }
        for (const pid of g.players.team2) {
            if (stats[pid]) {
                if (team2Won) stats[pid].wins++;
                stats[pid].scoreDiff += (score2 - score1);
                stats[pid].pointsFor += score2;
                stats[pid].played++;
            }
        }
    }
    if (!singles) {
        for (const p of (status.players || [])) delete stats[p.id].played;
    }

    const sorted = [...(status.players || [])]
        .filter(p => singles ? stats[p.id].played > 0 : p.gamesPlayed > 0)
        .sort((a, b) => {
            const wa = stats[a.id]?.wins || 0;
            const wb = stats[b.id]?.wins || 0;
            if (wb !== wa) return wb - wa;
            const da = stats[a.id]?.scoreDiff || 0;
            const db = stats[b.id]?.scoreDiff || 0;
            if (db !== da || !singles) return db - da;
            return (stats[b.id]?.pointsFor || 0) - (stats[a.id]?.pointsFor || 0);
        });

    return { stats, sorted, isTeam: false };
}

function getMedalSvg(metal) {
    const fills = {
        gold: {
            discStops: [
                ['0%', '#ffe082'],
                ['25%', '#f6c000'],
                ['45%', '#e6a800'],
                ['70%', '#ffd54a'],
                ['100%', '#b7791f'],
            ],
            discDark: '#8a5a00',
            rim: '#8a5a00',
            star: '#fff8e1',
            starStroke: '#8a5a00',
            ribbonL: '#2563eb',
            ribbonR: '#1e40af',
            shine: '#ffe9a0',
            sparkle: '#fff3c4',
            glitter: true,
        },
        silver: {
            discStops: [
                ['0%', '#dbe3ec'],
                ['25%', '#9eabb8'],
                ['45%', '#7b8794'],
                ['70%', '#c5ced8'],
                ['100%', '#5b6570'],
            ],
            discDark: '#3f4650',
            rim: '#3f4650',
            star: '#eef2f6',
            starStroke: '#3f4650',
            ribbonL: '#475569',
            ribbonR: '#1e293b',
            shine: '#cfd8e3',
            sparkle: '#e2e8f0',
            glitter: true,
        },
        bronze: {
            discStops: [
                ['0%', '#e8a15a'],
                ['45%', '#c06a2b'],
                ['100%', '#7a3f14'],
            ],
            discDark: '#5c2e0c',
            rim: '#5c2e0c',
            star: '#ffe8cc',
            starStroke: '#5c2e0c',
            ribbonL: '#b45309',
            ribbonR: '#78350f',
            shine: null,
            sparkle: null,
            glitter: false,
        },
    };
    const c = fills[metal];
    const id = `medal-${metal}`;
    const discStops = c.discStops
        .map(([offset, color]) => `<stop offset="${offset}" stop-color="${color}"/>`)
        .join('');

    return `
        <svg class="medal-svg${c.glitter ? ' medal-svg--glitter' : ''}" viewBox="0 0 32 40" width="26" height="32" aria-hidden="true" focusable="false">
            <defs>
                <linearGradient id="${id}-disc" x1="18%" y1="8%" x2="88%" y2="92%">
                    ${discStops}
                </linearGradient>
                ${c.glitter ? `
                <linearGradient id="${id}-shine" gradientUnits="userSpaceOnUse" x1="-16" y1="18" x2="8" y2="34">
                    <stop offset="0" stop-color="${c.shine}" stop-opacity="0"/>
                    <stop offset="0.45" stop-color="${c.shine}" stop-opacity="0.55"/>
                    <stop offset="0.55" stop-color="${c.shine}" stop-opacity="0.8"/>
                    <stop offset="1" stop-color="${c.shine}" stop-opacity="0"/>
                    <animate attributeName="x1" values="-24;40" dur="2.4s" repeatCount="indefinite"/>
                    <animate attributeName="x2" values="0;64" dur="2.4s" repeatCount="indefinite"/>
                </linearGradient>
                ` : ''}
            </defs>
            <path d="M12 1l4 9h-3L9 1h3z" fill="${c.ribbonL}"/>
            <path d="M20 1l-4 9h3l4-9h-3z" fill="${c.ribbonR}"/>
            <path d="M13 10l-4 12 5-2.5L16 10z" fill="${c.ribbonL}"/>
            <path d="M19 10l4 12-5-2.5L16 10z" fill="${c.ribbonR}"/>
            <circle cx="16" cy="26" r="11" fill="${c.discDark}"/>
            <circle cx="16" cy="26" r="9.2" fill="url(#${id}-disc)"/>
            <circle cx="16" cy="26" r="9.2" fill="none" stroke="${c.rim}" stroke-width="1.2"/>
            ${c.glitter ? `<circle cx="16" cy="26" r="9.2" fill="url(#${id}-shine)"/>` : ''}
            <path d="M16 20.4l1.55 3.15 3.48.5-2.52 2.45.6 3.45L16 28.2l-3.11 1.65.6-3.45-2.52-2.45 3.48-.5z" fill="${c.star}" stroke="${c.starStroke}" stroke-width="0.6" stroke-linejoin="round"/>
            ${c.glitter ? `
            <circle class="medal-sparkle" cx="11.5" cy="21" r="1.15" fill="${c.sparkle}" stroke="${c.rim}" stroke-width="0.35">
                <animate attributeName="opacity" values="0.15;1;0.15;0.15;1;0.15" dur="2.8s" repeatCount="indefinite"/>
            </circle>
            <circle class="medal-sparkle" cx="21" cy="24.5" r="0.95" fill="${c.sparkle}" stroke="${c.rim}" stroke-width="0.35">
                <animate attributeName="opacity" values="0.15;0.15;1;0.15;0.15;1;0.15" dur="3.2s" repeatCount="indefinite"/>
            </circle>
            <circle class="medal-sparkle" cx="15" cy="30.5" r="0.85" fill="${c.sparkle}" stroke="${c.rim}" stroke-width="0.35">
                <animate attributeName="opacity" values="1;0.15;0.15;1;0.15" dur="2.6s" repeatCount="indefinite"/>
            </circle>
            ` : ''}
        </svg>
    `;
}

function getLeaderboardRankBadge(idx) {
    if (idx === 0) {
        return `<div class="leaderboard-rank medal medal-gold" title="Gold" aria-label="Gold">${getMedalSvg('gold')}</div>`;
    }
    if (idx === 1) {
        return `<div class="leaderboard-rank medal medal-silver" title="Silver" aria-label="Silver">${getMedalSvg('silver')}</div>`;
    }
    if (idx === 2) {
        return `<div class="leaderboard-rank medal medal-bronze" title="Bronze" aria-label="Bronze">${getMedalSvg('bronze')}</div>`;
    }
    return `<div class="leaderboard-rank">${idx + 1}</div>`;
}

function renderLeaderboardRow(entry, idx, stats, nickNameMap, playerStatusMap, status, isTeam) {
    const s = stats[entry.id] || { wins: 0, scoreDiff: 0 };
    const diffStr = s.scoreDiff > 0 ? `+${s.scoreDiff}` : `${s.scoreDiff}`;
    const playerLabel = isTeam
        ? getTeamListDisplayName(entry, status, nickNameMap, true)
        : getPlayerDisplayName(entry, nickNameMap, true, playerStatusMap);
    const meta = isTeam
        ? `Games: ${s.played ?? entry.gamesPlayed ?? 0}`
        : `Games: ${s.played ?? entry.gamesPlayed} | ${getRelatedPlayersLabel(status)}: ${(entry.partnerIds || []).map(pid => getPlayerNickName(pid, nickNameMap)).filter(n => n).join(', ') || 'None'}`;
    return `
        <div class="leaderboard-row">
            ${getLeaderboardRankBadge(idx)}
            <div class="leaderboard-player">
                <div class="player-name">${playerLabel}</div>
                <div class="player-meta">${meta}</div>
            </div>
            <div class="leaderboard-stat">${s.wins} <span class="text-muted">wins</span></div>
            <div class="leaderboard-stat">${diffStr} <span class="text-muted">diff</span></div>
        </div>
    `;
}

// ── Knockouts (fixed partner doubles) ──

const KNOCKOUT_STAGE_LABELS = {
    SF1: 'Semi-final 1',
    SF2: 'Semi-final 2',
    EL: 'Eliminator',
    '3P': '3rd place',
    F: 'Final',
};

const KNOCKOUT_OPTIONS = [
    { format: 'FINAL', title: 'Finals', teams: 2, desc: noun => `The top 2 ${noun} play the final.` },
    { format: 'SEMIFINAL', title: 'Semi-finals', teams: 4, desc: () => 'The top 4 play semi-finals (1st v 4th, 2nd v 3rd). The winners play the final.' },
    { format: 'ELIMINATOR', title: 'Eliminator', teams: 3, desc: () => '2nd and 3rd play the eliminator. The winner plays 1st in the final.' },
];

/** Knockouts run for fixed partner doubles (teams) and singles (players). */
function supportsKnockouts(eventOrStatus) {
    return isFixedPartnerEvent(eventOrStatus) || isSinglesEvent(eventOrStatus);
}

function knockoutNoun(status, count = 2) {
    const singular = isSinglesEvent(status) ? 'player' : 'team';
    return count === 1 ? singular : `${singular}s`;
}

function isKnockoutActive(status) {
    return !!status?.knockout?.active;
}

/** Name of a knockout side: a team in fixed partner doubles, a player in singles. */
function knockoutTeamName(status, teamId, nickMap) {
    if (!teamId) return '';
    if (isSinglesEvent(status)) {
        const player = (status.players || []).find(p => p.id === teamId);
        return player ? getPlayerLabel(player, nickMap, true) : teamId.slice(0, 8);
    }
    const team = getEventTeams(status).find(t => t.id === teamId);
    return team ? formatTeamNames(team, status, nickMap, true) : teamId.slice(0, 8);
}

/** Placeholder for a team that is not known yet. */
function knockoutPendingLabel(ko, stage, slot) {
    if (stage === 'F' && ko.format === 'SEMIFINAL') return slot === 1 ? 'Winner of Semi-final 1' : 'Winner of Semi-final 2';
    if (stage === '3P') return slot === 1 ? 'Loser of Semi-final 1' : 'Loser of Semi-final 2';
    if (stage === 'F' && ko.format === 'ELIMINATOR') return 'Winner of Eliminator';
    return 'To be decided';
}

/** Matches that can go on court now, in the order the server allots them. */
function readyKnockoutMatches(status) {
    const ko = status.knockout;
    if (!ko?.active || ko.pending) return [];
    const order = (status.numCourts || 1) >= 2 ? ['SF1', 'SF2', 'EL', 'F', '3P'] : ['SF1', 'SF2', 'EL', '3P', 'F'];
    return (ko.matches || [])
        .filter(m => m.team1 && m.team2 && !m.gameId)
        .sort((a, b) => order.indexOf(a.stage) - order.indexOf(b.stage));
}

function renderKnockoutCard(status, { manage = false } = {}) {
    const ko = status.knockout;
    if (!ko?.active) return '';
    const nickMap = buildNickNameMap(status.players || []);
    const name = id => escapeHtml(knockoutTeamName(status, id, nickMap));
    const formatTitle = (KNOCKOUT_OPTIONS.find(o => o.format === ko.format)?.title || 'Knockouts')
        + (ko.format === 'SEMIFINAL' && ko.thirdPlace ? ' + 3rd place' : '');
    const seedOf = id => {
        const i = (ko.seeds || []).indexOf(id);
        return i >= 0 ? `<span class="ko-seed" title="League rank">${i + 1}</span>` : '';
    };

    const matchHtml = (ko.matches || []).map(m => {
        const state = m.completed ? 'is-done' : m.started ? 'is-live' : m.gameId ? 'is-allotted' : 'is-pending';
        const where = m.completed
            ? `Court ${m.courtId} · Done`
            : m.started
                ? `Court ${m.courtId} · In progress`
                : m.gameId
                    ? `Court ${m.courtId} · Allotted`
                    : (m.team1 && m.team2 ? 'Ready — waiting for a court' : 'Waiting for earlier match');
        const side = (slot) => {
            const teamId = slot === 1 ? m.team1 : m.team2;
            const score = m.scores && (m.started || m.completed) ? m.scores[slot - 1] : null;
            const won = m.winner && teamId === m.winner;
            const lost = m.loser && teamId === m.loser;
            return `
                <div class="ko-team${won ? ' is-winner' : ''}${lost ? ' is-loser' : ''}">
                    <span class="ko-team-name">${teamId ? `${seedOf(teamId)}${name(teamId)}` : `<span class="text-muted">${escapeHtml(knockoutPendingLabel(ko, m.stage, slot))}</span>`}</span>
                    ${score !== null && score !== undefined ? `<span class="ko-score">${score}</span>` : ''}
                </div>`;
        };
        return `
            <div class="ko-match ${state}">
                <div class="ko-match-head">
                    <span class="ko-stage">${escapeHtml(m.label)}</span>
                    <span class="ko-where">${where}</span>
                </div>
                ${side(1)}
                ${side(2)}
            </div>`;
    }).join('');

    const p = ko.placements || { third: [] };
    const podium = ko.complete ? `
        <div class="ko-podium">
            ${p.first ? `<div class="ko-place">${getMedalSvg('gold')}<span>${name(p.first)}</span></div>` : ''}
            ${p.second ? `<div class="ko-place">${getMedalSvg('silver')}<span>${name(p.second)}</span></div>` : ''}
            ${(p.third || []).map(t => `<div class="ko-place">${getMedalSvg('bronze')}<span>${name(t)}</span></div>`).join('')}
        </div>` : '';

    return `
        <div class="card ko-card">
            <div class="ko-card-head">
                <div class="card-title" style="font-size:16px;">Knockouts · ${escapeHtml(formatTitle)}</div>
                ${manage && ko.canCancel && !status.isEnded ? '<button type="button" class="btn btn-secondary btn-sm" id="cancel-knockouts-btn">Back to League</button>' : ''}
            </div>
            ${podium}
            ${ko.complete && manage && !status.isEnded ? '<div class="text-muted ko-note">Knockouts complete — end the event when you are ready.</div>' : ''}
            <div class="ko-bracket">${matchHtml}</div>
        </div>`;
}

function openKnockoutModal(eventId, status) {
    const ranked = status.knockout?.ranked || [];
    const nickMap = buildNickNameMap(status.players || []);
    const name = i => escapeHtml(knockoutTeamName(status, ranked[i], nickMap));
    const twoCourts = (status.numCourts || 1) >= 2;
    const inPlay = (status.courts || []).filter(c => c.game && c.game.started).map(c => c.courtId);
    const allotted = (status.courts || []).filter(c => c.game && !c.game.started).length;

    const preview = (format) => {
        if (format === 'FINAL') {
            return `<li><b>Final</b> · Court 1: ${name(0)} v ${name(1)}</li>`;
        }
        if (format === 'SEMIFINAL') {
            return `
                <li><b>Semi-final 1</b> · Court 1: ${name(0)} v ${name(3)}</li>
                <li><b>Semi-final 2</b> · ${twoCourts ? 'Court 2' : 'Court 1, after Semi-final 1'}: ${name(1)} v ${name(2)}</li>
                <li><b>Final</b>: the two winners</li>`;
        }
        return `
            <li><b>Eliminator</b> · Court 1: ${name(1)} v ${name(2)}</li>
            <li><b>Final</b>: ${name(0)} v the eliminator winner</li>`;
    };

    const optionsHtml = KNOCKOUT_OPTIONS.map(o => {
        const enough = ranked.length >= o.teams;
        return `
            <div class="ko-option${enough ? '' : ' is-disabled'}">
                <label class="ko-option-main">
                    <input type="radio" name="ko-format" value="${o.format}" ${enough ? '' : 'disabled'}>
                    <div class="ko-option-body">
                        <div class="ko-option-title">${o.title}</div>
                        <div class="text-muted">${o.desc(knockoutNoun(status))}</div>
                        ${enough
                            ? `<ul class="ko-preview">${preview(o.format)}</ul>`
                            : `<div class="text-muted">Needs ${o.teams} ranked ${knockoutNoun(status)} (${ranked.length} so far).</div>`}
                    </div>
                </label>
                ${o.format === 'SEMIFINAL' && enough ? `
                    <label class="ko-third-place">
                        <input type="checkbox" id="ko-third-place"> Also play a 3rd place match (semi-final losers${twoCourts ? ', on court 2 alongside the final' : ', before the final'})
                    </label>` : ''}
            </div>`;
    }).join('');

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Go Knockouts</div>
                <button class="modal-close">&times;</button>
            </div>
            <div class="ko-modal-body">
                <div class="text-muted">${isSinglesEvent(status) ? 'Players' : 'Teams'} are seeded by the current league standings. League games stop once knockouts start.</div>
                ${optionsHtml}
                ${inPlay.length
                    ? `<div class="manual-allot-error">Finish the game${inPlay.length > 1 ? 's' : ''} in progress on court ${inPlay.join(', ')} first.</div>`
                    : allotted ? `<div class="court-allot-warning">${allotted} allotted game${allotted > 1 ? 's have' : ' has'} not started and will be cancelled.</div>` : ''}
                <button type="button" class="btn btn-primary" id="confirm-knockouts" disabled>Start Knockouts</button>
                <button type="button" class="btn btn-secondary mt-1" id="cancel-knockouts-modal">Cancel</button>
            </div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector('.modal-close').addEventListener('click', close);
    overlay.querySelector('#cancel-knockouts-modal').addEventListener('click', close);
    closeOnBackdropClick(overlay, close);

    const confirmBtn = overlay.querySelector('#confirm-knockouts');
    const radios = overlay.querySelectorAll('input[name="ko-format"]');
    const syncSelection = () => {
        const checked = overlay.querySelector('input[name="ko-format"]:checked');
        confirmBtn.disabled = !checked || inPlay.length > 0;
        overlay.querySelectorAll('.ko-option').forEach(opt => opt.classList.toggle('is-selected', !!checked && opt.contains(checked)));
    };
    radios.forEach(radio => radio.addEventListener('change', syncSelection));
    // Ticking the 3rd place match implies semi-finals.
    overlay.querySelector('#ko-third-place')?.addEventListener('change', e => {
        if (!e.target.checked) return;
        const semi = overlay.querySelector('input[name="ko-format"][value="SEMIFINAL"]');
        if (semi) semi.checked = true;
        syncSelection();
    });

    confirmBtn.addEventListener('click', () => {
        const format = overlay.querySelector('input[name="ko-format"]:checked')?.value;
        if (!format) return;
        const thirdPlace = format === 'SEMIFINAL' && !!overlay.querySelector('#ko-third-place')?.checked;
        const title = KNOCKOUT_OPTIONS.find(o => o.format === format).title;
        close();
        showToast(`Starting ${title}…`);
        runEventMutation(eventId, {
            request: () => api(mutationUrl(`/events/${eventId}/knockout`), {
                method: 'POST',
                body: JSON.stringify({ format, thirdPlace }),
            }),
            onSuccess: res => {
                deadlockCourtErrors.clear();
                allotmentCourtWarnings.clear();
                const courts = (res.games || []).map(g => g.courtId).sort((a, b) => a - b);
                showToast(`${title} started — allotted on court ${courts.join(' and ')}`);
            },
            onError: err => showToast(err.message),
        });
    });
}

function renderLeaderboard(status, completedGames) {
    const fixed = isFixedPartnerEvent(status);
    const hasEntries = fixed ? getEventTeams(status).length > 0 : (status.players || []).length > 0;
    if (!hasEntries) {
        return `<div class="text-muted">No ${fixed ? 'teams' : 'players'} yet</div>`;
    }

    const { stats, sorted, isTeam } = computeLeaderboardStats(status, completedGames);
    if (!sorted.length) {
        return `<div class="text-muted">No ${fixed ? 'teams have' : 'players have'} played any games yet</div>`;
    }

    const nickNameMap = buildNickNameMap(status.players);
    const playerStatusMap = new Map(status.players.map(p => [p.id, p.status]));
    const top = sorted.slice(0, 3);
    const rest = sorted.slice(3);

    const topHtml = top.map((entry, idx) => renderLeaderboardRow(entry, idx, stats, nickNameMap, playerStatusMap, status, isTeam)).join('');
    const restHtml = rest.map((entry, idx) => renderLeaderboardRow(entry, idx + 3, stats, nickNameMap, playerStatusMap, status, isTeam)).join('');

    return `
        <div class="leaderboard">
            <div class="leaderboard-top">
                ${topHtml}
            </div>
            ${rest.length ? `
            <div class="leaderboard-rest">
                ${restHtml}
            </div>
            <button type="button" class="leaderboard-expand-btn" data-rest-count="${rest.length}" aria-expanded="false">
                Show all ${rest.length} more &#9662;
            </button>
            ` : ''}
        </div>
    `;
}

function escapeXml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function excelCell(value, type = 'String') {
    if (value === null || value === undefined || value === '') {
        return '<Cell/>';
    }
    return `<Cell><Data ss:Type="${type}">${escapeXml(value)}</Data></Cell>`;
}

function excelRow(cells) {
    return `<Row>${cells.join('')}</Row>`;
}

function resolvePlayerNamePlain(playerId, players) {
    const player = (players || []).find(p => p.id === playerId);
    return player?.name || playerId.slice(0, 8);
}

function buildKocLeaderBoardSheetRows(status) {
    const courts = status.numCourts || 3;
    const playerMap = new Map((status.players || []).map(p => [p.id, p]));
    const courtHeaders = Array.from({ length: courts }, (_, i) => excelCell(`Court ${i + 1} Wins`));
    const header = excelRow([
        excelCell('Rank'),
        excelCell('Player'),
        excelCell('Games'),
        excelCell('Crown Points'),
        ...courtHeaders,
        excelCell('Total Wins'),
    ]);
    const rows = (status.koc?.standings || []).filter(s => s.gamesPlayed > 0).map((s, idx) => excelRow([
        excelCell(idx + 1, 'Number'),
        excelCell(playerMap.get(s.playerId)?.name || s.playerId.slice(0, 8)),
        excelCell(s.gamesPlayed, 'Number'),
        excelCell(s.crownPoints, 'Number'),
        ...Array.from({ length: courts }, (_, i) => excelCell(s.courtWins?.[i + 1] || 0, 'Number')),
        excelCell(s.totalWins, 'Number'),
    ]));
    return [header, ...rows];
}

function buildLeaderBoardSheetRows(status, completedGames) {
    if (isKocEvent(status)) return buildKocLeaderBoardSheetRows(status);
    const players = status.players || [];
    const playerMap = new Map(players.map(p => [p.id, p]));
    const { stats, sorted, isTeam } = computeLeaderboardStats(status, completedGames);
    const header = excelRow([
        excelCell('Rank'),
        excelCell(isTeam ? 'Team' : 'Player'),
        excelCell('Games'),
        excelCell('Wins'),
        excelCell('Score Diff'),
        excelCell(isTeam ? 'Opponents Faced' : 'Partners'),
    ]);
    const rows = sorted.map((entry, idx) => {
        const s = stats[entry.id] || { wins: 0, scoreDiff: 0 };
        const label = isTeam
            ? formatTeamNames(entry, status, buildNickNameMap(players), false)
            : entry.name;
        const extra = isTeam
            ? String(s.wins)
            : ((entry.partnerIds || []).map(pid => playerMap.get(pid)?.name).filter(Boolean).join(', ') || 'None');
        return excelRow([
            excelCell(idx + 1, 'Number'),
            excelCell(label),
            excelCell(entry.gamesPlayed || 0, 'Number'),
            excelCell(s.wins, 'Number'),
            excelCell(s.scoreDiff, 'Number'),
            excelCell(extra),
        ]);
    });
    return [header, ...rows];
}

function buildGameStatsSheetRows(status, completedGames) {
    const players = status.players || [];
    const koc = isKocEvent(status);
    const header = excelRow([
        excelCell('Game #'),
        excelCell('Court'),
        excelCell('Team 1'),
        excelCell('Team 2'),
        excelCell(koc ? 'Winner' : 'Score'),
        excelCell('Start'),
        excelCell('End'),
        excelCell('Duration'),
    ]);
    const rows = (completedGames || []).map(g => {
        const team1 = (g.players?.team1 || []).map(id => resolvePlayerNamePlain(id, players)).join(', ');
        const team2 = (g.players?.team2 || []).map(id => resolvePlayerNamePlain(id, players)).join(', ');
        const score = koc
            ? (g.winnerTeam ? `Team ${g.winnerTeam} (round ${g.roundNumber || '?'})` : '')
            : g.forfeit === 'both'
                ? 'Forfeit — both absent (5-11 each)'
                : `${g.scores?.[0] || 0}-${g.scores?.[1] || 0}${g.forfeit ? ' (forfeit)' : ''}${g.knockoutStage ? ` (${KNOCKOUT_STAGE_LABELS[g.knockoutStage] || 'Knockout'})` : ''}`;
        const start = g.startedAt ? new Date(g.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        const end = g.completedAt ? new Date(g.completedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        const duration = (g.startedAt && g.completedAt)
            ? formatDuration(new Date(g.completedAt).getTime() - new Date(g.startedAt).getTime())
            : '';
        return excelRow([
            excelCell(g.gameNumber || '', 'Number'),
            excelCell(g.courtId || '', 'Number'),
            excelCell(team1),
            excelCell(team2),
            excelCell(score),
            excelCell(start),
            excelCell(end),
            excelCell(duration),
        ]);
    });
    return [header, ...rows];
}

function buildKocCourtCountSheetRows(event) {
    const { courts, players, counts } = computeKocCourtCounts(event);
    const courtIds = Array.from({ length: courts }, (_, i) => i + 1);
    const header = excelRow([
        excelCell('Player'),
        ...courtIds.map(c => excelCell(`Court ${c}`)),
        excelCell('Total'),
    ]);
    const rows = [...players].sort((a, b) => a.name.localeCompare(b.name)).map(p => {
        const row = counts.get(p.id);
        return excelRow([
            excelCell(p.name),
            ...courtIds.map(c => excelCell(row[c], 'Number')),
            excelCell(courtIds.reduce((sum, c) => sum + row[c], 0), 'Number'),
        ]);
    });
    return [header, ...rows];
}

function buildPlayedWithSheetRows(event) {
    const { playerIds, matrix, players, isTeamMatrix, labels: teamLabels } = computePlayedWithMatrix(event);
    const playerMap = new Map(players.map(p => [p.id, p]));

    const order = isTeamMatrix
        ? [...playerIds]
        : [...playerIds].sort((a, b) => {
            const nameA = playerMap.get(a)?.name || '';
            const nameB = playerMap.get(b)?.name || '';
            return nameA.localeCompare(nameB);
        });
    const indexMap = new Map(playerIds.map((id, i) => [id, i]));
    const labels = isTeamMatrix
        ? order.map(id => teamLabels[playerIds.indexOf(id)] || id.slice(0, 8))
        : order.map(id => playerMap.get(id)?.name || id.slice(0, 8));

    const header = excelRow([
        excelCell(''),
        ...labels.map(label => excelCell(label)),
    ]);
    const rows = order.map((rowId, i) => {
        const cells = [
            excelCell(labels[i]),
            ...order.map((colId) => {
                if (rowId === colId) return excelCell('-');
                const ri = indexMap.get(rowId);
                const ci = indexMap.get(colId);
                return excelCell(matrix[ri][ci], 'Number');
            }),
        ];
        return excelRow(cells);
    });
    return [header, ...rows];
}

/** YYYY-MM-DD for DUPR import (local calendar date). */
function formatDuprDate(raw) {
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

/**
 * DUPR score-sheet import format (doubles / SIDEOUT).
 * Columns match DUPR's SCORE_SHEET_DUPR_FORMAT CSV.
 */
function buildDuprSheetRows(event, status, completedGames) {
    const players = status.players || [];
    const playerMap = new Map(players.map(p => [p.id, p]));
    const eventName = event.name || status.eventName || '';
    const date =
        formatDuprDate(event.startedAt) ||
        formatDuprDate(status.startedAt) ||
        formatDuprDate(completedGames?.[0]?.completedAt) ||
        formatDuprDate(completedGames?.[0]?.startedAt);
    const location = 'goPlay, Chennai, India';
    const header = excelRow([
        excelCell('matchType'),
        excelCell('event'),
        excelCell('date'),
        excelCell('playerA1'),
        excelCell('playerA1DuprId'),
        excelCell('playerA1ExternalId'),
        excelCell('playerA2'),
        excelCell('playerA2DuprId'),
        excelCell('playerA2ExternalId'),
        excelCell('playerB1'),
        excelCell('playerB1DuprId'),
        excelCell('playerB1ExternalId'),
        excelCell('playerB2'),
        excelCell('playerB2DuprId'),
        excelCell('playerB2ExternalId'),
        excelCell('teamAGame1'),
        excelCell('teamBGame1'),
        excelCell('teamAGame2'),
        excelCell('teamBGame2'),
        excelCell('teamAGame3'),
        excelCell('teamBGame3'),
        excelCell('teamAGame4'),
        excelCell('teamBGame4'),
        excelCell('teamAGame5'),
        excelCell('teamBGame5'),
        excelCell('location'),
        excelCell('scoreType'),
    ]);

    const resolve = (playerId) => {
        const p = playerMap.get(playerId);
        return {
            name: p?.name || (playerId ? String(playerId).slice(0, 8) : ''),
            duprId: p?.duprId || '',
        };
    };

    const isSingles = isSinglesEvent(status);
    const matchType = isSingles ? 'S' : 'D';

    // Forfeits were never played, so they are not reported to DUPR.
    const rows = (completedGames || []).filter(g => !g.forfeit).map(g => {
        const team1 = g.players?.team1 || [];
        const team2 = g.players?.team2 || [];
        const a1 = resolve(team1[0]);
        const a2 = resolve(team1[1]);
        const b1 = resolve(team2[0]);
        const b2 = resolve(team2[1]);
        const scoreA = g.scores?.[0];
        const scoreB = g.scores?.[1];
        return excelRow([
            excelCell(matchType),
            excelCell(eventName),
            excelCell(date),
            excelCell(a1.name),
            excelCell(a1.duprId),
            excelCell(''),
            excelCell(isSingles ? '' : a2.name),
            excelCell(isSingles ? '' : a2.duprId),
            excelCell(''),
            excelCell(b1.name),
            excelCell(b1.duprId),
            excelCell(''),
            excelCell(isSingles ? '' : b2.name),
            excelCell(isSingles ? '' : b2.duprId),
            excelCell(''),
            excelCell(scoreA ?? '', scoreA != null ? 'Number' : 'String'),
            excelCell(scoreB ?? '', scoreB != null ? 'Number' : 'String'),
            excelCell(''),
            excelCell(''),
            excelCell(''),
            excelCell(''),
            excelCell(''),
            excelCell(''),
            excelCell(''),
            excelCell(''),
            excelCell(location),
            excelCell('SIDEOUT'),
        ]);
    });

    return [header, ...rows];
}

function buildExcelWorkbookXml(sheets) {
    const worksheets = sheets.map(sheet => `
 <Worksheet ss:Name="${escapeXml(sheet.name)}">
  <Table>
${sheet.rows.join('\n')}
  </Table>
 </Worksheet>`).join('');

    return `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:html="http://www.w3.org/TR/REC-html40">
${worksheets}
</Workbook>`;
}

function sanitizeFileName(name) {
    return String(name || 'event')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .trim()
        .replace(/\s+/g, '-')
        .slice(0, 80) || 'event';
}

function downloadEventExcel(event, status, completedGames) {
    const xml = buildExcelWorkbookXml([
        { name: 'Leader Board', rows: buildLeaderBoardSheetRows(status, completedGames) },
        { name: 'Game Stats', rows: buildGameStatsSheetRows(status, completedGames) },
        isKocEvent(status)
            ? { name: 'Games per Court', rows: buildKocCourtCountSheetRows(event) }
            : { name: 'Who Played with Who', rows: buildPlayedWithSheetRows(event) },
        // King of the Courts keeps no scores, so there is nothing to import into DUPR.
        ...(isKocEvent(status) ? [] : [{ name: 'DUPR Import', rows: buildDuprSheetRows(event, status, completedGames) }]),
    ]);

    const blob = new Blob([xml], { type: 'application/vnd.ms-excel' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sanitizeFileName(event.name)}-stats.xls`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Excel downloaded');
}

function bindEventDetailActions(eventId, event, status) {
    const container = document.getElementById('event-detail');
    if (!container) return;

    if (accessMode === 'viewer') {
        container.querySelectorAll('button, .btn, .icon-btn').forEach(btn => {
            if (btn.classList.contains('leaderboard-expand-btn')) return;
            btn.style.pointerEvents = 'none';
            btn.style.opacity = '0.5';
            btn.disabled = true;
        });

        // Still bind the read-only interactive controls for viewers
        bindCompletedGamesPlayerFilter(eventId);
        return;
    }

    const isModerator = accessMode === 'moderator';

    if (!status.isStarted) {
        const startBtn = document.getElementById('start-event-btn');
        if (startBtn) {
            startBtn.addEventListener('click', async () => {
                if (!confirmStrong('Type "Start Event" to confirm event start', 'Start Event')) return;
                const restore = setButtonLoading(startBtn, 'Starting...');
                const endFlight = beginActionFlight();
                try {
                    await api(`${API_BASE}/events/${eventId}/start`, { method: 'POST' });
                    showToast('Event started!');
                    loadEventDetail(eventId);
                } catch (err) {
                    restore();
                    showToast(err.message);
                } finally {
                    endFlight();
                }
            });
        }

        const addBtn = document.getElementById('add-players-btn');
        if (addBtn) {
            addBtn.addEventListener('click', () => {
                if (isFixedPartnerEvent(status)) {
                    openAddTeamsModal(eventId);
                } else {
                    const currentIds = status.players.map(p => p.id);
                    openAddPlayersModal(eventId, new Set(currentIds));
                }
            });
        }

        container.querySelectorAll('.unregister-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const playerId = btn.dataset.playerId;
                const confirmMsg = isFixedPartnerEvent(status)
                    ? 'Unregister this team from the event?'
                    : 'Unregister this player from the event?';
                if (!confirm(confirmMsg)) return;
                const restore = setButtonLoading(btn, 'Removing...');
                const endFlight = beginActionFlight();
                try {
                    await api(`${API_BASE}/events/${eventId}/players/${playerId}`, { method: 'DELETE' });
                    showToast('Player unregistered');
                    loadEventDetail(eventId);
                } catch (err) {
                    restore();
                    showToast(err.message);
                } finally {
                    endFlight();
                }
            });
        });
    } else {
        document.getElementById('go-knockouts-btn')?.addEventListener('click', () => {
            openKnockoutModal(eventId, status);
        });

        document.getElementById('cancel-knockouts-btn')?.addEventListener('click', () => {
            if (!confirm('Go back to the league? The knockout allotments are cancelled and league allotment resumes.')) return;
            showToast('Back to the league');
            runEventMutation(eventId, {
                request: () => api(mutationUrl(`/events/${eventId}/knockout`), { method: 'DELETE' }),
                onSuccess: () => {
                    deadlockCourtErrors.clear();
                    allotmentCourtWarnings.clear();
                },
                onError: err => showToast(err.message),
            });
        });

        if (!isModerator) {
            const endEventBtn = document.getElementById('end-event-btn');
            if (endEventBtn) {
                endEventBtn.addEventListener('click', async () => {
                    if (!confirmStrong('Type "End Event" to confirm event termination', 'End Event')) return;
                    const restore = setButtonLoading(endEventBtn, 'Ending...');
                    const endFlight = beginActionFlight();
                    try {
                        await api(`${API_BASE}/events/${eventId}/end`, { method: 'POST' });
                        showToast('Event ended');
                        loadEventDetail(eventId);
                    } catch (err) {
                        restore();
                        showToast(err.message);
                    } finally {
                        endFlight();
                    }
                });
            }
        }

        // Court actions go through runEventMutation: start / cancel / end render
        // instantly; auto-allot (players are chosen server-side) shows a pending
        // court until the response snapshot arrives. All run in click order.
        container.querySelectorAll('.allot-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const courtId = btn.dataset.courtId;
                runEventMutation(eventId, {
                    apply: draft => {
                        const court = findDraftCourt(draft, courtId);
                        if (court && !court.game) court.pendingAllot = true;
                    },
                    request: () => api(mutationUrl(`/events/${eventId}/courts/${courtId}/allot`), { method: 'POST' }),
                    onSuccess: res => {
                        if (res.status && res.status === 'WAITING' && res.message) {
                            deadlockCourtErrors.set(courtId, res.message);
                            allotmentCourtWarnings.delete(courtId);
                            showToast(`Court ${courtId}: ${res.message}`);
                            return;
                        }
                        deadlockCourtErrors.delete(courtId);
                        const warning = res.warning || res.allotmentWarning;
                        if (res.awaySides && res.awaySides.length) {
                            const awayNoun = isFixedPartnerEvent(status) ? 'team' : 'player';
                            showToast(`Court ${courtId} allotted — ${res.awaySides.length === 2 ? `both ${awayNoun}s are` : `a ${awayNoun} is`} away but needed now`, { warning: true });
                            if (warning) allotmentCourtWarnings.set(courtId, warning);
                            else allotmentCourtWarnings.delete(courtId);
                        } else if (warning) {
                            allotmentCourtWarnings.set(courtId, warning);
                            showToast(`Court ${courtId} allotted — ${warning}`, { warning: true });
                        } else {
                            allotmentCourtWarnings.delete(courtId);
                            showToast(`Court ${courtId} allotted`);
                        }
                    },
                    onError: err => {
                        deadlockCourtErrors.set(courtId, err.message);
                        if (err.message && err.message.includes('No valid partner/opponent combination found')) {
                            showToast(`Court ${courtId}: Cannot allot right now`);
                        } else {
                            showToast(err.message);
                        }
                    },
                });
            });
        });

        container.querySelectorAll('.manual-allot-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const courtId = btn.dataset.courtId;
                openManualAllotModal(eventId, courtId);
            });
        });

        const cancelAllotment = (courtId, doneMessage) => {
            showToast(doneMessage);
            runEventMutation(eventId, {
                apply: draft => freeDraftCourt(draft, courtId),
                request: () => api(mutationUrl(`/events/${eventId}/courts/${courtId}/allot`), { method: 'DELETE' }),
                onSuccess: () => {
                    deadlockCourtErrors.delete(courtId);
                    allotmentCourtWarnings.delete(courtId);
                },
                onError: err => showToast(`Court ${courtId}: ${err.message}`),
            });
        };

        container.querySelectorAll('.cancel-allot-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                cancelAllotment(btn.dataset.courtId, 'Allotment cancelled');
            });
        });

        container.querySelectorAll('.start-game-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const gameId = btn.dataset.gameId;
                showToast('Game started');
                runEventMutation(eventId, {
                    apply: draft => {
                        const court = (draft.courts || []).find(c => c.game && c.game.id === gameId);
                        if (court) court.game.started = true;
                        const game = (draft.games || []).find(g => g.id === gameId);
                        if (game) game.started = true;
                    },
                    request: () => api(mutationUrl(`/events/${eventId}/games/${gameId}/start`), { method: 'POST' }),
                    onError: err => showToast(err.message),
                });
            });
        });

        container.querySelectorAll('.mark-available-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const { courtId, gameId, side } = btn.dataset;
                showToast(`${isFixedPartnerEvent(status) ? 'Team' : 'Player'} marked available`);
                runEventMutation(eventId, {
                    apply: draft => {
                        const court = findDraftCourt(draft, courtId);
                        if (court?.game?.id === gameId) {
                            court.game.awaySides = (court.game.awaySides || []).filter(s => s !== side);
                            const sideIds = new Set((court.game[side] || []).map(p => p.id));
                            court.game.awayPlayerIds = (court.game.awayPlayerIds || []).filter(id => !sideIds.has(id));
                        }
                    },
                    request: () => api(mutationUrl(`/events/${eventId}/games/${gameId}/available`), {
                        method: 'POST',
                        body: JSON.stringify({ side })
                    }),
                    onError: err => showToast(`Court ${courtId}: ${err.message}`),
                });
            });
        });

        container.querySelectorAll('.forfeit-game-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const { courtId, gameId, absent, rotating } = btn.dataset;
                const noun = isSinglesEvent(status) ? 'player' : 'team';
                const message = rotating
                    ? 'Forfeit for the late player? The match is cancelled, the late player loses one of their games and sits out the next 2 allotments. The others go back to waiting.'
                    : absent === 'both'
                        ? `Both ${noun}s are away. Record a forfeit? Both ${noun}s lose 5–11 and will not be paired again.`
                        : `Record a forfeit? The ${noun} that is here wins 11–5, the away ${noun} loses and they will not be paired again.`;
                if (!confirm(message)) return;
                showToast(`Court ${courtId}: ${rotating ? 'Match cancelled — late player forfeits a game' : absent === 'both' ? `Both ${noun}s forfeited` : 'Forfeit recorded'}`);
                runEventMutation(eventId, {
                    request: () => api(mutationUrl(`/events/${eventId}/games/${gameId}/forfeit`), {
                        method: 'POST',
                        body: JSON.stringify({ absent })
                    }),
                    onSuccess: () => {
                        deadlockCourtErrors.delete(courtId);
                        allotmentCourtWarnings.delete(courtId);
                    },
                    onError: err => showToast(`Court ${courtId}: ${err.message}`),
                });
            });
        });

        container.querySelectorAll('.end-game-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const gameId = btn.dataset.gameId;
                const card = document.querySelector(`.court-game-card[data-game-id="${gameId}"]`);
                const courtId = card?.dataset.courtId;
                const inputs = card.querySelectorAll('.score-input');
                let score1 = parseInt(inputs[0].value) || 0;
                let score2 = parseInt(inputs[1].value) || 0;
                if (score1 === 0 && score2 === 0) {
                    [score1, score2] = randomValidScore();
                }
                // Same rule the server enforces; reject here rather than free the court and snap back.
                if (!isValidGameScoreClient(score1, score2)) {
                    showToast('Invalid score: one team must reach 11 and win by 2 (11-10 golden point is allowed)');
                    return;
                }
                showToast('Game ended!');
                runEventMutation(eventId, {
                    apply: draft => {
                        freeDraftCourt(draft, courtId, { endedScores: [score1, score2] });
                        // The server allots the next knockout match itself; don't offer it meanwhile.
                        if (draft.knockout?.active) draft.knockout.pending = true;
                    },
                    request: () => api(mutationUrl(`/events/${eventId}/games/${gameId}/end`), {
                        method: 'POST',
                        body: JSON.stringify({ score_team1: score1, score_team2: score2 })
                    }),
                    onSuccess: res => {
                        localGameScores.delete(gameId);
                        for (const g of (res?.newGames || [])) {
                            deadlockCourtErrors.delete(String(g.courtId));
                            showToast(`${KNOCKOUT_STAGE_LABELS[g.knockoutStage] || 'Next match'} allotted on court ${g.courtId}`);
                        }
                    },
                    onError: err => showToast(`Court ${courtId}: ${err.message}`),
                });
            });
        });

        container.querySelectorAll('.cancel-game-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const gameId = btn.dataset.gameId;
                const card = document.querySelector(`.court-game-card[data-game-id="${gameId}"]`);
                const courtId = card ? card.dataset.courtId : null;
                if (!courtId) {
                    showToast('Cannot determine court for this game');
                    return;
                }
                // Strong warning: require user to type "Cancel Game" to confirm
                const confirmed = prompt('Type "Cancel Game" to confirm cancellation of this game. This will return all players to waiting status.');
                if (confirmed !== 'Cancel Game') {
                    showToast('Cancellation aborted');
                    return;
                }
                cancelAllotment(courtId, 'Game cancelled');
            });
        });

        container.querySelectorAll('.court-scores').forEach(el => {
            bindScoreEditor(el, eventId, { autoSaveOnBlur: false });
        });
        bindCourtScoreExpand(container, eventId);

        container.querySelectorAll('.status-action-btn').forEach(btn => bindStatusActionButton(btn, eventId));
    }

    container.querySelectorAll('.game-score-edit').forEach(el => {
        bindScoreEditor(el, eventId, { autoSaveOnBlur: false });
    });

    container.querySelectorAll('.edit-score-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const gameId = btn.dataset.gameId;
            editingCompletedScoreGameId = gameId;
            const card = container.querySelector(`.completed-game-card[data-game-id="${gameId}"]`);
            const display = card?.querySelector('.game-score')?.textContent || '0-0';
            const [t1, t2] = display.split('-').map(v => parseInt(v, 10) || 0);
            setGameLocalScore(gameId, t1, t2);
            container.querySelectorAll(`.game-score-row[data-game-id="${gameId}"]`).forEach(el => el.classList.add('hidden'));
            container.querySelectorAll(`.game-score-edit[data-game-id="${gameId}"]`).forEach(el => el.classList.remove('hidden'));
            card?.classList.add('is-editing-score');
            const discardBtn = container.querySelector(`.game-score-edit[data-game-id="${gameId}"] .score-icon-discard`);
            try { discardBtn?.focus(); } catch {}
        });
    });

    container.querySelectorAll('.save-score-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const gameId = btn.dataset.gameId;
            const editRow = container.querySelector(`.game-score-edit[data-game-id="${gameId}"]`);
            const { score1, score2 } = readScorePairFromEditor(editRow, gameId);
            localGameScores.delete(gameId);
            editingCompletedScoreGameId = null;
            showToast('Score updated');
            runEventMutation(eventId, {
                apply: draft => {
                    (draft.gameHistory || []).forEach(g => { if (g.id === gameId) g.scores = [score1, score2]; });
                },
                request: () => api(mutationUrl(`/events/${eventId}/games/${gameId}/score`), {
                    method: 'POST',
                    body: JSON.stringify({ score_team1: score1, score_team2: score2 })
                }),
                onError: err => showToast(`Score not saved: ${err.message}`),
            });
        });
    });

    container.querySelectorAll('.cancel-score-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const gameId = btn.dataset.gameId;
            localGameScores.delete(gameId);
            editingCompletedScoreGameId = null;
            // Just closes the editor: re-render locally, no network needed.
            if (mutationBase.eventId === eventId && mutationBase.status) {
                rerenderFromMutationModel(eventId);
            } else {
                loadEventDetail(eventId);
            }
        });
    });

    bindCompletedGamesPlayerFilter(eventId);
}

async function scheduleGame(eventId) {
    try {
        const result = await api(`${API_BASE}/events/${eventId}/schedule`, { method: 'POST' });
        if (result.status === 'WAITING' && result.message) {
            showToast(result.message);
        } else if (result.id || result.game) {
            if (result.warning) {
                showToast(`Game scheduled — ${result.warning}`, { warning: true });
            } else {
                showToast('Game scheduled!');
            }
            loadEventDetail(eventId);
        } else if (result.message) {
            showToast(result.message);
        } else {
            showToast('Unexpected response');
        }
    } catch (err) {
        showToast(err.message);
    }
}

function openAddPlayersModal(eventId, selectedIds) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Add Players ${selectedIds.size > 0 ? `(${selectedIds.size} added)` : ''}</div>
                <button class="modal-close">&times;</button>
            </div>
            <div class="form-group">
                <label>Search / Add New</label>
                <div style="display:flex;gap:8px;align-items:center;">
                    <input type="text" id="player-search" placeholder="Type name or DUPR ID..." autocomplete="off" style="flex:1">
                    <button type="button" id="create-player-inline-btn" class="btn btn-secondary btn-sm" title="Create new player" style="display:none;flex-shrink:0;font-size:1.2rem;line-height:1;padding:4px 10px;">+</button>
                </div>
            </div>
            <div id="available-players-list">Loading...</div>
            <button type="button" class="btn btn-primary mt-2" id="confirm-add-players">Add Selected</button>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());

    let allPlayers = [];
    let selected = new Set(selectedIds);
    let searchQuery = '';
    // Signed-up players matching the search, fetched from the server (not in allPlayers).
    let accountMatches = [];
    let accountQuery = ''; // the search accountMatches answer
    const runAccountLookup = createAccountLookup((results, q) => {
        accountMatches = results;
        accountQuery = q;
        renderPlayerCheckboxes();
    });

    api(`${API_BASE}/players/all`).then(players => {
        allPlayers = players;
        renderPlayerCheckboxes();
    });

    // Keep a picked signed-up player in allPlayers so it stays listed under "Selected".
    function rememberAccountPick(id) {
        const match = accountMatches.find(p => p.id === id);
        if (match && !allPlayers.some(p => p.id === id)) allPlayers.push(match);
    }

    function bindCheckboxes(container) {
        container.querySelectorAll('input[type="checkbox"]').forEach(cb => {
            cb.addEventListener('change', (e) => {
                if (e.target.checked) {
                    selected.add(e.target.value);
                    rememberAccountPick(e.target.value);
                } else {
                    selected.delete(e.target.value);
                }
            });
        });
    }

    function playerRowHtml(p) {
        return `
            <label class="player-checkbox-row">
                <input type="checkbox" value="${p.id}" ${selected.has(p.id) ? 'checked' : ''}>
                <span>${p.account ? accountPlayerLabelHtml(p) : escapeHtml(withDuprId(p.name, p))}</span>
            </label>`;
    }

    const MIN_SEARCH_CHARS = 3;
    const MAX_SEARCH_RESULTS = 30;

    // Lower score = closer match; null = no match.
    function playerMatchScore(player, query) {
        const q = query.toLowerCase();
        const name = player.name.trim().toLowerCase();
        const dupr = player.duprId ? String(player.duprId).trim().toLowerCase() : '';
        if (name === q || (dupr && dupr === q)) return 0;
        if (name.startsWith(q)) return 1;
        if (dupr && dupr.startsWith(q)) return 2;
        if (name.split(/\s+/).some(w => w.startsWith(q))) return 3;
        if (name.includes(q)) return 4;
        if (dupr && dupr.includes(q)) return 5;
        return null;
    }

    // Short queries don't filter the full roster; they show only what's been picked so far.
    function getVisiblePlayers(query) {
        if (query.length < MIN_SEARCH_CHARS) {
            return allPlayers
                .filter(p => selected.has(p.id) && !selectedIds.has(p.id))
                .sort((a, b) => a.name.localeCompare(b.name));
        }
        return allPlayers
            .map(p => ({ p, score: playerMatchScore(p, query) }))
            .filter(x => x.score !== null)
            .sort((a, b) => a.score - b.score || a.p.name.localeCompare(b.p.name))
            .slice(0, MAX_SEARCH_RESULTS)
            .map(x => x.p);
    }

    // A signed-up player is preferred: they are the real person, not an organiser's copy.
    function findExactPlayerMatch(query) {
        const q = query.trim().toLowerCase();
        if (!q) return null;
        const accountHit = accountQuery === query.trim() ? accountMatches.find(p => isExactAccountMatch(p, query)) : null;
        return accountHit || allPlayers.find(p =>
            p.name.trim().toLowerCase() === q ||
            (p.duprId && String(p.duprId).trim().toLowerCase() === q)
        ) || null;
    }

    // Offer "create new" whenever the typed text isn't exactly an existing player,
    // even if it partly matches one (e.g. "Ramesh" vs "Ramesh Ganesan").
    function canCreateFromQuery(query) {
        return !!query && !findExactPlayerMatch(query);
    }

    function updateCreateBtn() {
        const btn = document.getElementById('create-player-inline-btn');
        if (btn) btn.style.display = canCreateFromQuery(searchQuery) ? '' : 'none';
    }

    function createNewRowHtml() {
        if (!canCreateFromQuery(searchQuery)) return '';
        return `<button type="button" class="player-create-row" id="create-player-row-btn">
                <span class="player-create-plus" aria-hidden="true">+</span>
                <span>Add <strong>${escapeHtml(searchQuery)}</strong> as a new player</span>
            </button>`;
    }

    function bindCreateRow(container) {
        container.querySelector('#create-player-row-btn')?.addEventListener('click', openCreatePlayerDialog);
    }

    function renderPlayerCheckboxes() {
        const container = document.getElementById('available-players-list');
        if (searchQuery.length < MIN_SEARCH_CHARS) {
            const filtered = getVisiblePlayers(searchQuery);
            const hint = allPlayers.length
                ? `<div class="text-muted">Type at least ${MIN_SEARCH_CHARS} letters of a name, DUPR ID, phone or email to search.</div>`
                : '<div class="text-muted">Search by name, DUPR ID, phone or email to find players who signed up, or type a name and press Enter or tap <strong>+</strong> to create one.</div>';
            const pickedHtml = filtered.length
                ? `<div class="text-muted mt-2">Selected:</div>` + filtered.map(playerRowHtml).join('')
                : '';
            container.innerHTML = hint + createNewRowHtml() + pickedHtml;
            bindCheckboxes(container);
            bindCreateRow(container);
            updateCreateBtn();
            return;
        }
        const accountIds = new Set(accountMatches.map(p => p.id));
        const filtered = getVisiblePlayers(searchQuery).filter(p => !accountIds.has(p.id));
        if (!filtered.length && !accountMatches.length) {
            container.innerHTML = `<div class="text-muted">No matching players.</div>${createNewRowHtml()}`;
            bindCreateRow(container);
            updateCreateBtn();
            return;
        }
        const accountHtml = accountMatches.length
            ? `<div class="player-list-section-label">Signed-up players</div>` + accountMatches.map(playerRowHtml).join('')
            : '';
        const ownHtml = filtered.length
            ? (accountMatches.length ? `<div class="player-list-section-label">Your players</div>` : '') + filtered.map(playerRowHtml).join('')
            : '';
        container.innerHTML = createNewRowHtml() + accountHtml + ownHtml;
        bindCheckboxes(container);
        bindCreateRow(container);
        updateCreateBtn();
    }

    // Opens the create-player sub-dialog, pre-filling name with the current search query.
    function openCreatePlayerDialog() {
        const prefill = searchQuery;
        const dlg = document.createElement('div');
        dlg.className = 'modal-overlay active';
        dlg.style.zIndex = '1100';
        dlg.innerHTML = `
            <div class="modal">
                <div class="modal-header">
                    <div class="modal-title">Create New Player</div>
                    <button class="modal-close">&times;</button>
                </div>
                <form id="inline-create-player-form">
                    <div class="form-group">
                        <label>Player Name</label>
                        <input type="text" name="name" required placeholder="Enter player name" value="${escapeHtml(prefill)}">
                    </div>
                    <div class="form-group">
                        <label>DUPR ID <span class="text-muted">(optional)</span></label>
                        <input type="text" name="duprId" placeholder="e.g. 1234567890" autocomplete="off">
                    </div>
                    <div class="form-group">
                        <label>Phone <span class="text-muted">(optional, private)</span></label>
                        <input type="tel" name="phone" placeholder="Helps match them if they sign up later" autocomplete="off">
                    </div>
                    <p id="inline-create-player-error" class="auth-error hidden"></p>
                    <button type="submit" class="btn btn-primary">Create &amp; Select</button>
                </form>
            </div>
        `;
        document.body.appendChild(dlg);
        dlg.querySelector('.modal-close').addEventListener('click', () => dlg.remove());
        closeOnBackdropClick(dlg, () => dlg.remove());
        // Focus the name field at end of pre-filled text
        const nameInput = dlg.querySelector('input[name="name"]');
        nameInput.focus();
        nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length);

        const errorEl = dlg.querySelector('#inline-create-player-error');
        dlg.querySelector('#inline-create-player-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            errorEl.classList.add('hidden');
            const fd = new FormData(e.target);
            const name = String(fd.get('name') || '').trim();
            const duprId = String(fd.get('duprId') || '').trim();
            const phone = String(fd.get('phone') || '').trim();
            if (!name) return;
            try {
                const player = await api(`${API_BASE}/players`, {
                    method: 'POST',
                    body: JSON.stringify({ name, ...(duprId ? { duprId } : {}), ...(phone ? { phone } : {}) })
                });
                allPlayers.push(player);
                selected.add(player.id);
                // Clear search so the new player is visible in the list
                const searchInput = document.getElementById('player-search');
                if (searchInput) { searchInput.value = ''; }
                searchQuery = '';
                renderPlayerCheckboxes();
                dlg.remove();
                showToast(`Player "${escapeHtml(player.name)}" created and selected`);
            } catch (err) {
                // If already exists globally, just select it
                const fallback = allPlayers.find(p => p.name.trim().toLowerCase() === name.toLowerCase());
                if (fallback) {
                    selected.add(fallback.id);
                    const searchInput = document.getElementById('player-search');
                    if (searchInput) { searchInput.value = ''; }
                    searchQuery = '';
                    renderPlayerCheckboxes();
                    dlg.remove();
                    showToast(`Selected existing player "${escapeHtml(fallback.name)}"`);
                } else {
                    errorEl.textContent = err.message;
                    errorEl.classList.remove('hidden');
                }
            }
        });
    }

    const searchInput = document.getElementById('player-search');
    searchInput.addEventListener('input', () => {
        searchQuery = searchInput.value.trim();
        renderPlayerCheckboxes();
        runAccountLookup(searchQuery);
    });

    searchInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const query = searchInput.value.trim();
        if (!query) return;

        // If there's an exact match, just select it
        const existing = findExactPlayerMatch(query);
        if (existing) {
            selected.add(existing.id);
            rememberAccountPick(existing.id);
            searchInput.value = '';
            searchQuery = '';
            renderPlayerCheckboxes();
            showToast(`Selected ${withDuprId(existing.name, existing)}`);
            return;
        }

        // No match — open the create dialog
        openCreatePlayerDialog();
    });

    document.getElementById('create-player-inline-btn').addEventListener('click', () => {
        openCreatePlayerDialog();
    });

    document.getElementById('confirm-add-players').addEventListener('click', async () => {
        const toAdd = Array.from(selected).filter(id => !selectedIds.has(id));
        if (!toAdd.length) {
            showToast('No new players selected');
            return;
        }
        try {
            await Promise.all(toAdd.map(playerId => api(`${API_BASE}/events/${eventId}/players`, {
                method: 'POST',
                body: JSON.stringify({ player_id: playerId })
            })));
            overlay.remove();
            showToast('Players added!');
            loadEventDetail(eventId);
        } catch (err) {
            showToast(err.message);
        }
    });
}

function openAddTeamsModal(eventId) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Add Team</div>
                <button class="modal-close">&times;</button>
            </div>
            <p class="team-pair-hint">Search once, then tap two players to form a pair.</p>
            <div class="team-pair-preview" id="team-pair-preview"></div>
            <div class="form-group">
                <label>Find a player</label>
                <div style="display:flex;gap:8px;align-items:center;">
                    <input type="text" id="team-player-search" placeholder="Search name or DUPR ID" autocomplete="off" style="flex:1">
                    <button type="button" id="team-player-create-btn" class="btn btn-secondary btn-sm" title="Create new player" style="display:none;flex-shrink:0;font-size:1.2rem;line-height:1;padding:4px 10px;">+</button>
                </div>
            </div>
            <div id="team-player-list" class="team-player-picker-list team-player-picker-list--single text-muted">Loading players...</div>
            <button type="button" class="btn btn-primary mt-2" id="confirm-add-team" disabled>Add Team</button>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());

    let allPlayers = [];
    const registeredIds = new Set();
    const picks = [null, null];
    const searchInput = overlay.querySelector('#team-player-search');
    const createBtn = overlay.querySelector('#team-player-create-btn');
    const listEl = overlay.querySelector('#team-player-list');
    const previewEl = overlay.querySelector('#team-pair-preview');
    const confirmBtn = overlay.querySelector('#confirm-add-team');
    // Signed-up players matching the search, fetched from the server (not in allPlayers).
    let accountMatches = [];
    let accountQuery = ''; // the search accountMatches answer
    const runAccountLookup = createAccountLookup((results, q) => {
        accountMatches = results;
        accountQuery = q;
        renderPlayerList();
    });

    function playerMatchesQuery(player, query) {
        if (!query) return true;
        const q = query.toLowerCase();
        return player.name.toLowerCase().includes(q) || (player.duprId && String(player.duprId).toLowerCase().includes(q));
    }

    // A signed-up player is preferred: they are the real person, not an organiser's copy.
    function findExactPlayerMatch(query) {
        const q = query.trim().toLowerCase();
        if (!q) return null;
        const accountHit = accountQuery === query.trim() ? accountMatches.find(p => isExactAccountMatch(p, query)) : null;
        return accountHit || allPlayers.find(p =>
            p.name.trim().toLowerCase() === q ||
            (p.duprId && String(p.duprId).trim().toLowerCase() === q)
        ) || null;
    }

    function selectedIds() {
        return new Set(picks.filter(Boolean).map(p => p.id));
    }

    function renderSlots() {
        previewEl.innerHTML = [0, 1].map(i => {
            const player = picks[i];
            if (!player) {
                return `
                    <button type="button" class="team-pair-slot" data-slot="${i}">
                        <div class="team-pair-slot-label">Player ${i + 1}</div>
                        <div class="team-pair-slot-name text-muted">Waiting…</div>
                    </button>`;
            }
            return `
                <div class="team-pair-slot is-filled">
                    <div class="team-pair-slot-label">Player ${i + 1}</div>
                    <div class="team-pair-slot-name">${escapeHtml(withDuprId(player.name, player))}</div>
                    <button type="button" class="team-pair-slot-clear" data-clear-slot="${i}" aria-label="Remove player ${i + 1}">&times;</button>
                </div>`;
        }).join('<div class="team-pair-amp" aria-hidden="true">&amp;</div>');
        previewEl.querySelectorAll('[data-clear-slot]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                picks[Number(btn.dataset.clearSlot)] = null;
                renderAll();
                searchInput.focus();
            });
        });
        previewEl.querySelectorAll('.team-pair-slot[data-slot]').forEach(btn => {
            btn.addEventListener('click', () => searchInput.focus());
        });
        confirmBtn.disabled = !(picks[0] && picks[1]);
    }

    function renderPlayerList() {
        const query = searchInput.value.trim();
        const taken = selectedIds();
        const accounts = query.length >= ACCOUNT_LOOKUP_MIN_CHARS
            ? accountMatches.filter(p => !registeredIds.has(p.id) && !taken.has(p.id))
            : [];
        const available = allPlayers
            .filter(p => !registeredIds.has(p.id) && !taken.has(p.id) && playerMatchesQuery(p, query))
            .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));

        // Offer "create new" whenever the text isn't exactly an existing player, even on partial matches.
        const canCreate = !!query && !findExactPlayerMatch(query);
        createBtn.style.display = canCreate ? '' : 'none';
        const createRow = canCreate
            ? `<button type="button" class="player-create-row" id="team-create-row-btn">
                    <span class="player-create-plus" aria-hidden="true">+</span>
                    <span>Add <strong>${escapeHtml(query)}</strong> as a new player</span>
                </button>`
            : '';

        if (!allPlayers.length && !query) {
            listEl.innerHTML = '<div class="team-player-empty">Search by name, DUPR ID, phone or email to find players who signed up, or type a name and press Enter or tap <strong>+</strong> to create one.</div>';
            return;
        }
        if (!available.length && !accounts.length) {
            const emptyMsg = query
                ? 'No matching players. Press Enter or tap <strong>+</strong> to create a new one.'
                : (taken.size === 2
                    ? 'Pair is full. Remove a player above to change it.'
                    : 'No available players. Everyone is already on a team.');
            listEl.innerHTML = `<div class="team-player-empty">${emptyMsg}</div>${createRow}`;
            listEl.querySelector('#team-create-row-btn')?.addEventListener('click', openCreatePlayerDialog);
            return;
        }

        const option = p =>
            `<button type="button" class="team-player-option" data-player-id="${p.id}">${p.account ? accountPlayerLabelHtml(p) : escapeHtml(withDuprId(p.name, p))}</button>`;
        const accountHtml = accounts.length
            ? `<div class="player-list-section-label">Signed-up players</div>` + accounts.map(option).join('')
            : '';
        const ownHtml = available.length
            ? (accounts.length ? `<div class="player-list-section-label">Your players</div>` : '') + available.map(option).join('')
            : '';
        listEl.innerHTML = createRow + accountHtml + ownHtml;
        listEl.querySelectorAll('.team-player-option').forEach(btn => {
            btn.addEventListener('click', () => {
                const id = btn.dataset.playerId;
                selectPlayer(accounts.find(p => p.id === id) || allPlayers.find(p => p.id === id));
            });
        });
        listEl.querySelector('#team-create-row-btn')?.addEventListener('click', openCreatePlayerDialog);
    }

    function renderAll() {
        renderSlots();
        renderPlayerList();
    }

    function selectPlayer(player) {
        if (!player || registeredIds.has(player.id) || selectedIds().has(player.id)) return;
        const emptyIndex = picks.findIndex(p => !p);
        if (emptyIndex === -1) {
            showToast('Remove a player from the pair first');
            return;
        }
        picks[emptyIndex] = player;
        searchInput.value = '';
        renderAll();
    }

    function openCreatePlayerDialog() {
        const prefill = searchInput.value.trim();
        const dlg = document.createElement('div');
        dlg.className = 'modal-overlay active';
        dlg.style.zIndex = '1100';
        dlg.innerHTML = `
            <div class="modal">
                <div class="modal-header">
                    <div class="modal-title">Create New Player</div>
                    <button class="modal-close">&times;</button>
                </div>
                <form id="team-create-player-form">
                    <div class="form-group">
                        <label>Player Name</label>
                        <input type="text" name="name" required placeholder="Enter player name" value="${escapeHtml(prefill)}">
                    </div>
                    <div class="form-group">
                        <label>DUPR ID <span class="text-muted">(optional)</span></label>
                        <input type="text" name="duprId" placeholder="e.g. 1234567890" autocomplete="off">
                    </div>
                    <div class="form-group">
                        <label>Phone <span class="text-muted">(optional, private)</span></label>
                        <input type="tel" name="phone" placeholder="Helps match them if they sign up later" autocomplete="off">
                    </div>
                    <p id="team-create-player-error" class="auth-error hidden"></p>
                    <button type="submit" class="btn btn-primary">Create &amp; Add to Pair</button>
                </form>
            </div>
        `;
        document.body.appendChild(dlg);
        dlg.querySelector('.modal-close').addEventListener('click', () => dlg.remove());
        closeOnBackdropClick(dlg, () => dlg.remove());
        const nameInput = dlg.querySelector('input[name="name"]');
        nameInput.focus();
        nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length);
        const errorEl = dlg.querySelector('#team-create-player-error');
        dlg.querySelector('#team-create-player-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            errorEl.classList.add('hidden');
            const fd = new FormData(e.target);
            const name = String(fd.get('name') || '').trim();
            const duprId = String(fd.get('duprId') || '').trim();
            const phone = String(fd.get('phone') || '').trim();
            if (!name) return;
            try {
                const player = await api(`${API_BASE}/players`, {
                    method: 'POST',
                    body: JSON.stringify({ name, ...(duprId ? { duprId } : {}), ...(phone ? { phone } : {}) })
                });
                allPlayers.push(player);
                selectPlayer(player);
                dlg.remove();
                showToast(`Created and added ${player.name}`);
            } catch (err) {
                const fallback = allPlayers.find(p => p.name.trim().toLowerCase() === name.toLowerCase());
                if (fallback) {
                    selectPlayer(fallback);
                    dlg.remove();
                    showToast(`Selected existing player "${fallback.name}"`);
                } else {
                    errorEl.textContent = err.message;
                    errorEl.classList.remove('hidden');
                }
            }
        });
    }

    Promise.all([
        api(`${API_BASE}/players/all`),
        api(`${API_BASE}/events/${eventId}/status`),
    ]).then(([players, status]) => {
        allPlayers = players;
        (status.players || []).forEach(p => registeredIds.add(p.id));
        renderAll();
    }).catch(err => {
        listEl.innerHTML = `<div class="team-player-empty text-danger">${escapeHtml(err.message)}</div>`;
    });

    searchInput.addEventListener('input', () => {
        renderPlayerList();
        runAccountLookup(searchInput.value);
    });
    searchInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const query = searchInput.value.trim();
        if (!query) return;
        const existing = findExactPlayerMatch(query);
        if (existing && !registeredIds.has(existing.id) && !selectedIds().has(existing.id)) {
            selectPlayer(existing);
            return;
        }
        if (existing && registeredIds.has(existing.id)) {
            showToast(`${existing.name} is already on a team`);
            return;
        }
        openCreatePlayerDialog();
    });
    createBtn.addEventListener('click', openCreatePlayerDialog);

    confirmBtn.addEventListener('click', async () => {
        if (!picks[0] || !picks[1]) {
            showToast('Select both players for the team');
            return;
        }
        try {
            await api(`${API_BASE}/events/${eventId}/teams`, {
                method: 'POST',
                body: JSON.stringify({
                    player1_id: picks[0].id,
                    player2_id: picks[1].id,
                }),
            });
            overlay.remove();
            showToast('Team added!');
            loadEventDetail(eventId);
        } catch (err) {
            showToast(err.message);
        }
    });
}

let playersDirectory = [];
let playersDirectorySearch = '';
let playersDirectorySort = 'name';

function playerDirectoryMatchesQuery(player, query) {
    if (!query) return true;
    const q = query.toLowerCase();
    if ((player.name || '').toLowerCase().includes(q)) return true;
    if (player.duprId && String(player.duprId).toLowerCase().includes(q)) return true;
    return false;
}

function comparePlayersForDirectory(a, b, sortKey) {
    const nameCmp = (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
    if (sortKey === 'duprId') {
        const da = String(a.duprId || '').trim();
        const db = String(b.duprId || '').trim();
        if (!da && !db) return nameCmp;
        if (!da) return 1;
        if (!db) return -1;
        const duprCmp = da.localeCompare(db, undefined, { numeric: true, sensitivity: 'base' });
        return duprCmp !== 0 ? duprCmp : nameCmp;
    }
    if (nameCmp !== 0) return nameCmp;
    return String(a.duprId || '').localeCompare(String(b.duprId || ''), undefined, { numeric: true, sensitivity: 'base' });
}

function renderPlayers() {
    app.innerHTML = `
        <div class="flex justify-between items-center mb-2">
            <h2 class="card-title">Players</h2>
            <div class="header-actions">
                <button class="btn btn-primary btn-sm" id="create-player-btn">+ New</button>
                ${isLoggedIn() ? '<button class="btn btn-secondary btn-sm" id="logout-btn">Logout</button>' : ''}
            </div>
        </div>
        <div class="players-toolbar">
            <input type="search" id="players-search" class="players-search-input" placeholder="Search name or DUPR ID" value="${escapeHtml(playersDirectorySearch)}" autocomplete="off">
            <select id="players-sort" class="players-sort-select" aria-label="Sort players">
                <option value="name"${playersDirectorySort === 'name' ? ' selected' : ''}>Sort: Name</option>
                <option value="duprId"${playersDirectorySort === 'duprId' ? ' selected' : ''}>Sort: DUPR ID</option>
            </select>
        </div>
        <div id="players-list">Loading...</div>
    `;
    document.getElementById('create-player-btn').addEventListener('click', openCreatePlayerModal);
    const logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', () => {
            if (confirm('Logout? You will need to sign in again to access your events and players.')) {
                logout();
            }
        });
    }
    const searchInput = document.getElementById('players-search');
    const sortSelect = document.getElementById('players-sort');
    searchInput.addEventListener('input', () => {
        playersDirectorySearch = searchInput.value.trim();
        paintPlayersDirectory();
    });
    sortSelect.addEventListener('change', () => {
        playersDirectorySort = sortSelect.value === 'duprId' ? 'duprId' : 'name';
        paintPlayersDirectory();
    });
    loadPlayersList();
}

function paintPlayersDirectory() {
    const container = document.getElementById('players-list');
    if (!container) return;
    if (!playersDirectory.length) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">&#128101;</div>
                <p>No players yet. Create one to get started!</p>
            </div>`;
        return;
    }
    const filtered = playersDirectory
        .filter(p => playerDirectoryMatchesQuery(p, playersDirectorySearch))
        .sort((a, b) => comparePlayersForDirectory(a, b, playersDirectorySort));
    if (!filtered.length) {
        container.innerHTML = `
            <div class="empty-state">
                <p>No players match your search.</p>
            </div>`;
        return;
    }
    container.innerHTML = filtered.map(p => `
        <div class="list-item" data-player-id="${p.id}">
            <div style="flex:1">
                <div class="list-item-title">${escapeHtml(p.name)}${p.linkedTo ? ' <span class="badge badge-account">Signed up</span>' : ''}</div>
                <div class="list-item-meta">${p.duprId ? `DUPR: ${escapeHtml(p.duprId)}` : 'No DUPR ID'}</div>
                ${playerLinkHtml(p)}
            </div>
            <span class="delete-link delete-player-btn" data-player-id="${p.id}">Delete</span>
        </div>
    `).join('');
    bindPlayerLinkButtons(container, loadPlayersList);
    container.querySelectorAll('.list-item').forEach(item => {
        item.addEventListener('click', async (e) => {
            if (e.target.classList.contains('delete-player-btn') || e.target.closest('.player-link-row')) return;
            try {
                const player = await api(`${API_BASE}/players/${item.dataset.playerId}`);
                openEditPlayerModal(player);
            } catch (err) {
                showToast(err.message);
            }
        });
    });
    container.querySelectorAll('.delete-player-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const playerId = btn.dataset.playerId;
            if (!confirm('Delete this player? This cannot be undone.')) return;
            try {
                await api(`${API_BASE}/players/${playerId}`, { method: 'DELETE' });
                showToast('Player deleted');
                loadPlayersList();
            } catch (err) {
                showToast(err.message);
            }
        });
    });
}

const MATCHED_BY_LABELS = { dupr: 'same DUPR ID', phone: 'same phone', email: 'same email', name: 'same name' };

/** Who an organiser's player is linked to, or the signed-up players it may be, with Link / Unlink. */
function playerLinkHtml(p) {
    if (p.linkedTo) {
        return `<div class="player-link-row">Linked to <strong>${escapeHtml(withDuprId(p.linkedTo.name, p.linkedTo))}</strong>
            <button type="button" class="link-btn" data-unlink="${p.id}">Unlink</button></div>`;
    }
    return (p.suggestions || []).map(s => `
        <div class="player-link-row">May be ${accountPlayerLabelHtml(s)} <span class="account-hint">(${MATCHED_BY_LABELS[s.matchedBy] || s.matchedBy})</span>
            <button type="button" class="link-btn" data-link="${p.id}" data-user-id="${escapeHtml(s.userId)}" data-name="${escapeHtml(s.name)}" data-from="${escapeHtml(p.name)}">Link</button>
        </div>`).join('');
}

function bindPlayerLinkButtons(container, reload) {
    container.querySelectorAll('[data-link]').forEach(btn => btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const { link: playerId, userId, name, from } = btn.dataset;
        if (!confirm(`Link "${from}" to ${name}, who signed up?\n\nTheir past games stay as they are and count for ${name}. You can unlink later.`)) return;
        const restore = setButtonLoading(btn, '…');
        try {
            const r = await api(`${API_BASE}/players/${encodeURIComponent(playerId)}/link`, {
                method: 'POST', body: JSON.stringify({ userId }),
            });
            showToast(r.merged ? `"${from}" replaced by ${name}` : `"${from}" linked to ${name}`);
            reload();
        } catch (err) {
            if (typeof restore === 'function') restore();
            showToast(err.message);
        }
    }));
    container.querySelectorAll('[data-unlink]').forEach(btn => btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm('Unlink this player from the signed-up player?')) return;
        try {
            await api(`${API_BASE}/players/${encodeURIComponent(btn.dataset.unlink)}/unlink`, { method: 'POST' });
            showToast('Unlinked');
            reload();
        } catch (err) {
            showToast(err.message);
        }
    }));
}

async function loadPlayersList() {
    try {
        const players = await api(`${API_BASE}/players`);
        playersDirectory = Array.isArray(players) ? players : [];
        paintPlayersDirectory();
    } catch (err) {
        app.innerHTML = `<div class="empty-state"><p class="text-danger">Failed to load players</p><p class="text-muted">${escapeHtml(err.message)}</p></div>`;
    }
}

function openCreatePlayerModal() {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Create Player</div>
                <button class="modal-close">&times;</button>
            </div>
            <form id="create-player-form">
                <div class="form-group">
                    <label>Player Name</label>
                    <input type="text" name="name" required placeholder="Enter player name">
                </div>
                <div class="form-group">
                    <label>DUPR ID <span class="text-muted">(optional)</span></label>
                    <input type="text" name="duprId" placeholder="e.g. 1234567890" autocomplete="off">
                </div>
                <p id="create-player-error" class="auth-error hidden"></p>
                <button type="submit" class="btn btn-primary">Create Player</button>
            </form>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());
    const errorEl = document.getElementById('create-player-error');
    const showError = (msg) => {
        errorEl.textContent = msg;
        errorEl.classList.remove('hidden');
        showToast(msg);
    };
    document.getElementById('create-player-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        errorEl.classList.add('hidden');
        const fd = new FormData(e.target);
        const name = String(fd.get('name') || '').trim();
        const duprId = String(fd.get('duprId') || '').trim();
        if (!name) return;
        try {
            const existing = await api(`${API_BASE}/players`);
            const duplicateName = existing.find(p => p.name.toLowerCase() === name.toLowerCase());
            if (duplicateName) {
                showError(`Player "${name}" already exists. Use a different name.`);
                return;
            }
            if (duprId) {
                const duplicateDupr = existing.find(
                    p => p.duprId && String(p.duprId).toLowerCase() === duprId.toLowerCase()
                );
                if (duplicateDupr) {
                    showError(`DUPR ID "${duprId}" already exists on "${duplicateDupr.name}".`);
                    return;
                }
            }
            const body = { name };
            if (duprId) body.duprId = duprId;
            await api(`${API_BASE}/players`, {
                method: 'POST',
                body: JSON.stringify(body)
            });
            overlay.remove();
            loadPlayersList();
            showToast('Player created!');
        } catch (err) {
            showError(err.message);
        }
    });
}

function openEditPlayerModal(player) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Player Settings</div>
                <button class="modal-close">&times;</button>
            </div>
            <form id="edit-player-form">
                <div class="form-group">
                    <label>Player Name</label>
                    <input type="text" name="name" required placeholder="Enter player name">
                </div>
                <div class="form-group">
                    <label>DUPR ID <span class="text-muted">(optional)</span></label>
                    <input type="text" name="duprId" placeholder="e.g. 1234567890" autocomplete="off">
                </div>
                <p id="edit-player-error" class="auth-error hidden"></p>
                <button type="submit" class="btn btn-primary">Save Changes</button>
            </form>
        </div>
    `;
    document.body.appendChild(overlay);
    const form = document.getElementById('edit-player-form');
    form.name.value = player.name || '';
    form.duprId.value = player.duprId || '';
    const errorEl = document.getElementById('edit-player-error');
    const showError = (msg) => {
        errorEl.textContent = msg;
        errorEl.classList.remove('hidden');
        showToast(msg);
    };
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        errorEl.classList.add('hidden');
        const fd = new FormData(e.target);
        const name = String(fd.get('name') || '').trim();
        const duprId = String(fd.get('duprId') || '').trim();
        if (!name) return;
        try {
            const existing = await api(`${API_BASE}/players`);
            const duplicateName = existing.find(
                p => p.id !== player.id && p.name.toLowerCase() === name.toLowerCase()
            );
            if (duplicateName) {
                showError(`Player "${name}" already exists. Use a different name.`);
                return;
            }
            if (duprId) {
                const duplicateDupr = existing.find(
                    p => p.id !== player.id &&
                        p.duprId &&
                        String(p.duprId).toLowerCase() === duprId.toLowerCase()
                );
                if (duplicateDupr) {
                    showError(`DUPR ID "${duprId}" already exists on "${duplicateDupr.name}".`);
                    return;
                }
            }
            await api(`${API_BASE}/players/${player.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ name, duprId })
            });
            overlay.remove();
            loadPlayersList();
            showToast('Player updated');
        } catch (err) {
            showError(err.message);
        }
    });
}

function escapeHtml(str) {
    if (typeof str !== 'string') return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

function resolvePlayerName(playerId, status) {
    const player = status.players.find(p => p.id === playerId);
    if (player) return escapeHtml(player.name);
    return playerId.slice(0, 8);
}

function computePlayedWithMatrix(event) {
    const players = event.players || [];
    const gameHistory = event.gameHistory || [];

    if (isFixedPartnerEvent(event)) {
        const teams = event.teams || [];
        if (!teams.length) {
            return { playerIds: [], matrix: [], players: [], isTeamMatrix: true, labels: [] };
        }

        const teamIds = teams.map(t => t.id);
        const labelMap = new Map(teams.map(t => [t.id, formatTeamNames(t, { players }, buildNickNameMap(players), false)]));
        const indexMap = new Map(teamIds.map((id, idx) => [id, idx]));
        const n = teamIds.length;
        const matrix = Array.from({ length: n }, () => Array(n).fill(0));

        for (const game of gameHistory) {
            if ((game.players?.team1 || []).length !== 2 || (game.players?.team2 || []).length !== 2) continue;
            const t1 = teamKeyFromPlayerIds(game.players.team1);
            const t2 = teamKeyFromPlayerIds(game.players.team2);
            const i = indexMap.get(t1);
            const j = indexMap.get(t2);
            if (i === undefined || j === undefined) continue;
            matrix[i][j]++;
            matrix[j][i]++;
        }

        const sortedTeamIds = [...teamIds].sort((a, b) => (labelMap.get(a) || '').localeCompare(labelMap.get(b) || ''));
        const sortedIndexMap = new Map(sortedTeamIds.map((id, idx) => [id, idx]));
        const sortedMatrix = Array.from({ length: n }, () => Array(n).fill(0));
        for (let i = 0; i < n; i++) {
            for (let j = 0; j < n; j++) {
                const origI = teamIds[i];
                const origJ = teamIds[j];
                const newI = sortedIndexMap.get(origI);
                const newJ = sortedIndexMap.get(origJ);
                if (newI !== undefined && newJ !== undefined) {
                    sortedMatrix[newI][newJ] = matrix[i][j];
                }
            }
        }

        return {
            playerIds: sortedTeamIds,
            matrix: sortedMatrix,
            players,
            isTeamMatrix: true,
            labels: sortedTeamIds.map(id => labelMap.get(id) || id),
        };
    }

    if (!players.length) {
        return { playerIds: [], matrix: [], players: [], isTeamMatrix: false, labels: [] };
    }

    const nickNameMap = buildNickNameMap(players);
    const playerIds = players.map(p => p.id);
    const indexMap = new Map();
    playerIds.forEach((id, idx) => indexMap.set(id, idx));

    const n = playerIds.length;
    const matrix = Array.from({ length: n }, () => Array(n).fill(0));
    const singlesMatrix = isSinglesEvent(event);

    for (const game of gameHistory) {
        const team1 = game.players?.team1 || [];
        const team2 = game.players?.team2 || [];

        if (singlesMatrix) {
            for (const p of team1) {
                for (const q of team2) {
                    const idxP = indexMap.get(p);
                    const idxQ = indexMap.get(q);
                    if (idxP === undefined || idxQ === undefined) continue;
                    matrix[idxP][idxQ]++;
                    matrix[idxQ][idxP]++;
                }
            }
            continue;
        }

        const gamePlayers = [...team1, ...team2];
        for (const p of gamePlayers) {
            const idxP = indexMap.get(p);
            if (idxP === undefined) continue;
            for (const q of gamePlayers) {
                if (p === q) continue;
                const idxQ = indexMap.get(q);
                if (idxQ === undefined) continue;
                matrix[idxP][idxQ]++;
            }
        }
    }

    const sortedPlayerIds = [...playerIds].sort((a, b) => {
        const nickA = nickNameMap.get(a) || '';
        const nickB = nickNameMap.get(b) || '';
        return nickA.localeCompare(nickB);
    });

    const sortedIndexMap = new Map();
    sortedPlayerIds.forEach((id, idx) => sortedIndexMap.set(id, idx));

    const sortedMatrix = Array.from({ length: n }, () => Array(n).fill(0));
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
            const origIdI = playerIds[i];
            const origIdJ = playerIds[j];
            const newI = sortedIndexMap.get(origIdI);
            const newJ = sortedIndexMap.get(origIdJ);
            if (newI !== undefined && newJ !== undefined) {
                sortedMatrix[newI][newJ] = matrix[i][j];
            }
        }
    }

    return { playerIds: sortedPlayerIds, matrix: sortedMatrix, players, isTeamMatrix: false, labels: [] };
}

function openManualAllotModal(eventId, courtId) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal">
            <div class="modal-header">
                <div class="modal-title">Manual Allotment - Court ${courtId}</div>
                <button class="modal-close">&times;</button>
            </div>
            <div class="manual-allot-form" id="manual-allot-form-body">
                <div class="text-muted">Loading...</div>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('.modal-close').addEventListener('click', () => overlay.remove());
    closeOnBackdropClick(overlay, () => overlay.remove());

    let currentEventId = eventId;
    let currentCourtId = courtId;

    api(`${API_BASE}/events/${eventId}/status`).then(status => {
        const formBody = overlay.querySelector('#manual-allot-form-body');
        const fixed = isFixedPartnerEvent(status);

        if (fixed) {
            formBody.innerHTML = `
                <div class="team-section">
                    <div class="team-title">Team 1</div>
                    <div class="form-group">
                        <label>Select Team</label>
                        <select class="manual-allot-team-select" data-side="1"></select>
                    </div>
                </div>
                <div class="team-divider"></div>
                <div class="team-section">
                    <div class="team-title">Team 2</div>
                    <div class="form-group">
                        <label>Select Team</label>
                        <select class="manual-allot-team-select" data-side="2"></select>
                    </div>
                </div>
                <div id="manual-allot-error" class="manual-allot-error" style="display:none;"></div>
                <button type="button" class="btn btn-success" id="confirm-manual-allot">Confirm Allotment</button>
                <button type="button" class="btn btn-secondary mt-1" id="cancel-manual-allot">Cancel</button>
            `;

            const waitingTeams = getEventTeams(status).filter(t => t.status === 'WAITING');
            const nickNameMap = buildNickNameMap(status.players);
            const teamSelects = overlay.querySelectorAll('.manual-allot-team-select');

            function renderTeamOptions() {
                const selected = new Set(Array.from(teamSelects).map(s => s.value).filter(Boolean));
                teamSelects.forEach(select => {
                    const current = select.value;
                    const options = waitingTeams
                        .filter(team => !selected.has(team.id) || team.id === current)
                        .map(team => {
                            const label = formatTeamNames(team, status, nickNameMap, true);
                            return `<option value="${team.id}" ${team.id === current ? 'selected' : ''}>${escapeHtml(label)}</option>`;
                        })
                        .join('');
                    select.innerHTML = '<option value="">-- Select Team --</option>' + options;
                });
            }

            renderTeamOptions();
            teamSelects.forEach(select => select.addEventListener('change', renderTeamOptions));
            return;
        }

        if (isSinglesEvent(status)) {
            const sideLabels = getCourtSideLabels(status);
            formBody.innerHTML = `
                <div class="team-section">
                    <div class="team-title">${sideLabels.sideA}</div>
                    <div class="form-group">
                        <label>Select Player</label>
                        <select class="manual-allot-select" data-team="1" data-slot="0"></select>
                    </div>
                </div>
                <div class="team-divider"></div>
                <div class="team-section">
                    <div class="team-title">${sideLabels.sideB}</div>
                    <div class="form-group">
                        <label>Select Player</label>
                        <select class="manual-allot-select" data-team="2" data-slot="0"></select>
                    </div>
                </div>
                <div id="manual-allot-error" class="manual-allot-error" style="display:none;"></div>
                <button type="button" class="btn btn-success" id="confirm-manual-allot">Confirm Allotment</button>
                <button type="button" class="btn btn-secondary mt-1" id="cancel-manual-allot">Cancel</button>
            `;

            const waiting = status.players.filter(p => p.status === 'WAITING');
            const nickNameMap = buildNickNameMap(status.players);
            const selects = overlay.querySelectorAll('.manual-allot-select');

            function renderSinglesOptions() {
                const selected = new Set(Array.from(selects).map(s => s.value).filter(Boolean));
                selects.forEach(select => {
                    const current = select.value;
                    const team = select.dataset.team;
                    const options = waiting
                        .filter(p => !selected.has(p.id) || p.id === current)
                        .map(p => {
                            const label = getPlayerLabel(p, nickNameMap);
                            return `<option value="${p.id}" ${p.id === current ? 'selected' : ''}>${label}</option>`;
                        })
                        .join('');
                    select.innerHTML = '<option value="">-- Select Player --</option>' + options;
                });
            }

            renderSinglesOptions();
            selects.forEach(select => select.addEventListener('change', renderSinglesOptions));
            return;
        }

        formBody.innerHTML = `
            <div class="team-section">
                <div class="team-title">Team 1</div>
                <div class="form-group">
                    <label>Player 1</label>
                    <select class="manual-allot-select" data-team="1" data-slot="0"></select>
                </div>
                <div class="form-group">
                    <label>Player 2 (optional)</label>
                    <select class="manual-allot-select partner-select" data-team="1" data-slot="1"></select>
                </div>
            </div>
            <div class="team-divider"></div>
            <div class="team-section">
                <div class="team-title">Team 2</div>
                <div class="form-group">
                    <label>Player 1</label>
                    <select class="manual-allot-select" data-team="2" data-slot="0"></select>
                </div>
                <div class="form-group">
                    <label>Player 2 (optional)</label>
                    <select class="manual-allot-select partner-select" data-team="2" data-slot="1"></select>
                </div>
            </div>
            <div id="manual-allot-error" class="manual-allot-error" style="display:none;"></div>
            <button type="button" class="btn btn-success" id="confirm-manual-allot">Confirm Allotment</button>
            <button type="button" class="btn btn-secondary mt-1" id="cancel-manual-allot">Cancel</button>
        `;

        const waiting = status.players.filter(p => p.status === 'WAITING');
        const nickNameMap = buildNickNameMap(status.players);
        const selects = overlay.querySelectorAll('.manual-allot-select');

        function renderOptions(team, slot, excludeIds) {
            const select = overlay.querySelector(`.manual-allot-select[data-team="${team}"][data-slot="${slot}"]`);
            if (!select) return;
            const currentValue = select.value;
            const partnerId = overlay.querySelector(`.manual-allot-select[data-team="${team}"][data-slot="${slot === 0 ? 1 : 0}"]`)?.value;
            const available = waiting.filter(p => !excludeIds.has(p.id));

            let options = available.map(p => {
                const partnerIds = p.partnerIds || [];
                const hasPartnered = partnerId && partnerIds.includes(partnerId);
                const label = getPlayerLabel(p, nickNameMap);
                return { id: p.id, label, hasPartnered };
            });

            if (partnerId && slot === 1) {
                options.sort((a, b) => {
                    if (a.hasPartnered === b.hasPartnered) return 0;
                    return a.hasPartnered ? 1 : -1;
                });
            }

            select.innerHTML = '<option value="">-- Select Player --</option>' +
                options.map(o => {
                    if (o.hasPartnered) {
                        return `<option value="${o.id}" ${o.id === currentValue ? 'selected' : ''}>${o.label} ⚠️ Paired already</option>`;
                    }
                    return `<option value="${o.id}" ${o.id === currentValue ? 'selected' : ''}>${o.label}</option>`;
                }).join('');
        }

        selects.forEach(select => {
            const team = parseInt(select.dataset.team);
            const slot = parseInt(select.dataset.slot);
            const excludeIds = new Set(Array.from(selects).map(s => s.value).filter(Boolean));

            renderOptions(team, slot, excludeIds);

            select.addEventListener('change', () => {
                const allValues = Array.from(selects).map(s => s.value).filter(Boolean);
                selects.forEach(s => {
                    const otherIds = new Set([...allValues].filter(id => id !== s.value));
                    renderOptions(parseInt(s.dataset.team), parseInt(s.dataset.slot), otherIds);
                });
            });
        });
    });

    overlay.addEventListener('click', async (e) => {
        if (e.target.id === 'cancel-manual-allot') {
            overlay.remove();
            return;
        }
        if (e.target.id !== 'confirm-manual-allot') return;

        const errorEl = overlay.querySelector('#manual-allot-error');
        let team1 = [];
        let team2 = [];

        const teamSelectEls = overlay.querySelectorAll('.manual-allot-team-select');
        if (teamSelectEls.length) {
            const status = await api(`${API_BASE}/events/${currentEventId}/status`);
            const team1Id = overlay.querySelector('.manual-allot-team-select[data-side="1"]')?.value;
            const team2Id = overlay.querySelector('.manual-allot-team-select[data-side="2"]')?.value;
            const teams = getEventTeams(status);
            const t1 = teams.find(t => t.id === team1Id);
            const t2 = teams.find(t => t.id === team2Id);
            if (!t1 || !t2 || team1Id === team2Id) {
                if (errorEl) {
                    errorEl.textContent = 'Select two different teams';
                    errorEl.style.display = 'block';
                }
                return;
            }
            team1 = [...t1.playerIds];
            team2 = [...t2.playerIds];
        } else {
            const singlesSelects = overlay.querySelectorAll('.manual-allot-select[data-slot="0"]');
            const doublesSelects = overlay.querySelectorAll('.manual-allot-select');
            const isSinglesForm = singlesSelects.length === 2 && doublesSelects.length === 2;

            if (isSinglesForm) {
                const p1 = overlay.querySelector('.manual-allot-select[data-team="1"][data-slot="0"]')?.value;
                const p2 = overlay.querySelector('.manual-allot-select[data-team="2"][data-slot="0"]')?.value;
                if (!p1 || !p2) {
                    if (errorEl) {
                        errorEl.textContent = 'Select one player per side';
                        errorEl.style.display = 'block';
                    }
                    return;
                }
                if (p1 === p2) {
                    if (errorEl) {
                        errorEl.textContent = 'Players must be distinct';
                        errorEl.style.display = 'block';
                    }
                    return;
                }
                team1 = [p1];
                team2 = [p2];
            } else {
                const team1Slots = [overlay.querySelector('.manual-allot-select[data-team="1"][data-slot="0"]'), overlay.querySelector('.manual-allot-select[data-team="1"][data-slot="1"]')];
                const team2Slots = [overlay.querySelector('.manual-allot-select[data-team="2"][data-slot="0"]'), overlay.querySelector('.manual-allot-select[data-team="2"][data-slot="1"]')];
                team1 = team1Slots.map(s => s?.value).filter(Boolean);
                team2 = team2Slots.map(s => s?.value).filter(Boolean);
                const missing = [];
                if (team1.length + team2.length < 1) missing.push('Select at least 1 player');
                if (new Set([...team1, ...team2]).size !== team1.length + team2.length) missing.push('All players must be distinct');
                if (missing.length) {
                    if (errorEl) {
                        errorEl.textContent = missing.join(', ');
                        errorEl.style.display = 'block';
                    }
                    return;
                }
            }
        }

        if (errorEl) errorEl.style.display = 'none';

        try {
            const res = await api(`${API_BASE}/events/${currentEventId}/courts/${currentCourtId}/allot-manual`, {
                method: 'POST',
                body: JSON.stringify({ team1, team2 })
            });
            if (res.warning) {
                showToast(`Court ${currentCourtId} manually allotted — ${res.warning}`, { warning: true });
            } else {
                showToast(`Court ${currentCourtId} manually allotted`);
            }
            overlay.remove();
            loadEventDetail(currentEventId);
        } catch (err) {
            if (errorEl) {
                errorEl.textContent = err.message;
                errorEl.style.display = 'block';
            }
        }
    });
}

function buildShareLink(permission, token) {
    return `${window.location.origin}/?${permission}=${token}`;
}

function copyShareLink(link) {
    navigator.clipboard.writeText(link)
        .then(() => showToast('Link copied!'))
        .catch(err => {
            console.error('Clipboard copy failed:', err);
            const textarea = document.createElement('textarea');
            textarea.value = link;
            document.body.appendChild(textarea);
            textarea.select();
            try {
                document.execCommand('copy');
                showToast('Link copied!');
            } catch (e) {
                showToast('Copy failed. Try pasting manually.');
            } finally {
                document.body.removeChild(textarea);
            }
        });
}

function setShareModalLink(permission, token, input, copyBtn, refreshBtn) {
    const link = buildShareLink(permission, token);
    input.value = link;
    input.disabled = false;
    copyBtn.disabled = false;
    refreshBtn.disabled = false;
    copyBtn.onclick = () => copyShareLink(link);
}

function openShareModal(eventId, permission) {
    const overlay = document.getElementById('share-modal');
    const title = document.getElementById('share-modal-title');
    const input = document.getElementById('share-link-input');
    const copyBtn = document.getElementById('copy-share-btn');
    const refreshBtn = document.getElementById('refresh-share-btn');
    const error = document.getElementById('share-error');
    if (!overlay) return;

    title.textContent = permission === 'moderator' ? 'Organize' : 'Share';
    input.value = 'Loading...';
    input.disabled = true;
    copyBtn.disabled = true;
    refreshBtn.disabled = true;
    error.classList.add('hidden');
    overlay.classList.add('active');

    const baseEndpoint = permission === 'moderator' ? '/invite-moderator' : '/share';

    const loadToken = () => api(`${API_BASE}/events/${eventId}${baseEndpoint}`, { method: 'POST' })
        .then(res => setShareModalLink(permission, res.token, input, copyBtn, refreshBtn))
        .catch(err => {
            input.value = 'Failed to load link';
            error.textContent = err.message;
            error.classList.remove('hidden');
            refreshBtn.disabled = false;
        });

    refreshBtn.onclick = () => {
        if (!confirm("'Refresh Link' will revoke any old links and permission. Continue?")) return;
        input.value = 'Refreshing...';
        input.disabled = true;
        copyBtn.disabled = true;
        refreshBtn.disabled = true;
        error.classList.add('hidden');
        api(`${API_BASE}/events/${eventId}${baseEndpoint}/refresh`, { method: 'POST' })
            .then(res => {
                setShareModalLink(permission, res.token, input, copyBtn, refreshBtn);
                showToast('New link created — old link revoked');
            })
            .catch(err => {
                input.value = 'Failed to refresh link';
                error.textContent = err.message;
                error.classList.remove('hidden');
                refreshBtn.disabled = false;
            });
    };

    loadToken();

    overlay.querySelector('.modal-close').onclick = closeShareModal;
    closeOnBackdropClick(overlay, closeShareModal);
}

function closeShareModal() {
    const overlay = document.getElementById('share-modal');
    if (overlay) overlay.classList.remove('active');
}

// ---------------------------------------------------------------------------
// Signup sheet (organiser side). The public page is signup.html.
// ---------------------------------------------------------------------------

const SIGNUP_PAYMENT_LABELS = { PAID: 'Paid', PAY_AT_VENUE: 'Pay at venue', UNPAID: 'Not paid' };

/** Grow a textarea with its content (up to 60% of the screen, then it scrolls). */
function autoGrowTextarea(el) {
    if (!el) return;
    const fit = () => {
        el.style.height = 'auto';
        const max = Math.round(window.innerHeight * 0.6);
        el.style.height = `${Math.min(el.scrollHeight + 2, max)}px`;
        el.style.overflowY = el.scrollHeight + 2 > max ? 'auto' : 'hidden';
    };
    if (!el.dataset.autoGrow) {
        el.dataset.autoGrow = '1';
        el.addEventListener('input', fit);
    }
    fit();
}

/**
 * A ready-to-edit Details write-up from the event's own settings. Date, time, venue and fee
 * already show at the top of the signup page, so this covers how the event works instead.
 */
function buildSuggestedDetails(event, { fee, capacity }) {
    const games = Number(event.totalGamesToPlay) || 0;
    const courts = Number(event.courts) || 0;
    const lines = [];
    if (isKocEvent(event)) {
        lines.push('👑 King of the Courts: win to move up a court, lose to move down. '
            + 'Every win on the top court earns a crown point, and whoever has the most crowns at the end is King of the Courts!');
    } else if (isFixedPartnerEvent(event)) {
        lines.push(`🤝 Fixed partners: sign up with your partner and play together all session.${games ? ` Each team plays ${games} games.` : ''}`);
    } else if (isSinglesEvent(event)) {
        lines.push(`🏓 Singles round robin: one-on-one games against different opponents.${games ? ` Everyone plays ${games} games.` : ''}`);
    } else {
        lines.push(`🔄 Rotating doubles: partners change every game, so you play with and against everyone.${games ? ` Everyone plays ${games} games.` : ''}`);
    }
    const setup = [courts ? `${courts} court${courts === 1 ? '' : 's'}` : '', capacity ? `${capacity} spots` : ''].filter(Boolean);
    if (setup.length) lines.push(`🏟️ ${setup.join(' · ')}`);
    lines.push('⏰ Please arrive 10 minutes early to warm up.');
    lines.push('🎒 Bring your paddle, water and court shoes.');
    if (fee) lines.push('✅ Your spot is confirmed once you have paid.');
    lines.push('🎉 All levels welcome. See you on court!');
    return lines.join('\n');
}

/** Same rule as the server: name@handle, handle without a dot (so not an email). */
const UPI_ID_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;

/**
 * Sheets saved before the UPI ID field may hold a free-text note: pull the UPI ID out of it,
 * else show the note as is so the organiser sees why it does not save.
 */
function upiIdForForm(paymentInfo) {
    const text = String(paymentInfo || '');
    const match = text.match(/[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}(?![\w@-]|\.\w)/);
    return match ? match[0] : text;
}

function buildSignupLink(token) {
    return `${window.location.origin}/signup.html?s=${encodeURIComponent(token)}`;
}

function signupQrUrl(sheet) {
    return `${API_BASE}/public/signups/${encodeURIComponent(sheet.token)}/qr?v=${encodeURIComponent(sheet.qrVersion || '')}`;
}

/** Downscale an uploaded QR image so it stays small but crisp. Resolves to a data URL. */
function readQrImageFile(file) {
    return new Promise((resolve, reject) => {
        if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
            reject(new Error('Choose a PNG, JPEG or WebP image'));
            return;
        }
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read the image'));
        reader.onload = () => {
            const img = new Image();
            img.onerror = () => reject(new Error('Could not read the image'));
            img.onload = () => {
                const max = 800;
                const scale = Math.min(1, max / Math.max(img.width, img.height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(img.width * scale));
                canvas.height = Math.max(1, Math.round(img.height * scale));
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#fff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.imageSmoothingEnabled = scale < 1;
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                let url = canvas.toDataURL('image/png');
                if (url.length > 600000) url = canvas.toDataURL('image/jpeg', 0.92);
                if (url.length > 690000) {
                    reject(new Error('Image is too large — try a smaller screenshot of the QR code'));
                    return;
                }
                resolve(url);
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    });
}

function openSignupSheetModal(event, { onPlayersAdded } = {}) {
    const eventId = event.id;
    const isOwner = !!(currentUser && event.ownerId === currentUser.id);
    const canImport = isOwner && !isFixedPartnerEvent(event) && !event.endedAt
        && !(isKocEvent(event) && event.startedAt);
    let data = null;        // { sheet, entries }
    let editing = false;    // showing the details form
    let pendingQr;          // undefined = unchanged, null = remove, string = new data URL

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
        <div class="modal signup-modal" role="dialog" aria-modal="true" aria-labelledby="signup-modal-title">
            <div class="modal-header">
                <div class="modal-title" id="signup-modal-title">Signup sheet</div>
                <button type="button" class="modal-close" aria-label="Close">&times;</button>
            </div>
            <div id="signup-modal-body"><p class="text-muted">Loading…</p></div>
        </div>`;
    document.body.appendChild(overlay);
    const body = overlay.querySelector('#signup-modal-body');
    const close = () => overlay.remove();
    overlay.querySelector('.modal-close').addEventListener('click', close);
    closeOnBackdropClick(overlay, close);

    const endpoint = (path = '') => `${API_BASE}/events/${eventId}/signup${path}`;

    function renderForm() {
        const sheet = data.sheet || {
            title: event.name, date: '', time: '', endTime: '', venue: '', city: event.city || '',
            details: '', fee: '', paymentInfo: '', hasPaymentQr: false, capacity: null, openSetting: true, duprRequired: false,
        };
        const qrPreview = pendingQr === undefined ? (sheet.hasPaymentQr ? signupQrUrl(sheet) : '') : (pendingQr || '');
        body.innerHTML = `
            <form id="signup-sheet-form" novalidate>
                <div class="form-group"><label for="su-title">Event title</label>
                    <input id="su-title" name="title" maxlength="120" required spellcheck="true" value="${escapeHtml(sheet.title)}"></div>
                <div class="signup-form-row signup-form-row-when">
                    <div class="form-group signup-when-date"><label for="su-date">Date</label>
                        <input id="su-date" name="date" type="date" value="${escapeHtml(sheet.date)}"></div>
                    <div class="form-group"><label for="su-time">Start time</label>
                        <input id="su-time" name="time" type="time" value="${escapeHtml(sheet.time)}"></div>
                    <div class="form-group"><label for="su-endtime">End time</label>
                        <input id="su-endtime" name="endTime" type="time" value="${escapeHtml(sheet.endTime || '')}"></div>
                </div>
                <div class="signup-form-row signup-form-row-wide">
                    <div class="form-group"><label for="su-venue">Venue <span class="text-muted">(optional)</span></label>
                        <input id="su-venue" name="venue" maxlength="120" spellcheck="true" value="${escapeHtml(sheet.venue || '')}" placeholder="e.g. Smash Arena, Courts 1–3"></div>
                    <div class="form-group"><label for="su-city">City</label>
                        <input id="su-city" name="city" maxlength="60" spellcheck="true" value="${escapeHtml(sheet.city || '')}" placeholder="e.g. Bengaluru"></div>
                </div>
                <div class="form-group">
                    <div class="signup-label-row">
                        <label for="su-details">Details <span class="text-muted">(optional)</span></label>
                        <button type="button" class="btn btn-secondary btn-sm" id="su-suggest">✨ Suggest details</button>
                    </div>
                    <textarea id="su-details" name="details" rows="3" maxlength="2000" spellcheck="true" lang="en"
                        placeholder="Level, what to bring, how the format works…">${escapeHtml(sheet.details)}</textarea>
                    <p class="text-muted signup-spell-hint">Typos are underlined; right-click or tap one for fixes</p></div>
                <div class="signup-form-row">
                    <div class="form-group"><label for="su-fee">Fee <span class="text-muted">(optional)</span></label>
                        <input id="su-fee" name="fee" maxlength="60" value="${escapeHtml(sheet.fee)}" placeholder="e.g. ₹200"></div>
                    <div class="form-group"><label for="su-capacity">Spots <span class="text-muted">(optional)</span></label>
                        <input id="su-capacity" name="capacity" type="number" min="1" max="1000" inputmode="numeric" value="${sheet.capacity ?? ''}" placeholder="No limit"></div>
                </div>
                <div class="form-group">
                    <label>Payment QR code <span class="text-muted">(optional)</span></label>
                    <div class="signup-qr-edit">
                        ${qrPreview ? `<img src="${qrPreview}" alt="Payment QR code preview" class="signup-qr-thumb">` : '<div class="signup-qr-thumb signup-qr-empty">No QR</div>'}
                        <div class="signup-qr-actions">
                            <label class="btn btn-secondary btn-sm signup-file-btn">${qrPreview ? 'Replace' : 'Upload'} image
                                <input type="file" id="su-qr-file" accept="image/png,image/jpeg,image/webp" hidden></label>
                            ${qrPreview ? '<button type="button" class="btn btn-secondary btn-sm" id="su-qr-remove">Remove</button>' : ''}
                        </div>
                    </div>
                </div>
                <div class="form-group"><label for="su-payinfo">UPI ID <span class="text-muted">(optional)</span></label>
                    <input id="su-payinfo" name="paymentInfo" maxlength="300" autocomplete="off" autocapitalize="none" spellcheck="false"
                        value="${escapeHtml(upiIdForForm(sheet.paymentInfo))}" placeholder="e.g. name@okhdfcbank">
                    <p class="share-refresh-hint">Players see it under the QR code with a Copy button. Put the amount in Fee; it is shown large above the QR code.</p></div>
                <label class="signup-check"><input type="checkbox" name="duprRequired" ${sheet.duprRequired ? 'checked' : ''}> DUPR game — players must give their DUPR ID to enrol</label>
                ${data.sheet ? `<label class="signup-check"><input type="checkbox" name="open" ${sheet.openSetting ? 'checked' : ''}> Accepting signups</label>` : ''}
                <div id="su-form-error" class="auth-error hidden"></div>
                <div class="share-modal-actions">
                    ${data.sheet ? '<button type="button" class="btn btn-secondary" id="su-cancel">Cancel</button>' : ''}
                    <button type="submit" class="btn btn-primary">${data.sheet ? 'Save' : 'Create signup sheet'}</button>
                </div>
                ${data.sheet ? '<button type="button" class="signup-delete-link" id="su-delete">Delete signup sheet</button>' : ''}
            </form>`;

        const detailsEl = body.querySelector('#su-details');
        autoGrowTextarea(detailsEl);
        body.querySelector('#su-suggest').addEventListener('click', () => {
            const form = body.querySelector('#signup-sheet-form');
            const fd = new FormData(form);
            const suggestion = buildSuggestedDetails(event, {
                fee: String(fd.get('fee') || '').trim(),
                capacity: String(fd.get('capacity') || '').trim(),
            });
            if (detailsEl.value.trim() && detailsEl.value.trim() !== suggestion
                && !confirm('Replace the current details with a suggested write-up?')) return;
            detailsEl.value = suggestion.slice(0, 2000);
            detailsEl.dispatchEvent(new Event('input'));
            detailsEl.focus();
        });

        body.querySelector('#su-qr-file').addEventListener('change', async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            try {
                const formState = new FormData(body.querySelector('#signup-sheet-form'));
                pendingQr = await readQrImageFile(file);
                renderForm();
                restoreFormState(formState);
            } catch (err) {
                showToast(err.message, { warning: true });
            }
        });
        body.querySelector('#su-qr-remove')?.addEventListener('click', () => {
            const formState = new FormData(body.querySelector('#signup-sheet-form'));
            pendingQr = null;
            renderForm();
            restoreFormState(formState);
        });
        body.querySelector('#su-cancel')?.addEventListener('click', () => { editing = false; pendingQr = undefined; render(); });
        body.querySelector('#su-delete')?.addEventListener('click', async () => {
            const n = data.entries.length;
            if (!confirm(`Delete the signup sheet${n ? ` and its ${n} enrolment${n === 1 ? '' : 's'}` : ''}? The link will stop working.`)) return;
            try {
                await api(endpoint(), { method: 'DELETE' });
                showToast('Signup sheet deleted');
                close();
            } catch (err) { showToast(err.message, { warning: true }); }
        });
        body.querySelector('#signup-sheet-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            const errorEl = body.querySelector('#su-form-error');
            const payload = {
                title: String(fd.get('title') || '').trim(),
                date: fd.get('date') || '',
                time: fd.get('time') || '',
                endTime: fd.get('endTime') || '',
                venue: String(fd.get('venue') || '').trim(),
                city: String(fd.get('city') || '').trim(),
                details: fd.get('details') || '',
                fee: fd.get('fee') || '',
                capacity: fd.get('capacity') === '' ? null : Number(fd.get('capacity')),
                paymentInfo: String(fd.get('paymentInfo') || '').replace(/\s/g, ''),
                duprRequired: fd.get('duprRequired') === 'on',
            };
            if (data.sheet) payload.open = fd.get('open') === 'on';
            if (pendingQr !== undefined) payload.paymentQr = pendingQr;
            if (!payload.title) {
                errorEl.textContent = 'Event title is required';
                errorEl.classList.remove('hidden');
                return;
            }
            if (payload.time && payload.endTime && payload.endTime <= payload.time) {
                errorEl.textContent = 'End time must be after the start time';
                errorEl.classList.remove('hidden');
                body.querySelector('#su-endtime')?.focus();
                return;
            }
            if (payload.paymentInfo && !UPI_ID_RE.test(payload.paymentInfo)) {
                errorEl.textContent = 'Enter a valid UPI ID, like name@okhdfcbank';
                errorEl.classList.remove('hidden');
                body.querySelector('#su-payinfo')?.focus();
                return;
            }
            const btn = e.target.querySelector('button[type="submit"]');
            const restore = setButtonLoading(btn, 'Saving…');
            try {
                const created = !data.sheet;
                data = await api(endpoint(), { method: 'PUT', body: JSON.stringify(payload), timeoutMs: 20000 });
                editing = false;
                pendingQr = undefined;
                render();
                showToast(created ? 'Signup sheet created — share the link' : 'Signup sheet saved');
            } catch (err) {
                if (typeof restore === 'function') restore();
                errorEl.textContent = err.message;
                errorEl.classList.remove('hidden');
            }
        });
    }

    function restoreFormState(fd) {
        const form = body.querySelector('#signup-sheet-form');
        if (!form) return;
        for (const [k, v] of fd.entries()) {
            const el = form.elements[k];
            if (!el || el.type === 'file') continue;
            if (el.type === 'checkbox') el.checked = v === 'on';
            else el.value = v;
        }
        // Unchecked boxes are missing from the form data.
        for (const name of ['open', 'duprRequired']) {
            const el = form.elements[name];
            if (el && !fd.has(name)) el.checked = false;
        }
        autoGrowTextarea(form.elements.details); // refit to the restored text
    }

    /** Fixed-partner events: who is paired with whom, and who is still looking. */
    function renderTeams(entries) {
        const byId = new Map(entries.map(e => [e.id, e]));
        const rating = (e) => (e.duprRating != null ? `DUPR ${e.duprRating}` : 'No rating');
        const pairs = entries.filter(e => e.pairedWithId && byId.has(e.pairedWithId) && e.id < e.pairedWithId)
            .map(e => [e, byId.get(e.pairedWithId)]);
        const unpaired = entries.filter(e => !e.pairedWithId)
            .sort((a, b) => (b.duprRating ?? -1) - (a.duprRating ?? -1) || a.name.localeCompare(b.name));
        // "Ben" or "Ben K" asked for, "Ben Kumar" enrolled.
        const wants = (req, name) => {
            const r = String(req || '').trim().toLowerCase();
            const n = name.trim().toLowerCase();
            return !!r && (n === r || n.startsWith(`${r} `) || r.startsWith(`${n} `) || n.split(' ')[0] === r);
        };
        const avg = (a, b) => (a.duprRating != null && b.duprRating != null ? ` · avg ${((a.duprRating + b.duprRating) / 2).toFixed(2)}` : '');
        const teamRow = ([a, b]) => `
            <li class="signup-entry">
                <div class="signup-entry-who">
                    <div class="signup-entry-name">${escapeHtml(a.name)} &amp; ${escapeHtml(b.name)}</div>
                    <div class="signup-entry-source">${escapeHtml(`${rating(a)} · ${rating(b)}${avg(a, b)}`)}</div>
                    <div class="signup-entry-source">${a.teamLocked ? '✓ In the event · change it in the Players tab'
                        : a.teamApproved ? '<span class="signup-entry-warn">Approved, but no longer in the event</span>'
                        : '<span class="signup-entry-warn">Waiting for your approval</span>'}</div>
                </div>
                ${a.teamLocked ? '' : `<div class="signup-team-actions">
                    <button type="button" class="btn btn-success btn-sm" data-team-approve="${a.id}">${a.teamApproved ? 'Add to event' : 'Approve &amp; add to event'}</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-unpair="${a.id}">Unpair</button>
                </div>`}
            </li>`;
        const loneRow = (e) => {
            const others = unpaired.filter(o => o.id !== e.id);
            // Picked from the list (exact), else a typed name that matches someone who enrolled later.
            const suggested = (e.partnerRequestId && others.find(o => o.id === e.partnerRequestId))
                || (e.partnerRequest && !e.partnerRequestId ? others.find(o => wants(e.partnerRequest, o.name)) : null);
            const mutual = suggested && suggested.partnerRequestId === e.id;
            return `
            <li class="signup-entry">
                <div class="signup-entry-who">
                    <div class="signup-entry-name">${escapeHtml(e.name)}</div>
                    <div class="signup-entry-source">${escapeHtml(rating(e))}${e.partnerRequest ? ` · wants <strong>${escapeHtml(e.partnerRequest)}</strong>${!e.partnerRequestId && !suggested ? ' (not enrolled yet)' : ''}` : ''}${mutual ? ' · <span class="signup-tag">Picked each other</span>' : ''}</div>
                    ${suggested ? `<button type="button" class="btn btn-secondary btn-sm signup-suggest" data-pair-a="${e.id}" data-pair-b="${suggested.id}">Pair with ${escapeHtml(suggested.name)}</button>` : ''}
                </div>
                ${others.length ? `<select class="signup-pair-select" data-pair-for="${e.id}" aria-label="Pair ${escapeHtml(e.name)} with">
                    <option value="">Pair with…</option>
                    ${others.map(o => `<option value="${o.id}">${escapeHtml(o.name)}${o.duprRating != null ? ` (${o.duprRating})` : ''}</option>`).join('')}
                </select>` : ''}
            </li>`;
        };
        return `
            <div class="signup-teams">
                <div class="signup-entries-title">Teams <span class="text-muted">${pairs.length}${unpaired.length ? ` · ${unpaired.length} looking for a partner` : ''}</span></div>
                ${unpaired.length ? `<div class="signup-waitlist-head">Looking for a partner</div>
                    <ul class="signup-entries">${unpaired.map(loneRow).join('')}</ul>` : ''}
                ${unpaired.length && pairs.length ? '<div class="signup-waitlist-head signup-teams-head">Teams</div>' : ''}
                ${pairs.length ? `<ul class="signup-entries">${pairs.map(teamRow).join('')}</ul>`
                    : '<p class="text-muted signup-empty">No teams yet. Pair players above; approving a team adds it to the event.</p>'}
            </div>`;
    }

    function renderOverview() {
        const { sheet, entries } = data;
        const link = buildSignupLink(sheet.token);
        const confirmed = entries.filter(e => !e.waitlisted);
        const counts = { PAID: 0, PAY_AT_VENUE: 0, UNPAID: 0 };
        entries.forEach(e => { counts[e.paymentStatus] = (counts[e.paymentStatus] || 0) + 1; });
        const toImport = confirmed.filter(e => !e.inEvent && e.verified).length;
        // Self-enrolments the organiser hasn't approved, or whose payment they haven't confirmed.
        const toApprove = entries.filter(e => !e.approved).length;
        const toVerify = entries.filter(e => !e.verified && !e.inEvent).length;
        const clock = (hm) => new Date(`2000-01-01T${hm}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        const when = [sheet.date && new Date(`${sheet.date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }),
            sheet.time && (sheet.endTime ? `${clock(sheet.time)}–${clock(sheet.endTime)}` : clock(sheet.time)),
            [sheet.venue, sheet.city].filter(Boolean).join(', ')]
            .filter(Boolean).join(' · ');

        const row = (e, n) => `
            <li class="signup-entry${e.waitlisted ? ' is-waitlisted' : ''}">
                <span class="signup-entry-num">${n}</span>
                <div class="signup-entry-who">
                    <div class="signup-entry-name">${escapeHtml(e.name)}${e.inEvent && !e.addedByOrganizer ? ' <span class="signup-tag">In event</span>' : ''}${!e.approved ? ' <span class="signup-tag signup-tag-warn">Needs approval</span>' : ''}${!e.paymentVerified ? ' <span class="signup-tag signup-tag-warn">Payment unconfirmed</span>' : ''}</div>
                    ${e.addedByOrganizer
                        ? '<span class="signup-entry-source">Added on event page</span>'
                        : e.phone
                            ? `<a class="signup-entry-phone" href="tel:${escapeHtml(e.phone)}">${escapeHtml(e.phone)}</a>`
                            : e.email ? `<a class="signup-entry-phone" href="mailto:${escapeHtml(e.email)}">${escapeHtml(e.email)}</a>` : ''}
                    ${e.signedIn || e.duprId || sheet.duprRequired ? `<div class="signup-entry-source">${[
                        e.signedIn ? 'Player profile' : '',
                        e.duprId ? `DUPR ${escapeHtml(e.duprId)}` : (sheet.duprRequired ? '<span class="signup-entry-warn">No DUPR ID</span>' : ''),
                    ].filter(Boolean).join(' · ')}</div>` : ''}
                    ${e.utr ? `<div class="signup-entry-utr" title="UPI transaction ID given by the player">UPI ref ${escapeHtml(e.utr)}</div>` : ''}
                    ${!e.verified ? `<div class="signup-verify-actions">
                        ${!e.approved ? `<button type="button" class="btn btn-secondary btn-sm" data-approve-id="${e.id}">Approve</button>` : ''}
                        ${!e.paymentVerified ? `<button type="button" class="btn btn-secondary btn-sm" data-confirm-pay-id="${e.id}" title="You found this payment in your UPI app">Confirm payment</button>` : ''}
                    </div>` : ''}
                </div>
                <select class="signup-pay-select signup-pay-${e.paymentStatus}" data-entry-id="${e.id}" aria-label="Payment status for ${escapeHtml(e.name)}">
                    ${Object.entries(SIGNUP_PAYMENT_LABELS).map(([v, l]) => `<option value="${v}" ${v === e.paymentStatus ? 'selected' : ''}>${l}</option>`).join('')}
                </select>
                ${e.addedByOrganizer ? '<span class="signup-remove-spacer"></span>' : `<button type="button" class="signup-remove" data-remove-id="${e.id}" aria-label="Remove ${escapeHtml(e.name)}">&times;</button>`}
            </li>`;
        const waitlist = entries.filter(e => e.waitlisted);

        body.innerHTML = `
            <div class="signup-summary-card">
                <div class="signup-summary-title">${escapeHtml(sheet.title)}</div>
                <div class="text-muted signup-summary-meta">${escapeHtml([when, sheet.format, sheet.duprRequired && 'DUPR game', sheet.fee].filter(Boolean).join(' · ') || 'No date or time set')}</div>
                <div class="signup-status ${sheet.open ? 'is-open' : 'is-closed'}">${sheet.open ? 'Accepting signups' : escapeHtml(sheet.closedReason || 'Closed')}</div>
                <button type="button" class="btn btn-secondary btn-sm" id="su-edit">Edit details</button>
            </div>
            <div class="form-group">
                <label for="su-link">Signup link</label>
                <input type="text" id="su-link" readonly value="${escapeHtml(link)}">
            </div>
            <div class="share-modal-actions">
                <button type="button" class="btn btn-primary" id="su-copy">Copy link</button>
                ${navigator.share ? '<button type="button" class="btn btn-secondary" id="su-share">Share…</button>' : ''}
                <a class="btn btn-secondary" href="${escapeHtml(link)}" target="_blank" rel="noopener">Open</a>
            </div>
            <button type="button" class="signup-delete-link signup-refresh-link" id="su-new-link">Make a new link (old link stops working)</button>

            <div class="signup-entries-head">
                <div class="signup-entries-title">Enrolled <span class="text-muted">${confirmed.length}${sheet.capacity ? ` / ${sheet.capacity}` : ''}${waitlist.length ? ` · ${waitlist.length} waitlist` : ''}</span></div>
                <button type="button" class="btn btn-secondary btn-sm" id="su-reload" aria-label="Refresh list">Refresh</button>
            </div>
            ${entries.length ? `<div class="signup-pay-summary">
                    <span class="signup-pay-PAID">${counts.PAID} paid</span>
                    ${counts.PAY_AT_VENUE ? `<span class="signup-pay-PAY_AT_VENUE">${counts.PAY_AT_VENUE} pay at venue</span>` : ''}
                    <span class="signup-pay-UNPAID">${counts.UNPAID} not paid</span>
                </div>` : ''}
            ${toApprove ? `<div class="signup-verify-banner">
                    <span>${toApprove} enrolment${toApprove === 1 ? '' : 's'} waiting for your approval</span>
                    <button type="button" class="btn btn-secondary btn-sm" id="su-approve-all">Approve all</button>
                </div>` : ''}
            ${sheet.pairing && entries.length ? renderTeams(entries) : ''}
            ${confirmed.length ? `<ul class="signup-entries">${confirmed.map((e, i) => row(e, i + 1)).join('')}</ul>`
                : `<p class="text-muted signup-empty">${entries.length ? 'No one is enrolled yet. Paid and Pay at venue players are enrolled; the rest wait on the waitlist.' : 'No enrolments yet. Share the link to get started.'}</p>`}
            ${waitlist.length ? `<div class="signup-waitlist-head">Waitlist</div>
                <ul class="signup-entries">${waitlist.map((e, i) => row(e, i + 1)).join('')}</ul>` : ''}
            ${canImport && entries.some(e => !e.inEvent && e.verified) ? `
                <button type="button" class="btn btn-success" id="su-import" ${toImport ? '' : 'data-waitlist-only="1"'}>
                    ${toImport ? `Add ${toImport} enrolled to event players` : 'Add waitlist to event players'}
                </button>
                <p class="share-refresh-hint">Matches your existing players by name; new names are created as players.</p>` : ''}
            ${canImport && toVerify ? `<p class="share-refresh-hint">${toVerify} enrolment${toVerify === 1 ? ' is' : 's are'} not verified yet and won't be added to the event until you approve ${toVerify === 1 ? 'it' : 'them'} and confirm any payment.</p>` : ''}
        `;

        body.querySelector('#su-edit').addEventListener('click', () => { editing = true; pendingQr = undefined; render(); });
        body.querySelector('#su-copy').addEventListener('click', () => copyShareLink(link));
        body.querySelector('#su-share')?.addEventListener('click', () => {
            const text = [sheet.title, when].filter(Boolean).join(' — ');
            navigator.share({ title: sheet.title, text: `Sign up: ${text}`, url: link }).catch(() => {});
        });
        body.querySelector('#su-new-link').addEventListener('click', async () => {
            if (!confirm('Make a new signup link? Anyone with the old link will no longer be able to open it.')) return;
            try {
                data = await api(endpoint('/refresh-link'), { method: 'POST' });
                render();
                showToast('New link created — old link revoked');
            } catch (err) { showToast(err.message, { warning: true }); }
        });
        body.querySelector('#su-reload').addEventListener('click', load);
        body.querySelectorAll('.signup-pay-select').forEach(sel => sel.addEventListener('change', async () => {
            try {
                data = await api(endpoint(`/entries/${sel.dataset.entryId}`), {
                    method: 'PATCH', body: JSON.stringify({ paymentStatus: sel.value }),
                });
                render();
            } catch (err) { showToast(err.message, { warning: true }); load(); }
        }));
        const verify = async (btn, entryId, change) => {
            const restore = setButtonLoading(btn, '…');
            try {
                data = await api(endpoint(`/entries/${entryId}`), { method: 'PATCH', body: JSON.stringify(change) });
                render();
            } catch (err) {
                if (typeof restore === 'function') restore();
                showToast(err.message, { warning: true });
            }
        };
        body.querySelectorAll('[data-approve-id]').forEach(btn => btn.addEventListener('click', () =>
            verify(btn, btn.dataset.approveId, { approved: true })));
        body.querySelectorAll('[data-confirm-pay-id]').forEach(btn => btn.addEventListener('click', () =>
            verify(btn, btn.dataset.confirmPayId, { paymentVerified: true })));
        const teamCall = async (btn, path, method, payload, { addsToEvent = false } = {}) => {
            const restore = btn && btn.tagName === 'BUTTON' ? setButtonLoading(btn, '…') : null;
            try {
                data = await api(endpoint(path), { method, ...(payload ? { body: JSON.stringify(payload) } : {}), timeoutMs: 20000 });
                render();
                if (addsToEvent) {
                    showToast('Team added to the event');
                    if (onPlayersAdded) onPlayersAdded();
                }
            } catch (err) {
                if (typeof restore === 'function') restore();
                showToast(err.message, { warning: true });
                load();
            }
        };
        body.querySelectorAll('[data-team-approve]').forEach(btn => btn.addEventListener('click', () =>
            teamCall(btn, `/pairs/${btn.dataset.teamApprove}`, 'PATCH', { approved: true }, { addsToEvent: true })));
        body.querySelectorAll('[data-unpair]').forEach(btn => btn.addEventListener('click', () =>
            teamCall(btn, `/pairs/${btn.dataset.unpair}`, 'DELETE')));
        body.querySelectorAll('[data-pair-a]').forEach(btn => btn.addEventListener('click', () =>
            teamCall(btn, '/pairs', 'POST', { entryIds: [btn.dataset.pairA, btn.dataset.pairB] })));
        body.querySelectorAll('[data-pair-for]').forEach(sel => sel.addEventListener('change', () => {
            if (sel.value) teamCall(sel, '/pairs', 'POST', { entryIds: [sel.dataset.pairFor, sel.value] });
        }));
        body.querySelector('#su-approve-all')?.addEventListener('click', async (e) => {
            if (!confirm(`Approve all ${toApprove} waiting enrolment${toApprove === 1 ? '' : 's'}? Payments still need to be confirmed one by one.`)) return;
            const restore = setButtonLoading(e.currentTarget, 'Approving…');
            try {
                const res = await api(endpoint('/approve-all'), { method: 'POST' });
                data = { sheet: res.sheet, entries: res.entries };
                render();
                showToast(`Approved ${res.approved} enrolment${res.approved === 1 ? '' : 's'}`);
            } catch (err) {
                if (typeof restore === 'function') restore();
                showToast(err.message, { warning: true });
            }
        });
        body.querySelectorAll('[data-remove-id]').forEach(btn => btn.addEventListener('click', async () => {
            const entry = data.entries.find(e => e.id === btn.dataset.removeId);
            if (!confirm(`Remove ${entry ? entry.name : 'this enrolment'} from the signup sheet?`)) return;
            try {
                data = await api(endpoint(`/entries/${btn.dataset.removeId}`), { method: 'DELETE' });
                render();
            } catch (err) { showToast(err.message, { warning: true }); }
        }));
        body.querySelector('#su-import')?.addEventListener('click', async (e) => {
            const includeWaitlist = !!e.currentTarget.dataset.waitlistOnly;
            const restore = setButtonLoading(e.currentTarget, 'Adding…');
            try {
                const res = await api(endpoint('/import'), { method: 'POST', body: JSON.stringify({ includeWaitlist }), timeoutMs: 20000 });
                data = { sheet: res.sheet, entries: res.entries };
                render();
                const skipped = res.unverified?.length ? ` · ${res.unverified.length} not verified yet, skipped` : '';
                showToast((res.added.length ? `Added ${res.added.length} player${res.added.length === 1 ? '' : 's'} to the event` : 'No verified enrolments to add') + skipped);
                if (res.added.length && onPlayersAdded) onPlayersAdded();
            } catch (err) {
                if (typeof restore === 'function') restore();
                showToast(err.message, { warning: true });
            }
        });
    }

    function render() {
        if (!data) return;
        if (!data.sheet || editing) renderForm();
        else renderOverview();
    }

    async function load() {
        try {
            data = await api(endpoint(), { timeoutMs: 12000 });
            render();
        } catch (err) {
            body.innerHTML = `<p class="text-danger">Failed to load signup sheet</p><p class="text-muted">${escapeHtml(err.message)}</p>`;
        }
    }

    load();
}

// Initialize
(function parseAuthCallback() {
    const urlParams = new URLSearchParams(window.location.search);
    const urlToken = urlParams.get('token');
    if (urlToken) {
        localStorage.setItem('gm_token', urlToken);
        const newUrl = new URL(window.location.href);
        newUrl.searchParams.delete('token');
        window.history.replaceState({}, '', newUrl.toString());
    }
})();

initWelcomeScreen();
