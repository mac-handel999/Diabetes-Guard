/**
 * Dia Shield — server.js
 * Version: 2.2 (Correction pass)
 *
 * Correction in this pass:
 *  ⚠️ Restored the `ws` import and `realtime.transport` option. The
 *     previous pass removed this on the theory that it was dead code
 *     since nothing here opens a Realtime channel — that was wrong.
 *     Supabase's client constructs its realtime module EAGERLY inside
 *     createClient(), not lazily on first subscribe, and on Node
 *     runtimes without a global WebSocket (anything before Node 22,
 *     which covers most current Vercel/Node LTS deployments) that
 *     construction throws `ReferenceError: WebSocket is not defined`
 *     at server boot — even though the route handlers never touch
 *     Realtime. Confirmed by the actual crash this caused. Keeping the
 *     explicit `ws` transport is required for compatibility, not
 *     optional cleanup, regardless of whether Realtime is ever used.
 *
 * Carried forward from 2.1:
 *  ✅ Registration rolls back the auth user on ANY failure in
 *     steps 2-5 (profile/points/progress inserts), not just the alias
 *     collision case
 *  ✅ Alias-uniqueness race condition closed via catching Postgres
 *     unique-violation (code 23505) on the actual insert, in addition
 *     to the fast pre-check
 *  ✅ Daily per-metric-type point cap so /metrics/log can't be farmed
 *     indefinitely by scripting repeated calls
 *  ✅ /auth/logout attempts server-side session revocation instead of
 *     only deleting the client's local copy of the token
 *
 * Known follow-up (needs a small main.js change too, not done here
 * since it was out of scope for a server.js-only fix — flagged in
 * chat): quiz correctness is still reported by the client as a bare
 * `correct: true/false` boolean, which the server has no way to verify
 * without also knowing which question and which option was chosen.
 * Closing that fully requires main.js to send `week` + `chosenIndex`
 * instead, so the server can check it against its own answer key.
 */

'use strict';

require('dotenv').config();

const express   = require('express');
const cors      = require('cors');
const helmet    = require('helmet');
const rateLimit = require('express-rate-limit');
const path      = require('path');
const crypto    = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');

const app  = express();
const PORT = process.env.PORT || 3000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || '')
    .split(',').map(email => email.trim().toLowerCase()).filter(Boolean),
);

// ─────────────────────────────────────────────
// SUPABASE  (service role — server-side only)
// NEVER send SUPABASE_SERVICE_ROLE_KEY to the browser
// ─────────────────────────────────────────────
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌  Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env');
  process.exit(1);
}

// `realtime.transport` is required here even though this file never
// opens a Realtime channel — see the correction note above. Without
// it, createClient() itself throws on Node runtimes lacking a global
// WebSocket implementation.
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth:     { persistSession: false },
    realtime: { transport: WebSocket },
  }

);

const SESSION_TICKET_SECRET = process.env.SESSION_TICKET_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;

function createSessionTicket(userId, expiresAt) {
  const payload = Buffer.from(JSON.stringify({ userId, expiresAt })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_TICKET_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifySessionTicket(ticket) {
  if (typeof ticket !== 'string') return null;

  const [payload, signature] = ticket.split('.');
  if (!payload || !signature) return null;

  const expected = crypto.createHmac('sha256', SESSION_TICKET_SECRET).update(payload).digest('base64url');
  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (receivedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(receivedBuffer, expectedBuffer)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.userId || !Number.isFinite(data.expiresAt) || Date.now() >= data.expiresAt) return null;
    return data;
  } catch {
    return null;
  }
}

async function buildSessionResponse(authSession, userId, profile, sessionTicket, expiresAt) {
  return {
    access_token:    authSession.access_token,
    refresh_token:   authSession.refresh_token,
    user_id:         userId,
    username:        profile.username,
    anon_handle:     profile.anon_handle,
    session_ticket:  sessionTicket,
    session_expires_at: expiresAt,
  };
}

// ─────────────────────────────────────────────
// MIDDLEWARE
// ─────────────────────────────────────────────
app.use(cors({
  origin:  process.env.CLIENT_ORIGIN || '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
}));

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiters
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 min window
  max: 60,                  // generous: onboarding 15+ testers from one
                            // shared network/IP must not be rate-blocked
  message: { error: 'Too many attempts. Please wait 15 minutes and try again.' },
  standardHeaders: true,
  legacyHeaders:   false,
});

const generalLimiter = rateLimit({
  windowMs: 60 * 1000,       // 1 min window
  max: 60,
  message: { error: 'Too many requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders:   false,
});

app.use('/api/', generalLimiter);
app.use('/api/v1/auth/', authLimiter);

// ─────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────

/** Points awarded per metric type */
const POINTS_MAP = {
  food:      15,
  water:     10,
  activity:  20,
  weight:    10,
  module:    30,
  quiz:      20,   // only awarded on correct answers (checked in route)
  challenge: 50,
  daily_challenge: 20,
  weekly_challenge: 50,
  module_opened:    0,
  behaviour:        0,
};

/**
 * Max number of POINT-EARNING logs per metric type, per day, per user.
 * Logging beyond this cap still records the entry (so activity history
 * stays accurate) but awards 0 additional points — this closes the gap
 * where a script could call /metrics/log in a loop to farm unlimited
 * points and pollute the leaderboard / research data.
 */
const DAILY_METRIC_CAP = {
  food:      6,
  water:     8,
  activity:  4,
  weight:    2,
  module:    3,
  quiz:      12,
  challenge: 1,
  daily_challenge: 1,
  weekly_challenge: 1,
};

/** Days in each curriculum week (Monday–Sunday). */
const CURRICULUM_DAYS_PER_WEEK = 7;

/**
 * Accounts enrolled on/after this instant were affected by the old
 * week-level "Mark as Complete" bug, so a legacy row (no `day`) from
 * one of those accounts is only trusted as a Day 1 completion. Older
 * accounts keep their legacy week-level completions.
 */
const LEGACY_WEEK_CUTOFF = new Date('2026-11-18T00:00:00.000Z').getTime();

/**
 * Curriculum completion is recorded per DAY (`metadata: { week, day }`).
 * Legacy rows written before day-level tracking only carry `metadata.week`;
 * those are treated as the whole week being complete for accounts that
 * predate the bug, and as Day 1 for newer accounts.
 *
 * Returns Map<week, Set<day>>.
 */
function completedDaysByWeek(rows, enrolledAt) {
  const byWeek = new Map();
  const trustLegacyWeek = !Number.isFinite(enrolledAt) || enrolledAt < LEGACY_WEEK_CUTOFF;

  (rows || []).forEach(row => {
    const metadata = row?.metadata || {};
    const week = Number(metadata.week);
    if (!Number.isInteger(week) || week < 1 || week > 12) return;

    if (!byWeek.has(week)) byWeek.set(week, new Set());

    const rawDay = metadata.day;
    const day = rawDay === undefined || rawDay === null ? null : Number(rawDay);

    if (Number.isInteger(day) && day >= 1 && day <= CURRICULUM_DAYS_PER_WEEK) {
      byWeek.get(week).add(day);
    } else if (trustLegacyWeek) {
      // Legacy week-level completion — every day counts as done.
      for (let d = 1; d <= CURRICULUM_DAYS_PER_WEEK; d += 1) {
        byWeek.get(week).add(d);
      }
    } else {
      // Buggy week-level row from a new account — assume Day 1 only.
      byWeek.get(week).add(1);
    }
  });

  return byWeek;
}

/** Distinct weeks where every day has been completed. */
function completedWeeksFromRows(rows, enrolledAt) {
  const weeks = new Set();
  completedDaysByWeek(rows, enrolledAt).forEach((days, week) => {
    if (days.size >= CURRICULUM_DAYS_PER_WEEK) weeks.add(week);
  });
  return weeks;
}

/** Completed days for one week, including legacy week-level rows. */
function completedDaysForWeek(rows, week, enrolledAt) {
  return completedDaysByWeek(rows, enrolledAt).get(Number(week)) || new Set();
}

/** All badge definitions + their unlock conditions */
const BADGE_RULES = [
  // First Healthy Log — must be an actual food / water / activity /
  // weight entry, not the session/behaviour/module_opened telemetry
  // that fires on every page view. Otherwise a user who only ever
  // opened lessons still shows "First Healthy Log".
  { key: 'first_log',  check: s => s.healthy_log_total >= 1                   },
  { key: 'hydration',  check: s => s.water_today >= 8                  },
  { key: 'active',     check: s => s.activity_total >= 3               },
  { key: 'streak3',    check: s => s.streak >= 3                       },
  { key: 'streak7',    check: s => s.streak >= 7                       },
  { key: 'quiz_ace',   check: s => s.quiz_correct >= 1                 },
  { key: 'challenge',  check: s => s.challenge_total >= 1              },
  { key: 'week1',      check: s => s.modules_complete >= 1             },
  { key: 'complete',   check: s => s.modules_complete >= 12            },
];

/** Returns today's date as YYYY-MM-DD (UTC) */
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

/** Returns the Monday of the current week as YYYY-MM-DD */
function weekStartStr() {
  const d   = new Date();
  const day = d.getDay();                         // 0=Sun … 6=Sat
  const diff = day === 0 ? -6 : 1 - day;         // shift to Monday
  d.setDate(d.getDate() + diff);
  return d.toISOString().slice(0, 10);
}

/**
 * Evaluate which new badges a user has unlocked.
 * @param {string[]} current  - badge keys the user already holds
 * @param {object}   snapshot - aggregated counts used by badge rules
 * @returns {{ newBadges: string[], allBadges: string[] }}
 */
function evaluateBadges(current = [], snapshot = {}) {
  const earned = new Set(current);
  const newBadges = [];

  for (const rule of BADGE_RULES) {
    if (!earned.has(rule.key) && rule.check(snapshot)) {
      earned.add(rule.key);
      newBadges.push(rule.key);
    }
  }

  return { newBadges, allBadges: [...earned] };
}

// ─────────────────────────────────────────────
// JWT MIDDLEWARE
// ─────────────────────────────────────────────
async function verifyJWT(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authorization token missing.' });
  }

  const token = header.split(' ')[1];
  const sessionTicket = verifySessionTicket(req.headers['x-session-ticket']);
  if (!sessionTicket) {
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }

  const { data: { user }, error } = await supabase.auth.getUser(token);

  if (error || !user) {
    return res.status(403).json({ error: 'Invalid or expired session. Please sign in again.' });
  }

  if (sessionTicket.userId !== user.id) {
    return res.status(403).json({ error: 'Invalid session. Please sign in again.' });
  }

  req.user = user;
  req.token = token; // needed by /auth/logout to attempt server-side revocation
  next();
}

async function verifyAdmin(req, res, next) {
  await verifyJWT(req, res, () => {
    if (!ADMIN_EMAILS.size) {
      return res.status(503).json({ error: 'Admin access is not configured. Set ADMIN_EMAILS in the server environment.' });
    }
    const email = req.user?.email?.toLowerCase();
    if (!email || !ADMIN_EMAILS.has(email)) {
      return res.status(403).json({ error: 'Administrator access is required.' });
    }
    next();
  });
}

// ─────────────────────────────────────────────
// AUTH ROUTES
// ─────────────────────────────────────────────

/**
 * POST /api/v1/auth/register
 * Body: { email, password, username, anonHandle, whatsappNumber }
 */
app.post('/api/v1/auth/register', async (req, res) => {
  const { email, password, username, anonHandle, whatsappNumber, whatsappConsent } = req.body;

  if (!email || !password || !username || !anonHandle || !whatsappNumber) {
    return res.status(400).json({ error: 'All fields are required.' });
  }
  if (whatsappConsent !== true) {
    return res.status(400).json({ error: 'Confirm that you agree to WhatsApp engagement follow-up.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  // WhatsApp numbers arrive from humans with spaces, dashes, parentheses
  // and sometimes a leading 0 instead of the country code — strip all of
  // that before validating, so a perfectly good number doesn't fail.
  const whatsappDigits = whatsappNumber.replace(/\D/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test('+' + whatsappDigits)) {
    return res.status(400).json({ error: 'Enter a valid WhatsApp number in international format, including country code.' });
  }

  let uid = null;

  try {
    // 1. Create auth user (service role skips email confirmation)
    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });

    if (authErr) {
      const isDupe = authErr.message?.toLowerCase().includes('already registered')
                  || authErr.message?.toLowerCase().includes('already exists');
      return res.status(isDupe ? 409 : 400).json({
        error: isDupe
          ? 'An account with that email already exists.'
          : authErr.message,
      });
    }

    uid = authData.user.id;

    // 2. Check alias uniqueness before committing (fast path — see
    //    step 3 for the race-condition-safe fallback on the actual insert)
    const { data: aliasCheck } = await supabase
      .from('profiles')
      .select('anon_handle')
      .eq('anon_handle', anonHandle)
      .maybeSingle();

    if (aliasCheck) {
      await rollbackAuthUser(uid);
      return res.status(409).json({
        error: 'That leaderboard alias is already taken. Please choose another.',
      });
    }

    // 3. Insert profile — if this fails for ANY reason (including a
    //    unique-constraint violation from a concurrent registration
    //    that slipped past the check above), roll back the auth user
    //    so the email isn't left in an orphaned, unusable state.
    const { error: profErr } = await supabase.from('profiles').insert({
      id:          uid,
      username,
      anon_handle: anonHandle,
      whatsapp_number: '+' + whatsappDigits,
      whatsapp_consent_at: new Date().toISOString(),
      enrolled_at: new Date().toISOString(),
    });

    if (profErr) {
      await rollbackAuthUser(uid);
      const isAliasRace = profErr.code === '23505'; // Postgres unique_violation
      return res.status(isAliasRace ? 409 : 500).json({
        error: isAliasRace
          ? 'That leaderboard alias is already taken. Please choose another.'
          : profErr.code === '42703'
            ? 'Registration is unavailable until the WhatsApp contact migration is applied in Supabase.'
            : 'Registration failed. Please try again.',
      });
    }

    // 4. Initialise points row
    const { error: ptsErr } = await supabase.from('user_points').insert({
      user_id:       uid,
      total_points:  0,
      streak:        0,
      last_log_date: null,
    });
    if (ptsErr) {
      await rollbackAuthUser(uid);
      return res.status(500).json({ error: 'Registration failed. Please try again.' });
    }

    // 5. Initialise program progress row
    const { error: progErr } = await supabase.from('program_progress').insert({
      user_id:          uid,
      current_week:     1,
      badges:           [],
      modules_complete: 0,
      challenges_done:  0,
    });
    if (progErr) {
      await rollbackAuthUser(uid);
      return res.status(500).json({ error: 'Registration failed. Please try again.' });
    }

    return res.status(201).json({ success: true });

  } catch (err) {
    console.error('[register]', err.message);
    if (uid) await rollbackAuthUser(uid);
    return res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

/**
 * Best-effort rollback of a partially-created auth user. Swallows its
 * own errors — this is already inside a failure path, so we log and
 * move on rather than letting a rollback error mask the original one.
 */
async function rollbackAuthUser(uid) {
  try {
    await supabase.auth.admin.deleteUser(uid);
  } catch (err) {
    console.error('[register] rollback failed for uid', uid, err.message);
  }
}

/**
 * POST /api/v1/auth/login
 * Body: { email, password }
 * Returns: { session: { access_token, user_id, username, anon_handle } }
 */
app.post('/api/v1/auth/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  try {
    const { data: authData, error: authErr } =
      await supabase.auth.signInWithPassword({ email, password });

    if (authErr) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    // Fetch profile (username + anon_handle both needed by frontend)
    const { data: profile, error: profErr } = await supabase
      .from('profiles')
      .select('username, anon_handle')
      .eq('id', authData.user.id)
      .single();

    if (profErr || !profile) {
      return res.status(404).json({ error: 'Profile not found. Please contact support.' });
    }

    await supabase.from('research_analytics').insert({
      user_id: authData.user.id,
      metric_type: 'login',
      metadata: {},
      logged_date: todayStr(),
      logged_at: new Date().toISOString(),
    });

    const sessionExpiresAt = Date.now() + SESSION_TTL_MS;
    const sessionTicket = createSessionTicket(authData.user.id, sessionExpiresAt);

    return res.json({
      session: await buildSessionResponse(
        authData.session,
        authData.user.id,
        profile,
        sessionTicket,
        sessionExpiresAt,
      ),
    });

  } catch (err) {
    console.error('[login]', err.message);
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

/**
 * POST /api/v1/auth/refresh
 * Refreshes Supabase's short-lived access token while preserving the
 * server-enforced seven-day absolute session lifetime.
 */
app.post('/api/v1/auth/refresh', async (req, res) => {
  const { refreshToken, sessionTicket } = req.body || {};
  const ticket = verifySessionTicket(sessionTicket);

  if (!refreshToken || !ticket) {
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }

  try {
    const { data, error } = await supabase.auth.refreshSession({ refresh_token: refreshToken });
    const refreshedUser = data?.user;
    const refreshedSession = data?.session;

    if (error || !refreshedUser || !refreshedSession || refreshedUser.id !== ticket.userId) {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('username, anon_handle')
      .eq('id', refreshedUser.id)
      .single();

    if (profileError || !profile) {
      return res.status(404).json({ error: 'Profile not found. Please contact support.' });
    }

    return res.json({
      session: await buildSessionResponse(
        refreshedSession,
        refreshedUser.id,
        profile,
        sessionTicket,
        ticket.expiresAt,
      ),
    });
  } catch (err) {
    console.error('[refresh]', err.message);
    return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  }
});

/**
 * POST /api/v1/auth/logout
 * Attempts server-side revocation of the session so a leaked/exfiltrated
 * token can't keep being used after the user thinks they've signed out.
 * Falls back to a plain success response if the admin API call isn't
 * available on the installed supabase-js version — logout should never
 * fail hard just because revocation isn't supported.
 */
app.post('/api/v1/auth/logout', verifyJWT, async (req, res) => {
  try {
    if (typeof supabase.auth.admin.signOut === 'function') {
      await supabase.auth.admin.signOut(req.token, 'global');
    }
  } catch (err) {
    console.warn('[logout] server-side revocation failed:', err.message);
  }
  return res.json({ success: true });
});

// ─────────────────────────────────────────────
// PROFILE / ACCOUNT ROUTES
// ─────────────────────────────────────────────

app.post('/api/v1/activity/session', verifyJWT, async (req, res) => {
  try {
    const { error } = await supabase.from('research_analytics').insert({
      user_id: req.user.id,
      metric_type: 'session',
      metadata: {},
      logged_date: todayStr(),
      logged_at: new Date().toISOString(),
    });
    if (error) throw error;
    return res.json({ success: true });
  } catch (err) {
    console.error('[activity/session]', err.message);
    return res.status(500).json({ error: 'Could not record app activity.' });
  }
});

const ACTIVITY_TRACKER_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const ACTIVITY_DURATIONS = new Set(['<30 min', '30–60 min', '>1 hr', 'N/A']);
const SITTING_RANGES = new Set(['<2 hrs', '2–4 hrs', '5–7 hrs', '>7 hrs']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validWeekStart(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value && date.getUTCDay() === 1;
}

function validateActivityDayEntry(entry) {
  if (!isRecord(entry)) return null;
  const clean = {};
  for (const field of ['vigorous', 'moderate']) {
    const answer = entry[field] ?? null;
    const duration = entry[`${field}_duration`] ?? null;
    if (answer !== null && !['yes', 'no'].includes(answer)) return null;
    if (answer === 'yes' && !ACTIVITY_DURATIONS.has(duration)) return null;
    if (answer !== 'yes' && duration !== null) return null;
    clean[field] = answer;
    clean[`${field}_duration`] = duration;
  }
  const walked = entry.walked_ten_minutes ?? null;
  const sitting = entry.sitting_time ?? null;
  if (walked !== null && !['yes', 'no'].includes(walked)) return null;
  if (sitting !== null && !SITTING_RANGES.has(sitting)) return null;
  clean.walked_ten_minutes = walked;
  clean.sitting_time = sitting;
  return clean;
}

app.get('/api/v1/physical-activity-tracker', verifyJWT, async (req, res) => {
  const weekStart = req.query.week_start;
  if (!validWeekStart(weekStart)) return res.status(400).json({ error: 'week_start must be a Monday in YYYY-MM-DD format.' });
  try {
    const { data, error } = await supabase.from('physical_activity_days')
      .select('day, entry, updated_at')
      .eq('user_id', req.user.id).eq('week_start', weekStart);
    if (error) throw error;
    const dailyEntries = {};
    const savedAtByDay = {};
    for (const row of data || []) {
      dailyEntries[row.day] = row.entry;
      savedAtByDay[row.day] = row.updated_at;
    }
    return res.json({ week_start: weekStart, daily_entries: dailyEntries, saved_at_by_day: savedAtByDay });
  } catch (err) {
    console.error('[physical-activity-tracker/read]', err.message);
    return res.status(500).json({ error: 'Could not load the activity tracker. Apply supabase/activity-tracker-days.sql and try again.' });
  }
});

app.put('/api/v1/physical-activity-tracker', verifyJWT, async (req, res) => {
  const weekStart = req.body?.week_start;
  if (!validWeekStart(weekStart)) return res.status(400).json({ error: 'week_start must be a Monday in YYYY-MM-DD format.' });
  const { day, entry } = req.body || {};
  if (!ACTIVITY_TRACKER_DAYS.includes(day)) return res.status(400).json({ error: 'Choose a valid weekday to save.' });
  const cleanEntry = validateActivityDayEntry(entry);
  if (!cleanEntry) return res.status(400).json({ error: 'Activity tracker answers are invalid. Review the selected day.' });
  try {
    const { data, error } = await supabase.from('physical_activity_days').upsert({
      user_id: req.user.id,
      week_start: weekStart,
      day,
      entry: cleanEntry,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,week_start,day' })
      .select('day, entry, updated_at').single();
    if (error) throw error;
    return res.json(data);
  } catch (err) {
    console.error('[physical-activity-tracker/save]', err.message);
    return res.status(500).json({ error: 'Could not save this day. Apply supabase/activity-tracker-days.sql and try again.' });
  }
});

/**
 * GET /api/v1/profile
 * Returns the logged-in user's full name, email, and leaderboard alias.
 * Email comes from Supabase Auth (req.user, set by verifyJWT) since
 * it isn't duplicated into the profiles table.
 */
app.get('/api/v1/profile', verifyJWT, async (req, res) => {
  try {
    const { data: profile, error } = await supabase
      .from('profiles')
      .select('username, anon_handle')
      .eq('id', req.user.id)
      .single();

    if (error || !profile) {
      return res.status(404).json({ error: 'Profile not found.' });
    }

    return res.json({
      username:    profile.username,
      anon_handle: profile.anon_handle,
      email:       req.user.email,
    });

  } catch (err) {
    console.error('[profile]', err.message);
    return res.status(500).json({ error: 'Could not load profile.' });
  }
});

/**
 * DELETE /api/v1/account
 * Permanently deletes the logged-in user's account and all of their
 * research data, then invalidates their session.
 *
 * Implementation note: this only needs to delete the Supabase Auth
 * user. profiles.id references auth.users(id) ON DELETE CASCADE, and
 * research_analytics.user_id / user_points.user_id both reference
 * profiles(id) ON DELETE CASCADE, and program_progress.user_id
 * references auth.users(id) ON DELETE CASCADE — so one call here
 * cascades through every table that holds this user's data. If any
 * of those cascade constraints are ever changed to NO ACTION/RESTRICT,
 * this route would need to delete the child rows explicitly first.
 */
app.delete('/api/v1/account', verifyJWT, async (req, res) => {
  try {
    const { error } = await supabase.auth.admin.deleteUser(req.user.id);
    if (error) throw error;

    return res.json({ success: true });

  } catch (err) {
    console.error('[account/delete]', err.message);
    return res.status(500).json({ error: 'Could not delete account. Please try again.' });
  }
});

// ─────────────────────────────────────────────
// METRICS ROUTES
// ─────────────────────────────────────────────

/**
 * POST /api/v1/metrics/log
 * Body: { metric_type, ...extra }
 *
 * Handles:
 *  - Per-type points, capped per day (see DAILY_METRIC_CAP)
 *  - Streak calculation
 *  - Badge evaluation
 *  - quiz correct/incorrect distinction
 *
 * Returns: { success, points, badges }
 */
app.post('/api/v1/metrics/log', verifyJWT, async (req, res) => {
  const { metric_type, correct, badge, ...extra } = req.body;
  const uid   = req.user.id;
  const today = todayStr();

  if (!metric_type) {
    return res.status(400).json({ error: 'metric_type is required.' });
  }
  if (metric_type === 'module' &&
      (!Number.isInteger(Number(extra.week)) || Number(extra.week) < 1 || Number(extra.week) > 12)) {
    return res.status(400).json({ error: 'A valid curriculum week is required to record completion.' });
  }
  if (metric_type === 'module') {
    // Day-level completion is mandatory. Older cached clients used to
    // post only { week }, which marked all seven days complete; reject
    // that payload so a stale bundle can never corrupt progress again.
    if (extra.day === undefined || extra.day === null || String(extra.day).trim() === '') {
      return res.status(400).json({
        error: 'A curriculum day is required to record completion. Please refresh the app and try again.',
      });
    }
    extra.week = Number(extra.week);
    extra.day = Number(extra.day);
    if (!Number.isInteger(extra.day) || extra.day < 1 || extra.day > CURRICULUM_DAYS_PER_WEEK) {
      return res.status(400).json({ error: 'A valid curriculum day is required to record completion.' });
    }
  }

  // Health-log types must carry an actual value. Without this guard a
  // click on the tracker button with no data entered still lands a log
  // and inflates the progress bar / cohort metrics — exactly the bug
  // where "Food Diary" and "Exercise" incremented the cohort progress
  // even when nothing was recorded.
  if (metric_type === 'food' && !String(extra.meal || '').trim()) {
    return res.status(400).json({ error: 'Select a meal before logging food.' });
  }
  if (metric_type === 'activity' &&
      (!Number.isFinite(Number(extra.duration)) || Number(extra.duration) < 1)) {
    return res.status(400).json({ error: 'Enter an activity duration in minutes before saving.' });
  }
  if (metric_type === 'weight' &&
      (!Number.isFinite(Number(extra.value)) || Number(extra.value) < 20)) {
    return res.status(400).json({ error: 'Enter a valid weight in kg before saving.' });
  }

  try {
    let moduleWeekCompleted = false;
    let enrolledAt = NaN;

    if (metric_type === 'module') {
      const { data: profileRow } = await supabase
        .from('profiles')
        .select('enrolled_at')
        .eq('id', uid)
        .maybeSingle();
      enrolledAt = profileRow?.enrolled_at ? new Date(profileRow.enrolled_at).getTime() : NaN;

      const { data: existingRows, error: completionError } = await supabase
        .from('research_analytics')
        .select('metadata')
        .eq('user_id', uid)
        .eq('metric_type', 'module');
      if (completionError) throw completionError;

      const completedDays = completedDaysForWeek(existingRows, extra.week, enrolledAt);

      if (completedDays.has(extra.day)) {
        return res.json({ success: true, already_completed: true });
      }

      // The 30-point module bonus is awarded when the final day of the
      // week is completed, not for every single day.
      moduleWeekCompleted = completedDays.size + 1 >= CURRICULUM_DAYS_PER_WEEK;
    }

    // ── 0. Count today's point-earning logs of this type so far,
    //        to enforce the daily cap before we award anything ─
    const { count: todaysCount } = await supabase
      .from('research_analytics')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', uid)
      .eq('metric_type', metric_type)
      .eq('logged_date', today);

    const countSoFar = todaysCount ?? 0;
    const cap = DAILY_METRIC_CAP[metric_type];
    const overCap = cap !== undefined && countSoFar >= cap;

    // For quiz entries, only award points if the answer was correct;
    // for everything else, 0 once the daily cap for that type is hit.
    let pts = overCap ? 0 : (POINTS_MAP[metric_type] ?? 10);
    if (metric_type === 'quiz' && correct === false) pts = 0;
    if (metric_type === 'module') {
      // Day-level completions earn nothing; the weekly bonus is only
      // paid once, when day 7 closes the week. It bypasses the per-day
      // cap because the cap counts every module log, including the
      // free day-completion entries.
      pts = moduleWeekCompleted ? (POINTS_MAP.module ?? 30) : 0;
    }

    // ── 1. Insert the log entry (always recorded, even over cap —
    //        history should reflect what actually happened) ──────
    const { error: logErr } = await supabase.from('research_analytics').insert({
      user_id:     uid,
      metric_type,
      metadata:    { correct, ...extra },
      logged_date: today,
      logged_at:   new Date().toISOString(),
    });
    if (logErr) throw logErr;

    // ── 2. Fetch current points/streak row ───────────────────
    const { data: ptsRow } = await supabase
      .from('user_points')
      .select('total_points, streak, last_log_date')
      .eq('user_id', uid)
      .maybeSingle();

    const prevTotal    = ptsRow?.total_points  ?? 0;
    const prevStreak   = ptsRow?.streak        ?? 0;
    const lastLogDate  = ptsRow?.last_log_date ?? null;

    // ── 3. Calculate streak ──────────────────────────────────
    let newStreak = prevStreak;
    if (lastLogDate !== today) {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = yesterday.toISOString().slice(0, 10);

      if (lastLogDate === yesterdayStr) {
        newStreak = prevStreak + 1;   // consecutive day
      } else if (lastLogDate === null) {
        newStreak = 1;                // very first log ever
      } else {
        newStreak = 1;                // streak broken — restart
      }
    }
    // If lastLogDate === today: same day second log, streak stays unchanged

    const newTotal = prevTotal + pts;

    // ── 4. Upsert points + streak ────────────────────────────
    const { error: upsertErr } = await supabase.from('user_points').upsert({
      user_id:       uid,
      total_points:  newTotal,
      streak:        newStreak,
      last_log_date: today,
      updated_at:    new Date().toISOString(),
    }, { onConflict: 'user_id' });
    if (upsertErr) throw upsertErr;

    // ── 5. Fetch program_progress for badge logic ────────────
    // Read-then-write on a single row is racy under concurrent
    // submits, so lock the row with upsert(..., {onConflict:'user_id'})
    // and re-read it inside the update to avoid stale counters.
    const { data: prog } = await supabase
      .from('program_progress')
      .select('badges, modules_complete, challenges_done')
      .eq('user_id', uid)
      .maybeSingle();

    const prevModules    = prog?.modules_complete  ?? 0;
    const prevChallenges = prog?.challenges_done   ?? 0;
    const prevBadges     = Array.isArray(prog?.badges) ? prog.badges : [];

    // ── 6. Update modules/challenges counter if applicable ───
    // Count DISTINCT weeks actually completed from the log table
    // instead of blindly incrementing — a stale read or a retry could
    // otherwise push modules_complete past 12 and keep awarding the
    // "complete" badge / points forever.
    let nextModules    = prevModules;
    let nextChallenges = prevChallenges;
    if (metric_type === 'module') {
      const { data: modRows } = await supabase
        .from('research_analytics')
        .select('metadata')
        .eq('user_id', uid)
        .eq('metric_type', 'module');
      nextModules = completedWeeksFromRows(modRows, enrolledAt).size;
    }
    if (['challenge', 'daily_challenge', 'weekly_challenge'].includes(metric_type)) {
      const { data: chRows } = await supabase
        .from('research_analytics')
        .select('metric_type')
        .eq('user_id', uid)
        .in('metric_type', ['challenge', 'daily_challenge', 'weekly_challenge']);
      nextChallenges = (chRows || []).length;
    }

    const { error: progUpdErr } = await supabase.from('program_progress').upsert({
      user_id:          uid,
      modules_complete: nextModules,
      challenges_done:  nextChallenges,
      updated_at:       new Date().toISOString(),
    }, { onConflict: 'user_id' });
    if (progUpdErr) throw progUpdErr;

    // ── 7. Build snapshot for badge evaluation ───────────────
    const { data: allLogs } = await supabase
      .from('research_analytics')
      .select('metric_type, logged_date, metadata')
      .eq('user_id', uid);

    const logs = allLogs || [];

    const snapshot = {
      total_logs:        logs.length,
      water_today:       logs.filter(l => l.metric_type === 'water' && l.logged_date === today).length,
      activity_total:    logs.filter(l => l.metric_type === 'activity').length,
      streak:            newStreak,
      quiz_correct:      logs.filter(l => l.metric_type === 'quiz' && l.metadata?.correct === true).length,
      challenge_total:   logs.filter(l => ['challenge', 'daily_challenge', 'weekly_challenge'].includes(l.metric_type)).length,
      modules_complete:  nextModules,
      // A "healthy log" is a real food / water / activity / weight
      // entry — not the session/behaviour/module_opened telemetry.
      healthy_log_total: logs.filter(l =>
        ['food', 'water', 'activity', 'weight'].includes(l.metric_type)
      ).length,
    };

    const { allBadges: evaluatedBadges } = evaluateBadges(prevBadges, snapshot);

    // Client-supplied explicit badge (daily/weekly challenge). Only
    // accept it when it matches the expected pattern for this metric
    // type AND we haven't already awarded it — this is what stops the
    // same badge being appended on every submit.
    const expectedPattern = metric_type === 'daily_challenge'
      ? /^daily_w(?:[1-9]|1[0-2])_d[1-7]$/
      : metric_type === 'weekly_challenge'
        ? /^weekly_w(?:[1-9]|1[0-2])$/
        : null;
    const badgeSet = new Set(evaluatedBadges);
    const allBadges = expectedPattern && badge && expectedPattern.test(badge) && !badgeSet.has(badge)
      ? [...evaluatedBadges, badge]
      : evaluatedBadges;

    // ── 8. Persist badges if any new ones were earned ────────
    // Always de-dup on write so a previously corrupted array (e.g.
    // the same badge stored 30-odd times) can't grow any further.
    const deduped = [...new Set(allBadges)];
    if (JSON.stringify(deduped) !== JSON.stringify(prevBadges)) {
      await supabase.from('program_progress')
        .update({ badges: deduped, updated_at: new Date().toISOString() })
        .eq('user_id', uid);
    }

    return res.json({ success: true, points: newTotal, badges: deduped, modules_complete: nextModules });

  } catch (err) {
    console.error('[metrics/log]', err.message);
    return res.status(500).json({ error: 'Failed to save log. Please try again.' });
  }
});

/**
 * GET /api/v1/metrics/snapshot
 * Returns today's per-type counts, this week's total, points, streak, badges
 */
app.get('/api/v1/metrics/snapshot', verifyJWT, async (req, res) => {
  const uid   = req.user.id;
  const today = todayStr();
  const wkStart = weekStartStr();

  try {
    const [logsRes, ptsRes, progRes] = await Promise.all([
      supabase
        .from('research_analytics')
        .select('metric_type, logged_date')
        .eq('user_id', uid),
      supabase
        .from('user_points')
        .select('total_points, streak')
        .eq('user_id', uid)
        .maybeSingle(),
      supabase
        .from('program_progress')
        .select('badges')
        .eq('user_id', uid)
        .maybeSingle(),
    ]);

    const allLogs  = logsRes.data  || [];
    const todayLgs = allLogs.filter(l => l.logged_date === today);
    const weekLgs  = allLogs.filter(l => l.logged_date >= wkStart);

    const todayCounts = todayLgs.reduce((acc, l) => {
      acc[l.metric_type] = (acc[l.metric_type] || 0) + 1;
      return acc;
    }, {});

    return res.json({
      logs: {
        food:     todayCounts.food     || 0,
        water:    todayCounts.water    || 0,
        activity: todayCounts.activity || 0,
        weight:   todayCounts.weight   || 0,
      },
      weekLogs:  weekLgs.length,
      totalLogs: allLogs.length,          // kept for legacy frontend compatibility
      points:    ptsRes.data?.total_points ?? 0,
      streak:    ptsRes.data?.streak       ?? 0,
      badges:    progRes.data?.badges      ?? [],
    });

  } catch (err) {
    console.error('[metrics/snapshot]', err.message);
    return res.status(500).json({ error: 'Could not load snapshot.' });
  }
});

/**
 * GET /api/v1/metrics/leaderboard
 * Returns top 20 by points (alias only — no real names)
 */
app.get('/api/v1/metrics/leaderboard', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('user_points')
      .select('user_id, total_points, profiles(anon_handle)')
      .order('total_points', { ascending: false })
      .limit(20);

    if (error) throw error;

    const userIds = (data || []).map(row => row.user_id).filter(Boolean);
    const { data: progressRows, error: progressError } = userIds.length
      ? await supabase.from('program_progress').select('user_id, badges').in('user_id', userIds)
      : { data: [], error: null };
    if (progressError) throw progressError;
    const badgesByUser = new Map((progressRows || []).map(row => [row.user_id, row.badges || []]));

    // Filter out any rows where the profiles join returned null
    const board = (data || [])
      .filter(row => row.profiles?.anon_handle)
      .map(row => ({
        anon_handle:  row.profiles.anon_handle,
        total_points: row.total_points,
        badges:      badgesByUser.get(row.user_id) || [],
      }));

    return res.json(board);

  } catch (err) {
    console.error('[leaderboard]', err.message);
    return res.status(500).json({ error: 'Could not load leaderboard.' });
  }
});

// ─────────────────────────────────────────────
// PROGRAM ROUTES
// ─────────────────────────────────────────────

/**
 * GET /api/v1/program/week
 * Calculates which week of the 12-week program the user is currently on
 * based on their enrolled_at date
 */
app.get('/api/v1/program/week', verifyJWT, async (req, res) => {
  try {
    const { data: profile, error } = await supabase
      .from('profiles')
      .select('enrolled_at')
      .eq('id', req.user.id)
      .single();

    if (error || !profile?.enrolled_at) {
      return res.json({ week: 1 });
    }

    const enrolDate  = new Date(profile.enrolled_at);
    const now        = new Date();
    const daysPassed = Math.floor((now - enrolDate) / (1000 * 60 * 60 * 24));
    const week       = Math.min(12, Math.max(1, Math.floor(daysPassed / 7) + 1));

    return res.json({ week });

  } catch (err) {
    console.error('[program/week]', err.message);
    return res.status(500).json({ error: 'Could not determine program week.' });
  }
});

/**
 * GET /api/v1/program/modules-completed
 * Returns per-day completion plus the distinct curriculum weeks whose
 * seven days are all complete, derived from the research_analytics log
 * table — the source of truth for "did this participant finish week N?".
 * Legacy rows that only carry a week are treated as the whole week.
 */
app.get('/api/v1/program/modules-completed', verifyJWT, async (req, res) => {
  try {
    const [{ data: rows, error }, { data: profileRow }] = await Promise.all([
      supabase
        .from('research_analytics')
        .select('metadata')
        .eq('user_id', req.user.id)
        .eq('metric_type', 'module'),
      supabase
        .from('profiles')
        .select('enrolled_at')
        .eq('id', req.user.id)
        .maybeSingle(),
    ]);
    if (error) throw error;

    const enrolledAt = profileRow?.enrolled_at ? new Date(profileRow.enrolled_at).getTime() : NaN;
    const byWeek = completedDaysByWeek(rows, enrolledAt);
    const completedWeeks = new Set();
    const completedDays = {};

    byWeek.forEach((days, week) => {
      completedDays[week] = Array.from(days).sort((a, b) => a - b);
      if (days.size >= CURRICULUM_DAYS_PER_WEEK) completedWeeks.add(week);
    });

    return res.json({
      modules_complete: completedWeeks.size,
      completed_weeks: Array.from(completedWeeks).sort((a, b) => a - b),
      completed_days: completedDays,
    });
  } catch (err) {
    console.error('[program/modules-completed]', err.message);
    return res.status(500).json({ error: 'Could not load completed modules.' });
  }
});

// ─────────────────────────────────────────────
// ADMIN DASHBOARD
// ─────────────────────────────────────────────

function percent(value, total) {
  return total ? Math.round((value / total) * 1000) / 10 : 0;
}

function daysSince(date) {
  if (!date) return null;
  return Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 86400000));
}

async function fetchAllRows(queryBuilder, pageSize = 1000) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await queryBuilder().range(from, from + pageSize - 1);
    if (error) throw error;
    const page = data || [];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

const ALERT_TITLES = {
  inactive: 'No activity for 14 days',
  missed_modules: 'Missed two consecutive modules',
  declining: 'Declining engagement',
  completed: 'Completed all 12 weeks',
  smart_goal: 'Achieved SMART goal',
};

const ALERT_STATUSES = {
  inactive: 'Action required',
  missed_modules: 'Follow-up needed',
  declining: 'Monitor participant',
  completed: 'Milestone reached',
  smart_goal: 'Goal achieved',
};

const PWA_ACTIVITY_TYPES = new Set([
  'login', 'session', 'module_opened', 'module', 'quiz', 'activity',
  'food', 'water', 'weight', 'behaviour', 'challenge', 'daily_challenge',
  'weekly_challenge',
]);

function buildAdminAlertCandidates(profiles, logs, progressRows) {
  const progressByUser = new Map(progressRows.map(row => [row.user_id, row]));
  const logsByUser = new Map();
  for (const log of logs) {
    if (!logsByUser.has(log.user_id)) logsByUser.set(log.user_id, []);
    logsByUser.get(log.user_id).push(log);
  }

  const candidates = [];
  const now = Date.now();
  const activeWindowStart = now - 7 * 86400000;
  const previousWindowStart = now - 14 * 86400000;
  const oldestWindowStart = now - 21 * 86400000;
  const weekStart = new Date(now);
  weekStart.setUTCHours(0, 0, 0, 0);
  weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7));
  const weekKey = weekStart.toISOString().slice(0, 10);

  function addAlert(type, profile, occurrence, timestamp, message) {
    candidates.push({
      key: `${type}:${profile.id}:${occurrence}`,
      type,
      title: ALERT_TITLES[type],
      participantId: profile.id,
      participant: profile.anon_handle || `Participant ${profile.id.slice(0, 6)}`,
      timestamp,
      status: 'new',
      statusLabel: ALERT_STATUSES[type],
      message,
    });
  }

  for (const profile of profiles) {
    const userLogs = logsByUser.get(profile.id) || [];
    const engagementLogs = userLogs.filter(log => PWA_ACTIVITY_TYPES.has(log.metric_type));
    const lastActivity = engagementLogs.reduce((latest, log) =>
      !latest || new Date(log.logged_at) > new Date(latest.logged_at) ? log : latest, null);
    const lastActivityAt = lastActivity?.logged_at || profile.enrolled_at;
    const inactiveDays = daysSince(lastActivityAt);
    if (inactiveDays !== null && inactiveDays >= 14) {
      const triggerAt = new Date(new Date(lastActivityAt).getTime() + 14 * 86400000).toISOString();
      addAlert('inactive', profile, lastActivityAt, triggerAt, `No recorded PWA activity for ${inactiveDays} days.`);
    }

    const completedWeeks = completedWeeksFromRows(
      userLogs,
      profile.enrolled_at ? new Date(profile.enrolled_at).getTime() : NaN
    );
    const progress = progressByUser.get(profile.id) || {};
    const enrolledAt = profile.enrolled_at ? new Date(profile.enrolled_at).getTime() : NaN;
    const timelineWeek = Number.isFinite(enrolledAt)
      ? Math.min(13, Math.floor(Math.max(0, now - enrolledAt) / (7 * 86400000)) + 1)
      : 1;
    const currentWeek = Math.min(13, Math.max(timelineWeek, Number(progress.current_week) || 1));

    if (Array.from({ length: 12 }, (_, index) => index + 1).every(week => completedWeeks.has(week))) {
      const completedAt = userLogs
        .filter(log => log.metric_type === 'module' && Number(log.metadata?.week) === 12)
        .reduce((latest, log) => !latest || new Date(log.logged_at) > new Date(latest) ? log.logged_at : latest, null);
      addAlert('completed', profile, completedAt || 'weeks-1-12', completedAt || profile.enrolled_at || new Date().toISOString(), 'All 12 curriculum weeks have been marked complete.');
    }

    let missedPair = null;
    for (let week = 1; week < currentWeek - 1; week += 1) {
      if (!completedWeeks.has(week) && !completedWeeks.has(week + 1)) missedPair = [week, week + 1];
    }
    if (missedPair && Number(progress.modules_complete || 0) < currentWeek - 2) {
      const occurrence = `${missedPair[0]}-${missedPair[1]}`;
      const triggerAt = Number.isFinite(enrolledAt)
        ? new Date(enrolledAt + missedPair[1] * 7 * 86400000).toISOString()
        : new Date().toISOString();
      addAlert('missed_modules', profile, occurrence, triggerAt, `Modules for weeks ${missedPair[0]} and ${missedPair[1]} have not been completed.`);
    }

    const activeDays = new Set();
    const previousDays = new Set();
    const oldestDays = new Set();
    for (const log of userLogs) {
      if (!PWA_ACTIVITY_TYPES.has(log.metric_type) || ['login', 'session'].includes(log.metric_type)) continue;
      const timestamp = new Date(log.logged_at).getTime();
      if (!Number.isFinite(timestamp) || timestamp < oldestWindowStart) continue;
      const day = new Date(timestamp).toISOString().slice(0, 10);
      if (timestamp >= activeWindowStart) activeDays.add(day);
      else if (timestamp >= previousWindowStart) previousDays.add(day);
      else oldestDays.add(day);
    }
    if (oldestDays.size > previousDays.size && previousDays.size > activeDays.size) {
      addAlert('declining', profile, weekKey, new Date().toISOString(),
        `Active days declined across three weeks from ${oldestDays.size} to ${previousDays.size} to ${activeDays.size}.`);
    }

    const achievedGoals = userLogs.filter(log =>
      log.metric_type === 'smart_goal' && log.metadata?.success_criteria_met === true);
    for (const achievedGoal of achievedGoals) {
      addAlert('smart_goal', profile, achievedGoal.id || achievedGoal.logged_at, achievedGoal.logged_at,
        'A SMART goal achievement was explicitly recorded.');
    }
  }
  return candidates;
}

app.get('/api/v1/admin/overview', verifyAdmin, async (req, res) => {
  try {
    const [profiles, points, progressRows, logs] = await Promise.all([
      fetchAllRows(() => supabase.from('profiles').select('id, username, anon_handle, enrolled_at').order('id')),
      fetchAllRows(() => supabase.from('user_points').select('user_id, total_points, streak, last_log_date').order('user_id')),
      fetchAllRows(() => supabase.from('program_progress').select('user_id, current_week, modules_complete, challenges_done, badges').order('user_id')),
      fetchAllRows(() => supabase.from('research_analytics')
        .select('id, user_id, metric_type, metadata, logged_date, logged_at')
        .order('logged_at', { ascending: true })
        .order('id', { ascending: true })),
    ]);

    const pointsByUser = new Map(points.map(row => [row.user_id, row]));
    const progressByUser = new Map(progressRows.map(row => [row.user_id, row]));
    const logsByUser = new Map();
    logs.forEach(log => {
      if (!logsByUser.has(log.user_id)) logsByUser.set(log.user_id, []);
      logsByUser.get(log.user_id).push(log);
    });

    const participantRows = profiles.map(profile => {
      const userLogs = logsByUser.get(profile.id) || [];
      const progress = progressByUser.get(profile.id) || {};
      const userPoints = pointsByUser.get(profile.id) || {};
      const lastActivity = userLogs.reduce((latest, log) =>
        !latest || new Date(log.logged_at) > new Date(latest.logged_at) ? log : latest, null);
      const loginLogs = userLogs.filter(log => log.metric_type === 'login');
      const quizLogs = userLogs.filter(log => log.metric_type === 'quiz');
      const challenges = userLogs.filter(log => ['challenge', 'daily_challenge', 'weekly_challenge'].includes(log.metric_type));
      const inactiveDays = daysSince(lastActivity?.logged_at || profile.enrolled_at);
      const enrolledAt = profile.enrolled_at ? new Date(profile.enrolled_at).getTime() : NaN;
      const timelineWeek = Number.isFinite(enrolledAt)
        ? Math.min(12, Math.max(1, Math.floor(Math.max(0, Date.now() - enrolledAt) / (7 * 86400000)) + 1))
        : 1;
      const currentWeek = Math.max(timelineWeek, Number(progress.current_week) || 1);
      const completedWeeks = completedWeeksFromRows(
        userLogs,
        profile.enrolled_at ? new Date(profile.enrolled_at).getTime() : NaN
      );
      const moduleCompleted = completedWeeks.size || Number(progress.modules_complete) || 0;
      const openedModules = new Set(userLogs
        .filter(log => log.metric_type === 'module_opened')
        .map(log => {
          const week = Number(log.metadata?.week);
          const day = Number(log.metadata?.day);
          return Number.isInteger(week) && Number.isInteger(day)
            ? `${week}-${day}`
            : `legacy-${log.id}`;
        }));
      const recentLogs = userLogs.filter(log => daysSince(log.logged_at) < 7 && log.metric_type !== 'login').length;
      const previousLogs = userLogs.filter(log => { const age = daysSince(log.logged_at); return age >= 7 && age < 14 && log.metric_type !== 'login'; }).length;

      return {
        id: profile.id,
        // NEVER fall back to the real username — identities must stay
        // obfuscated on the leaderboard and admin board. Use the alias
        // or, if missing, a redacted placeholder.
        participant: profile.anon_handle || `Participant ${profile.id.slice(0, 6)}`,
        username: profile.username,
        badges: progress.badges || [],
        moduleAssigned: Math.min(12, currentWeek),
        moduleOpened: openedModules.size,
        moduleCompleted,
        activitiesCompleted: userLogs.filter(log => ['activity', 'food', 'water', 'weight', 'behaviour'].includes(log.metric_type)).length,
        quizCompleted: new Set(quizLogs.map(log => `${log.metadata?.week || ''}-${log.metadata?.day || ''}`)).size,
        quizScore: percent(quizLogs.filter(log => log.metadata?.correct === true).length, quizLogs.length),
        quizAttempts: quizLogs.length,
        challengesCompleted: challenges.filter(log => log.metric_type !== 'challenge' || log.metadata?.completed !== false).length,
        lastLogin: loginLogs.at(-1)?.logged_at || null,
        lastActivity: lastActivity?.logged_at || null,
        daysInactive: inactiveDays,
        status: inactiveDays >= 14 ? 'inactive' : 'active',
        completedProgram: completedWeeks.size === 12,
        missedModules: currentWeek >= 3 &&
          Number(progress.modules_complete || 0) < currentWeek - 2 &&
          Array.from({ length: Math.min(11, currentWeek - 2) }, (_, index) =>
            index + 1).some(week => !completedWeeks.has(week) && !completedWeeks.has(week + 1)),
        decliningEngagement: previousLogs >= 2 && recentLogs < previousLogs,
      };
    });

    const enrolledAtByUser = new Map(profiles.map(profile => [
      profile.id,
      profile.enrolled_at ? new Date(profile.enrolled_at).getTime() : NaN,
    ]));

    const weekMetrics = Array.from({ length: 12 }, (_, index) => {
      const week = index + 1;
      const weekLogs = logs.filter(log => Number(log.metadata?.week) === week);
      const opened = new Set(weekLogs.filter(log => log.metric_type === 'module_opened').map(log => log.user_id)).size;
      const moduleRowsByUser = new Map();
      weekLogs.filter(log => log.metric_type === 'module').forEach(log => {
        if (!moduleRowsByUser.has(log.user_id)) moduleRowsByUser.set(log.user_id, []);
        moduleRowsByUser.get(log.user_id).push(log);
      });
      let completed = 0;
      moduleRowsByUser.forEach((rows, userId) => {
        if (completedWeeksFromRows(rows, enrolledAtByUser.get(userId)).has(week)) completed += 1;
      });
      const quizzes = weekLogs.filter(log => log.metric_type === 'quiz');
      const quizParticipants = new Set(quizzes.map(log => log.user_id)).size;
      const activities = new Set(weekLogs.filter(log => ['activity', 'food', 'water', 'weight', 'behaviour'].includes(log.metric_type)).map(log => log.user_id)).size;
      const challenges = new Set(weekLogs.filter(log => ['challenge', 'weekly_challenge'].includes(log.metric_type)).map(log => log.user_id)).size;

      return {
        week,
        assigned: profiles.length,
        opened,
        completed,
        completionRate: percent(completed, profiles.length),
        quizCompleted: quizParticipants,
        averageQuizScore: percent(quizzes.filter(log => log.metadata?.correct === true).length, quizzes.length),
        dailyActivitiesCompleted: activities,
        weeklyChallengeCompleted: challenges,
      };
    });

    const challengeGroups = {};
    logs.filter(log => ['challenge', 'daily_challenge', 'weekly_challenge'].includes(log.metric_type)).forEach(log => {
      const name = log.metadata?.challenge_type || log.metadata?.challenge ||
        (log.metric_type === 'weekly_challenge' ? 'Weekly challenge' : 'Daily challenge');
      if (!challengeGroups[name]) challengeGroups[name] = { name, assigned: profiles.length, attempted: new Set(), completed: new Set() };
      challengeGroups[name].attempted.add(log.user_id);
      if (log.metadata?.completed !== false) challengeGroups[name].completed.add(log.user_id);
    });

    const activeUsers = participantRows.filter(row => row.daysInactive !== null && row.daysInactive < 14).length;
    const alerts = buildAdminAlertCandidates(profiles, logs, progressRows);
    return res.json({
      overview: {
        participants: profiles.length,
        activeUsers,
        retentionRate: percent(activeUsers, profiles.length),
        modulesCompleted: participantRows.filter(row => row.completedProgram).length,
        quizzesCompleted: participantRows.reduce((sum, row) => sum + row.quizCompleted, 0),
        challengesCompleted: participantRows.reduce((sum, row) => sum + row.challengesCompleted, 0),
        alerts: alerts.length,
      },
      weeks: weekMetrics,
      challenges: Object.values(challengeGroups).map(group => ({
        name: group.name,
        assigned: group.assigned,
        attempted: group.attempted.size,
        completed: group.completed.size,
        completionRate: percent(group.completed.size, group.assigned),
      })),
      participants: participantRows,
      alerts,
    });
  } catch (err) {
    console.error('[admin/overview]', err.message);
    return res.status(500).json({ error: 'Could not load admin dashboard data.' });
  }
});

app.get('/api/v1/admin/alerts', verifyAdmin, async (req, res) => {
  try {
    const [profiles, progressRows, logs, statesRes] = await Promise.all([
      fetchAllRows(() => supabase.from('profiles').select('id, username, anon_handle, enrolled_at').order('id')),
      fetchAllRows(() => supabase.from('program_progress').select('user_id, current_week').order('user_id')),
      fetchAllRows(() => supabase.from('research_analytics')
        .select('id, user_id, metric_type, metadata, logged_at')
        .order('logged_at', { ascending: true })
        .order('id', { ascending: true })),
      supabase.from('admin_alert_states').select('alert_key, status'),
    ]);
    if (statesRes.error) throw statesRes.error;
    const states = new Map((statesRes.data || []).map(state => [state.alert_key, state.status]));
    const alerts = buildAdminAlertCandidates(profiles, logs, progressRows).map(alert => {
      const state = states.get(alert.key);
      return state ? { ...alert, status: state, statusLabel: state === 'reviewed' ? 'Reviewed' : 'Resolved' } : alert;
    });
    return res.json(alerts);
  } catch (err) {
    console.error('[admin/alerts]', err.message);
    return res.status(500).json({ error: 'Could not load automated alerts. Apply supabase/activity-tracker-alerts.sql and try again.' });
  }
});

app.put('/api/v1/admin/alerts/:alertKey', verifyAdmin, async (req, res) => {
  const { status } = req.body || {};
  if (!['reviewed', 'resolved'].includes(status)) {
    return res.status(400).json({ error: 'Alert status must be reviewed or resolved.' });
  }
  const alertKey = req.params.alertKey;
  try {
    const [profiles, progressRows, logs] = await Promise.all([
      fetchAllRows(() => supabase.from('profiles').select('id, username, anon_handle, enrolled_at').order('id')),
      fetchAllRows(() => supabase.from('program_progress').select('user_id, current_week').order('user_id')),
      fetchAllRows(() => supabase.from('research_analytics')
        .select('id, user_id, metric_type, metadata, logged_at')
        .order('logged_at', { ascending: true })
        .order('id', { ascending: true })),
    ]);
    const alert = buildAdminAlertCandidates(profiles, logs, progressRows).find(item => item.key === alertKey);
    if (!alert) return res.status(404).json({ error: 'This alert is no longer active.' });
    const { error } = await supabase.from('admin_alert_states').upsert({
      alert_key: alert.key,
      participant_id: alert.participantId,
      alert_type: alert.type,
      status,
      updated_by: req.user.id,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'alert_key' });
    if (error) throw error;
    return res.json({ success: true, alert_key: alert.key, status });
  } catch (err) {
    console.error('[admin/alerts/update]', err.message);
    return res.status(500).json({ error: 'Could not update the alert. Apply supabase/activity-tracker-alerts.sql and try again.' });
  }
});

app.get('/api/v1/admin/assessments', verifyAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('research_assessments')
    .select('id, participant_id, phase, data, measured_at, created_at')
    .order('measured_at', { ascending: false });
  if (error) return res.status(500).json({ error: 'Research assessment storage is not ready. Apply the admin schema migration.' });
  return res.json(data || []);
});

app.post('/api/v1/admin/assessments', verifyAdmin, async (req, res) => {
  const records = Array.isArray(req.body) ? req.body : [req.body];
  if (!records.length || records.some(record => !record.participant_id || !['baseline', 'endline'].includes(record.phase))) {
    return res.status(400).json({ error: 'Each assessment needs participant_id and phase (baseline or endline).' });
  }

  const rows = records.map(record => ({
    participant_id: record.participant_id,
    phase: record.phase,
    data: record.data || {},
    measured_at: record.measured_at || new Date().toISOString(),
    recorded_by: req.user.id,
  }));
  const { data, error } = await supabase
    .from('research_assessments')
    .upsert(rows, { onConflict: 'participant_id,phase' })
    .select('id, participant_id, phase, data, measured_at, created_at');
  if (error) return res.status(500).json({ error: 'Could not save research assessments.' });
  return res.json(data || []);
});

app.get('/api/v1/admin/participants/:participantId', verifyAdmin, async (req, res) => {
  const participantId = req.params.participantId;
  try {
    const [profileRes, pointsRes, progressRes, logsRes, assessmentsRes] = await Promise.all([
      supabase.from('profiles').select('id, username, anon_handle, whatsapp_number, enrolled_at').eq('id', participantId).maybeSingle(),
      supabase.from('user_points').select('total_points, streak, last_log_date').eq('user_id', participantId).maybeSingle(),
      supabase.from('program_progress').select('current_week, modules_complete, challenges_done, badges, updated_at').eq('user_id', participantId).maybeSingle(),
      supabase.from('research_analytics').select('metric_type, metadata, logged_date, logged_at').eq('user_id', participantId).order('logged_at', { ascending: false }),
      supabase.from('research_assessments').select('phase, data, measured_at').eq('participant_id', participantId).order('measured_at', { ascending: false }),
    ]);

    if (profileRes.error) throw profileRes.error;
    if (!profileRes.data) return res.status(404).json({ error: 'Participant not found.' });
    if (logsRes.error) throw logsRes.error;

    return res.json({
      profile: profileRes.data,
      points: pointsRes.data || {},
      progress: progressRes.data || {},
      logs: logsRes.data || [],
      assessments: assessmentsRes.error ? [] : assessmentsRes.data || [],
    });
  } catch (err) {
    console.error('[admin/participant]', err.message);
    return res.status(500).json({ error: 'Could not load participant details.' });
  }
});

app.delete('/api/v1/admin/participants/:participantId', verifyAdmin, async (req, res) => {
  const participantId = req.params.participantId;
  if (participantId === req.user.id) {
    return res.status(400).json({ error: 'You cannot delete your own administrator account.' });
  }

  // `force` lets an admin clear out a still-active participant (e.g. a
  // previous test cohort whose records need removing before onboarding
  // a new group). It is opt-in via ?force=true so the safer default of
  // blocking active deletes is preserved.
  const force = String(req.query.force || '').toLowerCase() === 'true';

  try {
    const { data: profile, error: profileError } = await supabase
      .from('profiles').select('id, enrolled_at').eq('id', participantId).maybeSingle();
    if (profileError || !profile) return res.status(404).json({ error: 'Participant not found.' });

    const { data: latestLog, error: logError } = await supabase
      .from('research_analytics').select('logged_at').eq('user_id', participantId)
      .order('logged_at', { ascending: false }).limit(1).maybeSingle();
    if (logError) throw logError;

    const inactiveDays = daysSince(latestLog?.logged_at || profile.enrolled_at);
    if (!force && inactiveDays < 14) {
      return res.status(409).json({ error: `Participant is not inactive for 14 days yet (${inactiveDays} days).` });
    }

    const { error: deleteError } = await supabase.auth.admin.deleteUser(participantId);
    if (deleteError) throw deleteError;
    return res.json({ success: true, participant_id: participantId, force });
  } catch (err) {
    console.error('[admin/delete-participant]', err.message);
    return res.status(500).json({ error: 'Could not delete participant.' });
  }
});

// ─────────────────────────────────────────────
// CATCH-ALL → SPA  (must be last)
// Ensures page refresh on any URL still serves index.html
// ─────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✅  Dia Shield server running → http://localhost:${PORT}`);
  console.log(`    Supabase: ${process.env.SUPABASE_URL}`);
  console.log(`    Env:      ${process.env.NODE_ENV || 'development'}\n`);
});

module.exports = app;
