/* The dashboard. All data comes from GET /api/overview; docs/api.md explains the fields. */

/* ---------- Helpers ---------- */
const $ = s => document.querySelector(s);
/* html`...` escapes every value unless it is html already. Job texts come from foreign
   websites, so markup is never built in any other way. Attribute values need quotes. */
class Html extends String {}
const esc = x => x instanceof Html ? x : String(x).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const html = (s, ...v) => new Html(s.reduce((a, p, i) => a + [v[i - 1] ?? ''].flat().map(esc).join('') + p));
const put = (sel, h) => { $(sel).innerHTML = h; };
const element = h => { const t = document.createElement('template'); t.innerHTML = h; return t.content.firstElementChild; };
const icon = (n, c = '') => html`<svg class="i ${c}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const chev = icon('chev', 'chev');
/* Only http and https links become links, everything else stays text. */
const link = (url, text) => {
  let ok; try { ok = /^https?:$/.test(new URL(url).protocol); } catch { /* not a link */ }
  return ok ? html`<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>` : '';
};

const MON = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const D = s => new Date(s + 'T00:00:00Z');
const addDays = (s, n) => new Date(+D(s) + n * 864e5).toISOString().slice(0, 10);
const daysTo = s => Math.round((D(s) - D(data.today)) / 864e5);
const date = s => { const d = D(s); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const dayMonth = s => Math.abs(daysTo(s)) > 300 ? date(s) : date(s).slice(0, -5);
const when = s => ({ 0: 'today', '-1': 'yesterday' })[daysTo(s)] ?? `on ${dayMonth(s)}`;
/* Shown in the time zone of the app, or of the browser if it is missing; sv-SE writes 2026-12-25 09:17:00. */
const at = (iso, day) => { const t = new Date(iso).toLocaleString('sv-SE', { timeZone: data.timezone || undefined }); return `${when(day ?? t.slice(0, 10))} at ${t.slice(11, 16)}`; };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const list = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a.at(-1);

class Problem extends Error {}
async function api(path, method = 'GET', body) {
  let r;
  try {
    r = await fetch(path, { method, cache: 'no-store', keepalive: method !== 'GET', signal: AbortSignal.timeout(20000),
      ...body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } });
  } catch { throw new Problem('The server cannot be reached.'); }
  if (r.status === 401) throw new Problem('The login has expired, or the password protection in front of this app is not set up. Reload the page to log in again.');
  if (!r.ok) throw new Problem(`The server reported an error (${r.status}).`);
  if (r.status === 204) return;
  try { return await r.json(); } catch { throw new Problem('The server sent an answer that cannot be read.'); }
}

/* ---------- State ---------- */
const BADGES = { interested: 'Interested', applying: 'Applying', applied: 'Applied', not_interested: 'Not interested' };
const HEALTH = { ok: 'OK', partial: 'Partly read', old_copy: 'Old copy', failed: 'Not reachable', not_checked: 'Not checked' };
const PAGE = 100;
const noFilters = { q: '', sort: 'priority', inst: '', due: '', found: '' }, F = { ...noFilters };
let data, view = 'overview', limit = PAGE, openId = null;
let loadedAt = 0, triedAt = 0, loading = false, refreshDue = false;
let changes = 0, saving = Promise.resolve(); // badges are saved one after the other
const rows = new Map(); // posting id -> row, kept so that logos do not flicker while searching

const posting = id => data.postings.find(i => i.id === id);
const siteName = id => data.site.get(id)?.name ?? 'another portal';
const health = o => HEALTH[o] ?? HEALTH.not_checked;

/* Why a position is not in Matches or Possible. Overview also shows the ones that are not rated yet. */
const reason = i => i.excluded.length ? 'excluded' : !i.listed ? 'gone' : i.badge === 'not_interested' ? 'not_interested'
  : i.score === null ? 'unrated' : i.score < data.rubric.possible ? 'low' : null;
const reasons = () => ({ excluded: 'excluded', not_interested: 'not interested', gone: 'no longer listed', low: `scored under ${data.rubric.possible}` });
/* name, which positions, title of the last group */
const VIEWS = {
  overview: ['Overview', i => [null, 'unrated'].includes(reason(i)), 'Other open positions'],
  strong: ['Matches', i => !reason(i) && i.score >= data.rubric.strong, 'Other matches'],
  possible: ['Possible', i => !reason(i) && i.score < data.rubric.strong, 'Other possible matches'],
  mine: ['My badges', i => i.badge],
  all: ['All', () => true, 'Other positions'],
};

/* ---------- Loading ---------- */
async function load() {
  if (loading) return;
  loading = true;
  triedAt = Date.now();
  try {
    let before, d;
    /* a badge chosen while loading would be missing in the answer, so load again */
    do { await saving; before = changes; d = await api('/api/overview'); } while (before !== changes);
    prepare(d);
    render();
    loadedAt = Date.now();
    refreshDue = false;
    $('#wait').hidden = $('#fail').hidden = true;
    $('#app').hidden = false;
  } catch (e) {
    if (!(e instanceof Problem)) console.error(e);
    const text = e instanceof Problem ? e.message : 'Something went wrong while showing the data.';
    if (loadedAt) return toast(`Could not refresh. ${text}`, 'Try again', load, true);
    $('#wait').hidden = true;
    $('#fail').hidden = false;
    put('#fail', html`<h1>Your positions could not be loaded</h1><p>${text}</p><button type="button" class="link" data-retry>Try again</button>`);
  } finally { loading = false; }
}
function prepare(d) {
  d.rubric ??= { parts: [] }; // nothing configured yet
  d.inst = new Map(d.institutions.map(x => [x.id, x]));
  d.site = new Map(d.sites.map(x => [x.id, x]));
  for (const i of d.postings) {
    i.inst = d.inst.get(i.institution_id) ?? { name: 'Unknown institution' };
    i.name = i.topic || i.title;
    i.text = [i.topic, i.title, i.inst.name, i.unit, i.city].join(' ').toLowerCase();
    i.saved = i.badge;
  }
  data = d;
  if (!d.postings.some(i => i.institution_id === +F.inst)) F.inst = '';
  rows.clear();
}
/* Drawing again replaces elements; this puts the focus back on the one with the same id. */
function keepFocus(draw) {
  const id = document.activeElement.id;
  draw();
  if (id && document.activeElement.id !== id) document.getElementById(id)?.focus({ preventScroll: true });
}
const focusOn = id => (document.getElementById(id) ?? ($('#dlg').open ? $('#panel [data-close]') : $('#main'))).focus({ preventScroll: true });
const render = () => keepFocus(() => {
  const say = o => D(data.today).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
  $('#today').textContent = `${say({ weekday: 'long' })}, ${say({ day: 'numeric', month: 'long' })}`;
  renderStatus(); renderOptions(); renderTabs(); renderList(); renderPortals();
});

/* ---------- Status ---------- */
const lastRead = s => s ? `last read ${when(s)}` : 'no complete read yet';
const sentence = s => s ? s.trim().replace(/[.]?$/, '. ') : '';
function renderStatus() {
  const s = data.status, run = s.last_run, missed = s.missed_days;
  const trouble = `${s.problems.length} of ${plural(s.sites_total, 'portal')} had problems`;
  const problems = () => s.problems.map(p => html`<p><b>${siteName(p.site_id)}</b>: ${health(p.outcome).toLowerCase()}, ${lastRead(p.last_ok_on)}. ${sentence(p.message)}</p>`);
  const waiting = s.today_pending && !s.running; // yesterday's data is fine until the evening, but it is not today's
  let sign, title, rest, more;
  if (s.state === 'fresh') {
    sign = waiting ? 'clock' : 'check'; title = waiting ? `Scanned ${at(run.started_at, run.day)}` : 'Up to date';
    rest = waiting ? ', today’s scan has not run yet' : `, scanned ${at(run.started_at, run.day)}`;
    const fit = s.new_fitting === 1 ? '1 of them fits' : `${s.new_fitting || 'none'} of them fit`;
    const open = s.new_unrated ? `, ${s.new_unrated} not rated yet` : '';
    more = html`<p>All ${plural(s.sites_total, 'portal')} were read. ${s.new_count ? `${plural(s.new_count, 'new posting')} found, ${fit}${open}.` : 'No new postings found.'}</p>`;
  } else if (s.state === 'partial') {
    sign = 'warn'; title = 'Partly up to date'; rest = `, ${trouble}`;
    more = html`<p>Scanned ${at(run.started_at, run.day)}. Positions from these portals may be missing:</p>${problems()}`;
  } else if (s.state === 'stale' && missed.length) {
    sign = 'warn'; title = 'Out of date'; rest = `, last scan ${dayMonth(run.day)}, ${plural(-daysTo(run.day), 'day')} ago`;
    /* missed_days always follow the last scan without a gap */
    const days = missed.length > 3 ? `from ${dayMonth(addDays(run.day, 1))} to ${dayMonth(missed.at(-1))}` : `on ${list(missed.map(dayMonth))}`;
    const broke = data.days.at(-1)?.result === 'missed' && !s.today_pending;
    more = html`<p>No scan finished ${days}. ${broke ? 'Today’s scan was started, but it broke off. ' : ''}Newer postings are missing here. Check that your computer was on and did not go to sleep.</p>`;
  } else if (s.state === 'stale') {
    sign = 'warn'; title = 'Out of date'; rest = `, ${trouble}`;
    more = html`<p>Scanned ${at(run.started_at, run.day)}, but most portals could not be read completely:</p>${problems()}`;
  } else if (!s.sites_total) {
    sign = 'clock'; title = 'No portals yet'; rest = ''; more = html`<p>Add your portals to the configuration first.</p>`;
  } else if (data.days.some(d => d.result === 'missed')) {
    sign = 'warn'; title = 'No finished scan yet'; rest = s.imported_as_of ? `, imported data from ${dayMonth(s.imported_as_of)}` : '';
    more = html`<p>A scan was started, but it broke off. Check that your computer was on and did not go to sleep.</p>`;
  } else {
    sign = 'clock'; title = 'No scan yet'; rest = s.imported_as_of ? `, imported data from ${dayMonth(s.imported_as_of)}` : '';
    more = html`<p>${data.postings.length ? 'New positions are added with the first scan.' : 'Positions appear here after the first scan.'}</p>`;
  }
  const now = s.running ? html`<p>A scan is running now.</p>` : s.today_pending && s.state !== 'fresh' ? html`<p>Today’s scan has not run yet.</p>` : '';
  $('#status').dataset.s = sign === 'clock' ? 'empty' : s.state === 'empty' ? 'stale' : s.state;
  put('#status', html`<summary>${icon(sign)}<span><b>${title}</b>${rest}</span>${chev}</summary>
    <div class="more small">${more}${now}<button type="button" class="link" data-view="portals">See all portals</button></div>`);
}

/* ---------- Positions ---------- */
function initials(name) {
  const short = name.match(/\((?=[^)]*\p{Lu}[^)]*\p{Lu})([\p{L}\d-]{2,5})\)/u); // "… (IGH)"
  if (short) return short[1];
  const words = name.split(/[\s-]+/).filter(w => /^\p{L}/u.test(w)), big = words.filter(w => /^\p{Lu}/u.test(w));
  return (big.length ? big : words).slice(0, 3).map(w => w[0]).join('');
}
const letters = u => { const t = initials(u.name); return html`<span class="logo" style="font-size:${Math.min(13, 46 / t.length)}px" aria-hidden="true">${t}</span>`; };
const logo = u => u.has_logo ? html`<span class="logo" data-inst="${u.id}"><img src="/api/institutions/${u.id}/logo" alt="" loading="lazy" width="28" height="28"></span>` : letters(u);
/* w: "b" in the list, "d" in the panel */
const badge = (i, w) => html`<span class="badge" data-badge="${i.badge ?? 'none'}">${icon(i.badge ?? 'none')}<span aria-hidden="true">${BADGES[i.badge] ?? (w === 'd' ? 'Add badge' : '')}</span>
  <select id="${w}-${i.id}" data-badge-for="${i.id}" aria-label="My badge: ${i.inst.name}, ${i.name}">${[['', 'No badge'], ...Object.entries(BADGES)].map(([k, v]) => html`<option value="${k}" ${k === (i.badge ?? '') ? 'selected' : ''}>${v}</option>`)}</select></span>`;
const inDays = n => n < 0 ? 'Passed' : n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : `${n} days`;
const due = i => {
  if (!i.deadline_on) return html`<div class="due muted">Not stated</div>`;
  const n = daysTo(i.deadline_on);
  return html`<div class="due" ${n >= 0 && n <= 7 ? 'data-near' : ''}><span>${inDays(n)}</span><small>${dayMonth(i.deadline_on)}</small></div>`;
};
const guess = i => i.basis === 'title_only' ? '~' : '';
const best = () => +data.rubric.parts.reduce((n, p) => n + p.max, 0).toFixed(1);
const score = i => i.score === null ? html`<div class="score" data-none>Not rated</div>`
  : html`<div class="score" ${i.score >= data.rubric.strong ? 'data-strong' : i.score < data.rubric.possible ? 'data-weak' : ''} title="${guess(i) && 'Based on the title only'}"><span class="sr">Match ${guess(i) && 'about '}</span>${guess(i)}${i.score}<small> /${best()}</small></div>`;
function row(i) {
  const why = reason(i), note = why === 'excluded' ? i.excluded.join(', ') : ['gone', 'low'].includes(why) ? reasons()[why] : '';
  return html`<article class="grid row">${logo(i.inst)}<div><h3><button type="button" data-open="${i.id}" id="o-${i.id}">${i.name}</button></h3>
    <p class="meta">${[i.inst.name, i.city].filter(Boolean).join(', ')}${i.is_new ? html` <span class="mark">New</span>` : ''}${i.deadline_moved ? html` <span class="mark">Deadline moved</span>` : ''}${note && html` <span>(${note})</span>`}</p></div>
    ${due(i)}${score(i)}${badge(i, 'b')}</article>`;
}
const rowOf = i => rows.get(i.id) ?? rows.set(i.id, element(row(i))).get(i.id);

const byScore = (a, b) => (b.score ?? -1) - (a.score ?? -1);
/* open deadlines first, then the ones without a date, then the ones that have passed */
const dueKey = i => !i.deadline_on ? 'a' : daysTo(i.deadline_on) < 0 ? `b${i.deadline_on}` : i.deadline_on;
const passed = i => i.deadline_on !== null && daysTo(i.deadline_on) < 0;
const byDue = (a, b) => dueKey(a).localeCompare(dueKey(b));
const byFound = (a, b) => (b.found_on ?? '').localeCompare(a.found_on ?? '');
const ORDER = ['applying', 'interested', null, 'applied', 'not_interested'];
const SORTS = { priority: byScore, score: byScore, due: byDue, found: byFound, badge: (a, b) => ORDER.indexOf(a.badge) - ORDER.indexOf(b.badge) || byScore(a, b) };
const filtersOn = () => ['inst', 'due', 'found'].filter(k => F[k]).length + (F.sort !== 'priority');
const soon = (i, days) => { const n = i.deadline_on ? daysTo(i.deadline_on) : -1; return n >= 0 && n <= days; };

function matching() {
  const words = F.q.toLowerCase().split(/\s+/);
  return data.postings.filter(i => VIEWS[view][1](i) && words.every(w => i.text.includes(w))
    && (!F.inst || i.institution_id === +F.inst)
    && (!F.due || (F.due === 'none' ? !i.deadline_on : soon(i, +F.due)))
    && (!F.found || i.found_on && daysTo(i.found_on) >= -F.found));
}
/* [title, positions, text if there are none] */
function groupsOf(shown) {
  if (F.sort !== 'priority' || F.q) return [[plural(shown.length, 'position'), shown.sort(SORTS[F.sort])]];
  if (view === 'mine') return ['applying', 'interested', 'applied', 'not_interested'].map(b => [BADGES[b], shown.filter(i => i.badge === b).sort(byDue)]);
  const on = shown.filter(i => i.listed);
  const fresh = on.filter(i => i.is_new || i.deadline_moved).sort((a, b) => b.is_new - a.is_new || byScore(a, b));
  const urgent = on.filter(i => !fresh.includes(i) && soon(i, 14) && i.badge !== 'applied').sort(byDue);
  return [['New and changed', fresh, view === 'overview' && !filtersOn() && 'Nothing new that fits.'],
    ['Closing within two weeks', urgent],
    [VIEWS[view][2], on.filter(i => !fresh.includes(i) && !urgent.includes(i)).sort((a, b) => passed(a) - passed(b) || byScore(a, b))],
    ['No longer listed', shown.filter(i => !i.listed).sort(byScore)]];
}
function renderTabs() {
  put('#tabs', html`${Object.entries(VIEWS).map(([k, [name, has]]) => html`<button type="button" id="t-${k}" data-tab="${k}" aria-pressed="${k === view}">${name} <span>${data.postings.filter(has).length}</span></button>`)}`);
  $('#tabs').scrollLeft = Math.max(0, $('#t-' + view).offsetLeft - $('#tabs').offsetLeft - 60);
  const c = Object.entries(reasons()).map(([k, v]) => [data.postings.filter(i => reason(i) === k).length, v]).filter(x => x[0]);
  const { strong, possible, parts } = data.rubric;
  put('#end', !data.postings.length ? '' : html`${view === 'overview' && c.length ? html`<p>Not shown here: ${c.map(x => x.join(' ')).join(', ')}.<button type="button" class="link" data-tab="all">See all</button></p>` : ''}
    ${parts.length ? html`<p>Match: ${strong} and up is a match, ${possible} and up is possible. Both count as fitting. A ~ means it is based on the title only.</p>` : ''}`);
}
function renderList() {
  const shown = matching(), groups = groupsOf(shown).filter(g => g[1].length || g[2]);
  const first = groups.findIndex(g => g[1].length), wasOpen = $('#gone')?.open;
  $('#opt span').textContent = filtersOn() ? `Sort and filter (${filtersOn()})` : 'Sort and filter';
  const empty = !data.postings.length ? html`<p class="none group">No positions yet. They appear here after the first scan.</p>`
    : shown.length || groups.some(g => g[2]) ? ''
    : F.q || filtersOn() ? html`<div class="none group"><p>No positions found with this search or filter.</p><button type="button" class="link" data-reset>Show all in this view</button></div>`
    : html`<p class="none group">${view === 'mine' ? 'You have not given any badges yet.' : 'No positions here.'}</p>`;
  put('#list', empty || html`${groups.map(([title, items, none], k) => {
    const body = html`<div data-rows="${k}"></div>${items.length > limit ? html`<button type="button" class="link" data-more="${items[limit].id}">Show more (${items.length - limit} left)</button>` : ''}`;
    if (title === 'No longer listed') return html`<div class="group"><details class="fold" id="gone" ${wasOpen ? 'open' : ''}><summary>${title} (${items.length}) ${chev}</summary>${body}</details></div>`;
    return html`<section class="group"><div class="grid"><h2>${title}</h2>${k === first ? html`<span class="col">Deadline</span><span class="col">Match</span><span class="col">Badge</span>` : ''}</div>${items.length ? body : html`<p class="none">${none}</p>`}</section>`;
  })}`);
  for (const el of document.querySelectorAll('[data-rows]')) el.append(...groups[el.dataset.rows][1].slice(0, limit).map(rowOf));
}
function renderOptions() {
  const used = new Set(data.postings.map(i => i.institution_id));
  const sel = (n, l, o) => html`<label>${l}<select name="${n}" id="f-${n}">${o.map(([v, t]) => html`<option value="${v}" ${F[n] === String(v) ? 'selected' : ''}>${t}</option>`)}</select></label>`;
  put('#options', html`${sel('sort', 'Sort by', [['priority', 'New, then urgent'], ['score', 'Best match'], ['due', 'Deadline'], ['found', 'Date found'], ['badge', 'My badge']])}
    ${sel('due', 'Deadline', [['', 'Any'], ['7', 'Next 7 days'], ['30', 'Next 30 days'], ['none', 'Not stated']])}
    ${sel('found', 'Found', [['', 'Any time'], ['7', 'Last 7 days'], ['30', 'Last 30 days']])}
    ${sel('inst', 'Institution', [['', 'Any'], ...data.institutions.filter(x => used.has(x.id)).map(x => [x.id, x.name]).sort((a, b) => a[1].localeCompare(b[1]))])}
    <button type="button" class="link" data-reset>Reset</button>`);
}
const showList = () => { limit = PAGE; keepFocus(renderList); };

/* ---------- Detail panel ---------- */
const nice = s => /^\d{4}-\d\d-\d\d$/.test(s) ? date(s) : s;
function openPanel(i) {
  openId = i.id;
  const u = i.inst, n = i.deadline_on && daysTo(i.deadline_on);
  const left = n < 0 ? `passed ${plural(-n, 'day')} ago` : n > 1 ? `${n} days left` : inDays(n).toLowerCase();
  const facts = [['Deadline', i.deadline_on ? `${date(i.deadline_on)} (${left})` : 'Not stated'], ['Contract', i.contract || 'Not stated'],
    ['Start', i.starts], ['Salary', i.salary], ['Language', i.language], ['Posted', i.posted_on]].filter(f => f[1]);
  put('#panel', html`<div class="bar">${logo(u)}<div><b>${u.name}</b><p class="small muted">${[i.unit, i.city].filter(Boolean).join(', ')}</p></div><button type="button" class="quiet" data-close aria-label="Close">${icon('close')}</button></div>
    <h2 id="d-t">${i.name}</h2>${i.title === i.name ? '' : html`<p class="orig small muted">${i.title}</p>`}
    <div class="act">${link(i.link, html`Open posting ${icon('out')}`) || html`<span class="muted">No link to the posting</span>`}${badge(i, 'd')}</div>
    <dl class="facts">${facts.map(([k, v]) => html`<dt>${k}</dt><dd>${nice(v)}</dd>`)}</dl>
    ${i.also_on.length ? html`<p class="also">Also listed on ${i.also_on.map((a, k) => html`${k ? ', ' : ''}${link(a.link, siteName(a.site_id)) || siteName(a.site_id)}`)}</p>` : ''}
    ${i.listed ? '' : html`<p class="note">${i.gone_on ? `No longer listed since ${date(i.gone_on)}.` : 'Its portal is switched off, so nobody checks if it is still open.'}</p>`}
    ${i.note ? html`<p class="note">${i.note}</p>` : ''}
    ${i.degree_note ? html`<p class="note">${sentence(i.degree_note)}This does not lower the match.</p>` : ''}
    ${i.score === null ? html`<details open><summary>Match: not rated yet ${chev}</summary>${exclusion(i)}</details>`
      : html`<details open><summary>Match: ${guess(i)}${i.score} of ${best()} ${chev}</summary>${exclusion(i)}
        ${guess(i) && html`<p class="small muted">Based on the title only, so less certain.</p>`}
        ${zeroNote(i)}
        ${data.rubric.parts.map(r => [r, i.parts.find(p => p.key === r.key)]).filter(x => x[1]).map(([r, p]) => html`<div class="why"><span>${r.name}</span><span>${p.points} <span class="muted">of ${r.max}</span></span><p>${p.reason || p.label}</p></div>`)}</details>`}
    <details><summary>History ${chev}</summary><div id="hist"><p class="small muted">Loading…</p></div></details>`);
  $('#dlg').showModal();
  $('#dlg').scrollTop = 0;
  $('#dlg').append($('#toast')); // outside the open dialog nothing can be clicked
  loadHistory(i.id);
  api(`/api/postings/${i.id}/seen`, 'PUT').catch(() => {}); // it just stays new
}
const exclusion = i => i.excluded.length ? html`<p class="note">${i.excluded.join(', ')}. The match is limited to ${data.rubric.excluded_cap}.</p>` : '';
function zeroNote(i) {
  const names = data.rubric.parts.filter(r => i.parts.some(p => p.key === r.key && p.zero_total)).map(r => `“${r.name}”`);
  return i.score === 0 && names.length ? html`<p class="small muted">${list(names)} ${names.length === 1 ? 'does' : 'do'} not fit, so the match is 0.</p>` : '';
}
async function loadHistory(id) {
  let h;
  try {
    const { history } = await api(`/api/postings/${id}`);
    h = history.length ? html`<ol class="hist">${history.map(x => html`<li><span class="muted">${x.on ? dayMonth(x.on) : 'Earlier'}</span><span>${happened(x, id)}</span></li>`)}</ol>` : html`<p class="small muted">Nothing yet.</p>`;
  } catch (e) { h = html`<p class="small">The history could not be loaded. ${e.message}</p>`; }
  if (openId === id) put('#hist', h);
}
function happened({ kind, from, to, note }, id) {
  if (kind === 'note') return note;
  const text = {
    found: () => posting(id)?.also_on.length || !data.site.has(posting(id)?.site_id) ? 'Found' : `Found on ${siteName(posting(id)?.site_id)}`,
    title: () => `Title changed${from ? `, before: “${from}”` : ''}`,
    deadline: () => from && to ? `Deadline moved from ${dayMonth(from)} to ${dayMonth(to)}` : to ? `Deadline added: ${dayMonth(to)}` : 'Deadline removed',
    link: () => 'Link changed',
    badge: () => !to ? 'You removed the badge' : from ? `You changed it to ${BADGES[to].toLowerCase()}` : `You marked it as ${BADGES[to].toLowerCase()}`,
    gone: () => 'No longer listed on the portal',
  }[kind]?.() ?? 'Changed';
  return note ? `${text} (${note})` : text;
}

/* ---------- Badges ---------- */
function setBadge(id, value, undo) {
  const i = posting(id), old = i?.badge;
  if (!i || value === old) return;
  const mine = i.change = ++changes;
  i.badge = value;
  if (!undo) toast(value ? BADGES[value] : 'Badge removed', 'Undo', () => setBadge(id, old, true));
  showBadge(i);
  saving = saving.then(() => api(`/api/postings/${id}/badge`, 'PUT', { badge: value })).then(() => {
    i.saved = value;
    if (openId === id) loadHistory(id);
  }).catch(e => {
    if (i.change !== mine) return; // a newer choice is on its way
    i.badge = i.saved;
    showBadge(i);
    toast(`Badge not saved. ${e.message}`, 'Close', null, true);
  });
}
function showBadge(i) {
  rows.delete(i.id);
  keepFocus(() => {
    renderTabs(); renderList();
    if (openId === i.id) $('#panel .badge').outerHTML = badge(i, 'd');
  });
  if (document.activeElement === document.body) focusOn((openId === i.id ? 'd-' : 'b-') + i.id);
}

/* ---------- Portals ---------- */
const DAYS = { ok: ['check', d => `all ${plural(d.sites_total, 'portal')} read`], partial: ['warn', d => `${d.sites_ok} of ${plural(d.sites_total, 'portal')} read completely`],
  failed: ['close', () => 'no portal could be read'], missed: ['close', () => 'no finished scan'], running: ['clock', () => 'scan is running'], pending: ['clock', () => 'not scanned yet'] };
function renderPortals() {
  const { sites, weeks, days } = data, top = Math.max(1, ...sites.map(s => s.listed)), most = Math.max(1, ...weeks.map(w => w.new));
  const open = new Set([...document.querySelectorAll('#portals details[open]')].map(x => x.id)), bad = s => s.outcome !== 'ok';
  const fitting = s => data.postings.filter(i => !reason(i) && (i.site_id === s.id || i.also_on.some(a => a.site_id === s.id))).length;
  const sign = { ok: 'check', failed: 'close', not_checked: 'clock' };
  $('#portals-n').textContent = plural(sites.length, 'portal');
  put('#portals', html`${[...sites].sort((a, b) => bad(b) - bad(a) || b.listed - a.listed).map(s => {
    const state = bad(s) ? `${health(s.outcome)}, ${lastRead(s.last_ok_on)}. ${sentence(s.message)}` : s.checked_at ? `Read ${at(s.checked_at)}. ` : '';
    const n = fitting(s);
    return html`<details id="s-${s.id}" data-h="${s.outcome}" ${open.has('s-' + s.id) ? 'open' : ''}><summary>${icon(sign[s.outcome] ?? 'warn')}<span>${s.name}${bad(s) ? html` <span class="small muted">${health(s.outcome)}</span>` : html`<span class="sr">, OK</span>`}</span><span class="amount" style="--v:${s.listed / top}"></span><span class="n">${s.listed}</span>${chev}</summary>
      <div class="in"><p>${state}${n || 'No'} open ${n === 1 ? 'position fits' : 'positions fit'}. ${plural(s.total, 'posting')} tracked in total.</p>${link(s.url, html`<span class="link">Open portal</span>`)}</div></details>`;
  })}${sites.length ? '' : html`<p class="none">No portals are set up yet.</p>`}`);
  const sayWeek = (w, k) => `${k === weeks.length - 1 ? 'This week so far' : `Week from ${dayMonth(w.from)}`}: ${w.new} new`;
  marks('week', '#weeks', weeks, sayWeek, w => html`<i style="--v:${w.new / most}"></i>`);
  put('#imports', html`<summary>Table and first-time imports ${chev}</summary><p class="small muted">A newly added portal brings all its older postings at once. They are not counted as new.</p>
    <table><tr><th>Week from</th><th>New</th><th>Imported</th></tr>${weeks.map(w => html`<tr><td>${dayMonth(w.from)}</td><td>${w.new}</td><td>${w.imported || ''}</td></tr>`)}</table>`);
  marks('day', '#days', days, d => `${dayMonth(d.day)}: ${DAYS[d.result][1](d)}`, d => icon(DAYS[d.result][0], 'd'));
  const c = r => days.filter(d => d.result === r).length;
  $('#days-sum').textContent = days.length ? `${c('ok')} complete, ${c('partial')} partial, ${c('missed') + c('failed')} failed or missed` : '';
}
function marks(name, sel, items, say, draw) {
  put(sel, html`${items.map((x, k) => html`<button type="button" ${x.result && html`data-r="${x.result}"`} data-say="${say(x, k)}" data-in="${name}" aria-label="${say(x, k)}" aria-pressed="${k === items.length - 1}">${draw(x)}</button>`)}`);
  $('#say-' + name).textContent = items.length ? say(items.at(-1), items.length - 1) : 'No scans yet.';
}

/* ---------- Messages ---------- */
let toastTimer, toastAction;
function toast(text, label, action, stay) {
  clearTimeout(toastTimer);
  toastAction = action;
  put('#toast', html`<div class="toast"><span>${text}</span><button type="button" data-toast>${label}</button></div>`);
  if (!stay) waitToast();
}
/* It stays while it has the focus or the mouse is on it. */
function waitToast() {
  toastTimer = setTimeout(() => $('.toast:is(:hover, :focus-within)') ? waitToast() : hideToast(), 8000);
}
function hideToast() { clearTimeout(toastTimer); put('#toast', ''); }

/* ---------- Actions ---------- */
function setMode(m) {
  document.documentElement.dataset.mode = m;
  const label = `Switch to ${m === 'dark' ? 'light' : 'dark'} mode`;
  put('#mode', icon(m === 'dark' ? 'sun' : 'moon'));
  $('#mode').setAttribute('aria-label', label);
  $('#mode').title = label;
}
function show(name) {
  for (const v of ['positions', 'portals']) {
    $('#view-' + v).hidden = v !== name;
    const b = $(`.top [data-view=${v}]`);
    if (v === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  if (name === 'portals' && data) renderPortals(); // badges may have changed the open matches
  scrollTo(0, 0);
}
/* Not while the panel is open or somebody is typing: then it happens right after that. */
function refresh() {
  if (refreshDue && !$('#dlg').open && document.activeElement !== $('#q')) load();
}

document.addEventListener('click', e => {
  if (e.target === $('#dlg')) return $('#dlg').close();
  const t = e.target.closest('button');
  if (!t) return;
  const d = t.dataset;
  if (d.open) openPanel(posting(+d.open));
  else if ('close' in d) $('#dlg').close();
  else if (d.view) show(d.view);
  else if (d.tab) { view = d.tab; renderTabs(); showList(); $('#t-' + view).focus({ preventScroll: true }); if (!t.id) scrollTo(0, 0); }
  else if (d.more) { limit += PAGE; renderList(); $('#o-' + d.more)?.focus({ preventScroll: true }); }
  else if (d.say) { $('#say-' + d.in).textContent = d.say; for (const b of t.parentNode.children) b.setAttribute('aria-pressed', b === t); }
  else if ('toast' in d) { hideToast(); toastAction?.(); if (document.activeElement === document.body) focusOn(); }
  else if ('reset' in d) { Object.assign(F, noFilters); $('#q').value = ''; renderOptions(); showList(); ($('#options').hidden ? $('#t-' + view) : $('#f-sort')).focus({ preventScroll: true }); }
  else if ('retry' in d) { $('#fail').hidden = true; $('#wait').hidden = false; load().then(() => $('#main').focus()); }
  else if (t.id === 'opt') { const o = $('#options'); o.hidden = !o.hidden; t.setAttribute('aria-expanded', !o.hidden); }
  else if (t.id === 'mode') { const m = document.documentElement.dataset.mode === 'dark' ? 'light' : 'dark'; setMode(m); try { localStorage.setItem('mode', m); } catch { /* not remembered */ } }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.badgeFor) setBadge(+t.dataset.badgeFor, t.value || null);
  else if (t.closest('#options')) { F[t.name] = t.value; showList(); }
});
$('#q').addEventListener('input', e => { F.q = e.target.value.trim(); showList(); });
$('#q').addEventListener('blur', () => setTimeout(refresh));
$('#dlg').addEventListener('close', () => {
  document.body.append($('#toast'));
  focusOn('o-' + openId);
  openId = null;
  refresh();
});
/* a logo that cannot be loaded becomes initials */
document.addEventListener('error', e => {
  const box = e.target.closest?.('.logo[data-inst]');
  if (!box) return;
  const u = data.inst.get(+box.dataset.inst);
  u.has_logo = false;
  box.outerHTML = letters(u);
}, true);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !loadedAt) return;
  refreshDue ||= Date.now() - loadedAt > 5 * 60e3;
  refresh();
});
/* a window that stays open must not say "today" about yesterday */
setInterval(() => {
  if (document.hidden || !loadedAt || Date.now() - triedAt < 30 * 60e3) return;
  refreshDue = true;
  refresh();
}, 60e3);

setMode(document.documentElement.dataset.mode);
load();
