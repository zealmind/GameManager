(function () {
    'use strict';

    const API_BASE = (window.__API_BASE__ && window.__API_BASE__.replace(/\/$/, '')) || window.location.origin;
    const content = document.getElementById('lb-content');
    const yearSel = document.getElementById('lb-year');
    const quarterSel = document.getElementById('lb-quarter');
    const citySel = document.getElementById('lb-city');
    const tabs = Array.from(document.querySelectorAll('.lb-tab'));

    // Filters live in the URL so a leaderboard view can be shared as a link.
    const params = new URLSearchParams(window.location.search);
    const state = {
        type: params.get('type') === 'singles' ? 'singles' : 'doubles',
        year: params.get('year') || '',
        quarter: params.get('quarter') || '',
        city: params.get('city') || '',
    };
    let requestSeq = 0;

    function escapeHtml(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function syncUrl() {
        const p = new URLSearchParams();
        if (state.type !== 'doubles') p.set('type', state.type);
        if (state.year) p.set('year', state.year);
        if (state.year && state.quarter) p.set('quarter', state.quarter);
        if (state.city) p.set('city', state.city);
        const qs = p.toString();
        history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''));
    }

    function fillSelect(select, firstLabel, values, current) {
        const opts = [`<option value="">${escapeHtml(firstLabel)}</option>`]
            .concat(values.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`));
        // Keep a selected value visible even if it has no games (e.g. from a shared link).
        if (current && !values.map(String).some(v => v.toLowerCase() === String(current).toLowerCase())) {
            opts.push(`<option value="${escapeHtml(current)}">${escapeHtml(current)}</option>`);
        }
        select.innerHTML = opts.join('');
        const match = Array.from(select.options).find(o => o.value.toLowerCase() === String(current).toLowerCase());
        select.value = match ? match.value : '';
    }

    function syncControls() {
        tabs.forEach(t => {
            const active = t.dataset.type === state.type;
            t.classList.toggle('active', active);
            t.setAttribute('aria-selected', String(active));
        });
        quarterSel.disabled = !state.year;
        quarterSel.value = state.year ? state.quarter : '';
    }

    function periodLabel() {
        if (!state.year) return 'All time';
        return state.quarter ? `Q${state.quarter} ${state.year}` : state.year;
    }

    function formatDiff(e) {
        if (!e.scoredGames) return '–';
        return e.pointDiff > 0 ? `+${e.pointDiff}` : String(e.pointDiff);
    }

    function rowHtml(e, rankLabel) {
        const medal = e.rank && e.rank <= 3 ? ` lb-rank-${e.rank}` : '';
        return `
            <tr>
                <td class="lb-rank${medal}">${rankLabel}</td>
                <td class="lb-name">
                    <div>${escapeHtml(e.name)}</div>
                    <div class="lb-meta">${e.events} event${e.events === 1 ? '' : 's'}</div>
                </td>
                <td class="lb-num lb-rating">${e.rating}</td>
                <td class="lb-num">${e.wins}–${e.losses}</td>
                <td class="lb-num">${e.winPct}%</td>
                <td class="lb-num lb-hide-sm">${formatDiff(e)}</td>
            </tr>`;
    }

    function tableHtml(entries, rankFn) {
        return `
            <table class="lb-table">
                <thead>
                    <tr>
                        <th class="lb-rank">#</th>
                        <th>Player</th>
                        <th class="lb-num">Rating</th>
                        <th class="lb-num">W–L</th>
                        <th class="lb-num">Win</th>
                        <th class="lb-num lb-hide-sm" title="Point difference (scored games only)">+/−</th>
                    </tr>
                </thead>
                <tbody>${entries.map((e, i) => rowHtml(e, rankFn(e, i))).join('')}</tbody>
            </table>`;
    }

    function render(data) {
        const where = [periodLabel(), state.city || 'All cities', state.type === 'singles' ? 'Singles' : 'Doubles'].join(' · ');
        if (!data.ranked.length && !data.provisional.length) {
            const n = data.totalGames;
            const message = n
                ? `${n} game${n === 1 ? '' : 's'} played here, but none of the players have a DUPR ID yet. Add DUPR IDs on the Players page to appear on the leaderboard.`
                : 'No games recorded for these filters yet.';
            content.innerHTML = `
                <p class="lb-scope">${escapeHtml(where)}</p>
                <div class="lb-state">${escapeHtml(message)}</div>`;
            return;
        }
        let html = `<p class="lb-scope">${escapeHtml(where)} · ${data.totalGames} game${data.totalGames === 1 ? '' : 's'}</p>`;
        if (data.ranked.length) {
            html += `<section class="lb-card">${tableHtml(data.ranked, e => e.rank)}</section>`;
        } else {
            html += `<div class="lb-state lb-state-sm">Nobody has played ${data.minGames} games in this period yet.</div>`;
        }
        if (data.provisional.length) {
            html += `
                <section class="lb-card lb-provisional">
                    <h2>Provisional <span>fewer than ${data.minGames} games</span></h2>
                    ${tableHtml(data.provisional, () => '–')}
                </section>`;
        }
        content.innerHTML = html;
    }

    async function load() {
        syncControls();
        syncUrl();
        const seq = ++requestSeq;
        content.classList.add('lb-loading');
        const p = new URLSearchParams({ type: state.type });
        if (state.year) p.set('year', state.year);
        if (state.year && state.quarter) p.set('quarter', state.quarter);
        if (state.city) p.set('city', state.city);
        try {
            const res = await fetch(`${API_BASE}/public/leaderboard?${p}`);
            const json = await res.json().catch(() => ({}));
            if (seq !== requestSeq) return; // a newer filter change won
            if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
            fillSelect(yearSel, 'All time', json.options.years, state.year);
            fillSelect(citySel, 'All cities', json.options.cities, state.city);
            render(json);
        } catch (err) {
            if (seq !== requestSeq) return;
            content.innerHTML = `<div class="lb-state lb-error">Could not load the leaderboard. ${escapeHtml(err.message)}</div>`;
        } finally {
            if (seq === requestSeq) content.classList.remove('lb-loading');
        }
    }

    tabs.forEach(t => t.addEventListener('click', () => {
        if (state.type === t.dataset.type) return;
        state.type = t.dataset.type;
        load();
    }));
    yearSel.addEventListener('change', () => {
        state.year = yearSel.value;
        if (!state.year) state.quarter = '';
        load();
    });
    quarterSel.addEventListener('change', () => { state.quarter = quarterSel.value; load(); });
    citySel.addEventListener('change', () => { state.city = citySel.value; load(); });

    load();
})();
