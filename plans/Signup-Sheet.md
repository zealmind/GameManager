# Event Signup Sheet

A public link where people enrol for an event — no login needed.

## Organiser (event owner or moderator)

- Event header → clipboard icon → **Signup sheet**.
- Fields: title (defaults to event name), date, time, format (defaults to event format), details, fee, spots (optional capacity), payment QR image (optional), payment note (optional, e.g. UPI ID), accepting signups on/off.
- Copy / Share / Open the link; **Make a new link** revokes the old one.
- Enrolment list with full phone numbers (tap to call), payment status dropdown (Paid / Pay at venue / Not paid), remove.
- **Pay at venue** is organiser-only and counts as enrolled, like Paid. Switching between Paid and Pay at venue keeps the spot. Visitors can't choose it, but can keep it when editing their own entry.
- **Add N enrolled to event players** (owner only; not for fixed-partner events or a started King of the Courts event): matches the owner's players by name, creates the missing ones, skips anyone already in the event. Waitlisted people are added only through a separate button.
- **Players added on the event page appear on the sheet** as Not paid (so on the Waitlist) until the organiser marks them Paid. They are synced whenever the sheet is viewed: matched to an existing entry by name, renamed with the player, and removed when the player leaves the event (they can't be removed from the sheet directly). If one of them later enrols through the link, the signup replaces their row and keeps a Paid mark. They show "Added by organiser" in place of a phone number.
- **Organiser verification.** Every enrolment through the link starts **Needs approval**, and a self-reported Paid starts **Payment unconfirmed**. Unverified entries keep their place (a paid one still holds a spot) but are flagged on the sheet, on the public page (UNVERIFIED) and on the player's home. The organiser taps **Approve** / **Confirm payment** per row, or **Approve all** (payments are always confirmed one by one, against the UPI ref). A payment status the organiser sets is confirmed already; organiser-added rows are approved already, and a signup that takes over one keeps that approval.
- Re-verification: a guest changing their name, phone or DUPR ID needs approving again; changing the payment status or UPI ref needs the payment confirming again.
- **Add N enrolled to event players** skips unverified entries and reports them (`unverified` in the response). Enrolments saved before verification existed count as verified.
- **Fixed partner events — teams.** Players request a partner from the **Looking for a partner** list — a **Request to pair** button next to each player (one request at a time: a new one replaces the old after a confirm; Cancel withdraws it; not possible once in a team). Only the player and the organiser see requests, and the organiser decides. Players may also give their DUPR rating (self-reported, 1–8, shown publicly to help pairing). In the sheet's **Teams** panel the organiser pairs people ("Pair with…", or a one-tap suggestion for the picked partner, or a typed name that has since enrolled; "Picked each other" marks mutual picks), **Approve & add to event** (also approves both players) and **Unpair** to re-pair. Approving puts the team straight into the event as a fixed partner team — players matched like the import (signed-in person's own player, else the organiser's player by DUPR ID then name, else a new one with the guest's phone) — and it is then locked to the event (change it in the Players tab). Refused, and not approved, when the event has ended or either player is already in another team on the event. A team later removed on the Players tab shows **Add to event** to put it back. A teammate changing their name/phone/DUPR ID undoes the team's approval. A teammate withdrawing (or being removed by the organiser) breaks the team: if it was in the event, the team comes out of the event and the partner goes back to **Looking for a partner**, still approved (an organiser-added partner is kept on the sheet as an ordinary enrolment). Blocked once the event has started. Requests for someone who withdraws are dropped. Teams made on the event page show on the sheet as approved and locked (change them in the Players tab); a signup that takes over an organiser row keeps its team. The public page (and the organiser's Teams panel) lists "Looking for a partner" first, sorted by rating, then the teams.
- **Once enrolled, the page settles down:** the event card shows only the schedule and venue (format, fee and details under **More details**); the Payment card sits below the enrol forms and disappears once everything the visitor enrolled is paid; **Your enrolment** folds to one line once paid. An unpaid enrolment shows a blinking "You are waitlisted until you make the payment" above **I've paid** (still for reduced-motion users). After enrolling, paying or saving, a fixed-partner sheet scrolls to **Looking for a partner** with a "Next step" hint. What the player unfolds stays open across the 30-second refresh.
- Deleting the event deletes its signup sheet.

## Public page — `signup.html?s=<token>`

- Shows title, date, time, format, fee, details, payment QR (tap to enlarge) and payment note.
- Enrol with name, phone and payment status: Paid / Not paid yet.
- **Paid = Enrolled, not paid = Waitlist.** Enrolled is ordered by when each person was marked paid, up to the spot limit. Paid people beyond the limit wait first (in payment order), then unpaid people (in signup order). Marking someone unpaid moves them back to the waitlist.
- Shows the Enrolled and Waitlist lists; other people's phones are masked (`•••• 210`).
- Edit, withdraw or mark "I've paid" (self-reported; the organiser can set it back to Not paid) for enrolments **made from the same device**: each enrolment returns a secret edit key kept in the browser's localStorage, and only its hash is stored on the server. A different device or cleared browser data cannot edit; the organiser can.
- Closed sheet or ended event → read-only, and the payment QR and note are hidden (the organiser still sees them).
- Duplicate name + phone on one sheet is rejected. Max 500 entries per sheet.

## Implementation

- `src/models/SignupSheet.ts` — types, validation, phone normalise/mask, waitlist ordering.
- `src/storage/SignupStore.ts` — in-memory + write-through; tables `signup_sheets`, `signup_entries`; initialised from `Database.init`.
- `src/routes/signupRoutes.ts`
  - Organiser, under `/events/:eventId/signup`: `GET`, `PUT` (create/update), `DELETE`, `POST refresh-link`, `PATCH|DELETE entries/:entryId` (PATCH also takes `approved` / `paymentVerified`), `POST approve-all`, `POST pairs` `{ entryIds, approve? }`, `PATCH pairs/:entryId` `{ approved }`, `DELETE pairs/:entryId`, `POST import`.
  - Public, under `/public/signups/:token`: `GET` (header `X-Edit-Keys: id:key,…` reveals own entries), `GET qr`, `POST entries`, `PATCH|DELETE entries/:entryId` (header `X-Edit-Key`).
- JSON body limit raised to 1 MB for the QR image (resized client-side to ≤800 px).
- Frontend: `public/signup.html|js|css` (standalone page), organiser modal `openSignupSheetModal` in `public/app.js`.
- Tests: `src/__tests__/signupSheet.test.ts`.
