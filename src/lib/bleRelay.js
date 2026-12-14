// Bluetooth SOS relay (Dec 2026). Android only, and only while the app is open.
//
// When a resident has no internet and cannot reach the barangay hall WiFi, the SOS goes out
// over Bluetooth Low Energy. Any nearby PriorityCare phone (with "Pass on nearby SOS" on in
// Profile) catches it, keeps it, and passes it on to the next phone, up to 3 phones in a chain.
// The first phone that reaches the hall WiFi hub or the internet delivers it. Each SOS has its
// own id, so the hall counts it once however many phones bring it.
//
// Phones that catch it send a tiny "heard" back, and once it is delivered a "delivered"
// message travels back the same way, so the sender sees "Heard by 2 nearby phones", then
// "Reached the barangay hall".
//
// The SOS is scrambled (AES) so Bluetooth scanner apps cannot read who needs help or where.
// The same key is in every copy of the app, so this hides it from strangers, it is not strong
// security. The hall laptop (wifi-hub/server.mjs) and the database (relay_ble_sos) unscramble it.
//
// What goes over the air (keep in step with wifi-hub/server.mjs and relay_ble_sos):
//   byte 0      = kind (1 SOS, 2 heard, 3 delivered) * 16 + hops so far (0 to 3)
//   SOS part A  = byte 0, id (6 bytes), scrambled account id (16 bytes)
//   SOS part B  = id (6 bytes), scrambled (13 bytes): "PC", lat * 1e6 (4), lng * 1e6 (4), type (1), headcount (1), minutes since sent (1)
//   heard       = byte 0, id (6 bytes), random token of the phone that heard it (4 bytes)
//   delivered   = byte 0, id (6 bytes), where (1 = hall, 2 = internet)
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import BleRelay from '../../modules/ble-relay';
import { supabase } from './supabase';
import { getHubUrl } from './localHub';

export const BLE_KEY = 'dcc98399d09ae1ce0280b2f4d9018bdb';
export const BLE_TYPES = ['FLOOD', 'FIRE', 'MEDICAL', 'TRAPPED', 'OTHER'];
const KIND = { SOS: 1, HEARD: 2, DELIVERED: 3 };
const MAX_HOPS = 3; // phones in a chain
const ROTATE_MS = 1500; // how long each message is broadcast before the next one
const DELIVER_EVERY_MS = 20000;
const RELAY_KEY = 'pc.ble.relayOn.v1';
const CARRY_KEY = 'pc.ble.carry.v1';
const OWN_KEY = 'pc.ble.own.v1';

// ---------- bytes ----------
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => Uint8Array.from((String(hex).match(/../g) || []).map((h) => parseInt(h, 16)));
const randomHex = (n) => toHex(Array.from({ length: n }, () => Math.floor(Math.random() * 256)));
const int32Hex = (v) => {
  const n = Math.round(v) >>> 0; // two's complement
  return n.toString(16).padStart(8, '0');
};
const hexInt32 = (hex) => {
  const n = parseInt(hex, 16);
  return n > 0x7fffffff ? n - 0x100000000 : n;
};
const byteHex = (v) => (Math.max(0, Math.min(255, Math.round(v))) | 0).toString(16).padStart(2, '0');
const ivFor = (id, part) => `5043${id}${part}00000000000000`;
const scramble = (id, part, hex) => BleRelay.aesCtr(BLE_KEY, ivFor(id, part), hex);

function makeSosPackets({ id, uid, lat, lng, type, headcount, hops = 0, ageMin = 0 }) {
  const uidHex = String(uid).replace(/-/g, '').toLowerCase();
  const a = byteHex(KIND.SOS * 16 + hops) + id + scramble(id, '01', uidHex);
  const plainB = '5043'
    + int32Hex(lat == null ? 0 : lat * 1e6) + int32Hex(lng == null ? 0 : lng * 1e6)
    + byteHex(Math.max(0, BLE_TYPES.indexOf(String(type || '').toUpperCase())))
    + byteHex(headcount || 1) + byteHex(Math.min(255, ageMin));
  return { a, b: id + scramble(id, '02', plainB) };
}
// A copy of an SOS with one more hop (the scrambled parts stay the same).
const withHops = (a, hops) => byteHex(KIND.SOS * 16 + hops) + a.slice(2);
const parseHead = (a) => {
  const b0 = parseInt(a.slice(0, 2), 16);
  return { kind: b0 >> 4, hops: b0 & 15, id: a.slice(2, 14), rest: a.slice(14) };
};

// For tests and for showing what a packet says. Not needed to relay.
export function readSosPackets(a, b) {
  const head = parseHead(a);
  if (head.kind !== KIND.SOS || !b || b.slice(0, 12) !== head.id) return null;
  const uidHex = scramble(head.id, '01', head.rest);
  const plain = scramble(head.id, '02', b.slice(12));
  if (plain.slice(0, 4) !== '5043') return null;
  const uid = `${uidHex.slice(0, 8)}-${uidHex.slice(8, 12)}-${uidHex.slice(12, 16)}-${uidHex.slice(16, 20)}-${uidHex.slice(20, 32)}`;
  return { id: head.id, hops: head.hops, uid, lat: hexInt32(plain.slice(4, 12)) / 1e6, lng: hexInt32(plain.slice(12, 20)) / 1e6,
           type: BLE_TYPES[parseInt(plain.slice(20, 22), 16)] || 'OTHER', headcount: parseInt(plain.slice(22, 24), 16) };
}

// ---------- state ----------
const engine = {
  running: false, profile: null, relayOn: true, token: randomHex(4),
  outbound: new Map(), // key -> { a, b, until }
  carry: [], // [{ id, a, b, hops, got_ms, delivered }]
  own: null, // { id, a, b, started_ms, heard: [], delivered: null | 'hall' | 'internet', cancelled }
  partial: new Map(), // id -> { a, b } while waiting for the other half
  rotateTimer: null, deliverTimer: null, rescanTimer: null, sub: null, rotateIndex: 0,
  listeners: new Set(), error: null,
};

const snapshot = () => ({
  available: Boolean(BleRelay),
  running: engine.running,
  listening: engine.running && engine.relayOn,
  relayOn: engine.relayOn,
  carrying: engine.carry.filter((c) => !c.delivered).length,
  own: engine.own && !engine.own.cancelled ? {
    id: engine.own.id, heard: engine.own.heard.length, delivered: engine.own.delivered, started_ms: engine.own.started_ms,
  } : null,
  error: engine.error,
});
const notify = () => { const s = snapshot(); engine.listeners.forEach((fn) => { try { fn(s); } catch { /* ignore */ } }); };
export function subscribeBle(fn) {
  engine.listeners.add(fn);
  fn(snapshot());
  return () => engine.listeners.delete(fn);
}
export const bleState = snapshot;

const saveCarry = () => AsyncStorage.setItem(CARRY_KEY, JSON.stringify(engine.carry.slice(0, 30))).catch(() => {});
const saveOwn = () => (engine.own ? AsyncStorage.setItem(OWN_KEY, JSON.stringify(engine.own)) : AsyncStorage.removeItem(OWN_KEY)).catch(() => {});

function broadcast(key, a, b, ms) { engine.outbound.set(key, { a, b: b || '', until: Date.now() + ms }); }

// ---------- permissions and the switch ----------
export const bleSupported = () => Boolean(BleRelay);

const blePermissionList = () => {
  const P = PermissionsAndroid.PERMISSIONS;
  return (Platform.Version >= 31
    ? [P.BLUETOOTH_SCAN, P.BLUETOOTH_ADVERTISE, P.BLUETOOTH_CONNECT, P.ACCESS_FINE_LOCATION]
    : [P.ACCESS_FINE_LOCATION]).filter(Boolean);
};

// Only checks, never shows a permission box. Used when the app opens: asking then would pop up at
// the same moment as other permission boxes (location), and on some phones (seen on a Huawei
// tablet) one of the two requests then never answers, which left the SOS button stuck.
export async function hasBlePermissions() {
  if (!BleRelay) return false;
  try {
    const all = await Promise.all(blePermissionList().map((p) => PermissionsAndroid.check(p)));
    return all.every(Boolean);
  } catch {
    return false;
  }
}

// Shows the permission box. Only after the person did something: pressed SOS, turned the switch
// on, or tapped "Allow Bluetooth" in Profile.
export async function ensureBlePermissions() {
  if (!BleRelay) return false;
  if (await hasBlePermissions()) return true;
  const wanted = blePermissionList();
  try {
    const got = await PermissionsAndroid.requestMultiple(wanted.filter(Boolean));
    return Object.values(got).every((v) => v === PermissionsAndroid.RESULTS.GRANTED);
  } catch {
    return false;
  }
}

export async function getRelayEnabled() {
  return (await AsyncStorage.getItem(RELAY_KEY).catch(() => null)) !== 'off';
}
export async function setRelayEnabled(on) {
  await AsyncStorage.setItem(RELAY_KEY, on ? 'on' : 'off').catch(() => {});
  engine.relayOn = Boolean(on);
  if (on) await ensureBlePermissions();
  notify();
}

// Profile's "Allow Bluetooth" button.
export async function allowBle() {
  await ensureBlePermissions();
  await restartBle();
}

// ---------- hearing ----------
function onPacket({ a, b }) {
  if (!a || a.length < 14) return;
  const head = parseHead(a);
  const now = Date.now();
  const own = engine.own && !engine.own.cancelled && engine.own.id === head.id ? engine.own : null;
  const carried = engine.carry.find((c) => c.id === head.id);

  if (head.kind === KIND.HEARD) {
    const token = head.rest.slice(0, 8);
    if (own && token && !own.heard.includes(token)) { own.heard.push(token); saveOwn(); notify(); }
    else if (carried && head.hops + 1 < MAX_HOPS && token !== engine.token) {
      broadcast(`heard:${head.id}:${token}`, byteHex(KIND.HEARD * 16 + head.hops + 1) + head.id + token, '', 120000);
    }
    return;
  }

  if (head.kind === KIND.DELIVERED) {
    const where = head.rest.slice(0, 2) === '02' ? 'internet' : 'hall';
    if (own && !own.delivered) { own.delivered = where; engine.outbound.delete(`sos:${own.id}`); saveOwn(); notify(); }
    if (carried && !carried.delivered) {
      carried.delivered = where; engine.outbound.delete(`sos:${carried.id}`); saveCarry();
      if (head.hops + 1 < MAX_HOPS) broadcast(`done:${head.id}`, byteHex(KIND.DELIVERED * 16 + head.hops + 1) + head.id + head.rest.slice(0, 2), '', 600000);
      notify();
    }
    return;
  }

  if (head.kind !== KIND.SOS || own || !engine.relayOn) return;
  if (carried) return; // already have it
  // Part B arrives in the scan response, sometimes in a later packet than part A.
  const part = engine.partial.get(head.id) || {};
  if (a.length === 46) part.a = a;
  if (b && b.slice(0, 12) === head.id && b.length === 38) part.b = b;
  engine.partial.set(head.id, part);
  if (!part.a || !part.b) return;
  engine.partial.delete(head.id);

  const hops = parseHead(part.a).hops + 1; // this phone is one more hop
  const item = { id: head.id, a: part.a, b: part.b, hops, got_ms: now, delivered: null };
  engine.carry.unshift(item);
  saveCarry();
  // "Heard" back to the sender, and pass it on while the chain is shorter than 3 phones.
  broadcast(`heard:${head.id}:${engine.token}`, byteHex(KIND.HEARD * 16) + head.id + engine.token, '', 180000);
  if (hops < MAX_HOPS) broadcast(`sos:${head.id}`, withHops(part.a, hops), part.b, 3600000);
  notify();
  setTimeout(deliverAll, 300);
}

// ---------- broadcasting ----------
function rotate() {
  const now = Date.now();
  for (const [k, v] of engine.outbound) if (v.until < now) engine.outbound.delete(k);
  const list = [...engine.outbound.values()];
  if (!list.length) { try { BleRelay.stopAdvertise(); } catch { /* ignore */ } return; }
  const next = list[engine.rotateIndex++ % list.length];
  try {
    if (!BleRelay.advertise(next.a, next.b)) engine.error = BleRelay.state()?.error || 'Could not broadcast over Bluetooth.';
  } catch (e) { engine.error = e.message; }
}

// ---------- delivering ----------
async function withTimeout(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })]);
  } finally { clearTimeout(timer); }
}

// The copy to deliver: a caught SOS counts this phone as one more hop.
const deliverA = (item) => (item.hops != null ? withHops(item.a, item.hops) : item.a);

async function deliverToHub(item) {
  const url = await getHubUrl();
  if (!url) return false;
  try {
    const res = await withTimeout(fetch(`${url}/api/ble-sos`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: deliverA(item), b: item.b, relay_uid: engine.profile?.uid || null }),
    }), 4000, 'hub');
    return res.ok;
  } catch { return false; }
}
async function deliverToInternet(item) {
  try {
    const { data, error } = await withTimeout(supabase.rpc('relay_ble_sos', { p_a: deliverA(item), p_b: item.b }), 8000, 'server');
    return !error && ['created', 'already_active'].includes(data?.result);
  } catch { return false; }
}

let delivering = false;
async function deliverAll() {
  if (delivering || !engine.running) return;
  delivering = true;
  try {
    const todo = [...engine.carry.filter((c) => !c.delivered && Date.now() - c.got_ms < 6 * 3600000)];
    if (engine.own && !engine.own.cancelled && !engine.own.delivered) todo.push(engine.own);
    for (const item of todo) {
      let where = null;
      if (await deliverToHub(item)) where = 'hall';
      else if (await deliverToInternet(item)) where = 'internet';
      if (!where) continue;
      item.delivered = where;
      engine.outbound.delete(`sos:${item.id}`);
      broadcast(`done:${item.id}`, byteHex(KIND.DELIVERED * 16) + item.id + (where === 'internet' ? '02' : '01'), '', 600000);
    }
    saveCarry(); saveOwn(); notify();
  } finally { delivering = false; }
}

// ---------- start and stop (BleRelayHost calls these) ----------
export async function startBle(profile) {
  if (!BleRelay) return;
  engine.profile = profile;
  if (engine.running) return;
  engine.relayOn = await getRelayEnabled();
  try { engine.carry = JSON.parse((await AsyncStorage.getItem(CARRY_KEY)) || '[]'); } catch { engine.carry = []; }
  try { engine.own = JSON.parse((await AsyncStorage.getItem(OWN_KEY)) || 'null'); } catch { engine.own = null; }
  if (engine.own && (engine.own.uid !== profile?.uid || Date.now() - engine.own.started_ms > 6 * 3600000)) engine.own = null;
  const ownActive = engine.own && !engine.own.cancelled && !engine.own.delivered;
  if (!engine.relayOn && !ownActive) { notify(); return; } // nothing to do
  if (!(await hasBlePermissions())) { engine.error = 'NEEDS_PERMISSION'; notify(); return; }
  if (!BleRelay.state()?.enabled) { engine.error = 'Bluetooth is off.'; notify(); return; }
  engine.error = null;
  engine.running = true;
  if (ownActive) broadcast(`sos:${engine.own.id}`, engine.own.a, engine.own.b, 6 * 3600000);
  for (const c of engine.carry) if (!c.delivered && c.hops < MAX_HOPS && Date.now() - c.got_ms < 3600000) {
    broadcast(`sos:${c.id}`, withHops(c.a, c.hops), c.b, 3600000 - (Date.now() - c.got_ms));
  }
  engine.sub = BleRelay.addListener('onPacket', onPacket);
  BleRelay.startScan();
  engine.rotateTimer = setInterval(rotate, ROTATE_MS);
  engine.deliverTimer = setInterval(deliverAll, DELIVER_EVERY_MS);
  // Android quietly weakens a scan that runs for more than 30 minutes, so restart it every 10.
  engine.rescanTimer = setInterval(() => { try { BleRelay.stopScan(); BleRelay.startScan(); } catch { /* ignore */ } }, 600000);
  rotate();
  notify();
}

export function stopBle() {
  if (!BleRelay || !engine.running) return;
  engine.running = false;
  clearInterval(engine.rotateTimer); clearInterval(engine.deliverTimer); clearInterval(engine.rescanTimer);
  engine.sub?.remove(); engine.sub = null;
  try { BleRelay.stopScan(); BleRelay.stopAdvertise(); } catch { /* ignore */ }
  notify();
}

// Turns the engine on or off after the switch or the own SOS changed.
export async function restartBle() {
  const profile = engine.profile;
  stopBle();
  if (profile && AppState.currentState === 'active') await startBle(profile);
}

// ---------- the resident's own SOS ----------
// Starts broadcasting this phone's SOS. Throws with a plain reason when Bluetooth can't be used.
export async function sendSosOverBle({ profile, type, coords, headcount }) {
  if (!BleRelay) throw new Error('This phone cannot send SOS over Bluetooth (Android app only).');
  if (!profile?.uid) throw new Error('Your account details are not loaded yet.');
  if (!(await ensureBlePermissions())) throw new Error('Bluetooth permission was not given. Allow "Nearby devices" for PriorityCare in the phone settings.');
  if (!BleRelay.state()?.enabled) throw new Error('Bluetooth is off. Turn on Bluetooth and press SOS again.');
  const id = randomHex(6);
  const packets = makeSosPackets({ id, uid: profile.uid, lat: coords?.lat, lng: coords?.lng, type, headcount });
  engine.own = { id, uid: profile.uid, ...packets, started_ms: Date.now(), heard: [], delivered: null, cancelled: false };
  await saveOwn();
  engine.profile = profile;
  await restartBle();
  if (!engine.running) throw new Error(engine.error || 'Bluetooth could not start.');
  return { id, hubSosId: `ble-${id}` };
}

// Stops broadcasting this phone's SOS (the resident canceled it).
export async function cancelOwnBleSos() {
  if (!engine.own) return;
  engine.own.cancelled = true;
  engine.outbound.delete(`sos:${engine.own.id}`);
  await saveOwn();
  notify();
}
