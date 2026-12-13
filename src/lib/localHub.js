// Offline SOS through the barangay WiFi hub (re-oral proposal, Dec 2026).
//
// The barangay hall has an LTE WiFi router on a UPS, and a laptop on that WiFi runs
// wifi-hub/server.mjs from the website repo. When the phone cannot reach Supabase (no load,
// no signal, or the router's mobile data is down) the SOS goes to that laptop over the local
// WiFi instead. The hall sees it at once, and the laptop uploads it when internet comes back.
//
// The hub address comes from Profile > Barangay WiFi hub when set, else EXPO_PUBLIC_LOCAL_HUB_URL,
// else DEFAULT_HUB_URL: the address the hall reserves for the hub laptop in its router, so
// residents never have to type anything. Example: http://192.168.254.100:8787
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'pc.localHub.v1';
const ENV_URL = process.env.EXPO_PUBLIC_LOCAL_HUB_URL || '';
// Keep in step with HUB_FIXED_IP in wifi-hub/server.mjs (website repo).
export const DEFAULT_HUB_URL = 'http://192.168.254.100:8787';

export function cleanHubUrl(text) {
  let url = String(text || '').trim().replace(/\/+$/, '');
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  if (!/:\d+$/.test(url.replace(/^https?:\/\//i, ''))) url += ':8787';
  return url;
}

export async function getHubUrl() {
  const saved = await AsyncStorage.getItem(KEY).catch(() => null);
  return cleanHubUrl(saved || ENV_URL || DEFAULT_HUB_URL);
}

export async function setHubUrl(text) {
  const url = cleanHubUrl(text);
  if (url) await AsyncStorage.setItem(KEY, url);
  else await AsyncStorage.removeItem(KEY);
  return url;
}

async function hubFetch(url, options = {}, ms = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `The hub answered with error ${res.status}.`);
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The barangay WiFi hub did not answer in time.');
    if (/network request failed|fetch failed/i.test(e.message || '')) {
      throw new Error('Could not reach the barangay WiFi hub. Are you connected to the barangay hall WiFi?');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Returns {hub:'prioritycare', name, paired, online} or throws.
export async function pingHub(url) {
  const data = await hubFetch(`${cleanHubUrl(url)}/api/ping`, {}, 4000);
  if (data.hub !== 'prioritycare') throw new Error('That address is not a PriorityCare hub.');
  return data;
}

const reportId = () => `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// profile: the signed-in resident from useSession(). Throws if no hub is set or it can't be reached.
export async function sendSosToHub({ profile, type, coords, note, headcount, withMembers }) {
  const url = await getHubUrl();
  if (!url) throw new Error('No barangay WiFi hub is set up on this phone.');
  if (!profile?.uid || !profile?.contact_no) throw new Error('Your account details are not loaded yet.');
  const report = {
    id: reportId(),
    uid: profile.uid,
    contact: profile.contact_no,
    name: [profile.f_name, profile.l_name].filter(Boolean).join(' '),
    barangay: profile.resident?.barangay_name || '',
    type,
    note,
    lat: coords?.lat ?? null,
    lng: coords?.lng ?? null,
    headcount,
    with_members: withMembers || [],
    phone_ms: Date.now(),
  };
  return hubFetch(`${url}/api/sos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
  });
}

// ---------- Rescuers: "Connect to hall" (rescuers offline, step 2) ----------
// The hub only lets a rescuer phone in after the hall staff press Allow on the laptop. The hub
// then recognises the phone by a random token kept here (one per hub address and account).
const RESCUER_KEY = 'pc.localHub.rescuer.v1';

async function readRescuerToken(uid) {
  const url = await getHubUrl();
  const saved = JSON.parse((await AsyncStorage.getItem(RESCUER_KEY).catch(() => null)) || 'null');
  return saved && saved.url === url && saved.uid === uid ? { url, token: saved.token } : { url, token: null };
}

// profile: the signed-in rescuer. Returns the hub's answer: { status: 'pending', name, team, ... }.
export async function connectRescuerToHub({ profile, device }) {
  const url = await getHubUrl();
  if (!url) throw new Error('Type the hall hub address first, then press Save & test.');
  if (!profile?.uid) throw new Error('Your account details are not loaded yet.');
  const data = await hubFetch(`${url}/api/rescuer/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid: profile.uid, device: device || '' }),
  });
  await AsyncStorage.setItem(RESCUER_KEY, JSON.stringify({ url, uid: profile.uid, token: data.token }));
  return data;
}

// What the hall decided for this phone: { status: 'none'|'pending'|'allowed'|'denied'|'removed'|'expired', ... }.
export async function getRescuerHubStatus(profile) {
  const { url, token } = await readRescuerToken(profile?.uid);
  if (!url || !token) return { status: 'none' };
  try {
    return await hubFetch(`${url}/api/rescuer/me`, { headers: { 'X-Rescuer-Token': token } }, 4000);
  } catch (e) {
    if (/not asked to connect/i.test(e.message)) return { status: 'none' };
    throw e;
  }
}

export async function forgetRescuerHub() {
  await AsyncStorage.removeItem(RESCUER_KEY).catch(() => {});
}

// For the next steps: a call to the hub as this allowed rescuer.
export async function rescuerHubFetch(profile, path, options = {}, ms = 5000) {
  const { url, token } = await readRescuerToken(profile?.uid);
  if (!url || !token) throw new Error('This phone is not connected to the hall yet. Open Profile and tap Connect to hall.');
  return hubFetch(`${url}${path}`, { ...options, headers: { ...(options.headers || {}), 'X-Rescuer-Token': token } }, ms);
}

// The hall's answer to an SOS that went through the hub: { status: 'queued'|'synced'|..., hall: {status, text, at_ms} | null }.
export async function getHubSosStatus(sosId) {
  const url = await getHubUrl();
  if (!url || !sosId) throw new Error('No barangay WiFi hub is set up on this phone.');
  return hubFetch(`${url}/api/sos/${encodeURIComponent(sosId)}`, {}, 4000);
}

// The "Hall: Rescued at 5:02 PM" line the hub adds to the SOS note on the website.
export function hallLineFromNote(note) {
  const m = /(?:^|\n)Hall: ([^\n]+)/.exec(note || '');
  if (!m) return null;
  return `${/^Rescued/i.test(m[1]) ? '✅' : '🚑'} ${m[1]}`;
}
// The resident's own note, without the lines the hub adds.
export const noteWithoutHub = (note) =>
  String(note || '').split('\n').filter((l) => !/^(Hall: |Via WiFi hub|Via Bluetooth)/.test(l)).join('\n').trim();

// reason: 'self_evacuated' | 'threat_receded' | 'accidental'. alertId: the SOS as the website knows it;
// sosId: the report id of an SOS that went through the hub. Throws if the hub can't be reached.
export async function sendCancelToHub({ profile, reason, alertId, sosId }) {
  const url = await getHubUrl();
  if (!url) throw new Error('No barangay WiFi hub is set up on this phone.');
  if (!profile?.uid || !profile?.contact_no) throw new Error('Your account details are not loaded yet.');
  return hubFetch(`${url}/api/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: reportId(),
      uid: profile.uid,
      contact: profile.contact_no,
      name: [profile.f_name, profile.l_name].filter(Boolean).join(' '),
      barangay: profile.resident?.barangay_name || '',
      reason,
      alert_id: alertId || null,
      sos_id: sosId || null,
      phone_ms: Date.now(),
    }),
  });
}

// True when the error means the phone could not reach Supabase at all.
export const isNoConnection = (e) =>
  /no connection|network|fetch failed|failed to fetch|timed out|did not answer/i.test(e?.message || '');

// ---------- Rescue teams through the hall WiFi (rescuers offline, steps 4 to 6) ----------
// Claim and Give back need the hall laptop right now (first claim wins, so the phone must ask).
// On scene / Rescued / Brought to center are saved on this phone when the hall can't be reached,
// and sent by themselves the next time the phone reaches the hall. Each has its own id, so
// sending one twice never counts twice.
const TEAM_QUEUE_KEY = 'pc.localHub.teamQueue.v1';
const hubUnreachable = (e) => /could not reach|did not answer|network request failed/i.test(e?.message || '');
const postAsRescuer = (profile, path, body) => rescuerHubFetch(profile, path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export async function claimHallSos(profile, sosId) {
  return (await postAsRescuer(profile, '/api/rescuer/claim', { report_id: sosId, id: reportId() })).team;
}
export async function giveBackHallSos(profile, sosId, reason) {
  return (await postAsRescuer(profile, '/api/rescuer/giveback', { report_id: sosId, reason, id: reportId() })).team;
}

async function readTeamQueue() {
  try { return JSON.parse((await AsyncStorage.getItem(TEAM_QUEUE_KEY)) || '[]'); } catch { return []; }
}
const writeTeamQueue = (q) => AsyncStorage.setItem(TEAM_QUEUE_KEY, JSON.stringify(q)).catch(() => {});

// Updates still saved on this phone for this rescuer: [{ id, report_id, kind, center_name, created_ms }].
export async function savedFieldUpdates(profile) {
  return (await readTeamQueue()).filter((u) => u.uid === profile?.uid);
}

// kind: 'on_scene' | 'rescued' | 'brought' (brought needs center_id, center_name and headcount).
// Returns { sent: true, team } or { sent: false } when it was saved on the phone for later.
export async function sendFieldUpdate(profile, { sosId, kind, center_id, center_name, headcount }) {
  const item = { id: reportId(), uid: profile?.uid, report_id: sosId, kind, center_id, center_name, headcount, created_ms: Date.now() };
  try {
    const out = await postAsRescuer(profile, '/api/rescuer/update', item);
    return { sent: true, team: out.team };
  } catch (e) {
    if (!hubUnreachable(e)) throw e;
    await writeTeamQueue([...(await readTeamQueue()), item]);
    return { sent: false };
  }
}

// Sends what was saved on the phone. Returns { sent, refused: [{ kind, error }], left }.
let flushing = false;
export async function flushFieldUpdates(profile) {
  if (flushing || !profile?.uid) return { sent: 0, refused: [], left: 0 };
  flushing = true;
  const refused = []; let sent = 0;
  try {
    for (const item of (await readTeamQueue()).filter((u) => u.uid === profile.uid)) {
      try {
        await postAsRescuer(profile, '/api/rescuer/update', item);
        sent++;
      } catch (e) {
        if (hubUnreachable(e) || /not connected to the hall/i.test(e.message)) break; // try again later
        refused.push({ kind: item.kind, error: e.message }); // e.g. the hall gave it to another team
      }
      await writeTeamQueue((await readTeamQueue()).filter((u) => u.id !== item.id));
    }
  } finally {
    flushing = false;
  }
  return { sent, refused, left: (await savedFieldUpdates(profile)).length };
}

// Where the team is, for the hall map. At most every 30 seconds, and the hall only keeps it while
// the team has an SOS. Quietly does nothing off the hall WiFi.
let lastPositionMs = 0;
export const teamPositionDue = () => Date.now() - lastPositionMs >= 30000;
export async function sendTeamPosition(profile, coords) {
  if (!coords || coords.lat == null || Date.now() - lastPositionMs < 30000) return;
  lastPositionMs = Date.now();
  try { await postAsRescuer(profile, '/api/rescuer/position', { lat: coords.lat, lng: coords.lng, accuracy: coords.accuracy ?? null }); } catch { /* off the hall WiFi */ }
}
