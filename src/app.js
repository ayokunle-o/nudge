import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Preferences } from '@capacitor/preferences';
import { App } from '@capacitor/app';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Mp3Encoder } from '@breezystack/lamejs';
import { KeepAwake } from '@capacitor-community/keep-awake';
import { CapacitorCalendar } from '@ebarooni/capacitor-calendar';

const isNative = Capacitor.isNativePlatform();
const $ = (s) => document.querySelector(s);

/* ---------------- State ---------------- */
const DEFAULTS = { key: '', times: ['08:00', '13:00', '20:30'], theme: 'system' };
let settings = { ...DEFAULTS };
let items = [];
let lastDeleted = null;

async function load() {
  const s = await Preferences.get({ key: 'settings' });
  const i = await Preferences.get({ key: 'items' });
  try { if (s.value) settings = { ...DEFAULTS, ...JSON.parse(s.value) }; } catch {}
  try { if (i.value) items = JSON.parse(i.value); } catch {}
}
const saveItems = () => Preferences.set({ key: 'items', value: JSON.stringify(items) });
const saveSettings = () => Preferences.set({ key: 'settings', value: JSON.stringify(settings) });

/* ---------------- Dates ---------------- */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => ymd(new Date());
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
function tzOffset() {
  const m = -new Date().getTimezoneOffset();
  return `${m >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(m) / 60))}:${pad(Math.abs(m) % 60)}`;
}
function localIso(d) {
  return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00${tzOffset()}`;
}
function niceDay(str) {
  const t = todayStr();
  if (str === t) return 'Today';
  if (str === ymd(addDays(new Date(), 1))) return 'Tomorrow';
  const [y, m, d] = str.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}
const niceTime = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/* ---------------- Gemini ---------------- */
const SCHEMA = {
  type: 'OBJECT',
  properties: {
    transcript: { type: 'STRING' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          existing_id: { type: 'STRING', nullable: true },
          update: { type: 'STRING', nullable: true },
          status: { type: 'STRING', enum: ['open', 'done'] },
          text: { type: 'STRING' },
          kind: { type: 'STRING', enum: ['follow-up', 'to-do', 'keep in mind'] },
          person: { type: 'STRING', nullable: true },
          context: { type: 'STRING', nullable: true },
          start_date: { type: 'STRING' },
          remind_at: { type: 'STRING', nullable: true },
          event_at: { type: 'STRING', nullable: true },
        },
        required: ['text', 'kind', 'start_date', 'status'],
      },
    },
  },
  required: ['transcript', 'items'],
};

// What Gemini sees of the current list, so new recordings can update old items.
function knownItems() {
  const cutoff = ymd(addDays(new Date(), -21));
  const pool = items.filter((i) => !i.done || (i.doneAt || '').slice(0, 10) >= cutoff).slice(0, 80);
  if (!pool.length) return 'None yet.';
  return pool.map((i) => {
    const hist = (i.history || []).slice(-3).map((h) => `${h.at.slice(0, 10)}: ${h.note}`).join(' | ');
    return `- id=${i.id} [${i.done ? 'done' : 'open'}, ${i.kind}${i.person ? `, about ${i.person}` : ''}, created ${i.createdAt.slice(0, 10)}] ${i.text}` +
      (i.context ? ` (detail: ${i.context})` : '') + (hist ? ` (updates: ${hist})` : '');
  }).join('\n');
}

function prompt(isAudio) {
  const now = new Date();
  return `You turn a ${isAudio ? 'voice memo' : 'quick note'} into reminder items for the person speaking, and keep his existing items up to date.
Right now it is ${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${pad(now.getHours())}:${pad(now.getMinutes())} local time (UTC${tzOffset()}). Today's date is ${todayStr()}.

He usually records this right after a conversation (often with his wife) or when something crosses his mind. He wants to remember to follow up, show he was listening, and not drop things. Stories develop over days, so he will often give updates on things he mentioned before.

His current items:
${knownItems()}
${calendarContext()}
For every distinct thing in what he says, return one entry:
- existing_id: if it is news about, or a continuation of, one of his current items (same person and same topic, even if worded differently, e.g. "the interview" / "her job thing"), the id of that item. Otherwise null. Never create a new entry for something that matches an existing item.
- update: when existing_id is set, one short line saying what's new, in his terms (e.g. "Interview went well, she's waiting to hear back by Friday"). Otherwise null.
- status: "done" only if the matter is fully resolved and there is nothing left to follow up on; otherwise "open".
- text: the next thing to remember or do, short and actionable, written as a note to himself, under 90 characters. For an update, rewrite it to the new next step (e.g. "Ask if she's heard back about the job"). Keep names and nicknames exactly as he said them.
- kind: "follow-up" (check in with or ask someone about something), "to-do" (something to do), or "keep in mind" (a fact or detail to remember, e.g. a preference or date).
- person: who it is about, as he referred to them, or null. For an update, keep the existing item's person unless he says otherwise.
- context: one short line of the most useful current detail (time, place, why it matters), or null.
- start_date: YYYY-MM-DD for when the next nudges should begin. Default today. If the next step only makes sense after an event or a date he mentions, use that date. Resolve "tomorrow", "next week", "on Friday" to a date.
- remind_at: full ISO 8601 local datetime with offset (e.g. ${localIso(addDays(now, 1)).slice(0, 11)}09:00:00${tzOffset()}) ONLY if he gave or clearly implied a specific time ("at 3pm", "after her 10am interview" -> shortly after 10am, "tomorrow morning" -> 09:00, "after my 2pm call" -> use his calendar). Otherwise null.
- event_at: ONLY for something of his own that happens at a set time (his interview, meeting, appointment, call, class), the ISO 8601 local datetime it starts, with offset. This goes on his calendar. Null for follow-ups about other people's events, tasks without a fixed time, and anything already on his calendar.

Ignore filler and repetition. Do not invent items or updates. Leave untouched any existing item he does not mention. If nothing is worth saving, return an empty items list.
Also return "transcript": a clean, lightly punctuated transcript of what he said.`;
}

async function callGemini(parts, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.key.trim() },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA, temperature: 0.2 },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    const err = new Error(msg); err.status = res.status; throw err;
  }
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return JSON.parse(text);
}

// Never wait forever: if Gemini hasn't answered in time, give up so the user can retry.
function withTimeout(promise, ms, msg) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(msg), { timeout: true })), ms); })])
    .finally(() => clearTimeout(t));
}

const MODELS = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'];
let workingModel = MODELS[0];

async function understand(parts, ms = 120000) {
  if (!settings.key.trim()) throw new Error('Add your Gemini API key in Settings first.');
  const once = (model) => withTimeout(callGemini(parts, model), ms, 'Gemini took too long to answer. Check your connection and try again.');
  // The model is picked automatically: Google's current Flash model, falling back if a name is retired.
  for (const model of [workingModel, ...MODELS.filter((m) => m !== workingModel)]) {
    try {
      const r = await once(model);
      workingModel = model;
      return r;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  throw new Error("Gemini's models have changed. Update Nudge to the latest version.");
}

const KINDS = ['follow-up', 'to-do', 'keep in mind'];

// Applies Gemini's result: updates matched items, adds new ones. Returns what changed plus an undo.
function applyResult(result, source) {
  const t = todayStr();
  const nowIso = new Date().toISOString();
  const transcript = result.transcript || source || '';
  const created = [];
  const before = new Map(); // id -> copy of item before this change

  for (const r of result.items || []) {
    if (!r.text) continue;
    let remindAt = null;
    if (r.remind_at) { const d = new Date(r.remind_at); if (!isNaN(d)) remindAt = d.toISOString(); }
    let eventAt = null;
    if (r.event_at) { const d = new Date(r.event_at); if (!isNaN(d)) eventAt = d.toISOString(); }
    let start = /^\d{4}-\d{2}-\d{2}$/.test(r.start_date || '') ? r.start_date : t;
    if (remindAt) { const rd = ymd(new Date(remindAt)); if (rd < start) start = rd; }
    if (start < t) start = t;
    const done = r.status === 'done';

    const existing = r.existing_id && items.find((i) => i.id === r.existing_id);
    if (existing) {
      if (!before.has(existing.id)) before.set(existing.id, JSON.parse(JSON.stringify(existing)));
      if (!existing.origin) existing.origin = existing.context ? `${existing.text} (${existing.context})` : existing.text;
      existing.history = [...(existing.history || []), { at: nowIso, note: (r.update || r.context || r.text).trim() }];
      existing.text = r.text.trim();
      if (KINDS.includes(r.kind)) existing.kind = r.kind;
      if (r.person) existing.person = r.person;
      existing.context = r.context || null;
      existing.startDate = start;
      existing.remindAt = remindAt;
      if (eventAt || r.event_at === null) existing.eventAt = eventAt;
      existing.done = done;
      existing.doneAt = done ? nowIso : null;
      existing.updatedAt = nowIso;
      continue;
    }
    created.push({
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
      text: r.text.trim(),
      kind: KINDS.includes(r.kind) ? r.kind : 'to-do',
      person: r.person || null,
      context: r.context || null,
      startDate: start,
      remindAt,
      eventAt,
      done,
      doneAt: done ? nowIso : null,
      createdAt: nowIso,
      history: [],
      origin: r.context ? `${r.text.trim()} (${r.context})` : r.text.trim(),
      transcript,
    });
  }
  items = [...created, ...items];
  // Updated items move to the top so they're easy to spot.
  if (before.size) items = [...items.filter((i) => before.has(i.id)), ...items.filter((i) => !before.has(i.id))];

  const undo = () => {
    const ids = new Set(created.map((c) => c.id));
    items = items.filter((i) => !ids.has(i.id)).map((i) => before.get(i.id) || i);
  };
  return { created: created.length, updated: before.size, undo };
}

function changeSummary({ created, updated }) {
  const parts = [];
  if (created) parts.push(`Added ${created}`);
  if (updated) parts.push(`Updated ${updated}`);
  return parts.join(' · ');
}

/* ---------------- Recording (16 kHz mono, MP3 for small uploads) ----------------
   A session collects audio across one or more mic segments, so a recording interrupted by the
   screen turning off or a call can be paused and continued instead of being sent half-finished. */
let meterLevel = 0;
let session = null; // { chunks, rate, elapsed (ms before current segment), segStart, live }
const MAX_MS = 10 * 60 * 1000;

const sessionMs = () => (session ? session.elapsed + (session.live ? Date.now() - session.segStart : 0) : 0);

async function startMic() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  if (!session) session = { chunks: [], rate: ctx.sampleRate, elapsed: 0 };
  const chunks = session.chunks;
  proc.onaudioprocess = (e) => {
    const buf = new Float32Array(e.inputBuffer.getChannelData(0));
    chunks.push(buf);
    let sum = 0; for (let i = 0; i < buf.length; i += 4) sum += buf[i] * buf[i];
    meterLevel = Math.min(1, Math.sqrt(sum / (buf.length / 4)) * 5); // drives the bars on the recording screen
  };
  src.connect(proc); proc.connect(ctx.destination);
  session.live = { stream, ctx, src, proc };
  session.segStart = Date.now();
  stayAwake(true);
}

async function stopMic() {
  if (!session?.live) return;
  const { stream, ctx, src, proc } = session.live;
  session.elapsed += Date.now() - session.segStart;
  session.live = null;
  try { src.disconnect(); proc.disconnect(); } catch {}
  stream.getTracks().forEach((t) => t.stop());
  await ctx.close().catch(() => {});
  stayAwake(false);
}

// Keeps the screen on while recording, so the phone doesn't sleep mid-sentence.
let webLock = null;
async function stayAwake(on) {
  try {
    if (isNative) { on ? await KeepAwake.keepAwake() : await KeepAwake.allowSleep(); return; }
    if (on && navigator.wakeLock) webLock = await navigator.wakeLock.request('screen');
    else if (!on && webLock) { await webLock.release(); webLock = null; }
  } catch (e) { console.warn('keep awake', e); }
}

function sessionPcm() {
  const len = session.chunks.reduce((n, c) => n + c.length, 0);
  const pcm = new Int16Array(len);
  let o = 0;
  for (const c of session.chunks) for (let i = 0; i < c.length; i++, o++) {
    const v = Math.max(-1, Math.min(1, c[i]));
    pcm[o] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return pcm;
}

// Ends the session and returns encoded audio, or null if it was too short.
async function stopRecording() {
  if (!session) return null;
  await stopMic();
  const rate = session.rate;
  const pcm = sessionPcm();
  session = null;
  await clearDraft();
  if (pcm.length < rate * 0.8) return null; // under ~1 second: treat as accidental tap
  const seconds = Math.round(pcm.length / rate);
  try {
    return { data: toBase64(encodeMp3(pcm, rate)), mime: 'audio/mp3', seconds };
  } catch (e) {
    console.error('mp3 encode failed, using wav', e);
    return { data: toBase64(encodeWav(pcm, rate)), mime: 'audio/wav', seconds };
  }
}

/* A paused recording is also written to the phone, so it survives Android closing the app. */
const DRAFT_FILE = 'draft.pcm';
async function saveDraft() {
  if (!session) return;
  try {
    const pcm = sessionPcm();
    await Filesystem.writeFile({ path: DRAFT_FILE, data: toBase64(new Uint8Array(pcm.buffer)), directory: Directory.Data });
    await Preferences.set({ key: 'draft', value: JSON.stringify({ rate: session.rate, elapsed: session.elapsed }) });
  } catch (e) { console.error('save draft', e); }
}
async function clearDraft() {
  await Preferences.remove({ key: 'draft' }).catch(() => {});
  await Filesystem.deleteFile({ path: DRAFT_FILE, directory: Directory.Data }).catch(() => {});
}
async function loadDraft() {
  try {
    const meta = (await Preferences.get({ key: 'draft' })).value;
    if (!meta) return false;
    const { rate, elapsed } = JSON.parse(meta);
    const b64 = (await Filesystem.readFile({ path: DRAFT_FILE, directory: Directory.Data })).data;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 0x8000;
    session = { chunks: [f], rate, elapsed, live: null };
    return true;
  } catch (e) {
    console.error('load draft', e);
    await clearDraft();
    return false;
  }
}

function encodeMp3(pcm, rate) {
  const enc = new Mp3Encoder(1, rate, 32); // 32 kbps mono: ~240 KB per minute, plenty for speech
  const parts = [];
  for (let i = 0; i < pcm.length; i += 1152) {
    const out = enc.encodeBuffer(pcm.subarray(i, i + 1152));
    if (out.length) parts.push(out);
  }
  const end = enc.flush();
  if (end.length) parts.push(end);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const bytes = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { bytes.set(p, o); o += p.length; }
  return bytes;
}

function encodeWav(pcm, rate) {
  const len = pcm.length;
  const buf = new ArrayBuffer(44 + len * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, len * 2, true);
  new Int16Array(buf, 44).set(pcm);
  return new Uint8Array(buf);
}

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/* ---------------- Saved recordings queue ----------------
   Every recording is written to the phone before it is sent, so nothing is lost if the app is
   minimised, closed by Android, or offline. Unfinished ones are retried when the app opens. */
let jobs = [];
const inFlight = new Set();
let appActive = true;

const saveJobs = () => Preferences.set({ key: 'jobs', value: JSON.stringify(jobs) });
async function loadJobs() {
  const j = await Preferences.get({ key: 'jobs' });
  try { if (j.value) jobs = JSON.parse(j.value); } catch {}
}

async function queueRecording(audio) {
  const id = `r${Date.now().toString(36)}`;
  const file = `${id}.${audio.mime === 'audio/mp3' ? 'mp3' : 'wav'}`;
  await Filesystem.writeFile({ path: file, data: audio.data, directory: Directory.Data });
  const job = { id, file, mime: audio.mime, seconds: audio.seconds, createdAt: new Date().toISOString(), status: 'pending', error: null };
  jobs.push(job);
  await saveJobs();
  render();
  processJob(job, audio.data);
}

async function processJob(job, data) {
  if (inFlight.has(job.id)) return;
  if (offline) { job.status = 'pending'; render(); return; } // wait for the 'online' event
  inFlight.add(job.id);
  job.status = 'pending'; job.error = null;
  render();
  try {
    if (!data) data = (await Filesystem.readFile({ path: job.file, directory: Directory.Data })).data;
    const result = await understand([{ text: prompt(true) }, { inline_data: { mime_type: job.mime, data } }]);
    const change = applyResult(result);
    jobs = jobs.filter((j) => j.id !== job.id);
    await saveJobs();
    await Filesystem.deleteFile({ path: job.file, directory: Directory.Data }).catch(() => {});
    await commit();
    const summary = change.created || change.updated ? changeSummary(change) : "Didn't catch anything to save";
    if (appActive) {
      if (change.created || change.updated) toast(summary, 'Undo', async () => { change.undo(); await commit(); });
      else toast(summary);
    } else {
      notifyNow('Recording sorted', summary);
    }
  } catch (e) {
    job.status = 'failed';
    job.error = friendlyError(e);
    await saveJobs();
    if (!appActive) notifyNow("Couldn't sort your recording", `${job.error} It's saved. Open Nudge to retry.`);
  } finally {
    inFlight.delete(job.id);
    render();
  }
}

function retryJobs() {
  for (const j of jobs) if (!inFlight.has(j.id)) processJob(j);
}

async function discardJob(id) {
  const job = jobs.find((j) => j.id === id);
  if (!job) return;
  jobs = jobs.filter((j) => j.id !== id);
  await saveJobs();
  await Filesystem.deleteFile({ path: job.file, directory: Directory.Data }).catch(() => {});
  render();
}

async function notifyNow(title, body) {
  if (!isNative) return;
  try {
    await LocalNotifications.schedule({ notifications: [{ id: 990 + Math.floor(Math.random() * 9), title, body, channelId: 'nudges', schedule: { at: new Date(Date.now() + 500), allowWhileIdle: true } }] });
  } catch (e) { console.error(e); }
}

const waiting = (j) => offline && !inFlight.has(j.id);
const dur = (s) => `${Math.floor(s / 60)}:${pad(s % 60)}`;
function jobsHtml() {
  if (!jobs.length) return '';
  return `<section class="group" aria-label="Recordings">${jobs.map((j) => j.status === 'failed'
    ? `<article class="job failed" data-job="${j.id}">
        ${icon('alert')}
        <div class="job-body"><p class="t-title">Couldn't sort a ${dur(j.seconds)} recording</p><p>${esc(j.error || '')} The recording is safe on your phone.</p></div>
        <div class="job-actions"><button class="btn btn-ghost sm" data-job-act="discard">Discard</button><button class="btn btn-primary sm" data-job-act="retry">${icon('retry', 'sm')}Try again</button></div>
      </article>`
    : `<article class="job" data-job="${j.id}" aria-busy="true">
        ${waiting(j) ? icon('offline') : '<span class="spinner" aria-hidden="true"></span>'}
        <div class="job-body"><p class="t-title">${waiting(j) ? `A ${dur(j.seconds)} recording is waiting` : `Sorting a ${dur(j.seconds)} recording`}</p><p>${waiting(j) ? "It's saved on your phone and will be sorted as soon as you're online." : "You can leave the app. You'll get a notification when it's done."}</p></div>
      </article>`).join('')}</section>`;
}

/* ---------------- Notifications ---------------- */
const SLOTS = [
  { title: 'Morning check-in' },
  { title: 'Afternoon check-in' },
  { title: 'Tonight, before you sleep' },
];
const DAYS_AHEAD = 7;

function activeOn(dateStr) {
  return items.filter((i) => !i.done && i.startDate <= dateStr);
}

function hashId(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return 100000 + (Math.abs(h) % 1000000000);
}

async function reschedule() {
  if (!isNative) return;
  try {
    const pending = await LocalNotifications.getPending();
    if (pending.notifications.length) await LocalNotifications.cancel({ notifications: pending.notifications.map((n) => ({ id: n.id })) });

    const list = [];
    const now = new Date();
    for (let d = 0; d < DAYS_AHEAD; d++) {
      const day = addDays(now, d);
      const ds = ymd(day);
      const act = activeOn(ds);
      const evs = calOn() ? eventsOn(ds) : [];
      settings.times.forEach((t, slot) => {
        const [hh, mm] = (t || '08:00').split(':').map(Number);
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm);
        const dayEvs = slot === 0 ? evs : [];
        if (at <= now || (!act.length && !dayEvs.length)) return;
        const lines = [];
        if (dayEvs.length) {
          lines.push(`Calendar: ${dayEvs.slice(0, 4).map((e) => `${evTime(e)} ${e.title}`).join(' · ')}${dayEvs.length > 4 ? ` +${dayEvs.length - 4}` : ''}`);
        }
        lines.push(...act.slice(0, 7).map((i) => `• ${i.text}`));
        if (act.length > 7) lines.push(`+ ${act.length - 7} more`);
        const body = act.length
          ? (act.length === 1 ? act[0].text : `${act[0].text} (+${act.length - 1} more)`)
          : `${dayEvs.length} on your calendar today: ${dayEvs[0].title}${dayEvs.length > 1 ? ' and more' : ''}`;
        list.push({
          id: 1000 + d * 10 + slot,
          title: SLOTS[slot].title,
          body,
          largeBody: lines.join('\n'),
          summaryText: act.length ? `${act.length} to remember` : 'Your day',
          channelId: 'nudges',
          schedule: { at, allowWhileIdle: true },
        });
      });
    }
    for (const i of items) {
      if (i.done || !i.remindAt) continue;
      const at = new Date(i.remindAt);
      if (at <= now) continue;
      list.push({
        id: hashId(i.id),
        title: i.person ? `About ${i.person}` : 'Reminder',
        body: i.text,
        largeBody: i.context ? `${i.text}\n${i.context}` : i.text,
        channelId: 'nudges',
        schedule: { at, allowWhileIdle: true },
      });
    }
    if (list.length) await LocalNotifications.schedule({ notifications: list });
  } catch (e) {
    console.error('reschedule failed', e);
  }
}

// Creates the channel; asks for permission only when asked to (never before the first-run screen explains why).
async function setupNotifications(ask = false) {
  if (isNative) {
    try {
      await LocalNotifications.createChannel({ id: 'nudges', name: 'Check-ins and reminders', description: 'Morning, afternoon and night check-ins, and on-time reminders', importance: 4, visibility: 1, vibration: true, lightColor: '#FFC83A' });
      if (ask) await LocalNotifications.requestPermissions();
    } catch (e) { console.error(e); }
  }
  await refreshNotifPerm();
}

/* ---------------- Rendering ---------------- */
const KIND_CLASS = { 'follow-up': 'follow-up', 'to-do': 'to-do', 'keep in mind': 'keep' };
const KIND_LABEL = { 'follow-up': 'Follow up', 'to-do': 'To do', 'keep in mind': 'Keep in mind' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (name, size = '') => `<svg class="i ${size}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const SLOT_NAMES = ['morning', 'afternoon', 'night'];
let doneOpen = false;
let seenIds = null; // cards already on screen, so only new ones animate in
let offline = typeof navigator !== 'undefined' && navigator.onLine === false;
let notifPerm = 'unknown'; // granted | denied | prompt | unknown

function shortDay(iso) {
  const d = ymd(new Date(iso));
  if (d === todayStr()) return 'Today';
  if (d === ymd(addDays(new Date(), -1))) return 'Yesterday';
  return new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}
const clock = (hhmm) => { const [h, m] = (hhmm || '08:00').split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); };

function latestUpdate(i) {
  const h = i.history || [];
  if (!h.length) return '';
  const last = h[h.length - 1];
  const more = h.length > 1 ? ` · ${h.length} updates` : '';
  return `<button class="update" data-act="edit"><span class="when">${shortDay(last.at)}${more}</span>${esc(last.note)}</button>`;
}

function timeChip(i) {
  if (!i.remindAt) return '';
  const d = new Date(i.remindAt);
  const today = ymd(d) === todayStr();
  const soon = d > new Date() && d - new Date() < 3600e3; // under an hour away
  return `<span class="chip time${soon ? ' due' : ''}">${icon('clock', 'sm')}${today ? '' : niceDay(ymd(d)) + ' · '}${niceTime(i.remindAt)}</span>`;
}

function cardHtml(i) {
  const chips = [`<span class="chip ${KIND_CLASS[i.kind] || ''}"><span class="dot"></span>${KIND_LABEL[i.kind] || esc(i.kind)}</span>`];
  if (i.person) chips.push(`<span class="chip">${esc(i.person)}</span>`);
  if (i.remindAt) chips.push(timeChip(i));
  const enter = seenIds && !seenIds.has(i.id) ? ' enter' : '';
  return `<article class="card${i.done ? ' done' : ''}${enter}" data-id="${i.id}">
    <button class="check" data-act="toggle" role="checkbox" aria-checked="${i.done ? 'true' : 'false'}" aria-label="Done: ${esc(i.text)}"><span class="box"><svg class="i" aria-hidden="true"><use href="#i-check"/></svg></span></button>
    <div class="card-body">
      <p class="card-text">${esc(i.text)}</p>
      ${i.context ? `<p class="card-sub">${esc(i.context)}</p>` : ''}
      ${latestUpdate(i)}
      <div class="meta">${chips.join('')}</div>
    </div>
    <button class="icon-btn on-surface" data-act="menu" aria-label="More for this note" aria-haspopup="menu">${icon('more')}</button>
  </article>`;
}

// The next check-in still to come, as a sentence.
function nextCheckin() {
  const now = new Date();
  for (let d = 0; d < 2; d++) {
    const day = addDays(now, d);
    for (let s = 0; s < 3; s++) {
      const [hh, mm] = (settings.times[s] || DEFAULTS.times[s]).split(':').map(Number);
      const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm);
      if (at > now) return `${d ? 'Tomorrow' : 'Next'} ${SLOT_NAMES[s]} check-in at ${clock(settings.times[s])}`;
    }
  }
  return '';
}

function heroHtml(nowCount, hasItems) {
  const eyebrow = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  let title;
  if (!hasItems) title = "What's on your mind?";
  else if (!nowCount) title = 'All clear for <mark>today</mark>';
  else title = `<mark>${nowCount} ${nowCount === 1 ? 'thing' : 'things'}</mark> on your mind`;
  const upcoming = items.filter((i) => !i.done && i.remindAt && new Date(i.remindAt) > new Date()).sort((a, b) => a.remindAt.localeCompare(b.remindAt))[0];
  let next = '';
  if (upcoming && ymd(new Date(upcoming.remindAt)) === todayStr()) next = `${icon('clock')}<span>${esc(upcoming.text)} at ${niceTime(upcoming.remindAt)}</span>`;
  else if (hasItems && notifPerm !== 'denied') next = `${icon('bell')}<span>${nextCheckin()}</span>`;
  return `<p class="eyebrow">${eyebrow}</p><h1 class="t-display">${title}</h1>${next ? `<p class="next">${next}</p>` : ''}`;
}

function noticesHtml() {
  const out = [];
  if (!settings.key.trim()) {
    out.push(`<div class="notice warn">${icon('key')}<div class="notice-body"><p class="t-title">Add your Gemini key</p><p>Nudge needs it to understand what you say. It's free and stays on this phone.</p><button class="btn btn-secondary sm" data-act="add-key">Add key</button></div></div>`);
  } else if (notifPerm === 'denied') {
    out.push(`<div class="notice">${icon('bell')}<div class="notice-body"><p class="t-title">Check-ins are off</p><p>Notifications are blocked, so Nudge can't remind you. Turn them on in Android Settings → Apps → Nudge → Notifications.</p></div></div>`);
  }
  return out.join('');
}

const EMPTY_ART = `<svg class="empty-art" viewBox="0 0 160 120" fill="none" aria-hidden="true">
  <rect x="30" y="14" width="112" height="44" rx="12" fill="var(--surface)" stroke="var(--line-strong)"/>
  <rect x="44" y="28" width="54" height="9" rx="4.5" fill="var(--accent)"/><rect x="44" y="42" width="72" height="6" rx="3" fill="var(--line-strong)"/>
  <rect x="18" y="66" width="112" height="44" rx="12" fill="var(--surface)" stroke="var(--line-strong)"/>
  <circle cx="38" cy="88" r="8" stroke="var(--line-strong)" stroke-width="2"/><rect x="54" y="80" width="50" height="7" rx="3.5" fill="var(--line-strong)"/><rect x="54" y="92" width="34" height="6" rx="3" fill="var(--line)"/>
</svg>`;

function render() {
  const t = todayStr();
  const open = items.filter((i) => !i.done);
  const now = open.filter((i) => i.startDate <= t).sort((a, b) => (a.remindAt || 'z').localeCompare(b.remindAt || 'z'));
  const later = open.filter((i) => i.startDate > t).sort((a, b) => a.startDate.localeCompare(b.startDate));
  const done = items.filter((i) => i.done).sort((a, b) => (b.doneAt || '').localeCompare(a.doneAt || ''));

  $('#hero').innerHTML = heroHtml(now.length, items.length > 0);
  $('#notices').innerHTML = noticesHtml();
  $('#offline-pill').hidden = !offline;
  $('#mic-hint').textContent = items.length ? '' : 'Tap to talk';

  if (!items.length && !jobs.length) {
    seenIds = new Set();
    $('#list').innerHTML = calendarHtml() + `<div class="empty">${EMPTY_ART}<h2 class="t-h2">Nothing to remember yet</h2><p>After a conversation, tap the mic and talk it through. Nudge turns it into short notes and checks in with you three times a day.</p><div class="empty-actions"><button class="btn btn-ghost sm" data-act="restore">${icon('file', 'sm')}Restore from a backup</button><button class="btn btn-ghost sm" data-act="import-shots">${icon('image', 'sm')}Import screenshots of an old list</button></div></div>`;
    return;
  }

  let html = jobsHtml() + calendarHtml();
  if (items.length) {
    html += `<section class="group" aria-labelledby="g-today"><div class="group-head"><h2 id="g-today">Today</h2><span class="count">${now.length || ''}</span></div>${
      now.length ? now.map(cardHtml).join('') : `<p class="all-clear">Nothing due today.${later.length ? ' The next note is below.' : ''}</p>`}</section>`;
    if (later.length) {
      const byDay = {};
      later.forEach((i) => (byDay[i.startDate] ||= []).push(i));
      for (const [d, list] of Object.entries(byDay)) {
        html += `<section class="group" aria-label="${niceDay(d)}"><div class="group-head"><h2>${niceDay(d)}</h2><span class="count">${list.length}</span></div>${list.map(cardHtml).join('')}</section>`;
      }
    }
    if (done.length) {
      html += `<section class="group history" aria-label="History">
        <button class="disclosure" data-act="toggle-done" aria-expanded="${doneOpen}" aria-controls="history-list"><span>History</span><span class="count">${done.length}</span>${icon('chevron', 'sm')}</button>
        ${doneOpen ? `<div id="history-list"><p class="history-hint">Notes you've ticked off. Tap the circle to put one back on your list.</p>${done.slice(0, 50).map(cardHtml).join('')}<button class="btn btn-ghost sm" data-act="clear-done">Clear history</button></div>` : ''}
      </section>`;
    }
  }
  $('#list').innerHTML = html;
  seenIds = new Set(items.map((i) => i.id));
}

/* ---------------- Menu ---------------- */
let menuEl = null;
function closeMenu() { if (menuEl) { const back = menuEl._from; menuEl.remove(); menuEl = null; back?.focus?.(); } }
function openMenu(anchor, entries) {
  closeMenu();
  const m = document.createElement('div');
  m.className = 'menu'; m.setAttribute('role', 'menu'); m._from = anchor;
  m.innerHTML = entries.map((e) => e === '-' ? '<hr>' : `<button role="menuitem" class="${e.danger ? 'danger' : ''}" data-k="${e.k}">${icon(e.icon)}${e.label}</button>`).join('');
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  const h = m.offsetHeight;
  const top = r.bottom + 4 + h > window.innerHeight - 12 ? r.top - h - 4 : r.bottom + 4;
  m.style.top = `${Math.max(12, top)}px`;
  m.style.right = `${Math.max(12, window.innerWidth - r.right)}px`;
  const btns = [...m.querySelectorAll('button')];
  m.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; const ent = entries.find((x) => x.k === b.dataset.k); closeMenu(); ent?.run(); });
  m.addEventListener('keydown', (e) => {
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeMenu(); }
  });
  setTimeout(() => btns[0]?.focus(), 0);
  menuEl = m;
}
document.addEventListener('pointerdown', (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);

async function commit() {
  await saveItems();
  render();
  await reschedule();
  scheduleBackup();
  syncCalendar();
}

/* ---------------- Calendar ----------------
   Uses the phone's calendar (which syncs with Google Calendar), so there's no separate sign-in.
   - Items with a time go onto the calendar, and are updated or removed when they change.
   - Upcoming events are read in, shown on the home screen, added to morning check-ins,
     and given to Gemini so "after my 2pm call" makes sense. */
const NUDGE_MARK = '(Added by Nudge)';
let calEvents = []; // upcoming events from the calendar, excluding Nudge's own
let calSyncing = false;

const calNative = () => isNative || !!window.__nudgeCalTest; // test hook for the browser harness
const calOn = () => calNative() && settings.calendar?.enabled;

let calList = [];

async function connectCalendar() {
  if (!calNative()) return toast('Only on the phone');
  try {
    const { result } = await CapacitorCalendar.requestFullCalendarAccess();
    if (result !== 'granted') {
      toast('Calendar access is off. Allow it in Android Settings → Apps → Nudge → Permissions.');
      return;
    }
    await openCalendarPicker();
  } catch (e) {
    toast(`Couldn't connect the calendar: ${friendlyError(e)}`);
  }
}

const calLabel = (c) => c.title || c.internalTitle || 'Calendar';
const calAccount = (c) => c.accountName || c.ownerAccount || 'On this phone';
const isHoliday = (c) => /holiday|birthday|contacts|week numbers/i.test(`${c.title} ${c.internalTitle} ${c.accountName}`);

// Lets him choose which account/calendar Nudge writes to, and which calendars it reads.
async function openCalendarPicker() {
  try { calList = (await CapacitorCalendar.listCalendars()).result || []; } catch (e) { return toast(`Couldn't list calendars: ${friendlyError(e)}`); }
  if (!calList.length) return toast('No calendars found on this phone');
  const cur = settings.calendar || {};
  const writable = calList.filter((c) => c.allowsContentModifications !== false && !c.isImmutable && !isHoliday(c));
  const writeId = cur.id && calList.some((c) => c.id === cur.id) ? cur.id : (writable[0] || calList[0]).id;
  const readIds = new Set(cur.read && cur.read.length ? cur.read : calList.filter((c) => calAccount(c) === calAccount(calList.find((x) => x.id === writeId))).map((c) => c.id));

  const groups = {};
  for (const c of calList) (groups[calAccount(c)] ||= []).push(c);
  const dot = (c) => `<span class="cal-dot" style="background:${esc(c.color || '#888')}"></span>`;
  $('#cal-write-list').innerHTML = Object.entries(groups).map(([acct, cals]) => {
    const rows = cals.filter((c) => writable.includes(c));
    if (!rows.length) return '';
    return `<p class="cal-acct">${esc(acct)}</p>` + rows.map((c) =>
      `<label class="cal-opt"><input type="radio" name="cal-write" value="${esc(c.id)}"${c.id === writeId ? ' checked' : ''}/>${dot(c)}<span>${esc(calLabel(c))}</span></label>`).join('');
  }).join('');
  $('#cal-read-list').innerHTML = Object.entries(groups).map(([acct, cals]) =>
    `<p class="cal-acct">${esc(acct)}</p>` + cals.map((c) =>
      `<label class="cal-opt"><input type="checkbox" value="${esc(c.id)}"${readIds.has(c.id) ? ' checked' : ''}/>${dot(c)}<span>${esc(calLabel(c))}</span></label>`).join('')).join('');
  // Picking a write calendar in another account switches the "show" ticks to that account.
  $('#cal-write-list').onchange = (e) => {
    const c = calList.find((x) => x.id === e.target.value);
    if (!c) return;
    $('#cal-read-list').querySelectorAll('input').forEach((box) => {
      const bc = calList.find((x) => x.id === box.value);
      box.checked = bc && calAccount(bc) === calAccount(c) && !isHoliday(bc) ? true : (bc?.id === c.id);
    });
  };
  closeSheets();
  openSheet('#cal-sheet');
}

async function saveCalendarChoice() {
  const w = $('#cal-write-list input:checked')?.value;
  const read = [...$('#cal-read-list').querySelectorAll('input:checked')].map((x) => x.value);
  const c = calList.find((x) => x.id === w);
  if (!c) return toast('Choose a calendar to add events to');
  settings.calendar = { enabled: true, id: c.id, name: calLabel(c), account: calAccount(c), read };
  await saveSettings();
  closeSheets();
  renderCalendarStatus();
  await refreshCalendar();
  await syncCalendar();
  render(); await reschedule();
  toast(`Calendar: ${c.accountName && c.accountName !== calLabel(c) ? `${calLabel(c)} (${c.accountName})` : calLabel(c)}`);
}

async function disconnectCalendar() {
  settings.calendar = { enabled: false };
  calEvents = [];
  await saveSettings();
  renderCalendarStatus(); render(); await reschedule();
  toast('Calendar disconnected. Events already added stay on your calendar.');
}

function renderCalendarStatus() {
  const el = $('#cal-status');
  if (!el) return;
  const c = settings.calendar || {};
  const on = !!c.enabled;
  const where = on ? (c.account && c.account !== c.name ? `${c.name} (${c.account})` : c.name) : '';
  $('#cal-head').textContent = on ? where : 'Not connected';
  const st = $('#cal-state');
  st.className = `state ${on ? 'ok' : 'off'}`;
  st.textContent = on ? 'On' : 'Off';
  const n = c.read?.length;
  el.innerHTML = on
    ? `<b>Reads</b> events from ${n ? `${n} calendar${n === 1 ? '' : 's'}` : 'all calendars'}: they show in Nudge and your morning check-in, and Gemini sees them, so "after my 2pm call" works and nothing already on your calendar gets added twice.<br><b>Writes</b> anything you mention with a set time to ${esc(where)}.`
    : "Reads and writes the calendar on this phone, which syncs with Google Calendar. Your events show in Nudge, and calls or interviews you mention are added, unless they're already there.";
  $('#cal-connect').hidden = on;
  $('#cal-disconnect').hidden = !on;
  $('#cal-change').hidden = !on;
}

async function refreshCalendar() {
  if (!calOn()) { calEvents = []; return; }
  try {
    const from = new Date(); from.setHours(0, 0, 0, 0);
    const to = addDays(from, DAYS_AHEAD + 1);
    const { result } = await CapacitorCalendar.listEventsInRange({ from: from.getTime(), to: to.getTime() });
    const mine = new Set(items.map((i) => i.calEventId).filter(Boolean));
    const read = settings.calendar.read?.length ? new Set(settings.calendar.read.map(String)) : null;
    calEvents = (result || [])
      .filter((e) => !mine.has(String(e.id)) && !(e.description || '').includes(NUDGE_MARK))
      .filter((e) => !read || read.has(String(e.calendarId)))
      .map((e) => ({ id: String(e.id), title: e.title || '(No title)', start: e.startDate, end: e.endDate, allDay: !!e.isAllDay, location: e.location || null }))
      .sort((a, b) => a.start - b.start);
  } catch (e) {
    console.warn('calendar read failed', e);
  }
}

// Events on a given local day (all-day events are stored in UTC, so they're matched by UTC date).
function eventsOn(dateStr) {
  return calEvents.filter((e) => {
    if (e.allDay) return new Date(e.start).toISOString().slice(0, 10) === dateStr;
    const s = ymd(new Date(e.start)), en = ymd(new Date(Math.max(e.start, e.end - 1)));
    return s <= dateStr && dateStr <= en;
  });
}
const evTime = (e) => (e.allDay ? 'All day' : new Date(e.start).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));

function calendarContext() {
  if (!calOn() || !calEvents.length) return '';
  const lines = calEvents.slice(0, 40).map((e) => `- ${e.allDay ? new Date(e.start).toISOString().slice(0, 10) + ' (all day)' : localIso(new Date(e.start)).slice(0, 16).replace('T', ' ')}: ${e.title}`);
  return `\nHis calendar for the coming days (for context only; don't create items for these unless he asks):\n${lines.join('\n')}\n`;
}

function calendarHtml() {
  if (!calOn()) return '';
  const now = Date.now();
  const today = eventsOn(todayStr()).filter((e) => e.allDay || e.end > now);
  if (!today.length) return '';
  return `<section class="group" aria-labelledby="g-cal"><div class="group-head"><h2 id="g-cal">On your calendar today</h2><span class="count">${today.length}</span></div>
    <div class="agenda">${today.map((e) => `<div class="agenda-row${!e.allDay && e.start <= now ? ' now' : ''}"><span class="agenda-time">${evTime(e)}</span><span class="agenda-title">${esc(e.title)}${e.location ? `<span class="agenda-loc">${esc(e.location)}</span>` : ''}</span></div>`).join('')}</div></section>`;
}

// An existing calendar event that is the same thing as this note: starts within an hour and shares a real word.
const WORDS = (t) => new Set(String(t).toLowerCase().match(/[a-z\u00c0-\u024f]{4,}/g) || []);
const STOP = new Set(['with', 'about', 'after', 'before', 'call', 'from', 'meet', 'meeting', 'remind', 'ask', 'check', 'tomorrow', 'today', 'this', 'that', 'have', 'need']);
function sameEvent(item, start) {
  const mine = [...WORDS(`${item.text} ${item.person || ''} ${item.context || ''}`)].filter((w) => !STOP.has(w));
  if (!mine.length) return null;
  return calEvents.find((e) => !e.allDay && Math.abs(e.start - start) <= 60 * 60e3 && mine.some((w) => WORDS(e.title).has(w))) || null;
}

// Puts timed items on the calendar and keeps them in step with Nudge.
async function syncCalendar() {
  if (!calOn() || calSyncing) return;
  calSyncing = true;
  let changed = false;
  try {
    const known = JSON.parse((await Preferences.get({ key: 'calLinks' })).value || '{}'); // itemId -> eventId
    const alive = new Set();
    for (const i of items) {
      const when = i.eventAt || i.remindAt;
      const want = !i.done && when && new Date(when).getTime() > Date.now() - 6 * 3600e3;
      if (!want) continue;
      alive.add(i.id);
      const start = new Date(when).getTime();
      // Already on the calendar (he added it himself, or it came from an invite)? Link to it instead of adding a copy.
      const twin = !i.calEventId && sameEvent(i, start);
      if (twin) { i.calTwin = twin.id; continue; }
      i.calTwin = null;
      const sig = `${i.text}|${start}|${i.context || ''}`;
      const opts = {
        title: i.text, startDate: start, endDate: start + 30 * 60e3,
        description: `${i.context ? i.context + '\n\n' : ''}${NUDGE_MARK}`,
        ...(settings.calendar.id ? { calendarId: settings.calendar.id } : {}),
      };
      try {
        const calId = settings.calendar.id || null;
        if (i.calEventId && i.calCalId !== calId) {
          // Target calendar changed (e.g. wrong account picked first): move the event.
          try { await CapacitorCalendar.deleteEvent({ id: i.calEventId }); } catch {}
          i.calEventId = null;
        }
        i.calCalId = calId;
        if (i.calEventId && i.calSig === sig) continue;
        if (i.calEventId) {
          try { await CapacitorCalendar.modifyEvent({ id: i.calEventId, ...opts }); }
          catch { i.calEventId = null; }
        }
        if (!i.calEventId) {
          const { id } = await CapacitorCalendar.createEvent({ ...opts, commit: true });
          i.calEventId = id ? String(id) : null;
        }
        i.calSig = sig; known[i.id] = i.calEventId; changed = true;
      } catch (e) { console.warn('calendar write failed', e); }
    }
    // Remove events for items that were finished, deleted or lost their time.
    for (const [itemId, eventId] of Object.entries(known)) {
      if (alive.has(itemId) || !eventId) continue;
      try { await CapacitorCalendar.deleteEvent({ id: eventId }); } catch {}
      delete known[itemId];
      const it = items.find((x) => x.id === itemId);
      if (it) { it.calEventId = null; it.calSig = null; }
      changed = true;
    }
    await Preferences.set({ key: 'calLinks', value: JSON.stringify(known) });
    if (changed) await saveItems();
  } catch (e) {
    console.warn('calendar sync failed', e);
  } finally {
    calSyncing = false;
  }
}

/* ---------------- Backup that survives uninstalling ----------------
   After every change, the list is written to Documents/Nudge on the phone. That folder is
   outside the app, so Android keeps it if Nudge is uninstalled. A fresh install can restore
   from it through the file picker. The Gemini key is left out on purpose. */
const BACKUP_DIR = 'Nudge';
let backupTimer;
let backupState = { at: null, file: null, error: null };

function scheduleBackup() {
  clearTimeout(backupTimer);
  backupTimer = setTimeout(writeBackup, 1500);
}

async function writeBackup() {
  if (!items.length && !backupState.at) return; // nothing worth saving yet
  const payload = JSON.stringify({
    app: 'nudge', version: 1, exportedAt: new Date().toISOString(),
    items, settings: { times: settings.times },
  }, null, 1);
  const saved = (await Preferences.get({ key: 'backupFile' })).value;
  const names = [saved || 'Nudge-backup.json', `Nudge-backup-${Date.now().toString(36)}.json`];
  for (const name of names) {
    try {
      await Filesystem.writeFile({ path: `${BACKUP_DIR}/${name}`, data: payload, directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true });
      if (name !== saved) await Preferences.set({ key: 'backupFile', value: name });
      backupState = { at: new Date().toISOString(), file: name, error: null };
      await Preferences.set({ key: 'backupState', value: JSON.stringify(backupState) });
      renderBackupStatus();
      return;
    } catch (e) {
      // A file left by a previous install can't be overwritten; the second name avoids that.
      backupState.error = String(e?.message || e);
    }
  }
  renderBackupStatus();
}

async function loadBackupState() {
  try { const v = (await Preferences.get({ key: 'backupState' })).value; if (v) backupState = JSON.parse(v); } catch {}
}

function renderBackupStatus() {
  const el = $('#backup-status');
  if (!el) return;
  if (backupState.at) {
    const d = new Date(backupState.at);
    el.textContent = `Last saved ${shortDay(backupState.at).toLowerCase() === 'today' ? 'today' : shortDay(backupState.at)} at ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} to Documents/Nudge/${backupState.file}. Nudge saves after every change, and the file stays even if you uninstall the app. Your key is never included.`;
  } else if (backupState.error) {
    el.textContent = `Automatic backup isn't working on this phone (${backupState.error.slice(0, 80)}). Use "Save a copy" instead.`;
  } else {
    el.textContent = 'Once you have a note, Nudge saves your list to Documents/Nudge after every change. The file stays even if you uninstall the app.';
  }
}

async function restoreFromFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { return toast("That file isn't a Nudge backup"); }
  if (data?.app !== 'nudge' || !Array.isArray(data.items)) return toast("That file isn't a Nudge backup");
  const byId = new Map(items.map((i) => [i.id, i]));
  let added = 0;
  for (const it of data.items) {
    if (!it?.id || !it.text) continue;
    const cur = byId.get(it.id);
    const stamp = (x) => x.updatedAt || x.doneAt || x.createdAt || '';
    if (!cur) { byId.set(it.id, it); added++; }
    else if (stamp(it) > stamp(cur)) byId.set(it.id, it);
  }
  items = [...byId.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  if (data.settings?.times?.length === 3 && !(await Preferences.get({ key: 'settings' })).value) settings.times = data.settings.times;
  await saveSettings();
  closeSheets();
  await commit();
  toast(added ? `Restored ${added} ${added === 1 ? 'item' : 'items'}` : 'Everything in that backup is already here');
}

/* ---------------- Import from screenshots ----------------
   Reads screenshots of a to-do / reminder list (e.g. an older copy of Nudge) and rebuilds the items. */
function importPrompt(count) {
  return `These ${count > 1 ? `${count} images are screenshots` : 'image is a screenshot'} of his previous reminder list (most likely an older copy of this same app, Nudge, possibly scrolled across several screenshots). Rebuild his list from ${count > 1 ? 'them' : 'it'}.
Today's date is ${todayStr()} (UTC${tzOffset()}).

How the Nudge screen is laid out: items sit in cards grouped under headings such as "On your mind today", "Tomorrow", or a date like "Tue, Oct 13", and a "Done" section at the bottom. Each card has the item text in bold, sometimes a grey detail line under it, sometimes a shaded box with a date and an update note, and coloured chips: "Follow up", "To do" or "Keep in mind", a person's name, and sometimes a time like "3:00 PM".

His current items (do not duplicate these):
${knownItems()}

Return one entry per card you can read:
- existing_id: the id of a matching current item if one exists, otherwise null.
- update: the text of the shaded update box if there is one, otherwise null.
- status: "done" if it is in the Done section or struck through, otherwise "open".
- text: the bold item text exactly as shown.
- kind: from the chip ("Follow up" -> "follow-up", "To do" -> "to-do", "Keep in mind" -> "keep in mind"); if no chip, choose the best fit.
- person: the person chip text, or null.
- context: the grey detail line, or null.
- start_date: YYYY-MM-DD from the heading it sits under ("On your mind today" -> today; "Tomorrow" -> tomorrow; a date heading -> that date in the current or next year). Default today.
- remind_at: if a time chip is shown, that time on the start date as ISO 8601 with offset ${tzOffset()}; otherwise null.
- event_at: if the card describes his own appointment at a stated time (e.g. "Interview at 4 PM"), that start time as ISO 8601 with offset; otherwise null.

If the same card appears in two overlapping screenshots, return it once. Skip anything that is not a list item (headers, buttons, banners, status bar). If the image is not a list at all, return an empty items list.
Also return "transcript": a plain-text list of what you read, one item per line.`;
}

// Shrinks a picked image so uploads stay small and fast.
function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error("Couldn't read that image"));
    r.readAsDataURL(file);
  });
}
async function imageToJpeg(file, max = 1600) {
  const src = await withTimeout(readAsDataUrl(file), 20000, "Couldn't read that image");
  const img = await withTimeout(new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error("Couldn't open that image"));
    im.src = src;
  }), 20000, "Couldn't open that image");
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85).split(',')[1];
}

let importCancelled = false;
let cancelImport = () => {};

async function importScreenshots(files) {
  files = files.slice(0, 10);
  if (!files.length) return;
  if (!settings.key.trim()) { openSettings(true); toast('Add your Gemini key first, then import'); return; }
  closeSheets();
  importCancelled = false;
  // Cancel stops waiting immediately, even mid-request.
  const cancelled = new Promise((_, rej) => { cancelImport = () => { importCancelled = true; rej(Object.assign(new Error('cancelled'), { cancelled: true })); }; });
  cancelled.catch(() => {});
  setRec('busy', 'Importing screenshots', 'Preparing…');
  $('#rec').classList.add('importing');
  const started = Date.now();
  let step = '';
  const show = (title, hint) => { step = title; $('#rec-time').textContent = title; if (hint) $('#rec-hint').textContent = hint; };
  $('#rec-state').textContent = 'Importing screenshots';
  const clock = setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000);
    $('#rec-state').textContent = `Importing screenshots · ${Math.floor(s / 60)}:${pad(s % 60)}`;
  }, 500);

  const totals = { created: 0, updated: 0 };
  const undos = [];
  const failed = [];
  try {
    for (let n = 0; n < files.length; n++) {
      if (importCancelled) break;
      const label = files.length > 1 ? `${n + 1} of ${files.length}` : '1 screenshot';
      show(label, 'Preparing the image…');
      try {
        const data = await Promise.race([imageToJpeg(files[n]), cancelled]);
        if (importCancelled) break;
        show(label, 'Gemini is reading it. Usually 10–30 seconds.');
        // Items found in earlier screenshots are part of the prompt, so overlaps aren't duplicated.
        const result = await Promise.race([understand([{ text: importPrompt(1) }, { inline_data: { mime_type: 'image/jpeg', data } }], 90000), cancelled]);
        if (importCancelled) break;
        const change = applyResult(result);
        totals.created += change.created; totals.updated += change.updated;
        undos.push(change.undo);
        await saveItems();
      } catch (e) {
        if (e?.cancelled) break;
        failed.push({ n: n + 1, msg: friendlyError(e) });
      }
    }
  } finally {
    clearInterval(clock);
    $('#rec').classList.remove('importing');
    hideRec();
  }
  await commit();
  const undoAll = async () => { for (const u of undos.reverse()) u(); await commit(); };
  const got = totals.created || totals.updated;
  if (importCancelled) toast(got ? `Stopped · kept ${changeSummary(totals)}` : 'Import cancelled', got ? 'Undo' : null, undoAll);
  else if (failed.length && !got) toast(`Import failed: ${failed[0].msg}`);
  else if (failed.length) toast(`Imported · ${changeSummary(totals)} · screenshot ${failed.map((f) => f.n).join(', ')} failed`, 'Undo', undoAll);
  else if (got) toast(`Imported · ${changeSummary(totals)}`, 'Undo', undoAll);
  else toast("Couldn't find any list items in those screenshots");
}

async function saveCopyNow() {
  // Hands a copy to Android's own "save file" flow, so it can go to Downloads, Drive, WhatsApp, etc.
  const blob = new Blob([JSON.stringify({ app: 'nudge', version: 1, exportedAt: new Date().toISOString(), items, settings: { times: settings.times } }, null, 1)], { type: 'application/json' });
  const name = `Nudge-backup-${todayStr()}.json`;
  try {
    const file = new File([blob], name, { type: 'application/json' });
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'Nudge backup' }); return; }
  } catch (e) { if (e?.name === 'AbortError') return; }
  await writeBackup();
  toast(backupState.at ? 'Saved to Documents/Nudge' : "Couldn't save a copy");
}

/* ---------------- Toast ---------------- */
let toastTimer;
function hideToast() {
  const el = $('#toast');
  if (el.hidden) return;
  el.classList.add('leaving');
  setTimeout(() => { el.hidden = true; el.classList.remove('leaving'); }, 130);
}
function toast(msg, actionLabel, action) {
  const el = $('#toast');
  $('#toast-msg').textContent = msg;
  const btn = $('#toast-action');
  btn.hidden = !actionLabel;
  btn.textContent = actionLabel || '';
  btn.onclick = async () => { hideToast(); await action?.(); };
  el.classList.remove('leaving');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, actionLabel ? 6000 : 3500);
}

/* ---------------- Capture flow ---------------- */
let timerInt;
let meterInt;
const BARS = 29;
const fmt = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
// The clock is set digit by digit in fixed-width boxes, so it doesn't shift as the numbers change.
const setClock = (ms) => { $('#rec-time').innerHTML = fmt(ms).split('').map((c) => `<span class="${c === ':' ? 'c' : 'd'}">${c}</span>`).join(''); $('#rec-time').setAttribute('aria-label', fmt(ms)); };

function startMeter() {
  const m = $('#meter');
  if (m.children.length !== BARS) m.innerHTML = '<i></i>'.repeat(BARS);
  const bars = [...m.children];
  const hist = new Array(BARS).fill(0);
  clearInterval(meterInt);
  meterInt = setInterval(() => {
    hist.shift(); hist.push(meterLevel);
    meterLevel *= 0.6;
    // Newest sound in the middle, spreading outwards.
    const mid = (BARS - 1) / 2;
    bars.forEach((b, i) => {
      const v = hist[BARS - 1 - Math.round(Math.abs(i - mid) * 2)] || 0;
      b.style.height = `${Math.round(6 + v * 64)}px`;
    });
  }, 90);
}
const stopMeter = () => clearInterval(meterInt);

function setRec(state, label, hint) {
  const ov = $('#rec');
  ov.hidden = false;
  ov.classList.toggle('paused', state === 'paused');
  ov.classList.toggle('busy', state === 'busy');
  if (state !== 'busy') ov.classList.remove('importing');
  $('#dock').hidden = true;
  if (label) $('#rec-state').textContent = label;
  if (hint) $('#rec-hint').textContent = hint;
}
function hideRec() {
  $('#rec').hidden = true;
  $('#dock').hidden = false;
  stopMeter();
}

function showRecording() {
  setRec('live', 'Listening', 'Talk it through. Who, what, and when if it matters.');
  clearInterval(timerInt);
  const tick = () => {
    const ms = sessionMs();
    setClock(ms);
    if (ms >= MAX_MS) finishCapture();
  };
  tick(); timerInt = setInterval(tick, 250);
  startMeter();
  setTimeout(() => $('#rec-stop').focus(), 50);
}

function showPaused(reason) {
  clearInterval(timerInt);
  stopMeter();
  setRec('paused', 'Paused', reason || 'Paused when you left the app. Nothing has been sent. Carry on where you stopped, or finish now.');
  setClock(sessionMs());
  setTimeout(() => $('#rec-resume').focus(), 50);
}

async function beginCapture() {
  if (!settings.key.trim()) { openSettings(true); toast('Add your Gemini key first'); return; }
  if (session) { if (!session.live) showPaused(); return; }
  try {
    await startMic();
  } catch (e) {
    session = null;
    if (/NotAllowed|Permission|denied/i.test(`${e?.name} ${e?.message}`)) openSheet('#mic-sheet');
    else toast("Couldn't start the microphone. Another app may be using it.");
    return;
  }
  showRecording();
}

async function resumeCapture() {
  try {
    await startMic();
  } catch (e) {
    toast("Couldn't start the microphone. Another app may be using it.");
    return;
  }
  await clearDraft();
  showRecording();
}

// Called when the app is sent to the background mid-recording (screen off, call, app switch).
async function pauseCapture() {
  if (!session?.live) return;
  await stopMic();
  showPaused();
  await saveDraft();
  notifyNow('Recording paused', `Your ${dur(Math.floor(sessionMs() / 1000))} recording is safe. Open Nudge to carry on or finish.`);
}

async function finishCapture() {
  if (!session) return;
  clearInterval(timerInt);
  stopMeter();
  setRec('busy', 'Saving', 'Keeping it safe on your phone first.');
  $('#rec-time').textContent = 'One moment';
  let audio = null;
  try { audio = await stopRecording(); } catch (e) { console.error(e); }
  hideRec();
  if (!audio) { toast('That was too short to sort. Try again and talk a little longer.'); return; }
  try {
    await queueRecording(audio);
  } catch (e) {
    toast(`Couldn't save the recording: ${friendlyError(e)}`);
  }
}

async function cancelCapture() {
  clearInterval(timerInt);
  const hadAudio = sessionMs() > 3000;
  await stopMic();
  session = null;
  await clearDraft();
  hideRec();
  if (hadAudio) toast('Recording discarded');
}

function friendlyError(e) {
  const m = String(e?.message || e);
  if (/api key|API_KEY|permission|403|400/i.test(m) && /key/i.test(m)) return 'Your Gemini key was refused. Check it in Settings.';
  if (/quota|429|rate/i.test(m)) return 'Gemini is busy or over the free limit. Try again in a minute.';
  if (/fetch|network|Failed/i.test(m)) return 'No connection. Try again when you are online.';
  return m.length > 120 ? m.slice(0, 117) + '…' : m;
}

/* ---------------- Sheets ---------------- */
function openSheet(id) {
  hideToast(); closeMenu();
  document.querySelectorAll('dialog.sheet[open]').forEach((d) => { if (`#${d.id}` !== id) d.close(); });
  const d = $(id);
  d.classList.remove('closing');
  if (!d.open) d.showModal();
}
function closeSheet(d) {
  if (!d?.open || d.classList.contains('closing')) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { d.close(); return; }
  d.classList.add('closing');
  d.addEventListener('animationend', () => { d.classList.remove('closing'); d.close(); }, { once: true });
}
function closeSheets() { document.querySelectorAll('dialog.sheet[open]').forEach(closeSheet); }

/* ---------------- Gemini key check ---------------- */
async function checkKey(key) {
  if (!key) return { ok: false, msg: 'Paste your key first.' };
  try {
    const res = await withTimeout(fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': key } }), 15000, 'timeout');
    if (res.ok || res.status === 429) return { ok: true };
    if (res.status === 400 || res.status === 401 || res.status === 403) return { ok: false, msg: "Google didn't accept this key. Copy it again from AI Studio; part of it may be missing." };
    return { ok: false, unsure: true, msg: `Google answered with an error (${res.status}). Try again in a minute.` };
  } catch {
    return { ok: false, unsure: true, msg: "Couldn't reach Google to check it. Your connection may be off." };
  }
}

function setFieldState(field, hint, state, msg, fallback) {
  field.classList.toggle('invalid', state === 'bad');
  hint.classList.toggle('err', state === 'bad');
  hint.textContent = msg || fallback;
}

/* ---------------- Notifications permission ---------------- */
async function refreshNotifPerm() {
  try {
    const p = await LocalNotifications.checkPermissions();
    notifPerm = p.display || 'unknown';
  } catch { notifPerm = 'unknown'; }
  if (notifPerm === 'prompt-with-rationale') notifPerm = 'prompt';
}

async function renderNotifStatus() {
  const st = $('#notif-state');
  const text = $('#notif-text');
  if (!st) return;
  await refreshNotifPerm();
  const times = settings.times.map(clock);
  if (notifPerm === 'granted') { st.className = 'state ok'; st.textContent = 'On'; text.textContent = `Check-ins at ${times[0]}, ${times[1]} and ${times[2]}.`; }
  else if (notifPerm === 'denied') { st.className = 'state bad'; st.textContent = 'Blocked'; text.textContent = 'Turn them on in Android Settings → Apps → Nudge → Notifications.'; }
  else { st.className = 'state off'; st.textContent = 'Off'; text.textContent = "Not allowed yet, so check-ins won't arrive."; }
  $('#set-notif').hidden = notifPerm === 'granted' || notifPerm === 'denied';
  $('#set-exact').hidden = true;
  if (isNative && notifPerm === 'granted') {
    try { const s = await LocalNotifications.checkExactNotificationSetting(); $('#set-exact').hidden = s.exact_alarm === 'granted'; } catch {}
  }
}

/* ---------------- Appearance ---------------- */
// 'system' follows the phone; 'light' or 'dark' fix it. Also kept in localStorage so the page paints right from the start.
function applyTheme(theme = settings.theme || 'system') {
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme; else delete root.dataset.theme;
  try { localStorage.setItem('nudge-theme', theme); } catch {}
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => { m.setAttribute('content', dark ? '#12110e' : '#f5f2eb'); m.removeAttribute('media'); });
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => applyTheme());

/* ---------------- Settings page ---------------- */
const KEY_HINT = 'Free from Google AI Studio. It stays on this phone and only goes to Google.';
let keyTimer;
let keyRun = 0;
async function verifySettingsKey() {
  const input = $('#set-key');
  const key = input.value.replace(/\s+/g, '');
  if (input.value !== key) input.value = key;
  const run = ++keyRun;
  if (!key) { setFieldState($('#key-field'), $('#key-hint'), null, '', KEY_HINT); if (await saveSettingsForm()) toast('Key removed'); return; }
  if (key === settings.key && $('#key-hint').dataset.state === 'ok') return;
  setFieldState($('#key-field'), $('#key-hint'), null, 'Checking with Google…');
  const r = await checkKey(key);
  if (run !== keyRun) return;
  $('#key-hint').dataset.state = r.ok ? 'ok' : (r.unsure ? 'unsure' : 'bad');
  if (r.ok) { setFieldState($('#key-field'), $('#key-hint'), 'ok', 'Key works. Saved on this phone.'); await saveSettingsForm(); }
  else if (r.unsure) { setFieldState($('#key-field'), $('#key-hint'), null, `Saved. ${r.msg}`); await saveSettingsForm(); }
  else setFieldState($('#key-field'), $('#key-hint'), 'bad', r.msg);
}

let settingsFrom = null;
function openSettings(focusKey = false) {
  closeSheets(); closeMenu(); hideToast();
  settingsFrom = document.activeElement;
  $('#set-key').value = settings.key;
  $('#set-key').type = 'password'; $('#key-show').textContent = 'Show';
  $('#key-hint').dataset.state = settings.key ? 'ok' : '';
  setFieldState($('#key-field'), $('#key-hint'), null, '', KEY_HINT);
  settings.times.forEach((t, n) => ($(`#set-t${n}`).value = t));
  renderBackupStatus();
  renderCalendarStatus();
  renderNotifStatus();
  document.querySelectorAll('input[name="theme"]').forEach((r) => (r.checked = r.value === (settings.theme || 'system')));
  const pg = $('#settings');
  pg.classList.remove('closing');
  pg.hidden = false;
  pg.scrollTop = 0;
  setTimeout(() => (focusKey && !settings.key ? $('#set-key') : $('#settings-back')).focus(), 60);
}

async function saveSettingsForm() {
  const before = JSON.stringify([settings.key, settings.times]);
  const key = $('#set-key').value.replace(/\s+/g, '');
  // A key Google refused is never saved over a working one.
  if ($('#key-hint').dataset.state !== 'bad') settings.key = key;
  settings.times = [0, 1, 2].map((n) => $(`#set-t${n}`).value || DEFAULTS.times[n]);
  if (JSON.stringify([settings.key, settings.times]) === before) return false;
  await saveSettings();
  render(); reschedule();
  return true;
}

async function closeSettings() {
  const pg = $('#settings');
  if (pg.hidden) return;
  await saveSettingsForm();
  const done = () => { pg.hidden = true; pg.classList.remove('closing'); settingsFrom?.focus?.(); };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return done();
  pg.classList.add('closing');
  pg.addEventListener('animationend', done, { once: true });
}

/* ---------------- First run ---------------- */
let obStep = 0;
function showOnboardStep(n) {
  obStep = n;
  document.querySelectorAll('#onboard .step').forEach((s) => (s.hidden = Number(s.dataset.step) !== n));
  document.querySelectorAll('#ob-steps i').forEach((d, i) => d.classList.toggle('on', i === n));
  $('#ob-skip').hidden = n === 2;
  if (n === 2) {
    settings.times.forEach((t, i) => ($(`#ob-t${i}`).textContent = clock(t)));
    $('#ob-notif-note').textContent = isNative ? 'Android will ask you to confirm.' : 'Notifications only work in the Android app.';
  }
  const step = document.querySelector(`#onboard .step[data-step="${n}"]`);
  setTimeout(() => (n === 1 ? $('#ob-key') : step.querySelector('h1'))?.focus?.({ preventScroll: true }), 80);
}
function openOnboarding() {
  $('#onboard').hidden = false;
  $('#home').setAttribute('aria-hidden', 'true');
  $('#dock').hidden = true;
  showOnboardStep(settings.key ? 2 : 0);
}
async function finishOnboarding() {
  settings.onboarded = true;
  await saveSettings();
  $('#onboard').hidden = true;
  $('#home').removeAttribute('aria-hidden');
  $('#dock').hidden = false;
  render();
  await reschedule();
  $('#mic-btn').focus();
}

/* ---------------- Item sheet ---------------- */
let editingId = null;
function openItem(id) {
  const i = items.find((x) => x.id === id);
  if (!i) return;
  editingId = id;
  $('#item-edit').value = i.text;
  $('#item-date').value = i.startDate;
  $('#item-at').value = i.remindAt ? localIso(new Date(i.remindAt)).slice(0, 16) : '';
  $('#item-clear-time').hidden = !i.remindAt;
  $('#item-tomorrow').hidden = i.done;
  const story = [{ at: i.createdAt, note: `First noted: ${i.origin || i.text}` }, ...(i.history || [])];
  $('#item-history').innerHTML = story.length > 1
    ? `<div class="field"><span>How this has developed</span><ol class="timeline">${story.map((h) => `<li><span class="when">${shortDay(h.at)}</span>${esc(h.note)}</li>`).join('')}</ol></div>`
    : '';
  openSheet('#item-sheet');
}

async function moveToTomorrow(it) {
  it.startDate = ymd(addDays(new Date(), 1));
  if (it.remindAt && new Date(it.remindAt) < addDays(new Date(new Date().setHours(23, 59, 0, 0)), 0)) it.remindAt = null;
  await commit();
  toast('Moved to tomorrow');
}
async function deleteItem(id) {
  const idx = items.findIndex((x) => x.id === id);
  if (idx < 0) return;
  lastDeleted = { item: items[idx], idx };
  items.splice(idx, 1);
  await commit();
  toast('Note deleted', 'Undo', async () => { items.splice(lastDeleted.idx, 0, lastDeleted.item); await commit(); });
}

/* ---------------- Wire up ---------------- */
function bind() {
  $('#mic-btn').onclick = beginCapture;
  $('#rec-stop').onclick = finishCapture;
  $('#rec-cancel').onclick = cancelCapture;
  $('#rec-cancel-top').onclick = cancelCapture;
  $('#rec-resume').onclick = resumeCapture;
  $('#rec-busy-cancel').onclick = () => cancelImport();
  $('#rec-finish').onclick = finishCapture;
  $('#open-settings').onclick = () => openSettings();
  $('#settings-back').onclick = closeSettings;
  const openType = () => { $('#type-input').value = ''; openSheet('#type-sheet'); setTimeout(() => $('#type-input').focus(), 60); };
  $('#type-btn').onclick = openType;
  $('#mic-type').onclick = openType;
  $('#mic-retry').onclick = () => { closeSheets(); beginCapture(); };

  document.querySelectorAll('dialog.sheet').forEach((d) => {
    d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) closeSheet(d); });
    d.addEventListener('cancel', (e) => { e.preventDefault(); closeSheet(d); });
  });

  $('#type-send').onclick = async () => {
    const txt = $('#type-input').value.trim();
    if (!txt) { $('#type-input').focus(); return; }
    if (!settings.key.trim()) { closeSheets(); openSettings(true); toast('Add your Gemini key first'); return; }
    const btn = $('#type-send');
    btn.disabled = true; btn.innerHTML = '<span class="spinner" aria-hidden="true"></span>Sorting';
    try {
      const result = await understand([{ text: `${prompt(false)}\n\nThe note:\n${txt}` }]);
      const change = applyResult(result, txt);
      closeSheets();
      await commit();
      if (change.created || change.updated) toast(changeSummary(change), 'Undo', async () => { change.undo(); await commit(); });
      else toast("Didn't find anything to remember in that");
    } catch (e) { toast(friendlyError(e)); }
    btn.disabled = false; btn.textContent = 'Add';
  };

  $('#notices').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="add-key"]')) openSettings(true);
  });

  $('#list').addEventListener('click', async (e) => {
    if (e.target.closest('[data-act="restore"]')) { $('#restore-input').click(); return; }
    if (e.target.closest('[data-act="import-shots"]')) { $('#shots-input').click(); return; }
    const jb = e.target.closest('[data-job-act]');
    if (jb) {
      const id = jb.closest('[data-job]').dataset.job;
      if (jb.dataset.jobAct === 'retry') { const j = jobs.find((x) => x.id === id); if (j) processJob(j); }
      else discardJob(id);
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (btn.dataset.act === 'toggle-done') { doneOpen = !doneOpen; render(); return; }
    if (btn.dataset.act === 'clear-done') {
      const removed = items.filter((i) => i.done);
      items = items.filter((i) => !i.done);
      await commit();
      toast(`Cleared ${removed.length} from History`, 'Undo', async () => { items = [...items, ...removed]; await commit(); });
      return;
    }
    const card = btn.closest('.card');
    const id = card?.dataset.id;
    const it = items.find((x) => x.id === id);
    if (!it) return;
    if (btn.dataset.act === 'toggle') {
      it.done = !it.done; it.doneAt = it.done ? new Date().toISOString() : null;
      card.classList.toggle('done', it.done);
      btn.setAttribute('aria-checked', String(it.done));
      card.classList.add('leaving');
      await new Promise((r) => setTimeout(r, 240));
      if (it.done) toast('Moved to History', 'Undo', async () => { it.done = false; it.doneAt = null; await commit(); });
      else toast('Back on your list', 'Undo', async () => { it.done = true; it.doneAt = new Date().toISOString(); await commit(); });
      await commit();
    } else if (btn.dataset.act === 'edit') openItem(id);
    else if (btn.dataset.act === 'menu') {
      openMenu(btn, [
        { k: 'edit', label: 'Edit', icon: 'edit', run: () => openItem(id) },
        ...(it.done ? [] : [{ k: 'later', label: 'Move to tomorrow', icon: 'later', run: () => moveToTomorrow(it) }]),
        '-',
        { k: 'del', label: 'Delete', icon: 'trash', danger: true, run: () => deleteItem(id) },
      ]);
    }
  });

  $('#item-save').onclick = async () => {
    const it = items.find((x) => x.id === editingId);
    if (!it) return closeSheets();
    it.text = $('#item-edit').value.trim() || it.text;
    it.startDate = $('#item-date').value || it.startDate;
    const at = $('#item-at').value;
    it.remindAt = at ? new Date(at).toISOString() : null;
    it.updatedAt = new Date().toISOString();
    closeSheets(); await commit();
    toast('Saved');
  };
  $('#item-clear-time').onclick = () => { $('#item-at').value = ''; $('#item-clear-time').hidden = true; };
  $('#item-tomorrow').onclick = async () => {
    const it = items.find((x) => x.id === editingId);
    closeSheets();
    if (it) await moveToTomorrow(it);
  };
  $('#item-delete').onclick = async () => { closeSheets(); await deleteItem(editingId); };

  // Settings: changes save as you go, and again when you leave the page.
  ['#set-t0', '#set-t1', '#set-t2'].forEach((s) => $(s).addEventListener('change', async () => { if (await saveSettingsForm()) { renderNotifStatus(); toast('Saved'); } }));
  // A pasted key is saved and confirmed with Google straight away; only a refusal needs the user's attention.
  $('#set-key').addEventListener('input', () => { clearTimeout(keyTimer); keyTimer = setTimeout(verifySettingsKey, 700); });
  $('#set-key').addEventListener('change', () => { clearTimeout(keyTimer); verifySettingsKey(); });
  $('#key-show').onclick = () => {
    const k = $('#set-key'); const show = k.type === 'password';
    k.type = show ? 'text' : 'password';
    $('#key-show').textContent = show ? 'Hide' : 'Show';
    $('#key-show').setAttribute('aria-label', show ? 'Hide key' : 'Show key');
  };
  $('#set-notif').onclick = async () => { await setupNotifications(true); await renderNotifStatus(); render(); reschedule(); };
  document.querySelectorAll('input[name="theme"]').forEach((r) => r.addEventListener('change', async () => {
    settings.theme = r.value; applyTheme(); await saveSettings();
  }));
  $('#cal-connect').onclick = connectCalendar;
  $('#cal-disconnect').onclick = disconnectCalendar;
  $('#cal-change').onclick = openCalendarPicker;
  $('#cal-save').onclick = saveCalendarChoice;
  $('#set-restore').onclick = () => $('#restore-input').click();
  $('#set-shots').onclick = () => $('#shots-input').click();
  $('#shots-input').onchange = async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    $('#settings').hidden = true;
    await importScreenshots(files);
  };
  $('#set-backup').onclick = saveCopyNow;
  $('#restore-input').onchange = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) { $('#settings').hidden = true; await restoreFromFile(f); }
  };
  $('#set-exact').onclick = async () => {
    if (!isNative) return toast('Only in the Android app');
    try {
      const s = await LocalNotifications.checkExactNotificationSetting();
      if (s.exact_alarm === 'granted') return toast('On-time alerts are already allowed');
      await LocalNotifications.changeExactNotificationSetting();
    } catch { toast('Not needed on this phone'); }
  };
  $('#set-test').onclick = async () => {
    if (!isNative) return toast('Only in the Android app');
    await setupNotifications(true);
    await LocalNotifications.schedule({ notifications: [{ id: 999, title: 'Nudge works', body: 'This is how your check-ins will look.', channelId: 'nudges', schedule: { at: new Date(Date.now() + 3000), allowWhileIdle: true } }] });
    toast('Sending one in 3 seconds');
  };

  // First run
  document.querySelectorAll('#onboard [data-next]').forEach((b) => (b.onclick = () => showOnboardStep(obStep + 1)));
  $('#ob-skip').onclick = finishOnboarding;
  $('#ob-done').onclick = finishOnboarding;
  $('#ob-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#ob-key-save').click(); });
  $('#ob-key-save').onclick = async () => {
    const b = $('#ob-key-save');
    const key = $('#ob-key').value.replace(/\s+/g, '');
    b.disabled = true; b.innerHTML = '<span class="spinner" aria-hidden="true"></span>Connecting';
    const r = await checkKey(key);
    b.disabled = false; b.textContent = 'Continue';
    if (!r.ok && !r.unsure) { setFieldState($('#ob-key-field'), $('#ob-key-hint'), 'bad', r.msg); $('#ob-key').focus(); return; }
    settings.key = key; await saveSettings();
    if (r.unsure) toast(`${r.msg} Saved it anyway.`);
    showOnboardStep(2);
  };
  $('#ob-notif').onclick = async () => { await setupNotifications(true); await refreshNotifPerm(); await finishOnboarding(); };

  // Android back: close the top-most layer first, never lose a recording.
  App.addListener('backButton', () => {
    if (menuEl) return closeMenu();
    const sheet = document.querySelector('dialog.sheet[open]');
    if (sheet) return closeSheet(sheet);
    if (!$('#settings').hidden) return closeSettings();
    if (!$('#onboard').hidden && obStep > 0 && obStep < 2) return showOnboardStep(obStep - 1);
    if (!$('#rec').hidden) return; // finish or discard explicitly
    App.minimizeApp();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menuEl) { closeMenu(); return; } if (e.key === 'Escape' && !$('#settings').hidden && !document.querySelector('dialog.sheet[open]') && !menuEl) closeSettings(); });

  const net = () => { const was = offline; offline = navigator.onLine === false; render(); if (was && !offline) retryJobs(); };
  window.addEventListener('online', net);
  window.addEventListener('offline', net);

  App.addListener('appStateChange', ({ isActive }) => {
    appActive = isActive;
    if (!isActive && session?.live) pauseCapture(); // screen off / call / app switch: pause, never send half a note
    if (isActive) {
      refreshNotifPerm().then(render);
      refreshCalendar().then(() => { render(); reschedule(); syncCalendar(); });
      retryJobs();
    }
  });
}

(async function init() {
  await load();
  applyTheme();
  await loadJobs();
  await loadBackupState();
  bind();
  const firstRun = !settings.key.trim() && !items.length && !settings.onboarded;
  await setupNotifications(!firstRun);
  render();
  if (firstRun) openOnboarding();
  if (await loadDraft()) showPaused('You have an unfinished recording from earlier. Nothing has been sent. Carry on where you stopped, or finish now.');
  retryJobs();
  await refreshCalendar();
  render();
  await reschedule();
  scheduleBackup();
  syncCalendar();
})();
