"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getKocPhase = getKocPhase;
exports.allotKocRound = allotKocRound;
exports.cancelKocAllotment = cancelKocAllotment;
exports.swapKocPlayers = swapKocPlayers;
exports.startKocRound = startKocRound;
exports.setKocWinner = setKocWinner;
exports.endKocRound = endKocRound;
exports.buildKocSummary = buildKocSummary;
const Game_1 = require("../models/Game");
const KingOfCourts_1 = require("../models/KingOfCourts");
function fail(error) {
    return { ok: false, error };
}
function getKocPhase(event) {
    const active = event.games.filter(g => !g.completed);
    if (active.length === 0)
        return 'IDLE';
    return active.some(g => g.started) ? 'PLAYING' : 'ALLOTTED';
}
function activeGames(event) {
    return event.games.filter(g => !g.completed).sort((a, b) => a.courtId - b.courtId);
}
function requireRunning(event) {
    if (!event.isKingOfCourts())
        return fail('This event is not King of the Courts');
    if (!event.isStarted())
        return fail('Event has not started yet');
    if (event.isEnded())
        return fail('Event has ended');
    return { ok: true };
}
function cloneWaitAreas(w) {
    const out = {};
    for (const [k, v] of Object.entries(w || {}))
        out[Number(k)] = [...v];
    return out;
}
/** Allot the next round on every court (round 1 is random; later rounds follow the ladder). */
function allotKocRound(event, rng = Math.random) {
    const running = requireRunning(event);
    if (!running.ok)
        return running;
    if (getKocPhase(event) !== 'IDLE')
        return fail('The current round has not finished yet');
    const state = event.getKocState();
    const courts = event.courts;
    let lineup;
    try {
        if (state.round === 0) {
            lineup = (0, KingOfCourts_1.seedFirstRound)(state.settings, courts, Array.from(event.registrations.keys()), rng);
        }
        else {
            const results = buildRoundResults(event, state.round);
            lineup = (0, KingOfCourts_1.computeNextLineup)(state.settings, courts, results, state.waitAreas);
        }
    }
    catch (err) {
        return fail(err?.message || 'Could not allot the round');
    }
    const { lastPartner, partnerCounts } = (0, KingOfCourts_1.buildPartnerHistory)(event.gameHistory);
    const nextRound = state.round + 1;
    const newGames = [];
    for (let c = 1; c <= courts; c++) {
        const { team1, team2 } = (0, KingOfCourts_1.splitKocTeams)(lineup.courtPlayers[c], lastPartner, partnerCounts, rng);
        const game = (0, Game_1.createGame)(event.id, c, team1, team2);
        game.roundNumber = nextRound;
        newGames.push(game);
    }
    state.prevWaitAreas = cloneWaitAreas(state.waitAreas);
    state.waitAreas = lineup.waitAreas;
    state.round = nextRound;
    event.games = [...event.games.filter(g => g.completed), ...newGames];
    syncStatuses(event);
    return { ok: true };
}
function buildRoundResults(event, round) {
    const games = event.gameHistory.filter(g => g.roundNumber === round);
    return games.map(g => {
        if (!g.winnerTeam)
            throw new Error(`Court ${g.courtId} has no winner for round ${round}`);
        const winners = g.winnerTeam === 1 ? g.players.team1 : g.players.team2;
        const losers = g.winnerTeam === 1 ? g.players.team2 : g.players.team1;
        return { courtId: g.courtId, winners: [...winners], losers: [...losers] };
    });
}
/** Undo an allotment that has not started. */
function cancelKocAllotment(event) {
    const running = requireRunning(event);
    if (!running.ok)
        return running;
    if (getKocPhase(event) !== 'ALLOTTED')
        return fail('There is no unstarted allotment to cancel');
    const state = event.getKocState();
    event.games = event.games.filter(g => g.completed);
    state.waitAreas = cloneWaitAreas(state.prevWaitAreas || {});
    state.prevWaitAreas = undefined;
    state.round = Math.max(0, state.round - 1);
    syncStatuses(event);
    return { ok: true };
}
function findSlot(event, playerId) {
    for (const game of activeGames(event)) {
        for (const team of ['team1', 'team2']) {
            const index = game.players[team].indexOf(playerId);
            if (index >= 0)
                return { kind: 'game', game, team, index };
        }
    }
    const waits = event.getKocState().waitAreas;
    for (const [court, ids] of Object.entries(waits)) {
        const index = ids.indexOf(playerId);
        if (index >= 0)
            return { kind: 'wait', courtId: Number(court), index };
    }
    return null;
}
function writeSlot(event, slot, playerId) {
    if (slot.kind === 'game') {
        slot.game.players[slot.team][slot.index] = playerId;
    }
    else {
        event.getKocState().waitAreas[slot.courtId][slot.index] = playerId;
    }
}
/** Round 1 only: swap any two players between courts, sides and wait areas before starting. */
function swapKocPlayers(event, playerA, playerB) {
    const running = requireRunning(event);
    if (!running.ok)
        return running;
    const state = event.getKocState();
    if (state.round !== 1 || getKocPhase(event) !== 'ALLOTTED') {
        return fail('Players can only be adjusted in round 1 before it starts');
    }
    if (playerA === playerB)
        return fail('Choose two different players');
    const a = findSlot(event, playerA);
    const b = findSlot(event, playerB);
    if (!a || !b)
        return fail('Player is not placed in this round');
    writeSlot(event, a, playerB);
    writeSlot(event, b, playerA);
    syncStatuses(event);
    return { ok: true };
}
function startKocRound(event) {
    const running = requireRunning(event);
    if (!running.ok)
        return running;
    if (getKocPhase(event) !== 'ALLOTTED')
        return fail('Allot the round before starting it');
    const now = new Date();
    for (const game of activeGames(event)) {
        game.gameNumber = event.nextGameNumber++;
        game.started = true;
        game.startedAt = now;
    }
    return { ok: true };
}
/**
 * Record (or clear with null) the winner of a court. Allowed while the round is in
 * progress, or for the last finished round until the next round is allotted.
 */
function setKocWinner(event, gameId, team) {
    const running = requireRunning(event);
    if (!running.ok)
        return running;
    const phase = getKocPhase(event);
    const state = event.getKocState();
    const active = event.games.find(g => g.id === gameId && !g.completed);
    if (active) {
        if (!active.started)
            return fail('Start the round before recording winners');
        if (team === null)
            delete active.winnerTeam;
        else
            active.winnerTeam = team;
        return { ok: true, game: active };
    }
    const done = event.gameHistory.find(g => g.id === gameId);
    if (!done)
        return fail('Game not found');
    if (phase !== 'IDLE' || done.roundNumber !== state.round) {
        return fail('Only the last finished round can be corrected, before the next round is allotted');
    }
    if (team === null)
        return fail('A finished game must have a winner');
    if (done.winnerTeam !== team) {
        done.winnerTeam = team;
        const copy = event.games.find(g => g.id === gameId);
        if (copy)
            copy.winnerTeam = team;
        rebuildPlayerTallies(event);
    }
    return { ok: true, game: done };
}
/** End the round on all courts. Every court must have a winner. */
function endKocRound(event) {
    const running = requireRunning(event);
    if (!running.ok)
        return running;
    if (getKocPhase(event) !== 'PLAYING')
        return fail('The round has not started');
    const games = activeGames(event);
    const missing = games.filter(g => !g.winnerTeam).map(g => g.courtId);
    if (missing.length) {
        return fail(`Pick the winner on court${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`);
    }
    const now = new Date();
    for (const game of games) {
        game.completed = true;
        game.completedAt = now;
        event.gameHistory.push({
            ...game,
            players: { team1: [...game.players.team1], team2: [...game.players.team2] },
        });
    }
    event.games = event.games.filter(g => !g.completed);
    event.getKocState().prevWaitAreas = undefined;
    rebuildPlayerTallies(event);
    syncStatuses(event);
    return { ok: true };
}
/** Recompute games played and partner lists from history. */
function rebuildPlayerTallies(event) {
    for (const reg of event.registrations.values()) {
        reg.gamesPlayedCount = 0;
        reg.partners = [];
    }
    for (const g of event.gameHistory) {
        for (const team of [g.players.team1, g.players.team2]) {
            for (const pid of team) {
                const reg = event.registrations.get(pid);
                if (!reg)
                    continue;
                reg.gamesPlayedCount++;
                for (const mate of team) {
                    if (mate !== pid && !reg.partners.includes(mate))
                        reg.partners.push(mate);
                }
            }
        }
    }
}
/** PLAYING for players on a court in the current allotment, WAITING otherwise. */
function syncStatuses(event) {
    const onCourt = new Set();
    for (const g of event.games.filter(x => !x.completed)) {
        for (const pid of [...g.players.team1, ...g.players.team2])
            onCourt.add(pid);
    }
    for (const reg of event.registrations.values()) {
        reg.status = onCourt.has(reg.playerId) ? 'PLAYING' : 'WAITING';
    }
}
/** Everything the UI needs about the ladder. */
function buildKocSummary(event) {
    const state = event.getKocState();
    const players = event.registrations.size;
    const check = (0, KingOfCourts_1.checkPlayerCount)(state.settings, event.courts, players);
    const waitSeats = {};
    const waitAreas = {};
    for (let c = 1; c <= event.courts; c++) {
        waitSeats[c] = (0, KingOfCourts_1.waitSeatsForCourt)(state.settings, event.courts, c);
        waitAreas[c] = [...(state.waitAreas[c] || [])];
    }
    return {
        settings: state.settings,
        autoSettings: state.autoSettings,
        round: state.round,
        phase: getKocPhase(event),
        seats: (0, KingOfCourts_1.seatCapacity)(state.settings, event.courts),
        waitSeats,
        playerCount: { ok: check.ok, error: check.error, extras: check.extras },
        recommended: (0, KingOfCourts_1.recommendKocSettings)(event.courts, players, state.settings.crownStartRound),
        waitAreas,
        standings: (0, KingOfCourts_1.computeKocStandings)(event.gameHistory, Array.from(event.registrations.keys()), event.courts, state.settings.crownStartRound),
    };
}
//# sourceMappingURL=KingOfCourtsService.js.map