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
const APPT_ID    = params.get('apptId') ?? '';

/**
 * Base URL of the agent service (MockOrchestratorAPI / S11).
 * Prefer an explicit window global injected by the PHP page; fall back to
 * the env default.
 */
const API_URL = (typeof window.__COPILOT_API_URL__ === 'string' && window.__COPILOT_API_URL__)
  ? window.__COPILOT_API_URL__
  : 'http://localhost:3000';

// ─────────────────────────────────────────────────────────────────────────────
// 2. sessionStorage key helpers
//    - TOKEN, HISTORY, LAST_ACTIVE_DATE are session-wide (one chat across
//      patient switches; persisted only for the tab's lifetime).
//    - convKeyFor(patientId) is per-patient because the server-side
//      orchestrator scopes conversation state per (userId, patientId).
//      When the user switches patients we look up that patient's prior
//      conversationId or mint a fresh UUID for them.
// ─────────────────────────────────────────────────────────────────────────────

const TOKEN_KEY            = 'copilot_token';
const HISTORY_KEY          = 'copilot_history';
const LAST_ACTIVE_DATE_KEY = 'copilot_lastActiveDate';

/** @param {string} patientId */
const convKeyFor = (patientId) => `copilot_conv_${patientId || 'NONE'}`;

/**
 * RFC4122 v4 UUID (lightweight; uses crypto.randomUUID() when available).
 * @returns {string}
 */
function uuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback: pseudo-UUID using Math.random.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/**
 * Get (or mint) the conversationId for the supplied patient. Persists in
 * sessionStorage so the agent's ConversationStore can keep stitching
 * messages together across turns.
 * @param {string} patientId
 * @returns {string}
 */
function getOrMintConversationId(patientId) {
  const key = convKeyFor(patientId);
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = uuid();
    sessionStorage.setItem(key, id);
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
 * Discard conversation history if it belongs to a previous calendar day.
 * Per PRD §6 S8 AC6: across-day conversations are discarded.
 */
function maybeExpireHistory() {
  const lastDate = sessionStorage.getItem(LAST_ACTIVE_DATE_KEY);
  if (lastDate && lastDate !== todayIso()) {
    sessionStorage.removeItem(HISTORY_KEY);
    // Sweep all per-patient conversation IDs so we don't carry stale
    // server-side state across days.
    const stale = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('copilot_conv_')) { stale.push(k); }
    }
    for (const k of stale) { sessionStorage.removeItem(k); }
  }
  sessionStorage.setItem(LAST_ACTIVE_DATE_KEY, todayIso());
}

/**
 * Persist a single message to session history.
 * @param {{ role: string, content: string }} msg
 */
function pushHistory(msg) {
  const raw = sessionStorage.getItem(HISTORY_KEY);
  const history = raw ? JSON.parse(raw) : [];
  history.push(msg);
  sessionStorage.setItem(HISTORY_KEY, JSON.stringify(history));
}

/**
 * Load all persisted messages and replay them into the UI.
 */
function replayHistory() {
  const raw = sessionStorage.getItem(HISTORY_KEY);
  if (!raw) { return; }
  const history = JSON.parse(raw);
  for (const msg of history) {
    if (msg.role === 'user') {
      appendUserMessage(msg.content);
    } else if (msg.role === 'assistant') {
      // Replay as a completed assistant bubble (no streaming)
      const bubble = createAssistantBubble();
      bubble.innerHTML = renderMarkdownLike(msg.content);
      activateCitations(bubble);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Token management — PHP session bridge
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return the stored bearer token for the current patient, or null.
 * Prefers a server-injected token (window.__COPILOT_TOKEN__) over
 * sessionStorage so the local-dev path can skip the SMART OAuth dance.
 * @returns {string|null}
 */
function getToken() {
  if (typeof window.__COPILOT_TOKEN__ === 'string' && window.__COPILOT_TOKEN__) {
    return window.__COPILOT_TOKEN__;
  }
  return sessionStorage.getItem(TOKEN_KEY);
}

/**
 * Persist the bearer token in sessionStorage.
 * @param {string} token
 */
function setToken(token) {
  sessionStorage.setItem(TOKEN_KEY, token);
}

/**
 * Clear the token (e.g. on 401 mid-conversation).
 */
function clearToken() {
  sessionStorage.removeItem(TOKEN_KEY);
}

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
 * Initiate the SMART authorization-code flow by calling the PHP launcher.
 * The PHP handler redirects the iframe to the OpenEMR /authorize endpoint.
 */
async function initiateSmartLaunch() {
  setStatus('connecting', 'Authenticating…');

  const launchUrl = new URL('../smart-launch.php', window.location.href);
  launchUrl.searchParams.set('action', 'initiate');
  launchUrl.searchParams.set('pid', PATIENT_ID);
  launchUrl.searchParams.set('iss', ISS_URL);
  launchUrl.searchParams.set('launch', LAUNCH);

  // Redirect the iframe to the PHP launcher which will redirect to /authorize.
  window.location.href = launchUrl.toString();
}

/**
 * Exchange the OAuth code for a token via the PHP launcher callback handler.
 * The PHP handler stores the token server-side and returns it in the JSON body.
 */
async function handleOAuthCallback() {
  setStatus('connecting', 'Completing sign-in…');

  const code  = params.get('code') ?? '';
  const state = params.get('state') ?? '';

  const callbackUrl = new URL('../smart-launch.php', window.location.href);
  callbackUrl.searchParams.set('action', 'callback');
  callbackUrl.searchParams.set('code', code);
  callbackUrl.searchParams.set('state', state);
  callbackUrl.searchParams.set('pid', PATIENT_ID);
  callbackUrl.searchParams.set('iss', ISS_URL);

  try {
    const resp = await fetch(callbackUrl.toString());
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}));
      if (resp.status === 403) {
        showErrorToast('Access denied. You do not have permission to view this patient.');
        setStatus('error', 'Access denied');
        return;
      }
      throw new Error(body.error ?? `Token exchange failed (HTTP ${resp.status})`);
    }
    const data = await resp.json();
    setToken(data.access_token);

    // Clean up the URL (remove code/state so refresh doesn't re-exchange)
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('code');
    cleanUrl.searchParams.delete('state');
    window.history.replaceState({}, '', cleanUrl.toString());

    await onAuthenticated();
  } catch (err) {
    showErrorToast('Sign-in failed. Please reload the panel.');
    setStatus('error', 'Sign-in failed');
    console.error('[copilot] OAuth callback error:', err);
  }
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
  maybeExpireHistory();
  setStatus('online', 'Ready');
  enableInput();
  showGreeting();
  updatePatientHeader();
  replayHistory();

  if (isOAuthCallback()) {
    await handleOAuthCallback();
  }

  // Try briefing only if we have a patient + appointment.
  if (PATIENT_ID && APPT_ID) {
    await fetchBriefing();
  }

  startPatientPoller();
  initPatientPicker();
}

// ─────────────────────────────────────────────────────────────────────────────
// 5b. Patient picker — list + search patients the user can access
// ─────────────────────────────────────────────────────────────────────────────

let pickerLoaded = false;
let pickerSearchTimeout = null;

/**
 * Wire the patient-picker toggle, search box, and list.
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
    if (open && !pickerLoaded) {
      loadPickerPatients('');
      pickerLoaded = true;
    }
    if (open) { search.focus(); }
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
async function loadPickerPatients(q) {
  const list = document.getElementById('patient-picker-list');
  if (!list) { return; }

  const url = new URL(window.location.href);
  // Strip params that would confuse tab.php's action router.
  ['pid', 'iss', 'launch', 'apptId', 'code', 'state'].forEach((k) => url.searchParams.delete(k));
  url.searchParams.set('action', 'list-patients');
  if (q) { url.searchParams.set('q', q); } else { url.searchParams.delete('q'); }

  list.innerHTML = '<li class="copilot-picker__empty">Loading…</li>';
  try {
    const resp = await fetch(url.toString(), { credentials: 'same-origin' });
    if (!resp.ok) { throw new Error(`HTTP ${resp.status}`); }
    const data = await resp.json();
    const patients = Array.isArray(data.patients) ? data.patients : [];
    if (patients.length === 0) {
      list.innerHTML = '<li class="copilot-picker__empty">No patients found.</li>';
      return;
    }
    // Sort: active-conversation patients to top, then alpha by name.
    const active = getActiveConversationPatients();
    const annotated = patients.map((p) => ({
      ...p,
      hasConv: active.has(p.fhirPatientId),
    }));
    annotated.sort((a, b) => {
      if (a.hasConv !== b.hasConv) return a.hasConv ? -1 : 1;
      return (a.name || '').localeCompare(b.name || '');
    });

    list.innerHTML = '';
    let lastWasActive = false;
    for (const p of annotated) {
      // Insert a divider once when transitioning from active → others.
      if (lastWasActive && !p.hasConv) {
        const sep = document.createElement('li');
        sep.className = 'copilot-picker__divider';
        sep.textContent = 'Other patients';
        list.appendChild(sep);
      }
      lastWasActive = p.hasConv;

      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.dataset.fhirId = p.fhirPatientId;
      li.dataset.name   = p.name;
      if (p.fhirPatientId === PATIENT_ID) { li.setAttribute('aria-selected', 'true'); }
      if (p.hasConv) { li.classList.add('copilot-picker__row--has-conv'); }

      const meta = [p.dob, p.sex].filter((s) => s && String(s).length > 0).join(' · ');
      const dot  = p.hasConv ? '<span class="copilot-picker__dot" title="Active conversation">●</span>' : '<span class="copilot-picker__dot copilot-picker__dot--empty"></span>';
      li.innerHTML = `${dot}<span class="copilot-picker__name"></span><span class="picker-meta"></span><span class="copilot-picker__arrow">›</span>`;
      li.querySelector('.copilot-picker__name').textContent = p.name || '(unnamed)';
      li.querySelector('.picker-meta').textContent = meta;
      li.addEventListener('click', () => switchToPatient(p.fhirPatientId, p.name));
      list.appendChild(li);
    }
  } catch (err) {
    list.innerHTML = '<li class="copilot-picker__empty">Patient list unavailable.</li>';
    console.warn('[copilot] patient list error:', err);
  }
}

/**
 * Switch the active patient context to the supplied (fhirId, name).
 * Drops a system note in the chat and closes the picker.
 * @param {string} fhirId
 * @param {string} name
 */
function switchToPatient(fhirId, name) {
  if (fhirId === PATIENT_ID) { return; }
  PATIENT_ID = fhirId;
  PATIENT_NAME = name;
  // Mark this as a user override so the chart poller leaves it alone
  // until OpenEMR's session shows a NEW chart open.
  userPickerOverride = true;
  updatePatientHeader();
  appendSystemNote(`Asking about ${name || fhirId} now`);
  // Close the picker
  const toggle = document.getElementById('patient-picker-toggle');
  const panel  = document.getElementById('patient-picker');
  if (toggle && panel) {
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }
  pickerLoaded = false;
}

/**
 * Return the set of patient IDs that have a saved conversation in this
 * session — used to highlight + re-sort the picker list.
 * @returns {Set<string>}
 */
function getActiveConversationPatients() {
  const out = new Set();
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    if (k && k.startsWith('copilot_conv_') && k !== 'copilot_conv_NONE') {
      out.add(k.slice('copilot_conv_'.length));
    }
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
  // Skip if history has already been replayed (avoid a duplicate greeting).
  const raw = sessionStorage.getItem(HISTORY_KEY);
  if (raw && JSON.parse(raw).length > 0) { return; }
  const bubble = createAssistantBubble();
  bubble.innerHTML = renderMarkdownLike(
    'Hello — I\'m your **Clinical Co-Pilot**.\n\n' +
    'You can ask me anything about a patient on your panel: their problems, ' +
    'medications, recent labs, encounter notes, or whatever else is in their chart. ' +
    'I\'ll cite the FHIR resource ID for every claim I make.\n\n' +
    'Open a patient\'s chart in OpenEMR (or paste a patient name in your message) ' +
    'and I\'ll pick up the context automatically.',
  );
}

/**
 * Update the header label to reflect the currently-selected patient (or
 * "no patient" if none is open).
 */
function updatePatientHeader() {
  const statusText = document.getElementById('status-text');
  if (!statusText) { return; }
  const prefix = userPickerOverride ? 'Manual' : 'Active';
  if (PATIENT_ID && PATIENT_NAME) {
    statusText.textContent = `${prefix}: ${PATIENT_NAME}`;
  } else if (PATIENT_ID) {
    statusText.textContent = `${prefix} (id: ${PATIENT_ID.slice(0, 8)}…)`;
  } else {
    statusText.textContent = 'No patient — pick one or open a chart';
  }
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
  const pollUrl = url.toString();

  setInterval(async () => {
    try {
      const resp = await fetch(pollUrl, { credentials: 'same-origin' });
      if (!resp.ok) { return; }
      const data = await resp.json();
      const newId = String(data.fhirPatientId ?? '');
      const newName = String(data.name ?? '');

      // If the user has manually picked a patient via the picker, only
      // surrender control when OpenEMR's chart shows something NEW (not
      // empty, not what it was at override time).
      if (userPickerOverride) {
        if (newId && newId !== lastChartFhirId && newId !== PATIENT_ID) {
          // User opened a different chart — drop the override.
          userPickerOverride = false;
          PATIENT_ID = newId;
          PATIENT_NAME = newName;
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
  }, 3000);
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

    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token ?? ''}`,
        'X-Site-Id': 'default',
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
    if (Array.isArray(data.citations) && data.citations.length > 0) {
      briefingBody.appendChild(renderCitations(data.citations));
    }
    activateCitations(briefingBody);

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

  const body = {
    message:    userMessage,
    patientId:  PATIENT_ID,
    conversationId,
    ...(APPT_ID && { appointmentId: APPT_ID }),
  };

  // We use fetch + ReadableStream instead of EventSource because POST /chat
  // takes a request body (EventSource only supports GET).
  const controller = new AbortController();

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

    const assistantBubble = createAssistantBubble();
    let accumulated = '';

    await consumeSSEStream(resp, (event) => {
      const data = parseSSEEvent(event);
      if (!data) { return; }

      if (data.type === 'token') {
        // First text chunk → swap from "Thinking…" to "Writing…" so the
        // user knows the answer is composing.
        if (!accumulated) { showTypingIndicator(true, 'Writing the answer…'); }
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
        const answer = data.answer;
        if (answer) {
          accumulated = answer.answer ?? accumulated;
          assistantBubble.innerHTML = renderMarkdownLike(accumulated);
          if (Array.isArray(answer.citations) && answer.citations.length > 0) {
            assistantBubble.appendChild(renderCitations(answer.citations));
          }
          activateCitations(assistantBubble);
          // Store conversationId if returned (not in this mock but future-proof)
          // Server may echo back the conversationId; we mint client-side
          // so this is informational only. Keep the assignment for forward
          // compatibility with future server-side rotation.
          if (answer.conversationId) {
            sessionStorage.setItem(convKeyFor(PATIENT_ID), answer.conversationId);
          }
        }
      } else if (data.type === 'stop') {
        // Normal stop — nothing extra needed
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
    scrollToBottom();
  }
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
// 8. Citation rendering
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a <ul> of citation links for a FinalAnswer.citations array.
 * Clicking a citation opens the OpenEMR resource detail view.
 *
 * @param {Array<{resourceType: string, resourceId: string, claim: string}>} citations
 * @returns {HTMLElement}
 */
function renderCitations(citations) {
  const list = document.createElement('ul');
  list.className = 'copilot-citations';
  list.setAttribute('aria-label', 'Citations');

  for (const c of citations) {
    const item = document.createElement('li');
    item.className = 'copilot-citation';

    const link = document.createElement('a');
    link.className = 'copilot-citation__link';
    link.href = buildResourceUrl(c.resourceType, c.resourceId);
    link.target = '_parent';  // Open in the parent OpenEMR frame
    link.rel = 'noopener';
    link.dataset.resourceType = c.resourceType;
    link.dataset.resourceId   = c.resourceId;
    link.textContent = c.claim ?? `${c.resourceType}/${c.resourceId}`;
    link.title = `View ${c.resourceType}/${c.resourceId} in OpenEMR`;

    item.appendChild(link);
    list.appendChild(item);
  }

  return list;
}

/**
 * Build an OpenEMR resource detail URL for a given FHIR resource type + id.
 * Maps common resource types to OpenEMR's encounter/patient file URLs.
 *
 * @param {string} resourceType
 * @param {string} resourceId
 * @returns {string}
 */
function buildResourceUrl(resourceType, resourceId) {
  // The iframe is sandboxed; links open in _parent (the patient chart frame).
  // URL patterns match OpenEMR's interface/patient_file structure.
  const base = `${window.parent.location.origin}`;

  const map = {
    Condition:        `/interface/patient_file/encounter/encounter_top.php?set_encounter=`,
    Observation:      `/interface/patient_file/encounter/encounter_top.php?set_encounter=`,
    MedicationRequest: `/interface/patient_file/summary/demographics.php`,
    AllergyIntolerance: `/interface/patient_file/summary/demographics.php`,
    Procedure:        `/interface/patient_file/encounter/encounter_top.php?set_encounter=`,
    DiagnosticReport: `/interface/patient_file/encounter/encounter_top.php?set_encounter=`,
    Immunization:     `/interface/patient_file/summary/demographics.php`,
  };

  const path = map[resourceType]
    ?? `/interface/patient_file/summary/demographics.php`;

  // For types that map to encounter detail, append the pid + resource id as a
  // best-effort navigation target.  A full FHIR→OpenEMR id resolution would
  // require a server lookup (out of scope for MVP).
  return `${base}${path}?pid=${encodeURIComponent(PATIENT_ID)}&resourceId=${encodeURIComponent(resourceId)}&resourceType=${encodeURIComponent(resourceType)}`;
}

/**
 * Walk all citation links within an element and set up click tracking.
 * @param {HTMLElement} container
 */
function activateCitations(container) {
  const links = container.querySelectorAll('.copilot-citation__link');
  for (const link of links) {
    link.addEventListener('click', (e) => {
      // Expose for Cypress assertions
      window.__copilotLastCitationClick__ = {
        resourceType: link.dataset.resourceType,
        resourceId:   link.dataset.resourceId,
        href:         link.href,
      };
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. DOM helpers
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
 * Handles: **bold**, *italic*, `code`, citation refs [ref: Resource/id].
 * Does NOT use a full markdown parser to avoid a build step.
 *
 * @param {string} text
 * @returns {string}  Safe HTML string
 */
function renderMarkdownLike(text) {
  // 1. Escape first to prevent injection
  let html = escapeHtml(text);

  // 2. Citation refs: [ref: ResourceType/id] → citation link
  html = html.replace(
    /\[ref:\s*([A-Za-z]+)\/([^\]]+)\]/g,
    (_, rType, rId) =>
      `<a class="copilot-citation__link copilot-inline-ref" `
      + `href="${escapeAttr(buildResourceUrl(rType, rId))}" `
      + `target="_parent" rel="noopener" `
      + `data-resource-type="${escapeAttr(rType)}" `
      + `data-resource-id="${escapeAttr(rId)}" `
      + `title="View ${escapeAttr(rType)}/${escapeAttr(rId)}">`
      + `[${escapeHtml(rType)}/${escapeHtml(rId)}]</a>`
  );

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

/**
 * Escape a string for safe use in an HTML attribute value.
 * @param {string} str
 * @returns {string}
 */
function escapeAttr(str) {
  return str.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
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
// 12. Kick off
// ─────────────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  main().catch((err) => {
    console.error('[copilot] Unhandled error in main():', err);
    showErrorToast('Unexpected error. Please reload the panel.');
    setStatus('error', 'Error');
  });
});
