# King of the Courts (KOC) — Doubles

Format id: `KING_OF_COURTS`

## Rules

- Laddered doubles. Courts numbered 1 (top) … n (bottom). Minimum 3 courts; court count is fixed once the event starts.
- No "allowed games per player".
- Rounds: all courts are allotted, started and ended together (one button each).
- No scores. The winner of each court is recorded with a single click.
- Round 1: players are placed randomly; the owner can swap any two players (courts or wait areas) before starting round 1. Later rounds are fully automatic (no manual edits).
- Players cannot be added, removed, or marked Away/Retired after the event starts.

### Settings

| Setting | Options | Notes |
|---|---|---|
| Court demotion | Wait / No wait | Losers moving down sit one game in the lower court's wait area |
| Top court winner | Wait / No wait | Top court winners sit one game in the top wait area |
| Bottom court loser | Wait / No wait | Bottom court losers sit one game |
| Demote to bottom court | Wait / No wait | Forced to No wait when Court demotion or Bottom court loser is No wait |
| Crown points from round | number ≥ 1 | Top court wins from this round on earn a crown point |

### Movement each round

W(k) / L(k) = winners / losers of court k in the round just finished. WA(k) = wait area of court k.

- Court 1: W(2) + (top-wait ? WA(1) : W(1)); new WA(1) = top-wait ? W(1) : ∅
- Court k (1<k<n): W(k+1) + (demotion-wait ? WA(k) : L(k−1)); new WA(k) = demotion-wait ? L(k−1) : ∅
- Court n:
  - bottom-loser No wait: L(n−1) + L(n)
  - bottom-loser Wait, demote-to-bottom Wait: first 4 of WA(n); then L(n−1), L(n) join the end of WA(n)
  - bottom-loser Wait, demote-to-bottom No wait: L(n−1) + first 2 of WA(n); then L(n) joins the end of WA(n)
- Promotion never waits.
- WA(n) is a FIFO queue: players beyond the seat count wait there (only allowed when bottom-loser = Wait).
- Team split for each 4-player court: avoid pairing anyone with their most recent partner (they become opponents), then minimise repeat partnerships, random tie-break.

### Seats

Seats = 4n + 2·[top-wait] + 2·(n−2)·[demotion-wait] + bottom seats, where bottom seats = 0 (bottom-loser No wait), 2, or 4 (demote-to-bottom Wait).

- Players < seats → cannot start.
- Players > seats → extras queue at the bottom; requires bottom-loser = Wait.
- On mismatch the setup panel shows a warning with the recommended player count and recommended settings.
- The app picks the recommended settings automatically from the player count (re-evaluated as players are added/removed) until the owner changes a setting by hand; "Use recommended" returns to automatic. The owner reviews before starting.

Recommendation: among valid setting combinations, pick the one whose seats equal the player count exactly; otherwise the largest seat count below the player count that lets extras queue (bottom-loser Wait). Ties prefer, in order: court demotion Wait, bottom-loser Wait, top-winner Wait, demote-to-bottom Wait.

### Changing wait settings during the event

- Organisers can change the wait settings (or apply the recommended ones) at any time during the event, as long as the player count fits the new settings.
- The waiting players are moved into the new wait areas in their current order (top court first, bottom queue last): seats fill top-down and anyone left over queues at the bottom. Players on court are not moved. An unstarted allotment's cancel state is moved the same way.

### Round 1 lineup

- Round 1 only, after the event starts and before round 1 is allotted.
- Every court has 4 spots (2 on Team 1, 2 on Team 2). Every wait area has exactly the seats the settings give it (2 at the top and middle courts, 2 or 4 at the bottom; none when that wait is set to No wait). Extra players beyond the seats are not placed by hand; they queue behind the bottom seats at random.
- Tap a player, then tap a spot. A taken spot swaps the two players; a player from the Unplaced list sends the occupant back to Unplaced. Tapping Unplaced takes a player out. **Clear** empties every spot.
- **Allot Round 1** keeps every placed player in their exact spot (including side) and fills only the empty spots at random: courts first, then wait seats top-down, then the bottom queue.
- Cancelling round 1 keeps the placements. The round 1 swaps after allotting still work.

### Ranking

1. Crown points (wins on court 1 in rounds ≥ crown start round)
2. Wins on court 1, then court 2, … court n — counted from the crown start round
3. Total wins on any court from round 1

## Implementation

- `src/models/KingOfCourts.ts` — pure engine: settings normalisation, seat capacity, recommendation, round-1 seeding, next-round computation, team split, standings.
- `src/services/KingOfCourtsService.ts` — applies the engine to an `Event`: allot / cancel / swap / start / set winner / end round.
- `Event.koc` — `{ settings, autoSettings, round, waitAreas, prevWaitAreas }`; `Game.roundNumber`, `Game.winnerTeam`.
- DB: `events.koc_state` (JSON), `games.round_number`, `games.winner_team`.
- Routes (`src/routes/kocRoutes.ts`, under `/events/:eventId/koc`): `POST allot`, `DELETE allot`, `POST swap`, `POST start`, `POST games/:gameId/winner`, `POST end-round`; `PATCH /events/:id` accepts `kocSettings` before start.
- Existing per-court game routes reject KOC events; adding players / status changes after start are rejected.
- Frontend: format option + crown round on create; ladder setup panel before start; ladder Courts tab with round controls, winner buttons, wait areas and queue; KOC leaderboard; games list shows winner instead of score; Excel export adapted (no DUPR sheet).
- Tests: engine invariants for every settings combination, recommendation, splits, standings; service flow.
