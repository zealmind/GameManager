"use strict";
/**
 * King of the Courts — pure ladder engine (no I/O).
 *
 * Courts are numbered 1 (top) … n (bottom). Each round every court plays one
 * doubles game; winners move up, losers move down, and wait areas hold players
 * who sit out a game according to the event settings.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_KOC_SETTINGS = exports.KOC_MIN_COURTS = void 0;
exports.createKocState = createKocState;
exports.normalizeKocSettings = normalizeKocSettings;
exports.waitSeatsForCourt = waitSeatsForCourt;
exports.seatCapacity = seatCapacity;
exports.checkPlayerCount = checkPlayerCount;
exports.recommendKocSettings = recommendKocSettings;
exports.minimumPlayers = minimumPlayers;
exports.seedFirstRound = seedFirstRound;
exports.computeNextLineup = computeNextLineup;
exports.splitKocTeams = splitKocTeams;
exports.buildPartnerHistory = buildPartnerHistory;
exports.computeKocStandings = computeKocStandings;
exports.KOC_MIN_COURTS = 3;
exports.DEFAULT_KOC_SETTINGS = {
    courtDemotionWait: true,
    topWinnerWait: true,
    bottomLoserWait: true,
    demoteToBottomWait: true,
    crownStartRound: 1,
};
function createKocState(settings) {
    return {
        settings: normalizeKocSettings({ ...exports.DEFAULT_KOC_SETTINGS, ...(settings || {}) }),
        autoSettings: true,
        round: 0,
        waitAreas: {},
    };
}
/** Apply the dependency rule: demote-to-bottom wait requires both demotion wait and bottom-loser wait. */
function normalizeKocSettings(s) {
    const crown = Number.isInteger(s.crownStartRound) && s.crownStartRound >= 1 ? s.crownStartRound : 1;
    return {
        courtDemotionWait: !!s.courtDemotionWait,
        topWinnerWait: !!s.topWinnerWait,
        bottomLoserWait: !!s.bottomLoserWait,
        demoteToBottomWait: !!s.demoteToBottomWait && !!s.courtDemotionWait && !!s.bottomLoserWait,
        crownStartRound: crown,
    };
}
/** Nominal wait seats for a court (bottom court may additionally queue extra players). */
function waitSeatsForCourt(settings, courts, courtId) {
    const s = normalizeKocSettings(settings);
    if (courtId === 1)
        return s.topWinnerWait ? 2 : 0;
    if (courtId === courts) {
        if (!s.bottomLoserWait)
            return 0;
        return s.demoteToBottomWait ? 4 : 2;
    }
    return s.courtDemotionWait ? 2 : 0;
}
/** Exact number of players needed to fill every court and every wait seat. */
function seatCapacity(settings, courts) {
    let total = courts * 4;
    for (let c = 1; c <= courts; c++)
        total += waitSeatsForCourt(settings, courts, c);
    return total;
}
function checkPlayerCount(settings, courts, players) {
    const s = normalizeKocSettings(settings);
    const seats = seatCapacity(s, courts);
    if (courts < exports.KOC_MIN_COURTS) {
        return { ok: false, seats, players, extras: 0, error: `King of the Courts needs at least ${exports.KOC_MIN_COURTS} courts` };
    }
    if (players < seats) {
        return { ok: false, seats, players, extras: 0, error: `These settings need ${seats} players (${players} registered)` };
    }
    if (players > seats && !s.bottomLoserWait) {
        return {
            ok: false,
            seats,
            players,
            extras: 0,
            error: `These settings need exactly ${seats} players (${players} registered). Extra players can only queue when Bottom court loser is set to Wait`,
        };
    }
    return { ok: true, seats, players, extras: players - seats };
}
/** All distinct valid wait-setting combinations. */
function settingCombinations(crownStartRound) {
    const out = [];
    for (const courtDemotionWait of [true, false]) {
        for (const bottomLoserWait of [true, false]) {
            for (const topWinnerWait of [true, false]) {
                const dbOptions = courtDemotionWait && bottomLoserWait ? [true, false] : [false];
                for (const demoteToBottomWait of dbOptions) {
                    out.push({ courtDemotionWait, bottomLoserWait, topWinnerWait, demoteToBottomWait, crownStartRound });
                }
            }
        }
    }
    return out;
}
function preferenceScore(s) {
    return (s.courtDemotionWait ? 8 : 0) + (s.bottomLoserWait ? 4 : 0) + (s.topWinnerWait ? 2 : 0) + (s.demoteToBottomWait ? 1 : 0);
}
/**
 * Recommend wait settings for a player count. Prefers an exact seat match; otherwise the
 * largest seat count below the player count that lets extras queue at the bottom.
 * Returns null when no combination fits (too few players).
 */
function recommendKocSettings(courts, players, crownStartRound = 1) {
    const combos = settingCombinations(crownStartRound);
    const byPreference = (a, b) => preferenceScore(b) - preferenceScore(a);
    const exact = combos.filter(c => seatCapacity(c, courts) === players).sort(byPreference);
    if (exact.length)
        return exact[0];
    const queueing = combos
        .filter(c => c.bottomLoserWait && seatCapacity(c, courts) < players)
        .sort((a, b) => (seatCapacity(b, courts) - seatCapacity(a, courts)) || byPreference(a, b));
    return queueing[0] || null;
}
/** Smallest player count that can run with the given settings. */
function minimumPlayers(settings, courts) {
    return seatCapacity(settings, courts);
}
function shuffle(items, rng) {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}
/** Round 1: random placement on courts, then wait seats top-down, extras queue at the bottom. */
function seedFirstRound(settings, courts, playerIds, rng = Math.random) {
    const check = checkPlayerCount(settings, courts, playerIds.length);
    if (!check.ok)
        throw new Error(check.error);
    const order = shuffle(playerIds, rng);
    const courtPlayers = {};
    const waitAreas = {};
    let i = 0;
    for (let c = 1; c <= courts; c++) {
        courtPlayers[c] = order.slice(i, i + 4);
        i += 4;
    }
    for (let c = 1; c <= courts; c++) {
        const seats = waitSeatsForCourt(settings, courts, c);
        waitAreas[c] = order.slice(i, i + seats);
        i += seats;
    }
    // Extras join the bottom queue
    waitAreas[courts] = [...waitAreas[courts], ...order.slice(i)];
    return { courtPlayers, waitAreas };
}
/** Compute who plays where in the next round from the last round's results. */
function computeNextLineup(settings, courts, results, waitAreas) {
    const s = normalizeKocSettings(settings);
    const W = new Map();
    const L = new Map();
    for (const r of results) {
        W.set(r.courtId, [...r.winners]);
        L.set(r.courtId, [...r.losers]);
    }
    for (let c = 1; c <= courts; c++) {
        if (!W.has(c) || !L.has(c))
            throw new Error(`Missing result for court ${c}`);
        if (W.get(c).length !== 2 || L.get(c).length !== 2)
            throw new Error(`Court ${c} must have 2 winners and 2 losers`);
    }
    const wa = (c) => [...(waitAreas[c] || [])];
    const courtPlayers = {};
    const nextWait = {};
    // Top court
    if (s.topWinnerWait) {
        courtPlayers[1] = [...W.get(2), ...wa(1)];
        nextWait[1] = W.get(1);
    }
    else {
        courtPlayers[1] = [...W.get(2), ...W.get(1)];
        nextWait[1] = [];
    }
    // Middle courts
    for (let k = 2; k < courts; k++) {
        if (s.courtDemotionWait) {
            courtPlayers[k] = [...W.get(k + 1), ...wa(k)];
            nextWait[k] = L.get(k - 1);
        }
        else {
            courtPlayers[k] = [...W.get(k + 1), ...L.get(k - 1)];
            nextWait[k] = [];
        }
    }
    // Bottom court (wait area is a FIFO queue that may hold extra players)
    const n = courts;
    const queue = wa(n);
    if (!s.bottomLoserWait) {
        courtPlayers[n] = [...L.get(n - 1), ...L.get(n)];
        nextWait[n] = queue; // always empty when settings are valid
    }
    else if (s.demoteToBottomWait) {
        courtPlayers[n] = queue.slice(0, 4);
        nextWait[n] = [...queue.slice(4), ...L.get(n - 1), ...L.get(n)];
    }
    else {
        courtPlayers[n] = [...L.get(n - 1), ...queue.slice(0, 2)];
        nextWait[n] = [...queue.slice(2), ...L.get(n)];
    }
    for (let c = 1; c <= courts; c++) {
        if (courtPlayers[c].length !== 4) {
            throw new Error(`Court ${c} would have ${courtPlayers[c].length} players; check the player count and wait settings`);
        }
    }
    return { courtPlayers, waitAreas: nextWait };
}
function pairKey(a, b) {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
}
/**
 * Split four players into two teams. Never pair a player with their most recent
 * partner when avoidable, then minimise repeat partnerships, random tie-break.
 */
function splitKocTeams(players, lastPartner, partnerCounts, rng = Math.random) {
    if (players.length !== 4)
        throw new Error('A court needs exactly 4 players');
    const [a, b, c, d] = players;
    const partitions = [
        { team1: [a, b], team2: [c, d] },
        { team1: [a, c], team2: [b, d] },
        { team1: [a, d], team2: [b, c] },
    ];
    const teamPenalty = ([x, y]) => (lastPartner.get(x) === y || lastPartner.get(y) === x ? 1000 : 0) + (partnerCounts.get(pairKey(x, y)) || 0);
    const scored = partitions.map(p => ({ p, score: teamPenalty(p.team1) + teamPenalty(p.team2), tie: rng() }));
    scored.sort((x, y) => (x.score - y.score) || (x.tie - y.tie));
    return scored[0].p;
}
/** Most recent partner per player and partnership counts, from completed games in round order. */
function buildPartnerHistory(games) {
    const lastPartner = new Map();
    const partnerCounts = new Map();
    const ordered = [...games].sort((x, y) => (x.roundNumber || 0) - (y.roundNumber || 0));
    for (const g of ordered) {
        for (const team of [g.players.team1, g.players.team2]) {
            if (team.length !== 2)
                continue;
            const [x, y] = team;
            lastPartner.set(x, y);
            lastPartner.set(y, x);
            const key = pairKey(x, y);
            partnerCounts.set(key, (partnerCounts.get(key) || 0) + 1);
        }
    }
    return { lastPartner, partnerCounts };
}
function computeKocStandings(games, playerIds, courts, crownStartRound) {
    const map = new Map();
    for (const id of playerIds) {
        map.set(id, { playerId: id, crownPoints: 0, courtWins: new Array(courts + 1).fill(0), totalWins: 0, gamesPlayed: 0 });
    }
    for (const g of games) {
        if (!g.completed || !g.winnerTeam)
            continue;
        const winners = g.winnerTeam === 1 ? g.players.team1 : g.players.team2;
        const round = g.roundNumber || 0;
        for (const pid of [...g.players.team1, ...g.players.team2]) {
            const s = map.get(pid);
            if (s)
                s.gamesPlayed++;
        }
        for (const pid of winners) {
            const s = map.get(pid);
            if (!s)
                continue;
            s.totalWins++;
            if (round >= crownStartRound) {
                if (g.courtId >= 1 && g.courtId <= courts)
                    s.courtWins[g.courtId]++;
                if (g.courtId === 1)
                    s.crownPoints++;
            }
        }
    }
    const list = [...map.values()];
    list.sort((a, b) => {
        if (b.crownPoints !== a.crownPoints)
            return b.crownPoints - a.crownPoints;
        for (let c = 1; c <= courts; c++) {
            if (b.courtWins[c] !== a.courtWins[c])
                return b.courtWins[c] - a.courtWins[c];
        }
        return b.totalWins - a.totalWins;
    });
    return list;
}
//# sourceMappingURL=KingOfCourts.js.map