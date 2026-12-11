(function () {
    'use strict';

    const API_BASE = (window.__API_BASE__ && window.__API_BASE__.replace(/\/$/, '')) || window.location.origin;
    const token = new URLSearchParams(window.location.search).get('s') || '';
    const root = document.getElementById('signup-app');
    const KEYS_STORAGE = `gm_signup_${token}`;
    const LAST_ME_STORAGE = 'gm_signup_last_me';

    const PAYMENT_LABELS = { PAID: 'Paid', UNPAID: 'Not paid yet', PAY_AT_VENUE: 'Pay at venue' };

    let state = null; // { sheet, entries }
    let editingId = null;
    let payingId = null; // entry whose "I've paid" form is open
    let guestOpen = false; // guest enrol section unfolded (kept across refreshes)
    // Once enrolled, settled cards fold away; these remember what the player unfolded.
    let moreOpen = false;  // event details beyond schedule and venue
    let mineOpen = false;  // "Your enrolment" after paying
    let busy = false;

    // ---------- storage (per device) ----------

    function readKeys() {
        try {
            const parsed = JSON.parse(localStorage.getItem(KEYS_STORAGE) || '[]');
            return Array.isArray(parsed) ? parsed.filter(k => k && k.id && k.key) : [];
        } catch { return []; }
    }
    function writeKeys(keys) {
        try { localStorage.setItem(KEYS_STORAGE, JSON.stringify(keys)); } catch {}
    }
    function keyFor(id) {
        const found = readKeys().find(k => k.id === id);
        return found ? found.key : '';
    }
    function readLastMe() {
        try { return JSON.parse(localStorage.getItem(LAST_ME_STORAGE) || 'null'); } catch { return null; }
    }
    function writeLastMe(name, phone, duprId) {
        const prev = readLastMe() || {};
        // Keep a DUPR ID from an earlier DUPR game when this sheet didn't ask for one.
        try { localStorage.setItem(LAST_ME_STORAGE, JSON.stringify({ name, phone, duprId: duprId || prev.duprId || '' })); } catch {}
    }

    /** Sign-in token saved by the player page (shared with the main app on this site). */
    function getAuthToken() {
        try { return localStorage.getItem('gm_token') || ''; } catch { return ''; }
    }


    /**
     * GameManager sign-in (or, with `profile`, the profile editor) that comes back to this
     * signup sheet afterwards. A DUPR game asks for the DUPR ID on the way.
     */
    function appUrl({ profile = false } = {}) {
        const here = `${window.location.pathname}${window.location.search}`;
        const params = new URLSearchParams({ next: here });
        if (profile) params.set('profile', '1');
        if (state && state.sheet && state.sheet.duprRequired) params.set('dupr', '1');
        return `./?${params.toString()}`;
    }

    // ---------- api ----------

    async function api(path, { method = 'GET', body, editKey, timeoutMs = 15000 } = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const headers = { 'Content-Type': 'application/json' };
        // Signed in on the player page: lets them enrol with their profile and manage it anywhere.
        const authToken = getAuthToken();
        if (authToken) headers.Authorization = `Bearer ${authToken}`;
        const keys = readKeys();
        if (keys.length) headers['X-Edit-Keys'] = keys.map(k => `${k.id}:${k.key}`).join(',');
        if (editKey) headers['X-Edit-Key'] = editKey;
        try {
            const res = await fetch(`${API_BASE}/public/signups/${encodeURIComponent(token)}${path}`, {
                method, headers, signal: controller.signal,
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) {
                const err = new Error(json.error || `Request failed (${res.status})`);
                err.status = res.status;
                throw err;
            }
            return json;
        } catch (err) {
            if (err.name === 'AbortError') throw new Error('The server took too long to respond. Please try again.');
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    // ---------- formatting ----------

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function formatDate(ymd) {
        if (!ymd) return '';
        const [y, m, d] = ymd.split('-').map(Number);
        const date = new Date(y, m - 1, d);
        return date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    }
    function formatTime(hm) {
        if (!hm) return '';
        const [h, m] = hm.split(':').map(Number);
        const date = new Date(2000, 0, 1, h, m);
        return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    }

    const ICONS = {
        calendar: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>',
        clock: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
        format: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3"/><circle cx="17" cy="10" r="2.5"/><path d="M3 20v-1a5 5 0 0 1 10 0v1M14 20v-.5a3.5 3.5 0 0 1 7 0v.5"/></svg>',
        pin: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s-7-6.1-7-11.5a7 7 0 0 1 14 0C19 14.9 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>',
        fee: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/></svg>',
    };

    // ---------- UPI ----------

    /**
     * The UPI ID in the organiser's payment note (name@handle), for the Copy button.
     * Email addresses are skipped: their domain has a dot, UPI handles do not.
     */
    function findUpiId(text) {
        const match = String(text || '').match(/[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}(?![\w@-]|\.\w)/);
        return match ? match[0] : '';
    }

    function utrField(id, value) {
        return `<div class="su-field">
            <label for="${id}">UPI transaction ID <span class="su-optional">(optional)</span></label>
            <input id="${id}" name="utr" inputmode="text" autocomplete="off" maxlength="40" value="${esc(value || '')}"
                placeholder="e.g. 412345678901">
            <p class="su-hint">The 12-digit UPI reference in your payment app. It helps the organiser match your payment.</p>
        </div>`;
    }

    function duprField(id, value) {
        return `<div class="su-field">
            <label for="${id}">DUPR ID</label>
            <input id="${id}" name="duprId" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" required
                value="${esc(value || '')}" placeholder="e.g. 9XQ4LK">
            <p class="su-hint">This is a DUPR game: results are reported to DUPR. Find your ID in the DUPR app under your profile.</p>
        </div>`;
    }

    /** Fixed-partner events: your DUPR rating, shown so players can find a partner at their level. */
    function ratingField(prefix, self) {
        return `<div class="su-field">
            <label for="${prefix}-rating">DUPR rating <span class="su-optional">(optional)</span></label>
            <input id="${prefix}-rating" name="duprRating" type="number" inputmode="decimal" min="1" max="8" step="0.001"
                value="${self?.duprRating != null ? esc(self.duprRating) : ''}" placeholder="e.g. 3.75">
            <p class="su-hint">Your doubles rating from the DUPR app. Shown on this page so players can find a partner at their level.</p>
        </div>`;
    }

    /** Adds the rating from a form to a request body; returns an error message or ''. */
    function readRating(form, fd, body) {
        if (!form.elements.duprRating) return '';
        const raw = String(fd.get('duprRating') || '').trim();
        if (raw) {
            const n = Number(raw);
            if (!Number.isFinite(n) || n < 1 || n > 8) return 'DUPR rating should be a number from 1 to 8, like 3.75.';
            body.duprRating = n;
        } else body.duprRating = null;
        return '';
    }

    const DUPR_ID_RE = /^[A-Z0-9]{4,20}$/;
    function cleanDuprId(raw) {
        return String(raw || '').replace(/\s/g, '').toUpperCase();
    }

    function toast(msg) {
        const el = document.createElement('div');
        el.className = 'su-toast';
        el.setAttribute('role', 'status');
        el.textContent = msg;
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 2600);
    }

    // ---------- rendering ----------

    function paymentChoices(name, selected) {
        return `<fieldset class="su-seg" role="radiogroup" aria-label="Payment status">
            ${['PAID', 'UNPAID', ...(selected === 'PAY_AT_VENUE' ? ['PAY_AT_VENUE'] : [])].map(v => `
                <input type="radio" id="${name}-${v}" name="${name}" value="${v}" ${v === selected ? 'checked' : ''}>
                <label for="${name}-${v}">${PAYMENT_LABELS[v]}</label>`).join('')}
        </fieldset>`;
    }

    function renderHero(sheet) {
        const facts = [];
        if (sheet.date) facts.push(`<div class="su-fact">${ICONS.calendar}<strong>${esc(formatDate(sheet.date))}</strong></div>`);
        if (sheet.time) {
            const range = sheet.endTime ? `${formatTime(sheet.time)} – ${formatTime(sheet.endTime)}` : formatTime(sheet.time);
            facts.push(`<div class="su-fact">${ICONS.clock}<span>${esc(range)}</span></div>`);
        }
        const place = [sheet.venue, sheet.city].filter(Boolean).join(', ');
        if (place) {
            // Opens the player's maps app / Google Maps search for the place.
            const maps = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`;
            facts.push(`<div class="su-fact">${ICONS.pin}<a class="su-map-link" href="${esc(maps)}" target="_blank" rel="noopener">${esc(place)}</a></div>`);
        }
        // Once enrolled, only the schedule and venue stay in view; the rest folds under More details.
        const compact = myEntries().length > 0;
        const extra = [];
        const more = compact ? extra : facts;
        if (sheet.format) {
            more.push(`<div class="su-fact">${ICONS.format}<span>${esc(sheet.format)}${sheet.duprRequired ? ' · <strong>DUPR game</strong>' : ''}</span></div>`);
        } else if (sheet.duprRequired) {
            more.push(`<div class="su-fact">${ICONS.format}<strong>DUPR game</strong></div>`);
        }
        if (sheet.fee) more.push(`<div class="su-fact">${ICONS.fee}<span>${esc(sheet.fee)}</span></div>`);
        const details = sheet.details ? `<div class="su-details">${esc(sheet.details)}</div>` : '';
        return `<section class="su-card su-hero">
            <h1>${esc(sheet.title)}</h1>
            ${facts.length ? `<div class="su-facts">${facts.join('')}</div>` : ''}
            ${compact && (extra.length || details) ? `<details class="su-more" id="su-more"${moreOpen ? ' open' : ''}>
                <summary>More details</summary>
                ${extra.length ? `<div class="su-facts">${extra.join('')}</div>` : ''}
                ${details}
            </details>` : details}
        </section>`;
    }

    function renderPayment(sheet) {
        if (!sheet.open || (!sheet.hasPaymentQr && !sheet.paymentInfo)) return '';
        const qrSrc = `${API_BASE}/public/signups/${encodeURIComponent(token)}/qr?v=${encodeURIComponent(sheet.qrVersion)}`;
        const upiId = findUpiId(sheet.paymentInfo);
        // A note that is just the UPI ID would repeat what the UPI ID row shows.
        const note = sheet.paymentInfo.trim() === upiId ? '' : sheet.paymentInfo;
        // Everything this visitor enrolled is paid: nothing left to pay, so no payment card.
        const mine = myEntries();
        if (mine.length > 0 && mine.every(e => e.paymentStatus !== 'UNPAID')) return '';
        return `<section class="su-card" id="su-payment">
            <h2>Payment</h2>
            <div class="su-pay">
                ${sheet.fee ? `<div class="su-amount">
                    <span class="su-amount-label">Amount to pay</span>
                    <span class="su-amount-value">${esc(sheet.fee)}</span>
                </div>` : ''}
                ${sheet.hasPaymentQr ? `<button type="button" class="su-qr-btn" id="su-qr" aria-label="Enlarge payment QR code"><img src="${qrSrc}" alt="Payment QR code"></button>
                    <div class="su-hint">Scan with any payment app · tap to enlarge</div>` : ''}
                ${upiId ? `<div class="su-upi-id">
                    <div><span class="su-legend">Pay to UPI ID</span><strong>${esc(upiId)}</strong></div>
                    <button type="button" class="su-btn su-btn-secondary su-copy-btn" id="su-copy-upi" data-upi="${esc(upiId)}">Copy</button>
                </div>` : ''}
                ${note ? `<div class="su-pay-info">${esc(note)}</div>` : ''}
            </div>
        </section>`;
    }

    /** Enrolments this visitor can manage (signed in, or made from this device). */
    function myEntries() {
        return state.entries.filter(e => e.mine);
    }

    /** The visitor's own enrolment that asks for a partner: their profile's, else the first from this device. */
    function requesterEntry() {
        const mine = myEntries();
        const own = state.me && state.me.enrolledEntryId ? mine.find(e => e.id === state.me.enrolledEntryId) : null;
        return own || mine.find(e => !e.pairedWithId) || null;
    }

    function hasProfile() {
        return !!(state.me && state.me.signedIn && state.me.profile);
    }

    /** The signed-in player's own enrolment: its DUPR ID is edited on the profile page. */
    function isProfileEntry(e) {
        return !!(state.me && state.me.enrolledEntryId === e.id);
    }

    /** One-tap enrol for signed-in players, or the invitation to set up a profile. */
    function renderMeCard(sheet) {
        if (!sheet.open) return '';
        const me = state.me || { signedIn: false };
        if (!me.signedIn) {
            return `<section class="su-card su-me">
                <h2>Enrol in one tap</h2>
                <p class="su-me-line">Sign in to GameManager once (Google or email) and you won't need to type your name and phone again.</p>
                <a class="su-btn" href="${esc(appUrl())}">Sign in or create an account</a>
            </section>`;
        }
        if (me.enrolledEntryId) return ''; // shown under Your enrolment
        if (sheet.duprRequired && !me.profile.duprId) {
            return `<section class="su-card su-me">
                <h2>Add your DUPR ID to enrol</h2>
                <p class="su-me-line">This is a DUPR game, so every player needs a DUPR ID. Add yours to your profile, then come back and tap Enrol me.</p>
                <a class="su-btn" href="${esc(appUrl({ profile: true }))}">Add DUPR ID</a>
            </section>`;
        }
        const full = sheet.capacity && state.entries.filter(e => !e.waitlisted).length >= sheet.capacity;
        return `<section class="su-card su-me">
            <h2>Enrol as ${esc(me.profile.name)}</h2>
            <p class="su-me-line">${esc([me.profile.phone, me.profile.duprId && `DUPR ${me.profile.duprId}`].filter(Boolean).join(' · ') || me.email)}
                · <a href="${esc(appUrl({ profile: true }))}">Edit profile</a></p>
            ${full ? '<div class="su-banner">All spots are taken — you will join the waitlist.</div>' : ''}
            <form id="su-me-form" novalidate>
                ${sheet.pairing ? ratingField('su-m', null) : ''}
                <div class="su-field">
                    <span class="su-legend">Payment</span>
                    ${paymentChoices('su-mpay', 'UNPAID')}
                </div>
                <div id="su-mutr-wrap" hidden>${utrField('su-mutr', '')}</div>
                <div class="su-error" id="su-me-error" hidden></div>
                <button type="submit" class="su-btn">Enrol me</button>
            </form>
        </section>`;
    }

    function renderEnrolForm(sheet) {
        // Signed-in players enrol only themselves, with "Enrol me".
        if (!sheet.open || hasProfile()) return '';
        const mineCount = state.entries.filter(e => e.mine).length;
        const last = mineCount === 0 ? readLastMe() : null;
        const full = sheet.capacity && state.entries.filter(e => !e.waitlisted).length >= sheet.capacity;
        const spotsNote = full
            ? 'All spots are taken — new enrolments join the waitlist.'
            : 'Your spot is confirmed once you have paid. Until then you are on the waitlist.';
        const title = mineCount ? 'Enrol someone else' : 'Enrol as a guest';
        // Folded away until tapped: signing in is the main way to enrol.
        return `<details class="su-card su-guest" id="su-enrol"${guestOpen ? ' open' : ''}>
            <summary><h2>${title}</h2></summary>
            ${full ? `<div class="su-banner">${spotsNote}</div>` : ''}
            <form id="su-form" novalidate>
                <div class="su-field">
                    <label for="su-name">Name</label>
                    <input id="su-name" name="name" autocomplete="name" maxlength="60" required value="${esc(last?.name || '')}">
                </div>
                <div class="su-field">
                    <label for="su-phone">Phone number</label>
                    <input id="su-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="20" required value="${esc(last?.phone || '')}">
                </div>
                ${sheet.duprRequired ? duprField('su-dupr', last?.duprId) : ''}
                ${sheet.pairing ? ratingField('su-g', null) : ''}
                <div class="su-field">
                    <span class="su-legend">Payment</span>
                    ${paymentChoices('su-pay', 'UNPAID')}
                    ${full ? '' : `<p class="su-hint su-pay-note">${spotsNote}</p>`}
                </div>
                <div id="su-utr-wrap" hidden>${utrField('su-utr', '')}</div>
                <div class="su-error" id="su-form-error" hidden></div>
                <button type="submit" class="su-btn">Enrol</button>
            </form>
        </details>`;
    }

    function partnerLine(e) {
        const mate = e.pairedWithId ? state.entries.find(o => o.id === e.pairedWithId) : null;
        if (mate) return `Partner: ${mate.name}${e.teamApproved ? ' · team approved' : ' · waiting for the organiser to approve the team'}`;
        return e.partnerRequest
            ? `Looking for a partner · you requested ${e.partnerRequest}; the organiser decides`
            : 'Looking for a partner · request a pair from the list below';
    }

    function renderMine(sheet) {
        const mine = state.entries.filter(e => e.mine);
        if (!mine.length) return '';
        const enrolledPos = new Map(state.entries.filter(e => !e.waitlisted).map((e, i) => [e.id, i + 1]));
        const waitPos = new Map(state.entries.filter(e => e.waitlisted).map((e, i) => [e.id, i + 1]));
        const standing = (e) => {
            if (!e.waitlisted) return `Enrolled · spot #${enrolledPos.get(e.id)}`;
            if (e.paymentStatus === 'UNPAID') return `Waitlist #${waitPos.get(e.id)}`; // the notice below says why
            return `Waitlist #${waitPos.get(e.id)} · all spots are taken`;
        };
        // Paid and nothing being changed: fold to one line so the next step stands out.
        const busyHere = mine.some(e => e.id === editingId || e.id === payingId);
        const fold = !busyHere && mine.every(e => e.paymentStatus !== 'UNPAID');
        const title = `Your enrolment${mine.length > 1 ? 's' : ''}`;
        const summary = mine.length === 1 ? `${mine[0].name} · ${standing(mine[0]).split(' · ')[0]}` : `${mine.length} enrolled`;
        return `${fold ? `<details class="su-card su-fold" id="su-mine-fold"${mineOpen ? ' open' : ''}>
            <summary><h2>${title}</h2><span class="su-fold-note">${esc(summary)}</span></summary>`
            : `<section class="su-card">
            <h2>${title}</h2>`}
            ${mine.map(e => editingId === e.id ? `
                <form class="su-mine" data-edit-form="${esc(e.id)}" novalidate>
                    <div class="su-field"><label for="su-ename">Name</label>
                        <input id="su-ename" name="name" autocomplete="name" maxlength="60" value="${esc(e.name)}"></div>
                    <div class="su-field"><label for="su-ephone">Phone number</label>
                        <input id="su-ephone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="20" value="${esc(e.phone)}"></div>
                    ${(sheet.duprRequired || e.duprId) && !isProfileEntry(e) ? duprField('su-edupr', e.duprId) : ''}
                    ${sheet.pairing ? ratingField('su-e', e) : ''}
                    <div class="su-field"><span class="su-legend">Payment</span>${paymentChoices('su-epay', e.paymentStatus)}</div>
                    <div id="su-eutr-wrap" ${e.paymentStatus === 'UNPAID' ? 'hidden' : ''}>${utrField('su-eutr', e.utr)}</div>
                    <div class="su-error" id="su-edit-error" hidden></div>
                    <div class="su-btn-row">
                        <button type="button" class="su-btn su-btn-secondary" data-cancel-edit>Cancel</button>
                        <button type="submit" class="su-btn">Save</button>
                    </div>
                </form>` : `
                <div class="su-mine">
                    <div class="su-mine-head">
                        <div class="su-who">
                            <div class="su-name">${esc(e.name)}</div>
                            <div class="su-phone">${esc([e.phone, e.duprId && `DUPR ${e.duprId}`].filter(Boolean).join(' · '))}</div>
                            <div class="su-standing${e.waitlisted ? ' is-waitlisted' : ''}">${esc(standing(e))}</div>
                            ${sheet.pairing ? `<div class="su-partner">${esc(partnerLine(e))}</div>` : ''}
                            ${!e.approved || !e.paymentVerified ? `<div class="su-pending">${esc([
                                !e.approved && 'Waiting for the organiser to approve your enrolment',
                                !e.paymentVerified && 'Payment not yet confirmed by the organiser',
                            ].filter(Boolean).join(' · '))}</div>` : ''}
                        </div>
                        <span class="su-pill su-pill-${e.paymentStatus}">${PAYMENT_LABELS[e.paymentStatus]}</span>
                    </div>
                    ${e.utr ? `<div class="su-utr">UPI ref <span>${esc(e.utr)}</span></div>` : ''}
                    ${sheet.open && payingId === e.id ? `
                        <form class="su-paid-form" data-paid-form="${esc(e.id)}" novalidate>
                            ${utrField('su-putr', '')}
                            <div class="su-error" id="su-paid-error" hidden></div>
                            <div class="su-btn-row">
                                <button type="button" class="su-btn su-btn-secondary" data-cancel-paid>Cancel</button>
                                <button type="submit" class="su-btn">Mark as paid</button>
                            </div>
                        </form>` : ''}
                    ${sheet.open && payingId !== e.id && e.paymentStatus === 'UNPAID' ? `
                        <div class="su-pay-alert" role="status" data-pay-alert="${esc(e.id)}">You are waitlisted until you make the payment</div>` : ''}
                    ${sheet.open && payingId !== e.id ? `<div class="su-mine-actions">
                        ${e.paymentStatus !== 'PAID' ? `<button type="button" class="su-link-btn" data-mark-paid="${esc(e.id)}">I've paid</button>` : ''}
                        <button type="button" class="su-link-btn" data-edit="${esc(e.id)}">Edit</button>
                        <button type="button" class="su-link-btn su-btn-danger-text" data-withdraw="${esc(e.id)}">Withdraw</button>
                    </div>` : ''}
                </div>`).join('')}
        ${fold ? '</details>' : '</section>'}`;
    }

    function rowHtml(e, n) {
        return `<li class="su-row">
            <span class="su-num">${n}</span>
            <div class="su-who">
                <div class="su-name">${esc(e.name)}${e.mine ? '<span class="su-you">YOU</span>' : ''}${!e.approved || !e.paymentVerified ? '<span class="su-unverified" title="Not yet verified by the organiser">UNVERIFIED</span>' : ''}</div>
                <div class="su-phone">${e.addedByOrganizer ? 'Added by organiser' : esc(e.phone)}</div>
            </div>
            <span class="su-pill su-pill-${e.paymentStatus}">${PAYMENT_LABELS[e.paymentStatus]}</span>
        </li>`;
    }

    function ratingText(e) {
        return e.duprRating != null ? `DUPR ${e.duprRating}` : 'No DUPR rating';
    }

    /** Fixed-partner events: teams together, then everyone still looking for a partner. */
    function renderTeams(sheet) {
        const byId = new Map(state.entries.map(e => [e.id, e]));
        const pairs = state.entries.filter(e => e.pairedWithId && byId.has(e.pairedWithId) && e.id < e.pairedWithId)
            .map(e => [e, byId.get(e.pairedWithId)]);
        const lone = state.entries.filter(e => !e.pairedWithId)
            .sort((a, b) => (b.duprRating ?? -1) - (a.duprRating ?? -1) || a.name.localeCompare(b.name));
        const enrolled = state.entries.filter(e => !e.waitlisted).length;
        const count = sheet.capacity ? `${enrolled} / ${sheet.capacity} players` : `${enrolled} players`;
        const member = (e) => `<div class="su-member">
                <div class="su-name">${esc(e.name)}${e.mine ? '<span class="su-you">YOU</span>' : ''}${e.waitlisted ? '<span class="su-unverified">WAITLIST</span>' : ''}</div>
                <div class="su-phone">${esc(ratingText(e))}</div>
            </div>
            <span class="su-pill su-pill-${e.paymentStatus}">${PAYMENT_LABELS[e.paymentStatus]}</span>`;
        // Players still looking come first: that is where the next step is.
        return `${lone.length ? `<section class="su-card" id="su-looking">
            <h2>Looking for a partner <span class="su-count">${lone.length}</span></h2>
            ${lookingHint(sheet, lone)}
            <ul class="su-list">${lone.map((e, i) => `<li class="su-row">
                <span class="su-num">${i + 1}</span>
                ${member(e)}
                ${requestButton(sheet, e)}
            </li>`).join('')}</ul>
        </section>` : ''}
        <section class="su-card">
            <h2>Teams <span class="su-count">${pairs.length}</span> <span class="su-count su-count-sub">${esc(count)}</span></h2>
            ${pairs.length ? `<ul class="su-list">${pairs.map(([a, b], i) => `<li class="su-team">
                    <span class="su-num">${i + 1}</span>
                    <div class="su-team-body">
                        <div class="su-team-row">${member(a)}</div>
                        <div class="su-team-row">${member(b)}</div>
                        <div class="su-team-status${a.teamApproved ? ' is-approved' : ''}">${a.teamApproved ? '✓ Team approved' : 'Waiting for the organiser to approve'}</div>
                    </div>
                </li>`).join('')}</ul>` : '<p class="su-empty">No teams yet. The organiser pairs players up.</p>'}
        </section>`;
    }

    /** What to do next in the partner list, for a visitor who is enrolled and not yet in a team. */
    function lookingHint(sheet, lone) {
        const me = requesterEntry();
        if (!me || me.pairedWithId || !sheet.open) {
            return '<p class="su-hint">Sorted by DUPR rating (self-reported). The organiser makes the teams.</p>';
        }
        const asked = me.partnerRequestId ? state.entries.find(o => o.id === me.partnerRequestId) : null;
        if (asked) {
            return `<div class="su-next">You requested <strong>${esc(asked.name)}</strong> as your partner. The organiser decides the teams — you can change your request below.</div>`;
        }
        const others = lone.filter(o => o.id !== me.id).length;
        return others
            ? '<div class="su-next"><strong>Next step:</strong> tap <strong>Request to pair</strong> next to the player you would like to play with. You can request one player; the organiser decides the teams.</div>'
            : '<div class="su-next">No one else is looking for a partner yet. Check back later, or the organiser will pair you.</div>';
    }

    function requestButton(sheet, e) {
        const me = requesterEntry();
        if (!sheet.open || !me || me.pairedWithId || e.id === me.id || e.mine) return '';
        if (me.partnerRequestId === e.id) {
            return `<div class="su-req">
                <span class="su-req-done">Requested ✓</span>
                <button type="button" class="su-link-btn" data-cancel-request="${esc(me.id)}">Cancel</button>
            </div>`;
        }
        return `<button type="button" class="su-btn su-btn-secondary su-req-btn" data-request="${esc(e.id)}" data-from="${esc(me.id)}">Request to pair</button>`;
    }

    /** After enrolling or paying: take the player to what comes next. */
    function focusNextStep(entryId) {
        // Not paid yet: paying is the next step. Bring the waitlisted notice to the top, with the
        // Payment card (QR code, UPI ID) right below it.
        const entry = entryId ? state.entries.find(e => e.id === entryId) : null;
        const alert = entry && entry.paymentStatus === 'UNPAID'
            ? root.querySelector(`[data-pay-alert="${CSS.escape(entry.id)}"]`) : null;
        if (alert && document.getElementById('su-payment')) {
            const top = alert.getBoundingClientRect().top + window.scrollY - 12;
            window.scrollTo({ top, behavior: 'smooth' });
            return;
        }
        const me = requesterEntry();
        const looking = document.getElementById('su-looking');
        if (state.sheet.pairing && me && !me.pairedWithId && !me.partnerRequestId && looking) {
            looking.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    }

    function renderList(sheet) {
        if (sheet.pairing) return renderTeams(sheet);
        const confirmed = state.entries.filter(e => !e.waitlisted);
        const waitlist = state.entries.filter(e => e.waitlisted);
        const count = sheet.capacity ? `${confirmed.length} / ${sheet.capacity}` : `${confirmed.length}`;
        return `<section class="su-card">
            <h2>Enrolled <span class="su-count">${count}</span></h2>
            ${confirmed.length ? `<ul class="su-list">${confirmed.map((e, i) => rowHtml(e, i + 1)).join('')}</ul>`
                : '<p class="su-empty">No one has paid yet. Paid players appear here.</p>'}
        </section>
        ${waitlist.length ? `<section class="su-card">
            <h2>Waitlist <span class="su-count">${waitlist.length}</span></h2>
            <ul class="su-list">${waitlist.map((e, i) => rowHtml(e, i + 1)).join('')}</ul>
        </section>` : ''}`;
    }

    function render() {
        const { sheet } = state;
        document.title = `${sheet.title} · Signup · GameManager`;
        // Keep any half-typed enrolment across background refreshes.
        const draft = captureDraft();
        root.innerHTML = `
            ${renderHero(sheet)}
            ${sheet.open ? '' : `<div class="su-banner" role="status">${esc(sheet.closedReason || 'Signups are closed.')}</div>`}
            ${renderMine(sheet)}
            ${renderMeCard(sheet)}
            ${renderEnrolForm(sheet)}
            ${renderPayment(sheet)}
            ${renderList(sheet)}
            <p class="su-footer">Only the organiser sees full phone numbers.<br>You can edit enrolments made from this device${hasProfile() ? ', or your own from any device' : ''}.<br>
                <a href="${esc(hasProfile() ? appUrl({ profile: true }) : appUrl())}">${hasProfile() ? 'Your player profile' : 'Sign in to GameManager'}</a></p>`;
        restoreDraft(draft);
        bind();
    }

    function captureDraft() {
        const form = document.getElementById('su-form');
        if (!form) return null;
        const fd = new FormData(form);
        return { name: fd.get('name'), phone: fd.get('phone'), duprId: fd.get('duprId'), pay: fd.get('su-pay'), utr: fd.get('utr'),
            duprRating: fd.get('duprRating'), focus: document.activeElement?.id };
    }
    function restoreDraft(draft) {
        const form = document.getElementById('su-form');
        if (!draft || !form) return;
        if (draft.name) form.elements.name.value = draft.name;
        if (draft.phone) form.elements.phone.value = draft.phone;
        if (draft.duprId && form.elements.duprId) form.elements.duprId.value = draft.duprId;
        if (draft.pay) {
            const radio = document.getElementById(`su-pay-${draft.pay}`);
            if (radio) radio.checked = true;
            document.getElementById('su-utr-wrap').hidden = draft.pay !== 'PAID';
        }
        if (draft.utr) form.elements.utr.value = draft.utr;
        if (draft.duprRating && form.elements.duprRating) form.elements.duprRating.value = draft.duprRating;
        if (draft.focus) document.getElementById(draft.focus)?.focus();
    }

    function showFieldError(id, message) {
        const el = document.getElementById(id);
        if (!el) return toast(message);
        el.textContent = message;
        el.hidden = false;
    }

    function setBusy(btn, label) {
        busy = true;
        if (btn) { btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = label; }
        return () => {
            busy = false;
            if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = btn.dataset.label; }
        };
    }

    function bind() {
        const guest = document.getElementById('su-enrol');
        guest?.addEventListener('toggle', () => { guestOpen = guest.open; });
        // Focus the name only when the player unfolds it (not when a refresh re-renders it open).
        guest?.querySelector('summary').addEventListener('click', () => {
            if (!guest.open) setTimeout(() => document.getElementById('su-name')?.focus(), 0);
        });

        document.getElementById('su-qr')?.addEventListener('click', () => {
            const img = document.querySelector('#su-qr img');
            const zoom = document.createElement('div');
            zoom.className = 'su-zoom';
            zoom.setAttribute('role', 'dialog');
            zoom.setAttribute('aria-label', 'Payment QR code');
            zoom.innerHTML = `<img src="${img.src}" alt="Payment QR code">`;
            zoom.addEventListener('click', () => zoom.remove());
            document.body.appendChild(zoom);
        });

        document.getElementById('su-copy-upi')?.addEventListener('click', async (ev) => {
            const upiId = ev.currentTarget.dataset.upi;
            try {
                await navigator.clipboard.writeText(upiId);
                toast('UPI ID copied — paste it in your payment app');
            } catch { toast(upiId); }
        });

        // Show the transaction ID box only when Paid is picked.
        document.getElementById('su-me-form')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            if (busy) return;
            const form = ev.target;
            const fd = new FormData(form);
            const body = { paymentStatus: fd.get('su-mpay') || 'UNPAID' };
            const utr = String(fd.get('utr') || '').trim();
            if (body.paymentStatus === 'PAID' && utr) body.utr = utr;
            const pairErr = readRating(form, fd, body);
            if (pairErr) return showFieldError('su-me-error', pairErr);
            const done = setBusy(form.querySelector('button[type=submit]'), 'Enrolling…');
            try {
                const res = await api('/entries/me', { method: 'POST', body });
                state = { sheet: res.sheet, entries: res.entries, me: res.me };
                done();
                render();
                const me = state.entries.find(e => e.id === res.entryId);
                toast(!me?.waitlisted ? "You're enrolled!"
                    : me.paymentStatus === 'PAID' ? "You're on the waitlist — all spots are taken"
                    : "You're on the waitlist — pay to confirm your spot");
                focusNextStep(res.entryId);
            } catch (err) {
                done();
                if (err.status === 401) {
                    try { localStorage.removeItem('gm_token'); } catch {}
                    toast('Please sign in again');
                    return refreshNow();
                }
                showFieldError('su-me-error', err.message);
            }
        });

        // Remember what the player unfolds, across background refreshes.
        document.getElementById('su-more')?.addEventListener('toggle', (ev) => { moreOpen = ev.target.open; });
        document.getElementById('su-mine-fold')?.addEventListener('toggle', (ev) => { mineOpen = ev.target.open; });

        const sendRequest = async (btn, fromId, partnerRequestId, message) => {
            if (busy) return;
            const done = setBusy(btn, '…');
            try {
                state = await api(`/entries/${encodeURIComponent(fromId)}`, {
                    method: 'PATCH', body: { partnerRequestId }, editKey: keyFor(fromId),
                });
                done();
                render();
                toast(message);
            } catch (err) { done(); toast(err.message); }
        };
        root.querySelectorAll('[data-request]').forEach(btn => btn.addEventListener('click', () => {
            const from = state.entries.find(e => e.id === btn.dataset.from);
            const to = state.entries.find(e => e.id === btn.dataset.request);
            if (!from || !to) return;
            const earlier = from.partnerRequestId ? state.entries.find(e => e.id === from.partnerRequestId) : null;
            if (earlier && !confirm(`You can request one partner. Replace your request for ${earlier.name} with ${to.name}?`)) return;
            sendRequest(btn, from.id, to.id, `Requested ${to.name} — the organiser decides the teams`);
        }));
        root.querySelectorAll('[data-cancel-request]').forEach(btn => btn.addEventListener('click', () =>
            sendRequest(btn, btn.dataset.cancelRequest, null, 'Pair request cancelled')));

        [['su-pay', 'su-utr-wrap'], ['su-epay', 'su-eutr-wrap'], ['su-mpay', 'su-mutr-wrap']].forEach(([radioName, wrapId]) => {
            root.querySelectorAll(`input[name="${radioName}"]`).forEach(r => r.addEventListener('change', () => {
                const wrap = document.getElementById(wrapId);
                if (wrap) wrap.hidden = r.value === 'UNPAID';
            }));
        });

        document.getElementById('su-form')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            if (busy) return;
            const form = ev.target;
            const fd = new FormData(form);
            const body = { name: String(fd.get('name') || '').trim(), phone: String(fd.get('phone') || '').trim(), paymentStatus: fd.get('su-pay') };
            if (body.paymentStatus === 'PAID' && String(fd.get('utr') || '').trim()) body.utr = String(fd.get('utr')).trim();
            if (!body.name) return showFieldError('su-form-error', 'Please enter your name.');
            if (body.phone.replace(/\D/g, '').length < 7) return showFieldError('su-form-error', 'Please enter a valid phone number.');
            if (form.elements.duprId) {
                body.duprId = cleanDuprId(fd.get('duprId'));
                if (!body.duprId) return showFieldError('su-form-error', 'This is a DUPR game — please enter your DUPR ID.');
                if (!DUPR_ID_RE.test(body.duprId)) return showFieldError('su-form-error', 'DUPR ID should be 4 to 20 letters or digits.');
            }
            const pairErr = readRating(form, fd, body);
            if (pairErr) return showFieldError('su-form-error', pairErr);
            const done = setBusy(form.querySelector('button[type=submit]'), 'Enrolling…');
            try {
                const res = await api('/entries', { method: 'POST', body });
                writeKeys([...readKeys(), { id: res.entryId, key: res.editKey }]);
                writeLastMe(body.name, body.phone, body.duprId);
                state = { sheet: res.sheet, entries: res.entries, me: res.me };
                guestOpen = false; // enrolled: fold it away again
                form.reset();
                done();
                render();
                const me = state.entries.find(e => e.id === res.entryId);
                toast(!me?.waitlisted ? `${body.name} is enrolled!`
                    : me.paymentStatus === 'PAID' ? `${body.name} is on the waitlist — all spots are taken`
                    : `${body.name} is on the waitlist — pay to confirm the spot`);
                focusNextStep(res.entryId);
            } catch (err) {
                done();
                showFieldError('su-form-error', err.message);
            }
        });

        root.querySelectorAll('[data-edit]').forEach(btn => btn.addEventListener('click', () => {
            editingId = btn.dataset.edit;
            render();
            document.getElementById('su-ename')?.focus();
        }));
        root.querySelector('[data-cancel-edit]')?.addEventListener('click', () => { editingId = null; render(); });

        root.querySelector('[data-edit-form]')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            if (busy) return;
            const form = ev.target;
            const id = form.dataset.editForm;
            const fd = new FormData(form);
            const body = { name: String(fd.get('name') || '').trim(), phone: String(fd.get('phone') || '').trim(), paymentStatus: fd.get('su-epay') };
            if (body.paymentStatus !== 'UNPAID') body.utr = String(fd.get('utr') || '').trim();
            if (form.elements.duprId) {
                body.duprId = cleanDuprId(fd.get('duprId'));
                if (!body.duprId && state.sheet.duprRequired) return showFieldError('su-edit-error', 'This is a DUPR game — please enter your DUPR ID.');
                if (body.duprId && !DUPR_ID_RE.test(body.duprId)) return showFieldError('su-edit-error', 'DUPR ID should be 4 to 20 letters or digits.');
            }
            const pairErr = readRating(form, fd, body);
            if (pairErr) return showFieldError('su-edit-error', pairErr);
            const done = setBusy(form.querySelector('button[type=submit]'), 'Saving…');
            try {
                const res = await api(`/entries/${encodeURIComponent(id)}`, { method: 'PATCH', body, editKey: keyFor(id) });
                state = res;
                editingId = null;
                done();
                render();
                toast('Enrolment updated');
                focusNextStep(id);
            } catch (err) {
                done();
                showFieldError('su-edit-error', err.message);
            }
        });

        root.querySelectorAll('[data-mark-paid]').forEach(btn => btn.addEventListener('click', () => {
            payingId = btn.dataset.markPaid;
            render();
            document.getElementById('su-putr')?.focus();
        }));
        root.querySelector('[data-cancel-paid]')?.addEventListener('click', () => { payingId = null; render(); });

        root.querySelector('[data-paid-form]')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            if (busy) return;
            const form = ev.target;
            const id = form.dataset.paidForm;
            const utr = String(new FormData(form).get('utr') || '').trim();
            const body = { paymentStatus: 'PAID', ...(utr ? { utr } : {}) };
            const done = setBusy(form.querySelector('button[type=submit]'), 'Saving…');
            try {
                state = await api(`/entries/${encodeURIComponent(id)}`, { method: 'PATCH', body, editKey: keyFor(id) });
                payingId = null;
                done();
                render();
                toast(state.entries.find(e => e.id === id)?.waitlisted ? 'Marked as paid — all spots are taken, you are on the waitlist' : 'Marked as paid — you are enrolled!');
                focusNextStep();
            } catch (err) {
                done();
                showFieldError('su-paid-error', err.message);
            }
        });

        root.querySelectorAll('[data-withdraw]').forEach(btn => btn.addEventListener('click', async () => {
            if (busy) return;
            const id = btn.dataset.withdraw;
            const entry = state.entries.find(e => e.id === id);
            if (!confirm(`Withdraw ${entry ? entry.name : 'this enrolment'}?`)) return;
            const done = setBusy(btn, 'Withdrawing…');
            try {
                state = await api(`/entries/${encodeURIComponent(id)}`, { method: 'DELETE', editKey: keyFor(id) });
                writeKeys(readKeys().filter(k => k.id !== id));
                done();
                render();
                toast('Enrolment withdrawn');
            } catch (err) { done(); toast(err.message); }
        }));
    }

    function renderFatal(title, message) {
        root.innerHTML = `<div class="su-error-state"><h1>${esc(title)}</h1><p>${esc(message)}</p></div>`;
    }

    // ---------- load & refresh ----------

    // ---------- cold-start video (same clip as the home page welcome screen) ----------

    const WELCOME_VIDEO_URL = 'https://6rp3am1f7fy2hpjl.public.blob.vercel-storage.com/Welcome.mp4';
    let bootScreen = null;

    /** Full-screen video while the server wakes up. Built on demand so warm loads never fetch the clip. */
    function showBootScreen(message) {
        if (bootScreen) {
            bootScreen.querySelector('.su-boot-text').textContent = message;
            return;
        }
        bootScreen = document.createElement('div');
        bootScreen.className = 'su-boot';
        bootScreen.setAttribute('role', 'status');
        bootScreen.innerHTML = `<div class="su-boot-frame">
                <video autoplay muted loop playsinline preload="auto"><source src="${WELCOME_VIDEO_URL}" type="video/mp4"></video>
                <div class="su-boot-shade"></div>
                <div class="su-boot-status">
                    <div class="su-spinner su-boot-spinner" aria-hidden="true"></div>
                    <p class="su-boot-text">${esc(message)}</p>
                </div>
            </div>`;
        document.body.appendChild(bootScreen);
        const video = bootScreen.querySelector('video');
        video.muted = true;
        video.play().catch(() => { /* autoplay blocked: the poster-less frame stays dark, status still shows */ });
        requestAnimationFrame(() => bootScreen && bootScreen.classList.add('is-active'));
    }

    function hideBootScreen() {
        if (!bootScreen) return;
        const el = bootScreen;
        bootScreen = null;
        el.classList.remove('is-active');
        setTimeout(() => { el.querySelector('video')?.pause(); el.remove(); }, 500);
    }

    async function initialLoad() {
        if (!token) return renderFatal('Link incomplete', 'This signup link is missing its code. Ask the organiser to share it again.');
        const text = document.getElementById('su-loading-text');
        // A warm server answers quickly; only show the video if we are still waiting.
        const bootTimer = setTimeout(() => showBootScreen('Waking up the server…'), 1500);
        try {
            // The server may need to wake up (cold start), so allow a few long attempts.
            for (let attempt = 1; attempt <= 4; attempt++) {
                try {
                    state = await api('', { timeoutMs: 30000 });
                    editingId = null;
                    render();
                    return;
                } catch (err) {
                    if (err.status === 404) return renderFatal('Signup link not found', err.message);
                    if (attempt === 4) return renderFatal('Could not load', 'The server is not responding. Please try again in a minute.');
                    if (text) text.textContent = 'Waking up the server…';
                    showBootScreen(`Waking up the server… (try ${attempt + 1} of 4)`);
                    await new Promise(r => setTimeout(r, 2000));
                }
            }
        } finally {
            clearTimeout(bootTimer);
            hideBootScreen();
        }
    }

    async function refresh() {
        if (!state || busy || editingId || payingId || document.hidden) return;
        const active = document.activeElement;
        if (active && active.closest && active.closest('form')) return; // don't disturb typing
        try {
            state = await api('');
            render();
        } catch { /* keep showing the last good state */ }
    }

    /** Reload now, e.g. after a sign-in expired, regardless of what is open. */
    async function refreshNow() {
        try {
            state = await api('');
            render();
        } catch { /* keep the last good state */ }
    }

    setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    initialLoad();
})();
