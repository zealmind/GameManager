(function () {
    'use strict';

    // Player profile page: sign in with Google once, keep name / phone / DUPR ID, then enrol
    // on any signup sheet in one tap. Opened directly, or from a signup sheet with ?next=.

    const API_BASE = (window.__API_BASE__ && window.__API_BASE__.replace(/\/$/, '')) || window.location.origin;
    const TOKEN_KEY = 'gm_token'; // shared with the main app on this site
    const root = document.getElementById('player-app');
    const params = new URLSearchParams(window.location.search);

    // Only ever send people back to one of our signup sheets.
    const nextRaw = params.get('next') || '';
    const next = /^\/signup\.html\?s=[\w-]+$/.test(nextRaw) ? nextRaw : '';
    // Came from a DUPR game's signup sheet: the DUPR ID is needed to enrol there.
    const duprNeeded = !!next && params.get('dupr') === '1';

    // Back from Google: keep the token, drop it from the address bar.
    const callbackToken = params.get('token');
    if (callbackToken) {
        try { localStorage.setItem(TOKEN_KEY, callbackToken); } catch {}
        params.delete('token');
        const query = params.toString();
        history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
    }

    function getToken() {
        try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
    }

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function toast(msg) {
        const el = document.createElement('div');
        el.className = 'su-toast';
        el.setAttribute('role', 'status');
        el.textContent = msg;
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 2600);
    }

    async function api(path, { method = 'GET', body, timeoutMs = 30000 } = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(`${API_BASE}${path}`, {
                method,
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller.signal,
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

    const GOOGLE_ICON = '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';

    function signInUrl() {
        const back = `/player.html${next ? `?next=${encodeURIComponent(next)}${duprNeeded ? '&dupr=1' : ''}` : ''}`;
        return `${API_BASE}/auth/google?redirect_to=${encodeURIComponent(back)}`;
    }

    function renderSignIn() {
        root.innerHTML = `
            <section class="su-card su-hero">
                <h1>Your player profile</h1>
                <p class="su-details">Sign in once and enrol on any GameManager event's signup sheet in one tap. No more typing your name and phone number every time.</p>
            </section>
            <section class="su-card">
                <a class="su-btn su-google-btn" href="${esc(signInUrl())}">${GOOGLE_ICON}<span>Continue with Google</span></a>
                <p class="su-hint pp-note">We use your Google name and email only for your profile. Phone and DUPR ID are optional.</p>
                ${next ? `<p class="pp-back"><a href="${esc(next)}">Back to the signup sheet</a> to enrol as a guest instead</p>` : ''}
            </section>`;
    }

    function renderForm(data, { saved = false } = {}) {
        const p = data.profile || { name: data.accountName || '', phone: '', duprId: '' };
        root.innerHTML = `
            <section class="su-card su-hero">
                <h1>Your player profile</h1>
                <p class="su-hint">Signed in as <strong>${esc(data.email)}</strong> · <button type="button" class="su-link-btn" id="pp-signout">Sign out</button></p>
            </section>
            ${saved && !next ? `<div class="su-banner pp-saved" role="status">Profile saved. Open any signup link and tap <strong>Enrol me</strong>.</div>` : ''}
            <section class="su-card">
                <h2>${data.profile ? 'Your details' : 'Set up your profile'}</h2>
                <form id="pp-form" novalidate>
                    <div class="su-field">
                        <label for="pp-name">Name</label>
                        <input id="pp-name" name="name" autocomplete="name" maxlength="60" required spellcheck="true" value="${esc(p.name)}">
                        <p class="su-hint">Shown on signup sheets.</p>
                    </div>
                    <div class="su-field">
                        <label for="pp-phone">Phone number <span class="su-optional">(optional)</span></label>
                        <input id="pp-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="20" value="${esc(p.phone)}">
                        <p class="su-hint">Only organisers of events you enrol in can see it.</p>
                    </div>
                    <div class="su-field">
                        <label for="pp-dupr">DUPR ID ${duprNeeded ? '' : '<span class="su-optional">(optional)</span>'}</label>
                        <input id="pp-dupr" name="duprId" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" value="${esc(p.duprId)}" placeholder="e.g. 9XQ4LK"${duprNeeded ? ' required' : ''}>
                        <p class="su-hint">${duprNeeded
                            ? 'Needed for the DUPR game you are enrolling in. Find it in the DUPR app under your profile.'
                            : 'Helps organisers match you to their player list and DUPR results.'}</p>
                    </div>
                    <div class="su-error" id="pp-error" hidden></div>
                    <button type="submit" class="su-btn">${next ? 'Save and go back to the signup sheet' : 'Save profile'}</button>
                </form>
                ${next && data.profile ? `<p class="pp-back"><a href="${esc(next)}">Back to the signup sheet without changes</a></p>` : ''}
            </section>`;

        document.getElementById('pp-signout').addEventListener('click', () => {
            if (!confirm('Sign out on this device? This also signs you out of GameManager here.')) return;
            try { localStorage.removeItem(TOKEN_KEY); } catch {}
            renderSignIn();
        });

        document.getElementById('pp-form').addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const form = ev.target;
            const fd = new FormData(form);
            const body = {
                name: String(fd.get('name') || '').trim(),
                phone: String(fd.get('phone') || '').trim(),
                duprId: String(fd.get('duprId') || '').trim(),
            };
            const errorEl = document.getElementById('pp-error');
            if (!body.name) {
                errorEl.textContent = 'Please enter your name.';
                errorEl.hidden = false;
                return;
            }
            if (duprNeeded && !body.duprId) {
                errorEl.textContent = 'Please enter your DUPR ID — the event you are enrolling in is a DUPR game.';
                errorEl.hidden = false;
                return;
            }
            const btn = form.querySelector('button[type=submit]');
            btn.disabled = true;
            btn.textContent = 'Saving…';
            try {
                const res = await api('/me/profile', { method: 'PUT', body });
                if (next) {
                    window.location.href = next;
                    return;
                }
                renderForm(res, { saved: true });
                toast('Profile saved');
            } catch (err) {
                if (err.status === 401) return signedOut();
                btn.disabled = false;
                btn.textContent = next ? 'Save and go back to the signup sheet' : 'Save profile';
                errorEl.textContent = err.message;
                errorEl.hidden = false;
            }
        });
    }

    function signedOut() {
        try { localStorage.removeItem(TOKEN_KEY); } catch {}
        renderSignIn();
        toast('Please sign in again');
    }

    async function load() {
        if (!getToken()) return renderSignIn();
        const text = document.getElementById('pp-loading-text');
        // The server may be waking up (cold start).
        for (let attempt = 1; attempt <= 4; attempt++) {
            try {
                renderForm(await api('/me/profile'));
                return;
            } catch (err) {
                if (err.status === 401) return signedOut();
                if (attempt === 4) {
                    root.innerHTML = '<div class="su-error-state"><h1>Could not load</h1><p>The server is not responding. Please try again in a minute.</p></div>';
                    return;
                }
                if (text) text.textContent = 'Waking up the server…';
                await new Promise(r => setTimeout(r, 2000));
            }
        }
    }

    load();
})();
