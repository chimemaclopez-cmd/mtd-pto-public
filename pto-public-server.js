'use strict';
/*
  Standalone public PTO server for reps.

  Deliberately separate from zendesk-proxy.js: this process only ever exposes
  PTO request filing/status plus the minimal read-only roster/schedule data
  needed to calculate conflicts and staffing forecasts. It never touches
  Zendesk credentials, the roster/schedule/attendance WRITE endpoints, KPI
  results, or any of the internal monitoring dashboards.

  Team leaders may review and pre-approve requests for their direct reports.
  Charlotte Sanchez may submit a final-approval decision, which is queued for
  the local admin server to apply together with schedule/attendance integration.
  Declines, partial approvals, cancellations, and threshold settings remain on
  the local admin dashboard (zendesk-proxy.js).

  Auth: each rep has their own account (email + password), verified server-side.
  There is no shared link secret anymore - the login form is the gate, and
  every identity-sensitive write is scoped to the signed-in session, never to
  whatever the client claims in the request body.

  Data lives in Upstash (shared with zendesk-proxy.js's background sync loop),
  not on this server's local disk - safe to run on a host with no persistent
  storage (e.g. Render's free tier).

  Required env vars:
    UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN  - shared cloud data store
    PTO_ADMIN_KEY                                      - admin-only credential reset endpoint
  Optional:
    PORT (default 3050)
    STATUS_WALL_KEY - shared secret for the read-only /status-wall board (a link, not a
      per-person login, meant for a floor TV/monitor). Set it to any random string and
      share the link as https://<host>/status-wall?key=<that value>; the key is stored in
      an HttpOnly cookie after the first visit so it doesn't have to stay in the URL bar.
*/

const http = require('http');
const { buildHelpArticleSources } = require('./server/help-center.js');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cloudStore = require('./server/kv-store.js');
const ptoLogic = require('./server/pto-logic.js');
const ptoPassword = require('./server/password.js');
const emailService = require('./server/email-service.js');
const { eodReportHtml, eodEmailDraft } = require('./server/eod-report-html.js');

const PORT = Number(process.env.PORT || 3050);
const ADMIN_KEY = process.env.PTO_ADMIN_KEY || '';
// Optional: powers the "Rephrase" button on Alignment/Announcement composers and the Alignment
// contradiction review. Set GROQ_API_KEY in this service's environment (Render dashboard, not
// a committed file) - left blank, those features just show "not configured yet."
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
// Groq fully retired the llama-3.1/3.3 family (confirmed live against /openai/v1/models -
// the old default 404s with "model does not exist"); gpt-oss-20b is their closest current
// equivalent (small, fast, verified to support both plain and response_format:json_object
// calls, which is all callGroq ever needs).
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
function callGroq(prompt, { maxTokens = 1024, json = false } = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: GROQ_MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }], ...(json ? { response_format: { type: 'json_object' } } : {}) });
    const req = https.request({
      hostname: 'api.groq.com',
      path: '/openai/v1/chat/completions',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Length': Buffer.byteLength(body) },
      timeout: 25000
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { return reject(new Error('Groq returned an unreadable response.')); }
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(parsed.error?.message || `Groq returned HTTP ${res.statusCode}.`));
        const text = parsed.choices?.[0]?.message?.content;
        if (!text) return reject(new Error('Groq returned no suggestion - try again with shorter text.'));
        resolve(text.trim());
      });
    });
    req.on('timeout', () => req.destroy(new Error('Groq request timed out.')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
// Internal company AI assistant ("PapagoAI Copilot", service name tsr-bot) - the same one
// already used company-wide to review Zendesk tickets for sentiment/risk. This server never
// calls tsr-bot itself: tsr-bot.d.chime.me returned a bare "500 Internal Server Error" (openresty)
// to every request made from Render, while the exact same request succeeds from a machine on
// Lofty's own network - it's evidently not reachable from outside the company network. So the
// actual auth (send-code/verify) and chat/messages calls happen client-side, in the browser of
// whoever is connecting or triaging (their browser is on a network that can reach it). This
// server's only job is to persist the resulting token in Upstash so it's shared across every
// BQA reviewer's browser, and to cache AI triage results. See the /api/admin/copilot/* and
// /api/qa/dsat-review/save-analysis routes near /api/qa/dsat-review.
const COPILOT_AUTH_KEY = 'mtdkpi:copilot-auth';
async function loadCopilotAuth() { return cloudStore.kvGetJson(COPILOT_AUTH_KEY, null); }
async function saveCopilotAuth(auth) { return cloudStore.kvSetJson(COPILOT_AUTH_KEY, auth); }
async function clearCopilotAuth() { return cloudStore.kvSetJson(COPILOT_AUTH_KEY, null); }
// Bumped to v2 when the AI triage shape changed (sentiment Positive/Neutral/Negative -> Angry/
// Frustrated/Calm, risk Low/Medium/High -> high_risk/critical/none, plus new patience/evidence
// fields) - old cached entries are a different, incompatible shape, so this starts fresh rather
// than rendering stale values under the new badge logic.
const DSAT_AI_CACHE_KEY = 'mtdkpi:dsat-ai-cache-v2';
const SERVICE_RECOVERY_AI_CACHE_KEY = 'mtdkpi:service-recovery-ai-cache';
// LoftIQ: the portal's own Copilot-backed Q&A bot (see /api/my/loftiq/* below). Threads are keyed
// per employee, then per "scope" (a specific record a question was asked about - a DSAT ticket, a
// coaching log, a PTO request - or 'general' for the main LoftIQ tab with no record in view) so
// questions asked while looking at the same record share one running conversation, same as
// Workbench's own "Rex" bot being ticket-scoped. lastViewed is separate (own tiny map) purely to
// compute an "unread answers" count for the existing notification bell - no new notification
// system, just one more field on the same getMyNotifications() response.
const LOFTIQ_CONVERSATIONS_KEY = 'mtdkpi:loftiq-conversations';
const LOFTIQ_LAST_VIEWED_KEY = 'mtdkpi:loftiq-last-viewed';

// Bump this whenever pto-public.html gets a user-facing feature worth flagging - returning
// reps whose credential.lastSeenVersion is behind this get a "what's new" popup on next
// sign-in (see /api/my/whats-new-seen) instead of the full first-time welcome tour.
const PORTAL_VERSION = '2.3.111';
const STATUS_WALL_KEY = process.env.STATUS_WALL_KEY || '';
const STATUS_WALL_COOKIE_NAME = 'status_wall_key';
const ROSTER_CONTACT_FIELDS = ['nickname','contactNumber','contactEmail','emergencyContactName','emergencyContactRelationship','emergencyContactNumber','currentResidence','birthday'];
// Broader than ROSTER_CONTACT_FIELDS - what a team lead can edit on a direct report's full
// profile via /api/my/team-roster. Deliberately excludes employeeEmail (their login
// identity), teamLeadName/teamLeadEmail (re-org), employmentStatus/active/separationDate
// (HR-sensitive, stays admin-only on MTD_Roster_Management.html) - only day-to-day profile
// fields a lead would reasonably self-serve, plus employeeId which is admin/lead-set only
// (never in ROSTER_CONTACT_FIELDS, so a rep can never set their own).
const TEAM_EDITABLE_PROFILE_FIELDS = ['employeeName','employeeId','jobTitle','primaryChannel','kpiType','hireDate','scheduleGroup','seniorTsrAssignment','notes',...ROSTER_CONTACT_FIELDS];
// Mirrors shared/kpi-config.js's ATTENDANCE_CODES - duplicated here (like ROSTER_CONTACT_FIELDS
// above) since this file is CommonJS and that config lives in an ES module.
const ATTENDANCE_CODES = ['ONSITE','WFH','LATE','RD','PTO','PARTIAL_PTO','SL','EL','SL-HD','EL-HD','NCNS','A','BL','SUSPENDED'];
// Used only by the Daily EOD Report's Onsite/WFH/Present/Out breakdown (see /api/my/site-metrics
// below) - RD/PTO/PARTIAL_PTO are known ahead of time, the rest are same-day or exceptional.
const PLANNED_OUT_CODES = new Set(['RD', 'PTO', 'PARTIAL_PTO']);
const UNPLANNED_OUT_CODES = new Set(['SL', 'SL-HD', 'EL', 'EL-HD', 'NCNS', 'A', 'BL', 'SUSPENDED']);
// Mirrors shared/scoring.js's performanceStatus() tiering (best to worst), duplicated here
// for the same CommonJS/ES-module reason as ATTENDANCE_CODES above.
const PERFORMANCE_TIER = { Exceptional: 4, Exceeds: 3, Meets: 2, Watch: 1, Intervention: 0 };
// Mirrors shared/scoring.js's scoreCsat/performanceStatus (also duplicated in zendesk-proxy.js
// as scoreCsatBand/its own inline tiering) - needed here too now that a DSAT dispute can be
// decided from this deployed portal, not just the local admin tool.
function scoreCsatBandForDsat(v, weight = 40) {
  if (v == null || !Number.isFinite(+v)) return { points: null };
  v = +v;
  const band = (score, multiplier, points) => ({ score, multiplier, points });
  return v >= 95 ? band(5, 1, weight) : v >= 90 ? band(4, .9, weight * .9) : v >= 85 ? band(3, .8, weight * .8) : v >= 80 ? band(2, .7, weight * .7) : band(1, .6, weight * .6);
}
function performanceStatusForDsat(value) {
  if (value == null) return 'Not Rated';
  return value >= 95 ? 'Exceptional' : value >= 90 ? 'Exceeds' : value >= 85 ? 'Meets' : value >= 80 ? 'Watch' : 'Intervention';
}
// Computes the "after approved dispute" KPI preview for one KPI-results row, given how many
// of that employee's disputes are currently APPROVED for that same period. Deliberately a pure
// function of the row + a count, not of any single dispute record, so /api/my/kpi can call it
// fresh on every read (see below) instead of trusting a value cached at decide-time, which
// would go stale the moment a second dispute for the same employee/period gets approved.
function buildDsatKpiAdjustment(row, notValidDsatCount) {
  if (!notValidDsatCount) return null;
  const csat = row.csat || {}, good = csat.good || 0, bad = csat.bad || 0;
  const adjustedBad = Math.max(0, bad - notValidDsatCount), adjustedValid = good + adjustedBad;
  const adjustedRate = adjustedValid ? good / adjustedValid * 100 : null;
  const adjustedScore = adjustedRate == null ? { points: null } : scoreCsatBandForDsat(adjustedRate);
  const delta = (csat.points != null && adjustedScore.points != null) ? adjustedScore.points - csat.points : null;
  const adjustment = {
    notValidDsatCount, adjustedCsatGood: good, adjustedCsatBad: adjustedBad, adjustedCsatRate: adjustedRate, adjustedCsatPoints: adjustedScore.points,
    baseKpiBefore: row.baseKpi, finalKpiBefore: row.finalKpi, performanceStatusBefore: row.performanceStatus,
    adjustedBaseKpi: (row.baseKpi != null && delta != null) ? row.baseKpi + delta : row.baseKpi,
    adjustedFinalKpi: (row.finalKpi != null && delta != null) ? row.finalKpi + delta : row.finalKpi
  };
  adjustment.adjustedPerformanceStatus = performanceStatusForDsat(adjustment.adjustedFinalKpi);
  return adjustment;
}
const ATTENDANCE_UPDATES_KEY = 'mtdkpi:attendance-updates';
// Team leads correcting a direct report's schedule for one specific day (e.g. so the Status
// Wall stops flagging an "Off Queue" rep whose schedule just doesn't match reality) queue their
// single-day override here, the same request-queue pattern ATTENDANCE_UPDATES_KEY uses - this
// server has no local filesystem access to write schedules.json directly, so zendesk-proxy.js's
// syncScheduleOverrideUpdatesFromCloud() drains this queue on its next cloud-sync tick.
const SCHEDULE_OVERRIDE_UPDATES_KEY = 'mtdkpi:schedule-override-updates';
// Team leads correcting a direct report's PERMANENT weekly pattern (not just one day) queue
// their weekday-template edit here instead - same no-local-filesystem-access reasoning as
// SCHEDULE_OVERRIDE_UPDATES_KEY above. zendesk-proxy.js's syncScheduleTemplateUpdatesFromCloud()
// drains this queue, editing the employee's active schedules.json record in place (preserving
// the prior state in data.history first), not creating a new effective-dated period.
const SCHEDULE_TEMPLATE_UPDATES_KEY = 'mtdkpi:schedule-template-updates';
const ATTENDANCE_ATTACHMENTS_KEY = 'mtdkpi:attendance-attachments';
const ATTACHMENT_LEAVE_CODES = ['SL', 'EL', 'SL-HD', 'EL-HD'];
// Metadata-only index (no file contents) of which employee/date pairs have a supporting document
// attached. The upload queue above is drained by zendesk-proxy.js as soon as it saves the file to
// OneDrive, so without this index the portal would have no way to know a document exists (the
// weekly report's attendance section reads it to note "medcert/document attached").
const ATTENDANCE_ATTACHMENT_INDEX_KEY = 'mtdkpi:attendance-attachment-index';
const MAX_ATTACHMENT_BASE64_LENGTH = 4 * 1024 * 1024; // ~3MB original file, base64-encoded
const PROFILE_PHOTO_KEY_PREFIX = 'mtdkpi:profile-photo:';
// The client resizes/compresses to a small square JPEG before ever uploading, so a generous
// cap here is just a backstop against something slipping past that, not the primary control.
const MAX_PROFILE_PHOTO_BASE64_LENGTH = 700 * 1024;
const MAX_REWARD_IMAGE_BASE64_LENGTH = 700 * 1024;
const SESSION_COOKIE_NAME = 'pto_session';
const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60; // 14 days
const MTD_ROOT = __dirname;
const SNAPSHOT_MAX_AGE_MS = Number(process.env.PTO_SNAPSHOT_CACHE_MS || 15000);
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 10 * 60 * 1000; // 10 minutes
const FINAL_PTO_APPROVER_EMAILS = new Set(['charlotte@lofty.com', 'jason@lofty.com', 'feifei.lei@lofty.com', 'jingjing.li@lofty.com']);

ptoLogic.PTO_ACTIVE_STATUSES.add('PRE_APPROVED');
ptoLogic.PTO_ACTIVE_STATUSES.add('FINAL_APPROVAL_QUEUED');
ptoLogic.PTO_ACTIVE_STATUSES.add('FINAL_APPROVAL_APPLYING');

if (!cloudStore.isConfigured()) {
  console.error('Missing UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN. The public PTO server has nowhere to store data - refusing to start.');
  process.exit(1);
}

const STATIC_SHARED = new Set(['lotti-robot.json', 'ui-utils.js', 'date-utils.js', 'kpi-config.js', 'roster-service.js', 'pto-service.js', 'auth-service.js', 'my-data-service.js', 'chat-service.js', 'announcement-service.js', 'phone-utils.js', 'csat-dispute-service.js', 'schedule-request-service.js', 'coaching-service.js', 'evaluation-service.js', 'disciplinary-service.js', 'activity-config.js', 'loading-status.js', 'loading-status.css', 'kpi.css', 'site-metrics-service.js', 'qa-dsat-service.js', 'alignment-service.js', 'rich-text.js', 'training-service.js', 'rewards-service.js', 'mbr-report.js', 'service-recovery-service.js', 'risk-tagging-service.js', 'loftiq-service.js', 'xlsx-writer.js', 'operational-notes-service.js', 'qa-evaluation-service.js', 'learning-service.js', 'huddle-log-service.js', 'eod-report-service.js']);
// moatable-logo.png was missing from this list entirely - every printable PDF (Coaching,
// Evaluations, Disciplinary, and now QA Scorecard) references it via an <img> tag, so it's been
// silently 404ing and rendering with only the Lofty logo since whichever PDF first added it.
const STATIC_SHARED_BINARY = new Set(['img/lofty-logo.png', 'img/moatable-logo.png', 'img/icon-192.png', 'img/icon-512.png', 'img/icon-512-maskable.png', 'img/apple-touch-icon.png', 'img/csat-banner.png', 'img/learning-thumb-zendesk-sop.png', 'img/learning-thumb-team-onboarding.png', 'img/learning-thumb-intro-lofty.png', 'img/learning-thumb-jira-training.png', 'img/learning-thumb-ess-training.png', 'img/learning-thumb-tsr-escalation.png', 'img/learning-thumb-toolkit-remove-listing-photos.png', 'img/learning-thumb-toolkit-remove-sold-listing.png', 'img/learning-thumb-toolkit-image-sync.png', 'img/learning-thumb-toolkit-landing-page.png', 'img/learning-thumb-toolkit-blog-editor.png', 'img/learning-thumb-toolkit-copy-website.png', 'img/learning-thumb-toolkit-domain-transfer.png', 'img/learning-thumb-lofty-front.png', 'img/learning-thumb-fbe-billing-basics.png', 'img/learning-thumb-lofty-aos.png', 'img/learning-thumb-hubspot-owners.png', 'vendor/pptxgen.bundle.js', 'vendor/jspdf.umd.min.js']);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': type, ...extraHeaders });
  res.end(text);
}

function sendBinary(res, status, buffer, type) {
  res.writeHead(status, { 'Content-Type': type });
  res.end(buffer);
}

function contentTypeFor(file) {
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.png')) return 'image/png';
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 2_000_000) req.destroy(); });
    req.on('end', () => { if (!data) return resolve({}); try { resolve(JSON.parse(data)); } catch (error) { reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 })); } });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  header.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const key = pair.slice(0, idx).trim();
    if (key) out[key] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sessionCookieHeader(token, isSecureReq) {
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${isSecureReq ? '; Secure' : ''}`;
}

function clearSessionCookieHeader(isSecureReq) {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isSecureReq ? '; Secure' : ''}`;
}

function statusWallKeyMatches(parsed, cookies) {
  if (!STATUS_WALL_KEY) return false;
  const supplied = parsed.searchParams.get('key') || cookies[STATUS_WALL_COOKIE_NAME] || '';
  return timingSafeEqualStr(supplied, STATUS_WALL_KEY);
}
function statusWallCookieHeader(isSecureReq) {
  return `${STATUS_WALL_COOKIE_NAME}=${STATUS_WALL_KEY}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${365 * 24 * 60 * 60}${isSecureReq ? '; Secure' : ''}`;
}

// --- Status Wall: a read-only, floor-display view combining the rep's clock/status with
// short-lived Zendesk presence and assigned-work signals published by the local server.
const STATUS_WALL_BREAK_MAX_MINUTES = 15;
const STATUS_WALL_LUNCH_MAX_MINUTES = 60;
const STATUS_WALL_QUEUE_IDS = new Set(['CALL', 'CHAT', 'EMAIL', 'EMAIL_CHAT', 'LEAD_IMPORT', 'SENIOR_TSR']);
const STATUS_WALL_ACTIVITY_NAMES = {
  CALL: 'Call', CHAT: 'Chat', EMAIL: 'Email', EMAIL_CHAT: 'Email / Chat', LEAD_IMPORT: 'Lead Import', SENIOR_TSR: 'Senior TSR',
  SHORT_BREAK: 'Break', LUNCH: 'Lunch',
  COACHING: 'Coaching', TRAINING: 'Training', TEAM_HUDDLE: 'Team Huddle', ONE_ON_ONE: '1:1 Session', QA_REVIEW: 'QA Review',
  MEETING: 'Meeting', CALIBRATION: 'Calibration', SIDE_BY_SIDE: 'Side-by-Side', PROJECT_WORK: 'Project Work', ADMIN: 'Admin',
  DOCUMENTATION: 'Documentation', CASE_REVIEW: 'Case Review', OTHER_OFFLINE: 'Other Offline Task', OFFLINE: 'Offline'
};
function easternDateParts(date) {
  const out = {};
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(date).forEach(p => { if (p.type !== 'literal') out[p.type] = p.value; });
  return out;
}
function addMonthsToDate(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + months, d)).toISOString().slice(0, 10);
}
function daysBetweenDates(fromDate, toDate) {
  return Math.round((new Date(toDate + 'T00:00:00Z').getTime() - new Date(fromDate + 'T00:00:00Z').getTime()) / 86400000);
}
// Next occurrence of a rep's month/day from today (year-agnostic - the stored birthday's
// year is irrelevant, only month/day repeats annually).
function nextBirthdayInfo(birthday, todayDate) {
  if (!ptoLogic.validDate(birthday)) return null;
  const [, bm, bd] = birthday.split('-');
  const thisYear = todayDate.slice(0, 4);
  let next = `${thisYear}-${bm}-${bd}`;
  if (next < todayDate) next = `${Number(thisYear) + 1}-${bm}-${bd}`;
  return { nextDate: next, daysUntil: daysBetweenDates(todayDate, next), isToday: next === todayDate };
}
// Next work-anniversary occurrence from Hire Date - same year-agnostic month/day logic as
// nextBirthdayInfo, plus the year count that anniversary actually completes.
function nextAnniversaryInfo(hireDate, todayDate) {
  if (!ptoLogic.validDate(hireDate) || hireDate > todayDate) return null;
  const [hy, hm, hd] = hireDate.split('-');
  const thisYear = todayDate.slice(0, 4);
  let next = `${thisYear}-${hm}-${hd}`;
  if (next < todayDate) next = `${Number(thisYear) + 1}-${hm}-${hd}`;
  const yearsCompleted = Number(next.slice(0, 4)) - Number(hy);
  if (yearsCompleted < 1) return null; // hasn't reached a first anniversary yet
  return { nextDate: next, daysUntil: daysBetweenDates(todayDate, next), isToday: next === todayDate, years: yearsCompleted };
}
// A rep is "on probation" for their first 5 full months of tenure - one monthly eval per
// month, ending at the month-5 mark (regularization decision). dueDate is the boundary of
// the CURRENT eval month (always today or in the future, by construction of monthsEmployed),
// so daysUntilDue tells a team lead how much runway is left to complete that month's eval.
function probationEvalInfo(hireDate, todayDate) {
  if (!ptoLogic.validDate(hireDate) || hireDate > todayDate) return null;
  let monthsEmployed = 0;
  while (monthsEmployed < 6 && addMonthsToDate(hireDate, monthsEmployed + 1) <= todayDate) monthsEmployed++;
  if (monthsEmployed >= 5) return null;
  const evalMonth = monthsEmployed + 1;
  const dueDate = addMonthsToDate(hireDate, evalMonth);
  return { evalMonth, dueDate, daysUntilDue: daysBetweenDates(todayDate, dueDate) };
}
// Finds the UTC instant that corresponds to a given Eastern wall-clock date+time, correcting once
// for the DST offset (same technique as zendesk-proxy.js's easternEpoch) - used to give the client
// a stable "since" timestamp for the Late Login case (how long past their scheduled shift start).
// A rep must Time In before their status can change - clockedInAt is set on Time In, cleared
// (with the status too) on Time Out, so "clocked in" always means "clocked in TODAY", not stale
// from a prior day.
function repStatusClockedInToday(entry) {
  if (!entry?.clockedInAt) return false;
  const now = easternDateParts(new Date());
  const then = easternDateParts(new Date(entry.clockedInAt));
  return `${now.year}-${now.month}-${now.day}` === `${then.year}-${then.month}-${then.day}`;
}
function easternEpochMs(dateStr, minutesSinceMidnight) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const hours = Math.floor(minutesSinceMidnight / 60), mins = minutesSinceMidnight % 60;
  const guess = Date.UTC(y, m - 1, d, hours, mins);
  const parts = easternDateParts(new Date(guess));
  const represented = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return guess - (represented - guess);
}
// Codes where Team Attendance already explains why someone isn't online - the Status Wall
// should show that reason instead of guessing "Not Reported"/Late Login. ONSITE/WFH/LATE/
// PARTIAL_PTO are deliberately excluded: those still expect the person online for some or
// all of the shift, so a missing live signal there is still worth flagging as normal.
const STATUS_WALL_ATTENDANCE_AWAY_LABELS = {
  PTO: 'PTO', SL: 'Sick Leave', 'SL-HD': 'Sick Leave (Half Day)', EL: 'Emergency Leave',
  'EL-HD': 'Emergency Leave (Half Day)', NCNS: 'No Call No Show', A: 'Absent',
  BL: 'Bereavement Leave', SUSPENDED: 'Suspended'
};
// Mirrors zendesk-proxy.js's QUEUE_CALL_ACTIVITY_IDS/QUEUE_TICKET_ACTIVITY_IDS - the same
// split it uses to decide whether a scheduled activity is one that should show a live signal
// (Talk call, or recent Zendesk/Jira ticket touch) versus a planned offline block (break,
// lunch, meeting, etc.) that has nothing to check against.
const STATUS_WALL_QUEUE_CALL_ACTIVITY_IDS = new Set(['CALL', 'SENIOR_TSR']);
const STATUS_WALL_QUEUE_TICKET_ACTIVITY_IDS = new Set(['CHAT', 'EMAIL', 'EMAIL_CHAT', 'LEAD_IMPORT']);
const STATUS_WALL_SCHEDULE_ACTIVITY_LABELS = {
  CALL: 'Call', CHAT: 'Chat', EMAIL: 'Email', EMAIL_CHAT: 'Email / Chat', LEAD_IMPORT: 'Lead Import',
  SENIOR_TSR: 'Senior TSR', SHORT_BREAK: 'Short Break', LUNCH: 'Lunch', COACHING: 'Coaching',
  TRAINING: 'Training', TEAM_HUDDLE: 'Team Huddle', ONE_ON_ONE: '1:1 Session', QA_REVIEW: 'QA Review',
  MEETING: 'Meeting', CALIBRATION: 'Calibration', SIDE_BY_SIDE: 'Side-by-Side', PROJECT_WORK: 'Project Work',
  ADMIN: 'Admin', DOCUMENTATION: 'Documentation', CASE_REVIEW: 'Case Review', SYSTEM_DOWNTIME: 'System Downtime',
  OTHER_OFFLINE: 'Other Offline Task', OFFLINE: 'Offline', PTO: 'PTO', RD: 'RD'
};
// Mirrors zendesk-proxy.js's validExactTime - Team Schedule's day-override exactActivities
// blocks use minute-precision start/end times, unlike the 30-minute-only assignment grid.
const TEAM_SCHEDULE_EXACT_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function statusWallClockOf(minutes) {
  const value = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}
// Ported from zendesk-proxy.js's resolveCurrentActivity - resolves what a rep's schedule says
// they should be doing at this exact minute (an exact-time override block if one is set for
// today, else the 30-minute assignment grid), so the wall can tell "scheduled for Call/Chat
// but showing no live signal" apart from a generic "Not Reported" with no queue context.
function statusWallResolveScheduledActivity(resolved, nowMinutes, shiftStart, shiftEnd, overnight) {
  if (resolved.missingSchedule) return { activityId: null };
  let effectiveNow = nowMinutes;
  if (overnight && effectiveNow < shiftStart) effectiveNow += 1440;
  if (!resolved.override && resolved.record?.exactActivities?.[resolved.weekday]) {
    for (const exact of resolved.record.exactActivities[resolved.weekday]) {
      let s = ptoLogic.minutesOf(exact.startTime), e = ptoLogic.minutesOf(exact.endTime);
      if (s < shiftStart && shiftEnd > 1440) s += 1440;
      if (e <= s) e += 1440;
      if (effectiveNow >= s && effectiveNow < e) return { activityId: String(exact.activityId ?? '').trim() || null };
    }
  }
  const slotClock = statusWallClockOf(Math.floor(effectiveNow / 30) * 30 % 1440);
  const assignment = resolved.template?.assignments?.[slotClock];
  return { activityId: assignment ? String(assignment).trim() || null : null };
}
async function computeStatusWall() {
  const roster = (await loadRosterSnapshot()).records.filter(x => x.active && ['Voice Jr TSR', 'Non-Voice Jr TSR', 'Senior TSR', 'Database Agent'].includes(x.kpiType));
  const schedules = await loadScheduleSnapshot();
  const attendance = await loadAttendanceSnapshot();
  const repStatusData = await loadRepStatus();
  const statusSignals = await loadStatusSignalsSnapshot();
  const signalsFresh = Date.now() - new Date(statusSignals.generatedAt || 0).getTime() <= 2 * 60 * 1000;
  const channelSignalsAvailable = signalsFresh && Boolean(statusSignals.sources?.calls || statusSignals.sources?.availability);
  const ticketSignalsAvailable = signalsFresh && Boolean(statusSignals.sources?.zendeskTickets || statusSignals.sources?.jiraTickets);
  const signalsAvailable = channelSignalsAvailable || ticketSignalsAvailable;
  const workActivityMaxMinutes = Math.max(1, Number(statusSignals.workActivityMaxMinutes || 5));
  const statuses = repStatusData.statuses || {};
  const nowParts = easternDateParts(new Date());
  const todayDate = `${nowParts.year}-${nowParts.month}-${nowParts.day}`;
  const nowMinutes = Number(nowParts.hour) * 60 + Number(nowParts.minute);
  const rows = [];
  for (const emp of roster) {
    const email = ptoLogic.cleanEmail(emp.employeeEmail);
    const resolved = ptoLogic.scheduleForDate(schedules, email, todayDate);
    const t = resolved.template;
    const entry = statuses[email] || null;
    const clockedInTodayFlag = repStatusClockedInToday(entry);
    const activityId = entry?.activityId || '';
    const updatedAtMs = entry?.updatedAt ? new Date(entry.updatedAt).getTime() : null;
    const hasActivityToday = clockedInTodayFlag && Boolean(activityId) && updatedAtMs != null;
    const signal = signalsAvailable ? statusSignals.byEmail?.[email] || null : null;
    const liveOnCall = Boolean(signal?.onCall);
    const liveOnChat = Boolean(signal?.onChat);
    const liveOnWrapUp = Boolean(signal?.onWrapUp);
    const liveOnline = Boolean(signal?.online || liveOnCall || liveOnChat || liveOnWrapUp);
    const zendeskActivityMs = signal?.zendeskActivityAt ? new Date(signal.zendeskActivityAt).getTime() : 0;
    const jiraActivityMs = signal?.jiraActivityAt ? new Date(signal.jiraActivityAt).getTime() : 0;
    const activityCutoffMs = Date.now() - workActivityMaxMinutes * 60 * 1000;
    const recentZendeskWork = zendeskActivityMs >= activityCutoffMs;
    const recentJiraWork = jiraActivityMs >= activityCutoffMs;
    // Senior TSR and Database Agent (Lead Import) both work a flexible schedule and aren't held
    // to shift/queue adherence - only surface them on the wall when they're actively doing real
    // work (a call for Senior TSR; any live signal for Database Agent, since Lead Import work
    // shows up as ticket/Jira activity, not a call or chat), never as "Not Reported"/"Off Queue"/
    // "Off Shift" for schedule blocks neither role is bound to.
    if (emp.kpiType === 'Senior TSR' && !liveOnCall) continue;
    if (emp.kpiType === 'Database Agent' && !(liveOnCall || liveOnChat || recentZendeskWork || recentJiraWork)) continue;
    const latestWorkMs = Math.max(recentZendeskWork ? zendeskActivityMs : 0, recentJiraWork ? jiraActivityMs : 0);
    const manualNonQueue = hasActivityToday && !STATUS_WALL_QUEUE_IDS.has(activityId);
    const manualStatusIsNewer = manualNonQueue && updatedAtMs > latestWorkMs;
    const selfReportedQueue = hasActivityToday && STATUS_WALL_QUEUE_IDS.has(activityId);
    const scheduledToday = !resolved.missingSchedule && Boolean(t) && !t.off;
    const todaysAttendanceCode = ptoLogic.attendanceCodeOnDate(attendance, email, todayDate);
    const attendanceAwayLabel = STATUS_WALL_ATTENDANCE_AWAY_LABELS[todaysAttendanceCode] || '';
    // attendanceLocationOnDate only reads the extra `location` field a LATE entry can carry -
    // a bare ONSITE/WFH code IS the location itself, so check the code directly for those.
    const workLocation = todaysAttendanceCode === 'ONSITE' ? 'Onsite'
      : todaysAttendanceCode === 'WFH' ? 'WFH'
      : todaysAttendanceCode === 'LATE' ? (ptoLogic.attendanceLocationOnDate(attendance, email, todayDate) === 'WFH' ? 'WFH' : 'Onsite')
      : '';

    let shiftStart = 0, shiftEnd = 0, onShiftNow = false;
    if (scheduledToday) {
      shiftStart = ptoLogic.minutesOf(t.shiftStartEastern);
      const shiftEndRaw = ptoLogic.minutesOf(t.shiftEndEastern);
      shiftEnd = shiftEndRaw + (t.overnight && shiftEndRaw <= shiftStart ? 1440 : 0);
      let effectiveNow = nowMinutes;
      if (t.overnight && effectiveNow < shiftStart) effectiveNow += 1440;
      onShiftNow = effectiveNow >= shiftStart && effectiveNow < shiftEnd;
    }
    const wentOnlineAnyway = !scheduledToday && (selfReportedQueue || liveOnline || recentZendeskWork || recentJiraWork);
    if (!scheduledToday && !wentOnlineAnyway) continue; // not supposed to be on shift and didn't go online - leave off the wall

    // Senior TSRs are exempt from schedule adherence entirely (flexible hours) - never resolve
    // or display a scheduled activity for them, even on the rare tick where they're on shift.
    const currentActivity = (onShiftNow && emp.kpiType !== 'Senior TSR') ? statusWallResolveScheduledActivity(resolved, nowMinutes, shiftStart, shiftEnd, t?.overnight) : { activityId: null };
    const scheduledActivity = currentActivity.activityId ? (STATUS_WALL_SCHEDULE_ACTIVITY_LABELS[currentActivity.activityId] || currentActivity.activityId) : '';
    const scheduledQueueType = currentActivity.activityId
      ? (STATUS_WALL_QUEUE_CALL_ACTIVITY_IDS.has(currentActivity.activityId) ? 'call' : STATUS_WALL_QUEUE_TICKET_ACTIVITY_IDS.has(currentActivity.activityId) ? 'ticket' : null)
      : null;

    let statusLabel, statusCode = 'OTHER', statusDetail = '', sinceIso = null, capMinutes = null, lateFlag = false, flagReason = '';
    if (liveOnCall) {
      statusLabel = 'On Call';
      statusCode = 'ON_CALL';
      // Zendesk call ticket is the primary reference; fall back to a Jira ticket if the call
      // signal itself didn't carry one (e.g. Talk hasn't linked a ticket yet).
      statusDetail = signal.callTicketId ? `#${signal.callTicketId}` : (signal.jiraIssueKey || '');
      sinceIso = signal.callStartedAt || signal.availabilityUpdatedAt || entry?.updatedAt || entry?.clockedInAt || null;
    } else if (liveOnChat) {
      // Email/chat availability rarely carries its own ticket_id/started-at the way a call
      // does, which previously left this falling back to availabilityUpdatedAt/clockedInAt -
      // timestamps from whenever they last went online or clocked in, not when this specific
      // chat/email actually started (confirmed live: a 20+ hour "duration" from a stale
      // clock-in). Show the same real Zendesk/Jira ticket reference the ZENDESK_TICKET/
      // JIRA_TICKET branches below already use, with ITS reliable activity timestamp, instead
      // of guessing at when the chat/email itself began.
      statusLabel = 'On Chat/Email';
      statusCode = 'ON_CHAT';
      if (signal.chatTicketId) {
        statusDetail = `#${signal.chatTicketId}`;
        sinceIso = signal.chatStartedAt || signal.availabilityUpdatedAt || entry?.updatedAt || entry?.clockedInAt || null;
      } else if (signal.zendeskTicketId && zendeskActivityMs >= jiraActivityMs) {
        statusDetail = `#${signal.zendeskTicketId}`;
        sinceIso = signal.zendeskActivityAt;
      } else if (signal.jiraIssueKey) {
        statusDetail = signal.jiraIssueKey;
        sinceIso = signal.jiraActivityAt;
      } else {
        // No chat ticket and no recent Zendesk/Jira activity either - nothing real to anchor a
        // duration to. Showing "-" is more honest than falling back to availabilityUpdatedAt/
        // clockedInAt, which is exactly the stale-timestamp chain that produced the original bug.
        statusDetail = '';
        sinceIso = null;
      }
    } else if (liveOnWrapUp) {
      // Zendesk's OWN Talk agent-activity view shows this as a distinct, legitimate post-call
      // state - confirmed live: two reps actively in Wrap-up there produced zero signal from
      // /api/v2/agent_availabilities (the endpoint this file otherwise relies on for on-call/
      // on-chat), since that Omnichannel Routing endpoint has no concept of Talk's wrap-up at
      // all - falling through every branch below to a false "Off Queue" flag. See
      // fetchTalkAgentActivity() in zendesk-proxy.js for the actual (Talk-native) source.
      statusLabel = 'Wrap-up';
      statusCode = 'WRAP_UP';
      statusDetail = signal.callTicketId ? `#${signal.callTicketId}` : '';
      sinceIso = signal.callStartedAt || signal.availabilityUpdatedAt || entry?.updatedAt || entry?.clockedInAt || null;
    } else if (!manualStatusIsNewer && recentZendeskWork && zendeskActivityMs >= jiraActivityMs) {
      statusLabel = 'Zendesk Ticket';
      statusCode = 'ZENDESK_TICKET';
      statusDetail = signal.zendeskTicketId ? `#${signal.zendeskTicketId}` : 'Recent activity';
      sinceIso = signal.zendeskActivityAt;
    } else if (!manualStatusIsNewer && recentJiraWork) {
      statusLabel = 'Jira Ticket';
      statusCode = 'JIRA_TICKET';
      statusDetail = signal.jiraIssueKey || 'Recent activity';
      sinceIso = signal.jiraActivityAt;
    } else if (manualNonQueue) {
      const name = STATUS_WALL_ACTIVITY_NAMES[activityId] || activityId;
      statusLabel = name;
      sinceIso = new Date(updatedAtMs).toISOString();
      if (activityId === 'SHORT_BREAK') capMinutes = STATUS_WALL_BREAK_MAX_MINUTES;
      else if (activityId === 'LUNCH') capMinutes = STATUS_WALL_LUNCH_MAX_MINUTES;
    } else if ((liveOnline || selfReportedQueue) && emp.primaryChannel !== 'Email / Chat') {
      // "Avail" means "waiting for the next call" - meaningful for phone-capable reps (Voice,
      // Multi-channel), but a non-voice Email/Chat rep with no active ticket isn't "available"
      // in that sense, they're just between tickets - fall through so Off Queue/Not Reported
      // reflects that instead of a misleading green Avail pill.
      statusLabel = 'Avail';
      statusCode = 'AVAIL';
      sinceIso = signal?.availabilityUpdatedAt || entry?.updatedAt || entry?.clockedInAt || null;
    } else if (clockedInTodayFlag) {
      statusLabel = 'Clocked In';
      sinceIso = entry.clockedInAt;
    } else if (onShiftNow && attendanceAwayLabel) {
      // Team Attendance already has an explicit reason on file for today - follow it instead
      // of flagging a false "Not Reported"/Late Login for someone who was never expected
      // online in the first place (confirmed live: an approved Sick Leave/PTO/etc. day showed
      // up here as a late-login flag with no way to tell the two apart).
      statusLabel = attendanceAwayLabel;
      statusCode = 'ON_LEAVE';
      sinceIso = null;
    } else if (onShiftNow) {
      // No live signal, no self-report, nothing on file - this is the one bucket where knowing
      // the schedule matters: if this half-hour is a Call/Chat queue block, say so plainly
      // instead of a generic "Not Reported" that gives a team lead no idea what was missed.
      lateFlag = true;
      if (scheduledQueueType) {
        statusLabel = 'Off Queue';
        statusCode = 'OFF_QUEUE';
        statusDetail = `Scheduled: ${scheduledActivity}`;
        flagReason = 'Off Queue';
      } else {
        statusLabel = 'Not Reported';
        flagReason = 'Late Login';
      }
      const shiftStartMs = easternEpochMs(todayDate, shiftStart);
      sinceIso = new Date(updatedAtMs != null && updatedAtMs > shiftStartMs ? updatedAtMs : shiftStartMs).toISOString();
    } else {
      statusLabel = nowMinutes < shiftStart ? 'Not Started' : 'Off Shift';
    }
    rows.push({
      employeeEmail: email,
      employeeName: emp.employeeName,
      teamLeadName: emp.teamLeadName,
      kpiType: emp.kpiType,
      workLocation,
      scheduledActivity,
      statusLabel,
      statusCode,
      statusDetail,
      sinceIso,
      capMinutes,
      lateFlag,
      flagReason,
      online: ['AVAIL', 'ON_CALL', 'ON_CHAT'].includes(statusCode)
    });
  }
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    signalsGeneratedAt: statusSignals.generatedAt || null,
    signalsFresh,
    signalsAvailable,
    channelSignalsAvailable,
    ticketSignalsAvailable,
    workActivityMaxMinutes,
    signalWarnings: statusSignals.warnings || [],
    breakMaxMinutes: STATUS_WALL_BREAK_MAX_MINUTES,
    lunchMaxMinutes: STATUS_WALL_LUNCH_MAX_MINUTES,
    rows
  };
}

// --- Cloud data access (with a short-lived cache on the read-only snapshots) ---
const DISPUTE_CC_EMAILS = (process.env.DISPUTE_CC_EMAIL || 'charlotte@lofty.com,jason@lofty.com,feifei.lei@lofty.com').split(',').map(x => x.trim()).filter(Boolean);
const DISPUTES_KEY = 'mtdkpi:csat-disputes';
// Must match the same literal in zendesk-proxy.js's syncCsatRefreshRequestsFromCloud() - the
// two processes only share state through this key, there's no shared module between them.
const CSAT_REFRESH_REQUESTS_KEY = 'mtdkpi:csat-refresh-requests';
// New-hire creation and endorse/reject decisions both need to land in roster.json on the
// local admin machine - same request-queue-and-poll pattern as CSAT_REFRESH_REQUESTS_KEY
// above, consumed by syncNewHireRequestsFromCloud() in zendesk-proxy.js. Training scores are
// simpler - Mae's own tool, no admin-side dependency, so that key is owned entirely here.
const NEW_HIRE_REQUESTS_KEY = 'mtdkpi:new-hire-requests';
const TRAINING_SCORES_KEY = 'mtdkpi:training-scores';
const TRAINING_SCORE_CATEGORIES = ['Attendance', 'Module Completion', 'Assessment', 'Mock Call', 'Other'];
const PRODUCTION_KPI_TYPES = ['Voice Jr TSR', 'Non-Voice Jr TSR', 'Senior TSR', 'Database Agent'];
const PTO_KEY = 'mtdkpi:pto-requests';
const AUDIT_KEY = 'mtdkpi:pto-audit';
const SETTINGS_KEY = 'mtdkpi:pto-settings';
const SCHEDULE_REQUESTS_KEY = 'mtdkpi:schedule-requests';
const SCHEDULE_REQUEST_AUDIT_KEY = 'mtdkpi:schedule-request-audit';
const REP_STATUS_KEY = 'mtdkpi:rep-status';
const VALID_STATUS_ACTIVITY_IDS = new Set(['CALL', 'CHAT', 'EMAIL', 'EMAIL_CHAT', 'LEAD_IMPORT', 'SENIOR_TSR', 'SHORT_BREAK', 'LUNCH', 'COACHING', 'TRAINING', 'TEAM_HUDDLE', 'ONE_ON_ONE', 'QA_REVIEW', 'MEETING', 'CALIBRATION', 'SIDE_BY_SIDE', 'PROJECT_WORK', 'ADMIN', 'DOCUMENTATION', 'CASE_REVIEW', 'OTHER_OFFLINE', 'OFFLINE']);
const CREDENTIAL_KEY_PREFIX = 'mtdkpi:pto-credential:';
const SESSION_KEY_PREFIX = 'mtdkpi:pto-session:';
const snapshotCache = new Map();

async function getSnapshot(name, key, fallback) {
  const cached = snapshotCache.get(key);
  if (cached && Date.now() - cached.at < SNAPSHOT_MAX_AGE_MS) return cached.value;
  const value = await cloudStore.kvGetJson(key, fallback);
  snapshotCache.set(key, { value, at: Date.now() });
  return value;
}

async function loadRosterSnapshot() { return getSnapshot('roster', 'mtdkpi:snapshot:roster', { records: [] }); }

// Ported from shared/activity-config.js's defaultAssignmentFor (that file is an ES module and
// can't be require()'d here) - used only as a last-resort fallback when a schedule record has no
// defaultAssignment stored (older schedules created before that field existed).
function serverDefaultAssignmentFor(employee) {
  const kpi = String(employee?.kpiType || '').toLowerCase();
  const channel = String(employee?.primaryChannel || '').toLowerCase();
  const status = String(employee?.employmentStatus || '').toLowerCase();
  if (employee?.active === false || kpi.includes('excluded') || status.includes('inactive')) return '';
  if (kpi.includes('trainee') || status.includes('trainee')) return 'TRAINING';
  if (kpi.includes('non-voice')) {
    if (channel.includes('lead import')) return 'LEAD_IMPORT';
    if ((channel.includes('email') && channel.includes('chat')) || channel.includes('email / chat')) return 'EMAIL_CHAT';
    if (channel.includes('chat')) return 'CHAT';
    if (channel.includes('phone') || channel.includes('voice')) return 'EMAIL';
    if (channel.includes('email')) return 'EMAIL';
    return 'EMAIL';
  }
  if (kpi.includes('voice jr')) return 'CALL';
  if (kpi.includes('senior')) return 'SENIOR_TSR';
  if (kpi.includes('database')) return 'LEAD_IMPORT';
  return 'CALL';
}
async function loadScheduleSnapshot() { return getSnapshot('schedules', 'mtdkpi:snapshot:schedules', { schedules: [], overrides: [] }); }
async function loadAttendanceSnapshot() { return getSnapshot('attendance', 'mtdkpi:snapshot:attendance', { periods: {}, autoEntries: {} }); }
// Future-dated periods are dropped for every reader: opening a KPI view with an end date that has not
// happened yet saves a near-empty period, which then won every "latest period" pick ("Not Rated").
async function loadKpiResultsSnapshot() {
  const snapshot = await getSnapshot('kpi-results', 'mtdkpi:snapshot:kpi-results', { periods: {} });
  const periods = snapshot.periods || {};
  return { ...snapshot, periods: Object.fromEntries(currentPeriodKeys(Object.keys(periods)).map(key => [key, periods[key]])) };
}
async function loadSiteMetricsSnapshot() { return getSnapshot('site-metrics', 'mtdkpi:snapshot:site-metrics', { periods: {} }); }
// No longer used for any displayed figure: Call Completion is always the CALCULATED value (callCompletionBucket in
// zendesk-proxy.js), never a transcribed or imported report number. Kept only so an old snapshot read doesn't break.
async function loadCallCompletionCalibrationSnapshot() { return getSnapshot('call-completion-calibration', 'mtdkpi:snapshot:call-completion-calibration', { mtd: {}, daily: {} }); }
async function loadSpotlightSnapshot() { return getSnapshot('spotlight', 'mtdkpi:snapshot:spotlight', { date: '', shoutouts: [], saves: [], callLeaders: [], celebrations: { birthdays: [], anniversaries: [] }, weather: null, shiftEndThanks: [], dailyThanks: null, generatedAt: '' }); }
// Ticket Audit: zendesk-proxy.js computes this (this server has no Zendesk credentials of its
// own) on its own periodic scan - see the comment on computeTicketAudit() there for the
// bucket/cost reasoning. The resolution-request queue below follows the exact same "this
// server can only queue an ask for the local process to pick up" pattern as
// CSAT_REFRESH_REQUESTS_KEY, just on zendesk-proxy's faster ~10s ticket-audit tick rather than
// its ~10min general cloud-sync tick, since a TL is actively waiting on one specific ticket.
async function loadTicketAuditSnapshot() { return getSnapshot('ticket-audit', 'mtdkpi:snapshot:ticket-audit', { generatedAt: '', tickets: [] }); }
async function loadEscalationReconciliationSnapshot() { return getSnapshot('escalation-reconciliation', 'mtdkpi:snapshot:escalation-reconciliation', { generatedAt: '', lookbackDays: 0, chatMessagesScanned: 0, chatMentionCount: 0, taggedCount: 0, missingTag: [], missingChatEndorsement: [] }); }
// Upsell Referrals: Excel (SharePoint) stays the system of record - zendesk-proxy.js reads it
// periodically via msgraph-cli and pushes this snapshot (this server has no Microsoft Graph
// credentials of its own), same pattern as loadTicketAuditSnapshot() above.
async function loadUpsellReferralsSnapshot() { return getSnapshot('upsell-referrals', 'mtdkpi:snapshot:upsell-referrals', { generatedAt: '', referrals: [] }); }
const TICKET_RESOLUTION_REQUESTS_KEY = 'mtdkpi:ticket-resolution-requests';
const TICKET_RESOLUTION_RESULTS_KEY = 'mtdkpi:ticket-resolution-results';
// Adds each highlighted employee's uploaded profile photo (if any) to their Spotlight Wall
// item - resolved by email for shoutouts/saves/callLeaders, and by name via the roster for
// birthdays/anniversaries (computeCelebrations() only carries a name, not an email). An
// employee who hasn't uploaded a photo simply gets no photoBase64 field - the wall leaves
// that slide without an avatar rather than showing any kind of placeholder.
async function attachProfilePhotos(spotlight) {
  const roster = await loadRosterSnapshot();
  const emailByName = new Map((roster.records || []).map(x => [String(x.employeeName || '').trim(), ptoLogic.cleanEmail(x.employeeEmail || '')]));
  const emails = new Set();
  for (const item of [...(spotlight.shoutouts || []), ...(spotlight.saves || []), ...(spotlight.callLeaders || []), ...(spotlight.shiftEndThanks || [])]) {
    const email = ptoLogic.cleanEmail(item.employeeEmail || '');
    if (email) emails.add(email);
  }
  for (const item of [...(spotlight.celebrations?.birthdays || []), ...(spotlight.celebrations?.anniversaries || [])]) {
    const email = emailByName.get(String(item.employeeName || '').trim());
    if (email) emails.add(email);
  }
  const photoByEmail = new Map();
  await Promise.all([...emails].map(async email => {
    const photo = await getSnapshot(`profile-photo:${email}`, PROFILE_PHOTO_KEY_PREFIX + email, null);
    if (photo?.contentBase64) photoByEmail.set(email, photo.contentBase64);
  }));
  const withPhoto = (item, email) => { const photo = email && photoByEmail.get(email); return photo ? { ...item, photoBase64: photo } : item; };
  return {
    ...spotlight,
    shoutouts: (spotlight.shoutouts || []).map(x => withPhoto(x, ptoLogic.cleanEmail(x.employeeEmail || ''))),
    saves: (spotlight.saves || []).map(x => withPhoto(x, ptoLogic.cleanEmail(x.employeeEmail || ''))),
    callLeaders: (spotlight.callLeaders || []).map(x => withPhoto(x, ptoLogic.cleanEmail(x.employeeEmail || ''))),
    shiftEndThanks: (spotlight.shiftEndThanks || []).map(x => withPhoto(x, ptoLogic.cleanEmail(x.employeeEmail || ''))),
    celebrations: {
      birthdays: (spotlight.celebrations?.birthdays || []).map(x => withPhoto(x, emailByName.get(String(x.employeeName || '').trim()))),
      anniversaries: (spotlight.celebrations?.anniversaries || []).map(x => withPhoto(x, emailByName.get(String(x.employeeName || '').trim())))
    }
  };
}
async function loadAnnouncementsSnapshot() { return getSnapshot('announcements', 'mtdkpi:snapshot:announcements', { announcements: [] }); }
async function loadStatusSignalsSnapshot() { return getSnapshot('status-signals', 'mtdkpi:snapshot:status-signals', { generatedAt: '', byEmail: {}, warnings: [] }); }
async function loadSeniorJiraActivitySnapshot() { return getSnapshot('senior-jira-activity', 'mtdkpi:snapshot:senior-jira-activity', { generatedAt: '', periods: {} }); }
async function loadDailyTeamActivitySnapshot() { return getSnapshot('daily-team-activity', 'mtdkpi:snapshot:daily-team-activity', { generatedAt: '', windowStartDate: '', windowEndDate: '', byEmail: {}, warnings: [] }); }

async function loadPto() { return cloudStore.kvGetJson(PTO_KEY, { version: 1, sequenceByYear: {}, requests: [], overlays: [] }); }
async function savePto(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(PTO_KEY, data); return data; }
async function loadAudit() { return cloudStore.kvGetJson(AUDIT_KEY, { version: 1, events: [] }); }
async function saveAudit(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(AUDIT_KEY, data); return data; }
async function loadSettings() { return cloudStore.kvGetJson(SETTINGS_KEY, {}); }

async function appendAudit(requestId, action, { user = 'Rep', notes = '', previousValue = null, newValue = null } = {}) {
  const data = await loadAudit();
  data.events.push({ auditId: `PTO-AUDIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, requestId, action, user: String(user || 'Rep'), timestamp: new Date().toISOString(), previousValue, newValue, notes: String(notes || ''), sourcePage: 'Public PTO link' });
  await saveAudit(data);
}

async function ptoReviewAccess(identity, employeeName = '') {
  const roster = await loadRosterSnapshot();
  const records = roster.records || [];
  const cleanIdentity = ptoLogic.cleanEmail(identity);
  const self = records.find(x => ptoLogic.cleanEmail(x.employeeEmail) === cleanIdentity);
  const leaderName = String(self?.employeeName || employeeName || '').trim().toLowerCase();
  const memberEmails = new Set(records.filter(x =>
    ptoLogic.cleanEmail(x.employeeEmail) !== cleanIdentity &&
    (ptoLogic.cleanEmail(x.teamLeadEmail) === cleanIdentity ||
      (leaderName && String(x.teamLeadName || '').trim().toLowerCase() === leaderName))
  ).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
  return {
    memberEmails,
    isTeamLeader: memberEmails.size > 0,
    canFinalApprove: FINAL_PTO_APPROVER_EMAILS.has(cleanIdentity)
  };
}

function canReviewPtoRequest(access, request) {
  return access.canFinalApprove || access.memberEmails.has(ptoLogic.cleanEmail(request.employeeEmail));
}

// Team leads (real direct reports), BQA, and SOM get the full-detail Leadership PTO Calendar;
// everyone else gets the minimal, name-and-status-only Team PTO Calendar. Honors an admin's
// "View As" preview (BQA/SOM previews see it; a REP preview explicitly hides it even for a real
// team lead like Mac, matching how the REP preview suppresses every other team-lead surface).
async function isPtoLeaderViewer(identity, session) {
  const viewAs = effectiveViewAsRole(identity, session);
  const role = viewAs || portalRoleFor(identity);
  if (role === 'BQA' || role === 'SOM') return true;
  if (viewAs === 'REP') return false;
  const access = await ptoReviewAccess(identity, session.employeeName);
  return access.isTeamLeader || access.canFinalApprove;
}

// Who can access Operational Notes - same "leadership" set as the Leadership PTO Calendar
// (real team leads, BQA, SOM), plus HR, since Operational Notes records company-wide context
// (outages, policy changes, leadership actions) HR also needs visibility into.
async function isLeadershipRole(identity, session) {
  const viewAs = effectiveViewAsRole(identity, session);
  const role = viewAs || portalRoleFor(identity);
  if (role === 'BQA' || role === 'SOM' || role === 'HR') return true;
  if (viewAs === 'REP') return false;
  const access = await ptoReviewAccess(identity, session.employeeName);
  return access.isTeamLeader || access.canFinalApprove;
}

// Who the Leadership PTO Calendar is ABOUT (whose requests appear), as opposed to
// isPtoLeaderViewer above (who is ALLOWED to open it): anyone at least one other active
// employee reports to (a real team lead, matched by email or by name the same way
// ptoReviewAccess does), plus the fixed BQA/SOM identities.
async function leadershipRequesterEmails() {
  const roster = await loadRosterSnapshot();
  const records = roster.records || [];
  const nameToEmail = new Map(records.map(x => [String(x.employeeName || '').trim().toLowerCase(), ptoLogic.cleanEmail(x.employeeEmail)]));
  const leaders = new Set();
  for (const x of records) {
    const leadEmail = ptoLogic.cleanEmail(x.teamLeadEmail);
    if (leadEmail) leaders.add(leadEmail);
    const leadName = String(x.teamLeadName || '').trim().toLowerCase();
    if (leadName && nameToEmail.has(leadName)) leaders.add(nameToEmail.get(leadName));
  }
  for (const x of records) {
    const email = ptoLogic.cleanEmail(x.employeeEmail);
    const role = portalRoleFor(email);
    if (role === 'BQA' || role === 'SOM') leaders.add(email);
  }
  return leaders;
}


// --- Schedule Requests (Shift Change + Offline Task) - mirrors the PTO storage helpers above ---
async function loadScheduleRequests() { return cloudStore.kvGetJson(SCHEDULE_REQUESTS_KEY, { version: 1, sequenceByYear: {}, requests: [] }); }
async function saveScheduleRequests(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(SCHEDULE_REQUESTS_KEY, data); return data; }
async function loadScheduleRequestAudit() { return cloudStore.kvGetJson(SCHEDULE_REQUEST_AUDIT_KEY, { version: 1, events: [] }); }
async function saveScheduleRequestAudit(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(SCHEDULE_REQUEST_AUDIT_KEY, data); return data; }
async function appendScheduleRequestAudit(requestId, action, { user = 'Rep', notes = '', previousValue = null, newValue = null } = {}) {
  const data = await loadScheduleRequestAudit();
  data.events.push({ auditId: `SCHEDREQ-AUDIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, requestId, action, user: String(user || 'Rep'), timestamp: new Date().toISOString(), previousValue, newValue, notes: String(notes || ''), sourcePage: 'Public PTO link' });
  await saveScheduleRequestAudit(data);
}

// --- Coaching (team lead creates/sends, rep views/signs) - mirrors the PTO storage
// helpers above; fully cloud-native, no snapshot/queue indirection, since both sides of
// this feature live on this server.
const COACHING_KEY = 'mtdkpi:coaching-records';
const COACHING_AUDIT_KEY = 'mtdkpi:coaching-audit';
const COACHING_CATEGORIES = ['Performance / KPI', 'Attendance & Punctuality', 'Schedule Adherence', 'Quality / CSAT', 'Behavior & Conduct', 'Productivity', 'Policy / Compliance', 'Other'];
async function loadCoaching() { return cloudStore.kvGetJson(COACHING_KEY, { version: 1, sequenceByYear: {}, records: [] }); }
async function saveCoaching(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(COACHING_KEY, data); return data; }
async function loadCoachingAudit() { return cloudStore.kvGetJson(COACHING_AUDIT_KEY, { version: 1, events: [] }); }
async function saveCoachingAudit(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(COACHING_AUDIT_KEY, data); return data; }
async function appendCoachingAudit(coachingId, action, { user = 'Team Lead', notes = '', previousValue = null, newValue = null } = {}) {
  const data = await loadCoachingAudit();
  data.events.push({ auditId: `COACH-AUDIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, coachingId, action, user: String(user || 'Team Lead'), timestamp: new Date().toISOString(), previousValue, newValue, notes: String(notes || ''), sourcePage: 'Public PTO link' });
  await saveCoachingAudit(data);
}

// --- Huddle Log (weekly TL-to-manager huddle summary, per direct instruction from TLs'
// leadership - one entry per huddle through the week, auto-compiled into an email every
// Monday, or the TL's first scheduled shift that week if Monday is their day off). Storage
// mirrors Coaching's cloud-native, no-snapshot-indirection pattern - both sides of this
// feature live on this server.
const HUDDLE_LOG_KEY = 'mtdkpi:huddle-log';
const HUDDLE_ACTION_STATUSES = ['Open', 'In Progress', 'Done'];
async function loadHuddleLog() { return cloudStore.kvGetJson(HUDDLE_LOG_KEY, { version: 1, sequenceByYear: {}, records: [], reportState: {} }); }
async function saveHuddleLog(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(HUDDLE_LOG_KEY, data); return data; }

// Monday (as YYYY-MM-DD) of the week containing dateStr, treating dateStr as a plain
// calendar date (no timezone conversion needed here - callers already pass an ET date string).
function mondayOfWeek(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d.toISOString().slice(0, 10);
}
function addDaysToDateStr(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const HUDDLE_WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// Walks Mon..Sun of the week starting at weekMonday against this employee's schedule, and
// returns the first day that's a real scheduled shift (not a day off) - that's the "first
// scheduled shift that week" the TLs' instruction refers to when Monday is a rest day.
// Returns null if this employee has no schedule record at all (tick skips them that pass
// rather than guessing).
function firstScheduledShiftOfWeek(scheduleSnapshot, employeeEmail, weekMonday) {
  const sched = (scheduleSnapshot.schedules || []).find(s => ptoLogic.cleanEmail(s.employeeEmail) === employeeEmail && s.active !== false);
  if (!sched || !sched.weekly) return null;
  for (let i = 0; i < 7; i++) {
    const dateStr = addDaysToDateStr(weekMonday, i);
    const dayName = HUDDLE_WEEKDAY_NAMES[new Date(dateStr + 'T00:00:00Z').getUTCDay()];
    const day = sched.weekly[dayName];
    if (day && day.off !== true && day.shiftStartEastern) {
      const [hour, minute] = day.shiftStartEastern.split(':').map(Number);
      return { dateStr, hour, minute };
    }
  }
  return null;
}
// A TL's manager is just their own teamLeadEmail from the roster; co-Team Leaders are other
// active roster members who report to that same manager AND themselves hold a team-lead-shaped
// title - a jobTitle heuristic, not a hard role field, so callers should let the TL override
// the cc list rather than trust this blindly for anyone whose title doesn't say "Team Lead"/"TL".
function resolveHuddleRecipients(roster, tlEmail) {
  const records = roster.records || [];
  const tlRecord = records.find(x => ptoLogic.cleanEmail(x.employeeEmail) === tlEmail);
  if (!tlRecord || !tlRecord.teamLeadEmail) return { managerEmail: '', managerName: '', coLeads: [] };
  const managerEmail = ptoLogic.cleanEmail(tlRecord.teamLeadEmail);
  const coLeads = records
    .filter(x => x.active !== false && ptoLogic.cleanEmail(x.teamLeadEmail) === managerEmail && ptoLogic.cleanEmail(x.employeeEmail) !== tlEmail)
    .filter(x => /team\s*lead|(?:^|\W)tl(?:\W|$)/i.test(String(x.jobTitle || '')))
    .map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName || '' }));
  return { managerEmail, managerName: tlRecord.teamLeadName || '', coLeads };
}
const HUDDLE_ATTENDANCE_LABELS = { ONSITE: 'Onsite', WFH: 'Work From Home', LATE: 'Late', RD: 'Rest Day', PTO: 'PTO', PARTIAL_PTO: 'Partial PTO', SL: 'Sick Leave', 'SL-HD': 'Sick Leave (Half Day)', EL: 'Emergency Leave', 'EL-HD': 'Emergency Leave (Half Day)', NCNS: 'No Call No Show', A: 'Absent', BL: 'Bereavement Leave', SUSPENDED: 'Suspended' };
// Lofty's actual brand palette (lifted straight from shared/kpi.css's :root, not reinvented here)
// so this report reads as part of the same product as the rest of the portal, not a bare-bones
// email fragment.
const HUDDLE_BRAND = { ink: '#202437', muted: '#5b6274', line: '#dfe2ea', bg: '#f6f7fb', blue: '#3b5cde', blueDark: '#2e46b8', green: '#19ab63', red: '#c2313a', amber: '#ba7517', purple: '#572fb4', gradient: 'linear-gradient(135deg,#3b5cde,#572fb4)' };
// Arrow + delta for a this-week-vs-last-week pair. `higherIsBetter` flips which direction reads
// as "improved" - every metric here (calls, tickets, attendance %) is higher-is-better, but the
// parameter stays explicit rather than hardcoded so a future lower-is-better metric (e.g. a
// backlog count) doesn't silently get graded backwards.
function huddleTrendArrow(thisWeek, lastWeek, higherIsBetter = true) {
  if (thisWeek == null || lastWeek == null) return '';
  const diff = thisWeek - lastWeek;
  if (diff === 0) return ` <span style="color:${HUDDLE_BRAND.muted};font-weight:600">(flat)</span>`;
  const improved = higherIsBetter ? diff > 0 : diff < 0;
  const arrow = diff > 0 ? '&#9650;' : '&#9660;';
  const color = improved ? HUDDLE_BRAND.green : HUDDLE_BRAND.red;
  return ` <span style="color:${color};font-weight:700">${arrow} ${diff > 0 ? '+' : ''}${diff}</span>`;
}
// A colored status pill matching the portal's own .pill/.status-* look (kpi.css) - Done reads as
// resolved (green), In Progress as underway (amber), Open as neutral (gray), so a reader can
// scan the whole report by color before reading a word of it.
function huddleActionPill(status) {
  const map = { Done: ['#e3f7ec', '#0f7a49'], 'In Progress': ['#fff2cc', '#7a4a05'], Open: ['#eef0f5', HUDDLE_BRAND.muted] };
  const [bg, color] = map[status] || map.Open;
  return `<span style="display:inline-block;padding:2px 10px;border-radius:999px;font-size:11px;font-weight:800;background:${bg};color:${color};white-space:nowrap">${escapeHtml(status)}</span>`;
}
// Every report section is the same white card with a colored left accent (the accent is the only
// thing that changes per section - KPI trend blue, attendance purple, follow-through amber,
// recurring concerns red) - one consistent shape instead of five different ad hoc layouts.
function huddleSectionCard(title, bodyHtml, accentColor) {
  return `
    <div class="huddle-section" style="background:#fff;border:1px solid ${HUDDLE_BRAND.line};border-left:4px solid ${accentColor};border-radius:12px;padding:18px 20px;margin-bottom:16px;box-shadow:0 4px 14px rgba(32,36,55,.05)">
      <div class="huddle-section-title" style="font-size:12px;font-weight:850;text-transform:uppercase;letter-spacing:.4px;color:${HUDDLE_BRAND.muted};margin-bottom:14px">${title}</div>
      ${bodyHtml}
    </div>`;
}
function huddleTableHead(...labels) {
  return `<thead><tr style="background:#eef0f5">${labels.map(l => `<th style="padding:9px 12px;text-align:left;text-transform:uppercase;font-size:10px;color:${HUDDLE_BRAND.muted};letter-spacing:.3px">${l}</th>`).join('')}</tr></thead>`;
}
// Why a rep's New Tickets Handled fell week-over-week, from the data already on hand: days out this week
// (attendance), a drop in attendance % versus last week, what their phone calls did, and how the rest of the
// team moved. Every cause named here is a fact from those numbers - when none of them fits, the line says so
// and points at a check-in instead of guessing.
// Team-lead context for a rep's drop that the numbers can't show (an event, a project, teammates covering their tickets).
// Stored as { "<weekMonday>|<email>": { note, by, at } } and shown in the "Why tickets dropped" list in place of the check-in suggestion.
// Trainees still in onboarding are left out of the weekly report's KPI, ticket trend and attendance sections (per Mac, 2026-11-02).
const HUDDLE_REPORT_EXCLUDED_EMAILS = new Set(['christopher.rodriguez@lofty.com', 'aldrin.lizardo@lofty.com']);
const KPI_DROP_NOTES_KEY = 'mtdkpi:kpi-drop-notes';
const HUDDLE_ABSENCE_CODES = new Set(['PTO', 'PARTIAL_PTO', 'SL', 'SL-HD', 'EL', 'EL-HD', 'NCNS', 'A', 'BL', 'SUSPENDED']);
function huddleDropExplanations(kpiTrend, attendanceTrend = []) {
  const esc = escapeHtml;
  const attendanceByEmail = new Map((attendanceTrend || []).map(a => [a.employeeEmail, a]));
  const team = kpiTrend.team.newTicketsHandled;
  const teamDelta = (team.thisWeek != null && team.lastWeek != null) ? team.thisWeek - team.lastWeek : null;
  const items = [];
  for (const m of kpiTrend.members) {
    const t = m.newTicketsHandled;
    if (t.thisWeek == null || t.lastWeek == null) continue;
    const d = t.thisWeek - t.lastWeek, pct = t.lastWeek ? Math.abs(d) / t.lastWeek * 100 : 0;
    const tlNote = kpiTrend.dropNotes?.[m.employeeEmail];
    if (d >= 0 || (Math.abs(d) < 10 && pct < 15 && !tlNote)) continue;
    const causes = [];
    const att = attendanceByEmail.get(m.employeeEmail);
    const absences = (att?.outDays || []).filter(x => HUDDLE_ABSENCE_CODES.has(x.code));
    if (absences.length) {
      const days = absences.reduce((n, x) => n + (/-HD$|PARTIAL/.test(x.code) ? 0.5 : 1), 0);
      const kinds = [...new Set(absences.map(x => HUDDLE_ATTENDANCE_LABELS[x.code] || x.code))].join(', ').replace(/ \(Half Day\)/g, ', half day');
      const outFor = days === 0.5 ? 'half a day' : `${days} day${days === 1 ? '' : 's'}`;
      causes.push(`was out for ${outFor} this week (${esc(kinds)})`);
    }
    const ap = att?.attendancePercent;
    if (ap && ap.thisWeek != null && ap.lastWeek != null && ap.thisWeek < ap.lastWeek - 0.5 && !absences.length) {
      causes.push(`had ${ap.thisWeek.toFixed(0)}% attendance this week, against ${ap.lastWeek.toFixed(0)}% last week`);
    }
    const c = m.acceptedCalls;
    if (c.thisWeek != null && c.lastWeek != null) {
      const cd = c.thisWeek - c.lastWeek;
      if (cd <= -10) causes.push(`took fewer calls (${c.lastWeek} down to ${c.thisWeek}), which points to less time on the queue`);
      else if (cd >= 10) causes.push(`took more calls (${c.lastWeek} up to ${c.thisWeek}), so more of the week went to phone work instead of tickets`);
    }
    const teamNote = teamDelta != null && teamDelta > 0 ? ' The rest of the team handled more tickets, so this is not a drop in overall volume.' : '';
    const name = esc(m.employeeName);
    const lead = `${name} handled ${t.thisWeek} new tickets, down ${Math.abs(d)} from ${t.lastWeek}.`;
    const joinCauses = list => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')}, and ${list[list.length - 1]}`;
    const firstName = esc(String(m.employeeName || '').trim().split(/\s+/)[0] || m.employeeName);
    const causeText = causes.length ? ` ${firstName} ${joinCauses(causes)}.` : '';
    const noteText = tlNote ? ` <b>Team lead note:</b> ${esc(tlNote)}` : '';
    const text = tlNote
      ? `${lead}${causeText}${noteText}`
      : causes.length
      ? `${lead}${causeText}${teamNote}`
      : `${lead} No absence, attendance dip or change in calls explains this in the data.${teamNote} A check-in would help find the cause.`;
    items.push({ d, text });
  }
  if (!items.length) return '';
  items.sort((a, b) => a.d - b.d);
  return `<div style="font-size:13px;color:${HUDDLE_BRAND.ink};line-height:1.55;margin-bottom:14px;padding-bottom:14px;border-bottom:1px solid #eef0f5"><div style="font-size:11px;font-weight:800;color:${HUDDLE_BRAND.muted};text-transform:uppercase;letter-spacing:.3px;margin-bottom:6px">Why tickets dropped</div><ul style="margin:0;padding-left:18px">${items.map(i => `<li style="margin-bottom:5px">${i.text}</li>`).join('')}</ul></div>`;
}
// A short, data-driven executive summary for the KPI trend section - composed fresh from the
// actual team totals + per-member deltas every time (never hardcoded/cached text), so it stays
// accurate even though it reads like prose. Deliberately template-based rather than an AI call:
// this has to be fast and always available every time someone clicks Preview Report, not
// dependent on an extra network round-trip that could fail or add latency.
function huddleKpiExecutiveSummary(kpiTrend) {
  const esc = escapeHtml;
  const delta = m => (m.thisWeek == null || m.lastWeek == null) ? null : m.thisWeek - m.lastWeek;
  const pctOf = (d, base) => (d == null || !base) ? null : Math.abs(d) / base * 100;
  const directionPhrase = (label, m) => {
    const d = delta(m);
    if (d == null) return `${label} data isn't available for a week-over-week comparison yet.`;
    const pct = pctOf(d, m.lastWeek);
    const pctText = pct != null ? ` (${pct.toFixed(0)}%)` : '';
    if (d === 0) return `${label} held flat at ${m.thisWeek}, matching last week.`;
    const verb = d > 0 ? 'rose' : 'fell';
    return `${label} ${verb} ${Math.abs(d)}${pctText} week-over-week, from ${m.lastWeek} to ${m.thisWeek}.`;
  };
  const sentences = [
    directionPhrase('Inbound Calls Received', kpiTrend.team.acceptedCalls),
    directionPhrase('New Tickets Handled', kpiTrend.team.newTicketsHandled)
  ];
  // Call out the single biggest mover in each direction (by New Tickets Handled, since Calls can
  // be null for non-voice reps) - gives the reader someone concrete to check in with or praise,
  // rather than just abstract team totals.
  const memberDeltas = kpiTrend.members
    .map(m => ({ name: m.employeeName, d: delta(m.newTicketsHandled) }))
    .filter(m => m.d != null && m.d !== 0);
  // Drops and gains are independent pools, not "top vs bottom of one sorted list" - with only
  // one non-zero mover (who's a riser, not a decliner), a same-name check would otherwise
  // silently swallow their callout entirely.
  const drops = memberDeltas.filter(m => m.d < 0);
  const gains = memberDeltas.filter(m => m.d > 0);
  if (drops.length) {
    const biggestDrop = drops.reduce((a, b) => (b.d < a.d ? b : a));
    sentences.push(`${esc(biggestDrop.name)} had the largest drop this week (${biggestDrop.d} tickets) and may be worth a quick check-in.`);
  }
  if (gains.length) {
    const biggestGain = gains.reduce((a, b) => (b.d > a.d ? b : a));
    sentences.push(`${esc(biggestGain.name)} posted the strongest gain (+${biggestGain.d} tickets).`);
  }
  return `<div style="font-size:13px;color:${HUDDLE_BRAND.ink};line-height:1.55;margin-bottom:14px;padding-bottom:14px;border-bottom:1px solid #eef0f5">${sentences.join(' ')}</div>`;
}
function huddleKpiTrendHtml(kpiTrend, attendanceTrend = []) {
  if (!kpiTrend || !kpiTrend.members?.length) return '';
  const esc = escapeHtml;
  const cell = m => `${m.thisWeek ?? '—'}${huddleTrendArrow(m.thisWeek, m.lastWeek)}`;
  const td = 'padding:10px 12px;border-top:1px solid #eef0f5';
  const teamRow = `<tr style="font-weight:800;background:${HUDDLE_BRAND.bg}"><td style="padding:10px 12px">Team Total</td><td style="padding:10px 12px">${cell(kpiTrend.team.acceptedCalls)}</td><td style="padding:10px 12px">${cell(kpiTrend.team.newTicketsHandled)}</td></tr>`;
  const memberRows = kpiTrend.members.map(m => `<tr><td style="${td}">${esc(m.employeeName)}</td><td style="${td}">${cell(m.acceptedCalls)}</td><td style="${td}">${cell(m.newTicketsHandled)}</td></tr>`).join('');
  const warningNote = kpiTrend.snapshotWarnings?.length ? `<p style="color:${HUDDLE_BRAND.red};font-size:12px;margin:10px 0 0">Some activity data could not be refreshed: ${kpiTrend.snapshotWarnings.map(esc).join('; ')}</p>` : '';
  const legend = `<div style="font-size:11px;color:${HUDDLE_BRAND.muted};margin-top:10px">&#9650; <span style="color:${HUDDLE_BRAND.green};font-weight:700">green</span> = increase vs last week &nbsp;&middot;&nbsp; &#9660; <span style="color:${HUDDLE_BRAND.red};font-weight:700">red</span> = decrease vs last week &nbsp;&middot;&nbsp; (flat) = no change</div>`;
  const body = `
    ${huddleKpiExecutiveSummary(kpiTrend)}
    ${huddleDropExplanations(kpiTrend, attendanceTrend)}
    <div style="font-size:13px;color:${HUDDLE_BRAND.muted};margin-bottom:12px">This week (${esc(kpiTrend.weekMonday)} to ${esc(kpiTrend.weekSunday)}) vs last week (${esc(kpiTrend.prevMonday)} to ${esc(kpiTrend.prevSunday)})</div>
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      ${huddleTableHead('Team Member', 'Inbound Calls Received', 'New Tickets Handled')}
      <tbody>${teamRow}${memberRows}</tbody>
    </table>${warningNote}${legend}`;
  return huddleSectionCard('📊 Week-over-Week KPI Trend', body, HUDDLE_BRAND.blue);
}
// Codes that can carry a manually-typed reason in the Team Attendance grid (mirrors
// TEAM_ATTENDANCE_REASON_CODES in pto-public.html, minus LATE which gets its own
// "minutes not logged" hint below instead of a "reason not logged" one).
const HUDDLE_ATTENDANCE_REASON_CODES = new Set(['SL', 'SL-HD', 'EL', 'EL-HD']);
function huddleMinutesLateText(minutesLate) {
  if (minutesLate == null) return '';
  if (minutesLate < 60) return `${minutesLate} min late`;
  const hours = Math.floor(minutesLate / 60), mins = minutesLate % 60;
  return `${hours}h${mins ? ` ${mins}m` : ''} late`;
}
function huddleAttendanceTrendHtml(attendanceTrend) {
  if (!attendanceTrend?.length) return '';
  const esc = escapeHtml, pctText = v => v == null ? '—' : `${v.toFixed(1)}%`;
  const rows = attendanceTrend.map(m => {
    const attendanceCell = `${pctText(m.attendancePercent.thisWeek)}${huddleTrendArrow(m.attendancePercent.thisWeek, m.attendancePercent.lastWeek)}`;
    const reliabilityCell = `${pctText(m.reliabilityPercent.thisWeek)}${huddleTrendArrow(m.reliabilityPercent.thisWeek, m.reliabilityPercent.lastWeek)}`;
    const outDaysHtml = m.outDays.length
      ? `<ul style="margin:2px 0 0;padding-left:18px">${m.outDays.map(d => {
          const missingNote = `<span style="color:${HUDDLE_BRAND.muted};font-style:italic">not logged</span>`;
          // A Late entry can carry BOTH minutesLate (required - flagged "not logged" if missing)
          // AND an optional reason (e.g. "Traffic") - show both together rather than one or the
          // other. SL/EL-family codes only ever carry a reason (required, flagged if missing).
          let detail = '';
          if (d.code === 'LATE') {
            const minutesPart = d.minutesLate != null ? huddleMinutesLateText(d.minutesLate) : missingNote;
            const reasonPart = d.reason ? ` - ${esc(d.reason)}` : '';
            detail = ` (${minutesPart}${reasonPart})`;
          } else if (HUDDLE_ATTENDANCE_REASON_CODES.has(d.code)) {
            detail = `: ${d.reason ? esc(d.reason) : missingNote}`;
          }
          // A supporting document (e.g. a medical certificate) attached to this day in the Team
          // Attendance grid - noted so leadership knows the absence is documented.
          const attachmentNote = (d.attachments?.length || d.attachmentFrom) ? ` <span style="display:inline-block;padding:1px 8px;border-radius:999px;font-size:10px;font-weight:800;background:#dff5e6;color:#1d6b3a">&#128206; Medcert/document attached${d.attachments?.length ? '' : ` (filed on ${esc(d.attachmentFrom)})`}</span>` : '';
          return `<li style="margin-bottom:3px">${esc(d.date)} - <span style="display:inline-block;padding:1px 8px;border-radius:999px;font-size:10px;font-weight:800;background:#fde3cc;color:#8b1f1f">${esc(HUDDLE_ATTENDANCE_LABELS[d.code] || d.code)}</span>${detail}${attachmentNote}</li>`;
        }).join('')}</ul>`
      : `<span style="color:${HUDDLE_BRAND.green};font-weight:600">&#10003; No absences or lates this week</span>`;
    const coachingStatusLabel = { DRAFT: 'Draft', SENT: 'Sent to employee', ACKNOWLEDGED: 'Acknowledged' };
    const coachingHtml = (m.coachingLogs || []).length
      ? `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed ${HUDDLE_BRAND.line}"><div style="font-size:11px;font-weight:800;color:${HUDDLE_BRAND.purple};text-transform:uppercase;letter-spacing:.3px">Coaching logged</div><ul style="margin:4px 0 0;padding-left:18px">${m.coachingLogs.map(c => `<li style="margin-bottom:3px">${esc(c.coachingId)} - ${esc(c.coachingDate)} <span style="display:inline-block;padding:1px 8px;border-radius:999px;font-size:10px;font-weight:800;background:#e8e1fa;color:${HUDDLE_BRAND.purple}">${esc(coachingStatusLabel[c.status] || c.status || '')}</span>${c.summary ? `<div style="color:${HUDDLE_BRAND.muted};font-size:12px">${esc(c.summary)}</div>` : ''}</li>`).join('')}</ul></div>`
      : '';
    return `<tr><td style="padding:10px 12px;border-top:1px solid #eef0f5;vertical-align:top">${esc(m.employeeName)}</td><td style="padding:10px 12px;border-top:1px solid #eef0f5;vertical-align:top">${attendanceCell}</td><td style="padding:10px 12px;border-top:1px solid #eef0f5;vertical-align:top">${reliabilityCell}</td><td style="padding:10px 12px;border-top:1px solid #eef0f5">${outDaysHtml}${coachingHtml}</td></tr>`;
  }).join('');
  const body = `
    <div style="font-size:11px;color:${HUDDLE_BRAND.muted};margin-bottom:12px">Attendance % is present-or-not (a Late still counts as present); Reliability % also docks a Late (half credit, like a half-day absence). Minutes late and Sick/Emergency Leave reasons come from the Team Attendance grid - anything marked "not logged" below just needs those fields filled in there.</div>
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      ${huddleTableHead('Team Member', 'Attendance %', 'Reliability %', 'Notable Attendance Events')}
      <tbody>${rows}</tbody>
    </table>`;
  return huddleSectionCard('🗓️ Attendance This Week', body, HUDDLE_BRAND.purple);
}
function huddleFollowThroughHtml(ft) {
  if (!ft || (!ft.lastWeekTotal && !ft.thisWeekTotal)) return '';
  const esc = escapeHtml;
  const carried = ft.carriedOver.length
    ? `<ul style="margin:8px 0 0;padding-left:18px">${ft.carriedOver.map(a => `<li style="margin-bottom:5px">${esc(a.description)} ${huddleActionPill(a.status)}${a.owner ? ` <span style="color:${HUDDLE_BRAND.muted}">(owner: ${esc(a.owner)})</span>` : ''}</li>`).join('')}</ul>`
    : `<div style="margin-top:8px;color:${HUDDLE_BRAND.green};font-weight:600">&#10003; None - every action still open last week was either resolved or dropped.</div>`;
  const body = `
    <div style="font-size:13px;color:${HUDDLE_BRAND.ink}">Last week: <b>${ft.lastWeekTotal}</b> action${ft.lastWeekTotal === 1 ? '' : 's'} logged, <b>${ft.lastWeekDone}</b> marked Done. This week: <b>${ft.thisWeekTotal}</b> action${ft.thisWeekTotal === 1 ? '' : 's'} logged.</div>
    <div style="font-size:11px;font-weight:800;color:${HUDDLE_BRAND.muted};text-transform:uppercase;letter-spacing:.3px;margin-top:14px">Still Open, Carried Into This Week</div>
    ${carried}`;
  return huddleSectionCard('✅ Action Item Follow-Through', body, HUDDLE_BRAND.amber);
}
function huddleRecurringConcernsHtml(concerns) {
  if (!concerns?.length) return '';
  const esc = escapeHtml;
  const body = `
    <div style="font-size:12px;color:${HUDDLE_BRAND.muted};margin-bottom:8px">Raised again this week, also seen last week - may not be fully resolved:</div>
    <ul style="margin:0;padding-left:18px;font-size:13px">${concerns.map(c => `<li style="margin-bottom:4px">${esc(c)}</li>`).join('')}</ul>`;
  return huddleSectionCard('🔁 Recurring Concerns', body, HUDDLE_BRAND.red);
}
// Each rep's OFFICIAL KPI standing (the same finalKpi/performanceStatus Coaching already shows,
// via buildCoachingStandingSnapshot - not reinvented) as of right now, i.e. whenever this report
// happens to be generated - a point-in-time snapshot, not a week-over-week figure like the
// sections below it. Failures are per-member (one rep's lookup failing shouldn't blank the
// whole section) and fall back to "Not Rated" rather than omitting the row.
async function buildTeamKpiScores(members, options = {}) {
  const rows = await Promise.all(members.map(async member => {
    const email = ptoLogic.cleanEmail(member.employeeEmail);
    try {
      const standing = await buildCoachingStandingSnapshot(email, options.month ? { month: options.month } : {});
      return { employeeEmail: email, employeeName: member.employeeName || email, kpiPeriod: standing.kpiPeriod, kpiType: standing.kpiType, finalKpi: standing.finalKpi, performanceStatus: standing.performanceStatus };
    } catch (error) {
      console.error(`[huddle-kpi-scores] Standing lookup failed for ${email}:`, error.message);
      return { employeeEmail: email, employeeName: member.employeeName || email, kpiPeriod: null, kpiType: null, finalKpi: null, performanceStatus: 'Not Rated' };
    }
  }));
  return { generatedAt: new Date().toISOString(), rows, monthOverride: options.month ? { month: options.month, nextMonth: options.nextMonth || '' } : null };
}
function huddleKpiScoresHtml(kpiScores) {
  if (!kpiScores?.rows?.length) return '';
  const esc = escapeHtml;
  const statusPill = status => {
    const s = String(status || 'Not Rated');
    let bg = '#eef0f5', color = HUDDLE_BRAND.muted;
    if (/exceptional|exceeds|meets/i.test(s)) { bg = '#e3f7ec'; color = '#0f7a49'; }
    else if (/watch|partial|pending|stale/i.test(s)) { bg = '#fff2cc'; color = '#7a4a05'; }
    else if (/intervention|failed|missing/i.test(s)) { bg = '#fce8e8'; color = '#8b1f1f'; }
    return `<span style="display:inline-block;padding:2px 10px;border-radius:999px;font-size:11px;font-weight:800;background:${bg};color:${color};white-space:nowrap">${esc(s)}</span>`;
  };
  const generatedText = new Date(kpiScores.generatedAt).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';
  const rows = kpiScores.rows.map(k => `<tr><td style="padding:10px 12px;border-top:1px solid #eef0f5">${esc(k.employeeName)}</td><td style="padding:10px 12px;border-top:1px solid #eef0f5">${esc(k.kpiPeriod || '—')}</td><td style="padding:10px 12px;border-top:1px solid #eef0f5">${esc(k.kpiType || '—')}</td><td style="padding:10px 12px;border-top:1px solid #eef0f5;font-weight:800">${k.finalKpi != null ? `${k.finalKpi.toFixed(1)}%` : '—'}</td><td style="padding:10px 12px;border-top:1px solid #eef0f5">${statusPill(k.performanceStatus)}</td></tr>`).join('');
  const monthLabel = m => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const override = kpiScores.monthOverride;
  const intro = override
    ? `Showing each rep's official <b>end-of-month KPI for ${esc(monthLabel(override.month))}</b>. This week runs into ${esc(override.nextMonth ? monthLabel(override.nextMonth) : 'the next month')}, which is still too early in the month to display a meaningful score.`
    : `Each rep's official KPI score as of right now (most recent scored period) - a snapshot at report generation time, not a week-over-week figure like the sections below.`;
  const body = `
    <div style="font-size:12px;color:${HUDDLE_BRAND.muted};margin-bottom:4px">${intro}</div>
    <div style="font-size:11px;color:${HUDDLE_BRAND.muted};font-style:italic;margin-bottom:12px">Generated ${esc(generatedText)}</div>
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      ${huddleTableHead('Team Member', 'KPI Period', 'KPI Type', 'Final KPI', 'Status')}
      <tbody>${rows}</tbody>
    </table>`;
  return huddleSectionCard(override ? `📈 End-of-Month KPI Scores (${esc(monthLabel(override.month))})` : '📈 Current KPI Scores', body, HUDDLE_BRAND.blue);
}
// "Prepared by" line on the report header. Roster names can carry a quoted nickname the TL goes
// by (Reymark "Mac" Lopez) - the report reads as "Mac Lopez", the way they're actually known.
function huddlePreparedByName(tlName) {
  const name = String(tlName || '').trim();
  const m = name.match(/^(.*?)\s*"([^"]+)"\s*(.*)$/);
  if (!m) return name;
  const last = (m[3] || '').trim();
  return `${m[2].trim()}${last ? ` ${last}` : ''}`;
}
function huddleWeeklyReportHtml(tlName, weekMonday, weekSunday, entries, kpiScores = [], kpiTrend = null, attendanceTrend = [], followThrough = null, recurringConcerns = []) {
  const fmt = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const esc = escapeHtml;
  const header = `
    <div class="huddle-report-header" style="background:${HUDDLE_BRAND.gradient};border-radius:16px;padding:26px 28px;color:#fff;margin-bottom:18px">
      <div style="display:flex;align-items:center;gap:9px;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.6px;opacity:.85">
        <img src="shared/img/lofty-logo.png" alt="Lofty" style="height:18px;width:auto;background:#fff;border-radius:5px;padding:4px 9px;display:block">
        <span>Support</span>
      </div>
      <div style="font-size:25px;font-weight:850;margin-top:5px">Weekly Performance Report</div>
      <div style="font-size:14px;margin-top:7px;opacity:.95">${esc(tlName)} &middot; ${fmt(weekMonday)} &ndash; ${fmt(weekSunday)}</div>
      <div style="font-size:12px;margin-top:5px;opacity:.9">Prepared by: ${esc(huddlePreparedByName(tlName))}</div>
    </div>`;
  // Order: current KPI standing first, then the week-over-week trend sections, then huddle notes
  // last (per Mac - the report leads with numbers, huddle notes are the closing context).
  const kpiScoresSection = huddleKpiScoresHtml(kpiScores);
  const trendSections = `${huddleKpiTrendHtml(kpiTrend, attendanceTrend)}${huddleAttendanceTrendHtml(attendanceTrend)}${huddleFollowThroughHtml(followThrough)}${huddleRecurringConcernsHtml(recurringConcerns)}`;
  let huddleSection;
  if (!entries.length) {
    huddleSection = huddleSectionCard('🗒️ Huddle Notes', `<div style="color:${HUDDLE_BRAND.muted}">No huddles were logged for this week.</div>`, HUDDLE_BRAND.muted);
  } else {
    const entryCards = entries.map((e, i) => {
      const actionsHtml = (e.actions || []).length
        ? `<ul style="margin:2px 0 0;padding-left:18px">${e.actions.map(a => `<li style="margin-bottom:4px">${esc(a.description)} ${huddleActionPill(a.status)}${a.owner ? ` <span style="color:${HUDDLE_BRAND.muted}">(owner: ${esc(a.owner)})</span>` : ''}</li>`).join('')}</ul>`
        : `<span style="color:${HUDDLE_BRAND.muted}">No actions logged.</span>`;
      const field = (label, value) => `<div class="huddle-field" style="margin-bottom:9px"><b style="font-size:11px;text-transform:uppercase;color:${HUDDLE_BRAND.muted};letter-spacing:.3px">${label}</b><div style="margin-top:3px">${value}</div></div>`;
      const isLast = i === entries.length - 1;
      return `
        <div class="huddle-entry" style="margin-bottom:${isLast ? '0' : '16px'};padding-bottom:${isLast ? '0' : '16px'};border-bottom:${isLast ? 'none' : '1px solid #eef0f5'}">
          <div style="font-weight:800;color:${HUDDLE_BRAND.blue};margin-bottom:10px">${esc(fmt(e.huddleDate))}</div>
          ${field('Key Updates', esc(e.keyUpdates || '(none noted)').replace(/\n/g, '<br>'))}
          ${field('Concerns Raised', esc(e.concernsRaised || '(none noted)').replace(/\n/g, '<br>'))}
          ${field('Actions', actionsHtml)}
          ${field('Decisions/Support Needed', esc(e.decisionsNeeded || '(none noted)').replace(/\n/g, '<br>'))}
        </div>`;
    }).join('');
    huddleSection = huddleSectionCard(`🗒️ Huddle Notes <span style="color:${HUDDLE_BRAND.blue};font-weight:700;text-transform:none;letter-spacing:0">(${entries.length} logged)</span>`, entryCards, HUDDLE_BRAND.blue);
  }
  return `${header}${kpiScoresSection}${trendSections}${huddleSection}`;
}
// --- Huddle Log week-over-week KPI trend + attendance trend ----------------------------------
// Two metrics: Inbound Calls Received and New Tickets Handled, each compared this week vs last
// week, plus an attendance % trend with reasons for being out. Tickets Touched/Updated and Jira
// Tickets Updated were both dropped (2026-09-30, Mac) - each needed an account-wide Zendesk/Jira
// scan with no per-agent filter, so refreshing them cost the same regardless of team size and
// wasn't worth it for this report. Calls has the same account-wide-scan shape but Mac chose to
// keep it. Calls is read from the daily-team-activity snapshot zendesk-proxy.js syncs (only that
// local process has Zendesk Talk credentials); New Tickets Handled is computed live here via the
// same direct Zendesk Search API access the QA random-ticket picker already uses
// (searchZendeskTickets), since a created-date-bounded query is cheap and scoped. Deliberately
// separate from the official KPI scoring engine - this is context for a team lead's own huddle
// summary, not a scored metric, so a gap in the upstream snapshot just shows as "no data" here
// rather than blocking the report.
function sumDailyTeamActivity(dailySnapshot, email, startDate, endDate) {
  const days = dailySnapshot.byEmail?.[email] || {};
  let acceptedCalls = 0, newTickets = 0, anyData = false;
  for (const [day, v] of Object.entries(days)) {
    if (day < startDate || day > endDate) continue;
    anyData = true;
    // zendesk-proxy.js stores each day's activity as id SETS (not raw counts) so its own
    // incremental re-fetching can dedupe safely - the count here is just each set's size.
    acceptedCalls += (v.acceptedCallIds || []).length;
    newTickets += (v.newTicketIds || []).length;
  }
  return { acceptedCalls, newTickets, anyData };
}
async function resolveZendeskUserIdForEmail(email) {
  const data = await zendeskApiFetch(`/api/v2/users/search.json?query=${encodeURIComponent(email)}`);
  const users = data.users || [];
  const match = users.find(u => String(u.email || '').toLowerCase() === email.toLowerCase()) || users[0];
  return match ? String(match.id) : null;
}
async function countNewTicketsHandled(zendeskUserId, startDate, endDate) {
  if (!zendeskUserId) return null;
  // Zendesk's search `count` is the true total match count; the result list itself is capped at one
  // page, which silently flattened every busy rep to 100. per_page=1 keeps the request cheap.
  const data = await zendeskApiFetch(`/api/v2/search.json?query=${encodeURIComponent(`type:ticket assignee_id:${zendeskUserId} created>=${startDate} created<=${endDate}`)}&per_page=1`);
  return Number.isFinite(data.count) ? data.count : null;
}
async function buildTeamWeeklyKpiTrend(members, weekMonday, weekSunday, prevMonday, prevSunday) {
  const dailySnapshot = await loadDailyTeamActivitySnapshot();
  const ticketEventsReady = Boolean(dailySnapshot.ticketEventsCaughtUpAt && dailySnapshot.ticketEventsFromDate && dailySnapshot.ticketEventsFromDate <= prevMonday && dailySnapshot.windowStartDate && dailySnapshot.windowStartDate <= prevMonday);
  const rows = await Promise.all(members.map(async member => {
    const email = ptoLogic.cleanEmail(member.employeeEmail);
    const thisWeek = sumDailyTeamActivity(dailySnapshot, email, weekMonday, weekSunday);
    const lastWeek = sumDailyTeamActivity(dailySnapshot, email, prevMonday, prevSunday);
    let newTicketsThisWeek = null, newTicketsLastWeek = null;
    // Preferred source: the proxy's ticket-events scan - a ticket counts the first time it leaves New (first assignment /
    // first public reply), credited to the rep who took it, with voice and Non-Lofty tickets left out.
    if (ticketEventsReady) { newTicketsThisWeek = thisWeek.newTickets; newTicketsLastWeek = lastWeek.newTickets; }
    else try {
      const zendeskUserId = await resolveZendeskUserIdForEmail(email);
      [newTicketsThisWeek, newTicketsLastWeek] = await Promise.all([
        countNewTicketsHandled(zendeskUserId, weekMonday, weekSunday),
        countNewTicketsHandled(zendeskUserId, prevMonday, prevSunday)
      ]);
    } catch (error) {
      console.error(`[huddle-kpi-trend] New tickets lookup failed for ${email}:`, error.message);
    }
    return {
      employeeEmail: email, employeeName: member.employeeName || email,
      acceptedCalls: { thisWeek: thisWeek.anyData ? thisWeek.acceptedCalls : null, lastWeek: lastWeek.anyData ? lastWeek.acceptedCalls : null },
      newTicketsHandled: { thisWeek: newTicketsThisWeek, lastWeek: newTicketsLastWeek }
    };
  }));
  const sumMetric = key => {
    const anyThis = rows.some(r => r[key].thisWeek != null), anyLast = rows.some(r => r[key].lastWeek != null);
    const total = side => rows.reduce((sum, r) => sum + (r[key][side] ?? 0), 0);
    return { thisWeek: anyThis ? total('thisWeek') : null, lastWeek: anyLast ? total('lastWeek') : null };
  };
  const team = {
    acceptedCalls: sumMetric('acceptedCalls'), newTicketsHandled: sumMetric('newTicketsHandled')
  };
  return { weekMonday, weekSunday, prevMonday, prevSunday, members: rows, team, snapshotGeneratedAt: dailySnapshot.generatedAt || '', snapshotWarnings: dailySnapshot.warnings || [] };
}
// Action item follow-through and recurring concerns both come purely from huddle log entries
// already on file - no Zendesk/Jira lookup needed, just comparing this week's log against last
// week's. Matching is a plain normalized-text comparison (no AI call) since this is a quick
// informational hint for the reader, not a scored judgment.
function normalizeHuddleText(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim(); }
function buildHuddleFollowThrough(thisWeekEntries, lastWeekEntries) {
  const lastWeekActions = lastWeekEntries.flatMap(e => (e.actions || []));
  const thisWeekActions = thisWeekEntries.flatMap(e => (e.actions || []));
  const stillOpenLastWeek = lastWeekActions.filter(a => a.status !== 'Done');
  const thisWeekDescSet = new Set(thisWeekActions.map(a => normalizeHuddleText(a.description)));
  const carriedOver = stillOpenLastWeek.filter(a => thisWeekDescSet.has(normalizeHuddleText(a.description)));
  return {
    lastWeekTotal: lastWeekActions.length, lastWeekDone: lastWeekActions.filter(a => a.status === 'Done').length,
    thisWeekTotal: thisWeekActions.length,
    carriedOver: carriedOver.map(a => ({ description: a.description, status: a.status, owner: a.owner || '' }))
  };
}
// A concern "recurs" if a sentence-ish chunk of it (4+ words, to avoid matching on a single
// shared word) shares at least half its words with a chunk from last week - a plain substring
// check is too fragile here, since the same concern almost never gets typed identically twice
// (e.g. "the new ticket queue is taking too long to load" vs "still an issue: the ticket queue
// takes too long to load"). Crude on purpose: this flags things for a human to judge, it
// doesn't score anything.
const HUDDLE_CONCERN_MIN_MATCH_WORDS = 4;
const HUDDLE_CONCERN_OVERLAP_THRESHOLD = 0.5;
function significantPhrasesFrom(text) {
  return normalizeHuddleText(text).split(/[.?!\n]+/).map(s => s.trim()).filter(s => s.split(' ').length >= HUDDLE_CONCERN_MIN_MATCH_WORDS);
}
function phraseWordOverlapRatio(a, b) {
  const wordsA = new Set(a.split(' ')), wordsB = new Set(b.split(' '));
  const common = [...wordsA].filter(w => wordsB.has(w)).length;
  return common / Math.min(wordsA.size, wordsB.size);
}
function buildRecurringConcerns(thisWeekEntries, lastWeekEntries) {
  const lastPhrases = lastWeekEntries.flatMap(e => significantPhrasesFrom(e.concernsRaised || ''));
  const thisPhrases = thisWeekEntries.flatMap(e => significantPhrasesFrom(e.concernsRaised || ''));
  const recurring = [];
  for (const lp of lastPhrases) {
    if (thisPhrases.some(tp => phraseWordOverlapRatio(lp, tp) >= HUDDLE_CONCERN_OVERLAP_THRESHOLD)) recurring.push(lp);
  }
  return [...new Set(recurring)];
}
// A report-only "reliability" % - same eligible/present accounting as ptoLogic.computeAttendance
// ForRange, except LATE earns half credit (the same treatment SL-HD/EL-HD already get there)
// instead of full credit. Deliberately NOT a change to computeAttendanceForRange itself - that
// function feeds probation KPI scoring (Attendance is 15% of the weighted score) and every past
// Coaching/Evaluation record portal-wide, so redefining it there would silently change numbers
// people have already seen and signed off on. This stays scoped to the Weekly Performance Report,
// where Mac wants lates to visibly cost something even though the official Attendance % doesn't
// dock for them.
function computeWeeklyReliability(records, schedules, attendance, email, startDate, endDate) {
  const employee = records.find(x => ptoLogic.cleanEmail(x.employeeEmail) === ptoLogic.cleanEmail(email));
  if (!employee) return null;
  let eligible = 0, present = 0;
  for (const date of ptoLogic.dateRange(startDate, endDate)) {
    if (!ptoLogic.rosterActiveOn(employee, date)) continue;
    const resolved = ptoLogic.scheduleForDate(schedules, email, date);
    if (resolved.missingSchedule || resolved.template?.off) continue;
    const code = ptoLogic.attendanceCodeOnDate(attendance, email, date);
    if (code === 'PTO' || code === 'PARTIAL_PTO' || !code) continue;
    eligible++;
    if (['ONSITE', 'WFH'].includes(code)) present += 1;
    else if (code === 'LATE' || code === 'SL-HD' || code === 'EL-HD') present += 0.5;
  }
  return eligible ? (present / eligible) * 100 : null;
}
// One medical certificate usually covers a whole run of consecutive sick/emergency days, but the
// Team Attendance grid attaches per day - so a leave day with no document of its own inherits one
// from an adjacent leave day (consecutive calendar days, or Fri to Mon across a weekend). The
// report labels such a day with the date the file was actually attached to, so it's never
// mistaken for a separate upload.
function withInheritedLeaveAttachments(outDays) {
  const isLeave = d => ATTACHMENT_LEAVE_CODES.includes(d.code);
  const dayMs = date => Date.parse(`${date}T00:00:00Z`);
  const adjacent = (a, b) => {
    const gap = Math.round((dayMs(b.date) - dayMs(a.date)) / 86400000);
    return gap === 1 || (gap === 3 && new Date(dayMs(a.date)).getUTCDay() === 5);
  };
  const days = [...outDays].sort((a, b) => a.date.localeCompare(b.date));
  const runs = [];
  for (const d of days) {
    const last = runs[runs.length - 1];
    // `last` is an empty run when the previous out-day was not a leave day (PTO, Late, etc.) - it has no day to compare with, so a leave day starts its own run.
    if (isLeave(d) && last && last.length && adjacent(last[last.length - 1], d)) last.push(d);
    else runs.push(isLeave(d) ? [d] : []);
  }
  for (const run of runs) {
    const source = run.find(d => d.attachments.length);
    if (!source) continue;
    for (const d of run) if (!d.attachments.length) d.attachmentFrom = source.date;
  }
  return days;
}
async function buildTeamAttendanceTrend(members, roster, schedules, attendance, weekMonday, weekSunday, prevMonday, prevSunday) {
  const records = roster.records || [];
  const attachmentIndex = await cloudStore.kvGetJson(ATTENDANCE_ATTACHMENT_INDEX_KEY, {}).catch(() => ({}));
  const coachingData = await loadCoaching().catch(() => ({ records: [] }));
  return members.map(member => {
    const email = ptoLogic.cleanEmail(member.employeeEmail);
    // Attendance coaching logged for this rep during the report week, so the report shows the
    // follow-up next to the absences/lates it responds to (any status; the pill shows which).
    const coachingLogs = (coachingData.records || [])
      .filter(c => ptoLogic.cleanEmail(c.employeeEmail) === email && /attendance/i.test(c.category || '') && c.coachingDate >= weekMonday && c.coachingDate <= weekSunday)
      .sort((a, b) => String(a.coachingDate).localeCompare(String(b.coachingDate)))
      .map(c => ({ coachingId: c.coachingId, coachingDate: c.coachingDate, status: c.status, summary: String(c.observation || '').split('\n')[0].trim().slice(0, 160) }));
    // Two distinct numbers, per Mac: Attendance % is strictly present-or-not (the portal's
    // standard, unmodified definition - a Late still counts as present, same as everywhere
    // else); Reliability % is the one that docks a Late (half credit, like a half-day absence).
    const thisWeekAttendance = ptoLogic.computeAttendanceForRange(records, schedules, attendance, email, weekMonday, weekSunday);
    const lastWeekAttendance = ptoLogic.computeAttendanceForRange(records, schedules, attendance, email, prevMonday, prevSunday);
    const thisWeekReliability = computeWeeklyReliability(records, schedules, attendance, email, weekMonday, weekSunday);
    const lastWeekReliability = computeWeeklyReliability(records, schedules, attendance, email, prevMonday, prevSunday);
    const outDays = ptoLogic.buildAttendanceTrend(records, schedules, attendance, email, weekMonday, weekSunday);
    return {
      employeeEmail: email, employeeName: member.employeeName || email,
      attendancePercent: { thisWeek: thisWeekAttendance?.attendancePercentage ?? null, lastWeek: lastWeekAttendance?.attendancePercentage ?? null },
      reliabilityPercent: { thisWeek: thisWeekReliability, lastWeek: lastWeekReliability },
      outDays: withInheritedLeaveAttachments(outDays.map(d => ({ date: d.date, code: d.code, reason: d.reason || '', minutesLate: d.minutesLate ?? null, attachments: (attachmentIndex[`${email}|${d.date}`] || []).map(a => a.filename) }))),
      coachingLogs
    };
  });
}

// Gathers and renders everything a weekly report needs (recipients, entries, KPI/attendance
// trend, subject, html) without sending anything - shared by the real send below and by the
// read-only preview route, so "what will this report say" and "what did this report say" never
// drift apart.
async function buildHuddleWeeklyReport(tlEmail, weekMonday) {
  const weekSunday = addDaysToDateStr(weekMonday, 6);
  const prevMonday = addDaysToDateStr(weekMonday, -7), prevSunday = addDaysToDateStr(weekMonday, -1);
  const roster = await loadRosterSnapshot();
  const tlRecord = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === tlEmail);
  const { managerEmail, coLeads } = resolveHuddleRecipients(roster, tlEmail);
  const data = await loadHuddleLog();
  const entries = (data.records || [])
    .filter(x => ptoLogic.cleanEmail(x.teamLeadEmail) === tlEmail && x.huddleDate >= weekMonday && x.huddleDate <= weekSunday)
    .sort((a, b) => a.huddleDate.localeCompare(b.huddleDate));
  const lastWeekEntries = (data.records || [])
    .filter(x => ptoLogic.cleanEmail(x.teamLeadEmail) === tlEmail && x.huddleDate >= prevMonday && x.huddleDate <= prevSunday);
  const followThrough = buildHuddleFollowThrough(entries, lastWeekEntries);
  const recurringConcerns = buildRecurringConcerns(entries, lastWeekEntries);
  const overrideCc = (data.coLeadOverrides || {})[tlEmail];
  const ccList = Array.isArray(overrideCc) ? overrideCc : coLeads.map(x => x.employeeEmail);
  const tlName = tlRecord?.employeeName || tlEmail;

  // Direct reports of this TL - drives the KPI-trend and attendance sections. Falls back to no
  // trend data (rather than throwing) if the roster lookup comes up empty, so a report is still
  // previewable/sendable for the huddle entries alone.
  const teamMembers = (roster.records || []).filter(x => x.active !== false && ptoLogic.cleanEmail(x.teamLeadEmail) === tlEmail && !HUDDLE_REPORT_EXCLUDED_EMAILS.has(ptoLogic.cleanEmail(x.employeeEmail)));
  let kpiScores = [], kpiTrend = null, attendanceTrend = [];
  if (teamMembers.length) {
    try {
      const [schedules, attendance] = await Promise.all([loadScheduleSnapshot(), loadAttendanceSnapshot()]);
      // Settled one by one: a failure in one section (it used to be the attendance trend) must not blank the KPI scores and trend as well.
      const settled = await Promise.allSettled([
        buildTeamKpiScores(teamMembers, weekMonday.slice(0, 7) !== weekSunday.slice(0, 7) ? { month: weekMonday.slice(0, 7), nextMonth: weekSunday.slice(0, 7) } : {}),
        buildTeamWeeklyKpiTrend(teamMembers, weekMonday, weekSunday, prevMonday, prevSunday),
        buildTeamAttendanceTrend(teamMembers, roster, schedules, attendance, weekMonday, weekSunday, prevMonday, prevSunday)
      ]);
      ['KPI scores', 'KPI trend', 'attendance trend'].forEach((name, i) => { if (settled[i].status === 'rejected') console.error(`[huddle-report] ${name} build failed for ${tlEmail}:`, settled[i].reason?.message); });
      kpiScores = settled[0].status === 'fulfilled' ? settled[0].value : [];
      kpiTrend = settled[1].status === 'fulfilled' ? settled[1].value : null;
      attendanceTrend = settled[2].status === 'fulfilled' ? settled[2].value : [];
      if (kpiTrend) {
        const notes = await cloudStore.kvGetJson(KPI_DROP_NOTES_KEY, {}).catch(() => ({}));
        kpiTrend.dropNotes = {};
        for (const m of kpiTrend.members) { const n = notes[`${weekMonday}|${m.employeeEmail}`]; if (n?.note) kpiTrend.dropNotes[m.employeeEmail] = n.note; }
      }
    } catch (error) {
      console.error(`[huddle-report] KPI/attendance trend build failed for ${tlEmail}:`, error.message);
    }
  }

  return {
    weekSunday, managerEmail, ccList, entries, kpiScores, kpiTrend, attendanceTrend, followThrough, recurringConcerns,
    subject: `Weekly Performance Report - ${tlName} - ${weekMonday} to ${weekSunday}`,
    html: huddleWeeklyReportHtml(tlName, weekMonday, weekSunday, entries, kpiScores, kpiTrend, attendanceTrend, followThrough, recurringConcerns)
  };
}
async function sendHuddleWeeklyReport(tlEmail, weekMonday) {
  const { managerEmail, ccList, entries, subject, html } = await buildHuddleWeeklyReport(tlEmail, weekMonday);
  if (!managerEmail) throw new Error(`No manager on file for ${tlEmail} - cannot send.`);
  await emailService.send({ to: managerEmail, cc: ccList, subject, html });
  return { entries, managerEmail, ccList };
}
// The first setInterval-driven background tick in this file (every other one lives in
// zendesk-proxy.js, which this server has no access to) - runs every 20 minutes, checks every
// active team lead's schedule for whether their first shift of the CURRENT week has started
// yet, and if so sends last week's (Mon-Sun) huddle summary exactly once, tracked via
// reportState[tlEmail].lastSentWeekKey so a restart or a slow tick never double-sends.
async function huddleReportTick() {
  try {
    const { year, month, day, hour, minute } = easternDateParts(new Date());
    const todayEt = `${year}-${month}-${day}`;
    const thisWeekMonday = mondayOfWeek(todayEt);
    const reportWeekMonday = addDaysToDateStr(thisWeekMonday, -7);
    const [roster, scheduleSnapshot, data] = await Promise.all([loadRosterSnapshot(), loadScheduleSnapshot(), loadHuddleLog()]);
    data.reportState = data.reportState || {};
    const activeRecords = (roster.records || []).filter(x => x.active !== false);
    const tlEmails = [...new Set(activeRecords.map(x => ptoLogic.cleanEmail(x.teamLeadEmail || '')).filter(Boolean))]
      .filter(email => activeRecords.some(x => ptoLogic.cleanEmail(x.employeeEmail) === email)); // the TL must themselves be an active roster member
    let changed = false;
    for (const tlEmail of tlEmails) {
      if (data.reportState[tlEmail]?.lastSentWeekKey === reportWeekMonday) continue;
      const firstShift = firstScheduledShiftOfWeek(scheduleSnapshot, tlEmail, thisWeekMonday);
      if (!firstShift) continue;
      const due = todayEt > firstShift.dateStr || (todayEt === firstShift.dateStr && (Number(hour) > firstShift.hour || (Number(hour) === firstShift.hour && Number(minute) >= firstShift.minute)));
      if (!due) continue;
      try {
        await sendHuddleWeeklyReport(tlEmail, reportWeekMonday);
        data.reportState[tlEmail] = { lastSentWeekKey: reportWeekMonday, sentAt: new Date().toISOString(), status: 'Sent' };
      } catch (error) {
        console.error(`[huddle-report] send failed for ${tlEmail}:`, error.message);
        data.reportState[tlEmail] = { lastSentWeekKey: reportWeekMonday, sentAt: new Date().toISOString(), status: 'Failed', error: error.message };
      }
      changed = true;
    }
    if (changed) await saveHuddleLog(data);
  } catch (error) {
    console.error('[huddle-report] tick failed:', error.message);
  }
}

// Employee Performance Evaluation - Months 2/3/4 of the probationary period (Month 1 stays
// reminder-only, no fillable form yet; Month 5 is the separate regularization decision).
// Same DRAFT -> SENT -> ACKNOWLEDGED lifecycle and typed-name e-signature acknowledgment as
// Coaching above, deliberately simplified: no progression-chain linking, no QA-on-behalf
// carve-out, no frozen KPI/attendance standing snapshot - the source form doesn't ask for any
// of that. Employee/Manager signature lines on the exported PDF stay physically blank for a
// wet HR signature; the online acknowledgment here is a separate, faster digital record.
const EVALUATION_KEY = 'mtdkpi:evaluation-records';
const EVALUATION_AUDIT_KEY = 'mtdkpi:evaluation-audit';
const EVALUATION_PERIODS = ['Month 2', 'Month 3', 'Month 4'];
const EVALUATION_ATTRIBUTES = ['quantityOfWork', 'qualityOfWork', 'jobKnowledge', 'dependabilityAccountabilityProfessionalism', 'attendanceAndReliability', 'speedAndExecutiveAbility', 'capacityToDevelop', 'leadershipManagement'];
async function loadEvaluations() { return cloudStore.kvGetJson(EVALUATION_KEY, { version: 1, sequenceByYear: {}, records: [] }); }
async function saveEvaluations(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(EVALUATION_KEY, data); return data; }
async function loadEvaluationAudit() { return cloudStore.kvGetJson(EVALUATION_AUDIT_KEY, { version: 1, events: [] }); }
async function saveEvaluationAudit(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(EVALUATION_AUDIT_KEY, data); return data; }
async function appendEvaluationAudit(evaluationId, action, { user = 'Team Lead', notes = '', previousValue = null, newValue = null } = {}) {
  const data = await loadEvaluationAudit();
  data.events.push({ auditId: `EVAL-AUDIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, evaluationId, action, user: String(user || 'Team Lead'), timestamp: new Date().toISOString(), previousValue, newValue, notes: String(notes || ''), sourcePage: 'Public PTO link' });
  await saveEvaluationAudit(data);
}
// leadershipManagement may be left null (rendered as N/A) - the source form marks that
// attribute "for supervisor or manager level" and there's no reliable supervisor flag in the
// roster data to gate it automatically. Every other attribute is required, 1-5.
function normalizeEvaluationRatings(input) {
  const out = {};
  for (const key of EVALUATION_ATTRIBUTES) {
    const raw = input?.[key];
    const num = (raw === null || raw === '' || raw === undefined) ? null : Number(raw);
    out[key] = (num === null || (Number.isInteger(num) && num >= 1 && num <= 5)) ? num : null;
  }
  return out;
}
// QA Scorecard: a QA reviewer scores one ticket interaction against a fixed weighted rubric
// (6 categories, 14 criteria, 100 pts) - distinct from the annual EVALUATION_* records above
// (performance review) and from Coaching (behavioral log), so it gets its own store rather than
// overloading either. No DRAFT->SENT->ACKNOWLEDGED signature chain like Coaching/Evaluations -
// the source rubric this was modeled on has no agent counter-signature step, just Draft/Publish.
const QA_SCORECARD_KEY = 'mtdkpi:qa-scorecards';
const QA_SCORECARD_PURPOSES = ['Random QA', 'Bad CSAT', 'Good CSAT', 'Escalation', 'Requested for Review'];
const QA_SCORECARD_CHANNELS = ['Call', 'Email', 'Chat'];
const QA_SCORECARD_PASSING_PCT = 80;
const QA_SCORECARD_CATEGORIES = [
  { key: 'professionalism', label: 'Professionalism', groupLabel: 'Customer Experience', weight: 15, summary: 'Professional opening, respectful tone, empathy, and a complete closing recap.', criteria: [
    { key: 'properOpening', label: 'Proper opening', description: 'Used the approved greeting and introduced themselves.', points: 2 },
    { key: 'respectfulProfessional', label: 'Respectful and professional', description: 'Maintained a courteous, confident, and helpful tone.', points: 4 },
    { key: 'empathy', label: 'Empathy', description: "Acknowledged the client's situation or frustration appropriately.", points: 4 },
    { key: 'closingRecap', label: 'Closing & recap', description: 'Summarized the resolution and next steps, offered further help, and closed professionally.', points: 5 }
  ] },
  { key: 'understanding', label: 'Understanding', groupLabel: 'Communication', weight: 15, summary: 'Active listening, accurate issue understanding, and clear communication throughout the interaction.', criteria: [
    { key: 'issueUnderstanding', label: 'Issue understanding & active listening', description: 'Reviewed the available details, accurately paraphrased the concern, and confirmed the expected outcome.', points: 9 },
    { key: 'clearCommunication', label: 'Clear communication', description: 'Used clear, accurate language without unnecessary jargon or confusion.', points: 6 }
  ] },
  { key: 'accountability', label: 'Accountability', groupLabel: 'Ownership & Follow-Through', weight: 15, summary: 'Responsibility, reassurance, follow-up expectations, and coverage of every issue raised.', criteria: [
    { key: 'ownershipReassurance', label: 'Ownership & reassurance', description: 'Took clear responsibility and proactively moved the concern toward resolution.', points: 5 },
    { key: 'followUpExpectations', label: 'Follow-up & expectations', description: 'Provided a realistic turnaround time and a useful follow-up when needed.', points: 6 },
    // Yes/No only, not Partly/N/A - covering every concern is binary: missing even one secondary
    // question marks this down, there's no partial credit for a partially-addressed ticket.
    { key: 'allIssuesAddressed', label: 'All issues addressed', description: 'Covered every concern raised by the client, including secondary questions.', points: 4, binary: true }
  ] },
  { key: 'technicalPerformance', label: 'Technical Performance', groupLabel: 'Issue Resolution', weight: 35, summary: 'Correct resolution, useful preventative guidance, and proper JIRA creation when escalation is required.', criteria: [
    { key: 'guidancePreventative', label: 'Guidance & preventative support', description: 'Provided actionable steps and relevant guidance to help prevent a repeat issue.', points: 7 },
    { key: 'correctResolution', label: 'Correct resolution', description: 'Provided an accurate, complete resolution based on the available evidence.', points: 18 },
    { key: 'correctJiraCreation', label: 'Correct JIRA creation', description: 'Created a JIRA only when appropriate and included complete evidence, examples, replication steps, and impact.', points: 10 }
  ] },
  { key: 'management', label: 'Management', groupLabel: 'Efficiency & Time Management', weight: 10, summary: 'Focused troubleshooting, appropriate resource use, and effective management of holds and time.', criteria: [
    { key: 'efficiencyTimeManagement', label: 'Efficiency & time management', description: 'Managed holds well, used the right resources, and followed a focused troubleshooting path without avoidable delay.', points: 10 }
  ] },
  { key: 'dependability', label: 'Dependability', groupLabel: 'Process Accuracy', weight: 10, summary: 'Complete and accurate Zendesk information, required links, and dependable process execution.', criteria: [
    { key: 'accurateZendeskInfo', label: 'Accurate Zendesk information', description: 'Requester, subject, category, IDs, required links, JIRA linkage, and other required fields were correct.', points: 10 }
  ] }
];
function qaScorecardCriterionByKey(key) {
  for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) if (criterion.key === key) return criterion;
  return null;
}
function qaScorecardAllowedRatingValues(criterion) {
  return criterion && criterion.binary ? ['YES', 'NO'] : ['YES', 'PARTLY', 'NO', 'NA'];
}
const QA_SCORECARD_CRITICAL_ERRORS = [
  { key: 'noVerification', label: 'Failed to verify the client when passcode verification was required' },
  { key: 'closedBeforeResolution', label: 'Closed the ticket before resolution' },
  { key: 'falseBillingExpectations', label: 'Set false billing expectations' },
  { key: 'unprofessionalBehavior', label: 'Displayed unprofessional behavior' },
  { key: 'intentionalDisconnectOrNoFollowup', label: 'Intentionally disconnected the interaction or disconnected without follow-up' }
];
async function loadQaScorecards() { return cloudStore.kvGetJson(QA_SCORECARD_KEY, { version: 1, sequenceByYear: {}, records: [] }); }
async function saveQaScorecards(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(QA_SCORECARD_KEY, data); return data; }
// Server-authoritative scoring - never trust a client-sent score. Mirrored client-side (for the
// live-score sidebar as a reviewer clicks ratings) in shared/qa-evaluation-service.js; this is
// the version actually persisted and used for reporting.
function computeQaScorecardScore(ratings, criticalErrors) {
  const r = ratings || {};
  let earnedPoints = 0, availablePoints = 0;
  const sections = {};
  for (const category of QA_SCORECARD_CATEGORIES) {
    let earned = 0, available = 0;
    for (const criterion of category.criteria) {
      const value = r[criterion.key];
      if (value === 'NA') continue;
      available += criterion.points;
      if (value === 'YES') earned += criterion.points;
      else if (value === 'PARTLY') earned += criterion.points / 2;
    }
    // An incorrect resolution means the interaction failed at its actual job, regardless of how
    // well-guided or well-documented the wrong answer was - so the whole Technical Performance
    // section (not just the Correct Resolution criterion) zeroes out, same as the reference tool.
    if (category.key === 'technicalPerformance' && r.correctResolution === 'NO') earned = 0;
    sections[category.key] = { earned, available, pct: available > 0 ? Math.round((earned / available) * 100) : null };
    earnedPoints += earned; availablePoints += available;
  }
  const hasCriticalError = Object.values(criticalErrors || {}).some(Boolean);
  const rawPct = availablePoints > 0 ? Math.round((earnedPoints / availablePoints) * 100) : 0;
  const pct = hasCriticalError ? 0 : rawPct;
  return { earnedPoints, availablePoints, pct, sections, hasCriticalError, passed: pct >= QA_SCORECARD_PASSING_PCT };
}
// Lets the AI Pre-QA prompt keep calibrating itself against how THIS team is actually scoring
// over time, not just the one-time snapshot pulled from the reference tool at launch - as real
// evaluations pile up here, this reflects current practice instead of a frozen baseline.
// Requires a small minimum sample before returning anything, so early on (or a slow week) the
// client silently falls back to the static reference-tool notes instead of overfitting to 2-3
// records.
const QA_SCORECARD_LIVE_CALIBRATION_MIN_SAMPLE = 8;
function computeQaScorecardLiveCalibration(records) {
  const scored = (records || []).filter(r => r.status !== 'DRAFT');
  if (scored.length < QA_SCORECARD_LIVE_CALIBRATION_MIN_SAMPLE) return null;
  const criterionCounts = {};
  for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) criterionCounts[criterion.key] = { yes: 0, partly: 0, no: 0, na: 0 };
  let criticalCount = 0, scoreSum = 0;
  for (const r of scored) {
    scoreSum += r.score?.pct ?? 0;
    if (r.score?.hasCriticalError) criticalCount++;
    for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) {
      const v = String(r.ratings?.[criterion.key] || '').toLowerCase();
      if (criterionCounts[criterion.key][v] !== undefined) criterionCounts[criterion.key][v]++;
    }
  }
  return {
    sampleSize: scored.length, avgScore: Math.round(scoreSum / scored.length), criticalErrorRate: Math.round((criticalCount / scored.length) * 100),
    criterionRates: Object.fromEntries(Object.entries(criterionCounts).map(([key, c]) => {
      const total = c.yes + c.partly + c.no + c.na;
      return [key, total ? { yesPct: Math.round((c.yes / total) * 100), partlyPct: Math.round((c.partly / total) * 100), noPct: Math.round((c.no / total) * 100), naPct: Math.round((c.na / total) * 100) } : null];
    }))
  };
}
const ALIGNMENT_KEY = 'mtdkpi:alignment-records';
const ALIGNMENT_AUDIT_KEY = 'mtdkpi:alignment-audit';
const ALIGNMENT_CATEGORIES = ['SOP', 'Process Update', 'Feature Update', 'Attendance & Punctuality Policy', 'Schedule & Shift Policy', 'WFH/Onsite Policy', 'Compliance & Data Privacy', 'QA Scorecard Update', 'Client Policy / Script Update', 'KPI & Compensation Policy', 'Code of Conduct / HR Policy', 'Leave & PTO Policy', 'Business Continuity / Emergency Procedure', 'Security & Systems Access', 'Tool / System Migration'];
// Shown alongside each category in the picker so a team lead can tell them apart at a glance -
// purely descriptive, not stored on the record (only the plain category string is).
const ALIGNMENT_CATEGORY_HINTS = {
  'SOP': 'Standard operating procedure for a task or workflow',
  'Process Update': 'A change to how an existing process works',
  'Feature Update': 'A new or changed feature in a tool/system reps use',
  'Attendance & Punctuality Policy': 'Tardiness thresholds, NCNS consequences, absence rules',
  'Schedule & Shift Policy': 'Shift bidding, RD swaps, overtime rules',
  'WFH/Onsite Policy': 'Who is eligible for WFH vs required onsite',
  'Compliance & Data Privacy': 'Data Privacy Act, call-recording disclosure, regulatory requirements',
  'QA Scorecard Update': 'Changes to how calls/tickets are scored for quality',
  'Client Policy / Script Update': 'A specific client/campaign changed their script or policy',
  'KPI & Compensation Policy': 'Changes to KPI scoring or bonus/incentive structure',
  'Code of Conduct / HR Policy': 'Anti-harassment, dress code, social media, workplace conduct',
  'Leave & PTO Policy': 'Blackout dates, accrual rules, leave request changes',
  'Business Continuity / Emergency Procedure': 'Typhoon suspension, evacuation plan, disaster protocol',
  'Security & Systems Access': 'Password policy, clean-desk, tool/system access rules',
  'Tool / System Migration': 'Switching to a new CRM, dialer, or other work tool'
};
const ALIGNMENT_CATEGORY_OPTIONS = ALIGNMENT_CATEGORIES.map(value => ({ value, hint: ALIGNMENT_CATEGORY_HINTS[value] || '' }));
async function loadAlignment() { return cloudStore.kvGetJson(ALIGNMENT_KEY, { version: 1, sequenceByYear: {}, records: [] }); }
async function saveAlignment(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(ALIGNMENT_KEY, data); return data; }
async function loadAlignmentAudit() { return cloudStore.kvGetJson(ALIGNMENT_AUDIT_KEY, { version: 1, events: [] }); }

// WFE beta: interactive troubleshooting guides (Guides tab). One shared, hand-authored
// tree per category - no admin editor yet, content lives here as code. DEFAULT_GUIDES is
// the fallback returned the first time (before anything's ever been saved to the KV key),
// mirroring loadAlignment()'s default-shape-on-empty pattern above.
const GUIDES_KEY = 'mtdkpi:troubleshooting-guides';
const DEFAULT_GUIDES = {
  version: 1,
  categories: [
    { id: 'billing', label: 'Billing', rootStepId: 'billing-root' },
    { id: 'tech', label: 'Technical', rootStepId: 'tech-root' },
    { id: 'emailDomain', label: 'Sending Email Domain', rootStepId: 'email-root' },
    { id: 'mls', label: 'MLS Applications', rootStepId: 'mls-root' }
  ],
  steps: {
    'billing-root': { id: 'billing-root', text: "What's the billing issue?", choices: [
      { text: 'Payment was declined', nextStepId: 'billing-declined' },
      { text: 'Duplicate or unexpected charge', nextStepId: 'billing-duplicate' },
      { text: 'Question about their subscription/plan', nextStepId: 'billing-subscription' }
    ] },
    'billing-declined': { id: 'billing-declined', text: 'Is this a one-time attempted charge, or does it fail every renewal?', choices: [
      { text: 'One-time / first attempt', nextStepId: 'billing-declined-onetime' },
      { text: 'Fails every renewal', nextStepId: 'billing-declined-recurring' }
    ] },
    'billing-declined-onetime': { id: 'billing-declined-onetime', text: 'One-time declined charge', resolution: "Ask the customer to confirm their card details (number, expiry, CVV, billing zip) are current, then retry the charge from Billing > Payment Method > Retry Charge. If it fails again, ask them to try a different card or contact their bank to confirm there's no fraud block in place." },
    'billing-declined-recurring': { id: 'billing-declined-recurring', text: 'Has their card expired or been replaced, or should it still be valid?', choices: [
      { text: 'Card is expired or was replaced', nextStepId: 'billing-declined-recurring-expired' },
      { text: "Card should be valid, not sure why it's failing", nextStepId: 'billing-declined-recurring-unsure' }
    ] },
    'billing-declined-recurring-expired': { id: 'billing-declined-recurring-expired', text: 'Expired/replaced card on a recurring charge', resolution: 'Walk the customer through Settings > Billing > Payment Method to update their card, then manually retry the failed invoice from Billing > Invoices > Retry. Confirm the next renewal date with them so they know when to expect the next charge.' },
    'billing-declined-recurring-unsure': { id: 'billing-declined-recurring-unsure', text: 'Recurring decline, valid card', resolution: "Escalate to the Billing team via the #billing-escalations Slack channel with the account email and the last few failed-charge attempt dates - banks sometimes flag recurring SaaS charges as suspicious even on a valid card, and Billing can request a manual override." },
    'billing-duplicate': { id: 'billing-duplicate', text: 'Is it the same plan charged twice, or two different charges (e.g. old plan + new plan)?', choices: [
      { text: 'Same plan, charged twice', nextStepId: 'billing-duplicate-same' },
      { text: 'Two different plans/products', nextStepId: 'billing-duplicate-different' }
    ] },
    'billing-duplicate-same': { id: 'billing-duplicate-same', text: 'Same plan charged twice', resolution: "Confirm both charges in Billing > Transaction History, then file a refund request for the duplicate via Billing > Refund Request, tagged 'Duplicate Charge.' Refunds typically post in 5-7 business days - let the customer know that timeline." },
    'billing-duplicate-different': { id: 'billing-duplicate-different', text: 'Two different charges', resolution: "This is usually a mid-cycle plan change (upgrade/downgrade prorating both the old and new plan). Check Billing > Subscription History for a plan change around the charge date. If confirmed, explain the prorated charge to the customer; if not confirmed, treat it as a genuine duplicate and follow the same refund path as a same-plan duplicate." },
    'billing-subscription': { id: 'billing-subscription', text: 'What does the customer want to do with their subscription?', choices: [
      { text: 'Upgrade or downgrade their plan', nextStepId: 'billing-subscription-change' },
      { text: 'Cancel or pause', nextStepId: 'billing-subscription-cancel' },
      { text: 'Question about their billing cycle date', nextStepId: 'billing-subscription-cycle' }
    ] },
    'billing-subscription-change': { id: 'billing-subscription-change', text: 'Upgrade/downgrade', resolution: 'Confirm which plan they want in Billing > Change Plan. Upgrades apply immediately with a prorated charge; downgrades apply at the next renewal date - let the customer know which one applies to their request.' },
    'billing-subscription-cancel': { id: 'billing-subscription-cancel', text: 'Cancel/pause', resolution: "Before canceling, ask the reason - it's often solvable without cancellation. If they still want to proceed, use Billing > Cancel Subscription; this takes effect at the end of the current billing period, not immediately, so access continues until then. If it's a temporary need, offer a pause instead (Billing > Pause Subscription, up to 3 months)." },
    'billing-subscription-cycle': { id: 'billing-subscription-cycle', text: 'Billing cycle date question', resolution: "Their renewal/billing date is shown in Billing > Subscription Overview > Next Renewal Date. This date doesn't shift unless they cancel and resubscribe - an upgrade or downgrade alone doesn't reset it." },
    'tech-root': { id: 'tech-root', text: "What's not working?", choices: [
      { text: "Can't log in", nextStepId: 'tech-login' },
      { text: 'Listing/MLS sync issue', nextStepId: 'tech-sync' },
      { text: "Page won't load or shows an error", nextStepId: 'tech-page' }
    ] },
    'tech-login': { id: 'tech-login', text: 'What happens when they try to log in?', choices: [
      { text: "Says 'incorrect password' even though they're sure it's right", nextStepId: 'tech-login-password' },
      { text: 'Page just spins / never loads after submitting', nextStepId: 'tech-login-spin' },
      { text: 'Account locked / too many attempts', nextStepId: 'tech-login-locked' }
    ] },
    'tech-login-password': { id: 'tech-login-password', text: 'Incorrect password', resolution: "Have them use Forgot Password to reset - most 'incorrect password' reports are actually browser autofill using an old saved password. If the reset email doesn't arrive within 5 minutes, check Admin > Users for the account's email on file (typos are common) and check their spam folder." },
    'tech-login-spin': { id: 'tech-login-spin', text: 'Login page spins/never loads', resolution: "This is almost always a browser cache/cookie issue. Have them try an incognito/private window first - if it works there, have them clear cookies for the site or try a different browser. If it still spins in incognito, check our status page for an active outage before troubleshooting further." },
    'tech-login-locked': { id: 'tech-login-locked', text: 'Account locked', resolution: 'Accounts lock after 5 failed attempts for 30 minutes. If 30+ minutes have passed and it is still locked, or they need immediate access, go to Admin > Users > [account] > Unlock Account. Confirm their identity (email + one other detail) before unlocking manually.' },
    'tech-sync': { id: 'tech-sync', text: 'Are listings missing entirely, or present but with wrong/outdated info?', choices: [
      { text: 'Listings missing entirely', nextStepId: 'tech-sync-missing' },
      { text: 'Listings present but data is stale/wrong', nextStepId: 'tech-sync-stale' }
    ] },
    'tech-sync-missing': { id: 'tech-sync-missing', text: 'Listings missing entirely', resolution: "Check Admin > MLS Connections for their board - confirm status is 'Connected,' not 'Needs Attention.' If disconnected, this usually means their MLS credentials expired; have them re-enter credentials under Settings > MLS Feed. If status shows Connected but listings are still missing, escalate to the MLS team with the board name and agent MLS ID - could be an IDX agreement issue." },
    'tech-sync-stale': { id: 'tech-sync-stale', text: 'Listings stale/wrong', resolution: "MLS feeds sync every 15-60 minutes depending on the board. First confirm how long the data has been stale - under 2 hours, ask them to wait for the next sync cycle. Longer than that, check Admin > MLS Connections > [board] > Last Successful Sync; if it's stuck on an old timestamp, escalate to the MLS team with that timestamp." },
    'tech-page': { id: 'tech-page', text: 'Is this happening on one specific page, or site-wide?', choices: [
      { text: 'One specific page', nextStepId: 'tech-page-specific' },
      { text: 'Happening site-wide', nextStepId: 'tech-page-sitewide' }
    ] },
    'tech-page-specific': { id: 'tech-page-specific', text: 'One specific page', resolution: 'Ask which page/URL and what error shows (a screenshot helps). Try loading that same page yourself on a test account to confirm it is not account-specific. If reproducible, file a bug in Jira with the exact URL, error message, and steps to reproduce, tagged for the relevant team (Website/CRM/Billing).' },
    'tech-page-sitewide': { id: 'tech-page-sitewide', text: 'Site-wide issue', resolution: "Check our internal status page first - a site-wide issue affecting multiple customers is usually already a known incident. If nothing's reported, ask 2-3 other reps whether they're seeing it too before escalating as a new incident - this helps rule out a local/network issue on the customer's own end." },
    // Sourced from the "Sending Email Domain" internal workflow playbook (Confluence, pulled
    // via ContentReadTool) - the decision tree here mirrors that doc's lettered lanes (A-G)
    // and lane-internal steps exactly; resolution text condenses each lane's Process/Resolution
    // steps/What to check sections rather than quoting them verbatim.
    'email-root': { id: 'email-root', text: 'What is the customer reporting?', choices: [
      { text: 'New domain setup or reconfiguration request', nextStepId: 'email-a1' },
      { text: 'Domain is Pending, Failed, or disconnected', nextStepId: 'email-b1' },
      { text: 'Domain already configured / already in use / transfer request', nextStepId: 'email-c1' },
      { text: "Emails send from one address but not another, or templates fail", nextStepId: 'email-d1' },
      { text: "Outbound sends but bounces, or replies don't arrive", nextStepId: 'email-e1' },
      { text: "Warning banner or UI status conflicts with what's actually happening", nextStepId: 'email-f1' },
      { text: 'None of these quite fit', nextStepId: 'email-g1' }
    ] },
    'email-a1': { id: 'email-a1', text: 'Is the domain customer-owned or Lofty-provided?', choices: [
      { text: 'Customer-owned', nextStepId: 'email-owned-setup' },
      { text: 'Lofty-provided', nextStepId: 'email-backend-review' }
    ] },
    'email-owned-setup': { id: 'email-owned-setup', text: 'Customer-owned domain setup', resolution: "Never invent DNS values - copy DKIM selectors/targets, verification tokens, and SPF/DMARC values from the account's own current setup screen (Settings > Email Settings/Sending Email Domain > Add/Configure/Reconfigure sending domain), not from a generic example. Add every DKIM CNAME shown - a partial match or a missing record counts as incomplete (one real ticket needed 3 CNAMEs; only 2 confirmed left it stuck). For SPF, merge into the existing record with 'include:amazonses.com' - never publish a second 'v=spf1' TXT record at the same hostname. Preserve DMARC/MX/A records unless the approved design explicitly changes them: don't touch MX just to enable sending (use a dedicated sending subdomain instead if the primary domain already routes mail elsewhere), and don't add an apex A record for email auth alone - confirm what any existing A record is actually for first (it may be the customer's live website). After DNS changes, use Lofty's Check DNS/Verify action, then send a controlled test from the exact intended From address to both a Gmail/Google Workspace mailbox and a Microsoft mailbox before closing out." },
    'email-backend-review': { id: 'email-backend-review', text: 'Backend/domain-binding review', resolution: "This is a backend/domain-binding issue - skip customer-side DNS changes and inspect platform binding, SES identity, renewal status, and account mapping instead; don't ask the customer to edit records they don't control. Applies whether the domain is Lofty-provided (previously working or not) or customer-owned with every DNS record confirmed correct - compare each returned DKIM target exactly via dig, count SPF records, check propagation from multiple public resolvers - but still stuck after the normal propagation window." },
    'email-b1': { id: 'email-b1', text: 'Is the domain customer-owned?', choices: [
      { text: 'Yes, customer-owned', nextStepId: 'email-b2' },
      { text: 'No, Lofty-provided', nextStepId: 'email-backend-review' }
    ] },
    'email-b2': { id: 'email-b2', text: 'Are all required DNS records present and correct (DKIM CNAMEs, one merged SPF, DMARC if required)?', choices: [
      { text: 'No - records are missing or incorrect', nextStepId: 'email-owned-setup' },
      { text: 'Yes - correct, but still stuck after the propagation window', nextStepId: 'email-backend-review' }
    ] },
    'email-c1': { id: 'email-c1', text: 'Is the current domain owner (account/user/instance) still active and valid?', choices: [
      { text: 'Yes, still active/valid', nextStepId: 'email-c-valid-owner' },
      { text: 'No, stale/cancelled/incorrect', nextStepId: 'email-ownership-transfer' }
    ] },
    'email-c-valid-owner': { id: 'email-c-valid-owner', text: 'Current owner is valid', resolution: 'Confirm whether duplicate use is actually intended. If not, explain the ownership constraint to the customer and pause here - do not detach an active domain or let it be reused in parallel without ownership approval. Proceed only once the desired final mapping (domain, account, user, instance) is confirmed.' },
    'email-ownership-transfer': { id: 'email-ownership-transfer', text: 'Ownership transfer/release review', resolution: "Escalate immediately for a safe detach or reassignment - identify the owning account/seat/office/instance, confirm authorization, and route to the team that can release or transfer without disrupting the existing instance. Always escalate right away for a prior-instance domain, a branded domain moving between team/private instances, or a domain tied to the wrong org/seat." },
    'email-d1': { id: 'email-d1', text: 'Does the full from-address domain match the verified sending domain?', choices: [
      { text: "No, they don't match", nextStepId: 'email-d-mismatch' },
      { text: 'Yes, they match', nextStepId: 'email-d2' }
    ] },
    'email-d-mismatch': { id: 'email-d-mismatch', text: 'From-address mismatch', resolution: 'Align the sender address with the already-verified domain, or configure and verify the domain the customer actually wants to send from - then have them retest.' },
    'email-d2': { id: 'email-d2', text: 'Is the template/campaign/user/account-level sender setting correct?', choices: [
      { text: "No, it's misconfigured", nextStepId: 'email-d-config' },
      { text: 'Yes, correct, but the problem persists', nextStepId: 'email-ui-review' }
    ] },
    'email-d-config': { id: 'email-d-config', text: 'Sender-setting misconfiguration', resolution: 'The domain matches, so this is a template/campaign/user/account-level sender-setting problem, not a domain issue. Correct the relevant sender setting and retest.' },
    'email-e1': { id: 'email-e1', text: 'Does the send action create an outbound log?', choices: [
      { text: 'No log exists', nextStepId: 'email-d1' },
      { text: 'Yes, a log exists', nextStepId: 'email-e2' }
    ] },
    'email-e2': { id: 'email-e2', text: 'Does the mail actually reach the recipient, or does it only fail on replies?', choices: [
      { text: 'Recipient never receives it (bounce/suppression)', nextStepId: 'email-e-bounce' },
      { text: 'Outbound works, but replies never arrive', nextStepId: 'email-e-inbound' }
    ] },
    'email-e-bounce': { id: 'email-e-bounce', text: 'Bounce/deliverability triage', resolution: 'An outbound log confirms the send attempt is real, so this is deliverability triage, not sending-domain setup. Review bounce, suppression, and recipient-specific conditions; if a verification email specifically was not received, also check recipient spelling and mailbox rules, and remove any suppression only through the approved process before retrying. A sender-domain warning can coexist with successful sending to some recipients, so the visible warning may not fully explain this specific symptom.' },
    'email-e-inbound': { id: 'email-e-inbound', text: 'Inbound/MX routing', resolution: "Outbound working but replies never arriving is inbound mailbox/MX-routing, not sending-domain verification - investigate MX, mailbox existence, inbound routing/parsing, and timeline ingestion separately. Do not conclude that outbound DKIM/SPF verification proves inbound routing works." },
    'email-f1': { id: 'email-f1', text: 'Is an old or stale domain still attached or referenced (templates, settings, team-level defaults)?', choices: [
      { text: 'Yes, found a stale reference', nextStepId: 'email-f-stale' },
      { text: 'No - domain is Active and sends successfully, but the warning remains', nextStepId: 'email-ui-review' }
    ] },
    'email-f-stale': { id: 'email-f-stale', text: 'Stale domain reference', resolution: 'Remove or correct the stale dependency (an old domain still attached to templates, settings, or team-level defaults), then have the customer retest - the banner should clear once the correct domain is the only one referenced.' },
    'email-ui-review': { id: 'email-ui-review', text: 'UI/backend state mismatch', resolution: 'This is a UI/backend state mismatch, not a real domain problem - capture the exact warning text, confirm which domain it names, and check for old domains still referenced in templates, settings, or team-level defaults. If nothing stale explains it and the domain genuinely sends successfully, escalate for UI/backend state review.' },
    'email-g1': { id: 'email-g1', text: "Doesn't fit any lane above", resolution: 'Gather the minimum fact set first: exact domain, exact from-address, ownership type (customer-owned vs Lofty-provided), DNS host if customer-owned, current status in Lofty, whether outbound and/or inbound is affected, and the target account/instance. Classify by domain type and verification state and assign the closest lane above. If still unclear or multiple lanes apply, prioritize whatever is customer-visible right now and document the rest for technical review.' },
    // Adapted from an MLS Team state-machine spec covering Shift-Left vs Legacy application
    // handling, escalation paths, and the Day 3/7/14 reminder + Day 15 manual-handoff timers.
    // Reps can't act on background timers mid-call, so those are folded into the relevant
    // resolution text as reference info rather than modeled as their own steps.
    'mls-root': { id: 'mls-root', text: 'In CMS, go to MLS Integration and search for the application (by email, domain, site ID, order ID, or application ID). What did you find?', choices: [
      { text: 'Not found in CMS at all', nextStepId: 'mls-not-found' },
      { text: 'Found the application in CMS', nextStepId: 'mls-check-jira' }
    ] },
    'mls-not-found': { id: 'mls-not-found', text: 'Application not found in CMS', resolution: "Escalate to the MLS Team - the application isn't in CMS at all, so there's nothing further to check on your end. Package the escalation with whatever identifiers you searched (email/domain/site ID/order ID/application ID) and note the reason as \"application not found in CMS.\"" },
    'mls-check-jira': { id: 'mls-check-jira', text: 'Now search Jira for an existing ticket - use a known mapping if you have one, otherwise search by client name, site, domain, or MLS name. Is there already a ticket?', choices: [
      { text: 'Yes, a ticket already exists', nextStepId: 'mls-existing-jira' },
      { text: 'No ticket found', nextStepId: 'mls-no-jira-blockers' }
    ] },
    'mls-existing-jira': { id: 'mls-existing-jira', text: 'Jira ticket already exists', resolution: "Handle it like any other ticket - triage it and follow the normal AM workflow. Use the Support dashboards/filters for queue visibility if you need it. Don't open a second ticket for the same application." },
    'mls-no-jira-blockers': { id: 'mls-no-jira-blockers', text: "Before anything else: is the client reporting they're blocked, is there an actual error on screen, or does the behavior not match what you'd expect for how this MLS is supposed to work?", choices: [
      { text: "Yes - blocked, an error, or it doesn't look right for this MLS", nextStepId: 'mls-escalate-mismatch' },
      { text: 'No - none of that, just no ticket yet', nextStepId: 'mls-determine-flow' }
    ] },
    'mls-escalate-mismatch': { id: 'mls-escalate-mismatch', text: 'Blocked, error, or flow mismatch', resolution: "Escalate to the MLS Team. Package the escalation with: the application ID, MLS name, which flow this MLS is on if you know it, the CMS application status, what the client is seeing vs. what you see in CMS, and a screenshot of any error. Note the reason as whichever applies - client blocked, error observed, or flow mismatch suspected." },
    'mls-determine-flow': { id: 'mls-determine-flow', text: "Important: don't guess this. Check CMS flags, the MLS configuration, or the internal onboarding list - is this MLS on the new Shift-Left automation, or still on the Legacy flow?", choices: [
      { text: 'Shift-Left', nextStepId: 'mls-shift-left-status' },
      { text: 'Legacy', nextStepId: 'mls-legacy-recheck' },
      { text: "Can't tell / can't verify quickly", nextStepId: 'mls-escalate-unknown-flow' }
    ] },
    'mls-escalate-unknown-flow': { id: 'mls-escalate-unknown-flow', text: "Can't verify which flow applies", resolution: "Don't proceed on a guess. Ask the MLS Team directly whether this MLS is Shift-Left or Legacy. If you can't get an answer quickly, escalate now instead of waiting it out - note the reason as \"cannot verify MLS flow mode, no Jira ticket exists.\"" },
    'mls-shift-left-status': { id: 'mls-shift-left-status', text: "In CMS, what's the application status?", choices: [
      { text: 'Incomplete', nextStepId: 'mls-shift-left-working-period' },
      { text: 'Not incomplete (Submitted, Complete, or Ready)', nextStepId: 'mls-shift-left-post-completion' }
    ] },
    'mls-shift-left-post-completion': { id: 'mls-shift-left-post-completion', text: "Shift-Left, but CMS shows it's past Incomplete", resolution: "This looks like an automation gap, not something to work around manually - CMS shows the application is no longer Incomplete, but there's still no Jira ticket. First, redo your Jira search to rule out a false negative (try broader terms). If it's genuinely still missing, capture the CMS status and timestamps as evidence and escalate to the MLS Team with the reason: \"Shift-Left, CMS not incomplete but Jira missing.\"" },
    'mls-shift-left-working-period': { id: 'mls-shift-left-working-period', text: 'This is actually expected - the client is still in their Working Period, and under Shift-Left a Jira ticket isn’t always created yet by design. Do NOT create one manually just because it’s missing; that risks a duplicate once the automation catches up. Tell the client: "Your MLS application may still be in progress in CMS. Please open CMS → MLS Integration, click Continue, and complete the next required step (for example, signing the agreement, following the vendor/MLS instructions, or uploading proof/docs). A Jira ticket isn’t always created immediately under this flow - it will be created automatically at the right stage." Automatic reminders go out to the client on Day 3, 7, and 14 if it’s still Incomplete; if it’s still Incomplete by Day 15, it’s automatically handed off for manual follow-up. What’s the situation right now?', choices: [
      { text: 'Just needs those instructions - nothing else right now', nextStepId: 'mls-shift-left-instructions-given' },
      { text: 'Client says this has already been going on 15+ days', nextStepId: 'mls-day15-handoff' },
      { text: "Client is now reporting they're blocked or seeing an error", nextStepId: 'mls-escalate-mismatch' }
    ] },
    'mls-shift-left-instructions-given': { id: 'mls-shift-left-instructions-given', text: 'Client just needs the Working Period instructions', resolution: "Give the client the CMS → MLS Integration → Continue instructions above, log the interaction, and close out normally. No Jira ticket needed on your end - the automation will create one at the right stage if the client doesn't finish in time." },
    'mls-day15-handoff': { id: 'mls-day15-handoff', text: 'Day 15 handoff', resolution: "By policy, an application still Incomplete after 15 days in the Working Period should already be automatically handed off for manual follow-up (a task in the workflow engine, plus a heads-up to the MLS Team/Support queue owner) - not a manual Jira AM ticket unless the MLS Team specifically confirms that's the right channel. If the client is telling you it's been 15+ days and nothing's happened yet, notify the MLS Team now that this application exceeded its working period and needs a look." },
    'mls-legacy-recheck': { id: 'mls-legacy-recheck', text: 'Under Legacy, a Jira ticket is expected immediately after CMS submission, so a missing one here suggests a real problem, not a normal wait. Re-check the CMS submission timestamp and identifiers, then re-search Jira with broader terms (client name, site, domain, MLS name). Did a ticket turn up this time?', choices: [
      { text: 'Found it on the recheck', nextStepId: 'mls-existing-jira' },
      { text: 'Still nothing', nextStepId: 'mls-escalate-legacy-missing' }
    ] },
    'mls-escalate-legacy-missing': { id: 'mls-escalate-legacy-missing', text: 'Legacy flow, still no ticket', resolution: "Escalate to the MLS Team. Package the escalation with the CMS submission timestamp, the identifiers you searched, and a note that a broader Jira recheck still came up empty. Reason: \"Legacy flow, Jira ticket expected immediately but missing.\"" }
  }
};
async function loadGuides() { return cloudStore.kvGetJson(GUIDES_KEY, DEFAULT_GUIDES); }
async function saveAlignmentAudit(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(ALIGNMENT_AUDIT_KEY, data); return data; }
async function appendAlignmentAudit(alignmentId, action, { user = 'Team Lead', notes = '', previousValue = null, newValue = null } = {}) {
  const data = await loadAlignmentAudit();
  data.events.push({ auditId: `ALIGN-AUDIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, alignmentId, action, user: String(user || 'Team Lead'), timestamp: new Date().toISOString(), previousValue, newValue, notes: String(notes || ''), sourcePage: 'Public PTO link' });
  await saveAlignmentAudit(data);
}
// A SOM filing/submitting her own alignment item has no one else who needs to sign off on it -
// the review queue exists so a team lead's item gets independent SOM approval, and a SOM's own
// item already carries that authority. Real identity only (portalRoleFor, not effectiveViewAsRole)
// so an admin previewing "as SOM" can never trigger this - same real-identity-only rule the actual
// decide route already enforces. Auto-approved items still surface in the review list (it isn't
// DRAFT-filtered out) with decision fields filled in, so they read as decided, not as skipped.
function autoApproveAlignmentIfSom(record, identity) {
  if (record.status !== 'PENDING_APPROVAL' || portalRoleFor(identity) !== 'SOM') return record;
  return { ...record, status: 'APPROVED', decidedAt: new Date().toISOString(), decidedByName: 'Auto-approved (SOM)', decisionNotes: 'Auto-approved - filed by a SOM, no separate review needed.' };
}
// Lotti Knowledge: admin-authored reference content Lotti draws on to answer ANY employee's
// question, distinct from Alignment (also searched by Lotti - see /api/my/loftiq/alignment-
// search below) because some reference material - an internal contact directory, for example -
// isn't something employees are assigned to read and e-sign, just something Lotti should know.
// No due date, no targeting, no quiz, no approval workflow - admin-only to view/manage, but
// searchable by Lotti for everyone.
const LOTTI_KNOWLEDGE_KEY = 'mtdkpi:lotti-knowledge-records';
async function loadLottiKnowledge() { return cloudStore.kvGetJson(LOTTI_KNOWLEDGE_KEY, []); }
async function saveLottiKnowledge(list) { return cloudStore.kvSetJson(LOTTI_KNOWLEDGE_KEY, list); }
// The TSR Playbook SOPs and guides on SharePoint are Lotti's source of truth for process questions. The local proxy
// (lotti-sop-sync.js, which has Microsoft Graph access) re-reads them on a timer and on request and keeps these
// records current - kept apart from the hand-written knowledge above so the sync never touches admin edits.
const LOTTI_SOP_KEY = 'mtdkpi:lotti-sop-records';
const LOTTI_SOP_STATE_KEY = 'mtdkpi:lotti-sop-sync-state';
const LOTTI_SOP_REQUEST_KEY = 'mtdkpi:lotti-sop-sync-request';
// The SOP records are stored in numbered parts (part 1 at the base key, "<key>:2"... after it, "<key>:parts" = how many) because
// the Playbook outgrew a single stored value. Written by lotti-sop-sync.js in the proxy - keep the layout in step with it.
async function loadLottiSopRecords() {
  const first = await cloudStore.kvGetJson(LOTTI_SOP_KEY, []);
  const meta = await cloudStore.kvGetJson(LOTTI_SOP_KEY + ':parts', null);
  const parts = Math.max(1, Number(meta && meta.parts) || 1);
  let all = Array.isArray(first) ? first : [];
  for (let i = 2; i <= parts; i += 1) { const more = await cloudStore.kvGetJson(`${LOTTI_SOP_KEY}:${i}`, []); if (Array.isArray(more)) all = all.concat(more); }
  return all;
}
const LOTTI_CONF_SPACES = ['TS', 'CPKB', 'CIKB', 'EXTRA'];
const LOTTI_CONF_STATE_KEY = 'mtdkpi:lotti-conf-state';
let confIndexCache = { at: 0, entries: [] };
// Confluence pages (kept in step by the local proxy): a small search index per space, then the text of only the few best-matching pages.
async function searchConfluence(query, limit = 3) {
  const now = Date.now();
  if (now - confIndexCache.at > 5 * 60 * 1000) {
    const parts = await Promise.all(LOTTI_CONF_SPACES.map(sp => cloudStore.kvGetJson(`mtdkpi:lotti-conf:index:${sp}`, []).then(list => list.map(e => ({ ...e, sp })))));
    confIndexCache = { at: now, entries: parts.flat() };
  }
  const words = [...new Set(String(query).toLowerCase().split(/\W+/).filter(w => w.length > 2 && !SOP_STOPWORDS.has(w)))];
  if (!words.length || !confIndexCache.entries.length) return [];
  const forms = w => { const f = w.endsWith('s') ? [w, w.slice(0, -1)] : [w, `${w}s`]; if (w.length >= 6) f.push(w.slice(0, 5)); return f; };
  const phrase = words.length > 1 ? words.join(' ') : '';
  // Rare words say more than common ones ("homeowner" vs "team"), so each word is weighted by how few pages mention it.
  const N = confIndexCache.entries.length;
  const idf = Object.fromEntries(words.map(w => {
    const fs = forms(w), df = confIndexCache.entries.reduce((c, e) => c + (fs.some(v => e.t.toLowerCase().includes(v) || ` ${e.k} `.includes(v)) ? 1 : 0), 0);
    return [w, Math.min(2, Math.max(0.3, Math.log2(N / (df + 1)) / 3))];
  }));
  const scored = confIndexCache.entries.map(e => {
    const title = e.t.toLowerCase(), kw = ` ${e.k} `;
    let score = 0, kwHits = 0;
    for (const w of words) { if (forms(w).some(v => title.includes(v))) score += 5 * idf[w]; if (forms(w).some(v => kw.includes(v))) { score += 2 * idf[w]; kwHits += idf[w]; } }
    if (phrase && title.includes(phrase)) score += 6;
    if (score >= 4) { const year = Number(String(e.u).slice(0, 4)) || 2020; score += Math.max(0, year - 2022) * 0.6; } // newer pages first
    return { e, score, kwHits };
  });
  // Candidates: the best by title/keyword score plus the best by how many of the question's words appear in the page's keywords (a page whose title is
  // generic but whose content is about exactly this should still get read).
  const byScore = scored.filter(x => x.score >= 5).sort((a, b) => b.score - a.score).slice(0, Math.max(limit * 3, 9));
  const byCoverage = scored.filter(x => x.kwHits >= 2.5).sort((a, b) => b.kwHits - a.kwHits || b.score - a.score).slice(0, 9);
  const ranked = [...new Map([...byScore, ...byCoverage].map(x => [x.e.i, x])).values()];
  // Second pass: the index only knows titles and a few keywords, so read the best candidates and rank them by what the page actually says.
  const pages = await Promise.all(ranked.map(async x => {
    const hit = confPageCache.get(x.e.i);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.page;
    const page = await cloudStore.kvGetJson(`mtdkpi:lotti-conf:p:${x.e.i}`, null);
    if (page) { confPageCache.set(x.e.i, { at: Date.now(), page }); if (confPageCache.size > 80) confPageCache.delete(confPageCache.keys().next().value); }
    return page;
  }));
  return ranked.map((x, n) => {
    const pg = pages[n];
    if (!pg) return null;
    const body = String(pg.text || '').toLowerCase();
    let bodyScore = 0;
    for (const w of words) { const hits = forms(w).reduce((c, v) => c + (body.split(v).length - 1), 0); if (hits) bodyScore += Math.min(4, 1 + Math.log2(hits)); }
    return { pg, final: x.score * 0.4 + bodyScore * 3 };
  }).filter(Boolean).sort((a, b) => b.final - a.final).slice(0, limit).map(x => x.pg);
}
const confPageCache = new Map();
// Moatable Employee Handbook (loaded with scripts/ingest-handbook.js; the PDF lives only in the cloud store because the repo is public).
let handbookIndexCache = { at: 0, entries: [] };
let handbookPdfCache = { at: 0, buffer: null };
async function searchHandbook(query, limit = 3) {
  const now = Date.now();
  if (now - handbookIndexCache.at > 10 * 60 * 1000) handbookIndexCache = { at: now, entries: await cloudStore.kvGetJson('mtdkpi:handbook:index', []) };
  const words = [...new Set(String(query).toLowerCase().split(/\W+/).filter(w => w.length > 2 && !SOP_STOPWORDS.has(w)))];
  if (!words.length || !handbookIndexCache.entries.length) return [];
  const forms = w => { const f = w.endsWith('s') ? [w, w.slice(0, -1)] : [w, `${w}s`]; if (w.length >= 6) f.push(w.slice(0, 5)); return f; };
  const phrase = words.length > 1 ? words.join(' ') : '';
  const ranked = handbookIndexCache.entries.map(e => {
    const title = e.t.toLowerCase(), kw = ` ${e.k} `;
    let score = 0;
    for (const w of words) { if (forms(w).some(v => title.includes(v))) score += 5; if (forms(w).some(v => kw.includes(v))) score += 2; }
    if (phrase && title.includes(phrase)) score += 6;
    return { e, score };
  }).filter(x => x.score >= 5).sort((a, b) => b.score - a.score).slice(0, limit);
  const sections = await Promise.all(ranked.map(x => cloudStore.kvGetJson(`mtdkpi:handbook:s:${x.e.i}`, null)));
  return sections.filter(Boolean);
}
// HR memos / policies from the Moatable Philippines and PH Announcement SharePoint sites (kept in step by the local proxy: lotti-hrdocs-sync.js).
let hrDocsIndexCache = { at: 0, entries: [] };
async function searchHrDocs(query, limit = 3) {
  const now = Date.now();
  if (now - hrDocsIndexCache.at > 5 * 60 * 1000) hrDocsIndexCache = { at: now, entries: await cloudStore.kvGetJson('mtdkpi:lotti-hrdocs:index', []) };
  const words = [...new Set(String(query).toLowerCase().split(/\W+/).filter(w => w.length > 2 && !SOP_STOPWORDS.has(w)))];
  if (!words.length || !hrDocsIndexCache.entries.length) return [];
  const forms = w => { const f = w.endsWith('s') ? [w, w.slice(0, -1)] : [w, `${w}s`]; if (w.length >= 6) f.push(w.slice(0, 5)); return f; };
  const phrase = words.length > 1 ? words.join(' ') : '';
  const ranked = hrDocsIndexCache.entries.map(e => {
    const title = e.t.toLowerCase(), kw = ` ${e.k} `;
    let score = 0;
    for (const w of words) { if (forms(w).some(v => title.includes(v))) score += 5; if (forms(w).some(v => kw.includes(v))) score += 2; }
    if (phrase && title.includes(phrase)) score += 6;
    if (score >= 4) score += Math.max(0, (Number(String(e.u).slice(0, 4)) || 2020) - 2023) * 0.8; // newer memos first
    return { e, score };
  }).filter(x => x.score >= 5).sort((a, b) => b.score - a.score).slice(0, limit);
  const chunks = await Promise.all(ranked.map(x => cloudStore.kvGetJson(`mtdkpi:lotti-hrdocs:c:${x.e.i}`, null)));
  return chunks.filter(Boolean);
}
// Jira AM tickets (redacted index kept by the local proxy: lotti-jira-sync.js). Search the index, then read only the few matching pages.
let jiraIndexCache = { at: 0, entries: [] };
let jiraIndexLoading = null;
// The index is a few MB, so it is loaded in the background and refreshed while the old copy keeps serving: a question never waits on it
// (right after a restart the first question or two simply go without Jira examples).
function refreshJiraIndex() {
  if (jiraIndexLoading) return jiraIndexLoading;
  jiraIndexLoading = (async () => {
    const shards = [];
    for (let n = 0; n < 12; n += 1) { const sh = await cloudStore.kvGetJson(`mtdkpi:lotti-jira:idx:${n}`, null); if (!sh) break; shards.push(...sh); }
    jiraIndexCache = { at: Date.now(), entries: shards };
  })().catch(() => {}).finally(() => { jiraIndexLoading = null; });
  return jiraIndexLoading;
}
setTimeout(() => refreshJiraIndex(), 8000); // warm it shortly after the server starts
async function searchJiraAm(query, limit = 3) {
  if (Date.now() - jiraIndexCache.at > 10 * 60 * 1000) refreshJiraIndex();
  if (!jiraIndexCache.entries.length) return [];
  const picked = [];
  // A ticket id in the question (AM-123456) is looked up directly.
  for (const m of String(query).matchAll(/\bAM-(\d{3,7})\b/gi)) { const e = jiraIndexCache.entries.find(x => x.i.toUpperCase() === `AM-${m[1]}`); if (e) picked.push(e); }
  const words = [...new Set(String(query).toLowerCase().split(/\W+/).filter(w => w.length > 2 && !SOP_STOPWORDS.has(w)))];
  if (words.length) {
    const forms = w => { const f = w.endsWith('s') ? [w, w.slice(0, -1)] : [w, `${w}s`]; if (w.length >= 6) f.push(w.slice(0, 5)); return f; };
    const phrase = words.length > 1 ? words.join(' ') : '';
    const ranked = jiraIndexCache.entries.map(e => {
      const title = e.t.toLowerCase(), kw = ` ${e.k} `;
      let score = 0, hit = 0;
      for (const w of words) { const t = forms(w).some(v => title.includes(v)), k = forms(w).some(v => kw.includes(v)); if (t) score += 5; if (k) score += 2; if (t || k) hit += 1; }
      if (phrase && title.includes(phrase)) score += 6;
      if (words.length >= 3 && hit < 2) score = 0; // a long question needs at least two of its words to line up
      return { e, score };
    }).filter(x => x.score >= 7).sort((a, b) => b.score - a.score || String(b.e.u).localeCompare(String(a.e.u))).slice(0, limit);
    ranked.forEach(x => { if (!picked.includes(x.e)) picked.push(x.e); });
  }
  const top = picked.slice(0, limit + 1);
  const pages = new Map();
  await Promise.all([...new Set(top.map(e => e.p))].map(async p => pages.set(p, await cloudStore.kvGetJson(`mtdkpi:lotti-jira:p:${p}`, { tickets: {} }))));
  return top.map(e => pages.get(e.p)?.tickets?.[e.i]).filter(Boolean);
}
async function loadHandbookPdf() {
  if (handbookPdfCache.buffer && Date.now() - handbookPdfCache.at < 30 * 60 * 1000) return handbookPdfCache.buffer;
  const meta = await cloudStore.kvGetJson('mtdkpi:handbook:meta', null);
  if (!meta) return null;
  const parts = await Promise.all(Array.from({ length: meta.chunks }, (_, c) => cloudStore.kvGetJson(`mtdkpi:handbook:pdf:${c}`, null)));
  if (parts.some(p => !p)) return null;
  handbookPdfCache = { at: Date.now(), buffer: Buffer.from(parts.map(p => p.data).join(''), 'base64') };
  return handbookPdfCache.buffer;
}
const LOTTI_ANNOUNCEMENT_KEY = 'mtdkpi:lotti-announcement-records';
async function loadLottiAnnouncements() { return cloudStore.kvGetJson(LOTTI_ANNOUNCEMENT_KEY, []); }
const SOP_STOPWORDS = new Set(['the', 'and', 'for', 'how', 'can', 'what', 'when', 'where', 'who', 'why', 'does', 'did', 'was', 'are', 'you', 'your', 'our', 'with', 'this', 'that', 'from', 'have', 'has', 'not', 'but', 'any', 'about', 'should', 'would', 'could', 'please', 'need', 'want', 'wants', 'client', 'customer', 'process', 'steps', 'step', 'handle', 'handling', 'tell', 'does', 'into', 'there', 'their', 'they', 'them', 'then', 'than', 'its', 'also', 'just', 'like', 'get', 'got', 'make', 'know', 'lotti']);
['ang', 'ung', 'yung', 'mga', 'nang', 'kung', 'pwede', 'paano', 'ano', 'ito', 'iyon', 'para', 'may', 'wala', 'lang', 'din', 'rin', 'ako', 'siya', 'namin', 'natin', 'nila', 'ang', 'sana', 'kasi', 'naman', 'ba', 'po', 'opo', 'ngayon', 'doon', 'dito', 'tapos', 'pero', 'kahit', 'kapag', 'pag'].forEach(w => SOP_STOPWORDS.add(w));
['process', 'processing', 'request', 'requests', 'handle', 'handling', 'procedure', 'steps', 'client', 'clients', 'customer', 'customers'].forEach(w => SOP_STOPWORDS.add(w)); // so the topic words (cancellation, domain, card...) decide which documents match, not generic ones
// Ranks SOP sections for a question: matches in the SOP's name/heading count most, then the section text; common
// filler words are ignored so "how do I handle a cancellation" finds cancellation SOPs, not every long document.
function searchSopRecords(query, records, limit = 4) {
  const words = [...new Set(String(query).toLowerCase().split(/\W+/).filter(w => w.length > 2 && !SOP_STOPWORDS.has(w)))];
  if (!words.length) return [];
  // plural/singular, plus a 5-letter stem for longer words so "verify" also finds "verification"
  const forms = w => { const f = w.endsWith('s') ? [w, w.slice(0, -1)] : [w, `${w}s`]; if (w.length >= 6) f.push(w.slice(0, 5)); return f; };
  const phrase = words.length > 1 ? words.join(' ') : '';
  // Rarer words say more about what is being asked: "upgrade" in a question should count for more than "transfer" or "user",
  // which appear across dozens of SOPs. Each word is weighted by how few sections contain it (0.5x common, up to 1.5x rare).
  const texts = records.map(r => `${r.title || ''} ${r.source?.doc || ''} ${r.bodyText || ''}`.toLowerCase());
  const weight = Object.fromEntries(words.map(w => { const df = texts.filter(t => forms(w).some(v => t.includes(v))).length; return [w, Math.min(1.5, Math.max(0.5, Math.log((records.length + 1) / (df + 1)) / 2.5))]; }));
  return records.map(r => {
    const title = `${r.title || ''} ${r.source?.doc || ''}`.toLowerCase(), body = String(r.bodyText || '').toLowerCase();
    let score = 0;
    for (const w of words) {
      if (forms(w).some(v => title.includes(v))) score += 5 * weight[w];
      const hits = forms(w).reduce((n, v) => n + (body.split(v).length - 1), 0);
      if (hits) score += Math.min(4, 1 + Math.log2(hits)) * weight[w];
    }
    if (phrase && (title.includes(phrase) || body.includes(phrase))) score += 6;
    return { r, score };
  }).filter(x => x.score >= 3).sort((a, b) => b.score - a.score).filter(perDoc()).slice(0, limit).map(x => x.r);
  // At most two sections from any one SOP, so one document that shares a common word ("transfer", "user") cannot crowd out
  // another SOP that answers part of the question (for example the email/chat path in a different SOP).
  function perDoc() { const seen = new Map(); return x => { const k = x.r.source?.docKey || x.r.id; const n = (seen.get(k) || 0) + 1; seen.set(k, n); return n <= 2; }; }
}
// Operational Notes: leadership-only log of anything that affected productivity or KPI
// performance (completion rate, CSAT especially) - outages, policy changes, staffing gaps,
// leadership actions - so a dip or spike has a documented reason instead of just a bare number
// showing up later in a review with nobody remembering why.
const OPERATIONAL_NOTES_KEY = 'mtdkpi:operational-notes';
const OPERATIONAL_NOTE_CATEGORY_GROUPS = [
  { group: 'System / Technical', options: [
    { value: 'SYSTEM_OUTAGE', label: 'System Outage' },
    { value: 'TOOL_BUG', label: 'Tool Bug' },
    { value: 'INTEGRATION_FAILURE', label: 'Integration Failure' }
  ] },
  { group: 'Staffing', options: [
    { value: 'COVERAGE_GAP', label: 'Coverage Gap' },
    { value: 'NEW_HIRE_RAMP_UP', label: 'New Hire Ramp-Up' },
    { value: 'SCHEDULE_DISRUPTION', label: 'Schedule/Adherence Disruption' }
  ] },
  { group: 'Process / Policy', options: [
    { value: 'POLICY_CHANGE', label: 'Policy or SOP Change' },
    { value: 'COMPLIANCE_REQUIREMENT', label: 'Compliance Requirement' },
    { value: 'ESCALATION_PROCESS_CHANGE', label: 'Escalation Process Change' }
  ] },
  { group: 'Product / Business', options: [
    { value: 'PRODUCT_OUTAGE', label: 'Product Outage/Bug' },
    { value: 'FEATURE_RELEASE', label: 'Feature Release' },
    { value: 'BILLING_PRICING_CHANGE', label: 'Billing/Pricing Change' },
    { value: 'MARKETING_CAMPAIGN', label: 'Marketing Campaign' }
  ] },
  { group: 'External', options: [
    { value: 'VENDOR_MLS_OUTAGE', label: 'Vendor/MLS Outage' },
    { value: 'WEATHER_EVENT', label: 'Weather Event' },
    { value: 'REGULATORY_CHANGE', label: 'Regulatory Change' }
  ] },
  { group: 'People / Leadership', options: [
    { value: 'LEADERSHIP_ACTION', label: 'Leadership Action' },
    { value: 'ACTION_PLAN', label: 'Action Plan / PIP' },
    { value: 'RECOGNITION_EVENT', label: 'Recognition/Incentive Event' }
  ] },
  { group: 'Data Integrity', options: [
    { value: 'KPI_CALCULATION_CORRECTION', label: 'KPI Calculation/Backfill Correction' }
  ] }
];
const OPERATIONAL_NOTE_CATEGORY_VALUES = new Set(OPERATIONAL_NOTE_CATEGORY_GROUPS.flatMap(g => g.options.map(o => o.value)));
const OPERATIONAL_NOTE_KPI_VALUES = new Set(['COMPLETION_RATE', 'CSAT', 'PRODUCTIVITY', 'ATTENDANCE', 'OTHER']);
const OPERATIONAL_NOTE_SCOPE_VALUES = new Set(['COMPANY', 'SITE', 'TEAM', 'INDIVIDUAL']);
const OPERATIONAL_NOTE_IMPACT_VALUES = new Set(['NEGATIVE', 'POSITIVE', 'NEUTRAL']);
const OPERATIONAL_NOTE_STATUS_VALUES = new Set(['ONGOING', 'MONITORING', 'RESOLVED']);
async function loadOperationalNotes() { return cloudStore.kvGetJson(OPERATIONAL_NOTES_KEY, []); }
async function saveOperationalNotes(list) { return cloudStore.kvSetJson(OPERATIONAL_NOTES_KEY, list); }
// Learning Library: admin-curated list of narrated training videos (distinct from the
// TRAINING_* new-hire onboarding/scoring system above - this is ongoing-education content any
// employee can watch, not something a Training Manager assigns to a trainee). Each item is
// hosted externally (unlisted YouTube) since a 70-100MB narrated video has no business being
// read into Node memory on every request the way STATIC_SHARED_BINARY assets are - see
// sendBinary() below. Completion is self-reported (LEARNING_PROGRESS_KEY), one record per
// employee+material, same "the thing" vs "the per-user action on it" split QA Scorecard and
// Coaching use for their own acknowledgment/publish flows.
const LEARNING_MATERIALS_KEY = 'mtdkpi:learning-materials';
const LEARNING_PROGRESS_KEY = 'mtdkpi:learning-progress';
const DEFAULT_LEARNING_MATERIALS = [
  {
    id: 'zendesk-essentials-sop',
    title: 'Zendesk Essentials & Support SOP',
    description: 'How to navigate Zendesk day to day - views, tickets, replies, macros - plus the SOPs behind ticket status, SLAs, merging, escalations, and more.',
    category: 'Zendesk',
    durationLabel: '~11 min',
    videoUrl: 'https://youtu.be/dzc0jSmZb6o',
    thumbnailUrl: '/shared/img/learning-thumb-zendesk-sop.png',
    section: 'onboarding',
    createdAt: '2026-09-17T00:00:00.000Z'
  },
  {
    id: 'intro-to-lofty',
    title: 'Introduction to Lofty',
    description: "What Lofty does, who it serves, its history from Chime, and how your role connects to the customer's experience.",
    category: 'Company',
    durationLabel: '~7 min',
    videoUrl: 'https://youtu.be/bIjEa2kbWzE',
    thumbnailUrl: '/shared/img/learning-thumb-intro-lofty.png',
    section: 'onboarding',
    createdAt: '2026-09-17T00:00:00.000Z'
  },
  {
    id: 'jira-training-sop',
    title: 'Jira Training & SOP: AM Ticket Management',
    description: 'How to create, route, prioritize, and follow up on Jira escalations the right way - Work Type routing, the AM ticket matrix, and keeping every Jira linked back to Zendesk.',
    category: 'Jira',
    durationLabel: '~12 min',
    videoUrl: 'https://youtu.be/SHmGDtzE2Jw',
    thumbnailUrl: '/shared/img/learning-thumb-jira-training.png',
    section: 'onboarding',
    createdAt: '2026-09-17T00:00:00.000Z'
  }
];
const LEARNING_MATERIAL_SECTIONS = new Set(['onboarding', 'training']);
async function loadLearningMaterials() { return cloudStore.kvGetJson(LEARNING_MATERIALS_KEY, DEFAULT_LEARNING_MATERIALS); }
async function saveLearningMaterials(list) { return cloudStore.kvSetJson(LEARNING_MATERIALS_KEY, list); }
async function loadLearningProgress() { return cloudStore.kvGetJson(LEARNING_PROGRESS_KEY, { version: 1, records: [] }); }
async function saveLearningProgress(data) { data.lastUpdated = new Date().toISOString(); return cloudStore.kvSetJson(LEARNING_PROGRESS_KEY, data); }
// Snapshot of the employee's standing at the moment a coaching record is created - frozen
// at creation time (never recomputed later), so the record stays an honest account of what
// was true when the conversation happened, same principle as a PTO request's approvedDates.
// Human-readable label per KPI metric key, scoped by kpiType since the same key means
// different things across engines (e.g. Senior TSR's "bonus" is call-volume based, not
// email/chat like Voice's). Falls back to a title-cased key for any kpiType/key this
// map doesn't know about, so an unrecognized metric still renders instead of vanishing.
const KPI_METRIC_LABELS = {
  'Voice Jr TSR': { csat: 'CSAT', calls: 'Calls per Day', lcr: 'Long Call Rate', bonus: 'Email/Chat Bonus' },
  'Voice Sr TSR': { csat: 'CSAT', calls: 'Calls per Day', lcr: 'Long Call Rate', bonus: 'Email/Chat Bonus' },
  'Non-Voice Jr TSR': { csat: 'CSAT', tickets: 'Tickets Solved', frt: 'First Response Time', bonus: 'Call Bonus' },
  'Non-Voice Sr TSR': { csat: 'CSAT', tickets: 'Tickets Solved', frt: 'First Response Time', bonus: 'Call Bonus' },
  'Senior TSR': { csat: 'CSAT (informational)', lcr: 'Long Call Rate (informational)', team: 'Team Average Base KPI', tickets: 'Tickets Updated', bonus: 'Call Volume Bonus' }
};
const KPI_METRIC_KEYS = ['csat', 'calls', 'lcr', 'bonus', 'tickets', 'frt', 'team'];
function metricValueText(m) {
  if (Number.isFinite(m.rate)) return `${Math.round(m.rate * 10) / 10}%`;
  if (Number.isFinite(m.average)) return `${Math.round(m.average * 10) / 10}%`;
  if (Number.isFinite(m.averageMinutes)) return `${Math.round(m.averageMinutes)} min avg`;
  if (Number.isFinite(m.dailyAverage)) return `${Math.round(m.dailyAverage * 10) / 10}/day`;
  if (Number.isFinite(m.solved)) return `${m.solved} solved`;
  if (Number.isFinite(m.unique)) return `${m.unique} updated`;
  if (Number.isFinite(m.accepted)) return `${m.accepted} calls`;
  return m.formula || '—';
}
function summarizeKpiMetrics(kpiRow) {
  if (!kpiRow) return [];
  const labels = KPI_METRIC_LABELS[kpiRow.kpiType] || {};
  return KPI_METRIC_KEYS.filter(k => kpiRow[k] && typeof kpiRow[k] === 'object').map(k => {
    const m = kpiRow[k];
    return {
      key: k,
      label: labels[k] || (k.charAt(0).toUpperCase() + k.slice(1)),
      value: metricValueText(m),
      formula: m.formula || '',
      points: Number.isFinite(m.points) ? m.points : (Number.isFinite(m.bonus) ? m.bonus : null),
      status: m.status || ''
    };
  });
}
async function buildCoachingStandingSnapshot(email, options = {}) {
  const [kpiResults, attendance] = await Promise.all([loadKpiResultsSnapshot(), loadAttendanceSnapshot()]);
  const periods = kpiResults.periods || {};
  const hasRow = period => (periods[period] || []).some(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
  // options.month (YYYY-MM) pins the pick to that month's final (latest non-future) period - used by
  // the Weekly Performance Report for weeks that straddle two months, where the newer month is
  // too early to carry a real score. Falls back to the normal "latest period" if the rep has no
  // row in that month (e.g. joined after it).
  const pinnedPeriod = options.month
    ? Object.keys(periods).filter(k => k.startsWith(`${options.month}|`) && (k.split('|')[1] || '') <= todayEasternDate()).sort((a, b) => b.localeCompare(a)).find(hasRow)
    : '';
  const latestPeriod = pinnedPeriod || Object.keys(periods).sort((a, b) => b.localeCompare(a)).find(hasRow) || '';
  const kpiRow = latestPeriod ? (periods[latestPeriod] || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === email) : null;
  const today = todayEasternDate();
  const last30 = ptoLogic.dateRange(shiftDate(today, -30), today);
  const counts = {};
  const lateOccurrences = [];
  const slOccurrences = [];
  for (const date of last30) {
    const code = ptoLogic.attendanceCodeOnDate(attendance, email, date);
    if (!code || code === 'ONSITE' || code === 'WFH' || code === 'RD') continue;
    counts[code] = (counts[code] || 0) + 1;
    if (code === 'LATE') {
      lateOccurrences.push({ date, minutesLate: ptoLogic.attendanceMinutesLateOnDate(attendance, email, date), reason: ptoLogic.attendanceReasonOnDate(attendance, email, date) || '' });
    } else if (code === 'SL' || code === 'SL-HD') {
      slOccurrences.push({ date, code, reason: ptoLogic.attendanceReasonOnDate(attendance, email, date) || '' });
    }
  }
  return {
    kpiPeriod: latestPeriod || null,
    kpiType: kpiRow?.kpiType || null,
    finalKpi: kpiRow?.finalKpi ?? null,
    baseKpi: kpiRow?.baseKpi ?? null,
    performanceStatus: kpiRow?.performanceStatus || 'Not Rated',
    metrics: summarizeKpiMetrics(kpiRow),
    last30DayAttendanceCounts: counts,
    last30DayLateOccurrences: lateOccurrences,
    last30DaySlOccurrences: slOccurrences,
    snapshotTakenAt: new Date().toISOString()
  };
}
function todayEasternDate() { const p = easternDateParts(new Date()); return `${p.year}-${p.month}-${p.day}`; }
// A "month|endDate" period key can end up dated in the future if a local admin's auto-refresh
// job was left pointed at a fixed calendar date (e.g. month-end) instead of tracking "today" -
// Zendesk just returns whatever's happened by request time under that mislabeled future key.
// Naively picking "latest" by string-sorting keys then makes that phantom key win over the
// real current period, silently serving stale/partial data under the wrong label as the
// default view (confirmed live for both Site KPI's Daily EOD Report and KPI results). Periods
// are filtered to real (non-future) ones wherever "the current period" is selected, including
// the selectable list itself - a period for a date that hasn't happened has nothing legitimate
// to show.
function currentPeriodKeys(periodKeys, today = todayEasternDate()) {
  return periodKeys.filter(key => (key.split('|')[1] || key) <= today);
}
function shiftDate(dateStr, deltaDays) { const [y, m, d] = dateStr.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1, d)); dt.setUTCDate(dt.getUTCDate() + deltaDays); return dt.toISOString().slice(0, 10); }
function shiftMonths(dateStr, deltaMonths) { const [y, m, d] = dateStr.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1 + deltaMonths, d)); return dt.toISOString().slice(0, 10); }

// --- Disciplinary Records (team lead files an Incident Report, HR decides the sanction,
// rep acknowledges) - mirrors the Coaching storage helpers above (direct shared KV, no
// snapshot/queue indirection). Distinct from Coaching per the handbook's own distinction:
// "coaching...is not deemed as a sanction." Based on Moatable's Code of Conduct and
// Discipline (progressive sanction ladder + prescriptive/cleansing period).
const DISCIPLINARY_KEY = 'mtdkpi:violations';
const DISCIPLINARY_AUDIT_KEY = 'mtdkpi:violation-audit';
const DISCIPLINARY_CATEGORIES = [
  'Attendance, Punctuality & Working Hours',
  'Office Attire',
  'Company Property, Information & Premises',
  'Accurate Reporting of Information',
  'Conflict of Interest',
  'General Behavior',
  "Manager's Accountability",
  'Client-Facing / Transactional Conduct',
  'Zero Tolerance'
];
const DISCIPLINE_TIERS = ['Misdemeanor', 'MinorOffense', 'MajorOffense', 'GraveOffense', 'Terminable'];
const DISCIPLINE_TIER_LABELS = { Misdemeanor: 'Misdemeanor', MinorOffense: 'Minor Offense', MajorOffense: 'Major Offense', GraveOffense: 'Grave Offense', Terminable: 'Terminable Offense' };
// Progressive ladder by instance count at that tier - matches the handbook's table
// exactly. A 6th+ instance of a tier whose ladder tops out sooner (e.g. Grave Offense's
// 2-rung ladder) stays at the ladder's last rung (Termination), it does not go out of
// bounds.
const DISCIPLINE_LADDER = {
  Misdemeanor: ['Coaching', 'Verbal Warning', 'Written Warning', 'Final Warning', 'Termination'],
  MinorOffense: ['Verbal Warning', 'Written Warning', 'Final Warning', 'Termination'],
  MajorOffense: ['Written Warning', 'Final Warning', 'Termination'],
  GraveOffense: ['Final Warning', 'Termination'],
  Terminable: ['Termination']
};
// Prescriptive/cleansing period in months per tier - null means it never cleanses
// (Terminable offenses carry no prescription period per the handbook).
const DISCIPLINE_CLEANSING_MONTHS = { Misdemeanor: 6, MinorOffense: 9, MajorOffense: 12, GraveOffense: 12, Terminable: null };
// Two-stage decision authority for disciplinary cases, distinct from PTO's single final
// approver: Charlotte (Senior Ops Manager) does the preliminary review after a team lead
// files, then Janet (HR) gives the actual final decision before it's shared with the
// employee.
const PRE_DISCIPLINARY_APPROVER_EMAILS = new Set(['charlotte@lofty.com', 'jason@lofty.com', 'feifei.lei@lofty.com', 'jingjing.li@lofty.com']);
const FINAL_DISCIPLINARY_APPROVER_EMAIL = 'janet.memoracion@moatable.com';
// The Senior Operations Manager (Cha) can also make the final decision on a disciplinary case, in addition to HR.
const FINAL_DISCIPLINARY_APPROVER_EMAILS = new Set([FINAL_DISCIPLINARY_APPROVER_EMAIL, 'charlotte@lofty.com']);
// The portal admin (Mac) can also pre-review and make the final decision on disciplinary cases. This does NOT change
// his portal role - he stays a normal team-lead account, unlike the oversight-only SOM/HR role views.
const DISCIPLINARY_ADMIN_APPROVER_EMAILS = new Set(['mac@lofty.com']);
// Reviews every bad CSAT ticket company-wide (not just her own team) for validity, and is the
// final approver on rep-filed CSAT disputes - a QA function distinct from the disciplinary
// HR/SOM chain above, so it gets its own role rather than overloading either of those.
const DSAT_REVIEWER_EMAIL = 'sunshine.simon@lofty.com';
// Training Manager: onboards new hires, tracks their training performance, and decides
// whether to endorse each one into a real production role/team - see the /api/training/*
// routes below. A trainee's teamLeadEmail is set to her during training, which is what
// naturally gives her Coaching/Disciplinary/Alignment/Team Attendance access to them too -
// those all already gate on "is this person's teamLeadEmail me," no new logic needed there.
const TRAINING_MANAGER_EMAILS = new Set(['priscilla@lofty.com', 'jean@lofty.com']);
// Drives which tabs pto-public.html shows a signed-in user - most accounts are a normal
// rep/team-lead ('REP', the default), but a couple of identities hold a narrower,
// oversight-only role instead of day-to-day queue work, so their portal view is curated
// down to just what that role actually uses.
function portalRoleFor(email) {
  const clean = ptoLogic.cleanEmail(email);
  if (clean === FINAL_DISCIPLINARY_APPROVER_EMAIL) return 'HR';
  if (PRE_DISCIPLINARY_APPROVER_EMAILS.has(clean)) return 'SOM';
  if (clean === DSAT_REVIEWER_EMAIL) return 'BQA';
  if (TRAINING_MANAGER_EMAILS.has(clean)) return 'TRAINING';
  return 'REP';
}
// Portal access: every ACTIVE person on the Support roster (all teams) plus the leadership and role holders named
// above. It was limited to Mac's own team plus leadership for a while and reopened to all
// Lofty TSRs on 2026-10-25. Anyone NOT on the roster is still sent to the Workbench link instead of the portal. Set PORTAL_OPEN_ACCESS=1 on the host to reopen the portal to everyone without a deploy.
const WORKBENCH_URL = 'https://tsr.lofty.com/bench/web/';
const PORTAL_OPEN_ACCESS = ['1', 'true', 'yes'].includes(String(process.env.PORTAL_OPEN_ACCESS || '').toLowerCase());
const PORTAL_ACCESS_DENIALS_KEY = 'mtdkpi:portal-access-denials';
let lastGoodAccess = null; // { at, byEmail: Map(email -> reason) } from the last roster read that had real data
function buildPortalAccess(records) {
  const active = (records || []).filter(x => x.active !== false);
  const byEmail = new Map();
  const leaders = new Set(active.map(x => ptoLogic.cleanEmail(x.teamLeadEmail)).filter(Boolean));
  for (const x of active) {
    const e = ptoLogic.cleanEmail(x.employeeEmail), lead = ptoLogic.cleanEmail(x.teamLeadEmail);
    if (!e) continue;
    if (leaders.has(e)) byEmail.set(e, 'leadership (leads a team)');
    else if (ADMIN_EMAILS.has(lead)) byEmail.set(e, "Mac's team");
    else if (lead === 'charlotte@lofty.com') byEmail.set(e, 'leadership group under the Operations Manager');
    else byEmail.set(e, 'active member of the Lofty Support roster'); // reopened to every active TSR on the roster (2026-10-25)
  }
  return byEmail;
}
async function portalAccessDecision(email) {
  if (PORTAL_OPEN_ACCESS) return { allowed: true, reason: 'portal is open to everyone' };
  const clean = ptoLogic.cleanEmail(email);
  if (!clean) return { allowed: false, reason: 'no email' };
  if (ADMIN_EMAILS.has(clean) || VIEW_AS_ALLOWED_EMAILS.has(clean) || PRE_DISCIPLINARY_APPROVER_EMAILS.has(clean)
    || clean === FINAL_DISCIPLINARY_APPROVER_EMAIL || clean === DSAT_REVIEWER_EMAIL || TRAINING_MANAGER_EMAILS.has(clean)) return { allowed: true, reason: 'portal role holder' };
  // The roster comes from the shared store. If a read comes back empty or fails (a hiccup must never lock the whole team
  // out), re-read once without the cache and otherwise fall back to the last roster that had real data.
  let records = [];
  try { records = (await loadRosterSnapshot()).records || []; } catch (_) { records = []; }
  if (records.length < 5) {
    snapshotCache.delete('mtdkpi:snapshot:roster');
    try { records = (await loadRosterSnapshot()).records || []; } catch (_) { records = []; }
  }
  if (records.length >= 5) lastGoodAccess = { at: Date.now(), byEmail: buildPortalAccess(records) };
  if (!lastGoodAccess) return { allowed: false, reason: 'roster unavailable' };
  const reason = lastGoodAccess.byEmail.get(clean);
  return reason ? { allowed: true, reason } : { allowed: false, reason: 'not on the roster under Mac or leadership' };
}
async function portalAccessAllowed(email, where = 'login') {
  const d = await portalAccessDecision(email);
  if (!d.allowed) {
    // Keep a short log of who was turned away, so a "my team cannot get in" report can be checked, not guessed at.
    (async () => {
      try {
        const log = await cloudStore.kvGetJson(PORTAL_ACCESS_DENIALS_KEY, []);
        const clean = ptoLogic.cleanEmail(email);
        if (log[0] && log[0].email === clean && Date.now() - Date.parse(log[0].at) < 60000) return;
        log.unshift({ email: clean, at: new Date().toISOString(), where, reason: d.reason });
        await cloudStore.kvSetJson(PORTAL_ACCESS_DENIALS_KEY, log.slice(0, 100));
      } catch (_) { /* logging must never block sign-in */ }
    })();
  }
  return d.allowed;
}
function workbenchOnlyResponse(res) {
  return json(res, 403, { ok: false, workbenchOnly: true, workbenchUrl: WORKBENCH_URL, error: 'The Support Portal is not open to your team yet. Please use the Workbench instead.' });
}
// Per-person beta feature flags (e.g. 'wfe' for the Guides troubleshooting-tree beta) live
// directly on the roster record (betaFeatures: string[]), toggled via Roster Management -
// unlike the role gates above, this needs to be flippable per-person without a code deploy.
async function betaFeaturesFor(email) {
  const roster = await loadRosterSnapshot();
  const me = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === ptoLogic.cleanEmail(email));
  return me?.betaFeatures || [];
}
// Delivered in the login/session payload so the client already has it before the Dashboard's
// first render - without this, the greeting briefly shows the legal first name (from the login
// response's plain employeeName) and only flips to the nickname once /api/my/profile finishes
// loading a few seconds later, a visible flash-of-wrong-name confirmed live.
async function nicknameFor(email) {
  const roster = await loadRosterSnapshot();
  const me = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === ptoLogic.cleanEmail(email));
  return (me?.nickname || '').trim();
}
// Ticket Audit is restricted to Mac (the full team view) and, separately, each of his own
// direct reports (their own tickets only) - not rolled out to every team lead the way the
// other TL tabs are. ticketAuditAccess() below is the single place both the tab-visibility
// flag and all three routes derive "who can see what" from, so there's one rule, not several.
// View-only exception: Helsing Fan (Wuhan engineering lead, Workbench) can read Mac's team list
// to reconcile Workbench's open-ticket count with this one. He sees the list only - no Suggest
// Resolution (that queues Zendesk/Jira/AI lookups) and no other admin access.
const TICKET_AUDIT_VIEWER_EMAILS = new Set(['zequan.fan@lofty.com']);
async function canUseTicketAudit(email) {
  const clean = ptoLogic.cleanEmail(email);
  if (ADMIN_EMAILS.has(clean) || TICKET_AUDIT_VIEWER_EMAILS.has(clean)) return true;
  const roster = await loadRosterSnapshot();
  const me = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === clean);
  return Boolean(me) && ADMIN_EMAILS.has(ptoLogic.cleanEmail(me.teamLeadEmail));
}
function ticketAuditAccess(identity, roster, session) {
  if (TICKET_AUDIT_VIEWER_EMAILS.has(identity)) {
    const memberEmails = new Set(scopedTeamMembers(roster, 'mac@lofty.com', session, '', false).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
    return { allowed: memberEmails.size > 0, ownedEmails: memberEmails, isTeamView: true, readOnly: true };
  }
  if (ADMIN_EMAILS.has(identity)) {
    const memberEmails = new Set(scopedTeamMembers(roster, identity, session, session.employeeName).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
    return { allowed: memberEmails.size > 0, ownedEmails: memberEmails, isTeamView: true };
  }
  const self = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity);
  const allowed = Boolean(self) && ADMIN_EMAILS.has(ptoLogic.cleanEmail(self.teamLeadEmail));
  return { allowed, ownedEmails: allowed ? new Set([identity]) : new Set(), isTeamView: false };
}
// QA Scorecard reviewer access - generalizes the single-email DSAT_REVIEWER_EMAIL pattern into
// a Set, since more than one person may score tickets against this rubric. Mac (ADMIN_EMAILS)
// and the existing BQA role (DSAT_REVIEWER_EMAIL, via portalRoleFor) always qualify too, so the
// same reviewer doing DSAT triage can also use this without a second grant.
const QA_SCORECARD_REVIEWER_EMAILS = new Set(['mac@lofty.com']);
// session is optional (the fresh-login response has no view-as concept yet, viewAsRole always
// starts at '') - passed wherever available (the /api/auth/session response, every route below)
// so a non-reviewer previewing as BQA gets real reviewer data back, same widen-only symmetry
// DSAT Review's own gate already relies on (effectiveViewAsRole never narrows real access).
function canUseQaScorecard(email, session) {
  const clean = ptoLogic.cleanEmail(email);
  if (ADMIN_EMAILS.has(clean) || portalRoleFor(clean) === 'BQA' || QA_SCORECARD_REVIEWER_EMAILS.has(clean)) return true;
  return session ? effectiveViewAsRole(clean, session) === 'BQA' : false;
}
// Daily EOD report - Mac only. Deliberately NOT widened to admins or view-as: the report pulls
// site-wide productivity, attendance and leadership data, and is generated on request from the
// local proxy, so access stays on this one named account.
const EOD_REPORT_EMAILS = new Set(['mac@lofty.com']);
function canUseEodReport(email) { return EOD_REPORT_EMAILS.has(ptoLogic.cleanEmail(email)); }
const EOD_REPORT_REQUEST_KEY = 'mtdkpi:eod-report-request';
const EOD_REPORT_RESULT_PREFIX = 'mtdkpi:eod-report:';
// Spiff Programs is open to every rep (unlike Ticket Audit), but a Team Lead should see their
// own reports' entries too - not just their own - and SOM sees everyone company-wide, same
// "sees it all" scope isCompanyWideOverseer() already gives her for Team Attendance/Roster/KPI.
// A plain rep with no reports just gets themselves. `null` ownedEmails means "no filter, show
// every record" - distinct from an empty Set, which would hide everything.
function upsellReferralsAccess(identity, roster, session) {
  if (isCompanyWideOverseer(identity, session)) return { ownedEmails: null, isTeamView: true };
  const teamEmails = scopedTeamMembers(roster, identity, session, session.employeeName).map(x => ptoLogic.cleanEmail(x.employeeEmail));
  return { ownedEmails: new Set([identity, ...teamEmails]), isTeamView: teamEmails.length > 0 };
}
// The platform's own creator/admin can't otherwise see the QA/SOM/HR/TRAINING tabs - those
// are each tied to one specific person's email, and Mac isn't any of them (he already gets
// real Team Lead access on his own account since other active employees genuinely report to
// him - no preview needed there). "View As" is READ-ONLY: it only widens what a GET request
// returns, stored per-session via /api/my/view-as. Every write/decide endpoint below keeps
// checking portalRoleFor()/disciplinaryReviewAccess() against the REAL identity with no
// override, so an action taken while previewing can never get misattributed to the person
// being previewed.
const ADMIN_EMAILS = new Set(['mac@lofty.com']);
// Separate from ADMIN_EMAILS on purpose: Charlotte (SOM, department head) gets the View As
// preview to check what other roles see, but not the admin-only Copilot connection controls or
// credential-reset endpoint below - those stay Mac-only.
const VIEW_AS_ALLOWED_EMAILS = new Set([...ADMIN_EMAILS, 'charlotte@lofty.com', 'jason@lofty.com', 'feifei.lei@lofty.com', 'jingjing.li@lofty.com']);
const VIEW_AS_ROLES = new Set(['BQA', 'SOM', 'HR', 'TRAINING', 'SENIOR TSR', 'REP']);
function canUseViewAs(identity) {
  return VIEW_AS_ALLOWED_EMAILS.has(ptoLogic.cleanEmail(identity));
}
function effectiveViewAsRole(identity, session) {
  return canUseViewAs(identity) ? String(session?.viewAsRole || '') : '';
}
// SOM oversees the whole roster as the department head, not just her own direct reports like a
// normal team lead - mirrors how she's already the FINAL_PTO_APPROVER_EMAIL and already sees
// every PTO request company-wide regardless of team. Widens Team Attendance/Team Roster/Team
// KPI the same way for her (and an admin previewing as SOM), everywhere those would otherwise
// scope to "people who report to me."
function isCompanyWideOverseer(identity, session) {
  return (effectiveViewAsRole(identity, session) || portalRoleFor(identity)) === 'SOM';
}
// HR and SOM always qualify; anyone else needs at least one active direct report (i.e. is
// actually a team lead) to post/manage announcements or Alignment items from this portal.
async function canManageAnnouncements(identity, employeeName) {
  const role = portalRoleFor(identity);
  if (role === 'HR' || role === 'SOM') return true;
  const roster = await loadRosterSnapshot();
  const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
  const leaderName = String(signedInEmployee?.employeeName || employeeName || '').trim();
  return (roster.records || []).some(x => x.active !== false && ptoLogic.cleanEmail(x.employeeEmail) !== identity && (ptoLogic.cleanEmail(x.teamLeadEmail) === identity || String(x.teamLeadName || '').trim() === leaderName));
}

// Reward catalog management is a leadership call (what something costs, what's on offer), not
// something every team lead should be able to change unilaterally - same trio as who can
// decide a disciplinary case, minus the "or has direct reports" branch canManageAnnouncements
// has, since publishing a company-wide reward isn't the same bar as posting to your own team.
function canManageRewards(identity) {
  const role = portalRoleFor(identity);
  return role === 'HR' || role === 'SOM' || ADMIN_EMAILS.has(identity);
}
const REWARD_CATALOG_KEY = 'mtdkpi:reward-catalog';
const REWARD_REDEMPTIONS_KEY = 'mtdkpi:reward-redemptions';
// Points are earned from four things this app already tracks - never entered by hand, so
// there's nothing for a team lead to remember to log and no separate ledger that could drift
// from the data it's supposed to reflect (see computeAllPoints below for how "earned" is
// derived fresh every time; only "spent" - an actual redemption event - is a real ledger).
// Zeroed out - final point values per category haven't been decided yet. The categories and
// the computation below are otherwise complete; once real numbers are picked, just fill these
// back in and points start flowing without touching anything else.
const POINTS_PER_GOOD_CSAT = 0;
const POINTS_PER_GOOD_CSAT_WITH_COMMENT = 0;
const POINTS_BY_PERFORMANCE_TIER = { Exceptional: 0, Exceeds: 0, Meets: 0, Watch: 0, Intervention: 0, 'Not Rated': 0 };
const POINTS_PER_CLEAN_ATTENDANCE_MONTH = 0;
const MIN_WORKDAYS_FOR_CLEAN_MONTH_BONUS = 10;
const POINTS_PER_FIRST_TRY_QUIZ_PASS = 0;
const ATTENDANCE_INFRACTION_CODES = new Set(['LATE', 'NCNS', 'A', 'SUSPENDED']);
// Computes every employee's points, broken down by month and rolled up all-time, in one pass
// over the KPI/attendance/Alignment snapshots this app already maintains. Recomputed fresh on
// every call (the dataset is small - a few dozen employees, a handful of months) rather than
// cached, so it can never silently drift from the source data as that data gets corrected.
async function computeAllPoints() {
  const [kpiResultsData, attendanceData, alignmentData, roster] = await Promise.all([
    loadKpiResultsSnapshot(), loadAttendanceSnapshot(), loadAlignment(), loadRosterSnapshot()
  ]);
  const nameByEmail = {};
  for (const r of roster.records || []) nameByEmail[ptoLogic.cleanEmail(r.employeeEmail)] = r.employeeName;
  const byEmployee = {};
  const months = new Set();
  function ensure(email) {
    const clean = ptoLogic.cleanEmail(email);
    byEmployee[clean] ??= { employeeName: nameByEmail[clean] || clean, byMonth: {}, allTime: { total: 0, csat: 0, kpi: 0, attendance: 0, quiz: 0 } };
    return byEmployee[clean];
  }
  function add(email, month, amount, category) {
    if (!amount) return;
    months.add(month);
    const emp = ensure(email);
    emp.byMonth[month] ??= { total: 0, csat: 0, kpi: 0, attendance: 0, quiz: 0 };
    emp.byMonth[month].total += amount;
    emp.byMonth[month][category] += amount;
    emp.allTime.total += amount;
    emp.allTime[category] += amount;
  }

  // 1 & 2: CSAT good ratings and KPI performance tier, from the latest snapshot of each month.
  const kpiMonthKeys = {};
  for (const key of Object.keys(kpiResultsData.periods || {})) {
    const month = key.split('|')[0];
    if (!kpiMonthKeys[month] || key > kpiMonthKeys[month]) kpiMonthKeys[month] = key;
  }
  for (const [month, latestKey] of Object.entries(kpiMonthKeys)) {
    for (const row of kpiResultsData.periods[latestKey] || []) {
      const email = ptoLogic.cleanEmail(row.employeeEmail);
      for (const t of row.csat?.goodTickets || []) {
        add(email, month, (t.comment && t.comment.trim()) ? POINTS_PER_GOOD_CSAT_WITH_COMMENT : POINTS_PER_GOOD_CSAT, 'csat');
      }
      add(email, month, POINTS_BY_PERFORMANCE_TIER[row.performanceStatus] || 0, 'kpi');
    }
  }

  // 3: a clean attendance month - no Late/NCNS/Absent/Suspended among that employee's recorded
  // days that month, and enough recorded workdays to mean something (so a month with only 2
  // recorded days doesn't cheaply qualify as "clean").
  const attendanceMonthKeys = {};
  for (const key of Object.keys(attendanceData.periods || {})) {
    const month = key.split('|')[0];
    if (!attendanceMonthKeys[month] || key > attendanceMonthKeys[month]) attendanceMonthKeys[month] = key;
  }
  for (const [month, latestKey] of Object.entries(attendanceMonthKeys)) {
    const period = attendanceData.periods[latestKey] || {};
    for (const [rawEmail, byDate] of Object.entries(period)) {
      const email = ptoLogic.cleanEmail(rawEmail);
      const codes = Object.values(byDate || {}).map(v => (v && typeof v === 'object') ? v.status : v);
      const recordedWorkdays = codes.filter(c => c && c !== 'RD').length;
      const hasInfraction = codes.some(c => ATTENDANCE_INFRACTION_CODES.has(c));
      if (!hasInfraction && recordedWorkdays >= MIN_WORKDAYS_FOR_CLEAN_MONTH_BONUS) {
        add(email, month, POINTS_PER_CLEAN_ATTENDANCE_MONTH, 'attendance');
      }
    }
  }

  // 4: signing an Alignment item on the first try (zero wrong quiz attempts), credited to the
  // month they actually signed it in, not the month the item was published.
  for (const record of alignmentData.records || []) {
    if (!(record.quiz || []).length) continue;
    for (const [rawEmail, ack] of Object.entries(record.acknowledgments || {})) {
      if (ack && ack.quizAttempts === 0 && ack.signedAt) {
        add(rawEmail, String(ack.signedAt).slice(0, 7), POINTS_PER_FIRST_TRY_QUIZ_PASS, 'quiz');
      }
    }
  }

  return { byEmployee, months: [...months].sort() };
}

async function loadDisciplinary() { return cloudStore.kvGetJson(DISCIPLINARY_KEY, { version: 1, sequenceByYear: {}, records: [] }); }
async function saveDisciplinary(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(DISCIPLINARY_KEY, data); return data; }
async function loadDisciplinaryAudit() { return cloudStore.kvGetJson(DISCIPLINARY_AUDIT_KEY, { version: 1, events: [] }); }
async function saveDisciplinaryAudit(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(DISCIPLINARY_AUDIT_KEY, data); return data; }
async function loadTrainingScores() { return cloudStore.kvGetJson(TRAINING_SCORES_KEY, { version: 1, records: [] }); }
async function saveTrainingScores(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(TRAINING_SCORES_KEY, data); return data; }
// Who a trainee can be endorsed to: any active employee that some OTHER active employee's
// teamLeadEmail actually points to (self-references excluded) - the same "has direct reports"
// relationship used elsewhere (canManageAnnouncements, presenceEligibleRoster in
// zendesk-proxy.js) to identify a real team lead.
function eligibleTrainingDestinations(roster) {
  const active = (roster.records || []).filter(x => x.active !== false);
  const teamLeadEmails = new Set(active.filter(x => ptoLogic.cleanEmail(x.teamLeadEmail) && ptoLogic.cleanEmail(x.teamLeadEmail) !== ptoLogic.cleanEmail(x.employeeEmail)).map(x => ptoLogic.cleanEmail(x.teamLeadEmail)));
  return active.filter(x => teamLeadEmails.has(ptoLogic.cleanEmail(x.employeeEmail))).map(x => ({ employeeName: x.employeeName, employeeEmail: ptoLogic.cleanEmail(x.employeeEmail) }));
}
// QA Scorecard's "Evaluated agent" dropdown - EVERY roster member, active or not (a separated
// employee's old tickets can still need a retroactive QA pass, and the ticket-number auto-fill
// should be able to match whoever Zendesk says was actually assigned) - with their team lead
// carried alongside so the client can auto-fill Team Leader read-only once an agent is picked
// (no separate manual team-leader dropdown to get out of sync with the roster). `active` is
// included so the client can label former employees distinctly in the picker.
function activeRosterAgents(roster) {
  return (roster.records || [])
    .map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName, teamLeadEmail: ptoLogic.cleanEmail(x.teamLeadEmail), teamLeadName: x.teamLeadName || '', active: x.active !== false }))
    .sort((a, b) => (a.active === b.active ? 0 : a.active ? -1 : 1) || a.employeeName.localeCompare(b.employeeName));
}
// Direct Zendesk REST API access (OAuth client_credentials, same ZENDESK_OAUTH_CLIENT_ID/SECRET
// already configured on this Render service for other purposes) so the AI Pre-QA feature can
// pull a ticket's real transcript on demand - distinct from zendesk-proxy.js's own Zendesk
// access, which is a separate LOCAL-ONLY process (runs on Mac's machine, not reachable from this
// Render-hosted server) used for the daily sync jobs that feed KPI/site-metrics snapshots.
// Requires ZENDESK_SUBDOMAIN to also be set in THIS server's own environment (Render) - the
// OAuth client id/secret alone don't say which subdomain to authenticate against.
let zendeskOAuthTokenCache = { token: null, expiresAt: 0 };
async function getZendeskOAuthToken() {
  if (zendeskOAuthTokenCache.token && Date.now() < zendeskOAuthTokenCache.expiresAt) return zendeskOAuthTokenCache.token;
  const subdomain = process.env.ZENDESK_SUBDOMAIN, clientId = process.env.ZENDESK_OAUTH_CLIENT_ID, clientSecret = process.env.ZENDESK_OAUTH_CLIENT_SECRET;
  if (!subdomain || !clientId || !clientSecret) throw new Error('Zendesk credentials are not configured on this server.');
  const r = await fetch(`https://${subdomain}.zendesk.com/oauth/tokens`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: 'read' })
  });
  if (!r.ok) throw new Error(`Zendesk OAuth token request returned HTTP ${r.status}.`);
  const data = await r.json();
  zendeskOAuthTokenCache = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in || 3000) - 60) * 1000 };
  return zendeskOAuthTokenCache.token;
}
async function zendeskApiFetch(path) {
  const subdomain = process.env.ZENDESK_SUBDOMAIN;
  const token = await getZendeskOAuthToken();
  const r = await fetch(`https://${subdomain}.zendesk.com${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`Zendesk returned HTTP ${r.status}.`);
  return r.json();
}
function stripHtmlForQaTranscript(html) { return String(html || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim(); }
// --- QA Scorecard eligible-ticket selection (rewritten 2026-09-30 per Mac's exact spec) -------
// Priority order, each pool only searched when the one before it comes up empty:
//   A. Current-month Solved  ->  B. Current-month qualifying Pending
//   -> (only when the evaluation date falls in the first 7 calendar days of its month)
//   C. Previous-month-last-7-days Solved  ->  D. Previous-month-last-7-days qualifying Pending
// "Current month"/"previous month" are both always relative to the QA EVALUATION DATE the
// reviewer entered, never "today" - a reviewer backfilling an evaluation for an earlier date
// must get that date's own eligible pool. Eligibility is always keyed off Created Date, never
// Solved/Updated/Assigned date. A Pending ticket only qualifies if the agent already gave the
// customer a final resolution and the ticket is pending solely on the client's own
// confirmation/acknowledgment/approval to close - decided by having the AI read the actual
// comment thread, never assumed from status alone. Randomization happens only within whichever
// single pool is used - never across pools, and never by taking the first qualifying ticket.
function ymd(date) { return date.toISOString().slice(0, 10); }
function monthDateBounds(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  return { start: ymd(new Date(Date.UTC(y, m - 1, 1))), end: ymd(new Date(Date.UTC(y, m, 0))) };
}
// Day 0 of the current month = the last day of the previous month; day -6 of the current month
// is 7 days before that, giving the previous month's final 7-calendar-day window inclusive.
function previousMonthLast7DaysBounds(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  return { start: ymd(new Date(Date.UTC(y, m - 1, -6))), end: ymd(new Date(Date.UTC(y, m - 1, 0))) };
}
async function searchZendeskTickets(query) {
  const data = await zendeskApiFetch(`/api/v2/search.json?query=${encodeURIComponent(query)}&per_page=100`);
  return data.results || [];
}
// A real per-ticket AI read of the comment thread, not a status/tag shortcut - "Pending" alone
// says nothing about whether the agent is done or still working the case. Capped at 15 tickets
// (randomly sampled if there are more) so one button click can't fan out into dozens of
// sequential Zendesk+AI calls; every candidate still has an equal chance of being the one checked.
const QA_PENDING_QUALIFY_MAX_CHECKS = 15;
async function qualifyPendingTicketForQa(ticketId) {
  try {
    const { transcript } = await fetchTicketTranscriptForQa(ticketId);
    if (!transcript.trim()) return false;
    const prompt = `You are reviewing a Zendesk support ticket that is currently in "Pending" status, to decide if it is ready for a QA review even though it is not yet Solved.

It QUALIFIES only if BOTH are true:
- The agent has already given the customer a final resolution or answer to their issue.
- The ticket is Pending only because the team is waiting on the client's own confirmation, acknowledgment, or approval to close it.

It does NOT qualify if troubleshooting, investigation, escalation, or follow-up work is still outstanding, or if no real resolution has been given yet.

Ticket conversation (chronological; "(internal)" notes are not visible to the customer):
${transcript.slice(0, 12000)}

Respond with ONLY this exact JSON, no other text: {"qualifies": true} or {"qualifies": false}`;
    const raw = await callGroq(prompt, { maxTokens: 30, json: true });
    return JSON.parse(raw).qualifies === true;
  } catch (error) {
    console.error(`[qa-random-ticket] Could not classify pending ticket #${ticketId}:`, error.message);
    return false;
  }
}
async function qualifyingPendingPool(candidates) {
  const sample = candidates.length > QA_PENDING_QUALIFY_MAX_CHECKS
    ? [...candidates].sort(() => Math.random() - 0.5).slice(0, QA_PENDING_QUALIFY_MAX_CHECKS)
    : candidates;
  const checked = await Promise.all(sample.map(async t => ({ ticket: t, qualifies: await qualifyPendingTicketForQa(t.id) })));
  return checked.filter(c => c.qualifies).map(c => c.ticket);
}
function pickRandomTicketResult(candidates, pool) {
  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  return { ticket: { id: picked.id, subject: picked.subject || '', status: picked.status }, candidateCount: candidates.length, pool };
}
async function findEligibleQaTicket(agentEmail, evaluationDateStr) {
  const evalDate = /^\d{4}-\d{2}-\d{2}$/.test(evaluationDateStr || '') ? evaluationDateStr
    : (p => `${p.year}-${p.month}-${p.day}`)(easternDateParts(new Date()));
  const userData = await zendeskApiFetch(`/api/v2/users/search.json?query=${encodeURIComponent(agentEmail)}`);
  const users = userData.users || [];
  const match = users.find(u => String(u.email || '').toLowerCase() === agentEmail.toLowerCase()) || users[0];
  if (!match) return { ticket: null, candidateCount: 0, error: `No Zendesk user found for ${agentEmail}.` };

  const current = monthDateBounds(evalDate);
  const currentSolved = await searchZendeskTickets(`type:ticket status:solved assignee:${match.id} created>=${current.start} created<=${current.end}`);
  if (currentSolved.length) return pickRandomTicketResult(currentSolved, 'current-month-solved');

  const currentPending = await searchZendeskTickets(`type:ticket status:pending assignee:${match.id} created>=${current.start} created<=${current.end}`);
  const currentQualifying = currentPending.length ? await qualifyingPendingPool(currentPending) : [];
  if (currentQualifying.length) return pickRandomTicketResult(currentQualifying, 'current-month-pending');

  const dayOfMonth = Number(evalDate.split('-')[2]);
  if (dayOfMonth <= 7) {
    const prev = previousMonthLast7DaysBounds(evalDate);
    const prevSolved = await searchZendeskTickets(`type:ticket status:solved assignee:${match.id} created>=${prev.start} created<=${prev.end}`);
    if (prevSolved.length) return pickRandomTicketResult(prevSolved, 'previous-month-last7-solved');

    const prevPending = await searchZendeskTickets(`type:ticket status:pending assignee:${match.id} created>=${prev.start} created<=${prev.end}`);
    const prevQualifying = prevPending.length ? await qualifyingPendingPool(prevPending) : [];
    if (prevQualifying.length) return pickRandomTicketResult(prevQualifying, 'previous-month-last7-pending');
  }

  return { ticket: null, candidateCount: 0 };
}
// Ticket field definitions (id -> human title) change rarely and are shared across every
// ticket - cached for an hour so a run of Pre-QA/auto-fill calls doesn't refetch all 50+ field
// definitions every single time.
let zendeskTicketFieldTitleCache = { map: null, fetchedAt: 0 };
async function getZendeskTicketFieldTitles() {
  if (zendeskTicketFieldTitleCache.map && Date.now() - zendeskTicketFieldTitleCache.fetchedAt < 3600000) return zendeskTicketFieldTitleCache.map;
  const data = await zendeskApiFetch('/api/v2/ticket_fields.json');
  const map = Object.fromEntries((data.ticket_fields || []).map(f => [f.id, f.title]));
  zendeskTicketFieldTitleCache = { map, fetchedAt: Date.now() };
  return map;
}
async function fetchTicketTranscriptForQa(ticketId) {
  const [ticketData, commentsData, fieldTitles] = await Promise.all([
    zendeskApiFetch(`/api/v2/tickets/${encodeURIComponent(ticketId)}.json`),
    zendeskApiFetch(`/api/v2/tickets/${encodeURIComponent(ticketId)}/comments.json`),
    getZendeskTicketFieldTitles()
  ]);
  const ticket = ticketData.ticket || {};
  const comments = commentsData.comments || [];
  // "Accurate Zendesk information" is a metadata check, not a conversation check - the AI has no
  // real evidence for it without the actual field values (confirmed live: it defaulted to "Yes,
  // no inaccuracy evident" on a ticket where the real Client ID field was wrong, because it only
  // ever saw the conversation transcript). Only surface fields with a real value - most of the
  // 50+ custom fields on a given ticket are blank/false and would just be noise.
  const fieldsText = (ticket.custom_fields || [])
    .filter(f => f.value !== null && f.value !== '' && f.value !== false)
    .map(f => `${fieldTitles[f.id] || f.id}: ${f.value}`)
    .join('\n');
  const authorIds = new Set(comments.map(c => c.author_id).filter(Boolean));
  if (ticket.assignee_id) authorIds.add(ticket.assignee_id);
  let usersById = {};
  if (authorIds.size) {
    const usersData = await zendeskApiFetch(`/api/v2/users/show_many.json?ids=${[...authorIds].join(',')}`);
    usersById = Object.fromEntries((usersData.users || []).map(u => [u.id, u]));
  }
  const transcript = comments.map(c => `[${c.created_at}] ${usersById[c.author_id]?.name || 'Unknown'}${c.public ? '' : ' (internal)'}: ${stripHtmlForQaTranscript(c.html_body) || c.body || ''}`).join('\n\n');
  const assignee = ticket.assignee_id ? usersById[ticket.assignee_id] : null;
  // Zendesk's via.channel is a much finer taxonomy (voice, chat, web, api, ...) than the 3-way
  // Call/Email/Chat picker this rubric uses - map the common ones, default to Email for anything
  // unmapped rather than guessing wrong into Call/Chat.
  const channelMap = { voice: 'Call', phone: 'Call', chat: 'Chat', web_widget: 'Chat', email: 'Email', web: 'Email', api: 'Email' };
  const channel = channelMap[ticket.via?.channel] || 'Email';
  return {
    subject: ticket.subject || '', status: ticket.status || '', transcript, fieldsText,
    createdAt: ticket.created_at ? ticket.created_at.slice(0, 10) : '', channel,
    assigneeEmail: assignee?.email ? ptoLogic.cleanEmail(assignee.email) : '', assigneeName: assignee?.name || ''
  };
}
// Two Training Managers can share this role now (TRAINING_MANAGER_EMAILS), each with their own
// real trainees - View-As preview has no way to pick which one, so it shows the union of real
// trainees across all of them rather than hardcoding a single email (which silently showed
// nothing once trainees were assigned to a Training Manager other than the first one in the Set).
function isTrainingManagerScopeEmail(email) { return TRAINING_MANAGER_EMAILS.has(ptoLogic.cleanEmail(email)); }
// Shared by team-coaching/team-disciplinary/team-attendance: a normal team lead's "my team" is
// anyone whose teamLeadEmail/teamLeadName points to them, any kpiType - but the Training
// Manager's access is intentionally narrower, restricted to actual trainees (kpiType
// 'Trainee') only, never a coworker who happens to name-match her for some unrelated reason.
// allowViewAs=false on write paths - an admin previewing as TRAINING must never get write
// access to Mae's trainees, only a real TRAINING identity's own real trainees do.
// includeSeniorTsrAssignments: on top of the normal teamLeadEmail/teamLeadName match, also
// include reps whose seniorTsrAssignment names this caller - gives a Sr TSR the same
// team-attendance access as a real Team Lead for whoever they're informally assigned to
// oversee, without touching the broader team-lead surface (roster edits, coaching, disciplinary,
// etc.) that scopedTeamMembers gates everywhere else. Opt-in per call site, not a default.
function scopedTeamMembers(roster, identity, session, employeeName, allowViewAs = true, includeInactive = false, includeSeniorTsrAssignments = false) {
  const inScope = employee => includeInactive || employee.active !== false;
  const viewingAsTraining = allowViewAs && effectiveViewAsRole(identity, session) === 'TRAINING';
  const isRealTraining = portalRoleFor(identity) === 'TRAINING';
  if (viewingAsTraining || isRealTraining) {
    return (roster.records || []).filter(x => inScope(x) && x.kpiType === 'Trainee' && (viewingAsTraining ? isTrainingManagerScopeEmail(x.teamLeadEmail) : ptoLogic.cleanEmail(x.teamLeadEmail) === identity));
  }
  if (allowViewAs && isCompanyWideOverseer(identity, session)) {
    return (roster.records || []).filter(x => inScope(x) && ptoLogic.cleanEmail(x.employeeEmail) !== identity);
  }
  const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
  const leaderName = String(signedInEmployee?.employeeName || employeeName || '').trim();
  return (roster.records || []).filter(x => inScope(x) && ptoLogic.cleanEmail(x.employeeEmail) !== identity && (
    ptoLogic.cleanEmail(x.teamLeadEmail) === identity ||
    (leaderName && String(x.teamLeadName || '').trim() === leaderName) ||
    (includeSeniorTsrAssignments && leaderName && String(x.seniorTsrAssignment || '').trim().toLowerCase() === leaderName.toLowerCase())
  ));
}
function employmentStateOnDate(employee, date) {
  if (employee?.hireDate && date < employee.hireDate) return { outsideEmployment: true, employmentState: 'PRE_HIRE', employmentLabel: 'Not Yet Hired' };
  if (employee?.separationDate && date > employee.separationDate) return { outsideEmployment: true, employmentState: 'SEPARATED', employmentLabel: 'Separated' };
  if (!employee?.separationDate && (employee?.active === false || ['Resigned', 'Terminated', 'Inactive'].includes(employee?.employmentStatus))) return { outsideEmployment: true, employmentState: 'INACTIVE', employmentLabel: 'Inactive' };
  return { outsideEmployment: false, employmentState: 'EMPLOYED', employmentLabel: '' };
}
async function appendDisciplinaryAudit(violationId, action, { user = 'Team Lead', notes = '', previousValue = null, newValue = null } = {}) {
  const data = await loadDisciplinaryAudit();
  data.events.push({ auditId: `VIOL-AUDIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, violationId, action, user: String(user || 'Team Lead'), timestamp: new Date().toISOString(), previousValue, newValue, notes: String(notes || ''), sourcePage: 'Public PTO link' });
  await saveDisciplinaryAudit(data);
}
// viewAsRole only ever widens canPreDecide/canDecide for a caller reading the list (see the
// callers below - it's passed only on GET paths, never on a predecide/decide/acknowledge POST)
// so an admin previewing SOM/HR sees the same records that role would see, without those
// flags ever enabling an actual write - the POST endpoints below re-derive access from the
// real identity alone, with no viewAsRole argument at all.
async function disciplinaryReviewAccess(identity, employeeName = '', viewAsRole = '') {
  const roster = await loadRosterSnapshot();
  const records = roster.records || [];
  const cleanIdentity = ptoLogic.cleanEmail(identity);
  // Same Trainee-only restriction as scopedTeamMembers() - can't reuse it directly here since
  // this function only receives an already-resolved viewAsRole string, not the session object.
  const viewingAsTraining = viewAsRole === 'TRAINING';
  const isRealTraining = portalRoleFor(identity) === 'TRAINING';
  let memberEmails;
  if (viewingAsTraining || isRealTraining) {
    memberEmails = new Set(records.filter(x => x.active !== false && x.kpiType === 'Trainee' && (viewingAsTraining ? isTrainingManagerScopeEmail(x.teamLeadEmail) : ptoLogic.cleanEmail(x.teamLeadEmail) === cleanIdentity)).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
  } else {
    const self = records.find(x => ptoLogic.cleanEmail(x.employeeEmail) === cleanIdentity);
    const leaderName = String(self?.employeeName || employeeName || '').trim().toLowerCase();
    memberEmails = new Set(records.filter(x =>
      ptoLogic.cleanEmail(x.employeeEmail) !== cleanIdentity &&
      (ptoLogic.cleanEmail(x.teamLeadEmail) === cleanIdentity ||
        (leaderName && String(x.teamLeadName || '').trim().toLowerCase() === leaderName))
    ).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
  }
  return {
    memberEmails, isTeamLeader: memberEmails.size > 0,
    canPreDecide: PRE_DISCIPLINARY_APPROVER_EMAILS.has(cleanIdentity) || DISCIPLINARY_ADMIN_APPROVER_EMAILS.has(cleanIdentity) || viewAsRole === 'SOM',
    canDecide: FINAL_DISCIPLINARY_APPROVER_EMAILS.has(cleanIdentity) || DISCIPLINARY_ADMIN_APPROVER_EMAILS.has(cleanIdentity) || viewAsRole === 'HR',
    isHrOnly: cleanIdentity === FINAL_DISCIPLINARY_APPROVER_EMAIL || viewAsRole === 'HR'
  };
}
// Counts this employee's still-active (non-cleansed) prior violations at this exact tier
// - counting ANY infraction at that tier, not just repeats of the same specific rule, per
// the handbook's literal per-tier ladder and its "series of light offenses" habitualness
// clause. A record with no cleansingExpiryDate yet (not yet decided by HR) still counts -
// an undecided case is still an active case, not a cleansed one.
function disciplinaryInstanceAndSanction(tier, employeeEmail, infractionDate, existingRecords) {
  const email = ptoLogic.cleanEmail(employeeEmail);
  const activeCount = (existingRecords || []).filter(r =>
    ptoLogic.cleanEmail(r.employeeEmail) === email &&
    r.status !== 'WITHDRAWN' &&
    (r.finalTier || r.preTier || r.tier) === tier &&
    (!r.cleansingExpiryDate || r.cleansingExpiryDate > infractionDate)
  ).length;
  const instanceNumber = activeCount + 1;
  const ladder = DISCIPLINE_LADDER[tier] || [];
  const suggestedSanction = ladder[Math.min(instanceNumber, ladder.length) - 1] || ladder[ladder.length - 1] || 'Termination';
  return { instanceNumber, suggestedSanction };
}
function disciplinaryCleansingExpiry(sanctionDate, tier) {
  const months = DISCIPLINE_CLEANSING_MONTHS[tier];
  if (months == null) return null;
  return shiftMonths(sanctionDate, months);
}

// --- Rep self-reported status (Online/Break/Lunch/Offline Task) - a live "what am I doing right
// now" flag reps set themselves, separate from the schedule. Admins compare it against the
// resolved schedule and the live Zendesk signal on the Schedule Adherence dashboard.
async function loadRepStatus() { return cloudStore.kvGetJson(REP_STATUS_KEY, { version: 1, statuses: {} }); }
async function saveRepStatus(data) { data.lastUpdated = new Date().toISOString(); await cloudStore.kvSetJson(REP_STATUS_KEY, data); return data;
}
const PLANNED_OFFLINE_ACTIVITY_IDS = ['COACHING','TRAINING','TEAM_HUDDLE','ONE_ON_ONE','QA_REVIEW','MEETING','CALIBRATION','SIDE_BY_SIDE','PROJECT_WORK','ADMIN','DOCUMENTATION','CASE_REVIEW','OTHER_OFFLINE'];
function validScheduleTimeSlot(value) { return /^([01]\d|2[0-3]):[03]0$/.test(String(value || '')); }
function validExactTime(value) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || '')); }
function minutesOfSlot(value) { const [h, m] = String(value).split(':').map(Number); return h * 60 + m; }
function normalizeScheduleRequestBody(body, roster, current = null) {
  const email = ptoLogic.cleanEmail(body.employeeEmail);
  const employee = (roster || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
  if (!employee) throw Object.assign(new Error('Employee must exist in the roster.'), { statusCode: 400 });
  const date = String(body.date ?? current?.date ?? '');
  if (!ptoLogic.validDate(date)) throw Object.assign(new Error('A valid request date is required.'), { statusCode: 400 });
  const requestType = String(body.requestType ?? current?.requestType ?? '');
  if (!['SHIFT_CHANGE', 'OFFLINE_TASK'].includes(requestType)) throw Object.assign(new Error('Request type must be SHIFT_CHANGE or OFFLINE_TASK.'), { statusCode: 400 });
  const reason = String(body.reason ?? current?.reason ?? '').trim();
  if (!reason) throw Object.assign(new Error('Reason is required.'), { statusCode: 400 });
  const now = new Date().toISOString();
  const out = { ...current, ...body, employeeEmail: email, employeeName: employee.employeeName, teamLeadName: employee.teamLeadName, teamLeadEmail: employee.teamLeadEmail || '', kpiType: employee.kpiType, date, requestType, reason, createdBy: String(body.createdBy ?? current?.createdBy ?? email), updatedAt: now };
  if (requestType === 'SHIFT_CHANGE') {
    out.requestedOff = body.requestedOff === true || body.requestedOff === 'true';
    if (!out.requestedOff) {
      out.requestedShiftStartEastern = String(body.requestedShiftStartEastern ?? current?.requestedShiftStartEastern ?? '');
      out.requestedShiftEndEastern = String(body.requestedShiftEndEastern ?? current?.requestedShiftEndEastern ?? '');
      if (!validScheduleTimeSlot(out.requestedShiftStartEastern) || !validScheduleTimeSlot(out.requestedShiftEndEastern)) throw Object.assign(new Error('A valid requested shift start and end time (30-minute increments) are required.'), { statusCode: 400 });
    } else { out.requestedShiftStartEastern = null; out.requestedShiftEndEastern = null; }
    out.activityId = null; out.startTime = null; out.endTime = null;
  } else {
    const activityId = String(body.activityId ?? current?.activityId ?? '').toUpperCase();
    if (!PLANNED_OFFLINE_ACTIVITY_IDS.includes(activityId)) throw Object.assign(new Error('A valid offline-task activity is required.'), { statusCode: 400 });
    const startTime = String(body.startTime ?? current?.startTime ?? ''), endTime = String(body.endTime ?? current?.endTime ?? '');
    if (!validExactTime(startTime) || !validExactTime(endTime) || minutesOfSlot(endTime) <= minutesOfSlot(startTime)) throw Object.assign(new Error('A valid start and end time (end after start) are required.'), { statusCode: 400 });
    out.activityId = activityId; out.startTime = startTime; out.endTime = endTime;
    out.requestedOff = null; out.requestedShiftStartEastern = null; out.requestedShiftEndEastern = null;
  }
  return out;
}
const SCHEDULE_REQUEST_ACTIVE_STATUSES = new Set(['SUBMITTED', 'PENDING', 'APPROVED']);
function scheduleRequestConflicts(candidate, requests, excludeId = '') { return (requests || []).filter(x => x.requestId !== excludeId && ptoLogic.cleanEmail(x.employeeEmail) === ptoLogic.cleanEmail(candidate.employeeEmail) && SCHEDULE_REQUEST_ACTIVE_STATUSES.has(x.status) && x.date === candidate.date); }

// --- Rep accounts (credentials + sessions) ---
function credentialKey(email) { return CREDENTIAL_KEY_PREFIX + ptoLogic.cleanEmail(email); }
function sessionKey(token) { return SESSION_KEY_PREFIX + token; }

async function loadCredential(email) { return cloudStore.kvGetJson(credentialKey(email), null); }
async function saveCredential(record) { await cloudStore.kvSetJson(credentialKey(record.employeeEmail), record); }

async function createSession(employeeEmail, employeeName, sessionVersion = 0) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const record = { employeeEmail, employeeName, sessionVersion, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + SESSION_TTL_SECONDS * 1000).toISOString() };
  await cloudStore.kvSetJson(sessionKey(token), record, { exSeconds: SESSION_TTL_SECONDS });
  return token;
}

async function loadSession(token) {
  if (!token) return null;
  const record = await cloudStore.kvGetJson(sessionKey(token), null);
  if (!record) return null;
  if (new Date(record.expiresAt).getTime() <= Date.now()) return null;
  return record;
}

async function destroySession(token) {
  if (token) { try { await cloudStore.kvDel(sessionKey(token)); } catch { /* best-effort */ } }
}

// In-memory login rate limiting (per process - acceptable for a single-instance Render deploy).
const loginAttempts = new Map();
const chatLastPostAt = new Map();
const CHAT_POST_COOLDOWN_MS = 1200;
const CHAT_MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;
function pruneExpiredChatMessages(messages) {
  const cutoff = Date.now() - CHAT_MESSAGE_TTL_MS;
  return (messages || []).filter(m => !m.sentAt || new Date(m.sentAt).getTime() >= cutoff);
}
function assertNotLockedOut(email) {
  const entry = loginAttempts.get(email);
  if (entry && entry.lockedUntil && entry.lockedUntil > Date.now()) {
    const waitMin = Math.ceil((entry.lockedUntil - Date.now()) / 60000);
    throw Object.assign(new Error(`Too many failed attempts. Try again in ${waitMin} minute(s).`), { statusCode: 429 });
  }
}
function recordLoginFailure(email) {
  const entry = loginAttempts.get(email) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= MAX_LOGIN_ATTEMPTS) { entry.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS; entry.count = 0; }
  loginAttempts.set(email, entry);
}
function clearLoginFailures(email) { loginAttempts.delete(email); }

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return json(res, 200, { ok: true });
    const parsed = new URL(req.url, `http://localhost:${PORT}`);
    const cookies = parseCookies(req);
    const isSecureReq = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);

    // --- Always-reachable: page shell + static assets (the login form lives on this page) ---
    // The main HTML shell and its ES-module scripts have no ETag/Last-Modified, so without an
    // explicit no-cache a browser can serve a stale copy on a plain reload (or bfcache restore)
    // after a deploy - a rep or leadership-role account can then run old logic indefinitely
    // without any visible sign anything is wrong. Images/binary assets below are unaffected by
    // deploys in the same way, so they keep normal caching for performance.
    const NO_CACHE = { 'Cache-Control': 'no-cache' };
    if (parsed.pathname === '/' || parsed.pathname === '/pto') {
      const filePath = path.join(MTD_ROOT, 'pto-public.html');
      return sendText(res, 200, fs.readFileSync(filePath, 'utf8'), 'text/html; charset=utf-8', NO_CACHE);
    }

    if (parsed.pathname === '/manifest.json') {
      return sendText(res, 200, fs.readFileSync(path.join(MTD_ROOT, 'manifest.json'), 'utf8'), 'application/json; charset=utf-8', NO_CACHE);
    }

    if (parsed.pathname === '/sw.js') {
      return sendText(res, 200, fs.readFileSync(path.join(MTD_ROOT, 'sw.js'), 'utf8'), 'text/javascript; charset=utf-8', NO_CACHE);
    }

    const sharedBinaryMatch = parsed.pathname.match(/^\/shared\/([a-zA-Z0-9._/-]+)$/);
    if (sharedBinaryMatch && STATIC_SHARED_BINARY.has(sharedBinaryMatch[1])) {
      const filePath = path.join(MTD_ROOT, 'shared', sharedBinaryMatch[1]);
      return sendBinary(res, 200, fs.readFileSync(filePath), contentTypeFor(sharedBinaryMatch[1]));
    }

    const sharedMatch = parsed.pathname.match(/^\/shared\/([a-zA-Z0-9._-]+)$/);
    if (sharedMatch && STATIC_SHARED.has(sharedMatch[1])) {
      const filePath = path.join(MTD_ROOT, 'shared', sharedMatch[1]);
      return sendText(res, 200, fs.readFileSync(filePath, 'utf8'), contentTypeFor(sharedMatch[1]), NO_CACHE);
    }

    if (parsed.pathname === '/api/health') {
      return json(res, 200, { ok: true, success: true, server: 'online', timestamp: new Date().toISOString() });
    }

    // --- Auth endpoints ---
    if (parsed.pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.email);
      if (!email || !body.password) return json(res, 400, { ok: false, error: 'Email and password are required.' });
      if (!(await portalAccessAllowed(email, 'login'))) return workbenchOnlyResponse(res);
      try { assertNotLockedOut(email); } catch (err) { return json(res, err.statusCode || 429, { ok: false, error: err.message }); }
      const credential = await loadCredential(email);
      if (!credential || !ptoPassword.verifyPassword(body.password, credential.passwordHash)) {
        recordLoginFailure(email);
        return json(res, 401, { ok: false, error: 'Invalid email or password.' });
      }
      clearLoginFailures(email);
      const token = await createSession(credential.employeeEmail, credential.employeeName, credential.sessionVersion || 0);
      credential.lastLoginAt = new Date().toISOString();
      await saveCredential(credential);
      res.setHeader('Set-Cookie', sessionCookieHeader(token, isSecureReq));
      return json(res, 200, { ok: true, employeeEmail: credential.employeeEmail, employeeName: credential.employeeName, nickname: await nicknameFor(credential.employeeEmail), mustChangePassword: Boolean(credential.mustChangePassword), tourSeen: Boolean(credential.tourSeen), lastSeenVersion: credential.lastSeenVersion || '', portalVersion: PORTAL_VERSION, portalRole: portalRoleFor(credential.employeeEmail), isAdmin: ADMIN_EMAILS.has(ptoLogic.cleanEmail(credential.employeeEmail)), canUseViewAs: canUseViewAs(credential.employeeEmail), viewAsRole: '', betaFeatures: await betaFeaturesFor(credential.employeeEmail), canUseTicketAudit: await canUseTicketAudit(credential.employeeEmail), canUseQaScorecard: canUseQaScorecard(credential.employeeEmail), canUseEodReport: canUseEodReport(credential.employeeEmail) });
    }

    // Admin-only: reset (or first-create) a rep's password. Not session-gated - gated by a
    // separate admin secret, since the rep whose password is being reset can't be logged in yet.
    if (parsed.pathname === '/api/admin/credentials/reset' && req.method === 'POST') {
      const suppliedAdminKey = req.headers['x-admin-key'] || '';
      if (!ADMIN_KEY || !suppliedAdminKey || !timingSafeEqualStr(suppliedAdminKey, ADMIN_KEY)) {
        return json(res, 403, { ok: false, error: 'A valid admin key is required.' });
      }
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.employeeEmail);
      if (!email || !body.temporaryPassword) return json(res, 400, { ok: false, error: 'employeeEmail and temporaryPassword are required.' });
      const roster = await loadRosterSnapshot();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
      if (!employee) return json(res, 400, { ok: false, error: 'Employee not found in the roster.' });
      const now = new Date().toISOString();
      const existing = await loadCredential(email);
      const record = {
        employeeEmail: email,
        employeeName: employee.employeeName,
        passwordHash: ptoPassword.hashPassword(body.temporaryPassword),
        mustChangePassword: body.mustChangePassword !== false,
        sessionVersion: (existing?.sessionVersion || 0) + 1,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        lastLoginAt: existing?.lastLoginAt || null,
        tourSeen: Boolean(existing?.tourSeen)
      };
      await saveCredential(record);
      return json(res, 200, { ok: true, employeeEmail: email });
    }

    // Admin-only: send a one-off test email to confirm SendGrid sending/sender-verification works,
    // without creating any dispute record. Gated by the same admin secret as credential resets.
    if (parsed.pathname === '/api/admin/test-email' && req.method === 'POST') {
      const suppliedAdminKey = req.headers['x-admin-key'] || '';
      if (!ADMIN_KEY || !suppliedAdminKey || !timingSafeEqualStr(suppliedAdminKey, ADMIN_KEY)) {
        return json(res, 403, { ok: false, error: 'A valid admin key is required.' });
      }
      const body = await readJsonBody(req);
      const to = String(body.to || '').trim();
      if (!to) return json(res, 400, { ok: false, error: 'to is required.' });
      try {
        await emailService.send({
          to,
          subject: 'Lofty Support Portal - Test Email',
          html: `<p>This is a test email from the Lofty Support Portal to confirm SendGrid delivery is working.</p><p>Sent at ${escapeHtml(new Date().toISOString())}.</p>`
        });
        return json(res, 200, { ok: true, sent: true });
      } catch (error) {
        return json(res, 502, { ok: false, error: error.message });
      }
    }

    // --- Status Wall: key-gated (not session-gated) - a shareable floor-display link ---
    if (parsed.pathname === '/status-wall') {
      if (!statusWallKeyMatches(parsed, cookies)) return sendText(res, 401, 'Not authorized. Use the link provided to you.', 'text/plain; charset=utf-8');
      if (parsed.searchParams.get('key')) res.setHeader('Set-Cookie', statusWallCookieHeader(isSecureReq));
      return sendText(res, 200, fs.readFileSync(path.join(MTD_ROOT, 'status-wall.html'), 'utf8'), 'text/html; charset=utf-8');
    }

    if (parsed.pathname === '/api/status-wall' && req.method === 'GET') {
      if (!statusWallKeyMatches(parsed, cookies)) return json(res, 401, { ok: false, error: 'Not authorized.' });
      const data = await computeStatusWall();
      return json(res, 200, data);
    }

    // --- Spotlight Wall: key-gated (not session-gated), same shared link as Status Wall ---
    if (parsed.pathname === '/spotlight-wall') {
      if (!statusWallKeyMatches(parsed, cookies)) return sendText(res, 401, 'Not authorized. Use the link provided to you.', 'text/plain; charset=utf-8');
      if (parsed.searchParams.get('key')) res.setHeader('Set-Cookie', statusWallCookieHeader(isSecureReq));
      return sendText(res, 200, fs.readFileSync(path.join(MTD_ROOT, 'spotlight-wall.html'), 'utf8'), 'text/html; charset=utf-8');
    }

    if (parsed.pathname === '/api/spotlight-wall' && req.method === 'GET') {
      if (!statusWallKeyMatches(parsed, cookies)) return json(res, 401, { ok: false, error: 'Not authorized.' });
      const spotlight = await attachProfilePhotos(await loadSpotlightSnapshot());
      return json(res, 200, { ok: true, spotlight });
    }

    // --- Everything below requires a signed-in session ---
    const sessionToken = cookies[SESSION_COOKIE_NAME];
    const session = await loadSession(sessionToken);

    if (parsed.pathname === '/api/auth/logout' && req.method === 'POST') {
      await destroySession(sessionToken);
      res.setHeader('Set-Cookie', clearSessionCookieHeader(isSecureReq));
      return json(res, 200, { ok: true });
    }

    if (!session && parsed.pathname === '/api/auth/session' && req.method === 'GET') {
      return json(res, 200, { ok: true, authenticated: false });
    }

    if (!session) {
      return json(res, 401, { ok: false, error: 'Please sign in to continue.' });
    }

    const identity = ptoLogic.cleanEmail(session.employeeEmail);
    const credential = await loadCredential(identity);

    if (!(await portalAccessAllowed(identity, 'session'))) {
      await destroySession(sessionToken);
      res.setHeader('Set-Cookie', clearSessionCookieHeader(isSecureReq));
      if (parsed.pathname === '/api/auth/session' && req.method === 'GET') return json(res, 200, { ok: true, authenticated: false, workbenchOnly: true, workbenchUrl: WORKBENCH_URL });
      return workbenchOnlyResponse(res);
    }

    if (credential && (session.sessionVersion || 0) !== (credential.sessionVersion || 0)) {
      await destroySession(sessionToken);
      res.setHeader('Set-Cookie', clearSessionCookieHeader(isSecureReq));
      if (parsed.pathname === '/api/auth/session' && req.method === 'GET') return json(res, 200, { ok: true, authenticated: false });
      return json(res, 401, { ok: false, error: 'Your session has expired. Please sign in again.' });
    }

    const mustChangePassword = Boolean(credential?.mustChangePassword);

    if (parsed.pathname === '/api/auth/session' && req.method === 'GET') {
      const viewAsRole = effectiveViewAsRole(identity, session);
      return json(res, 200, { ok: true, authenticated: true, employeeEmail: session.employeeEmail, employeeName: session.employeeName, nickname: await nicknameFor(session.employeeEmail), mustChangePassword, tourSeen: Boolean(credential?.tourSeen), lastSeenVersion: credential?.lastSeenVersion || '', portalVersion: PORTAL_VERSION, portalRole: viewAsRole || portalRoleFor(session.employeeEmail), isAdmin: ADMIN_EMAILS.has(identity), canUseViewAs: canUseViewAs(identity), viewAsRole, betaFeatures: await betaFeaturesFor(identity), canUseTicketAudit: await canUseTicketAudit(identity), canUseQaScorecard: canUseQaScorecard(identity, session), canUseEodReport: canUseEodReport(identity) });
    }

    // Admin-only, read-only: lets the platform's creator preview the QA/SOM/HR tabs (each tied
    // to one specific person's email otherwise) without signing in as that person. Stored on
    // the session itself so it persists across page loads until explicitly cleared - every
    // write/decide endpoint still checks the real identity, never this preference.
    if (parsed.pathname === '/api/my/view-as' && req.method === 'POST') {
      if (!canUseViewAs(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const role = String(body.role || '').toUpperCase();
      if (role && !VIEW_AS_ROLES.has(role)) return json(res, 400, { ok: false, error: 'Unknown preview role.' });
      const remainingSeconds = Math.max(60, Math.round((new Date(session.expiresAt).getTime() - Date.now()) / 1000));
      await cloudStore.kvSetJson(sessionKey(sessionToken), { ...session, viewAsRole: role }, { exSeconds: remainingSeconds });
      return json(res, 200, { ok: true, viewAsRole: role, portalRole: role || portalRoleFor(identity) });
    }

    if (parsed.pathname === '/api/my/tour-complete' && req.method === 'POST') {
      if (credential) { credential.tourSeen = true; credential.lastSeenVersion = PORTAL_VERSION; await saveCredential(credential); }
      return json(res, 200, { ok: true });
    }

    if (parsed.pathname === '/api/my/whats-new-seen' && req.method === 'POST') {
      if (credential) { credential.lastSeenVersion = PORTAL_VERSION; await saveCredential(credential); }
      return json(res, 200, { ok: true });
    }

    if (parsed.pathname === '/api/auth/change-password' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!credential || !ptoPassword.verifyPassword(body.currentPassword, credential.passwordHash)) {
        return json(res, 401, { ok: false, error: 'Current password is incorrect.' });
      }
      if (!body.newPassword || String(body.newPassword).length < 8) {
        return json(res, 400, { ok: false, error: 'New password must be at least 8 characters.' });
      }
      credential.passwordHash = ptoPassword.hashPassword(body.newPassword);
      credential.mustChangePassword = false;
      credential.sessionVersion = (credential.sessionVersion || 0) + 1;
      credential.updatedAt = new Date().toISOString();
      await saveCredential(credential);
      await destroySession(sessionToken);
      const newToken = await createSession(credential.employeeEmail, credential.employeeName, credential.sessionVersion);
      res.setHeader('Set-Cookie', sessionCookieHeader(newToken, isSecureReq));
      return json(res, 200, { ok: true });
    }

    // Only the caller's own roster record - the old employee-picker dropdown that needed
    // everyone's name is gone, so nothing on this page should see anyone else's record.
    if (parsed.pathname === '/api/roster' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      return json(res, 200, { ok: true, employee, lastUpdated: roster.lastUpdated || '' });
    }

    if (parsed.pathname === '/api/my/contact' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const update = {};
      for (const field of ROSTER_CONTACT_FIELDS) update[field] = String(body[field] || '').trim();
      if (update.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(update.contactEmail)) return json(res, 400, { ok: false, error: 'Contact email is invalid.' });
      if (update.birthday && !ptoLogic.validDate(update.birthday)) return json(res, 400, { ok: false, error: 'Birthday must be a valid date.' });
      const roster = await loadRosterSnapshot();
      const index = (roster.records || []).findIndex(x => ptoLogic.cleanEmail(x.employeeEmail) === identity);
      if (index < 0) return json(res, 400, { ok: false, error: 'Employee not found in the roster.' });
      roster.records[index] = { ...roster.records[index], ...update };
      await cloudStore.kvSetJson('mtdkpi:snapshot:roster', roster);
      snapshotCache.set('mtdkpi:snapshot:roster', { value: roster, at: Date.now() });
      const pending = await cloudStore.kvGetJson('mtdkpi:roster-contact-updates', {});
      // Merge onto any not-yet-synced pending entry rather than replacing it outright - a
      // team lead editing this same employee's full profile via /api/my/team-roster within
      // the same ~30s sync window would otherwise have their update silently discarded (or
      // vice versa) by whichever write lands last.
      pending[identity] = { ...(pending[identity] || {}), employeeEmail: identity, ...update, updatedAt: new Date().toISOString() };
      await cloudStore.kvSetJson('mtdkpi:roster-contact-updates', pending);
      return json(res, 200, { ok: true, employee: roster.records[index] });
    }

    // Small enough (client-side resized to a square JPEG before upload) to live directly in
    // the cloud store keyed per employee - no local-disk sync needed like the attendance
    // attachments, since this is just a live display value, not an HR record.
    if (parsed.pathname === '/api/my/profile-photo' && req.method === 'GET') {
      const photo = await cloudStore.kvGetJson(PROFILE_PHOTO_KEY_PREFIX + identity, null);
      return json(res, 200, { ok: true, photoBase64: photo?.contentBase64 || '' });
    }

    if (parsed.pathname === '/api/my/profile-photo' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const contentBase64 = String(body.contentBase64 || '');
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(contentBase64)) return json(res, 400, { ok: false, error: 'A valid image is required.' });
      if (contentBase64.length > MAX_PROFILE_PHOTO_BASE64_LENGTH) return json(res, 400, { ok: false, error: 'Photo is too large.' });
      await cloudStore.kvSetJson(PROFILE_PHOTO_KEY_PREFIX + identity, { contentBase64, updatedAt: new Date().toISOString() });
      return json(res, 200, { ok: true, photoBase64: contentBase64 });
    }

    if (parsed.pathname === '/api/my/profile-photo' && req.method === 'DELETE') {
      await cloudStore.kvSetJson(PROFILE_PHOTO_KEY_PREFIX + identity, null);
      return json(res, 200, { ok: true });
    }

    if (parsed.pathname === '/api/my/team-roster' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName, true, true);
      return json(res, 200, { ok: true, isTeamLeader: assignedMembers.length > 0, members: assignedMembers });
    }

    if (parsed.pathname === '/api/my/team-roster' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const targetEmail = ptoLogic.cleanEmail(body.employeeEmail || '');
      if (!targetEmail) return json(res, 400, { ok: false, error: 'employeeEmail is required.' });
      const roster = await loadRosterSnapshot();
      const memberEmails = new Set(scopedTeamMembers(roster, identity, session, session.employeeName, false).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
      if (!memberEmails.has(targetEmail)) return json(res, 403, { ok: false, error: 'That employee is not on your team.' });
      const index = (roster.records || []).findIndex(x => ptoLogic.cleanEmail(x.employeeEmail) === targetEmail);
      if (index < 0) return json(res, 400, { ok: false, error: 'Employee not found in the roster.' });
      const update = {};
      for (const field of TEAM_EDITABLE_PROFILE_FIELDS) update[field] = String(body[field] || '').trim();
      if (!update.employeeName) return json(res, 400, { ok: false, error: 'Employee name is required.' });
      if (update.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(update.contactEmail)) return json(res, 400, { ok: false, error: 'Contact email is invalid.' });
      if (update.birthday && !ptoLogic.validDate(update.birthday)) return json(res, 400, { ok: false, error: 'Birthday must be a valid date.' });
      if (update.hireDate && !ptoLogic.validDate(update.hireDate)) return json(res, 400, { ok: false, error: 'Hire date must be a valid date.' });
      roster.records[index] = { ...roster.records[index], ...update };
      await cloudStore.kvSetJson('mtdkpi:snapshot:roster', roster);
      snapshotCache.set('mtdkpi:snapshot:roster', { value: roster, at: Date.now() });
      const pending = await cloudStore.kvGetJson('mtdkpi:roster-contact-updates', {});
      pending[targetEmail] = { ...(pending[targetEmail] || {}), employeeEmail: targetEmail, ...update, updatedAt: new Date().toISOString() };
      await cloudStore.kvSetJson('mtdkpi:roster-contact-updates', pending);
      return json(res, 200, { ok: true, employee: roster.records[index] });
    }

    if (parsed.pathname === '/api/chat/messages' && req.method === 'GET') {
      const messages = await cloudStore.kvGetJson('mtdkpi:chat:messages', []);
      return json(res, 200, { ok: true, messages: pruneExpiredChatMessages(messages) });
    }

    if (parsed.pathname === '/api/chat/messages' && req.method === 'POST') {
      const lastPostAt = chatLastPostAt.get(identity) || 0;
      if (Date.now() - lastPostAt < CHAT_POST_COOLDOWN_MS) return json(res, 429, { ok: false, error: 'You are sending messages too quickly. Please slow down.' });
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim().slice(0, 2000);
      if (!text) return json(res, 400, { ok: false, error: 'Message text is required.' });
      chatLastPostAt.set(identity, Date.now());
      const messages = pruneExpiredChatMessages(await cloudStore.kvGetJson('mtdkpi:chat:messages', []));
      const message = { id: crypto.randomBytes(8).toString('hex'), senderEmail: identity, senderName: session.employeeName, text, sentAt: new Date().toISOString() };
      messages.push(message);
      while (messages.length > 200) messages.shift();
      await cloudStore.kvSetJson('mtdkpi:chat:messages', messages);
      const presence = await cloudStore.kvGetJson('mtdkpi:chat:presence', {});
      presence[identity] = { name: session.employeeName, lastSeenAt: new Date().toISOString() };
      await cloudStore.kvSetJson('mtdkpi:chat:presence', presence);
      return json(res, 200, { ok: true, message });
    }

    const chatMessageMatch = parsed.pathname.match(/^\/api\/chat\/messages\/([^/]+)$/);
    if (chatMessageMatch && req.method === 'DELETE') {
      const messageId = decodeURIComponent(chatMessageMatch[1]);
      const messages = await cloudStore.kvGetJson('mtdkpi:chat:messages', []);
      const index = messages.findIndex(x => x.id === messageId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Message not found.' });
      if (messages[index].senderEmail !== identity) return json(res, 403, { ok: false, error: 'You can only delete your own messages.' });
      messages.splice(index, 1);
      await cloudStore.kvSetJson('mtdkpi:chat:messages', messages);
      return json(res, 200, { ok: true, deleted: messageId });
    }

    if (parsed.pathname === '/api/chat/presence' && req.method === 'POST') {
      const presence = await cloudStore.kvGetJson('mtdkpi:chat:presence', {});
      presence[identity] = { name: session.employeeName, lastSeenAt: new Date().toISOString() };
      await cloudStore.kvSetJson('mtdkpi:chat:presence', presence);
      return json(res, 200, { ok: true });
    }

    if (parsed.pathname === '/api/chat/presence' && req.method === 'GET') {
      const presence = await cloudStore.kvGetJson('mtdkpi:chat:presence', {});
      const cutoff = Date.now() - 60000;
      const online = Object.entries(presence)
        .filter(([, v]) => new Date(v.lastSeenAt).getTime() >= cutoff)
        .map(([email, v]) => ({ email, name: v.name }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, { ok: true, online });
    }

    if (parsed.pathname === '/api/my/csat-disputes' && req.method === 'GET') {
      const disputes = await cloudStore.kvGetJson(DISPUTES_KEY, []);
      const mine = disputes.filter(x => x.employeeEmail === identity);
      return json(res, 200, { ok: true, disputes: mine });
    }

    if (parsed.pathname === '/api/my/csat-disputes' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ticketId = String(body.ticketId || '').trim();
      const period = String(body.period || '').trim();
      const reason = String(body.reason || '').trim();
      if (!ticketId || !period || !reason) return json(res, 400, { ok: false, error: 'ticketId, period, and reason are required.' });

      const kpiResults = await loadKpiResultsSnapshot();
      const rows = (kpiResults.periods || {})[period] || [];
      const row = rows.find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity);
      if (!row) return json(res, 404, { ok: false, error: 'KPI result not found for that period.' });
      const ticket = (row.csat?.badTickets || []).find(t => String(t.ticketId) === ticketId);
      if (!ticket) return json(res, 404, { ok: false, error: 'That ticket was not found among your bad-rated CSAT tickets for this period.' });

      const disputes = await cloudStore.kvGetJson(DISPUTES_KEY, []);
      const existing = disputes.find(x => x.employeeEmail === identity && String(x.ticketId) === ticketId && ['PENDING', 'APPROVED'].includes(x.status));
      if (existing) return json(res, 409, { ok: false, error: `This ticket already has a dispute (${existing.status}).` });

      const roster = await loadRosterSnapshot();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity);
      const teamLeadEmail = employee?.teamLeadEmail ? ptoLogic.cleanEmail(employee.teamLeadEmail) : '';

      const now = new Date().toISOString();
      const dispute = {
        id: `DISPUTE-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        employeeEmail: identity,
        employeeName: session.employeeName,
        ticketId,
        ticketSubject: ticket.subject || '',
        surveyDate: ticket.surveyDate || '',
        comment: ticket.comment || '',
        period,
        reason,
        status: 'PENDING',
        createdAt: now,
        decidedAt: null,
        decidedBy: '',
        decisionNotes: ''
      };
      disputes.push(dispute);
      await cloudStore.kvSetJson(DISPUTES_KEY, disputes);

      const recipients = [teamLeadEmail].filter(Boolean);
      let emailSent = false, emailError = '';
      try {
        await emailService.send({
          to: recipients.length ? recipients : DISPUTE_CC_EMAILS,
          cc: recipients.length ? DISPUTE_CC_EMAILS : [],
          subject: `CSAT Dispute Filed - ${session.employeeName} - Ticket #${ticketId}`,
          html: `<p><b>${escapeHtml(session.employeeName)}</b> (${escapeHtml(identity)}) has filed a dispute for a bad CSAT rating.</p>` +
            `<p><b>Ticket:</b> #${escapeHtml(ticketId)} - ${escapeHtml(ticket.subject || '(no subject)')}<br>` +
            `<b>Period:</b> ${escapeHtml(period)}<br>` +
            `<b>Survey Date:</b> ${escapeHtml(ticket.surveyDate ? new Date(ticket.surveyDate).toLocaleDateString() : 'Unknown')}</p>` +
            (ticket.comment ? `<p><b>Customer comment:</b> "${escapeHtml(ticket.comment)}"</p>` : '') +
            `<p><b>Rep's reason for dispute:</b><br>${escapeHtml(reason)}</p>` +
            `<p>Please review and approve or reject this dispute on the internal admin dashboard.</p>`
        });
        emailSent = true;
      } catch (error) {
        emailError = error.message;
      }
      return json(res, 201, { ok: true, dispute, emailSent, emailError: emailError || undefined });
    }

    // QA DSAT review: company-wide, not scoped to any one team - Sunshine reviews every bad
    // CSAT ticket (disputed or not) and is the final approver on rep-filed disputes too. Source
    // is site-metrics' badTicketsDetail (every bad-rated ticket site-wide, resolved against the
    // FULL active roster), not kpi-results.json's per-employee badTickets - that field is scoped
    // to Voice/Non-Voice/Senior TSR for KPI-scoring purposes and would silently hide bad CSAT
    // tickets assigned to a Database Agent, a team lead, or anyone else active.
    if (parsed.pathname === '/api/qa/dsat-review' && req.method === 'GET') {
      if (portalRoleFor(identity) !== 'BQA' && effectiveViewAsRole(identity, session) !== 'BQA') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const siteMetricsData = await loadSiteMetricsSnapshot();
      const availablePeriods = currentPeriodKeys(Object.keys(siteMetricsData.periods || {})).sort((a, b) => b.localeCompare(a));
      const requestedPeriod = String(parsed.searchParams.get('period') || '');
      const period = (requestedPeriod && siteMetricsData.periods[requestedPeriod]) ? requestedPeriod : (availablePeriods[0] || '');
      const badTicketsDetail = (period && siteMetricsData.periods[period]?.csat?.badTicketsDetail) || [];
      const disputes = await cloudStore.kvGetJson(DISPUTES_KEY, []);
      const aiCache = await cloudStore.kvGetJson(DSAT_AI_CACHE_KEY, {});
      const tickets = badTicketsDetail.map(t => {
        const employeeEmail = ptoLogic.cleanEmail(t.employeeEmail || '');
        const dispute = disputes.find(x => String(x.ticketId) === String(t.ticketId) && ptoLogic.cleanEmail(x.employeeEmail) === employeeEmail);
        const commentHash = crypto.createHash('sha1').update(`${t.subject || ''}|${t.comment || ''}`).digest('hex');
        const cachedAnalysis = aiCache[t.ticketId]?.commentHash === commentHash ? aiCache[t.ticketId] : null;
        return {
          employeeEmail, employeeName: t.employeeName || 'Unassigned',
          ticketId: t.ticketId, subject: t.subject || '', surveyDate: t.surveyDate || '', comment: t.comment || '',
          period, aiAnalysis: cachedAnalysis,
          dispute: dispute ? { id: dispute.id, status: dispute.status, reason: dispute.reason, decidedBy: dispute.decidedBy, decisionNotes: dispute.decisionNotes, decidedAt: dispute.decidedAt, filedByQa: Boolean(dispute.filedByQa) } : null
        };
      });
      tickets.sort((a, b) => (b.surveyDate || '').localeCompare(a.surveyDate || ''));
      return json(res, 200, { ok: true, period, availablePeriods, tickets });
    }

    // This server has no Zendesk credentials of its own and can't pull fresh CSAT data
    // directly - it can only queue a request in Upstash for the local admin process
    // (zendesk-proxy.js) to pick up on its next ~30s sync tick and act on. Non-destructive
    // (just asks for a data pull, decides nothing), so it's allowed the same way the GET
    // above is - real QA identity or an admin currently previewing as QA.
    if (parsed.pathname === '/api/qa/dsat-review/refresh' && req.method === 'POST') {
      if (portalRoleFor(identity) !== 'BQA' && effectiveViewAsRole(identity, session) !== 'BQA') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const period = String(body.period || '').trim();
      const [month, endDate] = period.includes('|') ? period.split('|') : ['', ''];
      const resolvedMonth = /^\d{4}-\d{2}$/.test(month) ? month : todayEasternDate().slice(0, 7);
      const resolvedEndDate = ptoLogic.validDate(endDate) ? endDate : todayEasternDate();
      const queue = await cloudStore.kvGetJson(CSAT_REFRESH_REQUESTS_KEY, []);
      queue.push({ month: resolvedMonth, endDate: resolvedEndDate, requestedBy: identity, requestedAt: new Date().toISOString() });
      await cloudStore.kvSetJson(CSAT_REFRESH_REQUESTS_KEY, queue);
      return json(res, 200, { ok: true, requested: { month: resolvedMonth, endDate: resolvedEndDate } });
    }

    if (parsed.pathname === '/api/qa/dsat-review/decide' && req.method === 'POST') {
      if (portalRoleFor(identity) !== 'BQA') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const decision = String(body.decision || '').toUpperCase();
      if (!['APPROVED', 'REJECTED'].includes(decision)) return json(res, 400, { ok: false, error: 'A valid decision (APPROVED or REJECTED) is required.' });
      const notes = String(body.notes || '').trim();
      const disputes = await cloudStore.kvGetJson(DISPUTES_KEY, []);
      let index = body.disputeId ? disputes.findIndex(x => x.id === String(body.disputeId)) : -1;
      const now = new Date().toISOString();
      if (index < 0) {
        // No dispute exists yet for this ticket - she's flagging it herself. There's no
        // "pending" step in that case: filed and decided in the same action.
        const ticketId = String(body.ticketId || '').trim();
        const period = String(body.period || '').trim();
        if (!ticketId || !period) return json(res, 400, { ok: false, error: 'ticketId and period are required.' });
        const siteMetricsData = await loadSiteMetricsSnapshot();
        const badTicketsDetail = (siteMetricsData.periods || {})[period]?.csat?.badTicketsDetail || [];
        const ticket = badTicketsDetail.find(t => String(t.ticketId) === ticketId);
        if (!ticket) return json(res, 404, { ok: false, error: 'That ticket was not found among the bad-rated CSAT tickets for this period.' });
        const employeeEmail = ptoLogic.cleanEmail(body.employeeEmail || ticket.employeeEmail || '');
        disputes.push({
          id: `DISPUTE-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
          employeeEmail, employeeName: ticket.employeeName || employeeEmail || 'Unassigned',
          ticketId, ticketSubject: ticket.subject || '', surveyDate: ticket.surveyDate || '', comment: ticket.comment || '',
          period, reason: 'Flagged during QA DSAT review', status: 'PENDING', createdAt: now, decidedAt: null, decidedBy: '', decisionNotes: '', filedByQa: true
        });
        index = disputes.length - 1;
      }
      const dispute = disputes[index];
      if (dispute.status !== 'PENDING') return json(res, 409, { ok: false, error: `This dispute has already been ${dispute.status.toLowerCase()}.` });
      disputes[index] = { ...dispute, status: decision, decidedAt: now, decidedBy: session.employeeName, decisionNotes: notes };
      let kpiAdjustment = null;
      if (decision === 'APPROVED') {
        const notValidDsatCount = disputes.filter(x => x.status === 'APPROVED' && ptoLogic.cleanEmail(x.employeeEmail) === ptoLogic.cleanEmail(dispute.employeeEmail) && x.period === dispute.period).length;
        const kpiResultsData = await loadKpiResultsSnapshot();
        const rows = (kpiResultsData.periods || {})[dispute.period] || [];
        const row = rows.find(x => ptoLogic.cleanEmail(x.employeeEmail) === ptoLogic.cleanEmail(dispute.employeeEmail));
        if (row) {
          kpiAdjustment = buildDsatKpiAdjustment(row, notValidDsatCount);
          if (kpiAdjustment) kpiAdjustment.lastAdjustedAt = now;
        }
        // This is stored on the dispute record purely as an audit snapshot of what the
        // adjustment looked like at the moment of this decision - it is NOT what the rep's own
        // KPI tab displays. /api/my/kpi recomputes the adjustment fresh on every read (via
        // buildDsatKpiAdjustment, counting all currently-APPROVED disputes for that
        // employee/period) precisely so it never depends on which route decided a dispute, or
        // on kpi-results.json - a file this process must never write to directly, since
        // zendesk-proxy.js owns it and overwrites it wholesale on every cloud sync tick.
        disputes[index].kpiAdjustment = kpiAdjustment;
      }
      await cloudStore.kvSetJson(DISPUTES_KEY, disputes);
      return json(res, 200, { ok: true, dispute: disputes[index], kpiAdjustment });
    }

    // Copilot connection status - readable by BQA (so DSAT Review can explain why AI triage
    // isn't showing up), by anyone who could use Rephrase or Alignment quiz generation (those
    // now try Copilot before falling back to Groq - see rephraseText/generateQuizWithFallback
    // client-side), and by the admin who manages the connection. The token itself is included
    // for all of them: each one's own browser needs it to call tsr-bot directly (see the
    // file-level comment above loadCopilotAuth for why this can't happen server-side).
    if (parsed.pathname === '/api/admin/copilot/status' && req.method === 'GET') {
      // Originally gated to admin/BQA/SOM/HR/TRAINING/team-leads only, back when the only
      // Copilot-backed features were DSAT Review (BQA-only) and Service Recovery (TL-only).
      // LoftIQ is rep-facing by design (KPI/PTO/coaching questions are squarely a rep's own
      // questions), so this read-only status/token check is open to any signed-in employee -
      // `identity` above is already guaranteed authenticated (see the `!session` 401 above).
      // Only the actual connect/disconnect actions below stay admin-only.
      const auth = await loadCopilotAuth();
      if (!auth) return json(res, 200, { ok: true, connected: false, isAdmin: ADMIN_EMAILS.has(identity) });
      let expiresAt = '';
      try { const exp = JSON.parse(Buffer.from(String(auth.token).split('.')[1], 'base64url').toString()).exp; if (exp) expiresAt = new Date(exp * 1000).toISOString(); } catch (_) { /* opaque token: no expiry shown */ }
      return json(res, 200, { ok: true, connected: true, email: auth.email, connectedAt: auth.connectedAt, expiresAt, token: auth.token, isAdmin: ADMIN_EMAILS.has(identity) });
    }
    // The admin's own browser completes tsr-bot's send-code/verify-code flow directly (client-
    // side - see pto-public.html's copilotSendCodeBtn/copilotVerifyBtn handlers) and only hands
    // the resulting token here to persist it, shared from then on with every BQA reviewer.
    if (parsed.pathname === '/api/admin/copilot/save-connection' && req.method === 'POST') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const token = String(body.token || '').trim();
      if (!token) return json(res, 400, { ok: false, error: 'A Copilot token is required.' });
      await saveCopilotAuth({ token, email, connectedAt: new Date().toISOString(), connectedBy: identity });
      return json(res, 200, { ok: true });
    }
    if (parsed.pathname === '/api/admin/copilot/disconnect' && req.method === 'POST') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      await clearCopilotAuth();
      return json(res, 200, { ok: true });
    }

    // Caches an AI triage result the client already obtained by calling tsr-bot's /chat/messages
    // directly (browser-side, same reason as above) - this route's job is just to verify the
    // ticket is real for this period and persist the result, shared across every reviewer so
    // re-opening the queue doesn't cost another Copilot call for a ticket someone already
    // triaged. Hash is computed here, not trusted from the client, so a stale/mismatched result
    // can't poison the cache.
    if (parsed.pathname === '/api/qa/dsat-review/save-analysis' && req.method === 'POST') {
      if (portalRoleFor(identity) !== 'BQA' && effectiveViewAsRole(identity, session) !== 'BQA') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const ticketId = String(body.ticketId || '').trim();
      const period = String(body.period || '').trim();
      const analysis = body.analysis || {};
      if (!ticketId || !period) return json(res, 400, { ok: false, error: 'ticketId and period are required.' });
      const siteMetricsData = await loadSiteMetricsSnapshot();
      const badTicketsDetail = (siteMetricsData.periods || {})[period]?.csat?.badTicketsDetail || [];
      const ticket = badTicketsDetail.find(t => String(t.ticketId) === ticketId);
      if (!ticket) return json(res, 404, { ok: false, error: 'That ticket was not found among the bad-rated CSAT tickets for this period.' });
      const commentHash = crypto.createHash('sha1').update(`${ticket.subject || ''}|${ticket.comment || ''}`).digest('hex');
      const cache = await cloudStore.kvGetJson(DSAT_AI_CACHE_KEY, {});
      const patienceNum = Number(analysis.patience);
      const saved = {
        sentiment: String(analysis.sentiment || 'Unknown').slice(0, 40), risk: String(analysis.risk || 'none').slice(0, 40),
        patience: Number.isFinite(patienceNum) ? Math.max(0, Math.min(100, Math.round(patienceNum))) : null,
        evidence: String(analysis.evidence || '').slice(0, 300),
        summary: String(analysis.summary || '').slice(0, 400), commentHash, analyzedAt: new Date().toISOString()
      };
      cache[ticketId] = saved;
      await cloudStore.kvSetJson(DSAT_AI_CACHE_KEY, cache);
      return json(res, 200, { ok: true, analysis: saved });
    }

    // Same caching contract as DSAT Review's save-analysis above (content-hash keyed, so a
    // re-triage is only wasted if the ticket text actually changed) but for Service Recovery,
    // which didn't have AI triage before this - any team lead can save an analysis for their own
    // team's ticket, gated the same way GET /api/my/service-recovery already is.
    if (parsed.pathname === '/api/my/service-recovery/save-analysis' && req.method === 'POST') {
      if (!(await hasDirectReports(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Only a team lead can save a Service Recovery analysis.' });
      const body = await readJsonBody(req);
      const ticketId = String(body.ticketId || '').trim();
      const period = String(body.period || '').trim();
      const analysis = body.analysis || {};
      if (!ticketId || !period) return json(res, 400, { ok: false, error: 'ticketId and period are required.' });
      const { tickets } = await loadServiceRecoveryPeriodData(period);
      const ticket = tickets.find(t => String(t.ticketId) === ticketId);
      if (!ticket) return json(res, 404, { ok: false, error: 'That ticket was not found among this period\'s Service Recovery tickets.' });
      const commentHash = crypto.createHash('sha1').update(`${ticket.subject || ''}|${ticket.comment || ''}`).digest('hex');
      const cache = await cloudStore.kvGetJson(SERVICE_RECOVERY_AI_CACHE_KEY, {});
      const patienceNum = Number(analysis.patience);
      const saved = {
        sentiment: String(analysis.sentiment || 'Unknown').slice(0, 40), risk: String(analysis.risk || 'none').slice(0, 40),
        patience: Number.isFinite(patienceNum) ? Math.max(0, Math.min(100, Math.round(patienceNum))) : null,
        evidence: String(analysis.evidence || '').slice(0, 300), commentHash, analyzedAt: new Date().toISOString()
      };
      cache[ticketId] = saved;
      await cloudStore.kvSetJson(SERVICE_RECOVERY_AI_CACHE_KEY, cache);
      return json(res, 200, { ok: true, analysis: saved });
    }

    // --- Service Recovery: bad CSATs a Team Lead's own reports received, needing a 24-hour
    // customer follow-up, plus a cross-team-lead leaderboard on how well every team is doing at
    // it. Source data is the same site-wide followUpDetail computed in zendesk-proxy.js (every
    // ticket that was EVER rated bad this period, whether or not it's since recovered) - see the
    // comment on siteFollowUpDetail there for why badTicketsDetail (DSAT Review's source) can't
    // answer this on its own. Both "Contacted" and "customer responded" are fully automatic -
    // zendesk-proxy.js's enrichServiceRecoveryContacts() scans each ticket's own Zendesk audit
    // trail for a public reply from Mac or Prince after the survey (contacted), then a public
    // reply from the customer after that (responded) - nothing is TL-entered, so this server
    // just reads the already-enriched followUpDetail as-is, no separate KV merge needed.
    function withinHours(fromIso, toIso, hours) {
      const from = new Date(fromIso).getTime(), to = new Date(toIso).getTime();
      return Number.isFinite(from) && Number.isFinite(to) && to >= from && (to - from) <= hours * 3600000;
    }
    async function loadServiceRecoveryPeriodData(requestedPeriod) {
      const siteMetricsData = await loadSiteMetricsSnapshot();
      const availablePeriods = currentPeriodKeys(Object.keys(siteMetricsData.periods || {})).sort((a, b) => b.localeCompare(a));
      const period = (requestedPeriod && siteMetricsData.periods[requestedPeriod]) ? requestedPeriod : (availablePeriods[0] || '');
      const followUpDetail = (period && siteMetricsData.periods[period]?.csat?.followUpDetail) || [];
      const tickets = followUpDetail.map(t => ({
        ...t,
        recoveredWithin7d: Boolean(t.recovered && t.recoveredAt && withinHours(t.surveyDate, t.recoveredAt, 7 * 24)),
        contactedWithin24h: Boolean(t.contactedAt && withinHours(t.surveyDate, t.contactedAt, 24)),
        customerResponded: Boolean(t.customerResponded)
      }));
      return { period, availablePeriods, tickets };
    }

    if (parsed.pathname === '/api/my/service-recovery' && req.method === 'GET') {
      if (!(await hasDirectReports(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Only a team lead can view Service Recovery.' });
      const { period, availablePeriods, tickets } = await loadServiceRecoveryPeriodData(String(parsed.searchParams.get('period') || ''));
      const roster = await loadRosterSnapshot();
      const myTeamEmails = new Set(scopedTeamMembers(roster, identity, session, session.employeeName).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
      const aiCache = await cloudStore.kvGetJson(SERVICE_RECOVERY_AI_CACHE_KEY, {});
      const myTickets = tickets.filter(t => myTeamEmails.has(ptoLogic.cleanEmail(t.employeeEmail)))
        .map(t => ({ ...t, aiAnalysis: aiCache[String(t.ticketId)] || null }))
        .sort((a, b) => (b.surveyDate || '').localeCompare(a.surveyDate || ''));
      return json(res, 200, { ok: true, period, availablePeriods, tickets: myTickets });
    }

    // Every Team Lead sees this leaderboard, not just their own row - same visibility model as
    // the existing Site KPI tab (company-wide numbers shown to everyone, not gated to one role).
    if (parsed.pathname === '/api/team-leads/service-recovery-summary' && req.method === 'GET') {
      if (!(await hasDirectReports(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Only a team lead can view the Service Recovery leaderboard.' });
      const { period, availablePeriods, tickets } = await loadServiceRecoveryPeriodData(String(parsed.searchParams.get('period') || ''));
      const roster = await loadRosterSnapshot();
      const teamLeadByEmail = new Map((roster.records || []).map(x => [ptoLogic.cleanEmail(x.employeeEmail), String(x.teamLeadName || '').trim()]));
      const byLead = new Map();
      const bucketFor = t => teamLeadByEmail.get(ptoLogic.cleanEmail(t.employeeEmail)) || 'Other';
      for (const t of tickets) {
        const teamLeadName = bucketFor(t);
        if (!byLead.has(teamLeadName)) byLead.set(teamLeadName, { teamLeadName, total: 0, contactedWithin24h: 0, recoveredWithin7d: 0, customerResponded: 0 });
        const row = byLead.get(teamLeadName);
        row.total++;
        if (t.contactedWithin24h) row.contactedWithin24h++;
        if (t.recoveredWithin7d) row.recoveredWithin7d++;
        if (t.customerResponded) row.customerResponded++;
      }
      const rate = (n, total) => total ? Math.round((n / total) * 1000) / 10 : null;
      const rows = [...byLead.values()].map(r => ({
        teamLeadName: r.teamLeadName, total: r.total,
        followUp24hRate: rate(r.contactedWithin24h, r.total), followUp24hCount: r.contactedWithin24h,
        recovered7dRate: rate(r.recoveredWithin7d, r.total), recovered7dCount: r.recoveredWithin7d,
        customerResponseRate: rate(r.customerResponded, r.total), customerResponseCount: r.customerResponded
      }));
      // Ranked by 24h follow-up rate (the metric this report exists to drive) - teams with zero
      // bad CSATs this period (nothing to rank) and the "Other"/unattributed bucket both sort to
      // the bottom rather than competing for rank on an empty or unowned sample.
      rows.sort((a, b) => {
        if (a.teamLeadName === 'Other') return 1;
        if (b.teamLeadName === 'Other') return -1;
        if (a.followUp24hRate == null && b.followUp24hRate == null) return a.teamLeadName.localeCompare(b.teamLeadName);
        if (a.followUp24hRate == null) return 1;
        if (b.followUp24hRate == null) return -1;
        return b.followUp24hRate - a.followUp24hRate;
      });
      rows.forEach((r, i) => { r.rank = i + 1; });
      const totals = tickets.length;
      const overall = {
        total: totals,
        followUp24hRate: rate(tickets.filter(t => t.contactedWithin24h).length, totals), followUp24hCount: tickets.filter(t => t.contactedWithin24h).length,
        recovered7dRate: rate(tickets.filter(t => t.recoveredWithin7d).length, totals), recovered7dCount: tickets.filter(t => t.recoveredWithin7d).length,
        customerResponseRate: rate(tickets.filter(t => t.customerResponded).length, totals), customerResponseCount: tickets.filter(t => t.customerResponded).length
      };
      return json(res, 200, { ok: true, period, availablePeriods, rows, overall });
    }

    // Only BQA's own on-behalf sessions for this employee - not the employee's full coaching
    // history from their real team lead, which BQA has no visibility into or authority over.
    // This lets progression tracking recognize "how many times has BQA had to step in for this
    // person's DSAT issues" as its own thread, without mixing it with the team lead's separate
    // coaching track.
    if (parsed.pathname === '/api/qa/coaching-history' && req.method === 'GET') {
      if (portalRoleFor(identity) !== 'BQA') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const employeeEmail = ptoLogic.cleanEmail(parsed.searchParams.get('employeeEmail') || '');
      if (!employeeEmail) return json(res, 400, { ok: false, error: 'employeeEmail is required.' });
      const data = await loadCoaching();
      const records = (data.records || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === employeeEmail && x.createdBy === identity).sort((a, b) => b.coachingDate.localeCompare(a.coachingDate));
      return json(res, 200, { ok: true, records });
    }

    // Admin-posted announcements (MTD_Announcements.html) live in a one-way snapshot key -
    // zendesk-proxy.js overwrites mtdkpi:snapshot:announcements wholesale from its local file
    // every sync tick, so anything written there from this server would vanish within ~30s.
    // Portal-posted ones (Team Leads/HR/SOM, added below) go in their own additive key instead
    // and get merged in here at read time - no risk of either side clobbering the other.
    const PUBLIC_ANNOUNCEMENTS_KEY = 'mtdkpi:public-announcements';
    if (parsed.pathname === '/api/my/announcements' && req.method === 'GET') {
      const [snapshot, publicAnnouncements, canManage] = await Promise.all([
        loadAnnouncementsSnapshot(),
        cloudStore.kvGetJson(PUBLIC_ANNOUNCEMENTS_KEY, []),
        canManageAnnouncements(identity, session.employeeName)
      ]);
      const announcements = [...(snapshot.announcements || []), ...publicAnnouncements]
        .filter(x => x.active !== false)
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
      return json(res, 200, { ok: true, announcements, canManage });
    }

    if (parsed.pathname === '/api/my/announcements' && req.method === 'POST') {
      if (!(await canManageAnnouncements(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Not authorized to post announcements.' });
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim();
      const contentHtml = String(body.body || '').trim();
      const imageBase64 = String(body.imageBase64 || '');
      if (!title || !contentHtml) return json(res, 400, { ok: false, error: 'Title and body are required.' });
      if (imageBase64 && !/^data:image\/(jpeg|png|webp);base64,/.test(imageBase64)) return json(res, 400, { ok: false, error: 'A valid image is required.' });
      if (imageBase64.length > MAX_REWARD_IMAGE_BASE64_LENGTH) return json(res, 400, { ok: false, error: 'Photo is too large.' });
      const now = new Date().toISOString();
      const announcement = { id: `PUB-ANN-${Date.now()}`, title, body: contentHtml, imageBase64, priority: body.priority === 'URGENT' ? 'URGENT' : 'NORMAL', active: true, postedBy: session.employeeName || identity, createdAt: now, updatedAt: now };
      const list = await cloudStore.kvGetJson(PUBLIC_ANNOUNCEMENTS_KEY, []);
      list.push(announcement);
      await cloudStore.kvSetJson(PUBLIC_ANNOUNCEMENTS_KEY, list);
      return json(res, 201, { ok: true, announcement });
    }

    const publicAnnouncementMatch = parsed.pathname.match(/^\/api\/my\/announcements\/([^/]+)$/);
    if (publicAnnouncementMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!(await canManageAnnouncements(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Not authorized to manage announcements.' });
      const id = decodeURIComponent(publicAnnouncementMatch[1]);
      if (!id.startsWith('PUB-ANN-')) return json(res, 403, { ok: false, error: 'This announcement was posted from the admin dashboard and can only be managed there.' });
      const list = await cloudStore.kvGetJson(PUBLIC_ANNOUNCEMENTS_KEY, []);
      const index = list.findIndex(x => x.id === id);
      if (index < 0) return json(res, 404, { ok: false, error: 'Announcement not found.' });
      if (req.method === 'DELETE') {
        list.splice(index, 1);
        await cloudStore.kvSetJson(PUBLIC_ANNOUNCEMENTS_KEY, list);
        return json(res, 200, { ok: true, deleted: id });
      }
      const body = await readJsonBody(req);
      const current = list[index];
      const title = String(body.title ?? current.title).trim();
      const contentHtml = String(body.body ?? current.body).trim();
      const imageBase64 = body.imageBase64 === undefined ? current.imageBase64 || '' : String(body.imageBase64 || '');
      if (!title || !contentHtml) return json(res, 400, { ok: false, error: 'Title and body are required.' });
      if (imageBase64 && !/^data:image\/(jpeg|png|webp);base64,/.test(imageBase64)) return json(res, 400, { ok: false, error: 'A valid image is required.' });
      if (imageBase64.length > MAX_REWARD_IMAGE_BASE64_LENGTH) return json(res, 400, { ok: false, error: 'Photo is too large.' });
      list[index] = { ...current, title, body: contentHtml, imageBase64, priority: body.priority === 'URGENT' ? 'URGENT' : 'NORMAL', active: body.active !== undefined ? Boolean(body.active) : current.active, updatedAt: new Date().toISOString() };
      await cloudStore.kvSetJson(PUBLIC_ANNOUNCEMENTS_KEY, list);
      return json(res, 200, { ok: true, announcement: list[index] });
    }

    if (parsed.pathname === '/api/my/draft-assist' && req.method === 'POST') {
      if (!(await canManageAnnouncements(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Not authorized to use this.' });
      if (!GROQ_API_KEY) return json(res, 503, { ok: false, error: 'AI assist is not configured yet - ask an admin to set GROQ_API_KEY.' });
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      const instructions = String(body.instructions || '').trim();
      if (!text) return json(res, 400, { ok: false, error: 'Type or paste some text first.' });
      // Wrap the content in explicit tags rather than just appending it after the instructions -
      // small fast models (Groq's llama-3.1-8b-instant) can otherwise get confused about where
      // the instructions end and the actual content begins, especially on short input, and
      // respond by asking for "the text" instead of just rephrasing what's already there.
      const instruction = instructions
        ? `Rephrase the text below according to these instructions: "${instructions}".`
        : `Rephrase the text below to fix grammar, spelling, and clarity, and improve the wording where it's awkward. Preserve its meaning, tone, and approximate length - this is not a rewrite.`;
      const prompt = `${instruction} The text to rephrase is everything between the <text> tags, even if it looks short, incomplete, or like a placeholder - always rephrase exactly what's there. Return ONLY the rephrased text with no <text> tags, no preamble, no markdown formatting, and no quotation marks around it.\n\n<text>\n${text}\n</text>`;
      try {
        const suggestion = await callGroq(prompt);
        return json(res, 200, { ok: true, suggestion });
      } catch (error) {
        return json(res, 502, { ok: false, error: `AI assist failed: ${error.message}` });
      }
    }

    if (parsed.pathname === '/api/my/generate-quiz' && req.method === 'POST') {
      if (!(await hasDirectReports(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Only a team lead can generate a quiz.' });
      if (!GROQ_API_KEY) return json(res, 503, { ok: false, error: 'AI assist is not configured yet - ask an admin to set GROQ_API_KEY.' });
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { ok: false, error: 'Add some content before generating a quiz.' });
      const prompt = `Generate exactly 3 multiple-choice quiz questions that test whether someone actually understood the policy/SOP text below - not trivia, comprehension. Each question needs exactly 4 answer options with exactly one correct. Base every question strictly on what the text says - never invent details it doesn't contain. Respond with ONLY this exact JSON shape, no markdown, no preamble: {"questions":[{"text":"...","options":[{"text":"...","correct":true},{"text":"...","correct":false},{"text":"...","correct":false},{"text":"...","correct":false}]}]}\n\n<text>\n${text}\n</text>`;
      try {
        const raw = await callGroq(prompt, { maxTokens: 1500, json: true });
        let parsedJson;
        try { parsedJson = JSON.parse(raw); } catch { return json(res, 502, { ok: false, error: 'AI returned an unreadable quiz - try again.' }); }
        const questions = sanitizeQuizQuestions(parsedJson.questions);
        if (!questions.length) return json(res, 502, { ok: false, error: 'AI did not return any usable questions - try again or add questions manually.' });
        return json(res, 200, { ok: true, questions });
      } catch (error) {
        return json(res, 502, { ok: false, error: `Quiz generation failed: ${error.message}` });
      }
    }

    if (parsed.pathname === '/api/my/mbr-review-insight' && req.method === 'POST') {
      if (!(await hasDirectReports(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Only a team lead can generate an MBR.' });
      const body = await readJsonBody(req);
      const draft = String(body.draft || '').trim();
      const format = body.format === 'json' ? 'json' : 'text';
      if (!draft) return json(res, 400, { ok: false, error: 'draft is required.' });
      // Second-pass fact-check, not a rewrite: Copilot (tsr-bot) already drafted this line in the
      // browser from a lean prompt; here it gets checked against the FULL underlying dataset by a
      // second model before it goes in the deck. Always resolves ok:true with the original draft
      // as a fallback - a stat line in an MBR should never fail to render just because Groq isn't
      // configured or is briefly down.
      if (!GROQ_API_KEY) return json(res, 200, { ok: true, reviewed: draft, reviewedBy: 'none' });
      const context = JSON.stringify(body.context ?? {}).slice(0, 16000);
      const instruction = format === 'json'
        ? 'You are fact-checking a drafted JSON object for a Monthly Business Review slide against the supporting data below. Verify every number, name, and claim in the draft matches the data. If something is wrong, unsupported, or omits something important the data shows, correct it. Keep the exact same JSON shape as the draft. Return ONLY the corrected JSON object, no markdown, no preamble.'
        : 'You are fact-checking a drafted sentence (max 2 sentences) for a Monthly Business Review slide against the supporting data below. Verify every number and name in the draft matches the data exactly. If it is fully accurate, return it as-is, optionally tightened for clarity. If anything is wrong or unsupported, rewrite it using ONLY the given data. Return ONLY the corrected sentence, no markdown, no preamble, no quotes.';
      const prompt = `${instruction}\n\nSUPPORTING DATA:\n${context}\n\nDRAFT:\n${draft}`;
      try {
        const reviewed = await callGroq(prompt, { maxTokens: format === 'json' ? 700 : 200, json: format === 'json' });
        return json(res, 200, { ok: true, reviewed, reviewedBy: 'groq' });
      } catch (error) {
        return json(res, 200, { ok: true, reviewed: draft, reviewedBy: 'none', error: error.message });
      }
    }

    if (parsed.pathname === '/api/my/kpi' && req.method === 'GET') {
      const [kpiResults, roster] = await Promise.all([loadKpiResultsSnapshot(), loadRosterSnapshot()]);
      const periods = kpiResults.periods || {};
      const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const dsatDisputes = await cloudStore.kvGetJson(DISPUTES_KEY, []);
      const currentPeriodSet = new Set(currentPeriodKeys(Object.keys(periods)));
      const results = Object.entries(periods)
        .filter(([period]) => currentPeriodSet.has(period))
        .flatMap(([period, rows]) => (rows || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === identity).map(x => ({ period, ...x })))
        .sort((a, b) => b.period.localeCompare(a.period))
        // Merged in fresh on every read, not trusted from any stored field on the row itself -
        // see buildDsatKpiAdjustment for why this can't be a value written at decide-time.
        .map(row => ({ ...row, disputeAdjustment: buildDsatKpiAdjustment(row, dsatDisputes.filter(d => d.status === 'APPROVED' && ptoLogic.cleanEmail(d.employeeEmail) === identity && d.period === row.period).length) }));
      const leaderName=String(signedInEmployee?.employeeName||session.employeeName||'').trim();
      const assignedMembers=scopedTeamMembers(roster,identity,session,session.employeeName);
      const memberEmails=new Set(assignedMembers.map(x=>ptoLogic.cleanEmail(x.employeeEmail)));
      // Separate from isTeamLeader on purpose - a Sr TSR gets Team Attendance access for whoever
      // names them in seniorTsrAssignment without also picking up Team Roster/Team Schedule/MBR/
      // Service Recovery/Team KPI, which all still gate on the narrower isTeamLeader below.
      const canManageTeamAttendance=assignedMembers.length>0||scopedTeamMembers(roster,identity,session,session.employeeName,true,false,true).length>0;
      const availablePeriods=[...currentPeriodSet].sort((a,b)=>b.localeCompare(a));
      const requestedPeriod=String(parsed.searchParams.get('period')||'');
      const latestTeamPeriod=(requestedPeriod&&periods[requestedPeriod]?requestedPeriod:availablePeriods.find(period=>(periods[period]||[]).some(x=>memberEmails.has(ptoLogic.cleanEmail(x.employeeEmail)))))||'';
      const periodResultsByEmail=new Map((latestTeamPeriod?(periods[latestTeamPeriod]||[]):[]).map(x=>[ptoLogic.cleanEmail(x.employeeEmail),x]));
      // Trainees are never run through KPI computation (they're tracked in the separate Training
      // system - see the TRAINING-role comment in applyPortalRoleView), so they'd otherwise show
      // up here as a permanent "No KPI result" row/Rep Goal Tracker card for their whole probation.
      const kpiScoredMembers=assignedMembers.filter(x=>x.kpiType!=='Trainee');
      const teamResults=kpiScoredMembers.map(member=>{
        const saved=periodResultsByEmail.get(ptoLogic.cleanEmail(member.employeeEmail));
        return saved
          ? {period:latestTeamPeriod,...saved}
          : {
              period:latestTeamPeriod,
              employeeEmail:ptoLogic.cleanEmail(member.employeeEmail),
              employeeName:member.employeeName||member.employeeEmail,
              teamLeadName:member.teamLeadName||leaderName,
              kpiType:member.kpiType||'',
              primaryChannel:member.primaryChannel||'',
              eligibleWorkdays:null,
              baseKpi:null,
              finalKpi:null,
              performanceStatus:'Not Rated',
              dataStatus:'No KPI result'
            };
      });
      const validTeamResults=teamResults.filter(x=>x.finalKpi!=null&&Number.isFinite(+x.finalKpi));
      let teamAverage=validTeamResults.length?validTeamResults.reduce((sum,x)=>sum+Number(x.finalKpi),0)/validTeamResults.length:null;
      let teamLeadName=assignedMembers.length?leaderName:(results[0]?.teamLeadName||''),teamSize=teamResults.length;
      if(!assignedMembers.length&&results.length){
        const latestPeriod=results[0].period,periodRows=periods[latestPeriod]||[],teammates=teamLeadName?periodRows.filter(x=>x.teamLeadName===teamLeadName&&x.finalKpi!=null&&Number.isFinite(+x.finalKpi)):[];
        teamSize=teammates.length;
        if(teamSize)teamAverage=teammates.reduce((sum,x)=>sum+Number(x.finalKpi),0)/teamSize;
      }
      return json(res,200,{ok:true,results,isTeamLeader:assignedMembers.length>0,canManageTeamAttendance,teamResults,teamPeriod:latestTeamPeriod,teamAverage,teamLeadName,teamSize,assignedMemberCount:assignedMembers.length,availablePeriods});
    }

    // Senior TSR EOD Jira activity: read-only visibility into AM tickets touched, commented on,
    // or handed off from PH JIRA Support to CRM/Website Request Team, day-by-day for the current
    // month. Informational only - never feeds KPI scoring. zendesk-proxy.js computes this (it's
    // the only server with Jira credentials) and syncs it here like every other cached snapshot.
    if (parsed.pathname === '/api/my/senior-jira-activity' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const me = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const previewingSeniorTsr = effectiveViewAsRole(identity, session) === 'SENIOR TSR';
      if ((!me || me.kpiType !== 'Senior TSR') && !previewingSeniorTsr) return json(res, 403, { ok: false, error: 'This view is only available to Senior TSRs.' });
      const snapshot = await loadSeniorJiraActivitySnapshot();
      const periods = snapshot.periods || {};
      const availableMonths = Object.keys(periods).sort((a, b) => b.localeCompare(a));
      const requestedMonth = String(parsed.searchParams.get('month') || '');
      const month = (requestedMonth && periods[requestedMonth]) ? requestedMonth : (availableMonths[0] || '');
      const period = periods[month] || { sourceAvailable: false, byEmail: {} };
      const days = period.byEmail?.[identity] || {};
      const dayKeys = Object.keys(days).sort((a, b) => b.localeCompare(a));
      const totals = { touched: 0, commented: 0, reassignedPhToCrm: 0 };
      for (const day of dayKeys) { totals.touched += days[day].touched.length; totals.commented += days[day].commented.length; totals.reassignedPhToCrm += days[day].reassignedPhToCrm.length; }
      return json(res, 200, {
        ok: true,
        month,
        availableMonths,
        generatedAt: period.generatedAt || '',
        sourceAvailable: Boolean(period.sourceAvailable),
        sourceError: period.sourceError || '',
        totals,
        days: dayKeys.map(day => ({ day, ...days[day] }))
      });
    }

    // Company-wide MTD summary across every active Senior TSR, regardless of team lead (the
    // 4 Senior TSRs each sit under a different team lead, so no team-scoped view shows all of
    // them together). Calls Accepted and Zendesk Tickets Updated come from the same KPI result
    // fields already computed for each Senior TSR's own score (bonus.accepted, tickets.unique);
    // JIRA Tickets Updated is a fresh dedupe of touched+commented ticket keys across the month,
    // since the Jira activity snapshot only stores per-day event lists, not a precomputed total.
    if (parsed.pathname === '/api/my/senior-tsr-summary' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const me = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const previewingSeniorTsr = effectiveViewAsRole(identity, session) === 'SENIOR TSR';
      if ((!me || me.kpiType !== 'Senior TSR') && !previewingSeniorTsr) return json(res, 403, { ok: false, error: 'This view is only available to Senior TSRs.' });

      const seniorTsrs = (roster.records || []).filter(x => x.active !== false && x.kpiType === 'Senior TSR');

      const kpiResults = await loadKpiResultsSnapshot();
      const kpiPeriods = kpiResults.periods || {};
      const latestKpiKey = currentPeriodKeys(Object.keys(kpiPeriods)).sort((a, b) => b.localeCompare(a))[0] || '';
      const latestKpiRows = kpiPeriods[latestKpiKey] || [];
      const kpiByEmail = new Map(latestKpiRows.map(r => [ptoLogic.cleanEmail(r.employeeEmail), r]));

      const jiraSnapshot = await loadSeniorJiraActivitySnapshot();
      const jiraPeriods = jiraSnapshot.periods || {};
      const jiraMonths = Object.keys(jiraPeriods).sort((a, b) => b.localeCompare(a));
      const requestedMonth = String(parsed.searchParams.get('month') || '');
      const jiraMonth = (requestedMonth && jiraPeriods[requestedMonth]) ? requestedMonth : (jiraMonths[0] || '');
      const jiraPeriod = jiraPeriods[jiraMonth] || { sourceAvailable: false, byEmail: {} };

      const rows = seniorTsrs.map(emp => {
        const email = ptoLogic.cleanEmail(emp.employeeEmail);
        const kpiRow = kpiByEmail.get(email) || null;
        const days = jiraPeriod.byEmail?.[email] || {};
        const jiraTicketKeys = new Set();
        for (const day of Object.values(days)) {
          for (const t of (day.touched || [])) if (t.ticketKey) jiraTicketKeys.add(t.ticketKey);
          for (const c of (day.commented || [])) if (c.ticketKey) jiraTicketKeys.add(c.ticketKey);
        }
        return {
          employeeEmail: email,
          employeeName: emp.employeeName,
          callsAccepted: kpiRow?.bonus?.accepted ?? null,
          zendeskTicketsUpdated: kpiRow?.tickets?.unique ?? null,
          jiraTicketsUpdated: jiraPeriod.sourceAvailable === false ? null : jiraTicketKeys.size
        };
      }).sort((a, b) => a.employeeName.localeCompare(b.employeeName));

      return json(res, 200, { ok: true, kpiPeriod: latestKpiKey, jiraMonth, sourceAvailable: Boolean(jiraPeriod.sourceAvailable), rows });
    }

    // Company-wide "who's currently in training" - visible to any signed-in user, not just the
    // Training Manager, since a team lead elsewhere or an admin previewing shouldn't need
    // Training Manager access (or the local admin dashboard's roster filter) just to see who's
    // still onboarding. No role gate at all, matching Site KPI's own broad visibility.
    if (parsed.pathname === '/api/site-trainees' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const trainees = (roster.records || []).filter(x => x.active !== false && x.kpiType === 'Trainee')
        .map(x => ({ employeeName: x.employeeName, employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), teamLeadName: x.teamLeadName, primaryChannel: x.primaryChannel, effectiveDate: x.effectiveDate || x.hireDate || '' }))
        .sort((a, b) => (a.effectiveDate || '').localeCompare(b.effectiveDate || ''));
      return json(res, 200, { ok: true, trainees });
    }

    if (parsed.pathname === '/api/my/site-metrics' && req.method === 'GET') {
      const siteMetricsData = await loadSiteMetricsSnapshot();
      const periods = siteMetricsData.periods || {};
      const availablePeriods = currentPeriodKeys(Object.keys(periods)).sort((a, b) => b.localeCompare(a));
      const requestedPeriod = String(parsed.searchParams.get('period') || '');
      const period = (requestedPeriod && periods[requestedPeriod]) ? requestedPeriod : (availablePeriods[0] || '');
      // Daily EOD history for the trend table - each stored period is a cumulative
      // month-to-date-through-that-day snapshot (that's what the cards above use), but "EOD"
      // means that single day's own activity, not blended with the rest of the month. Derive
      // it by subtracting the previous same-month day's cumulative counts, so day 1 of a month
      // (nothing earlier to subtract) and every day after it show that day alone.
      const sortedByDate = availablePeriods
        .map(key => ({ period: key, month: key.split('|')[0] || '', endDate: key.split('|')[1] || key, ...periods[key] }))
        .sort((a, b) => a.endDate.localeCompare(b.endDate));
      const history = sortedByDate.map((row, i) => {
        const prev = sortedByDate[i - 1];
        const sameMonthPrev = prev && prev.month === row.month ? prev : null;
        const storedDaily = row.daily || {};
        const storedDailyFinalized = !!row.lastUpdated && new Date(row.lastUpdated).getTime() >= easternEpochMs(row.endDate, 1440);
        const exactCallCompletion = storedDailyFinalized ? storedDaily.callCompletion || null : null; // always the calculated figure
        const exactLongCallRate = storedDailyFinalized ? storedDaily.longCallRate || null : null;
        const exactCsat = storedDailyFinalized ? storedDaily.csat || null : null;
        // No same-month day before this one: if it's the 1st, that cumulative IS the day's own
        // total already. Otherwise (e.g. the only entry captured for an older month, before
        // daily capture existed) there's no way to isolate that single day - it's really the
        // whole month's total, and isDailyIsolated:false says so for the UI to label honestly.
        if (!sameMonthPrev) {
          const isolated = row.endDate.endsWith('-01') && storedDailyFinalized;
          const callCompletion = exactCallCompletion || (isolated ? row.callCompletion : null);
          const longCallRate = exactLongCallRate || (isolated ? row.longCallRate : null);
          const csat = exactCsat || (isolated ? row.csat : null);
          return {
            ...row,
            isDailyIsolated: Boolean(callCompletion && longCallRate && csat),
            callCompletionIsolated: Boolean(callCompletion),
            longCallRateIsolated: Boolean(longCallRate),
            csatIsolated: Boolean(csat),
            callCompletion,longCallRate,csat
          };
        }
        // Subtracting cumulative MTD totals only isolates a single real day when (a) the
        // previous row is literally the calendar day right before this one - a gap (e.g. no
        // snapshot ever captured for an intervening day, confirmed live for 2026-09-19) means
        // the "delta" actually spans multiple days blended into one row, and (b) this row's
        // own snapshot was captured after its endDate's ET day had fully closed - a same-day
        // pull (confirmed live for 2026-09-18, captured 11:44 AM ET) only has a partial day's
        // calls in it and skews wildly. Either failing makes the isolated number meaningless
        // even when it's arithmetically non-negative, so both gate the same fallback path the
        // negative-delta checks below already use.
        const gapOk = daysBetweenDates(sameMonthPrev.endDate, row.endDate) === 1;
        const finalizedOk = !!row.lastUpdated && new Date(row.lastUpdated).getTime() >= easternEpochMs(row.endDate, 1440);
        const cc = row.callCompletion || {}, pcc = sameMonthPrev.callCompletion || {};
        const lcr = row.longCallRate || {}, plcr = sameMonthPrev.longCallRate || {};
        const cs = row.csat || {}, pcs = sameMonthPrev.csat || {};
        const totalInbound = (cc.totalInbound || 0) - (pcc.totalInbound || 0);
        const completedInbound = (cc.completedInbound || 0) - (pcc.completedInbound || 0);
        const accepted = (lcr.accepted || 0) - (plcr.accepted || 0);
        const longCalls = (lcr.longCalls || 0) - (plcr.longCalls || 0);
        const good = (cs.good || 0) - (pcs.good || 0);
        const bad = (cs.bad || 0) - (pcs.bad || 0);
        // A cumulative month-to-date total can only hold steady or grow as the month goes on -
        // a negative delta here means the stored MTD snapshot for this day (or the one before
        // it) is inconsistent with the other, e.g. a refresh ran before the labeled day had
        // fully elapsed, or Zendesk's own data changed between the two snapshots being
        // captured (e.g. late-arriving CSAT survey responses backfilled an earlier day's
        // snapshot after a later day's had already been captured and never got a matching
        // re-refresh). Subtracting two negatives previously produced a false "100%" on
        // 2026-08-08 (1220 total that day vs. 1244 the day before) - fall back to that day's
        // own raw cumulative rather than trust arithmetic on numbers that can't both be right.
        // Each of the 3 metrics is checked and falls back independently - a CSAT-only staleness
        // issue (confirmed live on 2026-08-15: good/bad went 307/27 -> 305/26 day-over-day)
        // otherwise blanked out an unrelated, perfectly valid Call Completion/Long Call Rate
        // isolation for that same day.
        const callCompletionOk = gapOk && finalizedOk && totalInbound >= 0 && completedInbound >= 0;
        const longCallRateOk = gapOk && finalizedOk && accepted >= 0 && longCalls >= 0;
        const csatOk = gapOk && finalizedOk && good >= 0 && bad >= 0;
        const callCompletion = exactCallCompletion || (callCompletionOk
          ? { totalInbound, completedInbound, rate: totalInbound ? completedInbound / totalInbound * 100 : null }
          : null);
        const longCallRate = exactLongCallRate || (longCallRateOk
          ? { accepted, longCalls, rate: accepted ? longCalls / accepted * 100 : null }
          : null);
        const csat = exactCsat || (csatOk
          ? { good, bad, rate: (good + bad) ? good / (good + bad) * 100 : null }
          : null);
        return {
          period: row.period, endDate: row.endDate, lastUpdated: row.lastUpdated,
          isDailyIsolated: Boolean(callCompletion && longCallRate && csat),
          callCompletionIsolated: Boolean(callCompletion),
          longCallRateIsolated: Boolean(longCallRate),
          csatIsolated: Boolean(csat),
          callCompletion,longCallRate,csat
        };
      });
      // Onsite/WFH/Present headcount per day, so a dip or improvement in the metrics above can
      // be checked against the day's work-setup mix. Attendance is entered per-date regardless
      // of which "month|endDate" period it was saved under, so flatten every period's per-email
      // per-date codes into a single date->email->code map (later-saved periods win on
      // conflict) rather than requiring an exact period-key match with the site-metrics rows.
      // A LATE entry is stored as an object ({status:'LATE', minutesLate, location}), every
      // other code as a plain string - unwrap to {code, location} uniformly so the tally below
      // never compares a string to an object (which silently drops the entry, matching neither
      // branch).
      const attendanceData = await loadAttendanceSnapshot();
      const attendanceByDate = new Map();
      for (const key of Object.keys(attendanceData.periods || {}).sort()) {
        const byEmail = attendanceData.periods[key] || {};
        for (const email of Object.keys(byEmail)) {
          for (const [date, raw] of Object.entries(byEmail[email] || {})) {
            const code = raw && typeof raw === 'object' ? raw.status : raw;
            const location = raw && typeof raw === 'object' ? raw.location : null;
            if (!attendanceByDate.has(date)) attendanceByDate.set(date, new Map());
            attendanceByDate.get(date).set(email, { code, location });
          }
        }
      }
      const historyWithAttendance = history.map(row => {
        const codesForDay = attendanceByDate.get(row.endDate);
        let onsite = 0, wfh = 0, late = 0, plannedOut = 0, unplannedOut = 0;
        // A late entry now records where that employee actually worked, so it counts toward
        // Onsite/WFH like any other present day - Late is a separate tardiness indicator on
        // top of that, not a third location bucket. Older entries saved before this field
        // existed (and any future one somehow missing it) have no location on file; default
        // those to Onsite for now rather than dropping them from the headcount entirely.
        if (codesForDay) for (const { code, location } of codesForDay.values()) {
          if (code === 'ONSITE') onsite++;
          else if (code === 'WFH') wfh++;
          else if (code === 'LATE') {
            late++;
            if (location === 'WFH') wfh++;
            else onsite++;
          }
          else if (PLANNED_OUT_CODES.has(code)) plannedOut++;
          else if (UNPLANNED_OUT_CODES.has(code)) unplannedOut++;
        }
        return { ...row, attendance: { onsite, wfh, present: onsite + wfh, late, plannedOut, unplannedOut } };
      });
      return json(res, 200, { ok: true, period, siteMetrics: period ? periods[period] : null, availablePeriods, history: historyWithAttendance });
    }

    if (parsed.pathname === '/api/my/notifications' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const leaderName = String(signedInEmployee?.employeeName || session.employeeName || '').trim();
      const leaderEmail = ptoLogic.cleanEmail(signedInEmployee?.employeeEmail || identity);
      const assignedMembers = (roster.records || []).filter(x => x.active !== false && ptoLogic.cleanEmail(x.employeeEmail) !== identity && (ptoLogic.cleanEmail(x.teamLeadEmail) === leaderEmail || String(x.teamLeadName || '').trim() === leaderName));
      const todayParts = easternDateParts(new Date());
      const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
      const birthdays = assignedMembers
        .map(m => { const info = nextBirthdayInfo(m.birthday, today); return info ? { employeeEmail: ptoLogic.cleanEmail(m.employeeEmail), employeeName: m.employeeName, ...info } : null; })
        .filter(Boolean).filter(x => x.daysUntil <= 30)
        .sort((a, b) => a.daysUntil - b.daysUntil);
      const probationInfo = assignedMembers
        .map(m => { const info = probationEvalInfo(m.hireDate, today); return info ? { employeeEmail: ptoLogic.cleanEmail(m.employeeEmail), employeeName: m.employeeName, hireDate: m.hireDate, ...info } : null; })
        .filter(Boolean);
      // A Month 2/3/4 evaluation already filed (SENT or ACKNOWLEDGED) in the portal clears its
      // own due reminder here - Month 1 has no fillable form yet, so it always stays reminder-only.
      const filedEvaluationsData = await loadEvaluations();
      const filedEvaluationKeys = new Set((filedEvaluationsData.records || []).filter(x => x.status !== 'DRAFT').map(x => `${ptoLogic.cleanEmail(x.employeeEmail)}|${x.evaluationPeriod}`));
      const evaluations = probationInfo.filter(x => x.evalMonth < 5 && !filedEvaluationKeys.has(`${x.employeeEmail}|Month ${x.evalMonth}`)).sort((a, b) => a.daysUntilDue - b.daysUntilDue);
      // Month 5 is the regularization decision itself, not just another monthly check-in -
      // called out as its own, more prominent list rather than buried in "evaluations".
      const regularizations = probationInfo.filter(x => x.evalMonth === 5).sort((a, b) => a.daysUntilDue - b.daysUntilDue);
      const anniversaries = assignedMembers
        .map(m => { const info = nextAnniversaryInfo(m.hireDate, today); return info ? { employeeEmail: ptoLogic.cleanEmail(m.employeeEmail), employeeName: m.employeeName, ...info } : null; })
        .filter(Boolean).filter(x => x.daysUntil <= 30)
        .sort((a, b) => a.daysUntil - b.daysUntil);

      const [schedules, attendance, kpiResults, pto, ptoAccess] = await Promise.all([
        loadScheduleSnapshot(), loadAttendanceSnapshot(), loadKpiResultsSnapshot(), loadPto(), ptoReviewAccess(identity, session.employeeName)
      ]);

      // KPI performance: flag anyone currently Watch/Intervention, or whose tier dropped
      // from their prior rated period - lets a lead step in before it hits a formal review.
      const periodsSorted = Object.keys(kpiResults.periods || {}).sort((a, b) => b.localeCompare(a));
      const kpiAlerts = assignedMembers.map(m => {
        const email = ptoLogic.cleanEmail(m.employeeEmail);
        const rated = periodsSorted.map(p => { const row = (kpiResults.periods[p] || []).find(r => ptoLogic.cleanEmail(r.employeeEmail) === email && r.finalKpi != null); return row ? { ...row, period: row.period || p } : null; }).filter(Boolean);
        if (!rated.length) return null;
        const [latest, previous] = rated;
        const latestTier = PERFORMANCE_TIER[latest.performanceStatus] ?? null;
        const previousTier = previous ? (PERFORMANCE_TIER[previous.performanceStatus] ?? null) : null;
        const isLow = latestTier != null && latestTier <= PERFORMANCE_TIER.Watch;
        const dropped = latestTier != null && previousTier != null && latestTier < previousTier;
        if (!isLow && !dropped) return null;
        return { employeeEmail: email, employeeName: m.employeeName, period: latest.period, finalKpi: latest.finalKpi, performanceStatus: latest.performanceStatus, previousPerformanceStatus: previous?.performanceStatus || null, dropped };
      }).filter(Boolean);

      // Attendance red flags: this month only, computed directly from raw entries (same
      // source MTD_Attendance_Eligible_Workdays.html's own late/missing counts use) rather
      // than attendanceSummaries.json, since that stored summary doesn't carry a lateDays
      // count today.
      const monthStart = `${today.slice(0, 7)}-01`;
      const priorDates = ptoLogic.dateRange(monthStart, today).filter(d => d < today);
      const attendanceFlags = assignedMembers.map(m => {
        const email = ptoLogic.cleanEmail(m.employeeEmail);
        let lateCount = 0, missingCount = 0;
        for (const date of ptoLogic.dateRange(monthStart, today)) {
          const code = ptoLogic.attendanceCodeOnDate(attendance, email, date);
          if (code === 'LATE') lateCount++;
        }
        for (const date of priorDates) {
          const resolved = ptoLogic.scheduleForDate(schedules, email, date);
          const eligible = !resolved.missingSchedule && Boolean(resolved.template) && !resolved.template.off;
          if (!eligible) continue;
          if (!ptoLogic.attendanceCodeOnDate(attendance, email, date)) missingCount++;
        }
        if (lateCount < 3 && missingCount < 1) return null;
        return { employeeEmail: email, employeeName: m.employeeName, lateCount, missingCount };
      }).filter(Boolean);

      const pendingApprovalRequests = (pto.requests || []).filter(request => request.status !== 'DRAFT' && canReviewPtoRequest(ptoAccess, request) && ['SUBMITTED', 'PENDING'].includes(request.status));
      const pendingApprovals = pendingApprovalRequests.length;
      const pendingApprovalIds = pendingApprovalRequests.map(r => r.requestId);

      // Coaching follow-ups due: reminds BOTH sides of a coaching session - the employee
      // (their own upcoming/overdue follow-up) and the team lead who created it - so
      // neither has to remember to check back on their own. "Due" = within 7 days,
      // including overdue (negative daysUntil), on any session that's actually been sent.
      const coaching = await loadCoaching();
      const daysUntil = (dateStr) => {
        const [y1, m1, d1] = dateStr.split('-').map(Number);
        const [y2, m2, d2] = today.split('-').map(Number);
        return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000);
      };
      const dueCoachingFollowUps = (coaching.records || [])
        .filter(r => r.targetFollowUpDate && ['SENT', 'ACKNOWLEDGED'].includes(r.status))
        .map(r => ({ ...r, daysUntil: daysUntil(r.targetFollowUpDate) }))
        .filter(r => r.daysUntil <= 7);
      const myCoachingFollowUps = dueCoachingFollowUps
        .filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity)
        .map(r => ({ coachingId: r.coachingId, teamLeadName: r.teamLeadName, category: r.category, followUpDate: r.targetFollowUpDate, daysUntil: r.daysUntil }))
        .sort((a, b) => a.daysUntil - b.daysUntil);
      const teamCoachingFollowUps = dueCoachingFollowUps
        .filter(r => ptoLogic.cleanEmail(r.teamLeadEmail) === identity)
        .map(r => ({ coachingId: r.coachingId, employeeName: r.employeeName, category: r.category, followUpDate: r.targetFollowUpDate, daysUntil: r.daysUntil }))
        .sort((a, b) => a.daysUntil - b.daysUntil);

      // Disciplinary: reminds whoever holds the next action on a case so nothing sits
      // waiting unnoticed - the employee whose case was just decided (needs to sign), the
      // Senior Operations Manager (cases awaiting pre-review), and HR (cases awaiting the
      // final decision).
      const disciplinaryData = await loadDisciplinary();
      const disciplinaryAccess = await disciplinaryReviewAccess(identity, session.employeeName);
      const myDisciplinaryPending = (disciplinaryData.records || [])
        .filter(r => r.status === 'DECIDED' && ptoLogic.cleanEmail(r.employeeEmail) === identity)
        .map(r => ({ violationId: r.violationId, category: r.category, finalTier: r.finalTier, finalSanction: r.finalSanction, sanctionDate: r.sanctionDate }))
        .sort((a, b) => String(a.sanctionDate || '').localeCompare(String(b.sanctionDate || '')));
      const disciplinaryPreReviewPending = disciplinaryAccess.canPreDecide
        ? (disciplinaryData.records || []).filter(r => r.status === 'FILED')
          .map(r => ({ violationId: r.violationId, employeeName: r.employeeName, category: r.category, tier: r.tier, infractionDate: r.infractionDate }))
          .sort((a, b) => a.infractionDate.localeCompare(b.infractionDate))
        : [];
      const disciplinaryDecisionPending = disciplinaryAccess.canDecide
        ? (disciplinaryData.records || []).filter(r => r.status === 'PRE_DECIDED')
          .map(r => ({ violationId: r.violationId, employeeName: r.employeeName, category: r.category, preTier: r.preTier, infractionDate: r.infractionDate }))
          .sort((a, b) => a.infractionDate.localeCompare(b.infractionDate))
        : [];

      // LoftIQ unread: same "unread since last viewed" idea as lastSeenVersion already uses for
      // the changelog, just scoped per employee instead of per portal version - counts every
      // assistant answer across all of this employee's own scoped threads that landed after they
      // last opened the LoftIQ tab. No new notification system, just one more field here.
      const [myLoftIqThreads, loftIqLastViewedMap] = await Promise.all([loadMyLoftIqThreads(identity), cloudStore.kvGetJson(LOFTIQ_LAST_VIEWED_KEY, {})]);
      const loftIqLastViewed = loftIqLastViewedMap[identity] || '';
      const loftIqUnread = Object.values(myLoftIqThreads).reduce((sum, thread) => sum + (thread.messages || []).filter(m => m.role === 'assistant' && m.at > loftIqLastViewed).length, 0);

      return json(res, 200, { ok: true, isTeamLeader: assignedMembers.length > 0, asOfDate: today, birthdays, evaluations, regularizations, anniversaries, kpiAlerts, attendanceFlags, pendingApprovals, pendingApprovalIds, myCoachingFollowUps, teamCoachingFollowUps, myDisciplinaryPending, disciplinaryPreReviewPending, disciplinaryDecisionPending, loftIqUnread });
    }

    // --- LoftIQ: the portal's own Copilot-backed Q&A bot. Copilot itself is only reachable from
    // a browser on Lofty's network (see qa-dsat-service.js's copilotDirectFetch), so exactly like
    // DSAT Review's AI triage, the actual chat call happens client-side - this server's job is
    // (1) assembling a real-data context to ground the answer, strictly scoped to the REAL
    // identity (never effectiveViewAsRole - "View As" must never change what LoftIQ can see), and
    // (2) persisting the resulting exchange so a record-scoped conversation survives a reload.
    // Each employee's conversations live under their own key, so opening Lotti reads one small record instead of everyone's history.
    // The first time someone is seen, whatever they had in the old shared record is copied across (the old record is left untouched).
    // (function declarations, not consts: the notifications route above calls these before this point in the handler runs)
    function loftIqUserKey(id) { return `mtdkpi:loftiq-conv:${id}`; }
    async function loadMyLoftIqThreads(id) {
      const mine = await cloudStore.kvGetJson(loftIqUserKey(id), null);
      if (mine) return mine;
      const legacy = await cloudStore.kvGetJson(LOFTIQ_CONVERSATIONS_KEY, {});
      const threads = { ...(legacy[id] || {}) };
      // The old single general chat becomes a named conversation so an empty id can always mean "open my latest".
      if (threads['general:']) { const t = threads['general:']; delete threads['general:']; t.scopeId = 'legacy'; threads['general:legacy'] = t; }
      await cloudStore.kvSetJson(loftIqUserKey(id), threads);
      return threads;
    }
    function saveMyLoftIqThreads(id, threads) { return cloudStore.kvSetJson(loftIqUserKey(id), threads); }
    const LOFTIQ_MAX_CONVERSATIONS = 30;
    function loftIqScopeKey(scopeType, scopeId) { return `${scopeType || 'general'}:${scopeId || ''}`; }

    if (parsed.pathname === '/api/my/loftiq/context' && req.method === 'GET') {
      // LoftIQ's whole context is "everything the signed-in employee can already see about
      // themselves elsewhere in this portal" - Profile, KPI, Schedule, Attendance, PTO,
      // Coaching, Disciplinary, Alignment, DSAT disputes, Points/Rewards, Announcements, and
      // company-wide Site KPI (visible to everyone regardless of role) - plus a `team` block
      // for anyone who actually leads a team. It never reaches into another employee's own
      // personal data; the `team` block is built only from data a real lead already has
      // legitimate access to (Team KPI, Team Attendance, Team Coaching, Service Recovery).
      const [roster, kpiResults, pto, coaching, disputes, disciplinary, alignment, schedules, attendance, points, redemptions, announcementSnapshot, publicAnnouncements, siteMetricsData] = await Promise.all([
        loadRosterSnapshot(), loadKpiResultsSnapshot(), loadPto(), loadCoaching(), cloudStore.kvGetJson(DISPUTES_KEY, []),
        loadDisciplinary(), loadAlignment(), loadScheduleSnapshot(), loadAttendanceSnapshot(), computeAllPoints(),
        cloudStore.kvGetJson(REWARD_REDEMPTIONS_KEY, []), loadAnnouncementsSnapshot(), cloudStore.kvGetJson('mtdkpi:public-announcements', []), loadSiteMetricsSnapshot()
      ]);
      const me = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const todayParts = easternDateParts(new Date());
      const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
      const monthStart = `${today.slice(0, 7)}-01`;

      const periodsSorted = Object.keys(kpiResults.periods || {}).sort((a, b) => b.localeCompare(a));
      const myKpiRows = periodsSorted.map(p => (kpiResults.periods[p] || []).find(r => ptoLogic.cleanEmail(r.employeeEmail) === identity)).filter(Boolean);
      // Last 3 rated periods, not just the latest - "why did my KPI drop" needs something to
      // compare the latest period against, which a single snapshot can never answer.
      const kpiHistory = myKpiRows.slice(0, 3).map(row => ({ period: row.period, finalKpi: row.finalKpi, performanceStatus: row.performanceStatus, csat: row.csat || null, calls: row.calls || null, tickets: row.tickets || null, lcr: row.lcr || null }));
      const myPtoRequests = (pto.requests || []).filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity && r.status !== 'DRAFT');
      const myCoaching = (coaching.records || []).filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity && r.status !== 'DRAFT');
      const myDisputes = disputes.filter(d => ptoLogic.cleanEmail(d.employeeEmail) === identity);
      const myDisciplinary = (disciplinary.records || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === identity && ['DECIDED', 'ACKNOWLEDGED'].includes(x.status));
      const myAlignment = (alignment.records || []).filter(x => x.status === 'APPROVED' && (x.targetEmployees || []).some(t => ptoLogic.cleanEmail(t.employeeEmail) === identity));

      // Upcoming schedule: next 30 days (not just 7) - a question like "can I file PTO on the
      // 28th" is usually asked with a couple weeks' notice, and a 7-day window made every such
      // question fail even for the one thing this data COULD answer (is that even a scheduled
      // workday). This still can't answer PTO *capacity/staffing* eligibility for a future date
      // (that's a live per-request forecast - see /api/pto/forecast - not something to
      // pre-compute for every possible date), so the prompt below tells LoftIQ to say what it
      // does know (scheduled or not) and point to PTO Requests for the real capacity check.
      const scheduleWindowEnd = new Date(`${today}T12:00:00Z`);
      scheduleWindowEnd.setUTCDate(scheduleWindowEnd.getUTCDate() + 29);
      const upcomingSchedule = ptoLogic.dateRange(today, scheduleWindowEnd.toISOString().slice(0, 10)).map(date => {
        const resolved = ptoLogic.scheduleForDate(schedules, identity, date);
        const t = resolved.template;
        // exactActivities (lunch/break blocks with real start/end times) resolved the exact same
        // way /api/my/schedule does - LoftIQ was answering "what time is my lunch" by saying it
        // didn't have that data, when the schedule actually carries it, it just wasn't being
        // passed through here.
        const exactActivities = t?.off ? [] : (resolved.override ? (resolved.override.exactActivities || []) : (resolved.record?.exactActivities?.[resolved.weekday] || []));
        return { date, weekday: resolved.weekday, off: t ? Boolean(t.off) : null, shiftStartEastern: t?.off ? null : (t?.shiftStartEastern || null), shiftEndEastern: t?.off ? null : (t?.shiftEndEastern || null), breaks: exactActivities.map(a => ({ activity: a.activityId, startTime: a.startTime, endTime: a.endTime })) };
      });

      // This month's attendance, summarized as code counts (not a day-by-day dump) - enough
      // to answer "how many times was I late" without the prompt ballooning on a full calendar.
      const attendanceByCode = {};
      for (const date of ptoLogic.dateRange(monthStart, today)) {
        const code = ptoLogic.attendanceCodeOnDate(attendance, identity, date);
        if (code) attendanceByCode[code] = (attendanceByCode[code] || 0) + 1;
      }

      const myEarned = points.byEmployee[identity]?.allTime.total || 0;
      const mySpent = redemptions.filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity && r.status === 'APPROVED').reduce((sum, r) => sum + r.pointCost, 0);

      const recentAnnouncements = [...(announcementSnapshot.announcements || []), ...publicAnnouncements]
        .filter(x => x.active !== false)
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
        .slice(0, 3)
        .map(a => ({ title: a.title, createdAt: a.createdAt }));

      const siteAvailablePeriods = currentPeriodKeys(Object.keys(siteMetricsData.periods || {})).sort((a, b) => b.localeCompare(a));
      const latestSitePeriod = siteAvailablePeriods[0] || '';
      const latestSiteRow = latestSitePeriod ? siteMetricsData.periods[latestSitePeriod] : null;
      const companyKpi = latestSiteRow ? { period: latestSitePeriod, callCompletionRate: latestSiteRow.callCompletion?.rate ?? null, longCallRate: latestSiteRow.longCallRate?.rate ?? null, csatRate: latestSiteRow.csat?.rate ?? null } : null;

      // Team block: only for an employee who actually leads a team (same scopedTeamMembers
      // check /api/my/kpi's own isTeamLeader flag already uses) - built entirely from data that
      // lead already has legitimate access to elsewhere (Team KPI, Team Attendance, Team
      // Coaching, Service Recovery), never from another rep's own personal tab. Kept as its own
      // `team` key (never merged into the top-level fields above) so the prompt can tell the
      // model this is aggregate/team data, not the asking employee's personal record.
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName);
      let team = null;
      if (assignedMembers.length) {
        const memberEmails = new Set(assignedMembers.map(x => ptoLogic.cleanEmail(x.employeeEmail)));
        const teamPeriod = periodsSorted.find(p => (kpiResults.periods[p] || []).some(x => memberEmails.has(ptoLogic.cleanEmail(x.employeeEmail)))) || '';
        const periodRows = teamPeriod ? (kpiResults.periods[teamPeriod] || []) : [];
        const teamRows = assignedMembers.map(m => periodRows.find(x => ptoLogic.cleanEmail(x.employeeEmail) === ptoLogic.cleanEmail(m.employeeEmail))).filter(Boolean);
        const teamAverage = teamRows.length ? Math.round((teamRows.reduce((sum, x) => sum + Number(x.finalKpi || 0), 0) / teamRows.length) * 10) / 10 : null;
        const performanceBreakdown = {};
        teamRows.forEach(r => { performanceBreakdown[r.performanceStatus] = (performanceBreakdown[r.performanceStatus] || 0) + 1; });
        // Named, not just tallied - "who needs coaching based on KPI" is unanswerable from a
        // {Watch:2,Intervention:1} count alone. Without this, LoftIQ correctly refused to guess
        // names it couldn't see (confirmed live) rather than making them up, which was the
        // right call given what it had - but the fix is giving it the real per-member list, not
        // loosening the "don't invent" rule.
        // csatGoodNeededFor95/lcrShortCallsNeededBelow5 mirror goodNeededFor95/
        // shortCallsNeededBelow5 in pto-public.html exactly (the Rep Goal Tracker on the KPI
        // Scores tab) - a real question ("how many good ratings does X need for 95%") was
        // otherwise unanswerable because this per-rep goal math lived only client-side.
        const teamMembers = teamRows.map(r => {
          const good = Number(r.csat?.good || 0), bad = Number(r.csat?.bad || 0), surveys = good + bad;
          const csatGoodNeededFor95 = surveys ? Math.max(0, 19 * bad - good) : null;
          const accepted = Number(r.lcr?.accepted || 0), longCalls = Number(r.lcr?.longCalls || 0);
          const lcrShortCallsNeededBelow5 = accepted ? Math.max(0, 20 * longCalls - accepted + 1) : null;
          return {
            employeeName: r.employeeName, kpiType: r.kpiType, finalKpi: r.finalKpi, performanceStatus: r.performanceStatus,
            csatGood: good, csatBad: bad, csatRate: surveys ? Math.round((good / surveys) * 1000) / 10 : null, csatGoodNeededFor95,
            longCallsAccepted: accepted, longCalls, lcrRate: accepted ? Math.round((longCalls / accepted) * 1000) / 10 : null, lcrShortCallsNeededBelow5
          };
        });

        const priorDates = ptoLogic.dateRange(monthStart, today).filter(d => d < today);
        const attendanceFlags = assignedMembers.map(m => {
          const email = ptoLogic.cleanEmail(m.employeeEmail);
          let lateCount = 0, missingCount = 0;
          for (const date of ptoLogic.dateRange(monthStart, today)) { if (ptoLogic.attendanceCodeOnDate(attendance, email, date) === 'LATE') lateCount++; }
          for (const date of priorDates) {
            const resolved = ptoLogic.scheduleForDate(schedules, email, date);
            const eligible = !resolved.missingSchedule && Boolean(resolved.template) && !resolved.template.off;
            if (!eligible) continue;
            if (!ptoLogic.attendanceCodeOnDate(attendance, email, date)) missingCount++;
          }
          if (lateCount < 3 && missingCount < 1) return null;
          return { employeeName: m.employeeName, lateCount, missingCount };
        }).filter(Boolean);

        const daysUntil = (dateStr) => {
          const [y1, m1, d1] = dateStr.split('-').map(Number);
          const [y2, m2, d2] = today.split('-').map(Number);
          return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000);
        };
        const coachingFollowUpsDue = (coaching.records || [])
          .filter(r => r.targetFollowUpDate && ['SENT', 'ACKNOWLEDGED'].includes(r.status) && ptoLogic.cleanEmail(r.teamLeadEmail) === identity)
          .map(r => ({ employeeName: r.employeeName, category: r.category, followUpDate: r.targetFollowUpDate, daysUntil: daysUntil(r.targetFollowUpDate) }))
          .filter(r => r.daysUntil <= 7)
          .sort((a, b) => a.daysUntil - b.daysUntil);

        const { tickets: srTickets } = await loadServiceRecoveryPeriodData('');
        const myTickets = srTickets.filter(t => memberEmails.has(ptoLogic.cleanEmail(t.employeeEmail)));
        const rate = (n, total) => total ? Math.round((n / total) * 1000) / 10 : null;
        const serviceRecovery = myTickets.length ? {
          total: myTickets.length,
          followUp24hRate: rate(myTickets.filter(t => t.contactedWithin24h).length, myTickets.length),
          recovered7dRate: rate(myTickets.filter(t => t.recoveredWithin7d).length, myTickets.length)
        } : null;

        team = { teamSize: assignedMembers.length, teamPeriod, teamAverage, performanceBreakdown, teamMembers, attendanceFlags, coachingFollowUpsDue, serviceRecovery };
      }

      const context = {
        employeeName: me?.employeeName || session.employeeName || '',
        kpiType: me?.kpiType || '',
        jobTitle: me?.jobTitle || '',
        hireDate: me?.hireDate || '',
        teamLeadName: me?.teamLeadName || '',
        kpiHistory,
        upcomingSchedule,
        attendanceThisMonth: attendanceByCode,
        ptoRequests: myPtoRequests.map(r => ({ requestId: r.requestId, status: r.status, requestType: r.requestType, date: r.date, reason: r.reason })),
        coachingSessions: myCoaching.map(r => ({ coachingId: r.coachingId, category: r.category, status: r.status, coachingDate: r.coachingDate, targetFollowUpDate: r.targetFollowUpDate || null })),
        disciplinaryRecords: myDisciplinary.map(r => ({ category: r.category, finalTier: r.finalTier, finalSanction: r.finalSanction, sanctionDate: r.sanctionDate })),
        alignmentRecords: myAlignment.map(r => ({ title: r.title, category: r.category, dueDate: r.dueDate, acknowledged: Boolean(r.acknowledgments?.[identity]) })),
        dsatDisputes: myDisputes.map(d => ({ id: d.id, ticketId: d.ticketId, status: d.status, period: d.period })),
        pointsBalance: { earned: myEarned, spent: mySpent, balance: myEarned - mySpent },
        recentAnnouncements,
        companyKpi,
        isTeamLead: assignedMembers.length > 0,
        team
      };
      return json(res, 200, { ok: true, context });
    }

    if (parsed.pathname === '/api/my/loftiq/thread' && req.method === 'GET') {
      const scopeType = String(parsed.searchParams.get('scopeType') || 'general');
      const scopeId = String(parsed.searchParams.get('scopeId') || '');
      const mine = await loadMyLoftIqThreads(identity);
      // scopeId "latest" (general chat only) means "reopen whichever conversation I used last".
      if (scopeType === 'general' && scopeId === 'latest') {
        const recent = Object.values(mine).filter(t => t.scopeType === 'general' && (t.messages || []).length).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
        return json(res, 200, { ok: true, thread: recent || { scopeType: 'general', scopeId: '', messages: [] } });
      }
      const thread = mine[loftIqScopeKey(scopeType, scopeId)] || { scopeType, scopeId, messages: [] };
      return json(res, 200, { ok: true, thread });
    }

    // The conversation history list (newest first): general chats only; record-scoped threads (DSAT review etc.) stay with their records.
    if (parsed.pathname === '/api/my/loftiq/conversations' && req.method === 'GET') {
      const mine = await loadMyLoftIqThreads(identity);
      const conversations = Object.values(mine).filter(t => t.scopeType === 'general' && (t.messages || []).length).map(t => ({
        scopeId: t.scopeId || '',
        title: String(t.title || (t.messages.find(m => m.role === 'user') || {}).content || 'Conversation').replace(/\s+/g, ' ').slice(0, 80),
        updatedAt: t.updatedAt || (t.messages[t.messages.length - 1] || {}).at || '',
        count: Math.floor(t.messages.length / 2)
      })).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return json(res, 200, { ok: true, conversations });
    }

    if (parsed.pathname === '/api/my/loftiq/save-exchange' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const scopeType = String(body.scopeType || 'general').slice(0, 40);
      const scopeId = String(body.scopeId || '').slice(0, 80);
      const question = String(body.question || '').trim().slice(0, 2000);
      const answer = String(body.answer || '').trim().slice(0, 6000);
      if (!question || !answer) return json(res, 400, { ok: false, error: 'question and answer are required.' });
      const mine = await loadMyLoftIqThreads(identity);
      const key = loftIqScopeKey(scopeType, scopeId);
      if (!mine[key]) mine[key] = { scopeType, scopeId, messages: [] };
      const now = new Date().toISOString();
      if (!mine[key].title) mine[key].title = question.replace(/\s+/g, ' ').slice(0, 80);
      mine[key].messages.push({ role: 'user', content: question, at: now });
      mine[key].messages.push({ role: 'assistant', content: answer, at: now });
      mine[key].updatedAt = now;
      // History is capped per person: past the limit the oldest general conversations are dropped.
      const generalKeys = Object.keys(mine).filter(k => mine[k].scopeType === 'general').sort((a, b) => String(mine[b].updatedAt || '').localeCompare(String(mine[a].updatedAt || '')));
      generalKeys.slice(LOFTIQ_MAX_CONVERSATIONS).forEach(k => { if (k !== key) delete mine[k]; });
      // Keep each scoped thread bounded rather than growing forever - the most recent exchanges
      // are what both the AI context-stuffing and the UI actually need.
      if (mine[key].messages.length > 40) mine[key].messages = mine[key].messages.slice(-40);
      await saveMyLoftIqThreads(identity, mine);
      return json(res, 200, { ok: true, thread: mine[key] });
    }

    if (parsed.pathname === '/api/my/loftiq/clear-thread' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const scopeType = String(body.scopeType || 'general').slice(0, 40);
      const scopeId = String(body.scopeId || '').slice(0, 80);
      const mine = await loadMyLoftIqThreads(identity);
      const key = loftIqScopeKey(scopeType, scopeId);
      if (mine[key]) {
        delete mine[key];
        await saveMyLoftIqThreads(identity, mine);
      }
      return json(res, 200, { ok: true });
    }

    if (parsed.pathname === '/api/my/loftiq/mark-viewed' && req.method === 'POST') {
      const lastViewed = await cloudStore.kvGetJson(LOFTIQ_LAST_VIEWED_KEY, {});
      lastViewed[identity] = new Date().toISOString();
      await cloudStore.kvSetJson(LOFTIQ_LAST_VIEWED_KEY, lastViewed);
      return json(res, 200, { ok: true });
    }

    // Lofty's own public product help center (help.lofty.com, a Zendesk Guide instance backed
    // by chimecrm.zendesk.com) - separate from this company's internal support Zendesk that
    // zendesk-proxy.js talks to. Its search API is public with no auth, and (unlike tsr-bot)
    // reachable fine from this server, so this is a normal server-side fetch, not a
    // browser-only call. Confirmed live: /api/v2/help_center/articles/search.json returns real
    // results with no token. Body comes back as article HTML - stripped to plain text here so
    // it doesn't bloat the prompt with markup the model was told not to use anyway.
    function stripArticleHtml(html) {
      return String(html || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
        .replace(/\s+/g, ' ').trim();
    }
    // The newest client version the Copilot gateway has accepted. The browser that first hits "your version is outdated" finds the new
    // minimum itself and reports it here, so every other browser starts with it and nobody has to edit code (see shared/qa-dsat-service.js).
    if (parsed.pathname === '/api/my/copilot-client-version' && req.method === 'GET') {
      const rec = await cloudStore.kvGetJson('mtdkpi:copilot-client-version', null);
      return json(res, 200, { ok: true, version: rec?.version || '' });
    }
    if (parsed.pathname === '/api/my/copilot-client-version' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const version = String(body.version || '').trim();
      if (!/^\d{1,2}\.\d{1,3}\.\d{1,3}$/.test(version)) return json(res, 400, { ok: false, error: 'Invalid version.' });
      const parts = v => v.split('.').map(Number), newer = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
      const rec = await cloudStore.kvGetJson('mtdkpi:copilot-client-version', null);
      if (!newer(version, '2.6.0') && version !== '2.6.0') return json(res, 400, { ok: false, error: 'Version is below the known minimum.' });
      if (!rec || newer(version, rec.version)) await cloudStore.kvSetJson('mtdkpi:copilot-client-version', { version, updatedAt: new Date().toISOString(), by: identity });
      return json(res, 200, { ok: true });
    }
    // Lotti answer ratings and "no source found" questions: the raw material for improving her answers and the knowledge behind them.
    if (parsed.pathname === '/api/my/loftiq/feedback' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rating = body.rating === 'down' ? 'down' : body.rating === 'up' ? 'up' : '';
      if (!rating) return json(res, 400, { ok: false, error: 'A rating is required.' });
      const list = await cloudStore.kvGetJson('mtdkpi:lotti-feedback', []);
      list.unshift({ at: new Date().toISOString(), email: identity, rating, question: String(body.question || '').slice(0, 500), answer: String(body.answer || '').slice(0, 1500) });
      await cloudStore.kvSetJson('mtdkpi:lotti-feedback', list.slice(0, 500));
      return json(res, 200, { ok: true });
    }
    // Lotti found two or more sources giving different answers to the same question: keep a log so an admin can get the sources corrected.
    if (parsed.pathname === '/api/my/loftiq/conflict' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const topic = String(body.topic || '').trim().slice(0, 160);
      if (!topic) return json(res, 200, { ok: true });
      const list = await cloudStore.kvGetJson('mtdkpi:lotti-conflicts', []);
      list.unshift({ at: new Date().toISOString(), email: identity, topic, question: String(body.question || '').slice(0, 300), answer: String(body.answer || '').slice(0, 1500), sources: (Array.isArray(body.sources) ? body.sources : []).map(x => String(x).slice(0, 120)).slice(0, 8) });
      await cloudStore.kvSetJson('mtdkpi:lotti-conflicts', list.slice(0, 200));
      return json(res, 200, { ok: true });
    }
    if (parsed.pathname === '/api/my/loftiq/gap' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const question = String(body.question || '').trim().slice(0, 400);
      if (!question) return json(res, 200, { ok: true });
      const list = await cloudStore.kvGetJson('mtdkpi:lotti-gaps', []);
      list.unshift({ at: new Date().toISOString(), email: identity, question });
      await cloudStore.kvSetJson('mtdkpi:lotti-gaps', list.slice(0, 300));
      return json(res, 200, { ok: true });
    }
    if (parsed.pathname === '/api/my/loftiq/help-search' && req.method === 'GET') {
      const query = String(parsed.searchParams.get('q') || '').trim().slice(0, 200);
      if (!query) return json(res, 200, { ok: true, articles: [] });
      try {
        const url = `https://help.lofty.com/api/v2/help_center/articles/search.json?locale=en-us&per_page=3&query=${encodeURIComponent(query)}`;
        const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) return json(res, 200, { ok: true, articles: [], unavailableSources: ['Help Center'] });
        const data = await r.json();
        const articles = buildHelpArticleSources(data.results, query);
        return json(res, 200, { ok: true, articles });
      } catch {
        // Help center being slow/unreachable should never break the rest of Lotti's answer -
        // same "degrade gracefully" approach as every other optional context source here.
        return json(res, 200, { ok: true, articles: [], unavailableSources: ['Help Center'] });
      }
    }

    // Plain keyword-overlap relevance, not a real search index - fine at the scale of a handful
    // to a few dozen entries. Title matches count for more than body matches.
    function keywordSearchRecords(query, records, { titleKey = 'title', bodyKey = 'body' } = {}) {
      const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
      if (!words.length) return [];
      return records.map(r => {
        const titleLower = String(r[titleKey] || '').toLowerCase(), bodyLower = String(r[bodyKey] || '').toLowerCase();
        let score = 0;
        for (const w of words) {
          // Naive plural/singular check (drop/add a trailing "s") - a plain substring match on
          // "birthdays" otherwise misses a body that only says "birthday", which is common
          // enough in practice to be worth this cheap a fix without a real stemming library.
          const variants = w.endsWith('s') ? [w, w.slice(0, -1)] : [w, `${w}s`];
          if (variants.some(v => titleLower.includes(v))) score += 3;
          if (variants.some(v => bodyLower.includes(v))) score += 1;
        }
        return { r, score };
      }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 3).map(x => x.r);
    }

    // Alignment: the portal's own real company SOP/policy system (title + rich-text body,
    // admin/TL-authored, employee-acknowledged) - the sole SOP source for Lotti (deliberately no
    // separate pasted-text SOP library; that would just be a second place to keep in sync).
    // Search covers every APPROVED alignment regardless of who it was targeted to (unlike
    // /api/my/alignment, which only returns records assigned to the caller) since general
    // knowledge should be available to any employee's question, not just the ones a record
    // happened to be sent to.
    if (parsed.pathname === '/api/my/loftiq/alignment-search' && req.method === 'GET') {
      const query = String(parsed.searchParams.get('q') || '').trim();
      if (!query) return json(res, 200, { ok: true, alignments: [] });
      const data = await loadAlignment();
      const approved = (data.records || []).filter(r => r.status === 'APPROVED').map(r => ({ ...r, bodyText: stripArticleHtml(r.body) }));
      const matched = keywordSearchRecords(query, approved, { bodyKey: 'bodyText' });
      return json(res, 200, { ok: true, alignments: matched.map(r => ({ title: r.title, category: r.category, body: r.bodyText.slice(0, 1200) })) });
    }

    // Full text (not the 1200-char search snippet above) of every APPROVED alignment, for the
    // admin "check for contradictions" review - that comparison needs the complete SOP text to
    // judge conflicts correctly, not a truncated excerpt. Admin-only: this is a company-wide
    // oversight tool, not something every employee's Lotti question needs.
    if (parsed.pathname === '/api/admin/alignment/all-approved' && req.method === 'GET') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const data = await loadAlignment();
      const approved = (data.records || []).filter(r => r.status === 'APPROVED')
        .map(r => ({ alignmentId: r.alignmentId, title: r.title, category: r.category, body: stripArticleHtml(r.body) }));
      return json(res, 200, { ok: true, alignments: approved });
    }

    if (parsed.pathname === '/api/admin/lotti-knowledge' && req.method === 'GET') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const list = await loadLottiKnowledge();
      return json(res, 200, { ok: true, items: list.slice().sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')), categories: ALIGNMENT_CATEGORY_OPTIONS });
    }

    if (parsed.pathname === '/api/admin/lotti-knowledge' && req.method === 'POST') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim(), category = String(body.category || '').trim(), contentHtml = String(body.body || '').trim();
      if (!title || !contentHtml) return json(res, 400, { ok: false, error: 'Title and content are required.' });
      const now = new Date().toISOString();
      const item = { id: `LOTTIKB-${Date.now()}`, title, category, body: contentHtml, active: body.active !== false, createdBy: identity, createdAt: now, updatedAt: now };
      const list = await loadLottiKnowledge();
      list.push(item);
      await saveLottiKnowledge(list);
      return json(res, 201, { ok: true, item });
    }

    if (parsed.pathname === '/api/admin/portal-access' && req.method === 'GET') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const roster = await loadRosterSnapshot();
      const byEmail = buildPortalAccess(roster.records || []);
      const names = new Map((roster.records || []).map(x => [ptoLogic.cleanEmail(x.employeeEmail), x.employeeName]));
      const denials = await cloudStore.kvGetJson(PORTAL_ACCESS_DENIALS_KEY, []);
      return json(res, 200, { ok: true, openAccess: PORTAL_OPEN_ACCESS, allowed: [...byEmail].map(([email, reason]) => ({ email, name: names.get(email) || '', reason })).sort((a, b) => a.reason.localeCompare(b.reason) || a.name.localeCompare(b.name)), denials: denials.slice(0, 50) });
    }
    if (parsed.pathname === '/api/admin/lotti-knowledge/sop-sync' && req.method === 'GET') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const [state, request] = await Promise.all([cloudStore.kvGetJson(LOTTI_SOP_STATE_KEY, null), cloudStore.kvGetJson(LOTTI_SOP_REQUEST_KEY, null)]);
      const docs = Object.values(state?.docs || {}).map(d => ({ titles: d.titles, section: d.section, url: d.url, lastModified: d.lastModified, syncedAt: d.syncedAt, itemCount: d.itemCount, images: d.images || 0 }))
        .sort((a, b) => (a.section || '').localeCompare(b.section || '') || String(a.titles?.[0] || '').localeCompare(String(b.titles?.[0] || '')));
      const confState = await cloudStore.kvGetJson(LOTTI_CONF_STATE_KEY, null).catch(() => null);
      const hrState = await cloudStore.kvGetJson('mtdkpi:lotti-hrdocs-state', null).catch(() => null);
      const jiraState = await cloudStore.kvGetJson('mtdkpi:lotti-jira-state', null).catch(() => null);
      const [conflictList, feedbackList, gapList, versionRec] = await Promise.all([cloudStore.kvGetJson('mtdkpi:lotti-conflicts', []).catch(() => []), cloudStore.kvGetJson('mtdkpi:lotti-feedback', []).catch(() => []), cloudStore.kvGetJson('mtdkpi:lotti-gaps', []).catch(() => []), cloudStore.kvGetJson('mtdkpi:copilot-client-version', null).catch(() => null)]);
      return json(res, 200, { ok: true, ai: { conflictCount: conflictList.length, conflicts: conflictList.slice(0, 10).map(c => ({ at: c.at, topic: c.topic, question: c.question, sources: c.sources })), clientVersion: versionRec?.version || '2.6.0', versionUpdatedAt: versionRec?.updatedAt || '', feedbackUp: feedbackList.filter(f => f.rating === 'up').length, feedbackDown: feedbackList.filter(f => f.rating === 'down').length, recentDown: feedbackList.filter(f => f.rating === 'down').slice(0, 5).map(f => f.question), gaps: gapList.slice(0, 8).map(g => ({ at: g.at, question: g.question })), gapCount: gapList.length }, confluence: confState ? { lastRun: confState.lastRun || null, lastSuccessAt: confState.lastSuccessAt || null, spaces: confState.spaces || {}, translation: confState.translation || null } : null, jira: jiraState ? { lastRun: jiraState.lastRun || null, lastSuccessAt: jiraState.lastSuccessAt || null, count: jiraState.count || 0, backlog: Boolean(jiraState.backlog) } : null, hrdocs: hrState ? { lastRun: hrState.lastRun || null, lastSuccessAt: hrState.lastSuccessAt || null, docs: Object.values(hrState.docs || {}).map(d => ({ name: d.name, site: d.site, modified: String(d.modified || '').slice(0, 10), url: d.webUrl })), unreadable: hrState.unreadable || [] } : null, announcements: state?.lastRun?.announcements || null, lastRun: state?.lastRun || null, lastSuccessAt: state?.lastSuccessAt || null, docs, request: request ? { status: request.status, requestedAt: request.requestedAt, finishedAt: request.finishedAt || null } : null });
    }
    if (parsed.pathname === '/api/admin/lotti-knowledge/sop-sync' && req.method === 'POST') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const current = await cloudStore.kvGetJson(LOTTI_SOP_REQUEST_KEY, null);
      if (current && ['queued', 'running'].includes(current.status) && Date.now() - Date.parse(current.requestedAt || 0) < 15 * 60 * 1000) return json(res, 200, { ok: true, status: current.status, alreadyQueued: true });
      await cloudStore.kvSetJson(LOTTI_SOP_REQUEST_KEY, { status: 'queued', requestedAt: new Date().toISOString(), requestedBy: identity });
      return json(res, 202, { ok: true, status: 'queued' });
    }

    const lottiKnowledgeMatch = parsed.pathname.match(/^\/api\/admin\/lotti-knowledge\/([^/]+)$/);
    if (lottiKnowledgeMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const id = decodeURIComponent(lottiKnowledgeMatch[1]);
      const list = await loadLottiKnowledge();
      const index = list.findIndex(x => x.id === id);
      if (index < 0) return json(res, 404, { ok: false, error: 'Item not found.' });
      if (req.method === 'DELETE') {
        list.splice(index, 1);
        await saveLottiKnowledge(list);
        return json(res, 200, { ok: true, deleted: id });
      }
      const body = await readJsonBody(req), current = list[index];
      const title = String(body.title ?? current.title).trim(), category = String(body.category ?? current.category).trim(), contentHtml = String(body.body ?? current.body).trim();
      if (!title || !contentHtml) return json(res, 400, { ok: false, error: 'Title and content are required.' });
      list[index] = { ...current, title, category, body: contentHtml, active: body.active !== undefined ? Boolean(body.active) : current.active, updatedAt: new Date().toISOString() };
      await saveLottiKnowledge(list);
      return json(res, 200, { ok: true, item: list[index] });
    }

    if (parsed.pathname === '/api/leadership/operational-notes' && req.method === 'GET') {
      if (!(await isLeadershipRole(identity, session))) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const list = await loadOperationalNotes();
      return json(res, 200, { ok: true, items: list.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '')), categoryGroups: OPERATIONAL_NOTE_CATEGORY_GROUPS });
    }

    if (parsed.pathname === '/api/leadership/operational-notes' && req.method === 'POST') {
      if (!(await isLeadershipRole(identity, session))) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim(), description = String(body.description || '').trim(), category = String(body.category || '').trim();
      const date = ptoLogic.validDate(body.date) ? body.date : '';
      if (!title || !description) return json(res, 400, { ok: false, error: 'Title and description are required.' });
      if (!date) return json(res, 400, { ok: false, error: 'A valid date is required.' });
      if (!OPERATIONAL_NOTE_CATEGORY_VALUES.has(category)) return json(res, 400, { ok: false, error: 'A valid category is required.' });
      const now = new Date().toISOString();
      const item = {
        id: `OPNOTE-${Date.now()}`,
        date,
        dateEnd: ptoLogic.validDate(body.dateEnd) ? body.dateEnd : '',
        category, title, description,
        scope: OPERATIONAL_NOTE_SCOPE_VALUES.has(body.scope) ? body.scope : 'COMPANY',
        scopeTarget: String(body.scopeTarget || '').trim(),
        kpisAffected: Array.isArray(body.kpisAffected) ? body.kpisAffected.filter(k => OPERATIONAL_NOTE_KPI_VALUES.has(k)) : [],
        otherKpiDetail: String(body.otherKpiDetail || '').trim(),
        impact: OPERATIONAL_NOTE_IMPACT_VALUES.has(body.impact) ? body.impact : 'NEGATIVE',
        status: OPERATIONAL_NOTE_STATUS_VALUES.has(body.status) ? body.status : 'ONGOING',
        resolutionNotes: String(body.resolutionNotes || '').trim(),
        createdBy: identity, createdByName: session.employeeName || identity, createdAt: now, updatedAt: now
      };
      const list = await loadOperationalNotes();
      list.push(item);
      await saveOperationalNotes(list);
      return json(res, 201, { ok: true, item });
    }

    const operationalNoteMatch = parsed.pathname.match(/^\/api\/leadership\/operational-notes\/([^/]+)$/);
    if (operationalNoteMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!(await isLeadershipRole(identity, session))) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const id = decodeURIComponent(operationalNoteMatch[1]);
      const list = await loadOperationalNotes();
      const index = list.findIndex(x => x.id === id);
      if (index < 0) return json(res, 404, { ok: false, error: 'Note not found.' });
      if (req.method === 'DELETE') {
        list.splice(index, 1);
        await saveOperationalNotes(list);
        return json(res, 200, { ok: true, deleted: id });
      }
      const body = await readJsonBody(req), current = list[index];
      const title = String(body.title ?? current.title).trim(), description = String(body.description ?? current.description).trim(), category = String(body.category ?? current.category).trim();
      if (!title || !description) return json(res, 400, { ok: false, error: 'Title and description are required.' });
      if (!OPERATIONAL_NOTE_CATEGORY_VALUES.has(category)) return json(res, 400, { ok: false, error: 'A valid category is required.' });
      list[index] = {
        ...current,
        date: body.date !== undefined ? (ptoLogic.validDate(body.date) ? body.date : current.date) : current.date,
        dateEnd: body.dateEnd !== undefined ? (ptoLogic.validDate(body.dateEnd) ? body.dateEnd : '') : current.dateEnd,
        title, description, category,
        scope: OPERATIONAL_NOTE_SCOPE_VALUES.has(body.scope) ? body.scope : current.scope,
        scopeTarget: body.scopeTarget !== undefined ? String(body.scopeTarget || '').trim() : current.scopeTarget,
        kpisAffected: Array.isArray(body.kpisAffected) ? body.kpisAffected.filter(k => OPERATIONAL_NOTE_KPI_VALUES.has(k)) : current.kpisAffected,
        otherKpiDetail: body.otherKpiDetail !== undefined ? String(body.otherKpiDetail || '').trim() : current.otherKpiDetail,
        impact: OPERATIONAL_NOTE_IMPACT_VALUES.has(body.impact) ? body.impact : current.impact,
        status: OPERATIONAL_NOTE_STATUS_VALUES.has(body.status) ? body.status : current.status,
        resolutionNotes: body.resolutionNotes !== undefined ? String(body.resolutionNotes || '').trim() : current.resolutionNotes,
        updatedAt: new Date().toISOString()
      };
      await saveOperationalNotes(list);
      return json(res, 200, { ok: true, item: list[index] });
    }

    // Learning Library: visible to every signed-in user (not gated - unlike Operational Notes
    // above, this is content for everyone to watch, not a leadership log). Each item's progress
    // is computed per the caller so the list view can show a status badge without a second round
    // trip. canManageRewards' bar (HR/SOM/admin) doubles as "who can curate the video list" -
    // publishing a company-wide resource is the same tier of call as publishing a reward.
    if (parsed.pathname === '/api/learning/materials' && req.method === 'GET') {
      const [materials, progress] = await Promise.all([loadLearningMaterials(), loadLearningProgress()]);
      const mine = new Map((progress.records || []).filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity).map(r => [r.materialId, r]));
      const items = materials.map(m => ({ ...m, section: LEARNING_MATERIAL_SECTIONS.has(m.section) ? m.section : 'onboarding', myStatus: mine.get(m.id)?.status || 'NOT_STARTED', myCompletedAt: mine.get(m.id)?.completedAt || null }));
      return json(res, 200, { ok: true, items, canManage: canManageRewards(identity) });
    }

    if (parsed.pathname === '/api/learning/materials' && req.method === 'POST') {
      if (!canManageRewards(identity)) return json(res, 403, { ok: false, error: 'Not authorized to manage training materials.' });
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim(), description = String(body.description || '').trim();
      if (!title || !description) return json(res, 400, { ok: false, error: 'Title and description are required.' });
      const item = {
        id: `LEARN-${Date.now()}`,
        title, description,
        category: String(body.category || '').trim() || 'General',
        durationLabel: String(body.durationLabel || '').trim(),
        videoUrl: String(body.videoUrl || '').trim(),
        thumbnailUrl: String(body.thumbnailUrl || '').trim(),
        section: LEARNING_MATERIAL_SECTIONS.has(body.section) ? body.section : 'onboarding',
        createdAt: new Date().toISOString()
      };
      const list = await loadLearningMaterials();
      list.push(item);
      await saveLearningMaterials(list);
      return json(res, 201, { ok: true, item });
    }

    // Display order is just the array's own order - the client sends the full id list in the
    // order it wants, we resort the stored array to match. Any id the client didn't send (a
    // concurrent add/delete it hadn't seen yet) is kept, appended at the end, rather than lost.
    if (parsed.pathname === '/api/learning/materials/reorder' && req.method === 'POST') {
      if (!canManageRewards(identity)) return json(res, 403, { ok: false, error: 'Not authorized to manage training materials.' });
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const list = await loadLearningMaterials();
      const byId = new Map(list.map(x => [x.id, x]));
      const reordered = ids.map(id => byId.get(id)).filter(Boolean);
      for (const item of list) if (!ids.includes(item.id)) reordered.push(item);
      await saveLearningMaterials(reordered);
      return json(res, 200, { ok: true, items: reordered });
    }

    const learningMaterialMatch = parsed.pathname.match(/^\/api\/learning\/materials\/([^/]+)$/);
    if (learningMaterialMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!canManageRewards(identity)) return json(res, 403, { ok: false, error: 'Not authorized to manage training materials.' });
      const id = decodeURIComponent(learningMaterialMatch[1]);
      const list = await loadLearningMaterials();
      const index = list.findIndex(x => x.id === id);
      if (index < 0) return json(res, 404, { ok: false, error: 'Training material not found.' });
      if (req.method === 'DELETE') {
        list.splice(index, 1);
        await saveLearningMaterials(list);
        return json(res, 200, { ok: true, deleted: id });
      }
      const body = await readJsonBody(req), current = list[index];
      const title = String(body.title ?? current.title).trim(), description = String(body.description ?? current.description).trim();
      if (!title || !description) return json(res, 400, { ok: false, error: 'Title and description are required.' });
      list[index] = {
        ...current, title, description,
        category: body.category !== undefined ? (String(body.category || '').trim() || 'General') : current.category,
        durationLabel: body.durationLabel !== undefined ? String(body.durationLabel || '').trim() : current.durationLabel,
        videoUrl: body.videoUrl !== undefined ? String(body.videoUrl || '').trim() : current.videoUrl,
        thumbnailUrl: body.thumbnailUrl !== undefined ? String(body.thumbnailUrl || '').trim() : current.thumbnailUrl,
        section: body.section !== undefined ? (LEARNING_MATERIAL_SECTIONS.has(body.section) ? body.section : 'onboarding') : (LEARNING_MATERIAL_SECTIONS.has(current.section) ? current.section : 'onboarding')
      };
      await saveLearningMaterials(list);
      return json(res, 200, { ok: true, item: list[index] });
    }

    // Self-reported completion - the employee is asserting they watched it, same trust model as
    // an Alignment/Coaching acknowledgment signature. One record per employee+material; watching
    // it again just re-stamps completedAt rather than creating a duplicate.
    const learningCompleteMatch = parsed.pathname.match(/^\/api\/learning\/materials\/([^/]+)\/complete$/);
    if (learningCompleteMatch && req.method === 'POST') {
      const materialId = decodeURIComponent(learningCompleteMatch[1]);
      const materials = await loadLearningMaterials();
      if (!materials.some(m => m.id === materialId)) return json(res, 404, { ok: false, error: 'Training material not found.' });
      const data = await loadLearningProgress();
      const now = new Date().toISOString();
      let record = (data.records || []).find(r => r.materialId === materialId && ptoLogic.cleanEmail(r.employeeEmail) === identity);
      if (record) {
        record.status = 'COMPLETED';
        record.completedAt = now;
      } else {
        record = { id: `LEARNPROG-${Date.now()}`, materialId, employeeEmail: identity, employeeName: session.employeeName || identity, status: 'COMPLETED', startedAt: now, completedAt: now };
        data.records = data.records || [];
        data.records.push(record);
      }
      await saveLearningProgress(data);
      return json(res, 200, { ok: true, record });
    }

    // Team-lead/leadership view: completion status for the caller's own direct reports, plus
    // (HR/SOM/admin) a company-wide rollup - same my-vs-team split as /api/my/qa-scorecards and
    // /api/som/coaching-overview above, reusing scopedTeamMembers rather than a bespoke query.
    if (parsed.pathname === '/api/learning/team-progress' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const isLeadership = await isLeadershipRole(identity, session);
      const members = isLeadership ? activeRosterAgents(roster) : scopedTeamMembers(roster, identity, session, session.employeeName);
      const [materials, progress] = await Promise.all([loadLearningMaterials(), loadLearningProgress()]);
      const byEmployee = new Map();
      for (const r of (progress.records || [])) {
        const key = ptoLogic.cleanEmail(r.employeeEmail);
        if (!byEmployee.has(key)) byEmployee.set(key, new Map());
        byEmployee.get(key).set(r.materialId, r);
      }
      // Section-level rollup (Onboarding vs Product & Process Training) instead of a
      // one-column-per-course grid - a per-course grid stopped being readable once the
      // catalog grew past a handful of videos, so managers get two completion figures
      // per employee instead of scrolling a wide table.
      const sectionsOf = section => materials.filter(mat => (LEARNING_MATERIAL_SECTIONS.has(mat.section) ? mat.section : 'onboarding') === section);
      const onboardingMaterials = sectionsOf('onboarding'), trainingMaterials = sectionsOf('training');
      const rows = members.map(m => {
        const email = ptoLogic.cleanEmail(m.employeeEmail);
        const mine = byEmployee.get(email) || new Map();
        const completed = materials.filter(mat => mine.get(mat.id)?.status === 'COMPLETED').length;
        const tally = list => ({ completed: list.filter(mat => mine.get(mat.id)?.status === 'COMPLETED').length, total: list.length });
        return {
          employeeEmail: email, employeeName: m.employeeName,
          completed, total: materials.length,
          sections: { onboarding: tally(onboardingMaterials), training: tally(trainingMaterials) }
        };
      });
      return json(res, 200, { ok: true, rows, isLeadership });
    }

    // Lotti's search over the admin-only knowledge base above - any signed-in employee's Lotti
    // question can trigger this (same reach as alignment-search), even though only admins can
    // see/manage the content itself via the Lotti Knowledge tab.
    if (parsed.pathname === '/api/my/loftiq/knowledge-search' && req.method === 'GET') {
      const query = String(parsed.searchParams.get('q') || '').trim();
      if (!query) return json(res, 200, { ok: true, items: [] });
      const unavailableSources = [];
      const readSource = async (name, read) => { try { return await read(); } catch { unavailableSources.push(name); return []; } };
      const [list, sopList, annList] = await Promise.all([readSource('Lotti Knowledge', loadLottiKnowledge), readSource('TSR Playbook SOPs', loadLottiSopRecords), readSource('Official Teams announcements', loadLottiAnnouncements)]);
      const active = list.filter(x => x.active !== false).map(x => ({ ...x, bodyText: stripArticleHtml(x.body) }));
      const matched = keywordSearchRecords(query, active, { bodyKey: 'bodyText' });
      // Official TSR Playbook SOPs/guides (kept in sync with SharePoint) come first, with fuller excerpts.
      const sopActive = sopList.filter(x => x.active !== false).map(x => ({ ...x, bodyText: stripArticleHtml(x.body) }));
      const sopMatched = searchSopRecords(query, sopActive, 8);
      // A matched section rarely carries the SOP's rules (a timing window, a verification step, an exclusion), which sit in their own
      // sections and share few words with the question. Bring those sections of the top matched SOPs along so the answer is complete.
      const sopDocs = [...new Set(sopMatched.map(x => x.source?.docKey).filter(Boolean))].slice(0, 2);
      const sopRuleSections = sopActive.filter(x => sopDocs.includes(x.source?.docKey) && !sopMatched.includes(x)
        && /requirement|timing|important|eligib|verif|exception|restrict|do not|don't|must|before you|policy|rule|note|warning|limit/i.test(String(x.title || '').replace(/^.*? - /, '')));
      sopMatched.push(...sopRuleSections.slice(0, 3));
      // SOPs that send the reader to a matched SOP by name ("Follow the CVT and Sales Transfer Guide") cover the same request from
      // another angle (another channel, an earlier step), so the best-matching section of each is brought along too.
      const sopDocNames = [...new Set(sopMatched.filter(x => sopDocs.includes(x.source?.docKey)).map(x => String(x.source?.doc || '').toLowerCase()).filter(n => n.length >= 8))];
      const linking = sopActive.filter(x => !sopDocs.includes(x.source?.docKey) && !sopMatched.includes(x) && sopDocNames.some(n => String(x.bodyText || '').toLowerCase().includes(n)));
      const linkingBest = searchSopRecords(query, linking, 2);
      sopMatched.push(...(linkingBest.length ? linkingBest : linking.slice(0, 1)));
      const sopItems = sopMatched.map(x => ({ title: x.title, category: `${x.category} (official source of truth${x.source?.lastModified ? `, updated ${String(x.source.lastModified).slice(0, 10)}` : ''})`, body: x.bodyText.slice(0, 3000), url: x.source?.url || '' }));
      // Official Teams announcements can be newer than the SOP they change, so they are searched too and listed first, newest first.
      // Up to eight matches, so a newer announcement that replaces an older one on the same topic is not crowded out; newest first.
      const annMatched = searchSopRecords(query, annList.filter(x => x.active !== false).map(x => ({ ...x, bodyText: stripArticleHtml(x.body) })), 8)
        .sort((a, b) => String(b.source?.posted || '').localeCompare(String(a.source?.posted || '')));
      const annItems = annMatched.map((x, n) => ({ title: x.title, category: `Official Teams announcement (posted ${String(x.source?.posted || '').slice(0, 10)}${n === 0 ? ' - the newest matching announcement' : ' - OLDER: a later announcement listed above may replace parts of it; follow the later one wherever they differ and flag the conflict'}; newer than SOPs last updated before that date)`, body: x.bodyText.slice(0, 2400), url: x.source?.link || '' }));
      const confPages = await readSource('Confluence', () => searchConfluence(query, 3));
      const confItems = confPages.map(pg => ({ title: pg.title, category: `Confluence wiki - ${pg.spaceLabel} (page last edited ${pg.updated}; internal reference, SOPs and announcements win on conflict)`, body: String(pg.text || '').slice(0, 2500), url: pg.link ? `https://loftyinc.atlassian.net${pg.link}` : '' }));
      const hbSections = await readSource('Employee Handbook', () => searchHandbook(query, 3));
      const hbItems = hbSections.map(sx => ({ title: `${sx.label}: ${sx.title}`, category: `Moatable Employee Handbook - official HR and company policy (page ${sx.page}, ${sx.edition}; newer announcements and SOPs win on conflict)`, body: String(sx.text || '').slice(0, 2500), url: `https://loftysupportportal.com/api/my/handbook.pdf#page=${sx.page + 1}` }));
      const hrChunks = await readSource('HR documents', () => searchHrDocs(query, 3));
      const hrItems = hrChunks.map(c => ({ title: c.title, category: `Moatable HR document - ${c.site} (dated ${c.modified}; HR memo or company policy, newer than the 2020 handbook)`, body: String(c.text || '').slice(0, 2500), url: c.link || '' }));
      const jiraTickets = await readSource('Resolved AM Jira examples', () => searchJiraAm(query, 3));
      const jiraItems = jiraTickets.map(t => ({ title: `${t.k}: ${t.s}`, category: `Jira AM ticket - ${t.ty.replace(/^AM-/, '')} (${t.st}${t.rs ? ', ' + t.rs : ''}, resolved ${t.d}; a past example of how a similar request was handled, not policy - SOPs and announcements win)`, body: String(t.x || '').slice(0, 2000), url: `https://loftyinc.atlassian.net/browse/${t.k}` }));
      const regular = (annItems.length || sopItems.length || confItems.length || hbItems.length || hrItems.length || jiraItems.length) ? 2 : 3;
      return json(res, 200, { ok: true, unavailableSources, items: [...annItems, ...sopItems, ...hrItems, ...hbItems, ...confItems, ...jiraItems, ...matched.slice(0, regular).map(x => ({ title: x.title, category: x.category, body: x.bodyText.slice(0, 1200) }))] });
    }

    // The handbook for the Company > Employee Handbook tab: contents (for jump links) and the PDF itself, signed-in users only.
    // The Lotti browser extension (built by scripts/build-lotti-extension.py; the file name carries its version, e.g. Lotti-Everywhere-1.4.0.zip), for signed-in users.
    if (parsed.pathname === '/api/my/lotti-extension.zip' && req.method === 'GET') {
      try {
        const dir = path.join(__dirname, 'shared', 'downloads');
        const latest = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
        if (!/^Lotti-Everywhere-[\d.]+\.zip$/.test(String(latest.file))) throw new Error('bad file name');
        const zip = fs.readFileSync(path.join(dir, latest.file));
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length, 'Content-Disposition': `attachment; filename="${latest.file}"`, 'Cache-Control': 'private, no-store', 'X-Extension-Version': String(latest.version) });
        return res.end(zip);
      } catch (_) { return json(res, 404, { ok: false, error: 'The extension package is not available yet.' }); }
    }
    if (parsed.pathname === '/api/my/handbook/meta' && req.method === 'GET') {
      const meta = await cloudStore.kvGetJson('mtdkpi:handbook:meta', null);
      return json(res, 200, { ok: true, handbook: meta ? { title: meta.title, edition: meta.edition, pages: meta.pages, bytes: meta.bytes, toc: meta.toc, uploadedAt: meta.uploadedAt } : null });
    }
    if (parsed.pathname === '/api/my/handbook.pdf' && req.method === 'GET') {
      const pdf = await loadHandbookPdf();
      if (!pdf) return json(res, 404, { ok: false, error: 'The handbook has not been uploaded yet.' });
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length, 'Content-Disposition': 'inline; filename="Moatable Employee Handbook.pdf"', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(pdf);
    }

    // Lofty Academy training videos, as a fourth general-knowledge source for Lotti - previously
    // Lotti had zero awareness a training video existed at all, even for a question the video
    // walks through step by step (e.g. "how do I transfer a domain away?"). No transcript is
    // stored per video (see learningMaterials' shape), so this is title+description+category
    // only - enough for Lotti to point someone to the right video by name, not to recite its
    // narration. Searches every video regardless of section (Onboarding vs Product & Process).
    if (parsed.pathname === '/api/my/loftiq/learning-search' && req.method === 'GET') {
      const query = String(parsed.searchParams.get('q') || '').trim();
      if (!query) return json(res, 200, { ok: true, items: [] });
      const materials = await loadLearningMaterials();
      const searchable = materials.map(m => ({ ...m, searchText: `${m.description || ''} ${m.category || ''}`.trim() }));
      const matched = keywordSearchRecords(query, searchable, { bodyKey: 'searchText' });
      return json(res, 200, { ok: true, items: matched.map(m => ({ title: m.title, category: m.category, description: m.description })) });
    }

    if (parsed.pathname === '/api/my/schedule' && req.method === 'GET') {
      const schedules = await loadScheduleSnapshot();
      const roster = await loadRosterSnapshot();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const today = new Date();
      const startDate = parsed.searchParams.get('startDate') || new Date(today.getTime() - 3 * 86400000).toISOString().slice(0, 10);
      const endDate = parsed.searchParams.get('endDate') || new Date(today.getTime() + 10 * 86400000).toISOString().slice(0, 10);
      if (!ptoLogic.validDate(startDate) || !ptoLogic.validDate(endDate) || startDate > endDate) {
        return json(res, 400, { ok: false, error: 'A valid startDate/endDate range is required.' });
      }
      const days = ptoLogic.dateRange(startDate, endDate).map(date => {
        const resolved = ptoLogic.scheduleForDate(schedules, identity, date);
        const t = resolved.template;
        return {
          date,
          weekday: resolved.weekday,
          missingSchedule: resolved.missingSchedule,
          off: t ? Boolean(t.off) : null,
          shiftStartEastern: t?.off ? null : (t?.shiftStartEastern || null),
          shiftEndEastern: t?.off ? null : (t?.shiftEndEastern || null),
          overnight: Boolean(t?.overnight),
          assignments: t && !t.off ? (t.assignments || {}) : {},
          exactActivities: t?.off ? [] : (resolved.override ? (resolved.override.exactActivities || []) : (resolved.record?.exactActivities?.[resolved.weekday] || [])),
          // KPI type/channel decides the default queue activity, not whatever the schedule record
          // happens to have stored - schedules are often created from a template and never get
          // their defaultAssignment corrected for Non-Voice/Senior reps, which otherwise silently
          // shows everyone as "Call".
          defaultActivityId: serverDefaultAssignmentFor(employee) || t?.defaultAssignment || resolved.record?.defaultAssignment || 'CALL'
        };
      });
      return json(res, 200, { ok: true, days });
    }

    if (parsed.pathname === '/api/my/status' && req.method === 'GET') {
      const data = await loadRepStatus();
      const entry = data.statuses?.[identity] || null;
      return json(res, 200, { ok: true, activityId: entry?.activityId || '', updatedAt: entry?.updatedAt || '', clockedInAt: entry?.clockedInAt || null, clockedIn: repStatusClockedInToday(entry) });
    }

    if (parsed.pathname === '/api/my/status/clock-in' && req.method === 'POST') {
      const data = await loadRepStatus();
      data.statuses = data.statuses || {};
      const now = new Date().toISOString();
      data.statuses[identity] = { clockedInAt: now, activityId: '', updatedAt: now };
      await saveRepStatus(data);
      return json(res, 200, { ok: true, clockedInAt: now, activityId: '', updatedAt: now });
    }

    if (parsed.pathname === '/api/my/status/clock-out' && req.method === 'POST') {
      const data = await loadRepStatus();
      data.statuses = data.statuses || {};
      const now = new Date().toISOString();
      data.statuses[identity] = { clockedInAt: null, activityId: '', updatedAt: now };
      await saveRepStatus(data);
      return json(res, 200, { ok: true, clockedInAt: null, activityId: '', updatedAt: now });
    }

    if (parsed.pathname === '/api/my/status' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const activityId = String(body.activityId || '').trim().toUpperCase();
      if (!VALID_STATUS_ACTIVITY_IDS.has(activityId)) return json(res, 400, { ok: false, error: 'Unrecognized status.' });
      const data = await loadRepStatus();
      data.statuses = data.statuses || {};
      const current = data.statuses[identity] || null;
      if (!repStatusClockedInToday(current)) return json(res, 400, { ok: false, error: 'Time in before setting a status.' });
      const now = new Date().toISOString();
      data.statuses[identity] = { ...current, activityId, updatedAt: now };
      await saveRepStatus(data);
      return json(res, 200, { ok: true, activityId, updatedAt: now, clockedInAt: current.clockedInAt });
    }

    if (parsed.pathname === '/api/my/attendance' && req.method === 'GET') {
      const attendance = await loadAttendanceSnapshot();
      const month = parsed.searchParams.get('month') || new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(month)) return json(res, 400, { ok: false, error: 'A valid month (YYYY-MM) is required.' });
      const today = new Date().toISOString().slice(0, 10);
      const requestedEnd = parsed.searchParams.get('endDate') || '';
      const monthEnd = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).toISOString().slice(0, 10);
      const endDate = requestedEnd || (month === today.slice(0, 7) ? today : monthEnd);
      const days = ptoLogic.dateRange(`${month}-01`, endDate).map(date => ({
        date,
        code: ptoLogic.attendanceCodeOnDate(attendance, identity, date) || null
      }));
      return json(res, 200, { ok: true, days });
    }

    if (parsed.pathname === '/api/my/team-attendance' && req.method === 'GET') {
      const month = parsed.searchParams.get('month') || '', endDate = parsed.searchParams.get('endDate') || '';
      if (!/^\d{4}-\d{2}$/.test(month) || !ptoLogic.validDate(endDate) || !endDate.startsWith(month)) return json(res, 400, { ok: false, error: 'A valid month (YYYY-MM) and endDate within that month are required.' });
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName, true, false, true);
      if (!assignedMembers.length) return json(res, 200, { ok: true, isTeamLeader: false, month, endDate, dates: [], members: [] });
      const [schedules, attendance] = await Promise.all([loadScheduleSnapshot(), loadAttendanceSnapshot()]);
      const dates = ptoLogic.dateRange(`${month}-01`, endDate);
      const members = assignedMembers.map(emp => {
        const email = ptoLogic.cleanEmail(emp.employeeEmail);
        const days = dates.map(date => {
          const employment = employmentStateOnDate(emp, date);
          if (employment.outsideEmployment) return { date, eligible: false, locked: true, code: '', minutesLate: null, reason: '', location: '', displayLabel: employment.employmentLabel, ...employment };
          const resolved = ptoLogic.scheduleForDate(schedules, email, date);
          const eligible = !resolved.missingSchedule && Boolean(resolved.template) && !resolved.template.off;
          const auto = attendance.autoEntries?.[email]?.[date] || null;
          const code = ptoLogic.attendanceCodeOnDate(attendance, email, date) || '';
          const minutesLate = ptoLogic.attendanceMinutesLateOnDate(attendance, email, date);
          const reason = ptoLogic.attendanceReasonOnDate(attendance, email, date);
          const location = ptoLogic.attendanceLocationOnDate(attendance, email, date);
          return { date, eligible, missingSchedule: Boolean(resolved.missingSchedule), off: Boolean(resolved.template?.off), locked: Boolean(auto), code, minutesLate, reason, location, displayLabel: auto?.displayLabel || '', ...employment };
        });
        return { employeeEmail: email, employeeName: emp.employeeName, days };
      });
      return json(res, 200, { ok: true, isTeamLeader: true, month, endDate, dates, members });
    }

    if (parsed.pathname === '/api/my/team-attendance' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const month = String(body.month || ''), endDate = String(body.endDate || '');
      if (!/^\d{4}-\d{2}$/.test(month) || !ptoLogic.validDate(endDate) || !endDate.startsWith(month)) return json(res, 400, { ok: false, error: 'A valid month (YYYY-MM) and endDate within that month are required.' });
      if (!body.entries || typeof body.entries !== 'object') return json(res, 400, { ok: false, error: 'Attendance entries are required.' });
      const roster = await loadRosterSnapshot();
      const scopedMembers = scopedTeamMembers(roster, identity, session, session.employeeName, false, true, true);
      const memberByEmail = new Map(scopedMembers.map(x => [ptoLogic.cleanEmail(x.employeeEmail), x]));
      if (!memberByEmail.size) return json(res, 403, { ok: false, error: 'You do not have any direct reports.' });
      const [schedules, attendance] = await Promise.all([loadScheduleSnapshot(), loadAttendanceSnapshot()]);
      const accepted = {}, skipped = [];
      for (const [rawEmail, byDate] of Object.entries(body.entries)) {
        const email = ptoLogic.cleanEmail(rawEmail);
        if (!memberByEmail.has(email)) { skipped.push({ employeeEmail: email, reason: 'Not your direct report.' }); continue; }
        for (const [date, rawValue] of Object.entries(byDate || {})) {
          const isObj = rawValue && typeof rawValue === 'object';
          const code = String((isObj ? rawValue.code : rawValue) || '').trim().toUpperCase();
          if (!ptoLogic.validDate(date) || !date.startsWith(month)) { skipped.push({ employeeEmail: email, date, reason: 'Date outside the selected month.' }); continue; }
          if (employmentStateOnDate(memberByEmail.get(email), date).outsideEmployment) { skipped.push({ employeeEmail: email, date, reason: 'Date is outside the employee employment period.' }); continue; }
          if (code && !ATTENDANCE_CODES.includes(code)) { skipped.push({ employeeEmail: email, date, reason: 'Invalid attendance code.' }); continue; }
          if (attendance.autoEntries?.[email]?.[date]) { skipped.push({ employeeEmail: email, date, reason: 'Protected by an approved PTO request.' }); continue; }
          const resolved = ptoLogic.scheduleForDate(schedules, email, date);
          if (resolved.missingSchedule || !resolved.template || resolved.template.off) { skipped.push({ employeeEmail: email, date, reason: 'Not a scheduled workday.' }); continue; }
          const minutesLate = isObj && code === 'LATE' && Number.isFinite(Number(rawValue.minutesLate)) && Number(rawValue.minutesLate) > 0 ? Math.round(Number(rawValue.minutesLate)) : null;
          const reason = isObj && typeof rawValue.reason === 'string' ? rawValue.reason.trim().slice(0, 300) : '';
          const rawLocation = isObj && typeof rawValue.location === 'string' ? rawValue.location.trim().toUpperCase() : '';
          const location = code === 'LATE' && ['ONSITE', 'WFH'].includes(rawLocation) ? rawLocation : '';
          accepted[email] ??= {};
          const extra = {};
          if (minutesLate != null) extra.minutesLate = minutesLate;
          if (reason) extra.reason = reason;
          if (location) extra.location = location;
          // Every real (non-clearing) entry now carries updatedAt, so the read-side resolver
          // (server/pto-logic.js resolveAttendancePeriodEntry) can pick the truly most-recently-
          // saved value for a date instead of whichever batch key happens to have the largest
          // endDate - see that function's comment for the shadowing bug this fixes. An empty
          // code (clearing a cell) stays a bare '' - unrelated to this, and pre-existing behavior.
          accepted[email][date] = code ? { status: code, updatedAt: new Date().toISOString(), ...extra } : '';
        }
      }
      if (Object.keys(accepted).length) {
        const pending = await cloudStore.kvGetJson(ATTENDANCE_UPDATES_KEY, []);
        pending.push({ month, endDate, entries: accepted, updatedBy: identity, updatedAt: new Date().toISOString() });
        await cloudStore.kvSetJson(ATTENDANCE_UPDATES_KEY, pending);
        // Optimistic local reflection so the team lead sees their own change immediately on
        // the next GET, without waiting for zendesk-proxy's next sync tick to merge it into
        // the canonical local attendance.json.
        const key = `${month}|${endDate}`;
        attendance.periods ??= {};
        attendance.periods[key] ??= {};
        for (const [email, byDate] of Object.entries(accepted)) attendance.periods[key][email] = { ...(attendance.periods[key][email] || {}), ...byDate };
        await cloudStore.kvSetJson('mtdkpi:snapshot:attendance', attendance);
        snapshotCache.set('mtdkpi:snapshot:attendance', { value: attendance, at: Date.now() });
      }
      return json(res, 200, { ok: true, accepted, skipped });
    }

    if (parsed.pathname === '/api/my/team-schedule' && req.method === 'GET') {
      const startDate = parsed.searchParams.get('startDate') || '', endDate = parsed.searchParams.get('endDate') || '';
      if (!ptoLogic.validDate(startDate) || !ptoLogic.validDate(endDate) || startDate > endDate) {
        return json(res, 400, { ok: false, error: 'A valid startDate/endDate range is required.' });
      }
      const dates = ptoLogic.dateRange(startDate, endDate);
      if (dates.length > 31) return json(res, 400, { ok: false, error: 'Date range cannot exceed 31 days.' });
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName);
      if (!assignedMembers.length) return json(res, 200, { ok: true, isTeamLeader: false, startDate, endDate, members: [] });
      const schedules = await loadScheduleSnapshot();
      const members = assignedMembers.map(emp => {
        const email = ptoLogic.cleanEmail(emp.employeeEmail);
        const days = dates.map(date => {
          const resolved = ptoLogic.scheduleForDate(schedules, email, date);
          const t = resolved.template;
          return {
            date,
            weekday: resolved.weekday,
            missingSchedule: resolved.missingSchedule,
            off: t ? Boolean(t.off) : null,
            shiftStartEastern: t?.off ? null : (t?.shiftStartEastern || null),
            shiftEndEastern: t?.off ? null : (t?.shiftEndEastern || null),
            overnight: Boolean(t?.overnight),
            assignments: t && !t.off ? (t.assignments || {}) : {},
            exactActivities: t?.off ? [] : (resolved.override ? (resolved.override.exactActivities || []) : (resolved.record?.exactActivities?.[resolved.weekday] || [])),
            defaultActivityId: serverDefaultAssignmentFor(emp) || t?.defaultAssignment || resolved.record?.defaultAssignment || 'CALL'
          };
        });
        return { employeeEmail: email, employeeName: emp.employeeName, days };
      });
      return json(res, 200, { ok: true, isTeamLeader: true, startDate, endDate, members });
    }

    if (parsed.pathname === '/api/my/team-schedule' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.employeeEmail || '');
      const date = String(body.date || '');
      const roster = await loadRosterSnapshot();
      const scopedMembers = scopedTeamMembers(roster, identity, session, session.employeeName, false, true);
      if (!scopedMembers.some(x => ptoLogic.cleanEmail(x.employeeEmail) === email)) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      if (!ptoLogic.validDate(date)) return json(res, 400, { ok: false, error: 'A valid override date is required.' });
      const off = Boolean(body.off);
      const assignments = {};
      if (!off) {
        for (const [time, rawActivityId] of Object.entries(body.assignments || {})) {
          const activityId = String(rawActivityId || '').trim().toUpperCase();
          if (!ptoLogic.validTime(time) || (activityId && !Object.prototype.hasOwnProperty.call(STATUS_WALL_SCHEDULE_ACTIVITY_LABELS, activityId))) {
            return json(res, 400, { ok: false, error: `${rawActivityId} is not a valid schedule assignment at ${time}.` });
          }
          assignments[time] = activityId;
        }
      }
      const exactActivities = [];
      if (!off) {
        const exactRanges = [];
        for (const block of (Array.isArray(body.exactActivities) ? body.exactActivities : [])) {
          const startTime = String(block?.startTime || ''), endTime = String(block?.endTime || ''), activityId = String(block?.activityId || '').trim().toUpperCase();
          if (!TEAM_SCHEDULE_EXACT_TIME_RE.test(startTime) || !TEAM_SCHEDULE_EXACT_TIME_RE.test(endTime) || !Object.prototype.hasOwnProperty.call(STATUS_WALL_SCHEDULE_ACTIVITY_LABELS, activityId)) {
            return json(res, 400, { ok: false, error: 'Exact activity blocks require a valid start time, end time, and activity.' });
          }
          let start = ptoLogic.minutesOf(startTime), end = ptoLogic.minutesOf(endTime);
          if (end <= start) end += 1440;
          exactRanges.push({ start, end });
          exactActivities.push({ startTime, endTime, activityId });
        }
        exactRanges.sort((a, b) => a.start - b.start);
        for (let i = 1; i < exactRanges.length; i++) if (exactRanges[i].start < exactRanges[i - 1].end) return json(res, 400, { ok: false, error: 'Exact activity blocks cannot overlap.' });
      }
      const shiftStartEastern = off ? null : String(body.shiftStartEastern || '');
      const shiftEndEastern = off ? null : String(body.shiftEndEastern || '');
      if (!off && (!ptoLogic.validTime(shiftStartEastern) || !ptoLogic.validTime(shiftEndEastern))) {
        return json(res, 400, { ok: false, error: 'A valid shift start and end time (30-minute increments) are required.' });
      }
      const reason = String(body.reason || '').trim().slice(0, 300);
      const now = new Date().toISOString();
      const queuedOverride = { employeeEmail: email, date, off, shiftStartEastern, shiftEndEastern, assignments, exactActivities, reason, updatedBy: identity, updatedAt: now };
      const pending = await cloudStore.kvGetJson(SCHEDULE_OVERRIDE_UPDATES_KEY, []);
      pending.push(queuedOverride);
      await cloudStore.kvSetJson(SCHEDULE_OVERRIDE_UPDATES_KEY, pending);
      // Optimistic local reflection so the team lead sees their own change immediately on the
      // next GET, without waiting for zendesk-proxy's next sync tick to merge it into the
      // canonical local schedules.json (same pattern team-attendance uses above).
      const schedules = await loadScheduleSnapshot();
      schedules.overrides = schedules.overrides || [];
      const existingIndex = schedules.overrides.findIndex(x => ptoLogic.cleanEmail(x.employeeEmail) === email && x.date === date);
      const existing = existingIndex >= 0 ? schedules.overrides[existingIndex] : null;
      const mirroredOverride = {
        ...(existing || {}),
        id: existing?.id || `override-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        employeeEmail: email, date, overrideType: off ? 'scheduled_off' : 'scheduled_workday', off, reason,
        assignments, exactActivities, shiftStartEastern, shiftEndEastern,
        createdAt: existing?.createdAt || now, updatedAt: now
      };
      if (existingIndex >= 0) schedules.overrides[existingIndex] = mirroredOverride; else schedules.overrides.push(mirroredOverride);
      await cloudStore.kvSetJson('mtdkpi:snapshot:schedules', schedules);
      snapshotCache.set('mtdkpi:snapshot:schedules', { value: schedules, at: Date.now() });
      return json(res, 200, { ok: true, override: mirroredOverride });
    }

    if (parsed.pathname === '/api/my/team-schedule-template' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.employeeEmail || '');
      const weekday = String(body.weekday || '');
      const roster = await loadRosterSnapshot();
      const scopedMembers = scopedTeamMembers(roster, identity, session, session.employeeName, false, true);
      if (!scopedMembers.some(x => ptoLogic.cleanEmail(x.employeeEmail) === email)) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      if (!['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].includes(weekday)) return json(res, 400, { ok: false, error: 'A valid weekday is required.' });
      const off = Boolean(body.off);
      const assignments = {};
      if (!off) {
        for (const [time, rawActivityId] of Object.entries(body.assignments || {})) {
          const activityId = String(rawActivityId || '').trim().toUpperCase();
          if (!ptoLogic.validTime(time) || (activityId && !Object.prototype.hasOwnProperty.call(STATUS_WALL_SCHEDULE_ACTIVITY_LABELS, activityId))) {
            return json(res, 400, { ok: false, error: `${rawActivityId} is not a valid schedule assignment at ${time}.` });
          }
          assignments[time] = activityId;
        }
      }
      const exactActivities = [];
      if (!off) {
        const exactRanges = [];
        for (const block of (Array.isArray(body.exactActivities) ? body.exactActivities : [])) {
          const startTime = String(block?.startTime || ''), endTime = String(block?.endTime || ''), activityId = String(block?.activityId || '').trim().toUpperCase();
          if (!TEAM_SCHEDULE_EXACT_TIME_RE.test(startTime) || !TEAM_SCHEDULE_EXACT_TIME_RE.test(endTime) || !Object.prototype.hasOwnProperty.call(STATUS_WALL_SCHEDULE_ACTIVITY_LABELS, activityId)) {
            return json(res, 400, { ok: false, error: 'Exact activity blocks require a valid start time, end time, and activity.' });
          }
          let start = ptoLogic.minutesOf(startTime), end = ptoLogic.minutesOf(endTime);
          if (end <= start) end += 1440;
          exactRanges.push({ start, end });
          exactActivities.push({ startTime, endTime, activityId });
        }
        exactRanges.sort((a, b) => a.start - b.start);
        for (let i = 1; i < exactRanges.length; i++) if (exactRanges[i].start < exactRanges[i - 1].end) return json(res, 400, { ok: false, error: 'Exact activity blocks cannot overlap.' });
      }
      const shiftStartEastern = off ? null : String(body.shiftStartEastern || '');
      const shiftEndEastern = off ? null : String(body.shiftEndEastern || '');
      if (!off && (!ptoLogic.validTime(shiftStartEastern) || !ptoLogic.validTime(shiftEndEastern))) {
        return json(res, 400, { ok: false, error: 'A valid shift start and end time (30-minute increments) are required.' });
      }
      const now = new Date().toISOString();
      const schedules = await loadScheduleSnapshot();
      const record = (schedules.schedules || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === email && x.active).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
      if (!record) return json(res, 400, { ok: false, error: 'This team member has no active schedule record yet - ask an admin to create one first.' });
      const queuedTemplate = { employeeEmail: email, weekday, off, shiftStartEastern, shiftEndEastern, assignments, exactActivities, updatedBy: identity, updatedAt: now };
      const pending = await cloudStore.kvGetJson(SCHEDULE_TEMPLATE_UPDATES_KEY, []);
      pending.push(queuedTemplate);
      await cloudStore.kvSetJson(SCHEDULE_TEMPLATE_UPDATES_KEY, pending);
      // Optimistic local reflection, same reasoning as the day-override POST above.
      record.weekly[weekday] = { off, shiftStartEastern, shiftEndEastern, overnight: record.weekly?.[weekday]?.overnight || false, assignments, defaultAssignment: record.weekly?.[weekday]?.defaultAssignment || '' };
      if (!off) {
        record.exactActivities = record.exactActivities || {};
        record.exactActivities[weekday] = exactActivities;
      } else if (record.exactActivities) {
        delete record.exactActivities[weekday];
      }
      await cloudStore.kvSetJson('mtdkpi:snapshot:schedules', schedules);
      snapshotCache.set('mtdkpi:snapshot:schedules', { value: schedules, at: Date.now() });
      return json(res, 200, { ok: true });
    }

    if (parsed.pathname === '/api/my/team-attendance/attachment' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.employeeEmail || '');
      const date = String(body.date || '');
      const filename = String(body.filename || '').trim();
      const contentBase64 = String(body.contentBase64 || '');
      if (!email || !ptoLogic.validDate(date)) return json(res, 400, { ok: false, error: 'A valid employee and date are required.' });
      if (!filename || !contentBase64) return json(res, 400, { ok: false, error: 'A file is required.' });
      if (contentBase64.length > MAX_ATTACHMENT_BASE64_LENGTH) return json(res, 400, { ok: false, error: 'File is too large. Please attach a file under 3MB.' });
      const roster = await loadRosterSnapshot();
      const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const leaderName = String(signedInEmployee?.employeeName || session.employeeName || '').trim();
      const memberEmails = new Set(scopedTeamMembers(roster, identity, session, session.employeeName, true, false, true).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
      if (!memberEmails.has(email)) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      const attendance = await loadAttendanceSnapshot();
      const code = ptoLogic.attendanceCodeOnDate(attendance, email, date) || '';
      if (!ATTACHMENT_LEAVE_CODES.includes(code)) return json(res, 400, { ok: false, error: 'Attachments can only be added to a day currently marked Sick Leave or Emergency Leave.' });
      const queue = await cloudStore.kvGetJson(ATTENDANCE_ATTACHMENTS_KEY, []);
      queue.push({ employeeEmail: email, date, code, filename, contentBase64, uploadedBy: identity, uploadedAt: new Date().toISOString() });
      await cloudStore.kvSetJson(ATTENDANCE_ATTACHMENTS_KEY, queue);
      const attachmentIndex = await cloudStore.kvGetJson(ATTENDANCE_ATTACHMENT_INDEX_KEY, {});
      const indexKey = `${email}|${date}`;
      attachmentIndex[indexKey] = [...(attachmentIndex[indexKey] || []), { filename, uploadedBy: identity, uploadedAt: new Date().toISOString() }];
      await cloudStore.kvSetJson(ATTENDANCE_ATTACHMENT_INDEX_KEY, attachmentIndex);
      return json(res, 200, { ok: true, code });
    }

    if (parsed.pathname === '/api/my/team-coaching' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName);
      const memberEmails = new Set(assignedMembers.map(x => ptoLogic.cleanEmail(x.employeeEmail)));
      const data = await loadCoaching();
      // The QA reviewer also sees whatever coaching logs she's personally initiated on behalf
      // of a team lead, even for an employee who isn't one of her own direct reports.
      const records = (data.records || []).filter(x => memberEmails.has(ptoLogic.cleanEmail(x.employeeEmail)) || (portalRoleFor(identity) === 'BQA' && x.createdBy === identity)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const byId = new Map((data.records || []).map(x => [x.coachingId, x]));
      // A coaching session can explicitly link to an earlier one covering the SAME underlying
      // problem (not just the same category - a team lead may file two "Performance / KPI"
      // sessions for entirely unrelated reasons, which shouldn't count as progression). Walking
      // that chain here (not storing it) means occurrence numbers always reflect the current
      // chain even if a link is ever corrected later.
      const occurrenceNumberFor = record => {
        let count = 1, current = record, guard = 0;
        while (current.linkedFromCoachingId && guard++ < 50) {
          const previous = byId.get(current.linkedFromCoachingId);
          if (!previous) break;
          count++; current = previous;
        }
        return count;
      };
      const withProgression = records.map(r => ({
        ...r,
        occurrenceNumber: occurrenceNumberFor(r),
        linkedFromSummary: r.linkedFromCoachingId && byId.has(r.linkedFromCoachingId)
          ? { coachingId: r.linkedFromCoachingId, coachingDate: byId.get(r.linkedFromCoachingId).coachingDate, category: byId.get(r.linkedFromCoachingId).category }
          : null
      }));
      return json(res, 200, { ok: true, isTeamLeader: memberEmails.size > 0, categories: COACHING_CATEGORIES, members: assignedMembers.map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName })), records: withProgression, lastUpdated: data.lastUpdated || '' });
    }

    if (parsed.pathname === '/api/my/team-coaching' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.employeeEmail || '');
      const coachingDate = String(body.coachingDate || '');
      const category = String(body.category || '');
      const observation = String(body.observation || '').trim();
      if (!email || !ptoLogic.validDate(coachingDate)) return json(res, 400, { ok: false, error: 'A valid employee and coaching date are required.' });
      if (!COACHING_CATEGORIES.includes(category)) return json(res, 400, { ok: false, error: 'A valid coaching category is required.' });
      if (!observation) return json(res, 400, { ok: false, error: 'A specific observation is required.' });
      const roster = await loadRosterSnapshot();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
      const isDirectReport = Boolean(employee) && scopedTeamMembers(roster, identity, session, session.employeeName, false).some(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
      // The QA DSAT reviewer can also file a coaching log for any active employee whose
      // validated DSAT calls for it, on behalf of that employee's actual team lead - not just
      // her own reports. The record still attributes teamLeadEmail/teamLeadName to the real
      // team lead; createdBy (below) is what shows it was actually entered by QA.
      const isQaOnBehalf = !isDirectReport && portalRoleFor(identity) === 'BQA' && employee && employee.active !== false;
      if (!isDirectReport && !isQaOnBehalf) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      const currentStanding = await buildCoachingStandingSnapshot(email);
      const data = await loadCoaching();
      // Explicit linkage to an earlier session on the same underlying problem, not an
      // auto-detected one - the team lead decides whether this is really a continuation.
      // Restricted to the SAME employee, any category (see the GET route's comment above).
      let linkedFromCoachingId = null;
      if (body.linkedFromCoachingId) {
        const linkTarget = (data.records || []).find(x => x.coachingId === String(body.linkedFromCoachingId));
        if (!linkTarget) return json(res, 400, { ok: false, error: 'The coaching session to link from could not be found.' });
        if (ptoLogic.cleanEmail(linkTarget.employeeEmail) !== email) return json(res, 400, { ok: false, error: 'Can only link to a previous session for the same employee.' });
        linkedFromCoachingId = linkTarget.coachingId;
      }
      const year = coachingDate.slice(0, 4);
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const coachingId = `COACH-${year}-${String(sequence).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const status = body.status === 'SENT' ? 'SENT' : 'DRAFT';
      const record = {
        coachingId, employeeEmail: email, employeeName: employee.employeeName || email, employeeId: employee.employeeId || '',
        teamLeadEmail: isQaOnBehalf ? ptoLogic.cleanEmail(employee.teamLeadEmail || '') : identity,
        teamLeadName: isQaOnBehalf ? (employee.teamLeadName || '') : (String((roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity)?.employeeName || session.employeeName || '').trim()),
        coachingDate, category, currentStanding, observation, linkedFromCoachingId,
        // Discussion & Development Plan, Action Plan, and Follow-Up Date are filled in by the
        // employee at acknowledge time (see the 'acknowledge' action below), not by the team
        // lead who files this session.
        discussionSummary: '', actionPlan: '', targetFollowUpDate: null,
        status, createdAt: now, updatedAt: now, sentAt: status === 'SENT' ? now : null,
        acknowledgment: null, createdBy: identity, initiatedByQa: isQaOnBehalf ? (session.employeeName || identity) : null
      };
      data.sequenceByYear[year] = sequence;
      data.records.push(record);
      await saveCoaching(data);
      await appendCoachingAudit(coachingId, status === 'SENT' ? 'CREATED_AND_SENT' : 'CREATED_DRAFT', { user: identity, newValue: record });
      return json(res, 201, { ok: true, record });
    }

    const coachingMatch = parsed.pathname.match(/^\/api\/my\/(?:team-)?coaching\/([^/]+)(?:\/(send|acknowledge|clear-followup))?$/);
    if (coachingMatch) {
      const coachingId = decodeURIComponent(coachingMatch[1]), action = coachingMatch[2] || '';
      const data = await loadCoaching();
      const index = (data.records || []).findIndex(x => x.coachingId === coachingId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Coaching record not found.' });
      const current = data.records[index];
      const isOwner = ptoLogic.cleanEmail(current.teamLeadEmail) === identity;
      if (req.method === 'GET' && !action) {
        if (!isOwner && ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'Not authorized to view this coaching record.' });
        if (!isOwner && current.status === 'DRAFT') return json(res, 404, { ok: false, error: 'Coaching record not found.' });
        return json(res, 200, { ok: true, record: current });
      }
      const body = await readJsonBody(req);
      const now = new Date().toISOString();
      if (req.method === 'PUT' && !action) {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who created this record can edit it.' });
        if (current.status !== 'DRAFT') return json(res, 409, { ok: false, error: 'Only a draft coaching record can be edited.' });
        const next = {
          ...current,
          category: COACHING_CATEGORIES.includes(body.category) ? body.category : current.category,
          observation: String(body.observation ?? current.observation).trim(),
          updatedAt: now
        };
        data.records[index] = next;
        await saveCoaching(data);
        await appendCoachingAudit(coachingId, 'EDITED', { user: identity, previousValue: current, newValue: next });
        return json(res, 200, { ok: true, record: next });
      }
      if (req.method === 'DELETE' && !action) {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who created this record can delete it.' });
        if (current.status === 'ACKNOWLEDGED') return json(res, 409, { ok: false, error: 'An acknowledged coaching record cannot be deleted.' });
        data.records.splice(index, 1);
        data.deletedCoachingIds = [...new Set([...(data.deletedCoachingIds || []), coachingId])];
        await saveCoaching(data);
        await appendCoachingAudit(coachingId, 'DELETED', { user: identity, previousValue: current });
        return json(res, 200, { ok: true, deleted: coachingId });
      }
      if (action === 'send') {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who created this record can send it.' });
        if (current.status !== 'DRAFT') return json(res, 409, { ok: false, error: 'Only a draft coaching record can be sent.' });
        const next = { ...current, status: 'SENT', sentAt: now, updatedAt: now };
        data.records[index] = next;
        await saveCoaching(data);
        await appendCoachingAudit(coachingId, 'SENT', { user: identity, previousValue: current.status, newValue: 'SENT' });
        return json(res, 200, { ok: true, record: next });
      }
      if (action === 'revise') {
        // Corrects a final decision the employee has not signed yet. Only the approver who made it, or HR, can do this,
        // and the original values are kept in the record's revisions list and the audit log.
        const isDecider = ptoLogic.cleanEmail(current.decidedBy || '') === identity;
        const isHr = identity === FINAL_DISCIPLINARY_APPROVER_EMAIL;
        if (!isDecider && !isHr) return json(res, 403, { ok: false, error: 'Only the approver who made the decision, or HR, can revise it.' });
        if (current.status !== 'DECIDED') return json(res, 409, { ok: false, error: 'Only a decided case the employee has not signed yet can be revised.' });
        const revisionReason = String(body.revisionReason || '').trim();
        if (!revisionReason) return json(res, 400, { ok: false, error: 'Please give the reason for revising the decision.' });
        const finalTier = DISCIPLINE_TIERS.includes(body.finalTier) ? body.finalTier : current.finalTier;
        const sanctionDate = ptoLogic.validDate(body.sanctionDate) ? body.sanctionDate : current.sanctionDate;
        const { suggestedSanction: ladderSanction } = disciplinaryInstanceAndSanction(finalTier, current.employeeEmail, current.infractionDate, (data.records || []).filter(x => x.violationId !== violationId));
        const finalSanction = DISCIPLINE_LADDER[finalTier]?.includes(body.finalSanction) ? body.finalSanction : ladderSanction;
        const circumstanceNotes = String(body.circumstanceNotes ?? current.circumstanceNotes ?? '').trim();
        const cleansingExpiryDate = disciplinaryCleansingExpiry(sanctionDate, finalTier);
        const revision = {
          revisedBy: identity, revisedByName: session.employeeName, revisedAt: now, reason: revisionReason,
          previous: { finalTier: current.finalTier, finalSanction: current.finalSanction, sanctionDate: current.sanctionDate, cleansingExpiryDate: current.cleansingExpiryDate, circumstanceNotes: current.circumstanceNotes }
        };
        const next = { ...current, finalTier, finalSanction, circumstanceNotes, sanctionDate, cleansingExpiryDate, revisions: [...(current.revisions || []), revision], updatedAt: now };
        data.records[index] = next;
        await saveDisciplinary(data);
        await appendDisciplinaryAudit(violationId, 'DECISION_REVISED', { user: identity, previousValue: current, newValue: next, notes: revisionReason });
        return json(res, 200, { ok: true, record: next });
      }
      if (action === 'acknowledge') {
        if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'You can only sign your own coaching record.' });
        if (current.status !== 'SENT') return json(res, 409, { ok: false, error: 'Only a sent coaching record can be acknowledged.' });
        const signedName = String(body.signedName || '').trim();
        if (!signedName) return json(res, 400, { ok: false, error: 'Please type your full name to sign.' });
        const next = {
          ...current, status: 'ACKNOWLEDGED', updatedAt: now,
          discussionSummary: String(body.discussionSummary ?? current.discussionSummary ?? '').trim(),
          actionPlan: String(body.actionPlan ?? current.actionPlan ?? '').trim(),
          targetFollowUpDate: ptoLogic.validDate(body.targetFollowUpDate) ? body.targetFollowUpDate : (body.targetFollowUpDate === null ? null : current.targetFollowUpDate),
          acknowledgment: { signedName, signedAt: now, repComments: String(body.repComments || '').trim() }
        };
        data.records[index] = next;
        await saveCoaching(data);
        await appendCoachingAudit(coachingId, 'ACKNOWLEDGED', { user: identity, previousValue: current.status, newValue: 'ACKNOWLEDGED', notes: signedName });
        return json(res, 200, { ok: true, record: next });
      }
      if (action === 'clear-followup') {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who created this record can clear its follow-up date.' });
        if (!['SENT', 'ACKNOWLEDGED'].includes(current.status)) return json(res, 409, { ok: false, error: 'This record has no follow-up date to clear.' });
        if (!current.targetFollowUpDate) return json(res, 409, { ok: false, error: 'This record has no follow-up date to clear.' });
        const next = { ...current, targetFollowUpDate: null, updatedAt: now };
        data.records[index] = next;
        await saveCoaching(data);
        await appendCoachingAudit(coachingId, 'FOLLOWUP_CLEARED', { user: identity, previousValue: current.targetFollowUpDate, newValue: null });
        return json(res, 200, { ok: true, record: next });
      }
      return json(res, 404, { ok: false, error: 'Unknown coaching action.' });
    }

    // Huddle Log - list this TL's own entries, defaulting to the current week; ?weekStart=
    // (a Monday, YYYY-MM-DD) selects a different week. Also returns the resolved
    // manager/co-lead recipients and this week's send status, so the UI can show a live
    // preview of who the report will go to and whether it's already gone out.
    // Daily EOD report (Mac only). POST queues a build - the local proxy (the only process with the Zendesk /
    // Jira / Graph credentials) picks the request up, gathers the data and writes it back; GET returns the
    // status and, once ready, the rendered report.
    if (parsed.pathname === '/api/my/eod-report' && req.method === 'GET') {
      if (!canUseEodReport(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const date = String(parsed.searchParams.get('date') || '');
      if (!ptoLogic.validDate(date)) return json(res, 400, { ok: false, error: 'A valid date is required.' });
      const result = await cloudStore.kvGetJson(EOD_REPORT_RESULT_PREFIX + date, null);
      if (!result) return json(res, 200, { ok: true, status: 'none' });
      if (result.status === 'done' && result.data) return json(res, 200, { ok: true, status: 'done', generatedAt: result.generatedAt, html: eodReportHtml(result.data, { HUDDLE_BRAND, huddleSectionCard, huddleTableHead, escapeHtml }), email: eodEmailDraft(result.data, { escapeHtml }) });
      return json(res, 200, { ok: true, status: result.status || 'none', progress: result.progress || '', error: result.error || '', requestedAt: result.requestedAt || '' });
    }
    if (parsed.pathname === '/api/my/eod-report' && req.method === 'POST') {
      if (!canUseEodReport(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const date = String(body.date || '');
      if (!ptoLogic.validDate(date)) return json(res, 400, { ok: false, error: 'A valid date is required.' });
      if (date > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) return json(res, 400, { ok: false, error: 'That date is in the future.' });
      const current = await cloudStore.kvGetJson(EOD_REPORT_REQUEST_KEY, null);
      if (current && ['queued', 'running'].includes(current.status) && Date.now() - Date.parse(current.requestedAt || 0) < 10 * 60 * 1000) return json(res, 409, { ok: false, error: 'A report is already being generated. Wait for it to finish.' });
      const clip = v => String(v || '').trim().slice(0, 1500);
      const notes = { inbox: clip(body.notes?.inbox), resolution: clip(body.notes?.resolution), chat: clip(body.notes?.chat), dashboard: clip(body.notes?.dashboard) };
      const requestedAt = new Date().toISOString();
      await cloudStore.kvSetJson(EOD_REPORT_RESULT_PREFIX + date, { status: 'queued', progress: 'Waiting for the report server', requestedAt });
      await cloudStore.kvSetJson(EOD_REPORT_REQUEST_KEY, { date, notes, status: 'queued', requestedAt, requestedBy: identity });
      return json(res, 200, { ok: true, status: 'queued' });
    }

    if (parsed.pathname === '/api/my/huddle-log' && req.method === 'GET') {
      const { year, month, day } = easternDateParts(new Date());
      const requestedWeekStart = parsed.searchParams.get('weekStart');
      const weekMonday = ptoLogic.validDate(requestedWeekStart) ? mondayOfWeek(requestedWeekStart) : mondayOfWeek(`${year}-${month}-${day}`);
      const weekSunday = addDaysToDateStr(weekMonday, 6);
      const data = await loadHuddleLog();
      const records = (data.records || [])
        .filter(x => ptoLogic.cleanEmail(x.teamLeadEmail) === identity && x.huddleDate >= weekMonday && x.huddleDate <= weekSunday)
        .sort((a, b) => a.huddleDate.localeCompare(b.huddleDate));
      const roster = await loadRosterSnapshot();
      const { managerEmail, managerName, coLeads } = resolveHuddleRecipients(roster, identity);
      const overrideCc = (data.coLeadOverrides || {})[identity];
      return json(res, 200, {
        ok: true, weekMonday, weekSunday, records,
        managerEmail, managerName,
        coLeads, ccOverride: Array.isArray(overrideCc) ? overrideCc : null,
        reportStatus: data.reportState?.[identity] || null,
        isTeamLead: Boolean(managerEmail)
      });
    }

    if (parsed.pathname === '/api/my/huddle-log' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!ptoLogic.validDate(body.huddleDate)) return json(res, 400, { ok: false, error: 'A valid huddle date is required.' });
      const keyUpdates = String(body.keyUpdates || '').trim();
      const concernsRaised = String(body.concernsRaised || '').trim();
      const decisionsNeeded = String(body.decisionsNeeded || '').trim();
      const actions = Array.isArray(body.actions) ? body.actions
        .map(a => ({ description: String(a?.description || '').trim(), status: HUDDLE_ACTION_STATUSES.includes(a?.status) ? a.status : 'Open', owner: String(a?.owner || '').trim() }))
        .filter(a => a.description) : [];
      if (!keyUpdates && !concernsRaised && !decisionsNeeded && !actions.length) return json(res, 400, { ok: false, error: 'Log at least one of: key updates, concerns, actions, or decisions needed.' });
      const roster = await loadRosterSnapshot();
      const tlRecord = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity);
      const data = await loadHuddleLog();
      const year = body.huddleDate.slice(0, 4);
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const record = {
        huddleId: `HUDDLE-${year}-${String(sequence).padStart(4, '0')}`,
        teamLeadEmail: identity, teamLeadName: tlRecord?.employeeName || session.employeeName || identity,
        huddleDate: body.huddleDate, keyUpdates, concernsRaised, actions, decisionsNeeded,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      data.sequenceByYear[year] = sequence;
      data.records.push(record);
      await saveHuddleLog(data);
      return json(res, 201, { ok: true, record });
    }

    // These 3 literal sub-paths (co-leads/preview/send-now) MUST be checked before the generic
    // huddleLogMatch wildcard below - that regex matches ANY /api/my/huddle-log/<anything> and,
    // finding no huddle record with id "preview"/"co-leads"/"send-now", was returning a 404
    // "Huddle entry not found" before these routes ever ran (confirmed live: Preview Report was
    // silently broken since it shipped). Order matters here; do not move these below the wildcard.

    // Manual override of the auto-inferred co-Team-Lead cc list (the jobTitle heuristic in
    // resolveHuddleRecipients() won't always be right) - null/empty body.emails reverts to
    // the auto-inferred list.
    if (parsed.pathname === '/api/my/huddle-log/co-leads' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const data = await loadHuddleLog();
      data.coLeadOverrides = data.coLeadOverrides || {};
      const emails = Array.isArray(body.emails) ? body.emails.map(ptoLogic.cleanEmail).filter(Boolean) : [];
      if (emails.length) data.coLeadOverrides[identity] = emails; else delete data.coLeadOverrides[identity];
      await saveHuddleLog(data);
      return json(res, 200, { ok: true, ccOverride: emails.length ? emails : null });
    }

    // Read-only preview of a week's report content - same build path as the real send (and as
    // the automatic tick), just without the emailService.send() call. Lets a TL check what a
    // report says (or would have said) without triggering an actual email, and works for any
    // week, including the current in-progress one or a past week whose send already failed.
    if (parsed.pathname === '/api/my/huddle-log/preview' && req.method === 'GET') {
      const requestedWeekStart = parsed.searchParams.get('weekStart');
      if (!ptoLogic.validDate(requestedWeekStart)) return json(res, 400, { ok: false, error: 'A valid weekStart date is required.' });
      const weekMonday = mondayOfWeek(requestedWeekStart);
      const { weekSunday, managerEmail, ccList, entries, subject, html } = await buildHuddleWeeklyReport(identity, weekMonday);
      return json(res, 200, { ok: true, weekMonday, weekSunday, subject, html, entryCount: entries.length, managerEmail, ccList });
    }

    // Manual "send now" for a completed week - lets a TL send early rather than waiting for
    // the automatic tick, or resend after a failure. weekStart must be a Monday on or before
    // the current week's Monday (can't send a report for a week that hasn't happened yet).
    if (parsed.pathname === '/api/my/huddle-log/send-now' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!ptoLogic.validDate(body.weekStart)) return json(res, 400, { ok: false, error: 'A valid weekStart date is required.' });
      const weekMonday = mondayOfWeek(body.weekStart);
      const { year, month, day } = easternDateParts(new Date());
      if (weekMonday > mondayOfWeek(`${year}-${month}-${day}`)) return json(res, 400, { ok: false, error: "Can't send a report for a week that hasn't started yet." });
      try {
        const { entries, managerEmail, ccList } = await sendHuddleWeeklyReport(identity, weekMonday);
        const data = await loadHuddleLog();
        data.reportState = data.reportState || {};
        data.reportState[identity] = { lastSentWeekKey: weekMonday, sentAt: new Date().toISOString(), status: 'Sent (manual)' };
        await saveHuddleLog(data);
        return json(res, 200, { ok: true, sentEntryCount: entries.length, managerEmail, ccList });
      } catch (error) {
        return json(res, 502, { ok: false, error: error.message });
      }
    }

    const huddleLogMatch = parsed.pathname.match(/^\/api\/my\/huddle-log\/([^/]+)$/);
    if (huddleLogMatch) {
      const huddleId = decodeURIComponent(huddleLogMatch[1]);
      const data = await loadHuddleLog();
      const index = (data.records || []).findIndex(x => x.huddleId === huddleId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Huddle entry not found.' });
      const current = data.records[index];
      if (ptoLogic.cleanEmail(current.teamLeadEmail) !== identity) return json(res, 403, { ok: false, error: 'Only the team lead who logged this entry can edit or delete it.' });
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        const actions = Array.isArray(body.actions) ? body.actions
          .map(a => ({ description: String(a?.description || '').trim(), status: HUDDLE_ACTION_STATUSES.includes(a?.status) ? a.status : 'Open', owner: String(a?.owner || '').trim() }))
          .filter(a => a.description) : current.actions;
        const next = {
          ...current,
          huddleDate: ptoLogic.validDate(body.huddleDate) ? body.huddleDate : current.huddleDate,
          keyUpdates: body.keyUpdates != null ? String(body.keyUpdates).trim() : current.keyUpdates,
          concernsRaised: body.concernsRaised != null ? String(body.concernsRaised).trim() : current.concernsRaised,
          decisionsNeeded: body.decisionsNeeded != null ? String(body.decisionsNeeded).trim() : current.decisionsNeeded,
          actions, updatedAt: new Date().toISOString()
        };
        data.records[index] = next;
        await saveHuddleLog(data);
        return json(res, 200, { ok: true, record: next });
      }
      if (req.method === 'DELETE') {
        data.records.splice(index, 1);
        await saveHuddleLog(data);
        return json(res, 200, { ok: true, deleted: huddleId });
      }
    }

    if (parsed.pathname === '/api/my/coaching' && req.method === 'GET') {
      const data = await loadCoaching();
      const records = (data.records || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === identity && x.status !== 'DRAFT').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { ok: true, records, lastUpdated: data.lastUpdated || '' });
    }

    if (parsed.pathname === '/api/my/team-evaluations' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName);
      const memberEmails = new Set(assignedMembers.map(x => ptoLogic.cleanEmail(x.employeeEmail)));
      const data = await loadEvaluations();
      const records = (data.records || []).filter(x => memberEmails.has(ptoLogic.cleanEmail(x.employeeEmail))).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, {
        ok: true, isTeamLeader: memberEmails.size > 0, periods: EVALUATION_PERIODS,
        members: assignedMembers.map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName, hireDate: x.hireDate || '', jobTitle: x.jobTitle || '' })),
        records, lastUpdated: data.lastUpdated || ''
      });
    }

    if (parsed.pathname === '/api/my/ticket-audit' && req.method === 'GET') {
      // Mac sees his whole team; one of his own reports signed in sees only their own tickets -
      // never a teammate's. Not rolled out to every team lead the way the other TL-only tabs
      // (Team Roster, Coaching, etc.) are - see ticketAuditAccess() above.
      const roster = await loadRosterSnapshot();
      const access = ticketAuditAccess(identity, roster, session);
      if (!access.allowed) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const snapshot = await loadTicketAuditSnapshot();
      const tickets = (snapshot.tickets || []).filter(t => access.ownedEmails.has(ptoLogic.cleanEmail(t.employeeEmail)));
      return json(res, 200, { ok: true, isTeamView: access.isTeamView, readOnly: Boolean(access.readOnly), generatedAt: snapshot.generatedAt || '', tickets });
    }

    // Admin-only (Mac) - cross-checks the "Lofty TA Escalations" Teams GC against Zendesk's
    // escalated_to_supervisor tag, run daily by zendesk-proxy.js. Not scoped per-rep like the
    // other team-lead tabs since the whole point is a company-wide reconciliation view.
    if (parsed.pathname === '/api/my/escalation-reconciliation' && req.method === 'GET') {
      if (!ADMIN_EMAILS.has(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const snapshot = await loadEscalationReconciliationSnapshot();
      return json(res, 200, { ok: true, ...snapshot });
    }

    // Grounding data (recent comments, matching Help Center articles, matching Jira issues) for
    // one specific ticket is fetched only on demand - see the comment on
    // loadTicketAuditSnapshot() above for why. Both routes below re-check the ticket actually
    // belongs to someone the caller is allowed to see (their whole team for Mac, just
    // themselves for one of his reports) before queueing/returning anything.
    if (parsed.pathname === '/api/my/ticket-audit/resolution-request' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ticketId = String(body.ticketId || '').trim();
      if (!ticketId) return json(res, 400, { ok: false, error: 'A ticket ID is required.' });
      const roster = await loadRosterSnapshot();
      const access = ticketAuditAccess(identity, roster, session);
      if (!access.allowed || access.readOnly) return json(res, 403, { ok: false, error: access.readOnly ? 'View-only access.' : 'Not authorized.' });
      const snapshot = await loadTicketAuditSnapshot();
      const owned = (snapshot.tickets || []).some(t => String(t.ticketId) === ticketId && access.ownedEmails.has(ptoLogic.cleanEmail(t.employeeEmail)));
      if (!owned) return json(res, 403, { ok: false, error: 'That ticket is not in your backlog.' });
      const queue = await cloudStore.kvGetJson(TICKET_RESOLUTION_REQUESTS_KEY, []);
      queue.push({ ticketId, requestedBy: identity, requestedAt: new Date().toISOString() });
      await cloudStore.kvSetJson(TICKET_RESOLUTION_REQUESTS_KEY, queue);
      return json(res, 200, { ok: true, queued: true });
    }

    if (parsed.pathname === '/api/my/ticket-audit/resolution-result' && req.method === 'GET') {
      const ticketId = String(parsed.searchParams.get('ticketId') || '').trim();
      if (!ticketId) return json(res, 400, { ok: false, error: 'A ticket ID is required.' });
      const roster = await loadRosterSnapshot();
      const access = ticketAuditAccess(identity, roster, session);
      if (!access.allowed || access.readOnly) return json(res, 403, { ok: false, error: access.readOnly ? 'View-only access.' : 'Not authorized.' });
      const snapshot = await loadTicketAuditSnapshot();
      const owned = (snapshot.tickets || []).some(t => String(t.ticketId) === ticketId && access.ownedEmails.has(ptoLogic.cleanEmail(t.employeeEmail)));
      if (!owned) return json(res, 403, { ok: false, error: 'That ticket is not in your backlog.' });
      const results = await cloudStore.kvGetJson(TICKET_RESOLUTION_RESULTS_KEY, {});
      const result = results[ticketId] || null;
      return json(res, 200, { ok: true, ready: Boolean(result), result });
    }

    // Open to every rep (unlike Ticket Audit) - the SMB Referral Rewards Program is available to
    // any Support/Onboarding rep, not just Mac's team. Scope per upsellReferralsAccess(): a plain
    // rep sees only their own rows, a Team Lead also sees their reports', and SOM sees everyone
    // company-wide - all matched by employeeEmail (resolved server-side in zendesk-proxy.js
    // against the roster from the sheet's free-text TSR Name column).
    if (parsed.pathname === '/api/my/upsell-referrals' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const access = upsellReferralsAccess(identity, roster, session);
      const snapshot = await loadUpsellReferralsSnapshot();
      const referrals = access.ownedEmails ? (snapshot.referrals || []).filter(r => access.ownedEmails.has(r.employeeEmail)) : (snapshot.referrals || []);
      return json(res, 200, { ok: true, generatedAt: snapshot.generatedAt || '', isTeamView: access.isTeamView, referrals });
    }

    // Probationary KPI Metrics: a running, live-computed table (Productivity/CSAT/Attendance/
    // Process Compliance -> weighted total) for direct reports still within their first 5
    // months, separate from the formal Month 2-4 evaluation form above. Confirmed formula
    // (2026-08-25, cross-checked against 3 real employees' TOTAL SCORE until it matched
    // exactly): Productivity 40% (periods 1-3 unique Lofty tickets assigned, periods 4-5
    // incoming calls - computed in zendesk-proxy.js, the only place with Zendesk API access,
    // synced here via mtdkpi:snapshot:probation-metrics), CSAT 30% (tiered), Attendance 15%
    // (direct passthrough, computed here from snapshot data via ptoLogic.computeAttendanceForRange
    // since this server has no Zendesk access but does have roster/schedule/attendance
    // snapshots), Process Compliance 15% (manual entry only - no automated source yet).
    const PROBATION_COMPLIANCE_KEY = 'mtdkpi:probation-compliance';
    // Months 4-5 Productivity is flexible (pure calls vs pure non-voice work, per business
    // need - not a fixed kpiType rule). zendesk-proxy.js computes BOTH counts for those
    // months; this store lets a Team Lead pick which one actually applies for a given
    // employee/period, defaulting to metrics.defaultProductivityKind (a kpiType-based guess)
    // when no explicit choice has been made yet.
    const PROBATION_PRODUCTIVITY_KIND_KEY = 'mtdkpi:probation-productivity-kind';
    // Voice reps naturally log fewer tickets/calls per hour than Email/Non-Voice reps (call
    // handling time vs. quick ticket turnaround), so the New Hire KPI Tiered Rating sheet gives
    // them a lower bar - everything else in the formula (CSAT/Attendance/Process Compliance) is
    // channel-agnostic, confirmed 2026-08-26.
    function scoreProductivityTierPortal(count, kpiType) {
      if (count == null) return 0;
      const tiers = kpiType === 'Voice Jr TSR'
        ? [{ min: 15, tier: 100 }, { min: 14, tier: 90 }, { min: 13, tier: 80 }, { min: 12, tier: 70 }]
        : [{ min: 25, tier: 100 }, { min: 22, tier: 90 }, { min: 19, tier: 80 }, { min: 16, tier: 70 }];
      for (const t of tiers) if (count >= t.min) return t.tier;
      return 60;
    }
    function scoreCsatTierPortal(pct) {
      if (pct == null) return null;
      if (pct >= 95) return 100;
      if (pct >= 90) return 90;
      if (pct >= 85) return 80;
      if (pct >= 80) return 70;
      return 0;
    }
    // Shared by /api/my/team-probation-kpi (a Team Lead reviewing every direct report) and
    // /api/my/probation-kpi (a rep reviewing their own progress) - one row per period
    // 1..currentEvalMonth so the full trend so far is visible, not just whatever's in progress.
    function buildProbationRowsForMember(member, info, rosterRecords, metricsSnapshot, complianceStore, productivityKindStore, schedules, attendance, today) {
      const email = ptoLogic.cleanEmail(member.employeeEmail);
      const periodsForEmployee = metricsSnapshot.byEmployee?.[email] || {};
      const out = [];
      for (let periodNumber = 1; periodNumber <= info.evalMonth; periodNumber++) {
        const isCurrentPeriod = periodNumber === info.evalMonth;
        const periodStart = periodNumber === 1 ? member.hireDate : addMonthsToDate(member.hireDate, periodNumber - 1);
        const periodEndExclusive = addMonthsToDate(member.hireDate, periodNumber);
        const periodEndInclusive = new Date(new Date(periodEndExclusive + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
        const windowEnd = isCurrentPeriod && today < periodEndInclusive ? today : periodEndInclusive;
        const metrics = periodsForEmployee[periodNumber] || null;
        const attendanceRange = ptoLogic.computeAttendanceForRange(rosterRecords, schedules, attendance, email, periodStart, windowEnd);
        const reliability = ptoLogic.computeReliabilityForRange(rosterRecords, schedules, attendance, email, periodStart, windowEnd);
        const canChooseKind = periodNumber >= 4;
        const selectedKind = productivityKindStore?.[email]?.[periodNumber] || metrics?.defaultProductivityKind || 'tickets';
        const productivityCount = metrics && !metrics.error ? (selectedKind === 'calls' ? metrics.productivityCalls : metrics.productivityTickets) : null;
        const productivityWorkedDays = attendanceRange?.scheduledWorkdays || null;
        // "Total Worked Tickets" on the real tier sheet is a daily average (count ÷ worked
        // days in the period so far), not a cumulative total - confirmed 2026-08-26 against a
        // real employee's spreadsheet row (312 tickets / 23 worked days = 13.6 -> rounds to
        // 14 -> the 60% floor tier, not 100% for the raw 312).
        const productivityRaw = productivityCount != null && productivityWorkedDays ? Math.round(productivityCount / productivityWorkedDays) : null;
        const productivityTier = productivityRaw != null ? scoreProductivityTierPortal(productivityRaw, member.kpiType) : null;
        const csatRate = metrics && !metrics.error && (metrics.csatGood + metrics.csatBad) > 0 ? metrics.csatGood / (metrics.csatGood + metrics.csatBad) * 100 : null;
        const csatTier = scoreCsatTierPortal(csatRate);
        const compliancePercent = complianceStore?.[email]?.[periodNumber]?.percent ?? null;
        // Attendance score = reliability (tardiness and lost hours factored in), not plain present-or-not days.
        const attendancePercent = reliability?.reliabilityPercentage ?? null;
        const weighted = {
          productivity: productivityTier == null ? null : productivityTier * 0.40,
          csat: csatTier == null ? null : csatTier * 0.30,
          processCompliance: compliancePercent == null ? null : compliancePercent * 0.15,
          attendance: attendancePercent == null ? null : attendancePercent * 0.15
        };
        // Process Compliance is manual-entry-only and often hasn't been typed in yet, but that
        // shouldn't hide the other 3 components' progress behind a blank "Incomplete" - show a
        // provisional total (missing pieces count as 0) so there's always something to look at,
        // and flag it as provisional/list what's still missing so it reads as "not final yet."
        const componentWeights = { Productivity: weighted.productivity, CSAT: weighted.csat, 'Process Compliance': weighted.processCompliance, Attendance: weighted.attendance };
        const missingComponents = Object.entries(componentWeights).filter(([, w]) => w == null).map(([name]) => name);
        const anyKnown = missingComponents.length < 4;
        const totalScore = anyKnown ? Object.values(componentWeights).reduce((sum, w) => sum + (w || 0), 0) : null;
        out.push({
          employeeEmail: email, employeeName: member.employeeName, hireDate: member.hireDate, kpiType: member.kpiType,
          periodNumber, periodStart, periodEnd: periodEndInclusive, isCurrentPeriod,
          daysRemaining: isCurrentPeriod ? Math.max(0, ptoLogic.dateRange(windowEnd, periodEndInclusive).length - 1) : 0,
          workedDays: attendanceRange?.scheduledWorkdays ?? null,
          totalScoreProvisional: missingComponents.length > 0, missingComponents,
          productivity: {
            raw: productivityRaw, totalCount: productivityCount, kind: selectedKind, canChooseKind,
            ticketsRaw: metrics?.productivityTickets ?? null, callsRaw: metrics?.productivityCalls ?? null,
            tierPercent: productivityTier, weighted: weighted.productivity, error: metrics?.error || null
          },
          csat: { raw: csatRate, good: metrics?.csatGood ?? null, bad: metrics?.csatBad ?? null, tierPercent: csatTier, weighted: weighted.csat },
          processCompliance: { raw: compliancePercent, weighted: weighted.processCompliance },
          attendance: { raw: attendancePercent, weighted: weighted.attendance, presentPercent: attendanceRange?.attendancePercentage ?? null, lostHours: reliability?.lostHours ?? null, eligibleHours: reliability?.eligibleHours ?? null, lateDays: reliability?.lateDays ?? 0, lateMinutes: reliability?.lateMinutes ?? 0, lateEstimatedDays: reliability?.lateEstimatedDays ?? 0, halfDayAbsences: reliability?.halfDayAbsences ?? 0, absenceDays: reliability?.absenceDays ?? 0, missingEntries: reliability?.missingEntries ?? 0 },
          totalScore
        });
      }
      return out;
    }
    if (parsed.pathname === '/api/my/team-probation-kpi' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName);
      const todayParts = easternDateParts(new Date());
      const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
      const probationary = assignedMembers
        .map(m => ({ member: m, info: probationEvalInfo(m.hireDate, today) }))
        .filter(x => x.info);
      const [metricsSnapshot, complianceStore, productivityKindStore, schedules, attendance] = await Promise.all([
        getSnapshot('probation-metrics', 'mtdkpi:snapshot:probation-metrics', { byEmployee: {} }),
        cloudStore.kvGetJson(PROBATION_COMPLIANCE_KEY, {}),
        cloudStore.kvGetJson(PROBATION_PRODUCTIVITY_KIND_KEY, {}),
        loadScheduleSnapshot(),
        loadAttendanceSnapshot()
      ]);
      const rows = probationary.flatMap(({ member, info }) =>
        buildProbationRowsForMember(member, info, (roster.records || []), metricsSnapshot, complianceStore, productivityKindStore, schedules, attendance, today));
      return json(res, 200, { ok: true, isTeamLeader: rows.length > 0 || assignedMembers.length > 0, rows, lastUpdated: metricsSnapshot.lastUpdated || '' });
    }

    // Self-service equivalent of /api/my/team-probation-kpi above, scoped to the caller's own
    // record - lets a rep still within their first 5 months see their own running probation
    // score trend, without waiting for a formal Evaluation to be created and shared with them.
    if (parsed.pathname === '/api/my/probation-kpi' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const me = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity);
      const todayParts = easternDateParts(new Date());
      const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
      const info = me ? probationEvalInfo(me.hireDate, today) : null;
      if (!me || !info) return json(res, 200, { ok: true, inProbation: false, rows: [] });
      const [metricsSnapshot, complianceStore, productivityKindStore, schedules, attendance] = await Promise.all([
        getSnapshot('probation-metrics', 'mtdkpi:snapshot:probation-metrics', { byEmployee: {} }),
        cloudStore.kvGetJson(PROBATION_COMPLIANCE_KEY, {}),
        cloudStore.kvGetJson(PROBATION_PRODUCTIVITY_KIND_KEY, {}),
        loadScheduleSnapshot(),
        loadAttendanceSnapshot()
      ]);
      const rows = buildProbationRowsForMember(me, info, (roster.records || []), metricsSnapshot, complianceStore, productivityKindStore, schedules, attendance, today);
      return json(res, 200, { ok: true, inProbation: true, rows, lastUpdated: metricsSnapshot.lastUpdated || '' });
    }

    // Equivalent of /api/my/team-probation-kpi above, scoped to the single (current) period an
    // evaluation covers rather than the full 1..evalMonth trend - lets either the rep (viewing
    // their own evaluation) or their team lead (viewing a report's, e.g. from Team Evaluations)
    // see the same KPI/coaching context the evaluation was written against, right on the
    // sign-and-review / preview screen. Field shapes intentionally match zendesk-proxy.js's
    // buildEvaluationAppendixData() (kpiRows/coachingLogs) so the client can share one render
    // function with the exported-PDF appendix.
    if (parsed.pathname === '/api/my/evaluation-appendix' && req.method === 'GET') {
      const evaluationId = parsed.searchParams.get('evaluationId') || '';
      const evaluations = await loadEvaluations();
      const record = (evaluations.records || []).find(r => r.evaluationId === evaluationId);
      if (!record) return json(res, 400, { ok: false, error: 'Evaluation not found.' });
      const recordEmail = ptoLogic.cleanEmail(record.employeeEmail);
      const roster = await loadRosterSnapshot();
      const isSelf = recordEmail === identity;
      const isTeamLead = !isSelf && scopedTeamMembers(roster, identity, session, session.employeeName).some(m => ptoLogic.cleanEmail(m.employeeEmail) === recordEmail);
      if (!isSelf && !isTeamLead) return json(res, 403, { ok: false, error: 'Not authorized to view this evaluation.' });
      const periodNumber = Number(String(record.evaluationPeriod || '').replace(/\D/g, '')) || null;
      const member = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === recordEmail);
      if (!periodNumber || !member?.hireDate) return json(res, 200, { ok: true, kpiRows: [], coachingLogs: [], attendanceTrend: [], qaScorecards: [] });
      const [metricsSnapshot, complianceStore, productivityKindStore, schedules, attendance, coachingData, qaScorecardData] = await Promise.all([
        getSnapshot('probation-metrics', 'mtdkpi:snapshot:probation-metrics', { byEmployee: {} }),
        cloudStore.kvGetJson(PROBATION_COMPLIANCE_KEY, {}),
        cloudStore.kvGetJson(PROBATION_PRODUCTIVITY_KIND_KEY, {}),
        loadScheduleSnapshot(),
        loadAttendanceSnapshot(),
        loadCoaching(),
        loadQaScorecards()
      ]);
      const todayParts = easternDateParts(new Date());
      const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
      const periodStart = periodNumber === 1 ? member.hireDate : addMonthsToDate(member.hireDate, periodNumber - 1);
      const periodEndExclusive = addMonthsToDate(member.hireDate, periodNumber);
      const periodEndInclusive = new Date(new Date(periodEndExclusive + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
      const windowEnd = today < periodEndInclusive ? today : periodEndInclusive;
      const metrics = metricsSnapshot.byEmployee?.[recordEmail]?.[periodNumber] || null;
      const attendanceRange = ptoLogic.computeAttendanceForRange((roster.records || []), schedules, attendance, recordEmail, periodStart, windowEnd);
      const reliability = ptoLogic.computeReliabilityForRange((roster.records || []), schedules, attendance, recordEmail, periodStart, windowEnd);
      const attendanceTrend = ptoLogic.buildAttendanceTrend((roster.records || []), schedules, attendance, recordEmail, periodStart, windowEnd).map(t => ({ ...t, periodNumber }));
      const selectedKind = productivityKindStore?.[recordEmail]?.[periodNumber] || metrics?.defaultProductivityKind || 'tickets';
      const productivityCount = metrics && !metrics.error ? (selectedKind === 'calls' ? metrics.productivityCalls : metrics.productivityTickets) : null;
      const workedDays = attendanceRange?.scheduledWorkdays || null;
      const productivityRaw = productivityCount != null && workedDays ? Math.round(productivityCount / workedDays) : null;
      const productivityTier = productivityRaw != null ? scoreProductivityTierPortal(productivityRaw, member.kpiType) : null;
      const csatRate = metrics && !metrics.error && (metrics.csatGood + metrics.csatBad) > 0 ? metrics.csatGood / (metrics.csatGood + metrics.csatBad) * 100 : null;
      const csatTier = scoreCsatTierPortal(csatRate);
      const compliancePercent = complianceStore?.[recordEmail]?.[periodNumber]?.percent ?? null;
      const attendancePercent = reliability?.reliabilityPercentage ?? null;
      const weighted = {
        productivity: productivityTier == null ? null : productivityTier * 0.40,
        csat: csatTier == null ? null : csatTier * 0.30,
        processCompliance: compliancePercent == null ? null : compliancePercent * 0.15,
        attendance: attendancePercent == null ? null : attendancePercent * 0.15
      };
      const knownWeights = Object.values(weighted);
      const totalScore = knownWeights.some(w => w != null) ? knownWeights.reduce((sum, w) => sum + (w || 0), 0) : null;
      const kpiRows = [{
        periodNumber, periodStart, periodEnd: periodEndInclusive, workedDays,
        productivityRaw, productivityTotal: productivityCount, productivityKind: selectedKind, productivityTier,
        csatRaw: csatRate, csatTier, complianceRaw: compliancePercent, attendanceRaw: attendancePercent,
        attendanceDetail: reliability ? { lostHours: reliability.lostHours, eligibleHours: reliability.eligibleHours, lateDays: reliability.lateDays, lateMinutes: reliability.lateMinutes, lateEstimatedDays: reliability.lateEstimatedDays, halfDayAbsences: reliability.halfDayAbsences, absenceDays: reliability.absenceDays, presentPercent: attendanceRange?.attendancePercentage ?? null } : null,
        totalScore, totalScoreProvisional: knownWeights.some(w => w == null)
      }];
      const coachingLogs = (coachingData.records || [])
        .filter(c => c.status !== 'DRAFT' && ptoLogic.cleanEmail(c.employeeEmail) === recordEmail && c.coachingDate >= member.hireDate && c.coachingDate <= periodEndInclusive)
        .map(c => ({ coachingDate: c.coachingDate, category: c.category, standingSummary: c.currentStanding?.performanceStatus && c.currentStanding?.finalKpi != null ? `${c.currentStanding.performanceStatus} (${c.currentStanding.finalKpi}%)` : (c.currentStanding?.performanceStatus || ''), discussionSummary: c.discussionSummary, actionPlan: c.actionPlan, status: c.status }))
        .sort((a, b) => a.coachingDate.localeCompare(b.coachingDate));
      // All QA Scorecards run against this employee during the period this evaluation covers -
      // DRAFT scorecards are excluded (mirrors coachingLogs above), same "not final until published"
      // rule used everywhere else a scorecard is surfaced outside the QA Scorecard tab itself.
      const qaScorecards = (qaScorecardData.records || [])
        .filter(q => q.status !== 'DRAFT' && ptoLogic.cleanEmail(q.employeeEmail) === recordEmail && q.evaluationDate >= member.hireDate && q.evaluationDate <= periodEndInclusive)
        .map(q => ({ evaluationDate: q.evaluationDate, ticketId: q.ticketId, purpose: q.purpose, channel: q.channel, pct: q.score?.pct ?? null, passed: q.score?.passed ?? null, hasCriticalError: Boolean(q.score?.hasCriticalError), evaluatorName: q.evaluatorName, feedback: q.feedback }))
        .sort((a, b) => a.evaluationDate.localeCompare(b.evaluationDate));
      // A supplemental KPI version stored for this employee + period (e.g. attendance with documented leave excused),
      // shown next to the official score so the appendix carries both.
      const kpiAdjustments = await cloudStore.kvGetJson('mtdkpi:evaluation-kpi-adjustments', {});
      const kpiAdjustment = kpiAdjustments?.[recordEmail]?.[periodNumber] || null;
      // Supporting documents (e.g. a medical certificate) the team lead added to this evaluation's appendix.
      const appendixDocuments = await cloudStore.kvGetJson('mtdkpi:evaluation-appendix-documents', {});
      const documents = appendixDocuments?.[recordEmail]?.[periodNumber] || [];
      return json(res, 200, { ok: true, kpiRows, coachingLogs, attendanceTrend, qaScorecards, kpiAdjustment, documents });
    }

    const probationComplianceMatch = parsed.pathname.match(/^\/api\/my\/team-probation-kpi\/([^/]+)\/compliance$/);
    if (probationComplianceMatch && req.method === 'POST') {
      const targetEmail = ptoLogic.cleanEmail(decodeURIComponent(probationComplianceMatch[1]));
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName);
      if (!assignedMembers.some(x => ptoLogic.cleanEmail(x.employeeEmail) === targetEmail)) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      const body = await readJsonBody(req);
      const periodNumber = Number(body.periodNumber);
      if (!Number.isInteger(periodNumber) || periodNumber < 1 || periodNumber > 5) return json(res, 400, { ok: false, error: 'periodNumber must be 1-5.' });
      const store = await cloudStore.kvGetJson(PROBATION_COMPLIANCE_KEY, {});
      if (body.percent === null || body.percent === '') {
        if (store[targetEmail]) delete store[targetEmail][periodNumber];
        await cloudStore.kvSetJson(PROBATION_COMPLIANCE_KEY, store);
        return json(res, 200, { ok: true, percent: null });
      }
      const percent = Number(body.percent);
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) return json(res, 400, { ok: false, error: 'percent must be 0-100.' });
      store[targetEmail] ??= {};
      store[targetEmail][periodNumber] = { percent, updatedAt: new Date().toISOString(), updatedBy: identity };
      await cloudStore.kvSetJson(PROBATION_COMPLIANCE_KEY, store);
      return json(res, 200, { ok: true, percent });
    }

    const probationKindMatch = parsed.pathname.match(/^\/api\/my\/team-probation-kpi\/([^/]+)\/productivity-kind$/);
    if (probationKindMatch && req.method === 'POST') {
      const targetEmail = ptoLogic.cleanEmail(decodeURIComponent(probationKindMatch[1]));
      const roster = await loadRosterSnapshot();
      const assignedMembers = scopedTeamMembers(roster, identity, session, session.employeeName);
      if (!assignedMembers.some(x => ptoLogic.cleanEmail(x.employeeEmail) === targetEmail)) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      const body = await readJsonBody(req);
      const periodNumber = Number(body.periodNumber), kind = String(body.kind || '');
      if (!Number.isInteger(periodNumber) || periodNumber < 4 || periodNumber > 5) return json(res, 400, { ok: false, error: 'periodNumber must be 4 or 5 - months 1-3 are always ticket-count.' });
      if (!['tickets', 'calls'].includes(kind)) return json(res, 400, { ok: false, error: "kind must be 'tickets' or 'calls'." });
      const store = await cloudStore.kvGetJson(PROBATION_PRODUCTIVITY_KIND_KEY, {});
      store[targetEmail] ??= {};
      store[targetEmail][periodNumber] = kind;
      await cloudStore.kvSetJson(PROBATION_PRODUCTIVITY_KIND_KEY, store);
      return json(res, 200, { ok: true, kind });
    }

    if (parsed.pathname === '/api/my/team-evaluations' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.employeeEmail || '');
      const evaluationPeriod = String(body.evaluationPeriod || '');
      const evaluationDate = String(body.evaluationDate || '');
      if (!email || !ptoLogic.validDate(evaluationDate)) return json(res, 400, { ok: false, error: 'A valid employee and evaluation date are required.' });
      if (!EVALUATION_PERIODS.includes(evaluationPeriod)) return json(res, 400, { ok: false, error: 'A valid evaluation period is required.' });
      const roster = await loadRosterSnapshot();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
      const isDirectReport = Boolean(employee) && scopedTeamMembers(roster, identity, session, session.employeeName, false).some(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
      if (!isDirectReport) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      const ratings = normalizeEvaluationRatings(body.ratings);
      const requiredAttributes = EVALUATION_ATTRIBUTES.filter(k => k !== 'leadershipManagement');
      if (requiredAttributes.some(k => ratings[k] == null)) return json(res, 400, { ok: false, error: 'Please rate every attribute (Leadership/Management may be left as N/A).' });
      const evaluatorComments = String(body.evaluatorComments || '').trim();
      if (!evaluatorComments) return json(res, 400, { ok: false, error: 'Evaluator comments are required.' });
      const businessUnit = String(body.businessUnit || '').trim();
      const position = String(body.position || employee.jobTitle || '').trim();
      const data = await loadEvaluations();
      const year = evaluationDate.slice(0, 4);
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const evaluationId = `EVAL-${year}-${String(sequence).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const status = body.status === 'SENT' ? 'SENT' : 'DRAFT';
      const record = {
        evaluationId, employeeEmail: email, employeeName: employee.employeeName || email, employeeId: employee.employeeId || '',
        teamLeadEmail: identity, teamLeadName: String((roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity)?.employeeName || session.employeeName || '').trim(),
        businessUnit, position, hireDate: employee.hireDate || '',
        evaluationPeriod, evaluationDate, ratings, evaluatorComments,
        employeeComments: '', status, createdAt: now, updatedAt: now, sentAt: status === 'SENT' ? now : null,
        acknowledgment: null, createdBy: identity
      };
      data.sequenceByYear[year] = sequence;
      data.records.push(record);
      await saveEvaluations(data);
      await appendEvaluationAudit(evaluationId, status === 'SENT' ? 'CREATED_AND_SENT' : 'CREATED_DRAFT', { user: identity, newValue: record });
      return json(res, 201, { ok: true, record });
    }

    const evaluationMatch = parsed.pathname.match(/^\/api\/my\/(?:team-)?evaluations\/([^/]+)(?:\/(send|acknowledge))?$/);
    if (evaluationMatch) {
      const evaluationId = decodeURIComponent(evaluationMatch[1]), action = evaluationMatch[2] || '';
      const data = await loadEvaluations();
      const index = (data.records || []).findIndex(x => x.evaluationId === evaluationId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Evaluation record not found.' });
      const current = data.records[index];
      const isOwner = ptoLogic.cleanEmail(current.teamLeadEmail) === identity;
      if (req.method === 'GET' && !action) {
        if (!isOwner && ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'Not authorized to view this evaluation record.' });
        if (!isOwner && current.status === 'DRAFT') return json(res, 404, { ok: false, error: 'Evaluation record not found.' });
        return json(res, 200, { ok: true, record: current });
      }
      const body = await readJsonBody(req);
      const now = new Date().toISOString();
      if (req.method === 'PUT' && !action) {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who created this record can edit it.' });
        if (current.status !== 'DRAFT') return json(res, 409, { ok: false, error: 'Only a draft evaluation record can be edited.' });
        const ratings = body.ratings ? normalizeEvaluationRatings(body.ratings) : current.ratings;
        const next = {
          ...current,
          evaluationPeriod: EVALUATION_PERIODS.includes(body.evaluationPeriod) ? body.evaluationPeriod : current.evaluationPeriod,
          evaluationDate: ptoLogic.validDate(body.evaluationDate) ? body.evaluationDate : current.evaluationDate,
          businessUnit: body.businessUnit !== undefined ? String(body.businessUnit).trim() : current.businessUnit,
          position: body.position !== undefined ? String(body.position).trim() : current.position,
          ratings,
          evaluatorComments: String(body.evaluatorComments ?? current.evaluatorComments).trim(),
          updatedAt: now
        };
        data.records[index] = next;
        await saveEvaluations(data);
        await appendEvaluationAudit(evaluationId, 'EDITED', { user: identity, previousValue: current, newValue: next });
        return json(res, 200, { ok: true, record: next });
      }
      if (req.method === 'DELETE' && !action) {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who created this record can delete it.' });
        if (current.status === 'ACKNOWLEDGED') return json(res, 409, { ok: false, error: 'An acknowledged evaluation record cannot be deleted.' });
        data.records.splice(index, 1);
        data.deletedEvaluationIds = [...new Set([...(data.deletedEvaluationIds || []), evaluationId])];
        await saveEvaluations(data);
        await appendEvaluationAudit(evaluationId, 'DELETED', { user: identity, previousValue: current });
        return json(res, 200, { ok: true, deleted: evaluationId });
      }
      if (action === 'send') {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who created this record can send it.' });
        if (current.status !== 'DRAFT') return json(res, 409, { ok: false, error: 'Only a draft evaluation record can be sent.' });
        const next = { ...current, status: 'SENT', sentAt: now, updatedAt: now };
        data.records[index] = next;
        await saveEvaluations(data);
        await appendEvaluationAudit(evaluationId, 'SENT', { user: identity, previousValue: current.status, newValue: 'SENT' });
        return json(res, 200, { ok: true, record: next });
      }
      if (action === 'acknowledge') {
        if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'You can only sign your own evaluation record.' });
        if (current.status !== 'SENT') return json(res, 409, { ok: false, error: 'Only a sent evaluation record can be acknowledged.' });
        const signedName = String(body.signedName || '').trim();
        if (!signedName) return json(res, 400, { ok: false, error: 'Please type your full name to sign.' });
        const next = {
          ...current, status: 'ACKNOWLEDGED', updatedAt: now,
          employeeComments: String(body.employeeComments ?? current.employeeComments ?? '').trim(),
          acknowledgment: { signedName, signedAt: now }
        };
        data.records[index] = next;
        await saveEvaluations(data);
        await appendEvaluationAudit(evaluationId, 'ACKNOWLEDGED', { user: identity, previousValue: current.status, newValue: 'ACKNOWLEDGED', notes: signedName });
        return json(res, 200, { ok: true, record: next });
      }
      return json(res, 404, { ok: false, error: 'Unknown evaluation action.' });
    }

    if (parsed.pathname === '/api/my/evaluations' && req.method === 'GET') {
      const data = await loadEvaluations();
      const records = (data.records || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === identity && x.status !== 'DRAFT').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { ok: true, records, lastUpdated: data.lastUpdated || '' });
    }

    // QA Scorecard: a QA reviewer scores one ticket interaction against the fixed rubric
    // defined above (QA_SCORECARD_CATEGORIES/CRITICAL_ERRORS). Reviewer routes below are all
    // gated on canUseQaScorecard(); the self/team-lead read view is separate (/api/my/qa-scorecards).
    // Open to every signed-in employee, not just reviewers - this is read-only rubric metadata
    // (the "Scoring breakdown" guide on the tab needs it regardless of role) plus a roster name
    // list no more sensitive than what Team Roster/Alignment target pickers already share widely.
    // The actual create/edit/reporting routes below stay canUseQaScorecard-gated.
    if (parsed.pathname === '/api/qa/scorecards/lookup-lists' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const scorecardData = await loadQaScorecards();
      const agents = activeRosterAgents(roster);
      const teamLeaders = [...new Map(agents.filter(a => a.teamLeadEmail).map(a => [a.teamLeadEmail, { employeeEmail: a.teamLeadEmail, employeeName: a.teamLeadName || a.teamLeadEmail }])).values()].sort((a, b) => a.employeeName.localeCompare(b.employeeName));
      return json(res, 200, {
        ok: true, categories: QA_SCORECARD_CATEGORIES, criticalErrors: QA_SCORECARD_CRITICAL_ERRORS,
        purposes: QA_SCORECARD_PURPOSES, channels: QA_SCORECARD_CHANNELS, passingPct: QA_SCORECARD_PASSING_PCT,
        agents, teamLeaders, liveCalibration: computeQaScorecardLiveCalibration(scorecardData.records)
      });
    }

    if (parsed.pathname === '/api/qa/scorecards/reporting' && req.method === 'GET') {
      if (!canUseQaScorecard(identity, session)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const data = await loadQaScorecards();
      const from = String(parsed.searchParams.get('from') || ''), to = String(parsed.searchParams.get('to') || '');
      const agentEmail = ptoLogic.cleanEmail(parsed.searchParams.get('agentEmail') || '');
      const teamLeadEmail = ptoLogic.cleanEmail(parsed.searchParams.get('teamLeadEmail') || '');
      let allMatching = data.records || [];
      if (from) allMatching = allMatching.filter(x => x.evaluationDate >= from);
      if (to) allMatching = allMatching.filter(x => x.evaluationDate <= to);
      if (agentEmail) allMatching = allMatching.filter(x => ptoLogic.cleanEmail(x.employeeEmail) === agentEmail);
      if (teamLeadEmail) allMatching = allMatching.filter(x => ptoLogic.cleanEmail(x.teamLeadEmail) === teamLeadEmail);
      // Scoring stats (running average, pass rate, coaching gaps) only ever count PUBLISHED
      // evaluations - a draft isn't a finished grade yet. But the History table below is the
      // only place a reviewer can find and resume a saved draft (it's deliberately hidden from
      // the agent's own "My QA Evaluations" until published), so it must show every status, not
      // just published ones, or a saved draft becomes invisible everywhere in the UI.
      const records = allMatching.filter(x => x.status === 'PUBLISHED');
      const byAgent = new Map();
      const gapCounts = new Map(); // criterionKey -> occurrences of Partly/No
      for (const r of records) {
        const key = ptoLogic.cleanEmail(r.employeeEmail);
        if (!byAgent.has(key)) byAgent.set(key, { employeeEmail: key, employeeName: r.employeeName, total: 0, sumPct: 0, passCount: 0, latestDate: '' });
        const agent = byAgent.get(key);
        agent.total++; agent.sumPct += (r.score?.pct ?? 0); if (r.score?.passed) agent.passCount++;
        if (r.evaluationDate > agent.latestDate) agent.latestDate = r.evaluationDate;
        for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) {
          const value = r.ratings?.[criterion.key];
          if (value === 'PARTLY' || value === 'NO') {
            const gapKey = criterion.key;
            if (!gapCounts.has(gapKey)) gapCounts.set(gapKey, { key: gapKey, label: criterion.label, categoryLabel: category.label, count: 0 });
            gapCounts.get(gapKey).count++;
          }
        }
      }
      const byAgentList = [...byAgent.values()].map(a => ({ ...a, runningAverage: a.total ? Math.round(a.sumPct / a.total) : 0, passRate: a.total ? Math.round((a.passCount / a.total) * 100) : 0 })).sort((a, b) => b.runningAverage - a.runningAverage);
      const totalPct = records.reduce((sum, r) => sum + (r.score?.pct ?? 0), 0);
      const passCount = records.filter(r => r.score?.passed).length;
      const criticalErrorCount = records.filter(r => r.score?.hasCriticalError).length;
      return json(res, 200, {
        ok: true,
        summary: { evaluations: records.length, runningAverage: records.length ? Math.round(totalPct / records.length) : 0, passRate: records.length ? Math.round((passCount / records.length) * 100) : 0, criticalErrors: criticalErrorCount },
        byAgent: byAgentList,
        opportunities: [...gapCounts.values()].sort((a, b) => b.count - a.count).slice(0, 5),
        history: allMatching.slice().sort((a, b) => b.evaluationDate.localeCompare(a.evaluationDate) || b.createdAt.localeCompare(a.createdAt))
      });
    }

    if (parsed.pathname === '/api/qa/scorecards/random-ticket' && req.method === 'GET') {
      if (!canUseQaScorecard(identity, session)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const agentEmail = ptoLogic.cleanEmail(parsed.searchParams.get('agentEmail') || '');
      if (!agentEmail) return json(res, 400, { ok: false, error: 'agentEmail is required.' });
      const evaluationDate = String(parsed.searchParams.get('evaluationDate') || '').trim();
      try {
        const result = await findEligibleQaTicket(agentEmail, evaluationDate);
        return json(res, 200, { ok: true, ...result });
      } catch (error) {
        return json(res, 502, { ok: false, error: error.message || 'Could not search Zendesk for a matching ticket.' });
      }
    }

    if (parsed.pathname === '/api/qa/scorecards/ticket-thread' && req.method === 'GET') {
      if (!canUseQaScorecard(identity, session)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const ticketId = String(parsed.searchParams.get('ticketId') || '').trim();
      if (!ticketId) return json(res, 400, { ok: false, error: 'ticketId is required.' });
      try {
        const result = await fetchTicketTranscriptForQa(ticketId);
        return json(res, 200, { ok: true, ...result });
      } catch (error) {
        return json(res, 502, { ok: false, error: error.message || 'Could not fetch the ticket from Zendesk.' });
      }
    }

    // Self-service AI QA audit - open to every employee (no canUseQaScorecard gate), unlike the
    // reviewer route above. The one access rule that replaces it: you can only pull the
    // transcript for a ticket YOU were assigned, never a coworker's - checked against the
    // ticket's real Zendesk assignee, not anything the caller can claim client-side. Nothing
    // from this flow is ever written to storage; the AI's scoring happens entirely client-side
    // from this transcript and is discarded on refresh, by design (a practice tool, not a real
    // QA record).
    if (parsed.pathname === '/api/my/qa-self-audit/ticket-thread' && req.method === 'GET') {
      const ticketId = String(parsed.searchParams.get('ticketId') || '').trim();
      if (!ticketId) return json(res, 400, { ok: false, error: 'ticketId is required.' });
      try {
        const result = await fetchTicketTranscriptForQa(ticketId);
        if (!result.assigneeEmail || result.assigneeEmail !== identity) {
          return json(res, 403, { ok: false, error: 'You can only self-audit a ticket assigned to you.' });
        }
        return json(res, 200, { ok: true, ...result });
      } catch (error) {
        return json(res, 502, { ok: false, error: error.message || 'Could not fetch the ticket from Zendesk.' });
      }
    }

    if (parsed.pathname === '/api/qa/scorecards' && req.method === 'GET') {
      if (!canUseQaScorecard(identity, session)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const data = await loadQaScorecards();
      const agentEmail = ptoLogic.cleanEmail(parsed.searchParams.get('agentEmail') || '');
      const ticketQuery = String(parsed.searchParams.get('ticketId') || '').trim();
      let records = data.records || [];
      if (agentEmail) records = records.filter(x => ptoLogic.cleanEmail(x.employeeEmail) === agentEmail);
      if (ticketQuery) records = records.filter(x => String(x.ticketId || '').includes(ticketQuery));
      records = records.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { ok: true, records, lastUpdated: data.lastUpdated || '' });
    }

    if (parsed.pathname === '/api/qa/scorecards' && req.method === 'POST') {
      if (!canUseQaScorecard(identity, session)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const employeeEmail = ptoLogic.cleanEmail(body.employeeEmail || '');
      const evaluationDate = String(body.evaluationDate || '');
      if (!employeeEmail || !ptoLogic.validDate(evaluationDate)) return json(res, 400, { ok: false, error: 'A valid evaluated agent and evaluation date are required.' });
      const roster = await loadRosterSnapshot();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === employeeEmail);
      if (!employee) return json(res, 400, { ok: false, error: 'Evaluated agent not found in the roster.' });
      const ratings = {}; for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) { const v = String(body.ratings?.[criterion.key] || ''); ratings[criterion.key] = qaScorecardAllowedRatingValues(criterion).includes(v) ? v : null; }
      const reasons = {}; for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) reasons[criterion.key] = String(body.reasons?.[criterion.key] || '').trim();
      const criticalErrors = {}; for (const e of QA_SCORECARD_CRITICAL_ERRORS) criticalErrors[e.key] = Boolean(body.criticalErrors?.[e.key]);
      const score = computeQaScorecardScore(ratings, criticalErrors);
      const year = evaluationDate.slice(0, 4);
      const data = await loadQaScorecards();
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const id = `QASC-${year}-${String(sequence).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const record = {
        id, status: body.status === 'PUBLISHED' ? 'PUBLISHED' : 'DRAFT',
        region: String(body.region || '').trim(), purpose: QA_SCORECARD_PURPOSES.includes(body.purpose) ? body.purpose : QA_SCORECARD_PURPOSES[0],
        channel: QA_SCORECARD_CHANNELS.includes(body.channel) ? body.channel : QA_SCORECARD_CHANNELS[0],
        evaluationDate, assignmentDate: ptoLogic.validDate(body.assignmentDate) ? body.assignmentDate : '', ticketId: String(body.ticketId || '').trim(),
        ticketStatus: String(body.ticketStatus || '').trim().toLowerCase(),
        employeeEmail, employeeName: employee.employeeName || employeeEmail, teamLeadEmail: ptoLogic.cleanEmail(employee.teamLeadEmail || ''), teamLeadName: employee.teamLeadName || '',
        evaluatorEmail: identity, evaluatorName: session.employeeName || identity,
        ratings, reasons, criticalErrors, feedback: String(body.feedback || '').trim(), actionPlan: String(body.actionPlan || '').trim(),
        score, createdAt: now, createdBy: identity, updatedAt: now, updatedBy: identity, acknowledgment: null
      };
      data.sequenceByYear[year] = sequence;
      data.records.push(record);
      await saveQaScorecards(data);
      return json(res, 201, { ok: true, record });
    }

    const qaScorecardMatch = parsed.pathname.match(/^\/api\/qa\/scorecards\/([^/]+)(?:\/(acknowledge))?$/);
    if (qaScorecardMatch) {
      const id = decodeURIComponent(qaScorecardMatch[1]), action = qaScorecardMatch[2] || '';
      const data = await loadQaScorecards();
      const index = (data.records || []).findIndex(x => x.id === id);
      if (index < 0) return json(res, 404, { ok: false, error: 'QA scorecard not found.' });
      const current = data.records[index];
      const isOwner = current.createdBy === identity || ADMIN_EMAILS.has(identity);
      const now = new Date().toISOString();
      // Acknowledge is the one action the evaluated AGENT takes, not the reviewer - so it's
      // gated on being that specific person, not canUseQaScorecard, mirroring Coaching's
      // acknowledge action (ptoLogic.cleanEmail(current.employeeEmail) === identity).
      if (action === 'acknowledge') {
        if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'You can only sign your own QA evaluation.' });
        if (current.status !== 'PUBLISHED') return json(res, 409, { ok: false, error: 'Only a published evaluation can be acknowledged.' });
        const body = await readJsonBody(req);
        const signedName = String(body.signedName || '').trim();
        if (!signedName) return json(res, 400, { ok: false, error: 'Please type your full name to sign.' });
        const next = { ...current, status: 'ACKNOWLEDGED', updatedAt: now, acknowledgment: { signedName, signedAt: now, employeeComments: String(body.employeeComments || '').trim() } };
        data.records[index] = next;
        await saveQaScorecards(data);
        return json(res, 200, { ok: true, record: next });
      }
      if (!canUseQaScorecard(identity, session)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      if (req.method === 'GET') return json(res, 200, { ok: true, record: current });
      const body = await readJsonBody(req);
      if (req.method === 'PUT') {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the reviewer who created this scorecard can edit it.' });
        if (current.status === 'ACKNOWLEDGED') return json(res, 409, { ok: false, error: 'An acknowledged evaluation can no longer be edited.' });
        const ratings = {}; for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) { const v = String(body.ratings?.[criterion.key] ?? current.ratings[criterion.key] ?? ''); ratings[criterion.key] = qaScorecardAllowedRatingValues(criterion).includes(v) ? v : null; }
        const reasons = {}; for (const category of QA_SCORECARD_CATEGORIES) for (const criterion of category.criteria) reasons[criterion.key] = String(body.reasons?.[criterion.key] ?? current.reasons?.[criterion.key] ?? '').trim();
        const criticalErrors = {}; for (const e of QA_SCORECARD_CRITICAL_ERRORS) criticalErrors[e.key] = body.criticalErrors ? Boolean(body.criticalErrors[e.key]) : Boolean(current.criticalErrors[e.key]);
        const score = computeQaScorecardScore(ratings, criticalErrors);
        const next = {
          ...current, region: String(body.region ?? current.region).trim(), purpose: QA_SCORECARD_PURPOSES.includes(body.purpose) ? body.purpose : current.purpose,
          channel: QA_SCORECARD_CHANNELS.includes(body.channel) ? body.channel : current.channel,
          evaluationDate: ptoLogic.validDate(body.evaluationDate) ? body.evaluationDate : current.evaluationDate,
          assignmentDate: ptoLogic.validDate(body.assignmentDate) ? body.assignmentDate : current.assignmentDate, ticketId: String(body.ticketId ?? current.ticketId).trim(),
          ticketStatus: body.ticketStatus !== undefined ? String(body.ticketStatus || '').trim().toLowerCase() : current.ticketStatus,
          ratings, reasons, criticalErrors, feedback: String(body.feedback ?? current.feedback).trim(), actionPlan: String(body.actionPlan ?? current.actionPlan).trim(),
          score, status: body.status === 'PUBLISHED' ? 'PUBLISHED' : current.status, updatedAt: now, updatedBy: identity
        };
        data.records[index] = next;
        await saveQaScorecards(data);
        return json(res, 200, { ok: true, record: next });
      }
      if (req.method === 'DELETE') {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the reviewer who created this scorecard can delete it.' });
        if (current.status === 'ACKNOWLEDGED') return json(res, 409, { ok: false, error: 'An acknowledged evaluation cannot be deleted.' });
        data.records.splice(index, 1);
        data.deletedQaScorecardIds = [...new Set([...(data.deletedQaScorecardIds || []), id])];
        await saveQaScorecards(data);
        return json(res, 200, { ok: true, deleted: id });
      }
      return json(res, 404, { ok: false, error: 'Unknown QA scorecard action.' });
    }

    // Self/team-lead read view - open to every employee (no canUseQaScorecard gate): a rep sees
    // their own PUBLISHED scorecards, and a team lead additionally sees their direct reports'.
    if (parsed.pathname === '/api/my/qa-scorecards' && req.method === 'GET') {
      const roster = await loadRosterSnapshot();
      const teamEmails = new Set(scopedTeamMembers(roster, identity, session, session.employeeName).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
      const data = await loadQaScorecards();
      const records = (data.records || []).filter(x => x.status === 'PUBLISHED' && (ptoLogic.cleanEmail(x.employeeEmail) === identity || teamEmails.has(ptoLogic.cleanEmail(x.employeeEmail)))).sort((a, b) => b.evaluationDate.localeCompare(a.evaluationDate));
      return json(res, 200, { ok: true, records });
    }

    // SOM coaching oversight: company-wide read-only view of every coaching log across every
    // team, not scoped to any one team lead's own records like /api/my/team-coaching is. Drafts
    // are excluded (still private to the team lead who's drafting them, same rule as
    // /api/my/coaching above) since a draft isn't a real coaching action yet.
    if (parsed.pathname === '/api/som/coaching-overview' && req.method === 'GET') {
      if (portalRoleFor(identity) !== 'SOM' && effectiveViewAsRole(identity, session) !== 'SOM') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const data = await loadCoaching();
      const records = (data.records || []).filter(x => x.status !== 'DRAFT').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const statusKey = s => (s === 'SENT' ? 'sent' : 'acknowledged');
      const byTeam = new Map(), byRep = new Map();
      for (const r of records) {
        const teamKey = r.teamLeadName || 'Unassigned';
        if (!byTeam.has(teamKey)) byTeam.set(teamKey, { teamLeadName: teamKey, total: 0, sent: 0, acknowledged: 0 });
        const team = byTeam.get(teamKey);
        team.total++; team[statusKey(r.status)]++;
        const repKey = ptoLogic.cleanEmail(r.employeeEmail);
        if (!byRep.has(repKey)) byRep.set(repKey, { employeeEmail: repKey, employeeName: r.employeeName, teamLeadName: teamKey, total: 0, sent: 0, acknowledged: 0, lastCoachingDate: '' });
        const rep = byRep.get(repKey);
        rep.total++; rep[statusKey(r.status)]++;
        if (r.coachingDate > rep.lastCoachingDate) rep.lastCoachingDate = r.coachingDate;
      }
      const site = { total: records.length, sent: records.filter(r => r.status === 'SENT').length, acknowledged: records.filter(r => r.status === 'ACKNOWLEDGED').length };

      // Company-wide CSAT rollup, by team lead and by employee - SOM previously had no summary
      // view for this (only one aggregate rate on Site KPI, and DSAT Review's per-ticket detail
      // is BQA-only), even though KPI/Attendance were already fully company-wide for her.
      const kpiResults = await loadKpiResultsSnapshot();
      const kpiPeriods = kpiResults.periods || {};
      const latestKpiKey = currentPeriodKeys(Object.keys(kpiPeriods)).sort((a, b) => b.localeCompare(a))[0] || '';
      const latestKpiRows = (kpiPeriods[latestKpiKey] || []).filter(r => r.csat && r.csat.sourceReady !== false);
      const csatByTeam = new Map();
      const csatByRep = latestKpiRows.map(r => {
        const teamKey = r.teamLeadName || 'Unassigned';
        if (!csatByTeam.has(teamKey)) csatByTeam.set(teamKey, { teamLeadName: teamKey, good: 0, bad: 0 });
        const team = csatByTeam.get(teamKey);
        team.good += Number(r.csat.good || 0); team.bad += Number(r.csat.bad || 0);
        return { employeeEmail: r.employeeEmail, employeeName: r.employeeName, teamLeadName: teamKey, good: Number(r.csat.good || 0), bad: Number(r.csat.bad || 0), rate: r.csat.rate ?? null };
      });
      const rateOf = (good, bad) => (good + bad) > 0 ? Math.round((good / (good + bad)) * 1000) / 10 : null;
      const csatSiteTotals = latestKpiRows.reduce((acc, r) => ({ good: acc.good + Number(r.csat.good || 0), bad: acc.bad + Number(r.csat.bad || 0) }), { good: 0, bad: 0 });

      return json(res, 200, {
        ok: true, site,
        byTeam: [...byTeam.values()].sort((a, b) => b.total - a.total),
        byRep: [...byRep.values()].sort((a, b) => b.total - a.total),
        records,
        csatPeriod: latestKpiKey,
        csatSite: { ...csatSiteTotals, rate: rateOf(csatSiteTotals.good, csatSiteTotals.bad) },
        csatByTeam: [...csatByTeam.values()].map(t => ({ ...t, rate: rateOf(t.good, t.bad) })).sort((a, b) => (a.rate ?? -1) - (b.rate ?? -1)),
        csatByRep: csatByRep.sort((a, b) => (a.rate ?? 101) - (b.rate ?? 101))
      });
    }

    // Alignment: a team lead pastes an SOP/Process Update/Feature Update, picks which employees
    // need to acknowledge it (any active non-leadership employee company-wide, not just their
    // own direct reports - a process update often needs to reach reps outside one's own team),
    // and submits it to the SOM (Charlotte) for approval. Only once APPROVED does it appear on
    // each target rep's own portal to e-sign - unlike Coaching (one session, one employee), one
    // Alignment item can be signed by many reps independently, so acknowledgments are keyed by
    // employeeEmail on the record itself rather than being a single status transition.
    // "Leadership" = kpiType 'Excluded' (team leads, SOM, HR) - they're left off the target
    // pool since they don't need to acknowledge rep-level process updates the same way.
    async function hasDirectReports(identity, employeeName, viewAsRole = '') {
      const roster = await loadRosterSnapshot();
      if (viewAsRole === 'TRAINING' || portalRoleFor(identity) === 'TRAINING') {
        const viewingAsTraining = viewAsRole === 'TRAINING';
        return (roster.records || []).some(x => x.active !== false && x.kpiType === 'Trainee' && (viewingAsTraining ? isTrainingManagerScopeEmail(x.teamLeadEmail) : ptoLogic.cleanEmail(x.teamLeadEmail) === ptoLogic.cleanEmail(identity)));
      }
      const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const leaderName = String(signedInEmployee?.employeeName || employeeName || '').trim();
      return (roster.records || []).some(x => x.active !== false && ptoLogic.cleanEmail(x.employeeEmail) !== identity && (ptoLogic.cleanEmail(x.teamLeadEmail) === identity || String(x.teamLeadName || '').trim() === leaderName));
    }
    // Leadership (kpiType 'Excluded') used to be excluded outright - now included, tagged with
    // isLeadership, since leadership sometimes needs to acknowledge the same SOP/process update
    // as everyone else. The "Include Leaders" checkbox in the target picker is a client-side
    // display filter over this same full list, not a separate eligibility rule - a team lead
    // being able to loop in a manager isn't a privilege concern worth gating server-side.
    async function eligibleAlignmentTargets(identity) {
      const roster = await loadRosterSnapshot();
      return (roster.records || []).filter(x => x.active !== false && ptoLogic.cleanEmail(x.employeeEmail) !== identity)
        .map(x => ({ ...x, isLeadership: x.kpiType === 'Excluded' }));
    }
    // Shared by /api/my/generate-quiz's AI output and the team-alignment create/edit routes'
    // manually-authored questions - drops anything malformed (no text, fewer than 2 options,
    // not exactly one marked correct) rather than trusting either source blindly.
    function sanitizeQuizQuestions(raw) {
      if (!Array.isArray(raw)) return [];
      return raw.map((q, qi) => {
        const text = String(q?.text || '').trim();
        const options = Array.isArray(q?.options)
          ? q.options.map((o, oi) => ({ id: `o${oi}`, text: String(o?.text || '').trim(), correct: Boolean(o?.correct) })).filter(o => o.text)
          : [];
        return { id: `q${qi}`, text, options };
      }).filter(q => q.text && q.options.length >= 2 && q.options.filter(o => o.correct).length === 1);
    }
    if (parsed.pathname === '/api/my/team-alignment' && req.method === 'GET') {
      const [isTeamLeader, eligibleTargets] = await Promise.all([hasDirectReports(identity, session.employeeName, effectiveViewAsRole(identity, session)), eligibleAlignmentTargets(identity)]);
      const data = await loadAlignment();
      const records = (data.records || []).filter(x => ptoLogic.cleanEmail(x.createdBy) === identity).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { ok: true, isTeamLeader, categories: ALIGNMENT_CATEGORY_OPTIONS, members: eligibleTargets.map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName, isLeadership: x.isLeadership })), records, lastUpdated: data.lastUpdated || '' });
    }

    if (parsed.pathname === '/api/my/team-alignment' && req.method === 'POST') {
      if (!(await hasDirectReports(identity, session.employeeName))) return json(res, 403, { ok: false, error: 'Only a team lead can file an alignment item.' });
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim();
      const category = String(body.category || '');
      const contentHtml = String(body.body || '').trim();
      if (!title) return json(res, 400, { ok: false, error: 'A title is required.' });
      if (!ALIGNMENT_CATEGORIES.includes(category)) return json(res, 400, { ok: false, error: 'A valid category is required.' });
      if (!contentHtml) return json(res, 400, { ok: false, error: 'Content is required.' });
      const effectiveDate = ptoLogic.validDate(body.effectiveDate) ? body.effectiveDate : null;
      const dueDate = ptoLogic.validDate(body.dueDate) ? body.dueDate : null;
      const roster = await loadRosterSnapshot();
      const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const leaderName = String(signedInEmployee?.employeeName || session.employeeName || '').trim();
      const eligibleTargets = await eligibleAlignmentTargets(identity);
      const requestedTargets = Array.isArray(body.targetEmployees) ? body.targetEmployees.map(ptoLogic.cleanEmail) : [];
      const targetEmployees = eligibleTargets.filter(x => requestedTargets.includes(ptoLogic.cleanEmail(x.employeeEmail))).map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName }));
      if (!targetEmployees.length) return json(res, 400, { ok: false, error: 'Select at least one employee who needs to acknowledge this.' });
      const data = await loadAlignment();
      const year = new Date().toISOString().slice(0, 4);
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const alignmentId = `ALIGN-${year}-${String(sequence).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const status = body.status === 'PENDING_APPROVAL' ? 'PENDING_APPROVAL' : 'DRAFT';
      const record = autoApproveAlignmentIfSom({
        alignmentId, title, category, body: contentHtml, effectiveDate, dueDate,
        createdBy: identity, teamLeadName: leaderName || session.employeeName || '',
        targetEmployees, status, createdAt: now, updatedAt: now,
        submittedAt: status === 'PENDING_APPROVAL' ? now : null,
        decidedAt: null, decidedByName: null, decisionNotes: null,
        quiz: sanitizeQuizQuestions(body.quiz),
        acknowledgments: {}
      }, identity);
      data.sequenceByYear[year] = sequence;
      data.records.push(record);
      await saveAlignment(data);
      const createAuditAction = record.status === 'APPROVED' ? 'CREATED_AND_AUTO_APPROVED' : (status === 'PENDING_APPROVAL' ? 'CREATED_AND_SUBMITTED' : 'CREATED_DRAFT');
      await appendAlignmentAudit(alignmentId, createAuditAction, { user: identity, newValue: record });
      return json(res, 201, { ok: true, record });
    }

    // Due Date is scheduling metadata, not reviewed content - unlike title/category/body/
    // targets (locked once APPROVED so a change can't quietly diverge from what SOM actually
    // approved), a team lead should still be able to fix a due-date typo or push a deadline
    // regardless of status, without needing to unwind an already-approved item.
    const alignmentDueDateMatch = parsed.pathname.match(/^\/api\/my\/team-alignment\/([^/]+)\/due-date$/);
    if (alignmentDueDateMatch && req.method === 'PUT') {
      const alignmentId = decodeURIComponent(alignmentDueDateMatch[1]);
      const data = await loadAlignment();
      const index = (data.records || []).findIndex(x => x.alignmentId === alignmentId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Alignment record not found.' });
      const current = data.records[index];
      if (ptoLogic.cleanEmail(current.createdBy) !== identity) return json(res, 403, { ok: false, error: 'Only the team lead who created this can manage it.' });
      const body = await readJsonBody(req);
      if (body.dueDate && !ptoLogic.validDate(body.dueDate)) return json(res, 400, { ok: false, error: 'Due date must be a valid date.' });
      const dueDate = body.dueDate ? body.dueDate : null;
      const now = new Date().toISOString();
      const next = { ...current, dueDate, updatedAt: now };
      data.records[index] = next;
      await saveAlignment(data);
      await appendAlignmentAudit(alignmentId, 'DUE_DATE_UPDATED', { user: identity, previousValue: { dueDate: current.dueDate || null }, newValue: { dueDate } });
      return json(res, 200, { ok: true, record: next });
    }

    const alignmentMatch = parsed.pathname.match(/^\/api\/my\/team-alignment\/([^/]+)(?:\/(submit))?$/);
    if (alignmentMatch) {
      const alignmentId = decodeURIComponent(alignmentMatch[1]), action = alignmentMatch[2] || '';
      const data = await loadAlignment();
      const index = (data.records || []).findIndex(x => x.alignmentId === alignmentId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Alignment record not found.' });
      const current = data.records[index];
      if (ptoLogic.cleanEmail(current.createdBy) !== identity) return json(res, 403, { ok: false, error: 'Only the team lead who created this can manage it.' });
      if (req.method === 'GET' && !action) return json(res, 200, { ok: true, record: current });
      const body = await readJsonBody(req);
      const now = new Date().toISOString();
      if (req.method === 'PUT' && !action) {
        if (!['DRAFT', 'REJECTED'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a draft or rejected item can be edited.' });
        const title = String(body.title ?? current.title).trim();
        const category = ALIGNMENT_CATEGORIES.includes(body.category) ? body.category : current.category;
        const contentHtml = String(body.body ?? current.body).trim();
        const effectiveDate = body.effectiveDate === undefined ? current.effectiveDate : (ptoLogic.validDate(body.effectiveDate) ? body.effectiveDate : null);
        const dueDate = body.dueDate === undefined ? current.dueDate : (ptoLogic.validDate(body.dueDate) ? body.dueDate : null);
        let targetEmployees = current.targetEmployees;
        if (Array.isArray(body.targetEmployees)) {
          const eligibleTargets = await eligibleAlignmentTargets(identity);
          const requestedTargets = body.targetEmployees.map(ptoLogic.cleanEmail);
          targetEmployees = eligibleTargets.filter(x => requestedTargets.includes(ptoLogic.cleanEmail(x.employeeEmail))).map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName }));
        }
        if (!title) return json(res, 400, { ok: false, error: 'A title is required.' });
        if (!contentHtml) return json(res, 400, { ok: false, error: 'Content is required.' });
        if (!targetEmployees.length) return json(res, 400, { ok: false, error: 'Select at least one employee who needs to acknowledge this.' });
        const quiz = body.quiz === undefined ? current.quiz : sanitizeQuizQuestions(body.quiz);
        const next = { ...current, title, category, body: contentHtml, effectiveDate, dueDate, targetEmployees, quiz, updatedAt: now };
        data.records[index] = next;
        await saveAlignment(data);
        await appendAlignmentAudit(alignmentId, 'EDITED', { user: identity, previousValue: current, newValue: next });
        return json(res, 200, { ok: true, record: next });
      }
      if (req.method === 'DELETE' && !action) {
        if (current.status === 'APPROVED') return json(res, 409, { ok: false, error: 'An approved alignment item cannot be deleted.' });
        data.records.splice(index, 1);
        await saveAlignment(data);
        await appendAlignmentAudit(alignmentId, 'DELETED', { user: identity, previousValue: current });
        return json(res, 200, { ok: true, deleted: alignmentId });
      }
      if (action === 'submit') {
        if (!['DRAFT', 'REJECTED'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a draft or rejected item can be submitted for approval.' });
        const next = autoApproveAlignmentIfSom({ ...current, status: 'PENDING_APPROVAL', submittedAt: now, updatedAt: now, decidedAt: null, decidedByName: null, decisionNotes: null }, identity);
        data.records[index] = next;
        await saveAlignment(data);
        await appendAlignmentAudit(alignmentId, next.status === 'APPROVED' ? 'AUTO_APPROVED' : 'SUBMITTED', { user: identity, previousValue: current.status, newValue: next.status });
        return json(res, 200, { ok: true, record: next });
      }
      return json(res, 404, { ok: false, error: 'Unknown alignment action.' });
    }

    if (parsed.pathname === '/api/som/alignment-review' && req.method === 'GET') {
      if (portalRoleFor(identity) !== 'SOM' && effectiveViewAsRole(identity, session) !== 'SOM') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const data = await loadAlignment();
      const records = (data.records || []).filter(x => x.status !== 'DRAFT').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      // Mirrors the byTeam/byRep summary shape /api/som/coaching-overview already returns -
      // same "company-wide oversight, not just a raw list" pattern for this SOM tab too.
      const statusKey = s => (s === 'PENDING_APPROVAL' ? 'pendingApproval' : s === 'APPROVED' ? 'approved' : s === 'REJECTED' ? 'rejected' : null);
      const byTeam = new Map(), byCategory = new Map();
      let totalTargets = 0, totalAcknowledged = 0;
      for (const r of records) {
        const key = statusKey(r.status);
        const teamKey = r.teamLeadName || 'Unassigned';
        if (!byTeam.has(teamKey)) byTeam.set(teamKey, { teamLeadName: teamKey, total: 0, pendingApproval: 0, approved: 0, rejected: 0 });
        const team = byTeam.get(teamKey);
        team.total++; if (key) team[key]++;
        const categoryKey = r.category || 'Uncategorized';
        byCategory.set(categoryKey, (byCategory.get(categoryKey) || 0) + 1);
        if (r.status === 'APPROVED') {
          totalTargets += (r.targetEmployees || []).length;
          totalAcknowledged += Object.keys(r.acknowledgments || {}).length;
        }
      }
      const site = {
        total: records.length,
        pendingApproval: records.filter(r => r.status === 'PENDING_APPROVAL').length,
        approved: records.filter(r => r.status === 'APPROVED').length,
        rejected: records.filter(r => r.status === 'REJECTED').length,
        totalTargets, totalAcknowledged
      };
      return json(res, 200, {
        ok: true, site,
        byTeam: [...byTeam.values()].sort((a, b) => b.total - a.total),
        byCategory: [...byCategory.entries()].map(([category, total]) => ({ category, total })).sort((a, b) => b.total - a.total),
        records
      });
    }

    const alignmentDecideMatch = parsed.pathname.match(/^\/api\/som\/alignment-review\/([^/]+)\/decide$/);
    if (alignmentDecideMatch && req.method === 'POST') {
      if (portalRoleFor(identity) !== 'SOM') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const alignmentId = decodeURIComponent(alignmentDecideMatch[1]);
      const body = await readJsonBody(req);
      const decision = String(body.decision || '').toUpperCase();
      if (!['APPROVED', 'REJECTED'].includes(decision)) return json(res, 400, { ok: false, error: 'A valid decision (APPROVED or REJECTED) is required.' });
      const data = await loadAlignment();
      const index = (data.records || []).findIndex(x => x.alignmentId === alignmentId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Alignment record not found.' });
      const current = data.records[index];
      if (current.status !== 'PENDING_APPROVAL') return json(res, 409, { ok: false, error: 'Only an item pending approval can be decided.' });
      const now = new Date().toISOString();
      const next = { ...current, status: decision, decidedAt: now, decidedByName: session.employeeName, decisionNotes: String(body.notes || '').trim(), updatedAt: now };
      data.records[index] = next;
      await saveAlignment(data);
      await appendAlignmentAudit(alignmentId, decision, { user: identity, previousValue: current.status, newValue: decision, notes: next.decisionNotes });
      return json(res, 200, { ok: true, record: next });
    }

    if (parsed.pathname === '/api/my/guides' && req.method === 'GET') {
      if (!(await betaFeaturesFor(identity)).includes('wfe')) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const data = await loadGuides();
      return json(res, 200, { ok: true, categories: data.categories, steps: data.steps });
    }

    if (parsed.pathname === '/api/my/alignment' && req.method === 'GET') {
      const data = await loadAlignment();
      const records = (data.records || [])
        .filter(x => x.status === 'APPROVED' && (x.targetEmployees || []).some(t => ptoLogic.cleanEmail(t.employeeEmail) === identity))
        .map(x => ({ ...x, myAcknowledgment: x.acknowledgments?.[identity] || null }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { ok: true, records });
    }

    const alignmentAckMatch = parsed.pathname.match(/^\/api\/my\/alignment\/([^/]+)\/acknowledge$/);
    if (alignmentAckMatch && req.method === 'POST') {
      const alignmentId = decodeURIComponent(alignmentAckMatch[1]);
      const body = await readJsonBody(req);
      const signedName = String(body.signedName || '').trim();
      if (!signedName) return json(res, 400, { ok: false, error: 'Please type your full name to sign.' });
      const data = await loadAlignment();
      const index = (data.records || []).findIndex(x => x.alignmentId === alignmentId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Alignment record not found.' });
      const current = data.records[index];
      if (!(current.targetEmployees || []).some(t => ptoLogic.cleanEmail(t.employeeEmail) === identity)) return json(res, 403, { ok: false, error: 'This item was not assigned to you.' });
      if (current.status !== 'APPROVED') return json(res, 409, { ok: false, error: 'Only an approved item can be acknowledged.' });
      if (current.acknowledgments?.[identity]) return json(res, 409, { ok: false, error: 'You have already acknowledged this.' });
      // Correctness itself is checked client-side (the sign button stays disabled until every
      // question is right) - this is a training/comprehension check, not a security boundary,
      // so the server's role is just making sure that gate wasn't skipped, and recording how
      // many wrong answers it took so the team lead sees more than a bare pass/fail.
      if ((current.quiz || []).length && !body.quizPassed) return json(res, 400, { ok: false, error: 'Answer every quiz question correctly before signing.' });
      const quizAttempts = Number.isFinite(Number(body.quizAttempts)) ? Math.max(0, Math.round(Number(body.quizAttempts))) : 0;
      const now = new Date().toISOString();
      const next = { ...current, acknowledgments: { ...current.acknowledgments, [identity]: { signedName, signedAt: now, quizAttempts } }, updatedAt: now };
      data.records[index] = next;
      await saveAlignment(data);
      await appendAlignmentAudit(alignmentId, 'ACKNOWLEDGED', { user: identity, notes: signedName });
      return json(res, 200, { ok: true, record: next });
    }

    // --- Training Manager: onboard new hires, log training performance, endorse to Ops ---

    if (parsed.pathname === '/api/training/new-hires' && req.method === 'GET') {
      if (portalRoleFor(identity) !== 'TRAINING' && effectiveViewAsRole(identity, session) !== 'TRAINING') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const isRealTraining = portalRoleFor(identity) === 'TRAINING';
      const roster = await loadRosterSnapshot();
      const trainees = (roster.records || []).filter(x => x.active !== false && x.kpiType === 'Trainee' && (isRealTraining ? ptoLogic.cleanEmail(x.teamLeadEmail) === identity : isTrainingManagerScopeEmail(x.teamLeadEmail)))
        .sort((a, b) => (b.effectiveDate || '').localeCompare(a.effectiveDate || ''));
      return json(res, 200, { ok: true, trainees, destinations: eligibleTrainingDestinations(roster), productionKpiTypes: PRODUCTION_KPI_TYPES });
    }

    if (parsed.pathname === '/api/training/new-hires' && req.method === 'POST') {
      if (portalRoleFor(identity) !== 'TRAINING') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const employeeName = String(body.employeeName || '').trim();
      const employeeEmail = ptoLogic.cleanEmail(body.employeeEmail || '');
      const primaryChannel = String(body.primaryChannel || '').trim();
      const hireDate = String(body.hireDate || '').trim();
      const scheduleGroup = String(body.scheduleGroup || '').trim();
      if (!employeeName) return json(res, 400, { ok: false, error: 'Employee name is required.' });
      if (!employeeEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(employeeEmail)) return json(res, 400, { ok: false, error: 'A valid employee email is required.' });
      if (!primaryChannel) return json(res, 400, { ok: false, error: 'Primary channel is required.' });
      if (hireDate && !ptoLogic.validDate(hireDate)) return json(res, 400, { ok: false, error: 'Hire date must be a valid date.' });
      const roster = await loadRosterSnapshot();
      if ((roster.records || []).some(x => ptoLogic.cleanEmail(x.employeeEmail) === employeeEmail)) return json(res, 409, { ok: false, error: 'An employee with this email already exists.' });
      const now = new Date().toISOString();
      const record = {
        employeeName, employeeEmail, employeeId: '', jobTitle: '', teamLeadName: session.employeeName, teamLeadEmail: identity,
        primaryChannel, kpiType: 'Trainee', employmentStatus: 'Trainee', hireDate, birthday: '', active: true,
        effectiveDate: todayEasternDate(), separationDate: '', seniorTsrAssignment: '', scheduleGroup,
        contactNumber: '', contactEmail: '', emergencyContactName: '', emergencyContactRelationship: '', emergencyContactNumber: '', currentResidence: '', notes: '',
        lastUpdated: now
      };
      // Optimistic local update so the new hire shows up in Mae's own list immediately,
      // instead of waiting for the admin process's next ~30s sync tick to write it to disk.
      roster.records.push(record);
      await cloudStore.kvSetJson('mtdkpi:snapshot:roster', roster);
      snapshotCache.set('mtdkpi:snapshot:roster', { value: roster, at: Date.now() });
      const queue = await cloudStore.kvGetJson(NEW_HIRE_REQUESTS_KEY, []);
      queue.push({ action: 'create', record, requestedBy: identity, requestedAt: now });
      await cloudStore.kvSetJson(NEW_HIRE_REQUESTS_KEY, queue);
      return json(res, 201, { ok: true, employee: record });
    }

    const trainingEndorseMatch = parsed.pathname.match(/^\/api\/training\/new-hires\/([^/]+)\/endorse$/);
    if (trainingEndorseMatch && req.method === 'POST') {
      if (portalRoleFor(identity) !== 'TRAINING') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const targetEmail = ptoLogic.cleanEmail(decodeURIComponent(trainingEndorseMatch[1]));
      const roster = await loadRosterSnapshot();
      const trainee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === targetEmail && x.kpiType === 'Trainee' && ptoLogic.cleanEmail(x.teamLeadEmail) === identity);
      if (!trainee) return json(res, 404, { ok: false, error: 'This person is not one of your current trainees.' });
      const body = await readJsonBody(req);
      const decision = String(body.decision || '').toUpperCase();
      if (!['ENDORSED', 'REJECTED'].includes(decision)) return json(res, 400, { ok: false, error: 'A valid decision (ENDORSED or REJECTED) is required.' });
      const now = new Date().toISOString();
      let request, updatedFields;
      if (decision === 'ENDORSED') {
        const kpiType = String(body.kpiType || '');
        if (!PRODUCTION_KPI_TYPES.includes(kpiType)) return json(res, 400, { ok: false, error: 'A valid production role is required to endorse.' });
        const destinationEmail = ptoLogic.cleanEmail(body.teamLeadEmail || '');
        const destination = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === destinationEmail && x.active !== false);
        if (!destination) return json(res, 400, { ok: false, error: 'A valid destination team lead is required to endorse.' });
        const primaryChannel = String(body.primaryChannel || trainee.primaryChannel || '');
        updatedFields = { kpiType, employmentStatus: 'Active', teamLeadName: destination.employeeName, teamLeadEmail: destinationEmail, primaryChannel, effectiveDate: todayEasternDate() };
        request = { action: 'endorse', employeeEmail: targetEmail, ...updatedFields, requestedBy: identity, requestedAt: now };
      } else {
        updatedFields = { employmentStatus: 'Terminated', active: false, separationDate: todayEasternDate() };
        request = { action: 'reject', employeeEmail: targetEmail, requestedBy: identity, requestedAt: now };
      }
      const index = roster.records.findIndex(x => ptoLogic.cleanEmail(x.employeeEmail) === targetEmail);
      roster.records[index] = { ...trainee, ...updatedFields, lastUpdated: now };
      await cloudStore.kvSetJson('mtdkpi:snapshot:roster', roster);
      snapshotCache.set('mtdkpi:snapshot:roster', { value: roster, at: Date.now() });
      const queue = await cloudStore.kvGetJson(NEW_HIRE_REQUESTS_KEY, []);
      queue.push(request);
      await cloudStore.kvSetJson(NEW_HIRE_REQUESTS_KEY, queue);
      return json(res, 200, { ok: true, employee: roster.records[index] });
    }

    if (parsed.pathname === '/api/training/scores' && req.method === 'GET') {
      if (portalRoleFor(identity) !== 'TRAINING' && effectiveViewAsRole(identity, session) !== 'TRAINING') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const isRealTraining = portalRoleFor(identity) === 'TRAINING';
      const roster = await loadRosterSnapshot();
      const traineeEmails = new Set((roster.records || []).filter(x => isRealTraining ? ptoLogic.cleanEmail(x.teamLeadEmail) === identity : isTrainingManagerScopeEmail(x.teamLeadEmail)).map(x => ptoLogic.cleanEmail(x.employeeEmail)));
      const requestedEmail = ptoLogic.cleanEmail(parsed.searchParams.get('employeeEmail') || '');
      const data = await loadTrainingScores();
      const records = (data.records || []).filter(x => traineeEmails.has(ptoLogic.cleanEmail(x.employeeEmail)) && (!requestedEmail || ptoLogic.cleanEmail(x.employeeEmail) === requestedEmail))
        .sort((a, b) => (b.entryDate || '').localeCompare(a.entryDate || ''));
      return json(res, 200, { ok: true, records, categories: TRAINING_SCORE_CATEGORIES });
    }

    if (parsed.pathname === '/api/training/scores' && req.method === 'POST') {
      if (portalRoleFor(identity) !== 'TRAINING') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const employeeEmail = ptoLogic.cleanEmail(body.employeeEmail || '');
      const category = String(body.category || '');
      const title = String(body.title || '').trim();
      const entryDate = String(body.entryDate || '').trim() || todayEasternDate();
      if (!TRAINING_SCORE_CATEGORIES.includes(category)) return json(res, 400, { ok: false, error: 'A valid category is required.' });
      if (!title) return json(res, 400, { ok: false, error: 'A title/description is required.' });
      if (!ptoLogic.validDate(entryDate)) return json(res, 400, { ok: false, error: 'Entry date must be a valid date.' });
      const roster = await loadRosterSnapshot();
      const trainee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === employeeEmail && ptoLogic.cleanEmail(x.teamLeadEmail) === identity);
      if (!trainee) return json(res, 403, { ok: false, error: 'That employee is not one of your trainees.' });
      let score = null;
      if (body.score !== '' && body.score != null) {
        if (!Number.isFinite(Number(body.score))) return json(res, 400, { ok: false, error: 'Score must be a number.' });
        score = Math.max(0, Math.min(100, Math.round(Number(body.score))));
      }
      const data = await loadTrainingScores();
      const record = { scoreId: `TRN-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, employeeEmail, employeeName: trainee.employeeName, category, title, score, notes: String(body.notes || '').trim(), entryDate, createdBy: identity, createdAt: new Date().toISOString() };
      data.records.push(record);
      await saveTrainingScores(data);
      return json(res, 201, { ok: true, record });
    }

    const trainingScoreDeleteMatch = parsed.pathname.match(/^\/api\/training\/scores\/([^/]+)$/);
    if (trainingScoreDeleteMatch && req.method === 'DELETE') {
      if (portalRoleFor(identity) !== 'TRAINING') return json(res, 403, { ok: false, error: 'Not authorized.' });
      const scoreId = decodeURIComponent(trainingScoreDeleteMatch[1]);
      const data = await loadTrainingScores();
      const index = (data.records || []).findIndex(x => x.scoreId === scoreId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Score entry not found.' });
      data.records.splice(index, 1);
      await saveTrainingScores(data);
      return json(res, 200, { ok: true, deleted: scoreId });
    }

    if (parsed.pathname === '/api/my/team-disciplinary' && req.method === 'GET') {
      const [roster, access] = await Promise.all([loadRosterSnapshot(), disciplinaryReviewAccess(identity, session.employeeName, effectiveViewAsRole(identity, session))]);
      const data = await loadDisciplinary();
      const allRecords = data.records || [];
      const records = (access.canDecide || access.canPreDecide)
        ? allRecords.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        : allRecords.filter(x => access.memberEmails.has(ptoLogic.cleanEmail(x.employeeEmail))).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const assignedMembers = (roster.records || []).filter(x => access.memberEmails.has(ptoLogic.cleanEmail(x.employeeEmail)));
      return json(res, 200, {
        ok: true, isTeamLeader: access.isTeamLeader, canPreDecide: access.canPreDecide, canDecide: access.canDecide,
        categories: DISCIPLINARY_CATEGORIES, tiers: DISCIPLINE_TIERS, tierLabels: DISCIPLINE_TIER_LABELS,
        members: assignedMembers.map(x => ({ employeeEmail: ptoLogic.cleanEmail(x.employeeEmail), employeeName: x.employeeName })),
        records, lastUpdated: data.lastUpdated || ''
      });
    }

    if (parsed.pathname === '/api/my/team-disciplinary' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = ptoLogic.cleanEmail(body.employeeEmail || '');
      const infractionDate = String(body.infractionDate || '');
      const category = String(body.category || '');
      const tier = String(body.tier || '');
      const infractionDescription = String(body.infractionDescription || '').trim();
      if (!email || !ptoLogic.validDate(infractionDate)) return json(res, 400, { ok: false, error: 'A valid employee and infraction date are required.' });
      if (!DISCIPLINARY_CATEGORIES.includes(category)) return json(res, 400, { ok: false, error: 'A valid infraction category is required.' });
      if (!DISCIPLINE_TIERS.includes(tier)) return json(res, 400, { ok: false, error: 'A valid infraction tier is required.' });
      if (!infractionDescription) return json(res, 400, { ok: false, error: 'A description of the infraction is required.' });
      const roster = await loadRosterSnapshot();
      const signedInEmployee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === identity) || null;
      const leaderName = String(signedInEmployee?.employeeName || session.employeeName || '').trim();
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
      const isDirectReport = Boolean(employee) && scopedTeamMembers(roster, identity, session, session.employeeName, false).some(x => ptoLogic.cleanEmail(x.employeeEmail) === email);
      if (!isDirectReport) return json(res, 403, { ok: false, error: 'Not your direct report.' });
      const data = await loadDisciplinary();
      const { instanceNumber, suggestedSanction } = disciplinaryInstanceAndSanction(tier, email, infractionDate, data.records || []);
      const year = infractionDate.slice(0, 4);
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const violationId = `VIOL-${year}-${String(sequence).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const record = {
        violationId, employeeEmail: email, employeeName: employee.employeeName || email, employeeId: employee.employeeId || '',
        teamLeadEmail: identity, teamLeadName: leaderName || session.employeeName || '',
        category, tier, infractionDescription, infractionDate, filedDate: todayEasternDate(),
        instanceNumber, suggestedSanction,
        preTier: null, preSanction: null, preNotes: '', preDecidedBy: null, preDecidedByName: null, preDecidedAt: null,
        finalTier: null, finalSanction: null, circumstanceNotes: '', sanctionDate: null, cleansingExpiryDate: null,
        status: 'FILED', decidedBy: null, decidedByName: null,
        acknowledgment: null, createdAt: now, updatedAt: now, createdBy: identity
      };
      data.sequenceByYear[year] = sequence;
      data.records.push(record);
      await saveDisciplinary(data);
      await appendDisciplinaryAudit(violationId, 'FILED', { user: identity, newValue: record });
      return json(res, 201, { ok: true, record });
    }

    const violationMatch = parsed.pathname.match(/^\/api\/my\/(?:team-)?disciplinary\/([^/]+)(?:\/(predecide|decide|revise|acknowledge))?$/);
    if (violationMatch) {
      const violationId = decodeURIComponent(violationMatch[1]), action = violationMatch[2] || '';
      const data = await loadDisciplinary();
      const index = (data.records || []).findIndex(x => x.violationId === violationId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Disciplinary record not found.' });
      const current = data.records[index];
      // viewAsRole is only ever passed on a plain GET below - predecide/decide/acknowledge
      // (action truthy, always POST) always call disciplinaryReviewAccess with no override,
      // so those branches check the real identity exclusively.
      const access = await disciplinaryReviewAccess(identity, session.employeeName, req.method === 'GET' && !action ? effectiveViewAsRole(identity, session) : '');
      const isOwner = ptoLogic.cleanEmail(current.teamLeadEmail) === identity;
      if (req.method === 'GET' && !action) {
        const isEmployee = ptoLogic.cleanEmail(current.employeeEmail) === identity;
        if (!isOwner && !access.canDecide && !access.canPreDecide && !isEmployee) return json(res, 403, { ok: false, error: 'Not authorized to view this record.' });
        if (isEmployee && !isOwner && !access.canDecide && !access.canPreDecide && !['DECIDED', 'ACKNOWLEDGED'].includes(current.status)) return json(res, 404, { ok: false, error: 'Disciplinary record not found.' });
        return json(res, 200, { ok: true, record: current });
      }
      const body = await readJsonBody(req);
      const now = new Date().toISOString();
      if (req.method === 'PUT' && !action) {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who filed this record can edit it.' });
        if (current.status !== 'FILED') return json(res, 409, { ok: false, error: 'Only a case still awaiting pre-review can be edited.' });
        const tier = DISCIPLINE_TIERS.includes(body.tier) ? body.tier : current.tier;
        const infractionDate = ptoLogic.validDate(body.infractionDate) ? body.infractionDate : current.infractionDate;
        const { instanceNumber, suggestedSanction } = disciplinaryInstanceAndSanction(tier, current.employeeEmail, infractionDate, (data.records || []).filter(x => x.violationId !== violationId));
        const next = {
          ...current,
          category: DISCIPLINARY_CATEGORIES.includes(body.category) ? body.category : current.category,
          tier, infractionDate, instanceNumber, suggestedSanction,
          infractionDescription: String(body.infractionDescription ?? current.infractionDescription).trim(),
          updatedAt: now
        };
        data.records[index] = next;
        await saveDisciplinary(data);
        await appendDisciplinaryAudit(violationId, 'EDITED', { user: identity, previousValue: current, newValue: next });
        return json(res, 200, { ok: true, record: next });
      }
      if (req.method === 'DELETE' && !action) {
        if (!isOwner) return json(res, 403, { ok: false, error: 'Only the team lead who filed this record can withdraw it.' });
        if (!['FILED', 'PRE_DECIDED'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a case still awaiting a final decision can be withdrawn.' });
        data.records[index] = { ...current, status: 'WITHDRAWN', updatedAt: now };
        await saveDisciplinary(data);
        await appendDisciplinaryAudit(violationId, 'WITHDRAWN', { user: identity, previousValue: current.status, newValue: 'WITHDRAWN' });
        return json(res, 200, { ok: true, record: data.records[index] });
      }
      if (action === 'predecide') {
        if (!access.canPreDecide) return json(res, 403, { ok: false, error: 'Only the Senior Operations Manager can pre-review a disciplinary case.' });
        if (current.status !== 'FILED') return json(res, 409, { ok: false, error: 'Only a newly filed case can be pre-reviewed.' });
        const preTier = DISCIPLINE_TIERS.includes(body.preTier) ? body.preTier : current.tier;
        const preNotes = String(body.preNotes || '').trim();
        const { suggestedSanction: ladderSanction } = disciplinaryInstanceAndSanction(preTier, current.employeeEmail, current.infractionDate, (data.records || []).filter(x => x.violationId !== violationId));
        const preSanction = DISCIPLINE_LADDER[preTier]?.includes(body.preSanction) ? body.preSanction : ladderSanction;
        const next = { ...current, preTier, preSanction, preNotes, status: 'PRE_DECIDED', preDecidedBy: identity, preDecidedByName: session.employeeName, preDecidedAt: now, updatedAt: now };
        data.records[index] = next;
        await saveDisciplinary(data);
        await appendDisciplinaryAudit(violationId, 'PRE_DECIDED', { user: identity, previousValue: current, newValue: next });
        return json(res, 200, { ok: true, record: next });
      }
      if (action === 'decide') {
        if (!access.canDecide) return json(res, 403, { ok: false, error: 'Only HR or the Senior Operations Manager can make the final decision on a disciplinary case.' });
        if (current.status !== 'PRE_DECIDED') return json(res, 409, { ok: false, error: 'This case must be pre-reviewed by the Senior Operations Manager first.' });
        const baseTier = current.preTier || current.tier;
        const finalTier = DISCIPLINE_TIERS.includes(body.finalTier) ? body.finalTier : baseTier;
        const sanctionDate = ptoLogic.validDate(body.sanctionDate) ? body.sanctionDate : todayEasternDate();
        const circumstanceNotes = String(body.circumstanceNotes || '').trim();
        if (finalTier !== baseTier && !circumstanceNotes) return json(res, 400, { ok: false, error: 'Please note the mitigating/aggravating circumstance for adjusting the tier.' });
        const { suggestedSanction: ladderSanction } = disciplinaryInstanceAndSanction(finalTier, current.employeeEmail, current.infractionDate, (data.records || []).filter(x => x.violationId !== violationId));
        const finalSanction = DISCIPLINE_LADDER[finalTier]?.includes(body.finalSanction) ? body.finalSanction : ladderSanction;
        const cleansingExpiryDate = disciplinaryCleansingExpiry(sanctionDate, finalTier);
        const next = { ...current, finalTier, finalSanction, circumstanceNotes, sanctionDate, cleansingExpiryDate, status: 'DECIDED', decidedBy: identity, decidedByName: session.employeeName, updatedAt: now };
        data.records[index] = next;
        await saveDisciplinary(data);
        await appendDisciplinaryAudit(violationId, 'DECIDED', { user: identity, previousValue: current, newValue: next });
        return json(res, 200, { ok: true, record: next });
      }
      if (action === 'acknowledge') {
        if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'You can only sign your own disciplinary record.' });
        if (current.status !== 'DECIDED') return json(res, 409, { ok: false, error: 'Only a decided case can be acknowledged.' });
        const signedName = String(body.signedName || '').trim();
        if (!signedName) return json(res, 400, { ok: false, error: 'Please type your full name to sign.' });
        const next = { ...current, status: 'ACKNOWLEDGED', updatedAt: now, acknowledgment: { signedName, signedAt: now, employeeComments: String(body.employeeComments || '').trim() } };
        data.records[index] = next;
        await saveDisciplinary(data);
        await appendDisciplinaryAudit(violationId, 'ACKNOWLEDGED', { user: identity, previousValue: current.status, newValue: 'ACKNOWLEDGED', notes: signedName });
        return json(res, 200, { ok: true, record: next });
      }
      return json(res, 404, { ok: false, error: 'Unknown disciplinary action.' });
    }

    if (parsed.pathname === '/api/my/disciplinary' && req.method === 'GET') {
      const data = await loadDisciplinary();
      const records = (data.records || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === identity && ['DECIDED', 'ACKNOWLEDGED'].includes(x.status)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { ok: true, records, lastUpdated: data.lastUpdated || '' });
    }

    if (parsed.pathname === '/api/pto/settings' && req.method === 'GET') {
      const settings = await loadSettings();
      return json(res, 200, { ok: true, settings, dataStatus: 'Live' });
    }
    if (parsed.pathname === '/api/pto/settings' && req.method === 'PUT') {
      return json(res, 403, { ok: false, error: 'Threshold settings are managed on the internal dashboard, not the public PTO link.' });
    }

    if (parsed.pathname === '/api/pto/requests' && req.method === 'GET') {
      const data = await loadPto();
      const filters = {
        employee: identity,
        status: String(parsed.searchParams.get('status') || ''),
        ptoDate: String(parsed.searchParams.get('ptoDate') || ''),
        dateRequested: String(parsed.searchParams.get('dateRequested') || '')
      };
      const requests = (data.requests || []).filter(x =>
        ptoLogic.cleanEmail(x.employeeEmail) === filters.employee &&
        (!filters.status || x.status === filters.status) &&
        (!filters.ptoDate || (x.startDate <= filters.ptoDate && x.endDate >= filters.ptoDate)) &&
        (!filters.dateRequested || x.dateRequested === filters.dateRequested)
      );
      return json(res, 200, { ok: true, requests, lastUpdated: data.lastUpdated || '', dataStatus: 'Live' });
    }

    if (parsed.pathname === '/api/pto/team-requests' && req.method === 'GET') {
      const [data, access] = await Promise.all([loadPto(), ptoReviewAccess(identity, session.employeeName)]);
      const requests = (data.requests || []).filter(request =>
        request.status !== 'DRAFT' && canReviewPtoRequest(access, request)
      ).map(request => ({
        ...request,
        permissions: {
          canPreApprove: access.memberEmails.has(ptoLogic.cleanEmail(request.employeeEmail)) &&
            ['SUBMITTED', 'PENDING'].includes(request.status),
          canFinalApprove: access.canFinalApprove &&
            ptoLogic.cleanEmail(request.employeeEmail) !== identity &&
            (request.status === 'PRE_APPROVED' ||
              (['SUBMITTED', 'PENDING'].includes(request.status) &&
                (ptoLogic.cleanEmail(request.teamLeadEmail) === identity ||
                  String(request.teamLeadName || '').trim().toLowerCase() === 'charlotte sanchez')))
        }
      }));
      return json(res, 200, {
        ok: true,
        requests,
        isTeamLeader: access.isTeamLeader,
        canFinalApprove: access.canFinalApprove,
        finalApproverName: 'Charlotte Sanchez',
        lastUpdated: data.lastUpdated || '',
        dataStatus: 'Live'
      });
    }

    if (parsed.pathname === '/api/pto/team-calendar' && req.method === 'GET') {
      const month = /^\d{4}-\d{2}$/.test(parsed.searchParams.get('month') || '') ? parsed.searchParams.get('month') : todayEasternDate().slice(0, 7);
      const [data, leaders] = await Promise.all([loadPto(), leadershipRequesterEmails()]);
      const monthStart = `${month}-01`, monthEnd = `${month}-31`;
      // Company-wide, not team-scoped: PTO capacity limits are checked by KPI type and by team
      // lead across the whole roster (see applyPtoCapacityLimits), so a rep needs visibility into
      // every pending/approved request to judge date availability, not just their own team's.
      // Leadership's own PTO (team leads/BQA/SOM) is excluded here - that lives on the separate,
      // leadership-only Leadership PTO Calendar instead.
      const requests = (data.requests || [])
        .filter(r => r.status !== 'DRAFT' && !leaders.has(ptoLogic.cleanEmail(r.employeeEmail)) && r.startDate <= monthEnd && r.endDate >= monthStart)
        .map(r => ({
          requestId: r.requestId,
          employeeName: r.employeeName,
          isMine: ptoLogic.cleanEmail(r.employeeEmail) === identity,
          startDate: r.startDate,
          endDate: r.endDate,
          requestType: r.requestType,
          partialStartTime: r.partialStartTime || null,
          partialEndTime: r.partialEndTime || null,
          status: r.status,
          rdDates: r.rdDates || []
        }));
      return json(res, 200, { ok: true, month, requests, lastUpdated: data.lastUpdated || '', dataStatus: 'Live' });
    }

    if (parsed.pathname === '/api/pto/leadership-calendar' && req.method === 'GET') {
      if (!(await isPtoLeaderViewer(identity, session))) return json(res, 403, { ok: false, error: 'This calendar is only available to team leads, BQA, and SOM.' });
      const month = /^\d{4}-\d{2}$/.test(parsed.searchParams.get('month') || '') ? parsed.searchParams.get('month') : todayEasternDate().slice(0, 7);
      const [data, leaders] = await Promise.all([loadPto(), leadershipRequesterEmails()]);
      const monthStart = `${month}-01`, monthEnd = `${month}-31`;
      const requests = (data.requests || [])
        .filter(r => r.status !== 'DRAFT' && leaders.has(ptoLogic.cleanEmail(r.employeeEmail)) && r.startDate <= monthEnd && r.endDate >= monthStart)
        .map(r => ({
          requestId: r.requestId,
          employeeName: r.employeeName,
          employeeEmail: r.employeeEmail,
          teamLeadName: r.teamLeadName || '',
          startDate: r.startDate,
          endDate: r.endDate,
          requestType: r.requestType,
          partialStartTime: r.partialStartTime || null,
          partialEndTime: r.partialEndTime || null,
          status: r.status,
          reason: r.reason || '',
          employeeNotes: r.employeeNotes || '',
          requestedWorkdays: r.requestedWorkdays,
          rdDates: r.rdDates || [],
          preApproverName: r.preApproverName || r.preApproverEmail || '',
          preApprovalDate: r.preApprovalDate || '',
          preApproverNotes: r.preApproverNotes || '',
          approverName: r.approverName || r.approverEmail || r.finalApproverName || r.finalApproverEmail || '',
          approverNotes: r.approverNotes || r.finalApproverNotes || '',
          decisionDate: r.decisionDate || '',
          updatedAt: r.updatedAt || ''
        }));
      return json(res, 200, { ok: true, month, requests, lastUpdated: data.lastUpdated || '', dataStatus: 'Live' });
    }

    if (parsed.pathname === '/api/pto/requests' && req.method === 'POST') {
      if (mustChangePassword) return json(res, 403, { ok: false, error: 'Please change your temporary password before filing a request.' });
      const body = await readJsonBody(req);
      body.employeeEmail = identity;
      body.createdBy = identity;
      const [roster, schedules, data] = await Promise.all([loadRosterSnapshot(), loadScheduleSnapshot(), loadPto()]);
      const normalized = ptoLogic.normalizePtoRequest(body, { roster: roster.records || [], schedules });
      const conflicts = ptoLogic.ptoConflictsFor(normalized, data.requests || []);
      if (conflicts.length) return json(res, 409, { ok: false, error: 'This request overlaps an existing active PTO request.', conflicts });
      const year = normalized.dateRequested.slice(0, 4);
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const requestId = `PTO-${year}-${String(sequence).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const request = { ...normalized, requestId, status: body.status === 'SUBMITTED' ? 'SUBMITTED' : 'DRAFT', approverEmail: null, approverName: '', approverNotes: '', decisionDate: null, approvedDates: [], integrationStatus: 'Not Applied', createdAt: now, updatedAt: now, revisions: [] };
      data.sequenceByYear[year] = sequence;
      data.requests.push(request);
      await savePto(data);
      await appendAudit(requestId, request.status === 'DRAFT' ? 'REQUEST_CREATED' : 'REQUEST_SUBMITTED', { user: identity, newValue: request, notes: request.reason });
      return json(res, 201, { ok: true, request, lastUpdated: data.lastUpdated });
    }

    if (parsed.pathname === '/api/pto/forecast' && req.method === 'GET') {
      const requestId = parsed.searchParams.get('requestId');
      const [pto, settings, roster, schedules, attendance] = await Promise.all([loadPto(), loadSettings(), loadRosterSnapshot(), loadScheduleSnapshot(), loadAttendanceSnapshot()]);
      const ctx = { pto, settings, roster: roster.records || [], schedules, attendance };
      if (requestId) {
        const request = (pto.requests || []).find(x => x.requestId === requestId);
        if (!request) return json(res, 404, { ok: false, error: 'PTO request not found.' });
        if (ptoLogic.cleanEmail(request.employeeEmail) !== identity) {
          const access = await ptoReviewAccess(identity, session.employeeName);
          if (!canReviewPtoRequest(access, request)) return json(res, 403, { ok: false, error: 'You can only view forecasts for your own requests or requests assigned to you for review.' });
        }
        const forecastResult = ptoLogic.buildPtoForecast({ requestId }, ctx);
        forecastResult.rdDates = request.rdDates || [];
        if (forecastResult.forecastStatus === 'SCHEDULE_MISSING') return json(res, 200, forecastResult);
        return json(res, 200, ptoLogic.applyPtoCapacityLimits(forecastResult, request, ctx));
      }
      const input = {
        employeeEmail: identity,
        startDate: parsed.searchParams.get('startDate'),
        endDate: parsed.searchParams.get('endDate'),
        requestType: parsed.searchParams.get('requestType') || 'FULL_DAY',
        partialStartTime: parsed.searchParams.get('partialStartTime') || null,
        partialEndTime: parsed.searchParams.get('partialEndTime') || null,
        kpiType: parsed.searchParams.get('kpiType') || ''
      };
      const employee = (roster.records || []).find(x => ptoLogic.cleanEmail(x.employeeEmail) === input.employeeEmail);
      if (!employee) return json(res, 400, { ok: false, error: 'Employee must exist in the roster.' });
      if (!ptoLogic.validDate(input.startDate) || !ptoLogic.validDate(input.endDate) || input.startDate > input.endDate) return json(res, 400, { ok: false, error: 'A valid PTO date range is required for the forecast.' });
      const calculation = ptoLogic.calculatePtoWorkdays(input, schedules);
      const scheduleMissing = calculation.missingScheduleDates.length > 0;
      // Missing schedule is a warning (buildPtoForecast reports SCHEDULE_MISSING below), never a 409.
      if (!scheduleMissing && !calculation.workDates.length) return json(res, 409, { ok: false, error: 'The requested dates are all scheduled rest days.', rdDates: calculation.rdDates });
      const workDates = scheduleMissing ? ptoLogic.dateRange(input.startDate, input.endDate) : calculation.workDates;
      Object.assign(input, { employeeName: employee.employeeName, kpiType: employee.kpiType, primaryChannel: employee.primaryChannel, teamLeadName: employee.teamLeadName, workDates });
      const forecastResult = ptoLogic.buildPtoForecast(input, ctx);
      forecastResult.rdDates = calculation.rdDates || [];
      forecastResult.requestedWorkdays = workDates.length;
      if (forecastResult.forecastStatus === 'SCHEDULE_MISSING') return json(res, 200, forecastResult);
      return json(res, 200, ptoLogic.applyPtoCapacityLimits(forecastResult, input, ctx));
    }

    if (parsed.pathname === '/api/pto/conflicts' && req.method === 'GET') {
      const data = await loadPto();
      const candidate = { employeeEmail: identity, startDate: parsed.searchParams.get('startDate'), endDate: parsed.searchParams.get('endDate') };
      const excludeId = parsed.searchParams.get('excludeId') || '';
      return json(res, 200, { ok: true, conflicts: ptoLogic.ptoConflictsFor(candidate, data.requests || [], excludeId), lastUpdated: data.lastUpdated || '' });
    }

    if (parsed.pathname === '/api/pto/audit' && req.method === 'GET') {
      const requestId = parsed.searchParams.get('requestId');
      const [pto, audit] = await Promise.all([loadPto(), loadAudit()]);
      const ownRequestIds = new Set((pto.requests || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === identity).map(x => x.requestId));
      const events = (audit.events || []).filter(x => ownRequestIds.has(x.requestId) && (!requestId || x.requestId === requestId));
      return json(res, 200, { ok: true, events, lastUpdated: audit.lastUpdated || '', dataStatus: 'Live' });
    }

    const ptoRequestMatch = parsed.pathname.match(/^\/api\/pto\/requests\/([^/]+)(?:\/(submit|pre-approve|final-approve|approve|partial-approve|decline|withdraw|cancel|return))?$/);
    if (ptoRequestMatch) {
      const requestId = decodeURIComponent(ptoRequestMatch[1]);
      const action = ptoRequestMatch[2] || '';
      const data = await loadPto();
      const index = (data.requests || []).findIndex(x => x.requestId === requestId);
      if (index < 0) return json(res, 404, { ok: false, error: 'PTO request not found.' });
      const current = data.requests[index];

      if (req.method === 'GET' && !action) {
        if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) {
          const access = await ptoReviewAccess(identity, session.employeeName);
          if (!canReviewPtoRequest(access, current)) return json(res, 403, { ok: false, error: 'You can only view your own PTO requests or requests assigned to you for review.' });
        }
        return json(res, 200, { ok: true, request: current, lastUpdated: data.lastUpdated || '', dataStatus: 'Live' });
      }

      if (['pre-approve', 'final-approve'].includes(action)) {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'Method not allowed.' });
        const access = await ptoReviewAccess(identity, session.employeeName);
        const body = await readJsonBody(req);
        const now = new Date().toISOString();
        const notes = String(body.approverNotes || '').trim();

        if (action === 'pre-approve') {
          if (!access.memberEmails.has(ptoLogic.cleanEmail(current.employeeEmail))) return json(res, 403, { ok: false, error: 'Only the employee’s assigned team leader can pre-approve this request.' });
          if (!['SUBMITTED', 'PENDING'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a submitted or pending request can be pre-approved.' });
          const next = {
            ...current,
            status: 'PRE_APPROVED',
            preApproverEmail: identity,
            preApproverName: session.employeeName,
            preApproverNotes: notes,
            preApprovalDate: now.slice(0, 10),
            preApprovedAt: now,
            updatedAt: now
          };
          data.requests[index] = next;
          await savePto(data);
          await appendAudit(requestId, 'PRE_APPROVED', { user: identity, previousValue: current.status, newValue: 'PRE_APPROVED', notes });
          return json(res, 200, { ok: true, request: next, lastUpdated: data.lastUpdated });
        }

        if (!access.canFinalApprove) return json(res, 403, { ok: false, error: 'Final approval on the public portal is restricted to Charlotte Sanchez.' });
        if (ptoLogic.cleanEmail(current.employeeEmail) === identity) return json(res, 403, { ok: false, error: 'Final approvers cannot approve their own PTO request.' });
        if (!['SUBMITTED', 'PENDING', 'PRE_APPROVED'].includes(current.status)) return json(res, 409, { ok: false, error: 'This request is not awaiting final approval.' });
        const finalApproverIsDirectLeader = ptoLogic.cleanEmail(current.teamLeadEmail) === identity ||
          String(current.teamLeadName || '').trim().toLowerCase() === 'charlotte sanchez';
        if (current.status !== 'PRE_APPROVED' && !finalApproverIsDirectLeader) return json(res, 409, { ok: false, error: 'The assigned team leader must pre-approve this request before final approval.' });
        const [settings, roster, schedules, attendance] = await Promise.all([loadSettings(), loadRosterSnapshot(), loadScheduleSnapshot(), loadAttendanceSnapshot()]);
        const ctx = { pto: data, settings, roster: roster.records || [], schedules, attendance };
        const baseForecast = ptoLogic.buildPtoForecast({ requestId }, ctx);
        if (baseForecast.forecastStatus === 'SCHEDULE_MISSING') return json(res, 409, { ok: false, error: 'Final approval cannot be queued until the employee schedule exists.', forecast: baseForecast });
        const forecast = ptoLogic.applyPtoCapacityLimits(baseForecast, current, ctx);
        const warnings = [
          ...(forecast.dates || []).filter(x => ['Warning', 'Critical', 'Below Minimum'].includes(x.status)).map(x => `${x.date}: ${x.status}`),
          ...(forecast.staffingWarnings || [])
        ];
        if (warnings.length && !notes) return json(res, 400, { ok: false, error: 'Final approver notes are required when staffing warnings are present.', warnings });
        const next = {
          ...current,
          status: 'FINAL_APPROVAL_QUEUED',
          approvedDates: [...(current.workDates || [])],
          finalApproverEmail: identity,
          finalApproverName: session.employeeName,
          finalApproverNotes: notes,
          finalApprovalRequestedAt: now,
          integrationStatus: 'Queued for local admin integration',
          updatedAt: now
        };
        data.requests[index] = next;
        await savePto(data);
        await appendAudit(requestId, 'FINAL_APPROVAL_QUEUED', { user: identity, previousValue: current.status, newValue: 'FINAL_APPROVAL_QUEUED', notes });
        return json(res, 202, { ok: true, request: next, forecast, lastUpdated: data.lastUpdated });
      }

      if (['approve', 'partial-approve', 'decline', 'cancel', 'return'].includes(action)) {
        return json(res, 403, { ok: false, error: 'Approvals and declines are handled on the internal dashboard, not the public PTO link.' });
      }

      if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'You can only edit your own PTO requests.' });
      if (mustChangePassword) return json(res, 403, { ok: false, error: 'Please change your temporary password before editing a request.' });

      const body = await readJsonBody(req);
      const now = new Date().toISOString();
      const user = identity;

      if (req.method === 'PUT' && !action) {
        if (['APPROVED', 'PARTIALLY_APPROVED'].includes(current.status)) return json(res, 403, { ok: false, error: 'Approved requests can only be revised on the internal dashboard.' });
        body.employeeEmail = identity;
        const [roster, schedules] = await Promise.all([loadRosterSnapshot(), loadScheduleSnapshot()]);
        const next = ptoLogic.normalizePtoRequest(body, { roster: roster.records || [], schedules }, current);
        const conflicts = ptoLogic.ptoConflictsFor(next, data.requests, requestId);
        if (conflicts.length) return json(res, 409, { ok: false, error: 'The revision overlaps another active PTO request.', conflicts });
        next.revisions = [...(current.revisions || []), { revisionId: `${requestId}-R${(current.revisions || []).length + 1}`, timestamp: now, user, previousValue: current, notes: String(body.revisionReason || 'Request edited.') }];
        data.requests[index] = next;
        await savePto(data);
        await appendAudit(requestId, 'REQUEST_EDITED', { user, previousValue: current, newValue: next, notes: body.revisionReason });
        return json(res, 200, { ok: true, request: next, lastUpdated: data.lastUpdated });
      }

      if (req.method !== 'POST' || !action) return json(res, 405, { ok: false, error: 'Method not allowed.' });

      if (action === 'submit') {
        if (!['DRAFT', 'SUBMITTED'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a draft request can be submitted.' });
        const [roster, schedules] = await Promise.all([loadRosterSnapshot(), loadScheduleSnapshot()]);
        const normalized = ptoLogic.normalizePtoRequest(current, { roster: roster.records || [], schedules }, current);
        const conflicts = ptoLogic.ptoConflictsFor(normalized, data.requests, requestId);
        if (conflicts.length) return json(res, 409, { ok: false, error: 'The request overlaps another active PTO request.', conflicts });
        data.requests[index] = { ...normalized, status: 'PENDING', submittedAt: now, updatedAt: now };
        await savePto(data);
        await appendAudit(requestId, 'REQUEST_SUBMITTED', { user, previousValue: current.status, newValue: 'PENDING' });
        return json(res, 200, { ok: true, request: data.requests[index], lastUpdated: data.lastUpdated });
      }

      if (action === 'withdraw') {
        if (!['DRAFT', 'SUBMITTED', 'PENDING', 'PRE_APPROVED'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a draft, pending, or pre-approved request can be withdrawn.' });
        data.requests[index] = { ...current, status: 'WITHDRAWN', withdrawalReason: String(body.reason || ''), updatedAt: now };
        await savePto(data);
        await appendAudit(requestId, 'WITHDRAWN', { user, previousValue: current.status, newValue: 'WITHDRAWN', notes: body.reason });
        return json(res, 200, { ok: true, request: data.requests[index], lastUpdated: data.lastUpdated });
      }
    }

    // Schedule Requests (Shift Change + Offline Task) - mirrors the PTO request block above.
    if (parsed.pathname === '/api/my/schedule-requests' && req.method === 'GET') {
      const data = await loadScheduleRequests();
      const status = String(parsed.searchParams.get('status') || '');
      const requests = (data.requests || []).filter(x => ptoLogic.cleanEmail(x.employeeEmail) === identity && (!status || x.status === status));
      return json(res, 200, { ok: true, requests, lastUpdated: data.lastUpdated || '', dataStatus: 'Live' });
    }

    if (parsed.pathname === '/api/my/schedule-requests' && req.method === 'POST') {
      if (mustChangePassword) return json(res, 403, { ok: false, error: 'Please change your temporary password before filing a request.' });
      const body = await readJsonBody(req);
      body.employeeEmail = identity;
      const [roster, data] = await Promise.all([loadRosterSnapshot(), loadScheduleRequests()]);
      const normalized = normalizeScheduleRequestBody(body, roster.records || []);
      const conflicts = scheduleRequestConflicts(normalized, data.requests || []);
      if (conflicts.length) return json(res, 409, { ok: false, error: 'This request overlaps an existing active schedule request for this date.', conflicts });
      const year = normalized.date.slice(0, 4);
      const sequence = (data.sequenceByYear[year] || 0) + 1;
      const requestId = `SCHEDREQ-${year}-${String(sequence).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const request = { ...normalized, requestId, status: body.status === 'SUBMITTED' ? 'SUBMITTED' : 'DRAFT', approverEmail: null, approverName: '', approverNotes: '', decisionDate: null, integrationStatus: 'Not Applied', createdAt: now, updatedAt: now };
      data.sequenceByYear[year] = sequence;
      data.requests.push(request);
      await saveScheduleRequests(data);
      await appendScheduleRequestAudit(requestId, request.status === 'DRAFT' ? 'REQUEST_CREATED' : 'REQUEST_SUBMITTED', { user: identity, newValue: request, notes: request.reason });
      return json(res, 201, { ok: true, request, lastUpdated: data.lastUpdated });
    }

    const scheduleRequestMatch = parsed.pathname.match(/^\/api\/my\/schedule-requests\/([^/]+)(?:\/(submit|approve|decline|withdraw|cancel))?$/);
    if (scheduleRequestMatch) {
      const requestId = decodeURIComponent(scheduleRequestMatch[1]);
      const action = scheduleRequestMatch[2] || '';
      const data = await loadScheduleRequests();
      const index = (data.requests || []).findIndex(x => x.requestId === requestId);
      if (index < 0) return json(res, 404, { ok: false, error: 'Schedule request not found.' });
      const current = data.requests[index];

      if (req.method === 'GET' && !action) {
        if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'You can only view your own schedule requests.' });
        return json(res, 200, { ok: true, request: current, lastUpdated: data.lastUpdated || '', dataStatus: 'Live' });
      }

      if (['approve', 'decline', 'cancel'].includes(action)) {
        return json(res, 403, { ok: false, error: 'Approvals and declines are handled on the internal dashboard, not the public PTO link.' });
      }

      if (ptoLogic.cleanEmail(current.employeeEmail) !== identity) return json(res, 403, { ok: false, error: 'You can only edit your own schedule requests.' });
      if (mustChangePassword) return json(res, 403, { ok: false, error: 'Please change your temporary password before editing a request.' });

      const body = await readJsonBody(req);
      const now = new Date().toISOString();
      const user = identity;

      if (req.method === 'PUT' && !action) {
        if (current.status === 'APPROVED') return json(res, 403, { ok: false, error: 'Approved requests can only be revised on the internal dashboard.' });
        body.employeeEmail = identity;
        const roster = await loadRosterSnapshot();
        const next = normalizeScheduleRequestBody(body, roster.records || [], current);
        const conflicts = scheduleRequestConflicts(next, data.requests, requestId);
        if (conflicts.length) return json(res, 409, { ok: false, error: 'The revision overlaps another active schedule request for this date.', conflicts });
        data.requests[index] = next;
        await saveScheduleRequests(data);
        await appendScheduleRequestAudit(requestId, 'REQUEST_EDITED', { user, previousValue: current, newValue: next, notes: body.revisionReason });
        return json(res, 200, { ok: true, request: next, lastUpdated: data.lastUpdated });
      }

      if (req.method !== 'POST' || !action) return json(res, 405, { ok: false, error: 'Method not allowed.' });

      if (action === 'submit') {
        if (!['DRAFT', 'SUBMITTED'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a draft request can be submitted.' });
        const conflicts = scheduleRequestConflicts(current, data.requests, requestId);
        if (conflicts.length) return json(res, 409, { ok: false, error: 'The request overlaps another active schedule request for this date.', conflicts });
        data.requests[index] = { ...current, status: 'PENDING', submittedAt: now, updatedAt: now };
        await saveScheduleRequests(data);
        await appendScheduleRequestAudit(requestId, 'REQUEST_SUBMITTED', { user, previousValue: current.status, newValue: 'PENDING' });
        return json(res, 200, { ok: true, request: data.requests[index], lastUpdated: data.lastUpdated });
      }

      if (action === 'withdraw') {
        if (!['DRAFT', 'SUBMITTED', 'PENDING'].includes(current.status)) return json(res, 409, { ok: false, error: 'Only a draft or pending request can be withdrawn.' });
        data.requests[index] = { ...current, status: 'WITHDRAWN', withdrawalReason: String(body.reason || ''), updatedAt: now };
        await saveScheduleRequests(data);
        await appendScheduleRequestAudit(requestId, 'WITHDRAWN', { user, previousValue: current.status, newValue: 'WITHDRAWN', notes: body.reason });
        return json(res, 200, { ok: true, request: data.requests[index], lastUpdated: data.lastUpdated });
      }
    }

    // ---------- Points & Rewards ----------
    // Points are always computed fresh from data this app already owns (CSAT good ratings, KPI
    // tier, attendance, Alignment quiz results) rather than kept as a running counter - a
    // separate ledger for "earned" would eventually drift from the source data it's supposed to
    // reflect. Only "spent" (redemptions) is a real ledger, since a redemption is an actual
    // event with no other record of it. Redeemable balance = all-time earned minus approved
    // spend; the leaderboard ranks by a single month's earnings so it stays fresh.
    if (parsed.pathname === '/api/points/leaderboard' && req.method === 'GET') {
      const requestedMonth = String(parsed.searchParams.get('month') || '');
      const points = await computeAllPoints();
      const month = points.months.includes(requestedMonth) ? requestedMonth : (points.months[points.months.length - 1] || '');
      const leaderboard = Object.entries(points.byEmployee)
        .map(([email, p]) => ({ employeeEmail: email, employeeName: p.employeeName, month: p.byMonth[month]?.total || 0, breakdown: p.byMonth[month] || null, allTime: p.allTime.total }))
        .filter(x => x.month > 0 || x.allTime > 0)
        .sort((a, b) => b.month - a.month);
      const redemptions = await cloudStore.kvGetJson(REWARD_REDEMPTIONS_KEY, []);
      const spent = redemptions.filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity && r.status === 'APPROVED').reduce((sum, r) => sum + r.pointCost, 0);
      const myEarned = points.byEmployee[identity]?.allTime.total || 0;
      return json(res, 200, { ok: true, month, availableMonths: points.months, leaderboard, myBalance: { earned: myEarned, spent, balance: myEarned - spent } });
    }

    if (parsed.pathname === '/api/rewards/catalog' && req.method === 'GET') {
      const catalog = await cloudStore.kvGetJson(REWARD_CATALOG_KEY, []);
      // A PENDING or APPROVED redemption both hold a unit of stock - only REJECTED gives it
      // back, since that's the only outcome where the reward was never actually granted.
      const redemptions = await cloudStore.kvGetJson(REWARD_REDEMPTIONS_KEY, []);
      const claimedByReward = new Map();
      for (const r of redemptions) {
        if (r.status === 'REJECTED') continue;
        claimedByReward.set(r.rewardId, (claimedByReward.get(r.rewardId) || 0) + 1);
      }
      const items = catalog.filter(x => x.active !== false).map(x => {
        const claimed = claimedByReward.get(x.id) || 0;
        const remaining = x.stockLimit == null ? null : Math.max(0, x.stockLimit - claimed);
        return { ...x, claimed, remaining };
      });
      return json(res, 200, { ok: true, items, canManage: canManageRewards(identity) });
    }
    if (parsed.pathname === '/api/rewards/catalog' && req.method === 'POST') {
      if (!canManageRewards(identity)) return json(res, 403, { ok: false, error: 'Not authorized to manage the rewards catalog.' });
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const description = String(body.description || '').trim();
      const pointCost = Math.round(Number(body.pointCost));
      const imageBase64 = String(body.imageBase64 || '');
      // Blank/null means unlimited stock - only coerce to a number when the field was actually filled in.
      const stockLimit = body.stockLimit === '' || body.stockLimit == null ? null : Math.round(Number(body.stockLimit));
      if (!name) return json(res, 400, { ok: false, error: 'A reward name is required.' });
      if (!Number.isFinite(pointCost) || pointCost <= 0) return json(res, 400, { ok: false, error: 'Point cost must be a positive number.' });
      if (stockLimit != null && (!Number.isFinite(stockLimit) || stockLimit < 0)) return json(res, 400, { ok: false, error: 'Stock limit must be a non-negative number, or left blank for unlimited.' });
      if (imageBase64 && !/^data:image\/(jpeg|png|webp);base64,/.test(imageBase64)) return json(res, 400, { ok: false, error: 'A valid image is required.' });
      if (imageBase64.length > MAX_REWARD_IMAGE_BASE64_LENGTH) return json(res, 400, { ok: false, error: 'Photo is too large.' });
      const catalog = await cloudStore.kvGetJson(REWARD_CATALOG_KEY, []);
      const item = { id: `REWARD-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, name, description, pointCost, stockLimit, imageBase64, active: true, createdBy: identity, createdAt: new Date().toISOString() };
      catalog.push(item);
      await cloudStore.kvSetJson(REWARD_CATALOG_KEY, catalog);
      return json(res, 201, { ok: true, item });
    }
    const catalogItemMatch = parsed.pathname.match(/^\/api\/rewards\/catalog\/([^/]+)$/);
    if (catalogItemMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      if (!canManageRewards(identity)) return json(res, 403, { ok: false, error: 'Not authorized to manage the rewards catalog.' });
      const catalog = await cloudStore.kvGetJson(REWARD_CATALOG_KEY, []);
      const index = catalog.findIndex(x => x.id === catalogItemMatch[1]);
      if (index < 0) return json(res, 404, { ok: false, error: 'Reward not found.' });
      if (req.method === 'DELETE') {
        // Soft-delete: a past redemption may still reference this item by id, and its history
        // should keep showing what was actually redeemed rather than a broken lookup.
        catalog[index] = { ...catalog[index], active: false };
        await cloudStore.kvSetJson(REWARD_CATALOG_KEY, catalog);
        return json(res, 200, { ok: true });
      }
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const description = String(body.description || '').trim();
      const pointCost = Math.round(Number(body.pointCost));
      const stockLimit = body.stockLimit === '' || body.stockLimit == null ? null : Math.round(Number(body.stockLimit));
      // Present-but-empty means "remove the photo"; absent entirely means "leave it as is" -
      // the client always sends one or the other, never omits the key.
      const imageBase64 = body.imageBase64 === undefined ? catalog[index].imageBase64 || '' : String(body.imageBase64 || '');
      if (!name) return json(res, 400, { ok: false, error: 'A reward name is required.' });
      if (!Number.isFinite(pointCost) || pointCost <= 0) return json(res, 400, { ok: false, error: 'Point cost must be a positive number.' });
      if (stockLimit != null && (!Number.isFinite(stockLimit) || stockLimit < 0)) return json(res, 400, { ok: false, error: 'Stock limit must be a non-negative number, or left blank for unlimited.' });
      if (imageBase64 && !/^data:image\/(jpeg|png|webp);base64,/.test(imageBase64)) return json(res, 400, { ok: false, error: 'A valid image is required.' });
      if (imageBase64.length > MAX_REWARD_IMAGE_BASE64_LENGTH) return json(res, 400, { ok: false, error: 'Photo is too large.' });
      catalog[index] = { ...catalog[index], name, description, pointCost, stockLimit, imageBase64 };
      await cloudStore.kvSetJson(REWARD_CATALOG_KEY, catalog);
      return json(res, 200, { ok: true, item: catalog[index] });
    }

    if (parsed.pathname === '/api/rewards/redeem' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rewardId = String(body.rewardId || '').trim();
      const catalog = await cloudStore.kvGetJson(REWARD_CATALOG_KEY, []);
      const reward = catalog.find(x => x.id === rewardId && x.active !== false);
      if (!reward) return json(res, 404, { ok: false, error: 'That reward is no longer available.' });
      const points = await computeAllPoints();
      const redemptions = await cloudStore.kvGetJson(REWARD_REDEMPTIONS_KEY, []);
      const spent = redemptions.filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity && r.status === 'APPROVED').reduce((sum, r) => sum + r.pointCost, 0);
      const balance = (points.byEmployee[identity]?.allTime.total || 0) - spent;
      if (balance < reward.pointCost) return json(res, 400, { ok: false, error: `Not enough points - you have ${balance}, this costs ${reward.pointCost}.` });
      if (reward.stockLimit != null) {
        const claimed = redemptions.filter(r => r.rewardId === reward.id && r.status !== 'REJECTED').length;
        if (claimed >= reward.stockLimit) return json(res, 400, { ok: false, error: 'This reward is out of stock.' });
      }
      const redemption = { id: `REDEEM-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, employeeEmail: identity, employeeName: session.employeeName, rewardId: reward.id, rewardName: reward.name, pointCost: reward.pointCost, status: 'PENDING', requestedAt: new Date().toISOString(), decidedAt: null, decidedBy: '', decisionNotes: '' };
      redemptions.push(redemption);
      await cloudStore.kvSetJson(REWARD_REDEMPTIONS_KEY, redemptions);
      return json(res, 201, { ok: true, redemption });
    }
    if (parsed.pathname === '/api/rewards/my-redemptions' && req.method === 'GET') {
      const redemptions = await cloudStore.kvGetJson(REWARD_REDEMPTIONS_KEY, []);
      const mine = redemptions.filter(r => ptoLogic.cleanEmail(r.employeeEmail) === identity).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
      return json(res, 200, { ok: true, redemptions: mine });
    }
    if (parsed.pathname === '/api/rewards/redemptions' && req.method === 'GET') {
      if (!canManageRewards(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const redemptions = await cloudStore.kvGetJson(REWARD_REDEMPTIONS_KEY, []);
      return json(res, 200, { ok: true, redemptions: [...redemptions].sort((a, b) => b.requestedAt.localeCompare(a.requestedAt)) });
    }
    const redemptionDecideMatch = parsed.pathname.match(/^\/api\/rewards\/redemptions\/([^/]+)\/decide$/);
    if (redemptionDecideMatch && req.method === 'POST') {
      if (!canManageRewards(identity)) return json(res, 403, { ok: false, error: 'Not authorized.' });
      const body = await readJsonBody(req);
      const decision = String(body.decision || '').toUpperCase();
      if (!['APPROVED', 'REJECTED'].includes(decision)) return json(res, 400, { ok: false, error: 'A valid decision (APPROVED or REJECTED) is required.' });
      const redemptions = await cloudStore.kvGetJson(REWARD_REDEMPTIONS_KEY, []);
      const index = redemptions.findIndex(x => x.id === redemptionDecideMatch[1]);
      if (index < 0) return json(res, 404, { ok: false, error: 'Redemption not found.' });
      if (redemptions[index].status !== 'PENDING') return json(res, 409, { ok: false, error: `This redemption has already been ${redemptions[index].status.toLowerCase()}.` });
      redemptions[index] = { ...redemptions[index], status: decision, decidedAt: new Date().toISOString(), decidedBy: session.employeeName, decisionNotes: String(body.notes || '').trim() };
      await cloudStore.kvSetJson(REWARD_REDEMPTIONS_KEY, redemptions);
      return json(res, 200, { ok: true, redemption: redemptions[index] });
    }

    return json(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    // Upstash outages (rate limit exhausted, connectivity, etc.) surface as a plain Error
    // whose message is prefixed "Upstash..." by kv-store.js - never show that raw
    // infra-level text to an end user (it's confusing and leaks internal details).
    // Instead, flag it distinctly so the client can render a clean maintenance state.
    if (String(err.message || '').startsWith('Upstash')) {
      console.error('[outage]', err.message);
      return json(res, 503, { ok: false, error: 'The portal is temporarily unavailable for maintenance. Please try again in a few minutes.', maintenance: true });
    }
    return json(res, err.statusCode || 500, { ok: false, error: err.message });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Public PTO server running on port ${PORT}`);
    console.log(`Reps sign in individually at: https://<your-render-host>/pto`);
    if (!ADMIN_KEY) console.log('Note: PTO_ADMIN_KEY is not set - the admin credential-reset endpoint will refuse all requests until it is configured.');
    // Good CSAT shoutouts to the Kudos GC - off until KUDOS_WEBHOOK_URL is set (see server/kudos-poster.js).
    require('./server/kudos-poster.js').createKudosPoster({ cloudStore, zendeskApiFetch, loadRoster: loadRosterSnapshot, webhookUrl: (process.env.KUDOS_WEBHOOK_URL || '').trim() }).start();
    // DISABLED 2026-09-30 (Mac): Huddle Log no longer sends the weekly report anywhere - it's
    // generate/preview only now (see previewHuddleReport route). huddleReportTick()/
    // sendHuddleWeeklyReport() are left intact below in case sending gets reinstated later.
    // huddleReportTick();
    // setInterval(huddleReportTick, 20 * 60 * 1000);
  });
}

module.exports = { server };
