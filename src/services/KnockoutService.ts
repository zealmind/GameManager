import type { Event, KnockoutFormat } from '../models/Event';
import { createGame, type Game, type KnockoutStage } from '../models/Game';

/**
 * Knockouts for fixed partner doubles and singles round robin.
 *
 * The bracket is not stored match by match: the event keeps only the chosen format and
 * the seeds, and every knockout game carries its stage. Who plays whom is worked out
 * from those, so editing a result or cancelling an allotment can never leave a stale bracket.
 */

export const KNOCKOUT_FORMATS: KnockoutFormat[] = ['FINAL', 'SEMIFINAL', 'ELIMINATOR'];

/** Teams needed for each format. */
export const KNOCKOUT_TEAMS: Record<KnockoutFormat, number> = { FINAL: 2, SEMIFINAL: 4, ELIMINATOR: 3 };

export const KNOCKOUT_STAGE_LABELS: Record<KnockoutStage, string> = {
  SF1: 'Semi-final 1',
  SF2: 'Semi-final 2',
  EL: 'Eliminator',
  '3P': '3rd place',
  F: 'Final',
};

export interface LeagueStanding {
  teamId: string;
  played: number;
  wins: number;
  losses: number;
  scoreDiff: number;
  pointsFor: number;
}

export interface KnockoutMatch {
  stage: KnockoutStage;
  /** Team ids; undefined until the earlier match is decided. */
  team1?: string;
  team2?: string;
  /** Latest game for this stage: the active one, or else the completed one. */
  game?: Game;
  winner?: string;
  loser?: string;
}

/**
 * Knockouts run for formats with fixed sides: fixed partner doubles (a side is a team)
 * and singles round robin (a side is one player). "Team" below means either.
 */
export function supportsKnockouts(event: Event): boolean {
  return event.isFixedPartnerDoubles() || event.isSinglesRoundRobin();
}

/** What one knockout side is called in messages. */
export function knockoutEntryNoun(event: Event, count: number): string {
  const singular = event.isSinglesRoundRobin() ? 'player' : 'team';
  return count === 1 ? singular : `${singular}s`;
}

/** A side's id: the team key for a pair, the player id in singles. */
export function sideTeamId(side: string[]): string {
  const [a, b] = side;
  if (b === undefined) return a;
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** Knockout sides of the event (teams, or players in singles), retired ones left out, in registration order. */
function knockoutEntries(event: Event): string[] {
  if (event.isSinglesRoundRobin()) {
    return Array.from(event.registrations.values()).filter(r => r.status !== 'RETIRED').map(r => r.playerId);
  }
  return event.getTeams().filter(t => t.status !== 'RETIRED').map(t => t.id);
}

/**
 * League standings from qualification games only (knockout games are left out).
 * Order: wins, then point difference, then points scored; ties keep registration order.
 * Matches the in-event leaderboard. Retired teams/players are left out.
 */
export function leagueStandings(event: Event): LeagueStanding[] {
  const stats = new Map<string, LeagueStanding>(
    knockoutEntries(event).map(id => [id, { teamId: id, played: 0, wins: 0, losses: 0, scoreDiff: 0, pointsFor: 0 }]),
  );
  for (const g of event.gameHistory) {
    if (g.knockoutStage || !g.scores || g.scores.length < 2) continue;
    const s1 = stats.get(sideTeamId(g.players.team1));
    const s2 = stats.get(sideTeamId(g.players.team2));
    const [a, b] = g.scores;
    if (g.forfeit === 'both') {
      // Both teams absent: both lose 5-11.
      for (const s of [s1, s2]) {
        if (!s) continue;
        s.played++;
        s.losses++;
        s.scoreDiff -= 6;
        s.pointsFor += 5;
      }
      continue;
    }
    if (s1) {
      s1.played++;
      s1.pointsFor += a;
      s1.scoreDiff += a - b;
      if (a > b) s1.wins++; else if (b > a) s1.losses++;
    }
    if (s2) {
      s2.played++;
      s2.pointsFor += b;
      s2.scoreDiff += b - a;
      if (b > a) s2.wins++; else if (a > b) s2.losses++;
    }
  }
  return [...stats.values()]
    .filter(s => s.played > 0)
    .sort((x, y) => (y.wins - x.wins) || (y.scoreDiff - x.scoreDiff) || (y.pointsFor - x.pointsFor));
}

function stageGame(event: Event, stage: KnockoutStage): Game | undefined {
  const active = event.games.find(g => !g.completed && g.knockoutStage === stage);
  if (active) return active;
  for (let i = event.gameHistory.length - 1; i >= 0; i--) {
    if (event.gameHistory[i].knockoutStage === stage) return event.gameHistory[i];
  }
  return undefined;
}

function decide(match: KnockoutMatch): KnockoutMatch {
  const g = match.game;
  if (!g || !g.completed || !g.scores || g.scores[0] === g.scores[1]) return match;
  const t1 = sideTeamId(g.players.team1);
  const t2 = sideTeamId(g.players.team2);
  const team1Won = g.scores[0] > g.scores[1];
  return { ...match, winner: team1Won ? t1 : t2, loser: team1Won ? t2 : t1 };
}

function match(event: Event, stage: KnockoutStage, team1?: string, team2?: string): KnockoutMatch {
  return decide({ stage, team1, team2, game: stageGame(event, stage) });
}

/** The bracket as it stands, in playing order. Empty when knockouts have not started. */
export function knockoutMatches(event: Event): KnockoutMatch[] {
  const ko = event.knockout;
  if (!ko) return [];
  const [s1, s2, s3, s4] = ko.seeds;
  if (ko.format === 'FINAL') {
    return [match(event, 'F', s1, s2)];
  }
  if (ko.format === 'ELIMINATOR') {
    const el = match(event, 'EL', s2, s3);
    return [el, match(event, 'F', s1, el.winner)];
  }
  const sf1 = match(event, 'SF1', s1, s4);
  const sf2 = match(event, 'SF2', s2, s3);
  const list = [sf1, sf2];
  if (ko.thirdPlace) list.push(match(event, '3P', sf1.loser, sf2.loser));
  list.push(match(event, 'F', sf1.winner, sf2.winner));
  return list;
}

/** Stages whose teams come from this stage's result. */
export function dependentStages(stage: KnockoutStage): KnockoutStage[] {
  if (stage === 'SF1' || stage === 'SF2') return ['F', '3P'];
  if (stage === 'EL') return ['F'];
  return [];
}

export interface KnockoutPlacements {
  first?: string;
  second?: string;
  /** One team for a 3rd place match or eliminator; both losing semi-finalists otherwise. */
  third: string[];
}

export function knockoutPlacements(event: Event, matches = knockoutMatches(event)): KnockoutPlacements {
  const byStage = new Map(matches.map(m => [m.stage, m]));
  const final = byStage.get('F');
  const out: KnockoutPlacements = { first: final?.winner, second: final?.loser, third: [] };
  const ko = event.knockout;
  if (ko?.format === 'ELIMINATOR') {
    const loser = byStage.get('EL')?.loser;
    if (loser) out.third = [loser];
  } else if (ko?.format === 'SEMIFINAL') {
    if (ko.thirdPlace) {
      const winner = byStage.get('3P')?.winner;
      if (winner) out.third = [winner];
    } else {
      out.third = [byStage.get('SF1')?.loser, byStage.get('SF2')?.loser].filter((t): t is string => !!t);
    }
  }
  return out;
}

/** Every knockout match has been played. */
export function knockoutsComplete(event: Event): boolean {
  const matches = knockoutMatches(event);
  return matches.length > 0 && matches.every(m => !!m.winner);
}

/** A match that has both teams, no game yet, and neither team on court. */
function readyMatches(event: Event): KnockoutMatch[] {
  const busy = new Set<string>();
  for (const g of event.games) {
    if (g.completed) continue;
    busy.add(sideTeamId(g.players.team1));
    busy.add(sideTeamId(g.players.team2));
  }
  const matches = knockoutMatches(event).filter(m =>
    m.team1 && m.team2 && !m.game && !busy.has(m.team1) && !busy.has(m.team2));
  // With two or more courts the final takes court 1 and the 3rd place match the next court.
  // On a single court the 3rd place match is played first, so the final closes the event.
  const order: KnockoutStage[] = event.courts >= 2 ? ['SF1', 'SF2', 'EL', 'F', '3P'] : ['SF1', 'SF2', 'EL', '3P', 'F'];
  return matches.sort((a, b) => order.indexOf(a.stage) - order.indexOf(b.stage));
}

function teamPlayers(event: Event, teamId: string): string[] {
  if (event.isSinglesRoundRobin()) return [teamId];
  const team = event.getTeams().find(t => t.id === teamId);
  return team ? [...team.playerIds] : teamId.split('|');
}

function freeCourts(event: Event): number[] {
  const taken = new Set(event.games.filter(g => !g.completed).map(g => g.courtId));
  const free: number[] = [];
  for (let c = 1; c <= event.courts; c++) if (!taken.has(c)) free.push(c);
  return free;
}

function allot(event: Event, m: KnockoutMatch, courtId: number): Game {
  const game = createGame(event.id, courtId, teamPlayers(event, m.team1!), teamPlayers(event, m.team2!));
  game.knockoutStage = m.stage;
  for (const teamId of [m.team1!, m.team2!]) {
    event.setTeamStatus(teamPlayers(event, teamId)[0], 'PLAYING');
  }
  event.games.push(game);
  return game;
}

/** Put every ready knockout match on a free court, lowest court first. Returns the new games. */
export function allotReadyKnockouts(event: Event): Game[] {
  if (!event.knockout || event.isEnded()) return [];
  const created: Game[] = [];
  for (const m of readyMatches(event)) {
    const court = freeCourts(event)[0];
    if (court === undefined) break;
    created.push(allot(event, m, court));
  }
  return created;
}

/**
 * Knockout snapshot for the client (fixed partner doubles and singles).
 * Before knockouts start it carries just the league ranking, used to preview who qualifies.
 */
export function buildKnockoutSummary(event: Event): any {
  if (!supportsKnockouts(event)) return undefined;
  const ranked = leagueStandings(event).map(s => s.teamId);
  const ko = event.knockout;
  if (!ko) return { active: false, ranked };
  const matches = knockoutMatches(event);
  const anyPlayed = [...event.games, ...event.gameHistory].some(g => g.knockoutStage && (g.started || g.completed));
  return {
    active: true,
    ranked,
    format: ko.format,
    thirdPlace: ko.thirdPlace,
    seeds: ko.seeds,
    startedAt: ko.startedAt,
    matches: matches.map(m => ({
      stage: m.stage,
      label: KNOCKOUT_STAGE_LABELS[m.stage],
      team1: m.team1 || null,
      team2: m.team2 || null,
      gameId: m.game?.id || null,
      courtId: m.game?.courtId || null,
      started: !!m.game?.started,
      completed: !!m.game?.completed,
      // Scores in team1/team2 order of this match (a game's sides follow the same order).
      scores: m.game?.scores || null,
      winner: m.winner || null,
      loser: m.loser || null,
    })),
    placements: knockoutPlacements(event, matches),
    complete: matches.every(m => !!m.winner),
    canCancel: !anyPlayed,
  };
}

/** Put the next ready knockout match on one court (the court's Auto Allot button). */
export function allotKnockoutOnCourt(event: Event, courtId: number): { game?: Game; reason?: string } {
  if (event.games.some(g => !g.completed && g.courtId === courtId)) {
    return { reason: `Court ${courtId} is already allotted` };
  }
  const next = readyMatches(event)[0];
  if (next) return { game: allot(event, next, courtId) };
  if (knockoutsComplete(event)) return { reason: 'Knockouts are complete — end the event when you are ready' };
  return { reason: 'Waiting for the current knockout match to finish' };
}
