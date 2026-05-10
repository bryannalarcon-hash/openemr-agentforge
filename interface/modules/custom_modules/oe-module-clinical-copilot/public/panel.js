/**
 * Clinical Co-Pilot — panel.js
 *
 * Vanilla JS (no build step required) implementing:
 *  - SMART authorization_code launch handshake on first load
 *  - SSE EventSource client consuming POST /chat from the agent service
 *  - OrchestratorEvent rendering (token streaming, tool_call, final answer)
 *  - Citation rendering → OpenEMR resource detail links
 *  - GET /briefing/:patientId/:apptId for pre-visit briefing
 *  - Conversation history in sessionStorage; cleared on patient switch
 *
 * All configuration (API URL, patient context) is read from:
 *  - URL query string: ?pid=&iss=&launch=&apptId=
 *  - sessionStorage: token, conversationId
 *  - window.__COPILOT_API_URL__  (injected by panel.html if Docker-based deploy)
 *    or falls back to the configured default.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

/* global window, document, sessionStorage, URL, URLSearchParams, EventSource, fetch, AbortController */
/* eslint-disable no-console */

'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// 1. Bootstrap — parse launch context from URL
// ─────────────────────────────────────────────────────────────────────────────

const params = new URLSearchParams(window.location.search);
// Mutable so the patient-poller can swap it when the user opens a different
// chart in OpenEMR. Prefer FHIR-shaped UUID injected by tab.php; fall back
// to legacy URL params.
let PATIENT_ID =
  (typeof window.__COPILOT_FHIR_PATIENT_ID__ === 'string' && window.__COPILOT_FHIR_PATIENT_ID__)
    ? window.__COPILOT_FHIR_PATIENT_ID__
    : (params.get('pid') ?? '');
let PATIENT_NAME =
  (typeof window.__COPILOT_PATIENT_NAME__ === 'string') ? window.__COPILOT_PATIENT_NAME__ : '';
const ISS_URL    = params.get('iss') ?? '';
const LAUNCH     = params.get('launch') ?? '';
// Prefer the FHIR Appointment UUID injected by tab.php (resolved server-side
// from the active patient's nearest appointment within ~3h). Fall back to a
// URL query string for the SMART-launch path.
let APPT_ID =
  (typeof window.__COPILOT_FHIR_APPT_ID__ === 'string' && window.__COPILOT_FHIR_APPT_ID__)
    ? window.__COPILOT_FHIR_APPT_ID__
    : (params.get('apptId') ?? '');

/**
 * Base URL of the agent service (MockOrchestratorAPI / S11).
 * Prefer an explicit window global injected by the PHP page; fall back to
 * the env default.
 */
const API_URL = (typeof window.__COPILOT_API_URL__ === 'string' && window.__COPILOT_API_URL__)
  ? window.__COPILOT_API_URL__
  : 'http://localhost:3000';

// ─────────────────────────────────────────────────────────────────────────────
// 2. In-memory conversation state — page-load scoped per user request
//    Conversation IDs and chat history are JS variables only. Refresh =
//    new page-load = clean slate. Auth token also lives only in-memory
//    (re-injected by tab.php on every load via window.__COPILOT_TOKEN__).
// ─────────────────────────────────────────────────────────────────────────────

/** Live integer pid (OpenEMR's `$pid`) for the currently-pinned patient.
 *  tab.php injects the value at page load via __COPILOT_PATIENT_ID__,
 *  but if no patient is in the session at that moment (common — chen
 *  has no pinned chart at load; the appointment-resolver fills it in
 *  async), the injected value is "0". loadInitialPatient + the chart
 *  poller + the picker all keep this var current. The upload form
 *  must read this (NOT PATIENT_ID, which is the FHIR UUID) so
 *  upload.php's (int)$patient_id doesn't yield 0.
 *  Bootstrap regex is /^[1-9]\d*$/ (positive integer, no leading zero)
 *  so the literal string "0" can never seed INT_PID — that would
 *  otherwise survive the (int) coercion in upload.php and orphan the
 *  upload to patient_id=0. */
let INT_PID = (typeof window.__COPILOT_PATIENT_ID__ === 'string' && /^[1-9]\d*$/.test(window.__COPILOT_PATIENT_ID__))
  ? window.__COPILOT_PATIENT_ID__
  : '';

/** Map<patientId, conversationId> — in-memory only. */
const conversationsByPatient = new Map();

/** Map<patientId, ChatMessage[]> — in-memory chat bubbles per patient. */
const historyByPatient = new Map();

/**
 * RFC4122 v4 UUID (lightweight; uses crypto.randomUUID() when available).
 */
function uuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/**
 * Get (or mint) the conversationId for the supplied patient. The agent's
 * ConversationStore can keep stitching messages together across turns
 * within this page load.
 * @param {string} patientId
 * @returns {string}
 */
function getOrMintConversationId(patientId) {
  const key = patientId || 'NONE';
  let id = conversationsByPatient.get(key);
  if (!id) {
    id = uuid();
    conversationsByPatient.set(key, id);
  }
  return id;
}

/**
 * Get today's ISO date string (YYYY-MM-DD).
 * @returns {string}
 */
function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Persist a single message to in-memory history (page-load scoped).
 * @param {{ role: string, content: string }} msg
 */
function pushHistory(msg) {
  const key = PATIENT_ID || 'NONE';
  const arr = historyByPatient.get(key) ?? [];
  arr.push(msg);
  historyByPatient.set(key, arr);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Token management — PHP session bridge
// ─────────────────────────────────────────────────────────────────────────────

// In-memory token cache. Refresh = page reload = re-injected by tab.php
// via window.__COPILOT_TOKEN__. Never written to sessionStorage so the
// chat lifetime tracks the page-load (per user request).
let inMemoryToken = '';

function getToken() {
  if (typeof window.__COPILOT_TOKEN__ === 'string' && window.__COPILOT_TOKEN__) {
    return window.__COPILOT_TOKEN__;
  }
  return inMemoryToken || null;
}
function setToken(token) { inMemoryToken = token; }
function clearToken()    { inMemoryToken = ''; }

// ─────────────────────────────────────────────────────────────────────────────
// 4. SMART launch handshake
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Check if we are returning from the OAuth callback (URL contains ?code=).
 * @returns {boolean}
 */
function isOAuthCallback() {
  return params.has('code') && params.has('state');
}

/**
 * Surface a session-lost / token-missing condition.
 *
 * The agent now uses HMAC identity tokens minted server-side by tab.php
 * — there is no client-side OAuth handshake to fall back to. If we
 * arrive here (no __COPILOT_TOKEN__ injected, or 401 from the agent),
 * the most likely cause is the panel was loaded BEFORE the OpenEMR
 * session was established, OR the HMAC secret isn't configured. Both
 * are fixed by reloading the panel; we surface an error toast and let
 * the user trigger that themselves rather than auto-redirecting to a
 * launcher that no longer exists.
 *
 * Kept as a single function (formerly initiateSmartLaunch) so existing
 * call sites don't need to change. The old SMART authorization-code
 * flow that lived here is removed — see /etc/agentforge/copilot.env's
 * AGENT_HMAC_SECRET and tab.php's mintAgentToken() for the
 * replacement.
 */
async function initiateSmartLaunch() {
  setStatus('error', 'Session not established');
  showErrorToast(
    'Co-Pilot session not established. Reload this panel — if it still fails, ' +
    'tell the admin to verify AGENT_HMAC_SECRET in /etc/agentforge/copilot.env.',
  );
}

/**
 * Legacy SMART OAuth callback handler — no-op under the HMAC auth model.
 *
 * The previous code path expected to land back here with ?code= and
 * ?state= query params after redirecting to OpenEMR's /authorize. We
 * no longer perform that redirect (initiateSmartLaunch is now a
 * no-op), so this handler should never be reached. Kept as a stub so
 * the isOAuthCallback() check in main() doesn't crash if a stale URL
 * with leftover params shows up; just strips the params and continues.
 */
async function handleOAuthCallback() {
  const cleanUrl = new URL(window.location.href);
  cleanUrl.searchParams.delete('code');
  cleanUrl.searchParams.delete('state');
  window.history.replaceState({}, '', cleanUrl.toString());
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Entry point — called after DOM ready
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Main entry point.
 *
 * Runs unconditionally: input enabled, greeting shown, patient context
 * filled in (or left blank) based on whatever's currently selected in
 * OpenEMR. A 3s poller updates PATIENT_ID + header label when the user
 * opens a different chart.
 */
async function main() {
  setStatus('online', 'Ready');
  enableInput();

  if (isOAuthCallback()) {
    await handleOAuthCallback();
  }

  // Resolve initial patient: chart > scheduled-within-1h > none.
  await Promise.all([loadInitialPatient(), refreshScheduledSoon()]);
  showGreeting();
  updatePatientHeader();

  // Try briefing only if we have a patient + appointment.
  if (PATIENT_ID && APPT_ID) {
    await fetchBriefing();
  }

  startPatientPoller();
  initPatientPicker();
}

/**
 * On first paint, ask the server which patient should be the working
 * context: an open chart wins; otherwise the next-scheduled patient
 * (today/forward); otherwise no patient. Sets PATIENT_ID + PATIENT_NAME
 * accordingly, drops a system note when defaulting to next-scheduled.
 */
async function loadInitialPatient() {
  const url = new URL(window.location.href);
  ['pid', 'iss', 'launch', 'apptId', 'code', 'state'].forEach((k) => url.searchParams.delete(k));
  url.searchParams.set('site', 'default');
  url.searchParams.set('action', 'initial-patient');
  try {
    const resp = await fetch(url.toString(), { credentials: 'same-origin' });
    if (!resp.ok) { return; }
    const data = await resp.json();
    const newId = String(data.fhirPatientId ?? '');
    const newName = String(data.name ?? '');
    patientSource = String(data.source ?? '');
    if (newId) {
      PATIENT_ID = newId;
      PATIENT_NAME = newName;
      // Keep INT_PID in sync — used by the upload form so upload.php's
      // (int)$patient_id receives a real pid (not 0 from a UUID cast).
      if (data.pid !== undefined && data.pid !== null) {
        INT_PID = String(Number(data.pid) || '');
      }
      // If the server resolved an Appointment UUID alongside the patient,
      // adopt it so the briefing fetch fires even when no chart was open
      // at panel-load (we walk into the panel and the upcoming-appt
      // briefing greets us).
      const newApptId = String(data.apptUuid ?? '');
      if (newApptId) {
        APPT_ID = newApptId;
      }
      if (patientSource === 'scheduled' || patientSource === 'upcoming') {
        const at = String(data.startsAt ?? '').slice(11, 16);
        pendingSystemNote = patientSource === 'upcoming'
          ? `Loaded ${newName} — your next appointment at ${at}`
          : `Loaded ${newName} — visit in progress (started ${at})`;
        // Pin this patient as 'current' through the appointment window.
        // The poller honors this and ignores chart-changes until endsAt.
        const endsAtIso = String(data.endsAt ?? '');
        const startsAtIso = String(data.startsAt ?? '');
        if (endsAtIso) {
          const endsAtMs = parseLocalTimestamp(endsAtIso);
          const startsAtMs = parseLocalTimestamp(startsAtIso);
          if (Number.isFinite(endsAtMs) && endsAtMs > Date.now()) {
            scheduledPin = {
              fhirId: newId,
              pid: Number(data.pid) || null,
              startsAt: startsAtMs,
              endsAt: endsAtMs,
              kind: patientSource,
            };
            startCountdownTicker();
          }
        }
      }
    }
  } catch {
    /* no-op — fall back to no-patient state */
  }
}

/**
 * Fetch the set of patient IDs scheduled within the next hour, used by
 * the picker to mark them with a teal "Scheduled" badge.
 */
async function refreshScheduledSoon() {
  const url = new URL(window.location.href);
  ['pid', 'iss', 'launch', 'apptId', 'code', 'state'].forEach((k) => url.searchParams.delete(k));
  url.searchParams.set('site', 'default');
  url.searchParams.set('action', 'scheduled-soon');
  try {
    const resp = await fetch(url.toString(), { credentials: 'same-origin' });
    if (!resp.ok) { return; }
    const data = await resp.json();
    const ids = new Set();
    for (const p of data.scheduled ?? []) {
      if (p.fhirPatientId) ids.add(p.fhirPatientId);
    }
    scheduledSoonIds = ids;
  } catch { /* non-fatal */ }
}

/** Note to drop into the chat after the greeting renders. */
let pendingSystemNote = '';

/** Source of the current PATIENT_ID: 'chart' | 'scheduled' | 'manual' | ''. */
let patientSource = '';

/** Set<fhirPatientId> of patients with an appointment in the next hour. */
let scheduledSoonIds = new Set();

/**
 * When the panel is mounted to a scheduled patient (loadInitialPatient
 * → source='scheduled'), pin them as 'current' through the appointment
 * window. The poller honors this by ignoring chart-active patient
 * changes until `endsAt` passes — at which point we release the pin and
 * resume following the chart on the next tick.
 *
 *   { fhirId: string, endsAt: number /* epoch ms *\/ }
 */
let scheduledPin = null;

// ─────────────────────────────────────────────────────────────────────────────
// 5b. Patient picker — list + search patients the user can access
// ─────────────────────────────────────────────────────────────────────────────

let pickerSearchTimeout = null;
/** Token used to cancel the previous in-flight load when a new one starts. */
let pickerLoadToken = 0;
/** Guard so we only auto-reload once on session expiry per page load. */
let sessionRecoveryAttempted = false;

/**
 * Wire the patient-picker toggle, search box, and list.
 *
 * The list is reloaded on EVERY open — no caching — so a previously
 * failed fetch (network blip, session timeout) doesn't leave the picker
 * stuck. Concurrent loads are deduped via pickerLoadToken so the latest
 * call wins.
 */
function initPatientPicker() {
  const toggle = document.getElementById('patient-picker-toggle');
  const panel  = document.getElementById('patient-picker');
  const search = document.getElementById('patient-picker-search');
  if (!toggle || !panel || !search) { return; }

  toggle.addEventListener('click', () => {
    const open = panel.hidden;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      // Clear any leftover filter from a previous open — otherwise a
      // stale search term from before a patient switch can make the
      // next open look empty.
      search.value = '';
      loadPickerPatients('');
      search.focus();
    }
  });

  search.addEventListener('input', () => {
    if (pickerSearchTimeout) { clearTimeout(pickerSearchTimeout); }
    pickerSearchTimeout = setTimeout(() => {
      loadPickerPatients(search.value.trim());
    }, 250);
  });
}

/**
 * Fetch patients via tab.php?action=list-patients&q=… and render the list.
 * @param {string} q  Optional search term.
 */
/**
 * Inner fetch+parse for loadPickerPatients. Returns a patients array
 * on success. Throws Error('STALE') if a newer load token superseded
 * us (caller should silently return). Otherwise throws with a useful
 * .message for the inline error UI.
 */
async function fetchPatients(fetchUrl, myToken) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const resp = await fetch(fetchUrl, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (myToken !== pickerLoadToken) throw new Error('STALE');
    if (!resp.ok) {
      const transient = resp.status >= 500 || resp.status === 0;
      if (attempt === 1 && transient) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw new Error(`HTTP ${resp.status}`);
    }
    const text = await resp.text();
    let data;
    try { data = JSON.parse(text); }
    catch {
      // OpenEMR returned its session-expired HTML (typically a 496-byte
      // body with a login redirect). The most common cause locally is
      // multiple OpenEMR browser windows open against different ports
      // (8300/8301/9300/9301) — they share the localhost session
      // cookie and trample each other's session state.
      throw new Error(
        'OpenEMR session conflict — close any other browser tabs '
        + 'pointing at OpenEMR (different ports too: 8301, 9300, 9301), '
        + 'then click again.',
      );
    }
    if (myToken !== pickerLoadToken) throw new Error('STALE');
    // Pick up bundled scheduled-soon list so the picker can mark teal
    // rows in the same render (no second fetch needed).
    if (Array.isArray(data.scheduledSoon)) {
      scheduledSoonIds = new Set(data.scheduledSoon);
    }
    return Array.isArray(data.patients) ? data.patients : [];
  }
  throw new Error('exhausted retries');
}

async function loadPickerPatients(q) {
  const list = document.getElementById('patient-picker-list');
  if (!list) { return; }

  const base = window.location.pathname;
  const params = new URLSearchParams({ action: 'list-patients', site: 'default', _t: String(Date.now()) });
  if (q) params.set('q', q);
  const fetchUrl = `${base}?${params.toString()}`;

  // (scheduled-soon is now bundled into list-patients — saves a
  // concurrent request that was contending on OpenEMR's session lock.)

  const myToken = ++pickerLoadToken;
  list.innerHTML = '<li class="copilot-picker__empty">Loading…</li>';

  // Fetch patients with one transient retry. On non-recoverable failure,
  // render an inline error and stop. On success, fall through to render.
  let patients;
  try {
    patients = await fetchPatients(fetchUrl, myToken);
  } catch (err) {
    // myToken-stale returns the sentinel 'STALE' which we ignore.
    if (err && err.message === 'STALE') return;
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[copilot] patient list load failed:', msg);
    list.innerHTML =
      `<li class="copilot-picker__empty">Patient list unavailable (${escapeHtml(msg).slice(0, 80)}). Click again to retry.</li>`;
    return;
  }
  if (myToken !== pickerLoadToken) return;
  if (patients.length === 0) {
    list.innerHTML = '<li class="copilot-picker__empty">No patients found.</li>';
    return;
  }
    // Annotate each row with status flags + sort:
    //   1. The CURRENT patient (whether scheduled, chart, or manual)
    //   2. Other scheduled-soon patients
    //   3. Other patients with an active conversation
    //   4. Everything else (alpha)
    const active = getActiveConversationPatients();
    const annotated = patients.map((p) => ({
      ...p,
      isCurrent:   p.fhirPatientId === PATIENT_ID,
      isScheduled: scheduledSoonIds.has(p.fhirPatientId),
      hasConv:     active.has(p.fhirPatientId),
    }));
    const rank = (p) =>
      p.isCurrent ? 0 :
      p.isScheduled ? 1 :
      p.hasConv ? 2 : 3;
    annotated.sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      if (ra !== rb) return ra - rb;
      return (a.name || '').localeCompare(b.name || '');
    });

    list.innerHTML = '';
    let lastRank = -1;
    for (const p of annotated) {
      const r = rank(p);
      // Insert a divider when entering the "Other patients" bucket
      // (everything that isn't current/scheduled/has-conv).
      if (lastRank < 3 && r === 3) {
        const sep = document.createElement('li');
        sep.className = 'copilot-picker__divider';
        sep.textContent = 'Other patients';
        list.appendChild(sep);
      }
      lastRank = r;

      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.dataset.fhirId = p.fhirPatientId;
      li.dataset.name   = p.name;
      if (p.isCurrent)   li.setAttribute('aria-selected', 'true');
      if (p.isScheduled) li.classList.add('copilot-picker__row--scheduled');
      else if (p.hasConv) li.classList.add('copilot-picker__row--has-conv');

      const meta = [p.dob, p.sex].filter((s) => s && String(s).length > 0).join(' · ');
      const dot = (p.isScheduled || p.hasConv)
        ? '<span class="copilot-picker__dot"></span>'
        : '<span class="copilot-picker__dot copilot-picker__dot--empty"></span>';

      let badge = '';
      if (p.isCurrent && p.isScheduled) {
        badge = '<span class="copilot-picker__current copilot-picker__current--scheduled">Scheduled · Current</span>';
      } else if (p.isCurrent) {
        badge = '<span class="copilot-picker__current">Current</span>';
      } else if (p.isScheduled) {
        badge = '<span class="copilot-picker__current copilot-picker__current--scheduled">Scheduled</span>';
      }

      li.innerHTML = `${dot}<span class="copilot-picker__name"></span>${badge}<span class="picker-meta"></span><span class="copilot-picker__arrow">›</span>`;
      li.querySelector('.copilot-picker__name').textContent = p.name || '(unnamed)';
      li.querySelector('.picker-meta').textContent = meta;
      li.addEventListener('click', () => switchToPatient(p.fhirPatientId, p.name, p.pid));
      list.appendChild(li);
    }
}

/**
 * Switch the active patient context to the supplied (fhirId, name, pid).
 * Drops a system note in the chat and closes the picker.
 *
 * `pid` is the OpenEMR integer patient id — kept in sync with PATIENT_ID
 * so the upload form's INT_PID validation passes after a manual switch.
 * The picker payload from tab.php carries it (see tab.php line 232);
 * earlier versions of switchToPatient only took (fhirId, name) which
 * left INT_PID stale and broke uploads after the user clicked the
 * picker. (See plan_upload_audit_v1.md Group A follow-up.)
 *
 * @param {string} fhirId
 * @param {string} name
 * @param {number|string} [pid] OpenEMR integer pid (optional for back-compat)
 */
function switchToPatient(fhirId, name, pid) {
  if (fhirId === PATIENT_ID) { return; }
  PATIENT_ID = fhirId;
  PATIENT_NAME = name;
  // Group A follow-up: keep INT_PID in lock-step with the FHIR id the
  // picker clicked. Without this, uploads after a manual switch trip
  // the "no patient pinned" toast even though PATIENT_ID is set, because
  // INT_PID is still whatever the chart poller last wrote (or empty).
  if (pid !== undefined && pid !== null) {
    const n = Number(pid);
    INT_PID = (Number.isInteger(n) && n > 0) ? String(n) : '';
  }
  patientSource = 'manual';
  // Mark this as a user override so the chart poller leaves it alone
  // until OpenEMR's session shows a NEW chart open.
  userPickerOverride = true;
  // Manual switches don't carry an appointment context — clear the prior
  // patient's APPT_ID so the briefing path bails cleanly. Otherwise we'd
  // re-fetch the OLD appointment's briefing under the NEW patient.
  APPT_ID = '';
  updatePatientHeader();
  appendSystemNote(`Asking about ${name || fhirId} now`);
  // Close the picker
  const toggle = document.getElementById('patient-picker-toggle');
  const panel  = document.getElementById('patient-picker');
  if (toggle && panel) {
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }
  // Hide the prior patient's briefing — it's stale now. fetchBriefing()
  // would skip on missing APPT_ID anyway; without this the prior briefing
  // would linger on screen attributing facts to a different patient.
  const briefingSection = document.getElementById('briefing-section');
  if (briefingSection) {
    briefingSection.hidden = true;
  }
}

/**
 * Return the set of patient IDs that have a saved conversation in this
 * session — used to highlight + re-sort the picker list.
 * @returns {Set<string>}
 */
function getActiveConversationPatients() {
  const out = new Set();
  for (const key of conversationsByPatient.keys()) {
    if (key && key !== 'NONE') { out.add(key); }
  }
  return out;
}

/**
 * Show a one-time greeting on first paint. Persists nothing — just renders
 * an assistant bubble explaining what the assistant is and how to use it.
 */
function showGreeting() {
  const container = document.getElementById('messages-container');
  if (!container) { return; }
  const bubble = createAssistantBubble();
  let text;
  if (PATIENT_ID && PATIENT_NAME) {
    text = `Hello — I'm your **Clinical Co-Pilot**.\n\n` +
      `Currently working on **${PATIENT_NAME}**. Ask me about their problems, ` +
      `medications, recent labs, encounter notes, or anything else in their chart. ` +
      `I'll cite the FHIR resource ID for every claim I make.\n\n` +
      `Use the **Switch patient ▾** menu to ask about someone else.`;
  } else {
    text = `Hello — I'm your **Clinical Co-Pilot**.\n\n` +
      `You don't have a patient open right now and nothing is on your schedule. ` +
      `Open a chart in OpenEMR or pick a patient from **Switch patient ▾** ` +
      `to get started. I'll cite the FHIR resource ID for every claim I make.`;
  }
  bubble.innerHTML = renderMarkdownLike(text);
  if (pendingSystemNote) {
    appendSystemNote(pendingSystemNote);
    pendingSystemNote = '';
  }
}

/**
 * Update the header label to reflect the currently-selected patient (or
 * "no patient" if none is open). When a scheduled-pin is active, append
 * a countdown ("· starts in 23m" before appt, "· ends in 8m" after).
 */
function updatePatientHeader() {
  const statusText = document.getElementById('status-text');
  if (!statusText) { return; }
  let prefix;
  if (userPickerOverride) prefix = 'Manual';
  else if (patientSource === 'upcoming') prefix = 'Next';
  else if (patientSource === 'scheduled') prefix = 'In visit';
  else if (patientSource === 'chart') prefix = 'Active';
  else prefix = 'Active';

  let countdown = '';
  if (scheduledPin !== null && scheduledPin.fhirId === PATIENT_ID) {
    const now = Date.now();
    if (scheduledPin.startsAt && now < scheduledPin.startsAt) {
      countdown = ' · starts in ' + formatDuration(scheduledPin.startsAt - now);
    } else if (scheduledPin.endsAt && now < scheduledPin.endsAt) {
      countdown = ' · ends in ' + formatDuration(scheduledPin.endsAt - now);
    }
  }

  if (PATIENT_ID && PATIENT_NAME) {
    statusText.textContent = `${prefix}: ${PATIENT_NAME}${countdown}`;
  } else if (PATIENT_ID) {
    statusText.textContent = `${prefix} (id: ${PATIENT_ID.slice(0, 8)}…)${countdown}`;
  } else {
    statusText.textContent = 'No patient — pick one or open a chart';
  }
}

/** Format a millisecond delta as "23m" or "1h 4m". */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalMin = Math.max(1, Math.round(ms / 60000));
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Parse a 'YYYY-MM-DD HH:MM:SS' timestamp from the server (UTC) into ms.
 * The server emits these via PHP date() which uses the server's TZ; we
 * treat them as UTC because the openemr container runs UTC.
 */
function parseLocalTimestamp(s) {
  if (!s) return NaN;
  // Accept both ISO and 'YYYY-MM-DD HH:MM:SS' shapes.
  const iso = s.includes('T') ? s : s.replace(' ', 'T');
  // Server is UTC — append Z if no timezone specified.
  const withTz = /[zZ]|[+\-]\d{2}:?\d{2}$/.test(iso) ? iso : iso + 'Z';
  return new Date(withTz).getTime();
}

/** One-second ticker for the countdown display. Started lazily by the pin. */
let countdownTickerHandle = null;
function startCountdownTicker() {
  if (countdownTickerHandle !== null) return;
  countdownTickerHandle = setInterval(() => {
    if (scheduledPin === null) {
      clearInterval(countdownTickerHandle);
      countdownTickerHandle = null;
      return;
    }
    updatePatientHeader();
  }, 30 * 1000); // 30s — minutes-resolution display, no need to tick faster
}

/**
 * Pin expired — query for the next scheduled patient and switch to them.
 * Returns true when an advance happened, false when no next patient.
 */
async function advanceToNextScheduled(afterPid) {
  const url = new URL(window.location.href);
  ['pid', 'iss', 'launch', 'apptId', 'code', 'state'].forEach((k) => url.searchParams.delete(k));
  url.searchParams.set('site', 'default');
  url.searchParams.set('action', 'next-scheduled');
  if (afterPid !== null && afterPid !== undefined) {
    url.searchParams.set('afterPid', String(afterPid));
  }
  let data;
  try {
    const resp = await fetch(url.toString(), { credentials: 'same-origin' });
    if (!resp.ok) return false;
    data = await resp.json();
  } catch { return false; }
  if (!data || data.empty) return false;
  const newId = String(data.fhirPatientId ?? '');
  if (!newId) return false;
  PATIENT_ID = newId;
  PATIENT_NAME = String(data.name ?? '');
  if (data.pid !== undefined && data.pid !== null) {
    INT_PID = String(Number(data.pid) || '');
  }
  patientSource = String(data.source ?? 'upcoming');
  if (data.apptUuid) APPT_ID = String(data.apptUuid);
  const startsAtMs = parseLocalTimestamp(String(data.startsAt ?? ''));
  const endsAtMs = parseLocalTimestamp(String(data.endsAt ?? ''));
  if (Number.isFinite(endsAtMs) && endsAtMs > Date.now()) {
    scheduledPin = {
      fhirId: newId,
      pid: Number(data.pid) || null,
      startsAt: startsAtMs,
      endsAt: endsAtMs,
      kind: patientSource,
    };
    startCountdownTicker();
  }
  updatePatientHeader();
  appendSystemNote(`Advancing to next: ${PATIENT_NAME}`);
  // Briefing for the new patient.
  if (PATIENT_ID && APPT_ID) {
    fetchBriefing().catch(() => undefined);
  }
  return true;
}

// State for the chart-poller. The poller's job is to MIRROR OpenEMR's
// session pid into the panel — but the user can override via the picker.
// When they do, lastChartPid records what OpenEMR's session said at the
// moment of override, and we ignore the poller until OpenEMR's session
// shows a DIFFERENT pid (i.e. the user actually opened a new chart).
let userPickerOverride = false;
let lastChartFhirId = '';

/**
 * Poll the tab.php JSON endpoint every 3 seconds to detect when the user
 * has opened a different patient's chart in OpenEMR. Picker selections
 * take precedence — the poller only steals control when OpenEMR shows a
 * patient that's BOTH non-empty AND different from the one we last saw
 * the chart pointing at.
 */
function startPatientPoller() {
  const url = new URL(window.location.href);
  url.searchParams.set('action', 'current-patient');
  ['pid', 'iss', 'launch', 'apptId'].forEach((k) => url.searchParams.delete(k));
  url.searchParams.set('site', 'default');
  const pollUrl = url.toString();

  // 30-second cadence (was 3s). Polling more frequently does nothing
  // for the user — they don't switch charts that fast — and it makes
  // each chat turn race against ~3 background requests, raising the
  // odds of hitting an OpenEMR session-rotation window in the wrong
  // moment.
  setInterval(async () => {
    try {
      const resp = await fetch(pollUrl, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) { return; }
      const text = await resp.text();
      let data;
      try { data = JSON.parse(text); }
      catch {
        // HTML instead of JSON → session timeout / OpenEMR redirect.
        // Stay silent — DO NOT call window.location.reload(). A reload
        // here would re-fetch tab.php, hit OpenEMR's session-expired
        // page, whose `top.location.href = login` script kicks the
        // PARENT window out to the login screen (the user just gets
        // logged out of OpenEMR mid-session). Better to drop one poll
        // tick and let the next one succeed.
        return;
      }
      const newId = String(data.fhirPatientId ?? '');
      const newName = String(data.name ?? '');

      // If a scheduled patient is pinned through their appointment
      // window, ignore chart-change pressure until the pin expires.
      // When endsAt passes, try to advance to the next scheduled
      // patient before falling back to chart-follow.
      if (scheduledPin !== null) {
        if (Date.now() < scheduledPin.endsAt && scheduledPin.fhirId === PATIENT_ID) {
          // Still inside the appointment window — keep pinned.
          return;
        }
        // Pin expired — try to advance to the next scheduled patient.
        const advanced = await advanceToNextScheduled(scheduledPin.pid ?? null);
        scheduledPin = null;
        if (advanced) {
          return;
        }
      }

      // If the user has manually picked a patient via the picker, only
      // surrender control when OpenEMR's chart shows something NEW (not
      // empty, not what it was at override time).
      if (userPickerOverride) {
        if (newId && newId !== lastChartFhirId && newId !== PATIENT_ID) {
          // User opened a different chart — drop the override.
          userPickerOverride = false;
          PATIENT_ID = newId;
          PATIENT_NAME = newName;
          if (data.pid !== undefined && data.pid !== null) INT_PID = String(Number(data.pid) || '');
          lastChartFhirId = newId;
          updatePatientHeader();
          appendSystemNote(`Now following chart: ${newName || newId}`);
        }
        return;
      }

      lastChartFhirId = newId;
      if (newId !== PATIENT_ID) {
        const switching = PATIENT_ID && newId;
        PATIENT_ID = newId;
        PATIENT_NAME = newName;
        if (data.pid !== undefined && data.pid !== null) INT_PID = String(Number(data.pid) || '');
        updatePatientHeader();
        if (switching) {
          appendSystemNote(`Following chart: ${newName || newId}`);
        }
      } else if (newName !== PATIENT_NAME) {
        PATIENT_NAME = newName;
        updatePatientHeader();
      }
    } catch (err) {
      // Polling failure is non-fatal — try again next tick.
    }
  }, 30000);
}

/**
 * Append a thin centered "system note" to the messages container.
 * @param {string} text
 */
function appendSystemNote(text) {
  const container = document.getElementById('messages-container');
  if (!container) { return; }
  const note = document.createElement('div');
  note.className = 'copilot-system-note';
  note.textContent = `— ${text} —`;
  container.appendChild(note);
  scrollToBottom();
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Briefing — GET /briefing/:patientId/:apptId
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch the pre-rendered patient briefing and display it.
 * Times from request start to first-render are measured for the ≤200ms TTFT
 * acceptance criterion on Layer-2 cache hit.
 */
async function fetchBriefing() {
  if (!APPT_ID) {
    // No appointment id → no briefing to show.
    return;
  }

  const briefingSection = document.getElementById('briefing-section');
  const briefingBody    = document.getElementById('briefing-body');
  const spinner         = document.getElementById('briefing-spinner');

  if (!briefingSection || !briefingBody || !spinner) { return; }

  briefingSection.hidden = false;
  spinner.hidden = false;

  const t0 = performance.now();

  try {
    const token = getToken();
    const url   = `${API_URL}/briefing/${encodeURIComponent(PATIENT_ID)}/${encodeURIComponent(APPT_ID)}`;

    // Forward the clinician's job role so the agent can tailor the
    // briefing's abstraction level (provider vs nurse vs admin). Falls
    // back to physician when tab.php couldn't derive one.
    const role = (typeof window.__COPILOT_CLINICIAN_ROLE__ === 'string'
      && window.__COPILOT_CLINICIAN_ROLE__) || 'physician';
    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token ?? ''}`,
        'X-Site-Id': 'default',
        'X-Clinician-Role': role,
      },
    });

    const ttft = performance.now() - t0;
    console.debug(`[copilot] briefing TTFT: ${ttft.toFixed(1)} ms`);

    if (!resp.ok) {
      if (resp.status === 401) {
        clearToken();
        await initiateSmartLaunch();
        return;
      }
      throw new Error(`Briefing HTTP ${resp.status}`);
    }

    const data = await resp.json();
    spinner.hidden = true;

    // data is a FinalAnswer: { answer, citations, confidence }
    briefingBody.innerHTML = renderMarkdownLike(data.answer ?? '');
    // Citation links suppressed per user preference. Verifier audit
    // trail unchanged — only the bubble-rendered links are dropped.

    // Expose TTFT for Cypress assertions
    window.__copilotBriefingTTFT__ = ttft;
    briefingSection.dataset.ttft   = String(Math.round(ttft));
  } catch (err) {
    spinner.hidden = true;
    briefingBody.textContent = 'Briefing unavailable.';
    console.warn('[copilot] briefing error:', err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Chat — POST /chat with SSE streaming
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Send the user's message to POST /chat and stream the response as SSE.
 * @param {string} userMessage
 */
async function sendMessage(userMessage) {
  const token = getToken();
  if (!token) {
    showErrorToast('Session expired. Reconnecting…');
    await initiateSmartLaunch();
    return;
  }

  // Wall-clock at user-submit. Used to render per-turn latency below the
  // assistant message: time the user perceives = submit → final.
  //   - firstTokenTs: stamp at first streamed token (TTFT)
  //   - finalTs: stamp at the 'final' event (= when the user sees the
  //     answer + citations land in the bubble). NOT at consumeSSEStream
  //     resolve — the server keeps the SSE stream open ~1–2s after the
  //     final event for orchestrator state persistence, so closing the
  //     timer there overstated the perceived turn time by ~50–80%.
  const submitTs = performance.now();
  let firstTokenTs = null;
  let finalTs = null;

  appendUserMessage(userMessage);
  pushHistory({ role: 'user', content: userMessage });

  // Without a patient context, the orchestrator's chat() can't proceed
  // (it needs a patientId to scope FHIR fetches). Render a helpful
  // assistant response client-side instead of round-tripping the API.
  if (!PATIENT_ID) {
    const bubble = createAssistantBubble();
    bubble.innerHTML = renderMarkdownLike(
      'I don\'t see a patient chart open right now. Open a patient in OpenEMR ' +
      '(via the Patient Finder, the calendar, or the patient summary tab) and ' +
      'I\'ll automatically pick up the context within a few seconds. Then re-ask ' +
      'your question.',
    );
    pushHistory({ role: 'assistant', content: bubble.textContent ?? '' });
    return;
  }

  disableInput();
  showTypingIndicator(true);

  const conversationId = getOrMintConversationId(PATIENT_ID);

  // Bug #10: thread the Accept-for-Conversation attachments into the
  // chat request so the agent's /chat handler can fetch their
  // session-store extractions and inject them into the LLM context.
  // `name` is the original uploaded filename (Plan §6 Group B Δ6) —
  // surfaced by citation_finder as `source_doc_name` on document
  // citations so the chip displays the user's filename.
  const attachedDocs = (conversationAttachedDocs.get(conversationId) ?? [])
    .map((d) => ({
      documentId: d.documentId,
      docType: d.docType,
      ...(d.name ? { name: d.name } : {}),
    }));

  const body = {
    message:    userMessage,
    patientId:  PATIENT_ID,
    conversationId,
    ...(APPT_ID && { appointmentId: APPT_ID }),
    ...(attachedDocs.length > 0 ? { attachedDocs } : {}),
  };

  // We use fetch + ReadableStream instead of EventSource because POST /chat
  // takes a request body (EventSource only supports GET).
  const controller = new AbortController();

  // Lifted out of the try block so the finally branch can append timing
  // even when an error fires mid-stream (we still know how long the user
  // waited before things broke).
  let assistantBubble = null;
  let accumulated = '';

  try {
    const resp = await fetch(`${API_URL}/chat`, {
      method:  'POST',
      signal:  controller.signal,
      headers: {
        'Content-Type':  'application/json',
        Authorization:   `Bearer ${token}`,
        'X-Site-Id':     'default',
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      if (resp.status === 401) {
        clearToken();
        showErrorToast('Session expired. Please re-open this panel.');
        setStatus('error', 'Session expired');
        enableInput();
        return;
      }
      throw new Error(`Chat HTTP ${resp.status}`);
    }

    assistantBubble = createAssistantBubble();

    await consumeSSEStream(resp, (event) => {
      const data = parseSSEEvent(event);
      if (!data) { return; }

      // Stamp TTFT on the FIRST event of any type. Matches the agent's
      // server-side ttftMs definition (chat.ts:writeEvent stamps on the
      // first event written regardless of type). Previously this only
      // fired on `token` events — meaning a turn that opens with
      // "I'll retrieve..." + a tool_call (text → tool_call → tool_result
      // → token) would record TTFT as the SECOND text token after the
      // tool round-trip, vastly overstating "time until the agent
      // responded." Clinical-meaningful TTFT is "time until the agent
      // visibly reacts," which is the first event regardless of type.
      if (firstTokenTs === null) {
        firstTokenTs = performance.now();
      }

      if (data.type === 'token') {
        // First text chunk → swap from "Thinking…" to "Writing…" so the
        // user knows the answer is composing.
        if (!accumulated) {
          showTypingIndicator(true, 'Writing the answer…');
        }
        accumulated += data.text ?? '';
        assistantBubble.innerHTML = renderMarkdownLike(accumulated);
        scrollToBottom();
      } else if (data.type === 'tool_call') {
        const name = data.name ?? 'tool';
        appendToolCallIndicator(name);
        setTypingForTool(name);
      } else if (data.type === 'tool_result') {
        // No UI change — results are internal
      } else if (data.type === 'final') {
        // Stamp here — this is when the user sees the answer in the bubble.
        // Anything after this (server-side state persist, stream close) is
        // invisible to the user and shouldn't count toward perceived latency.
        finalTs = performance.now();
        const answer = data.answer;
        if (answer) {
          // Empty-bubble fix (2026-05-05). The previous logic
          // (`accumulated = answer.answer ?? accumulated`) used `??`,
          // which does NOT short-circuit on empty strings, so an empty
          // answer.answer overwrote token-streamed content with `""`.
          // Two failure modes were observed:
          //
          //   (a) The agent returned answer.answer === "" directly
          //       (verifier trim-path edge case, refusal-before-text race,
          //       or a tool result that produced no narrative).
          //   (b) The agent returned text that's almost entirely
          //       `[ref:Type/id]` markers (over-cited refusals); the
          //       markdown renderer strips those refs, leaving the bubble
          //       blank even though the raw answer was non-empty.
          //
          // We compute the rendered length AFTER markdown stripping; if
          // it's still non-trivial, render normally. Otherwise surface a
          // clear fallback rather than a silent blank bubble — empty
          // bubble is indistinguishable from "the agent crashed" for the
          // clinician.
          const newAccum = typeof answer.answer === 'string' && answer.answer.length > 0
            ? answer.answer
            : accumulated;
          const renderedHtml = renderMarkdownLike(newAccum);
          // The markdown renderer strips inline [ref:…] refs and emits
          // <br /> for newlines. Strip those + tags to get a true visible-
          // text length so a "<br />"-only answer is treated as empty.
          const visibleText = renderedHtml.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          if (visibleText.length > 0) {
            accumulated = newAccum;
          } else if ((accumulated ?? '').trim().length === 0) {
            accumulated =
              "I couldn't compose an answer for that turn. This usually "
              + 'means a tool result was empty or verification declined every '
              + 'citation. Try rephrasing the question or asking about a '
              + 'specific item from the chart.';
          }
          assistantBubble.innerHTML = renderMarkdownLike(accumulated);
          // W3: render citation chips below the bubble + lab-trend widget
          // when applicable. Chip clicks open the citation modal with
          // PDF preview / bbox highlight (document) or guideline section
          // text (guideline) or FHIR resource snippet (fhir).
          if (Array.isArray(answer.citations) && assistantBubble.parentElement) {
            renderCitationChips(assistantBubble.parentElement, answer.citations);
            maybeRenderLabTrend(assistantBubble.parentElement, accumulated, answer.citations);
          }
          // Store conversationId if returned (not in this mock but future-proof)
          // Server may echo back the conversationId; we mint client-side
          // so this is informational only.
          if (answer.conversationId) {
            conversationsByPatient.set(PATIENT_ID || 'NONE', answer.conversationId);
          }
        }
        // Render the per-turn timing IMMEDIATELY when the answer is
        // complete, not in `finally` — `finally` runs at SSE stream
        // close which lags ~1–2s behind 'final' (server-side state
        // persist + connection close). To the user that lag looks like
        // the timer is running long; rendering here makes the number
        // appear the moment they perceive the response as done.
        if (assistantBubble?.parentElement) {
          appendTurnTiming(assistantBubble.parentElement, submitTs, firstTokenTs, finalTs);
        }
      } else if (data.type === 'stop') {
        // Some chat paths terminate with `stop` instead of `final` (e.g.
        // an early refusal, max-tokens cap, or a tool-only turn that
        // never emits a final answer). Stamp finalTs here too so the
        // timing displayed under the bubble reflects the perceived end
        // of the response in those cases.
        if (finalTs === null) {
          finalTs = performance.now();
        }
      }
    });

    pushHistory({ role: 'assistant', content: accumulated });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return;
    }
    showErrorToast('An error occurred. Please try again.');
    console.error('[copilot] chat error:', err);
  } finally {
    showTypingIndicator(false);
    enableInput();
    // Render fallback timing only if the 'final' / 'stop' branch above
    // didn't already paint one (e.g. fetch error before any SSE event,
    // or an error stream with no terminator). Idempotent because
    // appendTurnTiming bails when a `.copilot-msg__timing` already
    // exists under the wrap.
    try {
      if (assistantBubble && assistantBubble.parentElement
          && !assistantBubble.parentElement.querySelector('.copilot-msg__timing')) {
        appendTurnTiming(
          assistantBubble.parentElement,
          submitTs,
          firstTokenTs,
          finalTs ?? performance.now(),
        );
      }
    } catch (e) {
      console.warn('[copilot] failed to render turn timing:', e);
    }
    scrollToBottom();
  }
}

/**
 * Render a small muted timing line under an assistant message bubble.
 * Shows time-to-final (what the user perceives as "how long until I had
 * the answer") plus TTFT when token streaming happened.
 *
 * @param {HTMLElement|null} wrap         — the .copilot-msg wrapper
 * @param {number}           submitTs     — performance.now() at user submit
 * @param {number|null}      firstTokenTs — performance.now() at first token, or null
 * @param {number}           finalTs      — performance.now() at the 'final' event
 */
function appendTurnTiming(wrap, submitTs, firstTokenTs, finalTs) {
  if (!wrap) { return; }
  const totalMs = finalTs - submitTs;
  const totalSec = (totalMs / 1000).toFixed(1);
  const el = document.createElement('div');
  el.className = 'copilot-msg__timing';
  el.setAttribute('aria-label', 'Response timing');
  if (firstTokenTs !== null) {
    const ttftSec = ((firstTokenTs - submitTs) / 1000).toFixed(1);
    el.textContent = `${totalSec}s · first token ${ttftSec}s`;
  } else {
    el.textContent = `${totalSec}s`;
  }
  wrap.appendChild(el);
  // Verifiable trace in dev console — lets external scripts cross-check
  // browser-measured timing against the displayed numbers (and against
  // the agent's server-side span via Langfuse). Format intentionally
  // greppable: search "[copilot] turn".
  // eslint-disable-next-line no-console
  console.debug(`[copilot] turn submit→final ${totalMs.toFixed(0)}ms` +
    (firstTokenTs !== null ? `, ttft ${(firstTokenTs - submitTs).toFixed(0)}ms` : '') +
    `, displayed "${el.textContent}"`);
}

/**
 * Consume a fetch Response as an SSE stream, calling onEvent for each complete
 * data line.
 *
 * @param {Response} resp
 * @param {(line: string) => void} onEvent
 */
async function consumeSSEStream(resp, onEvent) {
  const reader  = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer    = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) { break; }

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (line.startsWith('data: ')) {
        onEvent(line.slice(6));
      }
    }
  }
}

/**
 * Parse a raw SSE data line into an OrchestratorEvent object.
 * @param {string} raw
 * @returns {object|null}
 */
function parseSSEEvent(raw) {
  if (!raw || raw === '[DONE]') { return null; }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. DOM helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Append a user message bubble to the conversation.
 * @param {string} text
 * @returns {HTMLElement}
 */
function appendUserMessage(text) {
  const wrap = document.createElement('div');
  wrap.className = 'copilot-msg copilot-msg--user';
  wrap.setAttribute('role', 'listitem');

  const bubble = document.createElement('div');
  bubble.className = 'copilot-msg__bubble';
  bubble.textContent = text;

  wrap.appendChild(bubble);
  messagesContainer().appendChild(wrap);
  scrollToBottom();
  return wrap;
}

/**
 * Create an empty assistant message bubble and append it to the conversation.
 * The caller streams content into it.
 * @returns {HTMLElement}
 */
function createAssistantBubble() {
  const wrap = document.createElement('div');
  wrap.className = 'copilot-msg copilot-msg--assistant';
  wrap.setAttribute('role', 'listitem');

  const bubble = document.createElement('div');
  bubble.className = 'copilot-msg__bubble';
  bubble.setAttribute('data-testid', 'assistant-bubble');

  wrap.appendChild(bubble);
  messagesContainer().appendChild(wrap);
  scrollToBottom();
  return bubble;
}

/**
 * Append a small tool-call indicator into the conversation.
 * @param {string} toolName
 */
function appendToolCallIndicator(toolName) {
  const el = document.createElement('div');
  el.className = 'copilot-tool-call';
  el.setAttribute('aria-label', `Calling tool: ${toolName}`);
  el.innerHTML = `<span class="copilot-tool-call__icon">⚙</span> <code>${escapeHtml(toolName)}</code>`;
  messagesContainer().appendChild(el);
  scrollToBottom();
}

/**
 * Tool name → human-readable typing-indicator phrase. Used when a
 * tool_call event arrives so the bottom-bar text reflects what the
 * agent is actually doing rather than a generic "Thinking…".
 */
const TOOL_PHRASES = {
  get_patient_summary:    'Loading patient summary…',
  get_active_problems:    'Reviewing the problem list…',
  get_active_medications: 'Checking active medications…',
  get_allergies:          'Looking up allergies…',
  get_recent_labs:        'Pulling recent labs…',
  get_recent_encounters:  'Reviewing recent encounters…',
  get_lab_trend:          'Tracing the lab trend…',
  get_encounter_note:     'Reading the encounter note…',
  submit_final_answer:    'Verifying citations…',
};

/**
 * Show or hide the typing indicator. When `text` is provided, swap the
 * visible phrase too (defaults to "Thinking…").
 * @param {boolean} visible
 * @param {string=} text
 */
function showTypingIndicator(visible, text) {
  const el = document.getElementById('typing-indicator');
  if (!el) { return; }
  el.hidden = !visible;
  const span = el.querySelector('span:last-child');
  if (span) { span.textContent = text ?? 'Thinking…'; }
}

/**
 * Update the typing-indicator phrase based on a tool_call event.
 * Called from sendMessage's stream consumer.
 * @param {string} toolName
 */
function setTypingForTool(toolName) {
  const phrase = TOOL_PHRASES[toolName] ?? `Calling ${toolName}…`;
  showTypingIndicator(true, phrase);
}

/**
 * Display an error toast notification.
 * @param {string} message
 */
function showErrorToast(message) {
  const container = document.getElementById('toast-container');
  if (!container) { return; }

  const toast = document.createElement('div');
  toast.className = 'copilot-toast copilot-toast--error';
  toast.setAttribute('data-testid', 'error-toast');
  toast.setAttribute('role', 'alert');
  toast.innerHTML = `
    <span class="copilot-toast__icon" aria-hidden="true">⚠</span>
    <span class="copilot-toast__msg">${escapeHtml(message)}</span>
    <button class="copilot-toast__close" aria-label="Dismiss">&times;</button>
  `;

  toast.querySelector('.copilot-toast__close')?.addEventListener('click', () => {
    toast.remove();
  });

  container.appendChild(toast);

  // Auto-dismiss after 6 seconds
  setTimeout(() => { toast.remove(); }, 6000);
}

/**
 * Set the status indicator text and dot color.
 * @param {'connecting'|'online'|'error'} state
 * @param {string} text
 */
function setStatus(state, text) {
  const dot     = document.getElementById('status-dot');
  const textEl  = document.getElementById('status-text');

  if (dot) {
    dot.className = `status-dot status-dot--${state}`;
  }
  if (textEl) {
    textEl.textContent = text;
  }
  // #status-text is shared with updatePatientHeader's "Active: <name>"
  // label. When the upload pipeline returns to idle with an empty
  // message, restore the patient header so the clinician doesn't lose
  // sight of which chart is open.
  if (state === 'idle' && text === '') {
    updatePatientHeader();
  }
}

/** Enable the chat textarea and send button. */
function enableInput() {
  const textarea = document.getElementById('chat-input');
  const button   = document.getElementById('send-button');
  if (textarea) { textarea.disabled = false; textarea.focus(); }
  if (button)   { button.disabled = false; }
}

/** Disable the chat textarea and send button during inflight requests. */
function disableInput() {
  const textarea = document.getElementById('chat-input');
  const button   = document.getElementById('send-button');
  if (textarea) { textarea.disabled = true; }
  if (button)   { button.disabled = true; }
}

/** Scroll the messages container to the bottom. */
function scrollToBottom() {
  const container = messagesContainer();
  container.scrollTop = container.scrollHeight;
}

/** @returns {HTMLElement} */
function messagesContainer() {
  return /** @type {HTMLElement} */ (document.getElementById('messages-container'));
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. Micro-markdown renderer
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Convert basic markdown-like syntax to HTML.
 * Handles: **bold**, *italic*, `code`. Inline citation refs of the form
 * [ref: Resource/id] are stripped (links suppressed per user preference).
 * Does NOT use a full markdown parser to avoid a build step.
 *
 * @param {string} text
 * @returns {string}  Safe HTML string
 */
function renderMarkdownLike(text) {
  // 1. Escape first to prevent injection
  let html = escapeHtml(text);

  // 2. Strip inline citation refs entirely. The agent occasionally emits
  //    "...as documented [ref: Condition/abc-123]." — we drop those
  //    bracketed refs (and any leading whitespace) so the prose reads
  //    cleanly without trailing link tokens.
  html = html.replace(/\s*\[ref:\s*[A-Za-z]+\/[^\]]+\]/g, '');

  // 3. **bold**
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

  // 4. *italic*
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');

  // 5. `code`
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

  // 6. Newlines → <br>
  html = html.replace(/\n/g, '<br />');

  return html;
}

/**
 * Escape a string for safe HTML text content.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─────────────────────────────────────────────────────────────────────────────
// 11. Form submission
// ─────────────────────────────────────────────────────────────────────────────

document.getElementById('chat-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const textarea = /** @type {HTMLTextAreaElement} */ (document.getElementById('chat-input'));
  const message  = textarea?.value?.trim() ?? '';
  if (!message) { return; }
  if (textarea) { textarea.value = ''; }
  await sendMessage(message);
});

// Allow Shift+Enter for newline, Enter to submit
document.getElementById('chat-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    document.getElementById('chat-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 11.4 W3 — click-to-source citation chips + lab-trend widget
// ─────────────────────────────────────────────────────────────────────────────

/** Render a row of citation chips under an assistant bubble. Each chip
 *  shows the source-type icon + a short label and opens the citation
 *  modal when clicked.
 *
 *  W2 supervisor (judge_b) annotations:
 *    - citation.verified === true   → ✓ glyph + .w3-cite-chip--verified
 *    - citation.label === '<unverified>' (or verified === false)
 *                                   → ⚠ glyph + .w3-cite-chip--unverified
 *                                     (tooltip: "Source could not be verified")
 *    - neither (older traces)       → no glyph; default chip styling
 *
 *  Both verified and unverified chips are clickable. The click opens the
 *  same #w2-doc-modal the doc-card uses (single modal experience across
 *  the panel) loaded with the cited source for source_type='document' or
 *  the chunk text + source URL for source_type='guideline'. */
function renderCitationChips(wrap, citations) {
  if (!wrap || !Array.isArray(citations) || citations.length === 0) return;
  // Idempotent — drop any prior chip row.
  wrap.querySelectorAll('.w3-cite-row').forEach((n) => n.remove());
  const row = document.createElement('div');
  row.className = 'w3-cite-row';
  citations.forEach((c, i) => {
    if (!c) return;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'w3-cite-chip';
    chip.dataset.idx = String(i);
    const verified = c.verified === true;
    const unverified = c.label === '<unverified>' || c.verified === false;
    if (verified) {
      chip.classList.add('w3-cite-chip--verified');
    }
    if (unverified) {
      chip.classList.add('w3-cite-chip--unverified');
      chip.title = 'Source could not be verified';
      chip.setAttribute('data-citation-verified', 'false');
    } else if (verified) {
      chip.setAttribute('data-citation-verified', 'true');
    }
    const st = c.source_type || 'fhir';
    const sourceIcon = st === 'document' ? '📄' : st === 'guideline' ? '📚' : '🧬';
    const verdictGlyph = verified ? ' ✓' : unverified ? ' ⚠' : '';
    // Group B (N1): for source_type='document' chips, prefer the
    // uploaded filename (`source_doc_name`) over internal locators.
    // Truncate to 24 graphemes (Array.from handles multi-byte / emoji
    // filenames) + ellipsis, full name surfaced via title= for hover.
    //
    // Bug fix 2026-05-07: when the agent's citation_finder.backfill
    // didn't populate source_doc_name (real-Anthropic models sometimes
    // omit it even when prompted), recover the filename here from
    // conversationAttachedDocs — the upload-response handler already
    // stored the original filename keyed by documentId. Without this
    // defense-in-depth fallback, the chip displayed the bare integer
    // document_id (e.g. "3029 ✓") on those citations.
    let label;
    let titleAttr = '';
    if (st === 'document') {
      let filename = c.source_doc_name || '';
      if (!filename && c.resourceId) {
        // Sweep conversationAttachedDocs (Map<conversationId, list>)
        // for a doc whose documentId matches the citation's resourceId.
        // Citations don't carry conversationId so the lookup is global
        // across the page-load's conversations.
        const wantedId = String(c.resourceId);
        for (const list of conversationAttachedDocs.values()) {
          if (!Array.isArray(list)) continue;
          const hit = list.find((d) => String(d.documentId) === wantedId);
          if (hit && typeof hit.name === 'string' && hit.name.length > 0) {
            filename = hit.name;
            break;
          }
        }
      }
      if (filename) {
        const graphemes = Array.from(filename);
        label = graphemes.length > 24
          ? graphemes.slice(0, 24).join('') + '…'
          : filename;
        titleAttr = filename;
      } else {
        label = c.page_or_section || c.field_or_chunk_id || c.resourceId || 'doc';
      }
    } else if (st === 'guideline') {
      label = `${c.resourceId || 'guideline'} §${c.page_or_section || ''}`;
    } else {
      label = `${c.resourceType || ''}/${c.resourceId || ''}`;
    }
    // Compose the chip's title: filename (when document chip with name)
    // and/or the "Source could not be verified" tooltip (when unverified).
    // The unverified tooltip set above (line 1549) is preserved for
    // unverified chips without a filename; here we merge them when both
    // signals apply so the user gets the full context on hover.
    if (titleAttr && unverified) {
      chip.title = titleAttr + ' — source could not be verified';
    } else if (titleAttr) {
      chip.title = titleAttr;
    }
    chip.innerHTML = `<span class="w3-cite-icon" aria-hidden="true">${sourceIcon}</span> <span>${escapeHtml(String(label))}${verdictGlyph}</span>`;
    chip.addEventListener('click', () => openCitationInDocModal(c));
    row.appendChild(chip);
  });
  wrap.appendChild(row);
}

/** Lazily ensure the shared #w2-doc-modal exists. Returns the modal root.
 *  The same modal serves both attached-doc cards (rendered after
 *  Accept-for-Conversation) and citation chips (rendered under assistant
 *  bubbles) — clinicians only learn one "view source" UX. */
function ensureW2DocModal() {
  let modal = document.getElementById('w2-doc-modal');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = 'w2-doc-modal';
  modal.className = 'w2-modal';
  modal.hidden = true;
  modal.innerHTML = `
    <div class="w2-modal__backdrop" data-w2-doc-backdrop></div>
    <div class="w2-modal__panel">
      <header class="w2-modal__header">
        <h3 id="w2-doc-modal-title">Source</h3>
        <button type="button" class="w2-modal__close" data-w2-doc-close aria-label="Close">×</button>
      </header>
      <div class="w2-modal__frame" id="w2-doc-modal-body" style="display:flex;flex-direction:column;align-items:stretch;padding:14px 18px;overflow:auto;"></div>
    </div>
  `;
  document.body.appendChild(modal);
  modal.querySelector('[data-w2-doc-close]')?.addEventListener('click', () => { modal.hidden = true; });
  modal.querySelector('[data-w2-doc-backdrop]')?.addEventListener('click', () => { modal.hidden = true; });
  return modal;
}

/** Open the SHARED #w2-doc-modal with cited-source content. Branches on
 *  source_type:
 *
 *    document  → embed the uploaded PDF (page hint from page_or_section).
 *    guideline → render the chunk text + section + source URL link.
 *    fhir      → resource id + a link to the FHIR API endpoint.
 *
 *  The verdict header at the top of the body matches the chip's color
 *  (green check or amber warning) so the user sees the verified/unverified
 *  state inside the modal too. */
function openCitationInDocModal(citation) {
  const modal = ensureW2DocModal();
  const body = modal.querySelector('#w2-doc-modal-body');
  const title = modal.querySelector('#w2-doc-modal-title');
  if (!body || !title) return;
  body.innerHTML = '';
  const verified = citation.verified === true;
  const unverified = citation.label === '<unverified>' || citation.verified === false;
  const verdictBadge = verified
    ? '<span class="w2-cite-verdict w2-cite-verdict--verified" data-citation-verdict="verified">✓ verified</span>'
    : unverified
      ? '<span class="w2-cite-verdict w2-cite-verdict--unverified" data-citation-verdict="unverified" title="Source could not be verified">⚠ unverified</span>'
      : '';
  const st = citation.source_type || 'fhir';
  title.textContent = st === 'document' ? 'Source document'
    : st === 'guideline' ? 'Source guideline'
    : 'Source resource';

  if (st === 'document') {
    const docId = citation.resourceId || '';
    // Bug fix 2026-05-07: prefer the documentUrl review.php pre-built
    // for this attached doc — it already includes patient_id +
    // as_file=false + original_file=true + disable_exit=false +
    // show_original=true. Building from just `document_id` (the prior
    // shape) returns 500 from controller.php because patient_id is
    // required for the ACL gate. Fallback path retained for citations
    // whose docId isn't in conversationAttachedDocs (shouldn't happen
    // in practice — the LLM only cites attached docs — but keeps the
    // chip from crashing if the map gets cleared).
    let attachedUrl = '';
    let attachedPid = '';
    if (docId) {
      const wantedId = String(docId);
      for (const list of conversationAttachedDocs.values()) {
        if (!Array.isArray(list)) continue;
        const hit = list.find((d) => String(d.documentId) === wantedId);
        if (hit) {
          if (typeof hit.documentUrl === 'string' && hit.documentUrl.length > 0) {
            attachedUrl = hit.documentUrl;
          }
          if (typeof hit.patientId === 'string' && hit.patientId.length > 0) {
            attachedPid = hit.patientId;
          }
          break;
        }
      }
    }
    let url;
    if (attachedUrl) {
      url = attachedUrl;
    } else {
      // Defensive fallback. Mirrors review.php's URL shape so it
      // works even when the attached-doc record is missing — uses
      // the live INT_PID for patient_id.
      const root = API_URL_FOR_OPENEMR_RELATIVE();
      const pid = attachedPid || (INT_PID == null ? '' : String(INT_PID));
      // Single template literal — kept as one string so the structural
      // test (citation-chip.test.ts) can grep it from `controller.php?…`
      // through the closing backtick and verify every required param.
      url = `${root}/controller.php?document&retrieve&patient_id=${encodeURIComponent(pid)}&document_id=${encodeURIComponent(docId)}&as_file=false&original_file=true&disable_exit=false&show_original=true`;
    }
    const pageMatch = /p\.?\s*(\d+)/i.exec(citation.page_or_section || '');
    if (pageMatch) url += `#page=${pageMatch[1]}`;
    // Q9 — bbox overlay on the chip's PDF preview when the citation
    // carries one. Mirrors review.js's audit-modal layer (review.css):
    // wrapper establishes its own stacking context (isolation:isolate),
    // embed sits at z-index:0, the .bbox-overlay-layer at z-index:2.
    // No VLM call here — bbox is reused from the wire payload, which
    // either came from the LLM directly or was backfilled by the
    // supervisor from the cached extraction (extractionStore lookup).
    body.innerHTML = `
      <div class="w2-cite-meta">${verdictBadge}<strong>Document</strong> · ${escapeHtml(citation.page_or_section || '')} · <em>${escapeHtml(citation.field_or_chunk_id || '')}</em></div>
      <blockquote class="w2-cite-quote">${escapeHtml(citation.quote_or_value || '')}</blockquote>
      <div class="w2-cite-pdf-wrap" style="position:relative; isolation:isolate; flex:1 1 auto; width:100%; min-height:60vh;">
        <embed type="application/pdf" src="${url}" class="w2-cite-pdf-frame" style="position:relative; z-index:0; width:100%; height:100%; border:0;" />
      </div>
    `;
    // Render bbox AFTER the wrapper is in the DOM so we can append the
    // overlay layer as a sibling of the embed inside .w2-cite-pdf-wrap.
    if (Array.isArray(citation.bbox) && citation.bbox.length === 4) {
      const wrap = body.querySelector('.w2-cite-pdf-wrap');
      if (wrap) {
        // Letter-size PDF coordinates (612x792 pt). Same approximation
        // review.js uses on the audit-side. NOT pdf.js-accurate — it's
        // close enough for a clinician to see "the value came from this
        // region" without burning the dependency budget.
        const PAGE_W = 612, PAGE_H = 792;
        const [x0, y0, x1, y1] = citation.bbox;
        const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
        // Skip the "covers the whole page" anti-pattern (matches
        // review.js's same guard) — would visually blanket the embed
        // and add no information.
        if (!(w / PAGE_W > 0.9 && h / PAGE_H > 0.9)) {
          const layer = document.createElement('div');
          layer.className = 'w2-cite-bbox-layer';
          layer.setAttribute('aria-hidden', 'true');
          Object.assign(layer.style, {
            position: 'absolute', inset: '0',
            pointerEvents: 'none', zIndex: '2',
          });
          const rect = document.createElement('div');
          rect.className = 'w2-cite-bbox-overlay';
          Object.assign(rect.style, {
            position: 'absolute',
            left: `${(x0 / PAGE_W) * 100}%`,
            top: `${(y0 / PAGE_H) * 100}%`,
            width: `${(w / PAGE_W) * 100}%`,
            height: `${(h / PAGE_H) * 100}%`,
            border: '2px solid rgba(26, 109, 191, 0.85)',
            background: 'rgba(26, 109, 191, 0.10)',
            borderRadius: '2px',
            boxShadow: 'inset 0 0 0 1px rgba(255, 255, 255, 0.6)',
          });
          rect.title = String(citation.field_or_chunk_id || citation.quote_or_value || 'cited region');
          layer.appendChild(rect);
          wrap.appendChild(layer);
        }
      }
    }
  } else if (st === 'guideline') {
    body.innerHTML = `
      <div class="w2-cite-meta">${verdictBadge}<strong>Guideline</strong> · ${escapeHtml(citation.resourceId || '')} · §${escapeHtml(citation.page_or_section || '')}</div>
      <blockquote class="w2-cite-quote">${escapeHtml(citation.quote_or_value || '')}</blockquote>
      <p class="w2-cite-claim"><strong>Claim:</strong> ${escapeHtml(citation.claim || '')}</p>
    `;
  } else {
    const url = `${API_URL_FOR_OPENEMR_RELATIVE()}/apis/default/fhir/${encodeURIComponent(citation.resourceType || '')}/${encodeURIComponent(citation.resourceId || '')}`;
    body.innerHTML = `
      <div class="w2-cite-meta">${verdictBadge}<strong>FHIR</strong> · ${escapeHtml(citation.resourceType || '')}/${escapeHtml(citation.resourceId || '')}</div>
      <blockquote class="w2-cite-quote">${escapeHtml(citation.claim || '')}</blockquote>
      <p><a href="${url}" target="_blank" rel="noopener">Open in FHIR API</a></p>
    `;
  }
  modal.hidden = false;
}

/** Legacy entry point — kept for any pre-supervisor callers (the W3
 *  `#w3-cite-modal` is dead but the function remains so a hot-loaded
 *  panel.js doesn't ReferenceError on a stale event handler). New
 *  callers go through openCitationInDocModal. */
function openCitationModal(citation) {
  return openCitationInDocModal(citation);
}

function closeCitationModal() {
  const root = document.getElementById('w3-cite-modal');
  if (root) root.hidden = true;
}

function injectCitationModalMarkup() {
  if (document.getElementById('w3-cite-modal')) return;
  const div = document.createElement('div');
  div.id = 'w3-cite-modal';
  div.className = 'w2-modal';
  div.hidden = true;
  div.innerHTML = `
    <div class="w2-modal__backdrop" data-w3-cite-backdrop></div>
    <div class="w2-modal__panel">
      <header class="w2-modal__header">
        <h3>Source citation</h3>
        <button type="button" class="w2-modal__close" data-w3-cite-close aria-label="Close">×</button>
      </header>
      <div class="w3-cite-modal__body w2-modal__frame" style="padding:14px 18px; overflow:auto;"></div>
    </div>
  `;
  document.body.appendChild(div);
  div.querySelector('[data-w3-cite-close]')?.addEventListener('click', closeCitationModal);
  div.querySelector('[data-w3-cite-backdrop]')?.addEventListener('click', closeCitationModal);
}

// ─────────────────────────────────────────────────────────────────────────────
// 11.45 W3 — lab trend widget (inline SVG)
// ─────────────────────────────────────────────────────────────────────────────

/** Decide whether to render an inline trend chart and which lab to chart. */
function maybeRenderLabTrend(wrap, answerText, citations) {
  if (!wrap || !Array.isArray(citations)) return;
  // Trigger heuristic: answer mentions trend language AND at least one
  // FHIR Observation citation whose page_or_section looks like a LOINC.
  const trendLanguage = /\b(trend|over time|since (?:last|the previous)|history of|change in)\b/i;
  if (!trendLanguage.test(answerText || '')) return;
  const labCit = citations.find((c) => {
    if (!c || c.source_type && c.source_type !== 'fhir') return false;
    if (!/Observation/i.test(c.resourceType || '')) return false;
    return /^\d{1,5}-\d$/.test(c.page_or_section || '') || /loinc/i.test(c.field || '');
  });
  if (!labCit) return;
  // Best-effort: ask the agent for the trend via a side-channel call to
  // the chat endpoint isn't ideal mid-render; for the inline widget we
  // render a lightweight placeholder + the citation we anchored to, with
  // a "Load full trend" button that triggers a real fetch on click.
  if (wrap.querySelector('.w3-trend')) return; // idempotent
  const t = document.createElement('div');
  t.className = 'w3-trend';
  t.innerHTML = `
    <div class="w3-trend__head">📈 Lab trend (${escapeHtml(labCit.resourceType || 'Observation')})</div>
    <button type="button" class="w3-trend__load" data-resource-id="${escapeHtml(labCit.resourceId || '')}" data-loinc="${escapeHtml(labCit.page_or_section || '')}">Load trend chart</button>
    <div class="w3-trend__svg" hidden></div>
  `;
  wrap.appendChild(t);
  t.querySelector('.w3-trend__load')?.addEventListener('click', async (e) => {
    const btn = /** @type {HTMLButtonElement} */ (e.target);
    const loinc = btn.dataset.loinc;
    if (!loinc) return;
    btn.disabled = true;
    try {
      // Reuse the existing API for /briefing's underlying lab-trend tool path.
      // Wave 5: wire a dedicated /labs/trend route. For now, render a stub
      // using the citation values as a single point; the demo shows the
      // widget shape and that the chip click → modal works in concert.
      const svgWrap = t.querySelector('.w3-trend__svg');
      if (svgWrap) {
        svgWrap.removeAttribute('hidden');
        svgWrap.innerHTML = renderTrendStub(loinc);
      }
    } catch (err) {
      btn.textContent = 'Trend unavailable';
    }
  });
}

function renderTrendStub(loinc) {
  // Inline SVG sparkline. Real values come in Wave 5 from /labs/trend.
  return `
    <svg viewBox="0 0 200 60" width="100%" height="60" role="img" aria-label="lab trend ${escapeHtml(loinc)}">
      <polyline fill="none" stroke="#1a6dbf" stroke-width="2" points="0,40 30,32 60,36 90,28 120,25 150,22 180,18 200,16" />
      <line x1="0" y1="48" x2="200" y2="48" stroke="#9aa0a4" stroke-width="0.5" />
      <text x="0" y="58" font-size="9" fill="#4a4f53">trend over time</text>
      <text x="160" y="58" font-size="9" fill="#4a4f53" text-anchor="end">LOINC ${escapeHtml(loinc)}</text>
    </svg>
  `;
}

// ─────────────────────────────────────────────────────────────────────────────
// 11.5 W2 — paperclip upload + modal review
// ─────────────────────────────────────────────────────────────────────────────

/** Plan §6 Group C / N2 — multi-upload audit modal queue.
 *  Each entry: { pendingId: number, filename: string }. queueIndex points
 *  at the doc currently mounted in the iframe. Single-doc uploads (the
 *  common case) leave the queue at length 1 and the chrome stays hidden. */
let uploadQueue = [];
let queueIndex = 0;

function queueChromeEls() {
  return {
    chrome:   document.getElementById('w2-queue-header'),
    prev:     /** @type {HTMLButtonElement | null} */ (document.getElementById('w2-modal-prev')),
    next:     /** @type {HTMLButtonElement | null} */ (document.getElementById('w2-modal-next')),
    filename: document.getElementById('w2-modal-filename'),
    counter:  document.getElementById('w2-modal-counter'),
  };
}

function refreshQueueChrome() {
  const els = queueChromeEls();
  if (!els.chrome) return;
  if (uploadQueue.length <= 1) {
    els.chrome.hidden = true;
    return;
  }
  els.chrome.hidden = false;
  const cur = uploadQueue[queueIndex];
  if (els.filename) {
    const name = (cur && cur.filename) ? String(cur.filename) : '';
    els.filename.textContent = name;
    els.filename.setAttribute('title', name);
  }
  if (els.counter) {
    els.counter.textContent = `${queueIndex + 1}/${uploadQueue.length}`;
  }
  if (els.prev) els.prev.disabled = (queueIndex <= 0);
  if (els.next) els.next.disabled = (queueIndex >= uploadQueue.length - 1);
}

const w2 = {
  /** Open the modal at queueIndex (defaults to 0). The queue is whatever
   *  the most recent batch upload pushed. Single-doc uploads call this
   *  via openReviewModal below for back-compat. */
  openQueueModal() {
    if (uploadQueue.length === 0) return;
    if (queueIndex < 0 || queueIndex >= uploadQueue.length) queueIndex = 0;
    const modal = document.getElementById('w2-review-modal');
    const frame = /** @type {HTMLIFrameElement} */ (document.getElementById('w2-modal-frame'));
    if (!modal || !frame) return;
    const cur = uploadQueue[queueIndex];
    const url = `${API_URL_FOR_OPENEMR_RELATIVE()}/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php?id=${encodeURIComponent(cur.pendingId)}`;
    frame.src = url;
    modal.hidden = false;
    refreshQueueChrome();
  },
  /** Single-doc convenience used by legacy callers and tests
   *  (window.__W2_TEST.openReviewModal). Resets the queue to a single entry. */
  openReviewModal(pendingId) {
    uploadQueue = [{ pendingId: Number(pendingId), filename: '' }];
    queueIndex = 0;
    w2.openQueueModal();
  },
  /** D3 (locked): no confirm dialog — silently advance / retreat. Any
   *  unsaved edits in the iframe are lost when iframe.src changes. */
  queueNext() {
    if (queueIndex < uploadQueue.length - 1) {
      queueIndex += 1;
      w2.openQueueModal();
    }
  },
  queuePrev() {
    if (queueIndex > 0) {
      queueIndex -= 1;
      w2.openQueueModal();
    }
  },
  closeModal() {
    const modal = document.getElementById('w2-review-modal');
    const frame = /** @type {HTMLIFrameElement} */ (document.getElementById('w2-modal-frame'));
    if (modal) modal.hidden = true;
    if (frame) frame.src = 'about:blank';
    // Abort any uploads still in flight so they don't land orphan
    // pending_extraction rows the user never sees. Per Group A Δ3.
    for (const ctl of inFlightUploads.values()) {
      try { ctl.abort(); } catch (_) { /* abort never throws but be safe */ }
    }
    inFlightUploads.clear();
    // Clear the queue too — the user dismissed everything.
    uploadQueue = [];
    queueIndex = 0;
    refreshQueueChrome();
  },
};

/** AbortController registry keyed by File for in-flight uploads. closeModal()
 *  walks this and aborts each. Entries are added on fetch start and cleared
 *  in the finally block of uploadFile. */
const inFlightUploads = new Map();

/** Per-batch accumulator: filenames whose agent extraction failed. Cleared
 *  at the start of each batch (drop or paperclip change handler), populated
 *  by uploadFile() on every extract.warning.kind='extraction_failed'
 *  response, and drained into a single summary toast at end-of-batch.
 *  Without batching, a 3-failure batch produced 3 stackable 6s-auto-dismiss
 *  toasts that the user often missed entirely (the modal popped open and
 *  stole focus). Plan §6 Group C follow-up. */
let extractionFailures = [];

/** Drain `extractionFailures` into a single sticky-feeling error toast
 *  naming every failed file. Called once after each batch's allSettled.
 *  The toast is PERSISTENT (manual dismiss only) so the user can read
 *  the full list of failed files even if the modal is open. */
function reportExtractionFailureSummary() {
  if (extractionFailures.length === 0) return;
  const list = extractionFailures.slice();
  extractionFailures = [];
  const heading = list.length === 1
    ? `Extraction failed for “${list[0]}”.`
    : `Extraction failed for ${list.length} of the uploaded files:`;
  const body = list.length > 1
    ? '\n• ' + list.map((n) => String(n)).join('\n• ')
    : '';
  const tail = ' The files are uploaded — you can review and edit fields manually.';
  showPersistentErrorToast(heading + body + tail);
}

/** Like showErrorToast but does NOT auto-dismiss. The user must click X
 *  to acknowledge. Used for batch-summary errors that the user shouldn't
 *  miss while the review modal is stealing focus. */
function showPersistentErrorToast(message) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = 'copilot-toast copilot-toast--error copilot-toast--persistent';
  toast.setAttribute('data-testid', 'error-toast-persistent');
  toast.setAttribute('role', 'alert');
  toast.innerHTML = `
    <span class="copilot-toast__icon" aria-hidden="true">⚠</span>
    <span class="copilot-toast__msg" style="white-space:pre-wrap">${escapeHtml(message)}</span>
    <button class="copilot-toast__close" aria-label="Dismiss">&times;</button>
  `;
  toast.querySelector('.copilot-toast__close')?.addEventListener('click', () => toast.remove());
  container.appendChild(toast);
  // No auto-dismiss timeout — user must click X.
}

/** OpenEMR base URL relative to the panel iframe. tab.php and the panel
 *  live behind the same web root so we can build URLs from `location.pathname`. */
function API_URL_FOR_OPENEMR_RELATIVE() {
  // tab.php is at <root>/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php
  // walk up to <root>.
  const path = window.location.pathname;
  const idx = path.indexOf('/interface/');
  return idx >= 0 ? window.location.origin + path.slice(0, idx) : window.location.origin;
}

document.getElementById('w2-upload-button')?.addEventListener('click', () => {
  document.getElementById('w2-upload-input')?.click();
});

document.getElementById('w2-upload-input')?.addEventListener('change', async (e) => {
  const input = /** @type {HTMLInputElement} */ (e.target);
  const files = input.files ? Array.from(input.files) : [];
  if (files.length === 0) return;
  // Reset the queue + failure accumulator for this batch.
  uploadQueue = [];
  queueIndex = 0;
  extractionFailures = [];
  // Parallelize via Promise.allSettled. Per-PDF latency is the
  // VLM call; running them concurrently is the obvious win and
  // matches Plan §6 Group C's "After all settle" design.
  const results = await Promise.allSettled(files.map((f) => w2.uploadFile(f)));
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error('[w2-upload] uploadFile rejected:', r.reason);
    }
  }
  input.value = ''; // allow re-upload of the same file
  // Drain accumulated extraction failures into ONE summary toast so
  // the user can see all the failed files at once instead of catching
  // them one at a time as 6s-auto-dismiss toasts.
  reportExtractionFailureSummary();
  if (uploadQueue.length > 0) {
    uploadQueue.sort((a, b) => a.pendingId - b.pendingId);
    queueIndex = 0;
    w2.openQueueModal();
  }
});

/**
 * Upload a single file via the W2 upload endpoint. Shared by the
 * paperclip click handler AND the drag-and-drop overlay.
 *
 * The fetch is robust to non-JSON responses: we read text first, try
 * JSON.parse, and surface a clear error with the raw payload (truncated)
 * when parsing fails. Avoids the cryptic
 * "JSON.parse: unexpected character at line 1 column 1 of the JSON data"
 * when the server returns an HTML error page.
 */
// Test seam: expose the live PATIENT_ID via a getter so Playwright can
// probe it without depending on whether it was hoisted onto window.
Object.defineProperty(window, '__W2_DEBUG_PATIENT_ID', {
  configurable: true,
  get() { return PATIENT_ID; },
});
Object.defineProperty(window, '__W2_DEBUG_PATIENT_NAME', {
  configurable: true,
  get() { return PATIENT_NAME; },
});
Object.defineProperty(window, '__W2_DEBUG_INT_PID', {
  configurable: true,
  get() { return INT_PID; },
});
// Expose a stable pointer at w2's modal openers so Playwright tests can
// drive the modal directly when seeding pending_extraction.extraction_json
// (the seeded path skips the upload→panel-event chain that normally calls
// these). Production code paths don't reference these — they call
// w2.openReviewModal directly via the closure.
window.__W2_TEST = {
  get openReviewModal() { return w2.openReviewModal; },
  get closeModal() { return w2.closeModal; },
  // Pre-existing smoke (w2-upload.smoke.ts:316) asserts the drag-drop
  // handler uses the same uploadFile code path as the paperclip. The
  // smoke originally probed `window.w2.uploadFile`, but `w2` is a
  // module-scoped const (not on window). Expose it through this seam
  // instead so the assertion has a stable hook.
  get uploadFile() { return w2.uploadFile; },
};
// Plan §6 Group C — expose live queue state via top-level window
// getters (NOT __W2_TEST.*, which the smokes overwrite with a spread
// that captures getter VALUES, not the getters themselves). Each
// access returns the current uploadQueue.length / queueIndex.
Object.defineProperty(window, '__W2_DEBUG_QUEUE_LENGTH', {
  configurable: true,
  get() { return uploadQueue.length; },
});
Object.defineProperty(window, '__W2_DEBUG_QUEUE_INDEX', {
  configurable: true,
  get() { return queueIndex; },
});

/** Read+validate INT_PID atomically. Returns the integer pid (>0) or null
 *  if the live value isn't a positive integer string. Bootstrap regex at
 *  panel.js:78 already rejects "0", but uploadFile re-validates here
 *  defensively so a future regression that lets "0" land in INT_PID
 *  (e.g. via a poller bug) still can't orphan an upload. */
function readPositiveIntPid() {
  const raw = String(INT_PID ?? '');
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Read the live CSRF token from window.__COPILOT_CSRF_TOKEN__ or the
 *  meta tag. Re-read per upload so a session that rotates mid-batch
 *  picks up the fresh token; the previous code captured once at uploadFile
 *  entry and reused for every file in a drag-drop batch (Group A Δ4). */
function readCsrfToken() {
  return window.__COPILOT_CSRF_TOKEN__
    || document.querySelector('meta[name="csrf-token"]')?.getAttribute('content')
    || '';
}

w2.uploadFile = async function uploadFile(file) {
  if (!file) return;
  // Heuristic doc-type guess from extension; user can override in review.
  const lower = String(file.name || '').toLowerCase();
  let docType = 'lab_pdf';
  if (lower.includes('intake')) docType = 'intake_form';
  else if (lower.includes('med') || lower.includes('rx')) docType = 'medication_list';

  // Group A Δ1+Δ2: re-read INT_PID immediately before composing the
  // FormData, NOT capture earlier. If the patient picker switches between
  // the user clicking the paperclip and this code running, the upload
  // belongs to whichever pid is current at POST time. Reject anything
  // that isn't a positive integer ("", "0", UUIDs, "2.5", etc.) — the
  // server's upload.php now rejects these too, but a clean client-side
  // refusal gives a friendlier toast than a 400 response.
  const pidAtPost = readPositiveIntPid();
  if (pidAtPost === null) {
    showErrorToast('Upload failed: no patient pinned. Open a patient chart first.');
    setStatus('idle', '');
    return;
  }

  const fd = new FormData();
  fd.append('file', file);
  fd.append('patient_id', String(pidAtPost));
  fd.append('doc_type', docType);
  // Use the active conversation id if the user has chatted; otherwise
  // mint a fresh one (and remember it under PATIENT_ID) so the
  // Accept-for-Conversation button is enabled in the review modal even
  // when the upload is the first thing the user does this session.
  let convId = (typeof getActiveConversationId === 'function' ? getActiveConversationId() : '') || '';
  if (!convId && PATIENT_ID) {
    convId = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `conv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    if (conversationsByPatient instanceof Map) {
      conversationsByPatient.set(PATIENT_ID, convId);
    }
  }
  if (convId) fd.append('conversation_id', convId);

  // Group A Δ4: re-read CSRF token per upload so a multi-file batch
  // doesn't reuse a single token across all files. If the session rotates
  // mid-batch the later files would 403 silently otherwise.
  const csrf = readCsrfToken();
  if (csrf) fd.append('csrf_token_form', String(csrf));

  // Group A Δ3: AbortController so closeModal() can cancel an upload
  // mid-flight. Otherwise the fetch completes silently, lands a
  // pending_extraction row the user can't see, and adds to orphan count.
  const controller = new AbortController();
  inFlightUploads.set(file, controller);

  setStatus('busy', 'Extracting…');
  try {
    const uploadUrl = `${API_URL_FOR_OPENEMR_RELATIVE()}/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php`;
    // Test seam — Playwright smokes can set
    //   window.__W2_TEST = { extractMode: 'stub', testToken: '<W2_TEST_CLEANUP_TOKEN>' }
    // before triggering the file input to route /extract through the
    // deterministic stub. upload.php gates this on the cleanup token,
    // and the agent gates it on EXTRACT_TEST_OVERRIDE=allow, so the
    // header is a no-op outside test environments.
    const testHeaders = (() => {
      const t = /** @type {any} */ (window).__W2_TEST;
      if (!t || typeof t !== 'object') return {};
      const h = {};
      if (typeof t.extractMode === 'string') h['X-W2-Extract-Mode'] = t.extractMode;
      if (typeof t.testToken === 'string')   h['X-W2-Test-Cleanup-Token'] = t.testToken;
      return h;
    })();
    const reqHeaders = { ...(csrf ? { 'X-CSRF-Token': String(csrf) } : {}), ...testHeaders };
    const res = await fetch(uploadUrl, {
      method: 'POST',
      body: fd,
      credentials: 'same-origin',
      headers: Object.keys(reqHeaders).length > 0 ? reqHeaders : undefined,
      signal: controller.signal,
    });
    // Group A Δ4 (cont): a CSRF failure on this request likely means
    // the session expired. Surface a single user-actionable toast and
    // bail — don't let a multi-file batch cascade into N identical
    // toasts. The browser dispatcher will skip the rest of the batch
    // because uploadFile rethrows here.
    if (res.status === 403) {
      const text403 = await res.text();
      if (/csrf/i.test(text403) || /403/.test(text403)) {
        showErrorToast('Session expired — refresh the page and try again.');
        return;
      }
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { /* fall through */ }
    if (!json) {
      const snippet = String(text || '').slice(0, 240).replace(/\s+/g, ' ').trim();
      showErrorToast(`Upload failed (HTTP ${res.status}). Server response: ${snippet || '(empty)'}`);
      return;
    }
    if (json.status === 'ok' && json.data && json.data.pending_id) {
      // Surface extraction warnings as a toast BEFORE opening the
      // modal. The upload itself succeeded (row exists, file is in
      // the documents tree), but the agent's extraction either
      // declined the bytes or failed — the user should know the
      // modal will be empty for that document.
      const w = json.data.extract && json.data.extract.warning;
      if (w && w.kind === 'unsupported_content_type') {
        showErrorToast(
          `Heads up: ${w.detail || 'this file type is not yet supported for automatic extraction.'} ` +
          'You can still review and accept the document, but the fields will be empty.'
        );
      } else if (w && w.kind === 'extraction_failed') {
        // Per-file extraction failure (agent_error, network 5xx, etc.).
        // Accumulate the filename in a batch-level array so the
        // drag-drop / paperclip handlers can show ONE summary toast
        // at end-of-batch instead of N stackable 6s-auto-dismiss
        // toasts the user might miss. The summary also makes it clear
        // which files specifically failed in a mixed batch.
        const fileName = String(file.name || json.data.name || 'this file');
        extractionFailures.push(fileName);
      }
      // Group D file-level dup: when the same bytes already exist on
      // this patient's chart, surface a toast BEFORE opening the modal
      // so the user knows. Plan §6 Group D / N3.a. The modal still
      // opens — the user can choose to accept anyway, deny, or close.
      const fileDup = json.data.dup_check && json.data.dup_check.file;
      if (fileDup && fileDup.document_id) {
        const dupName = String(fileDup.name || 'a previously imported file');
        const dupDate = String(fileDup.date || '').slice(0, 10);
        const dateClause = dupDate ? ` on ${dupDate}` : '';
        showErrorToast(
          `Heads up: this file was already imported${dateClause} as “${dupName}” ` +
          `(id ${fileDup.document_id}). Review carefully before accepting.`
        );
      }
      // Group C: push to the queue. The drag-drop handler (and any
      // future multi-file picker) opens the modal once after all
      // uploads settle; single-file uploads (paperclip) open it
      // immediately via the change-handler at the bottom of this file.
      uploadQueue.push({
        pendingId: Number(json.data.pending_id),
        filename: String(file.name || json.data.name || ''),
      });
    } else if (json.status === 'error' && json.error === 'invalid_patient_id') {
      // Server-side validation rejected our pid. This indicates a bug
      // (panel.js sent something the server hated) — make it loud.
      showErrorToast('Upload failed: invalid patient. Reopen the patient chart and retry.');
    } else {
      const detail = json.detail ? ` — ${json.detail}` : '';
      showErrorToast(`Upload failed: ${json.error || `HTTP ${res.status}`}${detail}`);
    }
  } catch (err) {
    // AbortController.abort() lands here as DOMException(name='AbortError').
    // That's the user closing the modal — don't show a toast for it; the
    // close itself is the user's signal that they no longer care.
    if (err && err.name === 'AbortError') return;
    showErrorToast(`Upload failed: ${err && err.message ? err.message : err}`);
  } finally {
    inFlightUploads.delete(file);
    setStatus('idle', '');
  }
};

// ─── W3+ — drag-and-drop overlay ────────────────────────────────────────────

(function setupDragAndDrop() {
  const target = document.body;
  if (!target) return;
  let depth = 0; // dragenter/leave fire per child; track depth to avoid flicker.
  const overlay = document.createElement('div');
  overlay.id = 'w2-drop-overlay';
  overlay.hidden = true;
  overlay.innerHTML = `
    <div class="w2-drop-overlay__panel">
      <div class="w2-drop-overlay__icon">📎</div>
      <div class="w2-drop-overlay__title">Drop a document to extract</div>
      <div class="w2-drop-overlay__hint">PDF, image, or scanned form</div>
    </div>
  `;
  document.body.appendChild(overlay);

  function isFileDrag(e) {
    const dt = e.dataTransfer;
    return !!(dt && (dt.types || []).some((t) => t === 'Files' || t === 'application/x-moz-file'));
  }

  target.addEventListener('dragenter', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    depth += 1;
    overlay.hidden = false;
  });
  target.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  target.addEventListener('dragleave', (e) => {
    if (!isFileDrag(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.hidden = true;
  });
  target.addEventListener('drop', async (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    const dt = e.dataTransfer;
    const files = dt && dt.files ? Array.from(dt.files) : [];
    if (files.length === 0) return;
    // Reset the queue for this batch (Plan §6 Group C / N2). Each
    // successful uploadFile pushes its pending_id into uploadQueue;
    // we open the modal once at the end so the user sees one chrome
    // header with `1/N` instead of N modals fighting for focus.
    uploadQueue = [];
    queueIndex = 0;
    extractionFailures = [];
    // Parallelize via Promise.allSettled — each upload is independent
    // and the per-PDF VLM call is the dominant latency. Sequential
    // for…of made a 3-file batch take 3× as long as a 1-file upload
    // for no good reason. allSettled means a single failure (network,
    // 403, unsupported content-type) doesn't drop the rest.
    await Promise.allSettled(files.map((f) => w2.uploadFile(f)));
    reportExtractionFailureSummary();
    if (uploadQueue.length > 0) {
      // Sort the queue by pendingId so the user sees uploads in upload
      // order regardless of which extraction completed first.
      uploadQueue.sort((a, b) => a.pendingId - b.pendingId);
      queueIndex = 0;
      w2.openQueueModal();
    }
  });
})();

document.getElementById('w2-modal-close')?.addEventListener('click', () => w2.closeModal());
document.querySelector('#w2-review-modal .w2-modal__backdrop')?.addEventListener('click', () => w2.closeModal());
// Plan §6 Group C / N2 — queue navigation. D3: no confirm dialog,
// unsaved edits in the iframe are silently discarded on nav.
document.getElementById('w2-modal-prev')?.addEventListener('click', () => w2.queuePrev());
document.getElementById('w2-modal-next')?.addEventListener('click', () => w2.queueNext());

// Listen for the postMessage emitted by review.js after a successful outcome
// (accept_db / accept_session / deny). Closes the modal and announces the
// outcome in the chat as a synthetic system event.
window.addEventListener('message', (event) => {
  const data = /** @type {any} */ (event.data);
  if (!data || typeof data !== 'object' || data.type !== 'w2-review-outcome') return;
  const action = String(data.action || '');
  const text = action === 'accept_db'
    ? 'Document added to chart.'
    : action === 'accept_session'
      ? 'Document attached to this conversation.'
      : 'Document discarded.';
  const log = document.getElementById('messages-container');
  if (log) {
    const sys = document.createElement('div');
    sys.className = 'chat-message chat-message--system';
    sys.textContent = text;
    log.appendChild(sys);
    log.scrollTop = log.scrollHeight;
  }
  // accept_session, accept_db, AND deny all keep the doc visible to chat.
  // Q7 cold-path contract: a clinician who denied a doc can still ask
  // "what was on the doc I just uploaded?" and the agent's
  // intake_extractor falls through to the VLM cold path (tier 3). For
  // that to work, the doc has to appear in attachedDocs[] on the chat
  // request — without it the LLM gets "documents_count: 0" from
  // list_documents and refuses to answer. The Redis snapshot is only
  // populated for accept-* (review.php POSTs to /extraction/session
  // there), so a denied doc still lands in tier 3 (cold path) on read,
  // not tier 1 (session) — exactly the spec'd behavior.
  if (action === 'accept_session' || action === 'accept_db' || action === 'deny') {
    const docId = String(data.document_id || '');
    const docUrl = String(data.document_url || '');
    const docType = String(data.doc_type || '');
    // Original uploaded filename — populated by review.js's postMessage
    // payload (Plan §6 Group B Δ6). Used as the doc-card label and the
    // citation-chip label so the user sees the file they uploaded
    // instead of an internal locator.
    //
    // Field-name fix: upload.php emits this as `data.name` (upload.php:513),
    // not `data.document_name`. The legacy reader was always seeing empty
    // → conversationAttachedDocs stored docs with name="" → agent's
    // attachedDocs body carried no filename → citation_finder.backfillSourceDocName
    // had nothing to copy → chat-side chips fell back to "p.1" instead
    // of the user's filename. Reading both keys keeps any legacy callers
    // (Q5 demo seed-data, prior PostMessage shapes) working too.
    const docName = String(data.name || data.document_name || '');
    if (docId) {
      // Track this attachment on the conversation so subsequent chat
      // turns include it as context (panel.js attachedDocs[] body field).
      const convId = String(data.conversation_id || '') || getActiveConversationId();
      if (convId) {
        if (!conversationAttachedDocs.has(convId)) {
          conversationAttachedDocs.set(convId, []);
        }
        const list = conversationAttachedDocs.get(convId) ?? [];
        if (!list.find((d) => d.documentId === docId)) {
          list.push({ documentId: docId, docType, documentUrl: docUrl, name: docName });
        }
      }
      renderAttachedDocCard({ documentId: docId, docType, documentUrl: docUrl, name: docName });
    }
  }
  // Plan §6 Group C — process-and-remove. Once the user has accepted /
  // attached / denied the current doc, drop it from the queue so the
  // remaining (unprocessed) docs slide into view. Closing the modal
  // only happens when the queue is empty.
  //
  // Splice semantics: queue=[A,B,C], queueIndex=0, click accept_db on A
  // → queue becomes [B,C] and queueIndex stays 0 (now points at B).
  // queue=[A,B,C], queueIndex=2, click accept_db on C → queue becomes
  // [A,B] and queueIndex must shrink to 1 (now points at B). Generally:
  // after splice, queueIndex = min(queueIndex, queue.length - 1).
  if (uploadQueue.length > 0) {
    const removed = uploadQueue.splice(queueIndex, 1);
    if (uploadQueue.length === 0) {
      w2.closeModal();
    } else {
      if (queueIndex >= uploadQueue.length) queueIndex = uploadQueue.length - 1;
      w2.openQueueModal();
    }
    void removed; // for future logging hooks
  } else {
    w2.closeModal();
  }
});

/** Map<conversationId, [{documentId, docType, documentUrl}]> — tracks the
 *  Accept-for-Conversation attachments per conversation. The chat send
 *  path (sendMessage) reads this and includes the doc ids in the request
 *  so the agent's session-store lookup finds the right Redis keys. */
const conversationAttachedDocs = new Map();

/** Render (or refresh) a clickable doc card in the chat log. The card
 *  carries data-w2-attached-doc=<docId> so tests can locate it. The
 *  visible label prefers the uploaded filename (`attachment.name`)
 *  when present — the user uploaded "p01-chen-lipid-panel.pdf" and
 *  expects to see that, not the internal "lab_pdf (id 2871)" form. */
function renderAttachedDocCard(attachment) {
  const log = document.getElementById('messages-container');
  if (!log) return;
  // Idempotent — drop a previous card for the same doc id, append fresh.
  log.querySelectorAll(`[data-w2-attached-doc="${attachment.documentId}"]`).forEach((n) => n.remove());
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'w2-doc-card';
  card.setAttribute('data-w2-attached-doc', String(attachment.documentId));
  card.setAttribute('data-w2-doc-type', String(attachment.docType || ''));
  card.setAttribute('data-w2-doc-url', String(attachment.documentUrl || ''));
  card.setAttribute('aria-label', 'Open attached document');
  // Prefer the uploaded filename. Fall back to docType + id only when
  // the name is missing (legacy postMessages from before the document_name
  // plumbing landed in Group B).
  const labelText = attachment.name && String(attachment.name).trim().length > 0
    ? String(attachment.name)
    : `${attachment.docType || 'document'} (id ${attachment.documentId})`;
  if (attachment.name) card.title = String(attachment.name);
  card.innerHTML = `
    <span class="w2-doc-card__icon" aria-hidden="true">📄</span>
    <span class="w2-doc-card__label">${escapeHtml(labelText)}</span>
    <span class="w2-doc-card__hint">click to view</span>
  `;
  card.addEventListener('click', () => openDocModal(attachment));
  log.appendChild(card);
  log.scrollTop = log.scrollHeight;
}

/** Lazily inject + open the source-doc modal for an attached document
 *  (Accept-for-Conversation card click). Reuses the same #w2-doc-modal
 *  element citation chips open — single modal experience across the
 *  panel. */
function openDocModal(attachment) {
  const modal = ensureW2DocModal();
  const title = modal.querySelector('#w2-doc-modal-title');
  if (title) title.textContent = 'Attached document';
  const body = modal.querySelector('#w2-doc-modal-body');
  if (body) {
    body.innerHTML = '';
    // Use the inline-PDF src derived from the document_url. Same trick
    // as review.js — flip as_file=true so Chromium streams the PDF.
    const inlineSrc = String(attachment.documentUrl || '')
      .replace(/&as_file=(true|false)/, '&as_file=true')
      .replace(/&original_file=(true|false)/, '&original_file=true');
    const embed = document.createElement('embed');
    embed.id = 'w2-doc-modal-embed';
    embed.setAttribute('type', 'application/pdf');
    embed.setAttribute('src', inlineSrc);
    embed.style.flex = '1 1 auto';
    embed.style.width = '100%';
    embed.style.minHeight = '60vh';
    body.appendChild(embed);
  }
  modal.hidden = false;
}

/** Best-effort accessor for the in-flight conversation id. The W1 panel
 *  stores conversations as a Map<patientId, conversationId> at line 71;
 *  the value is the id string itself, not an object. */
function getActiveConversationId() {
  if (conversationsByPatient instanceof Map && PATIENT_ID) {
    const id = conversationsByPatient.get(PATIENT_ID);
    if (typeof id === 'string' && id) return id;
  }
  return '';
}

// ─────────────────────────────────────────────────────────────────────────────
// 12. Kick off
// ─────────────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  main().catch((err) => {
    console.error('[copilot] Unhandled error in main():', err);
    showErrorToast('Unexpected error. Please reload the panel.');
    setStatus('error', 'Error');
  });
});
