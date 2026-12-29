'use strict';
// Team CSAT for the Holiday Heroes contest: the contest dates and December month to date (both are contest conditions).
// The month is December only, also after January 1 (Mac, 2026-12-30).
// Used by server/kudos-poster.js (Kudos GC card) and scripts/power-hour-leaderboard.js (leaderboard page and the Mac's backup post).
//
// One result per ticket: the date of its first Good/Bad rating decides the period, its latest score counts. For a ticket that was ever
// rated Bad, the owner is whoever held it when it was rated, so a lead who takes it over for recovery does not move it off the team.
const CONTEST_START = '2026-12-23', CONTEST_END = '2027-01-05';
const MTD_START = '2026-12-01', MTD_END = '2026-12-31', MTD_LABEL = 'Dec';
const TEAMS = { 'Reymark "Mac" Lopez': 'Mac', 'Jill Sacopon': 'Jill', 'Von Raphael Manlapaz': 'Von', 'Chris Jannou Gonzales': 'Chris' };
// The attendance workbook lists Anthony Go under Von; the portal roster still says Jean Garcia.
const TEAM_OVERRIDES = { 'anthony.go': 'Von' };
const clean = v => String(v || '').trim().toLowerCase();
const etDate = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(d));
const pct = (good, bad) => good + bad ? Math.round(10000 * good / (good + bad)) / 100 : null;
const isLead = e => /team lead|supervisor|operations manager/i.test(e?.jobTitle || '');
const contestTeam = e => e && e.kpiType !== 'Excluded' ? TEAM_OVERRIDES[clean(e.employeeEmail).split('@')[0]] || TEAMS[e.teamLeadName] || null : null;
const relative = url => url ? url.replace(/^https?:\/\/[^/]+/, '') : null;

async function ratingsSince(zget, startMs) {
  let next = `/api/v2/satisfaction_ratings.json?score=received&start_time=${Math.floor(startMs / 1000)}&page[size]=100`; const all = [];
  for (let i = 0; next; i++) {
    if (i >= 100) throw new Error('Too many rating pages, result would be incomplete.');
    const d = await zget(next); all.push(...(d.satisfaction_ratings || []));
    next = d.meta?.has_more ? relative(d.links?.next) : null;
  }
  return all.filter(r => /^(good|bad)$/.test(r.score));
}
async function showMany(zget, kind, ids) {
  const map = new Map(), list = [...new Set(ids.filter(Boolean).map(String))];
  for (let i = 0; i < list.length; i += 100) for (const x of (await zget(`/api/v2/${kind}/show_many.json?ids=${list.slice(i, i + 100).join(',')}`))[kind] || []) map.set(String(x.id), x);
  return map;
}
// What happened up to the first rating: when it was rated and who had held the ticket by then, oldest first.
async function heldBefore(zget, id) {
  let next = `/api/v2/tickets/${id}/audits.json?per_page=100`; const audits = [];
  while (next) { const d = await zget(next); audits.push(...(d.audits || [])); next = relative(d.next_page); }
  audits.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const rated = audits.find(a => (a.events || []).some(e => e.field_name === 'satisfaction_score' && /^(good|bad)$/i.test(String(e.value))));
  const holders = [];
  for (const a of audits) { if (rated && new Date(a.created_at) > new Date(rated.created_at)) break; for (const e of a.events || []) if (e.field_name === 'assignee_id' && e.value) holders.push(String(e.value)); }
  return { ratedAt: rated?.created_at || null, holders };
}

async function computeTeamCsat({ zget, roster, now = Date.now() }) {
  const from = [CONTEST_START, MTD_START].sort()[0];
  // 14 days of lookback so a rating first given before the period and changed during it is not mistaken for a new one.
  const byTicket = new Map();
  for (const r of (await ratingsSince(zget, Date.parse(`${from}T05:00:00Z`) - 14 * 864e5)).sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const id = String(r.ticket_id), cur = byTicket.get(id);
    if (!cur) byTicket.set(id, { id, first: r.created_at, final: r, everBad: r.score === 'bad' });
    else { cur.everBad = cur.everBad || r.score === 'bad'; if (new Date(r.updated_at) >= new Date(cur.final.updated_at)) cur.final = r; }
  }
  let list = [...byTicket.values()].filter(x => etDate(x.first) >= from);
  const everBad = list.filter(x => x.everBad);
  for (let i = 0; i < everBad.length; i += 5) await Promise.all(everBad.slice(i, i + 5).map(async x => { const h = await heldBefore(zget, x.id); x.first = h.ratedAt || x.first; x.holders = h.holders; }));
  list = list.filter(x => etDate(x.first) >= from);
  const tickets = await showMany(zget, 'tickets', list.map(x => x.id));
  const users = await showMany(zget, 'users', [...[...tickets.values()].map(t => t.assignee_id), ...everBad.flatMap(x => x.holders || [])]);
  const byEmail = new Map(roster.filter(e => e.active !== false).map(e => [clean(e.employeeEmail), e]));
  const employee = userId => byEmail.get(clean(users.get(String(userId))?.email));
  const rows = Object.values(TEAMS).map(team => ({ team, good: 0, bad: 0, mtdGood: 0, mtdBad: 0 })), ratings = [], month = { good: 0, bad: 0 };
  for (const x of list) {
    const holders = x.holders || [], date = etDate(x.first), score = x.final.score;
    let owner = employee(holders.length ? holders.at(-1) : tickets.get(x.id)?.assignee_id);
    if (isLead(owner) && holders.length) owner = holders.map(employee).filter(e => e && !isLead(e)).at(-1) || owner;
    const row = rows.find(r => r.team === contestTeam(owner)), inContest = date >= CONTEST_START && date <= CONTEST_END, inMonth = date >= MTD_START && date <= MTD_END;
    if (inMonth) month[score]++;
    if (inContest) ratings.push({ id: x.id, date, score, email: clean(owner?.employeeEmail), ticket: tickets.get(x.id) });
    if (!row) continue;
    if (inContest) row[score]++;
    if (inMonth) row[score === 'good' ? 'mtdGood' : 'mtdBad']++;
  }
  for (const r of rows) { r.pct = pct(r.good, r.bad); r.mtdPct = pct(r.mtdGood, r.mtdBad); }
  const low = r => r.pct !== null && r.pct < 90;
  rows.sort((a, b) => low(a) - low(b) || b.good - a.good || a.bad - b.bad);
  return { at: now, month: MTD_LABEL, rows, ratings, siteMonth: month };
}
module.exports = { computeTeamCsat, ratingsSince, showMany, contestTeam, TEAMS, CONTEST_START, CONTEST_END, etDate };
