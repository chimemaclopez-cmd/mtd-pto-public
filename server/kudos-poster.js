'use strict';
// Good CSAT shoutouts for the "Kudos Wall - PH Edition" group chat, posted from this always-on server so they do not
// depend on Mac's computer being awake (Mac, 2026-12-29). Posts through a Teams Workflows webhook in KUDOS_WEBHOOK_URL;
// without it, one read-only check runs at startup and nothing is posted.
//
// zendesk-proxy.js on Mac's computer has the same feature as a backup. Two rules stop double posts:
//   1. A ticket is claimed with an atomic SADD on the shared alert memory before posting. Only the caller that added it posts.
//   2. The local poster stands down while HEARTBEAT_KEY is fresh. The heartbeat stops when a run or a post here fails.
//
// The Holiday Heroes table follows scripts/power-hour-leaderboard.js. If the contest formula changes, change both.
const MEMORY_KEY = 'mtdkpi:teams-alert-memory', HEARTBEAT_KEY = 'mtdkpi:kudos-poster:heartbeat', STATUS_KEY = 'mtdkpi:kudos-poster:status', STANDINGS_KEY = 'mtdkpi:kudos-poster:standings';
// Set to { at: <ms> } to have the standings posted once on their own at the next run. Ignored when over 30 minutes old.
const REQUEST_KEY = 'mtdkpi:kudos-poster:post-standings';
const TICK_MS = 3 * 60 * 1000, LOOKBACK_MS = 12 * 3600 * 1000, STANDINGS_MAX_AGE_MS = 24 * 3600 * 1000;
const CONTEST_START = '2026-12-23', CONTEST_END = '2027-01-05';
const TEAMS = { 'Reymark "Mac" Lopez': 'Mac', 'Jill Sacopon': 'Jill', 'Von Raphael Manlapaz': 'Von', 'Chris Jannou Gonzales': 'Chris' };
const TEAM_OVERRIDES = { 'anthony.go': 'Von' };
const TEAM_ICONS = { Mac: '🟢', Jill: '🔵', Von: '🔴', Chris: '🟣' };
const SHOUTOUT_FALLBACK_LINES = ['Left a good rating today - nice work!', 'Another satisfied customer, no notes needed.', 'Quietly excellent - a good rating says it all.', 'No comment needed - the good rating speaks for itself!', 'Customer approved, no further questions.', "Solid work - that good rating didn't happen by accident.", 'Another one in the win column. Nice work!', 'Good rating, zero drama - just great service.'];
function stablePick(pool, key) { let h = 0; const s = String(key || ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return pool[Math.abs(h) % pool.length]; }
const clean = v => String(v || '').trim().toLowerCase();
const etDate = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(d));
// Card text is Markdown: keep customer text and ticket subjects from turning into links, mentions or formatting.
const plain = v => String(v ?? '').replace(/\s+/g, ' ').trim().replace(/<\/?at>/gi, '').replace(/([\\*_[\]`~#])/g, '\\$1');

function createKudosPoster({ cloudStore, zendeskApiFetch, loadRoster, webhookUrl = '', fetchImpl = fetch, now = () => Date.now() }) {
  const enabled = /^https:\/\//.test(webhookUrl);
  let running = false;

  async function ratingsSince(startMs) {
    let next = `/api/v2/satisfaction_ratings.json?score=received&start_time=${Math.floor(startMs / 1000)}&page[size]=100`; const all = [];
    for (let i = 0; next; i++) {
      if (i >= 100) throw new Error('Too many rating pages, result would be incomplete.');
      const d = await zendeskApiFetch(next); all.push(...(d.satisfaction_ratings || []));
      next = d.meta?.has_more && d.links?.next ? d.links.next.replace(/^https?:\/\/[^/]+/, '') : null;
    }
    return all.filter(r => /^(good|bad)$/.test(r.score));
  }
  async function showMany(kind, ids) {
    const map = new Map(), list = [...new Set(ids.filter(Boolean).map(String))];
    for (let i = 0; i < list.length; i += 100) for (const x of (await zendeskApiFetch(`/api/v2/${kind}/show_many.json?ids=${list.slice(i, i + 100).join(',')}`))[kind] || []) map.set(String(x.id), x);
    return map;
  }
  // ticket id -> { ticket, employee } for tickets held by someone active on the roster
  async function owners(ticketIds, roster) {
    const tickets = await showMany('tickets', ticketIds), users = await showMany('users', [...tickets.values()].map(t => t.assignee_id));
    const byEmail = new Map(roster.map(e => [clean(e.employeeEmail), e])), out = new Map();
    for (const [id, ticket] of tickets) { const employee = byEmail.get(clean(users.get(String(ticket.assignee_id))?.email)); if (employee) out.set(id, { ticket, employee }); }
    return out;
  }

  async function computeStandings(roster) {
    const start = Date.parse(`${CONTEST_START}T05:00:00Z`) - 14 * 864e5; // lookback: a first rating before the contest is not a new one
    const by = new Map();
    for (const r of (await ratingsSince(start)).sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      const id = String(r.ticket_id), cur = by.get(id);
      if (!cur) by.set(id, { date: etDate(r.created_at), final: r });
      else if (new Date(r.updated_at) >= new Date(cur.final.updated_at)) cur.final = r;
    }
    const inside = [...by].filter(([, x]) => x.date >= CONTEST_START && x.date <= CONTEST_END), own = await owners(inside.map(([id]) => id), roster);
    const rows = Object.values(TEAMS).map(team => ({ team, good: 0, bad: 0 }));
    for (const [id, x] of inside) {
      const e = own.get(id)?.employee; if (!e || e.kpiType === 'Excluded') continue;
      const row = rows.find(r => r.team === (TEAM_OVERRIDES[clean(e.employeeEmail).split('@')[0]] || TEAMS[e.teamLeadName]));
      if (row) row[x.final.score]++;
    }
    for (const r of rows) r.pct = r.good + r.bad ? Math.round(1000 * r.good / (r.good + r.bad)) / 10 : null;
    const low = r => r.pct !== null && r.pct < 90;
    rows.sort((a, b) => low(a) - low(b) || b.good - a.good || a.bad - b.bad);
    return { at: now(), rows };
  }
  async function standings(roster) {
    const today = etDate(now()); if (today < CONTEST_START || today > CONTEST_END) return null;
    try {
      const fresh = await computeStandings(roster);
      await cloudStore.kvSetJson(STANDINGS_KEY, fresh, { exSeconds: 2 * 86400 }).catch(() => {});
      return fresh;
    } catch (error) {
      console.error('[kudos-poster] Standings failed, using the last complete table:', error.message);
      const saved = await cloudStore.kvGetJson(STANDINGS_KEY, null).catch(() => null);
      return saved && now() - saved.at < STANDINGS_MAX_AGE_MS ? saved : null;
    }
  }

  const text = (value, extra) => ({ type: 'TextBlock', text: value, wrap: true, ...extra });
  const card = (body, entities = []) => ({ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.5', body, msteams: { width: 'Full', entities } } }] });
  function standingsBlocks(table) {
    const asOf = new Date(table.at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const row = (cells, weight) => ({ type: 'TableRow', cells: cells.map(c => ({ type: 'TableCell', items: [text(String(c), { weight })] })) });
    return [text('🎄 Battle of the Holiday Heroes', { weight: 'Bolder', separator: true, spacing: 'Medium' }), text(`As of ${asOf} ET`, { size: 'Small', spacing: 'None', isSubtle: true }),
      { type: 'Table', columns: [{ width: 3 }, { width: 1 }, { width: 1 }, { width: 2 }], firstRowAsHeader: true, rows: [row(['Team', 'Good', 'Bad', 'CSAT'], 'Bolder'), ...table.rows.map(r => row([`${TEAM_ICONS[r.team]} Team ${r.team}`, r.good, r.bad, r.pct === null ? '-' : `${r.pct}%`], 'Default'))] },
      text('_Unofficial standings. The ranking formula is still being finalized._', { size: 'Small' })];
  }
  function buildMessage({ ticket, employee, comment }, table) {
    const name = String(employee.employeeName || '').trim();
    const body = [
      text('🌟 GOOD CSAT RATING', { weight: 'Bolder', size: 'Medium' }), text(`<at>${name}</at>`),
      text(comment ? `_"${plain(comment)}"_` : `_${stablePick(SHOUTOUT_FALLBACK_LINES, ticket.id)}_`),
      text(comment ? "— customer's own words" : "— no written comment, just a good rating (and we'll take it!)", { size: 'Small', spacing: 'None', isSubtle: true }),
      text(`${plain(ticket.subject || '(no subject)')} · #${ticket.id}`)
    ];
    if (table) body.push(...standingsBlocks(table));
    return card(body, [{ type: 'mention', text: `<at>${name}</at>`, mentioned: { id: clean(employee.employeeEmail), name } }]);
  }

  async function findNew(roster) {
    const since = now() - LOOKBACK_MS, sent = new Set(await cloudStore.kvSmembers(MEMORY_KEY));
    const latest = new Map();
    for (const r of await ratingsSince(since)) { const cur = latest.get(String(r.ticket_id)); if (!cur || new Date(r.updated_at) >= new Date(cur.updated_at)) latest.set(String(r.ticket_id), r); }
    const good = [...latest.values()].filter(r => r.score === 'good' && new Date(r.updated_at || r.created_at) >= since && !sent.has(`teams-good-csat:${r.ticket_id}`)).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
    if (!good.length) return [];
    const own = await owners(good.map(r => r.ticket_id), roster);
    return good.filter(r => own.has(String(r.ticket_id))).map(r => ({ ...own.get(String(r.ticket_id)), comment: String(r.comment || '').trim() }));
  }

  const send = message => fetchImpl(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.timeout(20000) });
  async function postRequestedStandings(roster, status) {
    const request = await cloudStore.kvGetJson(REQUEST_KEY, null);
    if (!request || Number(await cloudStore.kvDel(REQUEST_KEY)) !== 1) return; // only the caller that removed it posts
    if (now() - Number(request.at) > 30 * 60 * 1000) return;
    const table = await standings(roster); if (!table) return;
    const r = await send(card(standingsBlocks(table)));
    status.standingsPost = r.status;
    if (!r.ok) throw new Error(`Teams webhook returned HTTP ${r.status}.`);
  }
  async function post(item, table) {
    const key = `teams-good-csat:${item.ticket.id}`;
    if (Number(await cloudStore.kvSadd(MEMORY_KEY, key)) !== 1) return false; // the other poster already has it
    await cloudStore.kvExpire(MEMORY_KEY, 7 * 86400).catch(() => {});
    // A timeout may still have been delivered, so the claim is kept: a rare missed kudos beats the same one twice.
    const r = await send(buildMessage(item, table));
    if (!r.ok) {
      if (r.status >= 400 && r.status < 500) await cloudStore.kvSrem(MEMORY_KEY, key).catch(() => {}); // refused, so certainly not posted
      throw new Error(`Teams webhook returned HTTP ${r.status}.`);
    }
    return true;
  }

  async function tick() {
    if (running) return null;
    running = true;
    const status = { at: new Date(now()).toISOString(), enabled, ok: false, found: 0, posted: 0 };
    try {
      const roster = ((await loadRoster()).records || []).filter(e => e.active !== false);
      if (!roster.length) throw new Error('The roster snapshot is empty.');
      // Say "I have this" before posting, so the local poster is already standing down.
      if (enabled) await cloudStore.kvSetJson(HEARTBEAT_KEY, { at: now() }, { exSeconds: 900 });
      if (enabled) await postRequestedStandings(roster, status);
      const items = await findNew(roster); status.found = items.length;
      if (!enabled) status.standings = await standings(roster);
      else if (items.length) {
        const table = await standings(roster);
        for (const [i, item] of items.entries()) if (await post(item, i === items.length - 1 ? table : null)) status.posted++; // one table per batch
      }
      status.ok = true;
      if (status.posted) console.log(`[kudos-poster] Posted ${status.posted} shoutout(s).`);
    } catch (error) {
      status.error = String(error.message).replace(/https?:\/\/\S+/g, '[link]');
      console.error('[kudos-poster]', status.error);
      if (enabled) await cloudStore.kvDel(HEARTBEAT_KEY).catch(() => {}); // let the local poster take over
    } finally { running = false; }
    await cloudStore.kvSetJson(STATUS_KEY, status, { exSeconds: 7 * 86400 }).catch(() => {});
    return status;
  }
  function start() {
    if (!cloudStore.isConfigured()) return;
    console.log(`[kudos-poster] ${enabled ? 'On' : 'Off (KUDOS_WEBHOOK_URL is not set)'}`);
    tick(); if (enabled) setInterval(tick, TICK_MS);
  }
  return { tick, start, buildMessage, computeStandings };
}
module.exports = { createKudosPoster, HEARTBEAT_KEY };
