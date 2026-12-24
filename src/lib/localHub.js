// Offline SOS through the barangay WiFi hub (re-oral proposal, Dec 2026).
//
// The barangay hall has an LTE WiFi router on a UPS, and a laptop on that WiFi runs
// wifi-hub/server.mjs from the website repo. When the phone cannot reach Supabase (no load,
// no signal, or the router's mobile data is down) the SOS goes to that laptop over the local
// WiFi instead. The hall sees it at once, and the laptop uploads it when internet comes back.
//
// Finding the hub (auto IP, Dec 2026): the phone finds the hall laptop by itself on any router.
// It first tries the last address that worked (or one typed in Profile > Barangay WiFi hub), and
// if that doesn't answer it asks every address on the phone's own WiFi (for example
// 192.168.1.1 to 192.168.1.254) "are you a PriorityCare hub?" on port 8787. The first hub that
// answers is remembered, so the next SOS goes straight there. Nobody has to type an IP address.
// When a whole WiFi has no hub, it is not searched again for a minute (it saves battery), except for
// something a person pressed: an SOS, a cancel, Find hall and Connect to hall always search.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Network from 'expo-network';

const KEY = 'pc.localHub.v1'; // an address typed by hand (optional)
const FOUND_KEY = 'pc.localHub.found.v1'; // the last address where a hub answered
const ENV_URL = process.env.EXPO_PUBLIC_LOCAL_HUB_URL || '';
const PORT = 8787;
// Only a first guess now. Keep in step with HUB_FIXED_IP in wifi-hub/server.mjs (website repo).
export const DEFAULT_HUB_URL = 'http://192.168.254.100:8787';
// Home and LTE routers used in the Philippines, tried when the phone can't tell its own WiFi address.
const COMMON_NETS = ['192.168.254', '192.168.1', '192.168.0', '192.168.8', '192.168.100', '192.168.18'];

export function cleanHubUrl(text) {
  let url = String(text || '').trim().replace(/\/+$/, '');
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  if (!/:\d+$/.test(url.replace(/^https?:\/\//i, ''))) url += ':8787';
  return url;
}

// The address typed by hand, '' when the phone finds the hub by itself.
export async function getTypedHubUrl() {
  return cleanHubUrl((await AsyncStorage.getItem(KEY).catch(() => null)) || '');
}

// Saves a typed address ('' = find the hub by itself) and forgets the last found one.
export async function setHubUrl(text) {
  const url = cleanHubUrl(text);
  if (url) await AsyncStorage.setItem(KEY, url);
  else await AsyncStorage.removeItem(KEY);
  await AsyncStorage.removeItem(FOUND_KEY).catch(() => {});
  lastGood = null;
  return url;
}

async function isHub(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(`${url}/api/ping`, { signal: ctrl.signal });
    const data = await res.json();
    return data?.hub === 'prioritycare' ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The networks to search: the phone's own WiFi (e.g. ['192.168.1']), the common router networks
// when the phone is on WiFi but can't tell its address, or [] when it is not on WiFi at all.
async function netsToSearch() {
  try {
    const state = await Network.getNetworkStateAsync();
    if (state.type !== Network.NetworkStateType.WIFI) return [];
    const ip = await Network.getIpAddressAsync();
    const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip || '');
    return m && ip !== '0.0.0.0' ? [m[1]] : COMMON_NETS;
  } catch {
    return COMMON_NETS;
  }
}

// Asks every address on one network at once (64 at a time); the first hub to answer wins.
// [HOW] Finding the hall laptop: first its last known address, then every address on this WiFi (port 8787). Nobody types an IP address.
async function scanNet(net) {
  const hosts = Array.from({ length: 254 }, (_, i) => i + 1);
  for (let i = 0; i < hosts.length; i += 64) {
    const batch = hosts.slice(i, i + 64).map((h) => `http://${net}.${h}:${PORT}`);
    const found = await Promise.all(batch.map(async (u) => ((await isHub(u, 900)) ? u : null)));
    const hit = found.find(Boolean);
    if (hit) return hit;
  }
  return null;
}

let lastGood = null; // { url, at } in memory, so a burst of calls doesn't ping again
let searching = null; // one search at a time
let searchNow = false; // someone pressed something: search even right after a miss
let lastMiss = { nets: null, at: 0 }; // the WiFi that had no hub, and when
const MISS_WAIT_MS = 60000;

// Finds the hub now. Returns its address, or null when no hub answers on this WiFi.
export async function findHub({ force = false } = {}) {
  if (force) searchNow = true;
  if (searching) return searching;
  searching = (async () => {
    const typed = await getTypedHubUrl();
    const found = cleanHubUrl((await AsyncStorage.getItem(FOUND_KEY).catch(() => null)) || '');
    const known = [...new Set([typed, found, cleanHubUrl(ENV_URL), DEFAULT_HUB_URL].filter(Boolean))];
    const answers = await Promise.all(known.map((u) => isHub(u, 1500)));
    const knownHit = known.find((u, i) => answers[i]);
    if (knownHit) return knownHit;
    const nets = await netsToSearch();
    if (!searchNow && lastMiss.nets === nets.join() && Date.now() - lastMiss.at < MISS_WAIT_MS) return null;
    for (const net of nets) {
      const hit = await scanNet(net);
      if (hit) return hit;
    }
    lastMiss = { nets: nets.join(), at: Date.now() };
    return null;
  })();
  try {
    const url = await searching;
    if (url) {
      lastGood = { url, at: Date.now() };
      await AsyncStorage.setItem(FOUND_KEY, url).catch(() => {});
    }
    return url;
  } finally {
    searching = null;
    searchNow = false;
  }
}

// The hub that answers right now, or null. Checked at most every 30 seconds; when the hub doesn't
// answer at its last address, the phone looks for it on the WiFi.
export async function reachableHub(options) {
  if (lastGood && Date.now() - lastGood.at < 30000) return lastGood.url;
  return findHub(options);
}

// The hub address to use. Falls back to the last known address so callers can still show
// "Could not reach the barangay WiFi hub" when there is no hub at all.
export async function getHubUrl(options) {
  const url = await reachableHub(options);
  if (url) return url;
  const typed = await getTypedHubUrl();
  const found = await AsyncStorage.getItem(FOUND_KEY).catch(() => null);
  return cleanHubUrl(typed || found || ENV_URL || DEFAULT_HUB_URL);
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
// [HOW] SOS over the hall WiFi: a normal HTTP request to the laptop on the same router, so no internet is needed. Each SOS has its own id, so sending it twice counts once.
export async function sendSosToHub({ profile, type, coords, note, headcount, withMembers }) {
  const url = await getHubUrl({ force: true });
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

// ---------- Rescuers: connect to the hall (rescuers offline, step 2) ----------
// The hub lets a rescuer phone in when it answers the hub's question with the rescuer's hall code, by itself
// (src/lib/hallConnect.js [HALL-CODE]), or when the hall staff press Allow on the laptop. The hub then
// recognises the phone by a random token kept here (one per hub address and account).
const RESCUER_KEY = 'pc.localHub.rescuer.v1';

async function readRescuerToken(uid) {
  const saved = JSON.parse((await AsyncStorage.getItem(RESCUER_KEY).catch(() => null)) || 'null');
  // Never connected to a hall: answer without searching the WiFi for one.
  if (!saved || saved.uid !== uid) return { url: null, token: null };
  // The token belongs to the hub, not to its address, so it keeps working when the hub's IP changes.
  return { url: await getHubUrl(), token: saved.token };
}

// profile: the signed-in rescuer. answerWith(question) = the answer made with the rescuer's hall code, or null.
// auto = the app does this by itself, nobody tapped Connect to hall.
// Returns the hub's answer: { status: 'allowed' | 'pending', name, team, ... }.
export async function connectRescuerToHub({ profile, device, answerWith, auto = false }) {
  const url = auto ? await reachableHub() : await getHubUrl({ force: true });
  if (!url) throw new Error('Could not find the hall hub. Are you on the barangay hall WiFi?');
  if (!profile?.uid) throw new Error('Your account details are not loaded yet.');
  // An older hub has no question to ask: then the staff press Allow.
  const question = answerWith ? (await hubFetch(`${url}/api/rescuer/question`, {}, 4000).catch(() => null))?.question : null;
  const answer = question ? answerWith(question) : null;
  if (auto && !answer) throw new Error('The hall laptop cannot check this phone by itself yet.');
  const data = await hubFetch(`${url}/api/rescuer/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid: profile.uid, device: device || '', ...(answer ? { question, answer } : {}), ...(auto ? { auto } : {}) }),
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
  const url = await getHubUrl({ force: true });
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
// [HOW] Offline queue (store and forward): a rescuer's steps are saved on the phone and sent by themselves once the hall is reachable again.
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
