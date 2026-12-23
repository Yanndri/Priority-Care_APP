// Bluetooth SOS relay (Dec 2026). Android only, and only while the app is open.
//
// ===== Ctrl+F guide (full list: docs/BLUETOOTH_RESCUER.md) =====
//   [BLE-WIRE]    what each Bluetooth message looks like, byte by byte
//   [BLE-INFO]    resident's short info: name, household size, needs (3rd message with the SOS)
//   [BLE-RELAY]   how a phone catches a message and passes it on (max 3 phones)
//   [BLE-ACCEPT]  rescuer accepts an SOS over Bluetooth; first to accept wins
//   [BLE-STATUS]  rescuer's "accepted / on scene / rescued / gave back" going back to the resident
//   [BLE-CANCEL]  resident cancels over Bluetooth; nearby phones drop the SOS
//   [BLE-UPLOAD]  what happened offline goes to the website when a phone gets internet
//   [BLE-NEARBY]  the list of SOS a rescuer phone heard (Nearby SOS screen)
//   [BLE-AWAKE]   the screen stays on by itself while an SOS needs this phone's Bluetooth
//   [BLE-RING]    remembers which SOS already rang the siren, so each rings once
//   [BLE-FAST]    small savings: new messages go out first, repeats are skipped early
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
// A rescuer phone that hears the SOS can accept it right there, with no admin and no internet
// [BLE-ACCEPT]. The resident sees "Rescuer Jerome accepted" [BLE-STATUS]. Each rescuer handles
// one SOS at a time; the rest wait in a queue, most urgent first (src/lib/bleRescue.js [BLE-QUEUE]).
//
// The messages are scrambled (AES) so Bluetooth scanner apps cannot read who needs help or where.
// The same key is in every copy of the app, so this hides it from strangers, it is not strong
// security. The hall laptop (wifi-hub/server.mjs) and the database (relay_ble_sos,
// relay_ble_cancel) unscramble it.
//
// [BLE-WIRE] What goes over the air (keep in step with wifi-hub/server.mjs and the database).
// One Bluetooth advert holds about 24 bytes (part A) plus a 27-byte "scan response" (part B).
//   byte 0      = kind * 16 + hops so far (0 to 3)
//                 kinds: 1 SOS, 2 heard, 3 delivered, 4 info, 5 status, 6 cancel
//   SOS     A = byte 0, id (6 bytes), scrambled account id (16 bytes)
//   SOS     B = id (6 bytes), scrambled (13 bytes): "PC", lat * 1e6 (4), lng * 1e6 (4), type (1), headcount (1), minutes since sent (1)
//   heard     = byte 0, id (6 bytes), random token of the phone that heard it (4 bytes)
//   delivered = byte 0, id (6 bytes), where (1 = hall, 2 = internet)
//   info    A = byte 0, id (6 bytes), scrambled (16 bytes): short name (12, like "Jose D."), household size (1), needs (1), "PC"
//   status  A = byte 0, id (6 bytes), scrambled rescuer account id (16 bytes)
//   status  B = id (6 bytes), scrambled (16 bytes): 2-byte check of the rescuer id (tagOf), status (1),
//               accept time in seconds (4), rescuer first name (9)
//   cancel    = byte 0, id (6 bytes), scrambled (7 bytes): "PC", reason (1), cancel time in seconds (4)
// Every scrambled part is 16 bytes or less (one AES block), so the database can unscramble it simply.
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { hasServicesEnabledAsync } from 'expo-location';
import BleRelay from '../../modules/ble-relay';
import { supabase } from './supabase';
import { isNoConnection, reachableHub } from './localHub';

export const BLE_KEY = 'dcc98399d09ae1ce0280b2f4d9018bdb';
export const BLE_TYPES = ['FLOOD', 'FIRE', 'MEDICAL', 'TRAPPED', 'OTHER'];
const KIND = { SOS: 1, HEARD: 2, DELIVERED: 3, INFO: 4, STATUS: 5, CANCEL: 6 };
// Which AES "part" number scrambles which piece (it goes into the AES starting block).
const PART = { SOS_A: '01', SOS_B: '02', INFO: '03', STATUS_A: '04', STATUS_B: '05', CANCEL: '06' };
// [BLE-INFO] Needs, one bit each, so 5 needs fit in 1 byte.
export const NEEDS = { SENIOR: 1, CANNOT_WALK: 2, NEEDS_HELP_WALKING: 4, CHILD: 8, PREGNANT: 16 };
export const NEED_LABELS = [
  [NEEDS.CANNOT_WALK, 'Cannot walk'], [NEEDS.NEEDS_HELP_WALKING, 'Needs help walking'], [NEEDS.PREGNANT, 'Pregnant'],
  [NEEDS.CHILD, 'Child or infant'], [NEEDS.SENIOR, 'Senior'],
];
// [BLE-STATUS] Status codes a rescuer phone sends. 0 = gave it back (someone else may take it).
export const STATUS = { GAVE_BACK: 0, ACCEPTED: 1, ON_SCENE: 2, RESCUED: 3 };
// [BLE-CANCEL] Same reasons and order as the database's relay_ble_cancel (1, 2, 3).
export const CANCEL_REASONS = ['self_evacuated', 'threat_receded', 'accidental'];
// [HOW] Bluetooth relay (multi-hop, the "mesh" question): an SOS is passed from phone to phone, up to 3 phones in a chain, until one reaches the hall or the internet.
const MAX_HOPS = 3; // phones in a chain
const ROTATE_MS = 1500; // how long each message is broadcast before the next one
const DELIVER_EVERY_MS = 20000;
const CANCEL_REPEAT_MS = 30 * 60000; // [BLE-CANCEL] a cancel is repeated for 30 minutes
const SOS_MAX_MS = 6 * 3600000; // an SOS (or an accepted one) is dropped after 6 hours
const AWAKE_AFTER_MS = 2 * 60000; // [BLE-AWAKE] screen time for the last message (cancelled, rescued, gave back)
const RETRY_SCAN_MS = 8000; // [BLE-READY] listening stopped: try again every 8 seconds
const QUIET_SCAN_MS = 60000; // [BLE-READY] nothing heard for a minute: start listening afresh, in case it stopped silently
const SAME_PACKET_MS = 3000; // [BLE-FAST] the exact same message is looked at once every 3 seconds
const RELAY_KEY = 'pc.ble.relayOn.v1';
const CARRY_KEY = 'pc.ble.carry.v1';
const OWN_KEY = 'pc.ble.own.v1';
const NEARBY_KEY = 'pc.ble.nearby.v1';
const JOBS_KEY = 'pc.ble.jobs.v1';
const CANCEL_UP_KEY = 'pc.ble.cancelUploads.v1';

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
const uint32Hex = (v) => (Math.max(0, Math.round(v)) >>> 0).toString(16).padStart(8, '0');
const byteHex = (v) => (Math.max(0, Math.min(255, Math.round(v))) | 0).toString(16).padStart(2, '0');
const ivFor = (id, part) => `5043${id}${part}00000000000000`;
// [HOW] Encryption over Bluetooth: AES-128 in CTR mode, so scanner apps cannot read an SOS. Every copy of the app has the key, so it hides the SOS from strangers but is not strong security.
const scramble = (id, part, hex) => BleRelay.aesCtr(BLE_KEY, ivFor(id, part), hex);
// Text to plain letters (ñ -> n), cut or padded with zero bytes to exactly n bytes.
const textHex = (text, n) => {
  const plain = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '').slice(0, n);
  return toHex(Array.from(plain, (c) => c.charCodeAt(0))).padEnd(n * 2, '0');
};
const hexText = (hex) => String.fromCharCode(...fromHex(hex).filter((c) => c >= 0x20 && c < 0x7f)).trim();
const uidToHex = (uid) => String(uid).replace(/-/g, '').toLowerCase();
const hexToUid = (h) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
const nowS = () => Math.floor(Date.now() / 1000);
// [BLE-STATUS] 2-byte check of a rescuer id: all 16 bytes folded together (XOR of 8 pairs), so ids
// that start the same (like the demo accounts d2000000-...-01 and -02) still get different checks.
const tagOf = (uidHex) => {
  let t = 0;
  for (let i = 0; i < 32; i += 4) t ^= parseInt(uidHex.slice(i, i + 4), 16);
  return t.toString(16).padStart(4, '0');
};
// A random id for each rescue step, so the database counts a step once however often it is sent.
export const newStepId = () => {
  const h = randomHex(16).split('');
  h[12] = '4'; h[16] = '89ab'[parseInt(h[16], 16) & 3];
  return hexToUid(h.join(''));
};

function makeSosPackets({ id, uid, lat, lng, type, headcount, hops = 0, ageMin = 0 }) {
  const a = byteHex(KIND.SOS * 16 + hops) + id + scramble(id, PART.SOS_A, uidToHex(uid));
  const plainB = '5043'
    + int32Hex(lat == null ? 0 : lat * 1e6) + int32Hex(lng == null ? 0 : lng * 1e6)
    + byteHex(Math.max(0, BLE_TYPES.indexOf(String(type || '').toUpperCase())))
    + byteHex(headcount || 1) + byteHex(Math.min(255, ageMin));
  return { a, b: id + scramble(id, PART.SOS_B, plainB) };
}
// [BLE-INFO] Short info that travels next to the SOS, so a rescuer with no saved resident list still
// sees who it is and what they need.
function makeInfoPacket({ id, shortName, size, needs, hops = 0 }) {
  return byteHex(KIND.INFO * 16 + hops) + id + scramble(id, PART.INFO, textHex(shortName, 12) + byteHex(size || 1) + byteHex(needs || 0) + '5043');
}
// [BLE-STATUS] What a rescuer phone says about an SOS it took.
function makeStatusPackets({ id, rescuerUid, code, acceptedS, name, hops = 0 }) {
  const uidHex = uidToHex(rescuerUid);
  const a = byteHex(KIND.STATUS * 16 + hops) + id + scramble(id, PART.STATUS_A, uidHex);
  const b = id + scramble(id, PART.STATUS_B, tagOf(uidHex) + byteHex(code) + uint32Hex(acceptedS) + textHex(name, 9));
  return { a, b };
}
// [BLE-CANCEL] The resident's cancel. reason = 'self_evacuated' | 'threat_receded' | 'accidental'.
function makeCancelPacket({ id, reason, atS, hops = 0 }) {
  return byteHex(KIND.CANCEL * 16 + hops) + id
    + scramble(id, PART.CANCEL, '5043' + byteHex(CANCEL_REASONS.indexOf(reason) + 1) + uint32Hex(atS));
}
// A copy of a message with a new hop count (the scrambled parts stay the same).
const withHops = (a, hops) => byteHex((parseInt(a.slice(0, 2), 16) >> 4) * 16 + hops) + a.slice(2);
const parseHead = (a) => {
  const b0 = parseInt(a.slice(0, 2), 16);
  return { kind: b0 >> 4, hops: b0 & 15, id: a.slice(2, 14), rest: a.slice(14) };
};

// Unscrambles an SOS (used by rescuer phones for the Nearby SOS list, and by tests).
export function readSosPackets(a, b) {
  const head = parseHead(a);
  if (head.kind !== KIND.SOS || !b || b.slice(0, 12) !== head.id) return null;
  const uidHex = scramble(head.id, PART.SOS_A, head.rest);
  const plain = scramble(head.id, PART.SOS_B, b.slice(12));
  if (plain.slice(0, 4) !== '5043') return null;
  return { id: head.id, hops: head.hops, uid: hexToUid(uidHex), lat: hexInt32(plain.slice(4, 12)) / 1e6, lng: hexInt32(plain.slice(12, 20)) / 1e6,
           type: BLE_TYPES[parseInt(plain.slice(20, 22), 16)] || 'OTHER', headcount: parseInt(plain.slice(22, 24), 16),
           ageMin: parseInt(plain.slice(24, 26), 16) };
}
export function readInfoPacket(a) {
  const head = parseHead(a);
  if (head.kind !== KIND.INFO || a.length !== 46) return null;
  const p = scramble(head.id, PART.INFO, head.rest);
  if (p.slice(28, 32) !== '5043') return null;
  return { id: head.id, hops: head.hops, shortName: hexText(p.slice(0, 24)), size: parseInt(p.slice(24, 26), 16), needs: parseInt(p.slice(26, 28), 16) };
}
const readStatusA = (a) => { const h = parseHead(a); return { ...h, uidHex: scramble(h.id, PART.STATUS_A, h.rest) }; };
const readStatusB = (b) => {
  const id = b.slice(0, 12);
  const p = scramble(id, PART.STATUS_B, b.slice(12));
  return { id, tag: p.slice(0, 4), code: parseInt(p.slice(4, 6), 16), acceptedS: parseInt(p.slice(6, 14), 16), name: hexText(p.slice(14, 32)) };
};
export function readCancelPacket(a) {
  const head = parseHead(a);
  if (head.kind !== KIND.CANCEL || a.length !== 28) return null;
  const p = scramble(head.id, PART.CANCEL, head.rest);
  if (p.slice(0, 4) !== '5043') return null;
  const reason = CANCEL_REASONS[parseInt(p.slice(4, 6), 16) - 1];
  return reason ? { id: head.id, hops: head.hops, reason, atS: parseInt(p.slice(6, 14), 16) } : null;
}
// For tests (scripts and the node check): build packets without a phone.
export const _test = { makeSosPackets, makeInfoPacket, makeStatusPackets, makeCancelPacket, readStatusA, readStatusB };

// ---------- state ----------
const engine = {
  running: false, profile: null, relayOn: true, token: randomHex(4),
  outbound: new Map(), // key -> { a, b, until }
  carry: [], // [{ id, a, b, hops, got_ms, delivered, info, cancelled }]
  own: null, // { id, a, b, info, started_ms, heard: [], delivered: null | 'hall' | 'internet', cancelled, cancel, rescuers, finished_ms }
  partial: new Map(), // id -> { a, b } while waiting for the other half
  infoSeen: new Map(), // id -> info packet heard before its SOS
  statusParts: new Map(), // id -> { as: [], bs: [] } status halves waiting for their partner
  nearby: [], // [BLE-NEARBY] rescuer phones: [{ id, a, b, sos, info, rescuers: {uidHex: status}, cancel, heard_ms, rang, web }]
  jobs: [], // [BLE-ACCEPT] rescuer phones: [{ id, rescuer_uid, accepted_s, code, steps: [...], lost_to, cancelled, done_ms }]
  cancelUploads: [], // [BLE-CANCEL] [{ a, id, at_ms, done }] cancels still to tell the website / hall
  rotateTimer: null, deliverTimer: null, rescanTimer: null, sub: null, rotateIndex: 0,
  sendNext: [], // [BLE-FAST] keys of new messages, sent before the round continues
  lastHeard: new Map(), // [BLE-FAST] message -> when it was last looked at
  listeners: new Set(), error: null,
  checked: false, // [BLE-READY] true once this phone knows if Bluetooth can be used
  locationOff: false, // [BLE-READY] Android hears nothing over Bluetooth while the phone's Location is off
  scanDown: false, // [BLE-READY] Android stopped the listening; it is being started again
  heardAt: 0, scanAt: 0, // [BLE-READY] last message heard, last time listening was started
};
const isRescuer = () => engine.profile?.role === 'rescuer';

// [BLE-ACCEPT] Who holds an SOS: of all rescuers that accepted it (and did not give it back),
// the one who tapped Accept first. Same second: the smaller account id, so every phone agrees.
// [HOW] Two rescuers accept the same SOS (race condition): the earliest tap wins, and every phone works out the same winner with no server.
export function winnerOf(rescuers) {
  return Object.values(rescuers || {}).filter((s) => s.code !== STATUS.GAVE_BACK)
    .sort((x, y) => x.acceptedS - y.acceptedS || (x.uidHex < y.uidHex ? -1 : 1))[0] || null;
}
// [BLE-RING] Rescued over Bluetooth: this SOS is over. No phone passes it on or brings it to the website as a
// new SOS any more (it would ring the next rescuer). The rescuer's own phone brings the whole rescue.
const isRescued = (x) => winnerOf(x?.rescuers)?.code === STATUS.RESCUED;
function stopPassingOn(id) {
  engine.outbound.delete(`sos:${id}`);
  engine.outbound.delete(`info:${id}`);
}
const activeJob = () => engine.jobs.find((j) => !j.done_ms && !j.lost_to && !j.cancelled && [STATUS.ACCEPTED, STATUS.ON_SCENE].includes(j.code));
// My own SOS is still open: not cancelled, and not closed by the website or the hall.
const ownOpen = () => Boolean(engine.own && !engine.own.cancelled && !engine.own.finished_ms);

// [BLE-AWAKE] Android turns the screen off after a minute or so, and Bluetooth stops with it. So the
// screen stays on by itself (src/components/BleRelayHost.jsx) while an SOS needs this phone:
//   resident: from pressing SOS until rescued, cancelled, or closed by the hall or the website
//   rescuer:  while handling an accepted SOS (the Nearby SOS screen also keeps it on)
// plus 2 minutes after the last message (cancelled, rescued, gave back), so nearby phones hear it.
// Never longer than 6 hours. Nothing to press, no setting.
function needsScreenOn() {
  if (!engine.running) return false;
  const now = Date.now();
  const own = engine.own;
  if (own?.cancel && now - own.cancel.at_ms < AWAKE_AFTER_MS) return true;
  if (ownOpen() && now - own.started_ms < SOS_MAX_MS && !isRescued(own)) return true;
  return isRescuer() && engine.jobs.some((j) => j.rescuer_uid === engine.profile?.uid && !j.lost_to && !j.cancelled
    && (j.done_ms ? now - j.done_ms < AWAKE_AFTER_MS : now - j.accepted_s * 1000 < SOS_MAX_MS));
}

// [BLE-READY] Really listening: Android's scan is on, and Location is on.
const hearing = () => engine.running && !engine.locationOff && !engine.scanDown;

const snapshot = () => ({
  available: Boolean(BleRelay),
  running: engine.running,
  checked: engine.checked, // [BLE-READY]
  ready: hearing(), // [BLE-READY]
  locationOff: engine.running && engine.locationOff,
  listening: hearing() && (engine.relayOn || isRescuer()),
  relayOn: engine.relayOn,
  carrying: engine.carry.filter((c) => !c.delivered && !c.cancelled && Date.now() - c.got_ms < SOS_MAX_MS).length,
  awake: needsScreenOn(), // [BLE-AWAKE]
  own: ownOpen() ? {
    id: engine.own.id, heard: engine.own.heard.length, delivered: engine.own.delivered, started_ms: engine.own.started_ms,
    // [BLE-STATUS] the rescuer who holds it (first to accept), or null
    rescuer: (() => { const w = winnerOf(engine.own.rescuers); return w ? { name: w.name, code: w.code, accepted_ms: w.acceptedS * 1000 } : null; })(),
    gaveBack: Object.values(engine.own.rescuers || {}).some((s) => s.code === STATUS.GAVE_BACK),
  } : null,
  nearby: engine.nearby.slice(), // copies, so screens see a change
  job: activeJob() || null,
  jobs: engine.jobs.slice(),
  error: engine.error || (engine.running && engine.locationOff ? 'Location is off. Turn on Location in the phone settings.'
    : engine.running && engine.scanDown ? 'Restarting by itself. Wait a few seconds.' : null),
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
const saveNearby = () => AsyncStorage.setItem(NEARBY_KEY, JSON.stringify({ uid: engine.profile?.uid, list: engine.nearby.slice(0, 40) })).catch(() => {});
const saveJobs = () => AsyncStorage.setItem(JOBS_KEY, JSON.stringify(engine.jobs.slice(0, 20))).catch(() => {});
const saveCancelUploads = () => AsyncStorage.setItem(CANCEL_UP_KEY, JSON.stringify(engine.cancelUploads.slice(0, 30))).catch(() => {});

// Puts a message in the round of things this phone repeats. [BLE-FAST] A new message is sent on the
// very next turn instead of waiting for the whole round, so "accepted" shows up quickly.
function broadcast(key, a, b, ms) {
  const old = engine.outbound.get(key);
  if (!old || old.a !== a || old.b !== (b || '')) engine.sendNext = [...engine.sendNext.filter((k) => k !== key), key];
  engine.outbound.set(key, { a, b: b || '', until: Date.now() + ms });
}

// Signing out: forget the Nearby SOS list (it has names). Jobs not uploaded yet stay, tied to the rescuer.
export async function forgetBleNearby() {
  engine.nearby = [];
  await AsyncStorage.removeItem(NEARBY_KEY).catch(() => {});
  notify();
}

// [BLE-RING] Notes on a Nearby SOS: { rang: true } = the siren rang for it, { web: '...' } = the same
// SOS on the website (src/components/SosAlarm.jsx uses both so one SOS never rings twice).
export function markNearby(ids, note) {
  const items = engine.nearby.filter((n) => ids.includes(n.id));
  if (!items.length) return;
  items.forEach((n) => Object.assign(n, note));
  saveNearby();
}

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
// [BLE-RELAY] Pass a message on while the chain is shorter than 3 phones.
function relayOnward(key, a, b, hops, ms) {
  if (!engine.relayOn || hops + 1 >= MAX_HOPS) return;
  broadcast(key, withHops(a, hops + 1), b, ms);
}
const knows = (id) => engine.carry.some((c) => c.id === id) || engine.nearby.some((n) => n.id === id)
  || (engine.own && engine.own.id === id);

function onPacket({ a, b }) {
  if (!a || a.length < 14) return;
  const now = Date.now();
  engine.heardAt = now;
  // [BLE-FAST] Android reports the same message about 10 times a second. Look at it once every
  // 3 seconds: the rest are skipped here, before any unscrambling.
  const same = `${a}|${b || ''}`;
  if (now - (engine.lastHeard.get(same) || 0) < SAME_PACKET_MS) return;
  if (engine.lastHeard.size > 300) engine.lastHeard.clear();
  engine.lastHeard.set(same, now);
  const head = parseHead(a);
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

  if (head.kind === KIND.INFO) { onInfo(a, head, carried); return; }
  if (head.kind === KIND.STATUS) { onStatusHalf(a, b, head); return; }
  if (head.kind === KIND.CANCEL) { onCancel(a, head, carried); return; }

  // Rescuer phones always listen for SOS (for the Nearby SOS list), even with "Pass on" off.
  if (head.kind !== KIND.SOS || !(engine.relayOn || isRescuer())) return;
  // My own SOS passed back to me, or one this phone already knows is cancelled: never carry it.
  if (engine.own?.id === head.id || engine.cancelUploads.some((u) => u.id === head.id)) return;
  if (carried || engine.nearby.some((n) => n.id === head.id && n.sos)) return; // already have it
  if (engine.nearby.some((n) => n.id === head.id && n.cancel)) return; // cancelled before it reached this phone
  if (engine.carry.some((c) => c.id === head.id && c.cancelled)) return;
  // Part B arrives in the scan response, sometimes in a later packet than part A.
  const part = engine.partial.get(head.id) || {};
  if (a.length === 46) part.a = a;
  if (b && b.slice(0, 12) === head.id && b.length === 38) part.b = b;
  engine.partial.set(head.id, part);
  if (!part.a || !part.b) return;
  engine.partial.delete(head.id);

  const hops = parseHead(part.a).hops + 1; // this phone is one more hop
  if (engine.relayOn) {
    const info = engine.infoSeen.get(head.id) || null;
    const item = { id: head.id, a: part.a, b: part.b, hops, got_ms: now, delivered: null, info, cancelled: false };
    engine.carry.unshift(item);
    saveCarry();
    // [BLE-RELAY] pass the SOS (and its info) on while the chain is shorter than 3 phones
    if (hops < MAX_HOPS) {
      broadcast(`sos:${head.id}`, withHops(part.a, hops), part.b, 3600000);
      if (info) broadcast(`info:${head.id}`, withHops(info, hops), '', 3600000);
    }
  }
  // "Heard" back to the sender.
  broadcast(`heard:${head.id}:${engine.token}`, byteHex(KIND.HEARD * 16) + head.id + engine.token, '', 180000);
  if (isRescuer()) addNearby(head.id, part.a, part.b);
  notify();
  setTimeout(deliverAll, 300);
}

// [BLE-NEARBY] A rescuer phone keeps every SOS it heard, unscrambled, for the Nearby SOS screen.
function nearbyItem(id) {
  let n = engine.nearby.find((x) => x.id === id);
  if (!n) { n = { id, a: null, b: null, sos: null, info: null, rescuers: {}, cancel: null, heard_ms: Date.now() }; engine.nearby.unshift(n); }
  return n;
}
function addNearby(id, a, b) {
  const sos = readSosPackets(a, b);
  if (!sos) return;
  const n = nearbyItem(id);
  Object.assign(n, { a, b, sos, sent_ms: Date.now() - (sos.ageMin || 0) * 60000 });
  saveNearby();
}

// [BLE-INFO] Name, household size and needs. Kept with the SOS it belongs to, and passed on with it.
function onInfo(a, head, carried) {
  const info = readInfoPacket(a);
  if (!info) return;
  let changed = false;
  if (carried && !carried.info) {
    carried.info = a; saveCarry(); changed = true;
    if (!carried.cancelled && !carried.delivered) relayOnward(`info:${head.id}`, a, '', head.hops, 3600000);
  }
  if (isRescuer()) {
    const n = nearbyItem(head.id); // the info may come before the SOS itself
    if (!n.info) { n.info = info; saveNearby(); changed = true; }
  }
  // Info heard before its SOS: keep it, so a phone that catches the SOS later passes both on.
  if (!carried) { engine.infoSeen.set(head.id, a); if (engine.infoSeen.size > 50) engine.infoSeen.delete(engine.infoSeen.keys().next().value); }
  if (changed) notify();
}

// [BLE-STATUS] A status comes in two halves (A has the rescuer id, B the status). Match them by
// the 2-byte check of the rescuer id (tagOf), which B carries.
function onStatusHalf(a, b, head) {
  if (!knows(head.id)) return;
  const parts = engine.statusParts.get(head.id) || { as: [], bs: [] };
  if (a.length === 46) { const sa = readStatusA(a); if (!parts.as.some((x) => x.uidHex === sa.uidHex)) parts.as.push({ ...sa, a }); }
  if (b && b.length === 44 && b.slice(0, 12) === head.id) parts.bs = [{ ...readStatusB(b), b }, ...parts.bs.filter((x) => x.b !== b)].slice(0, 6);
  engine.statusParts.set(head.id, parts);
  for (const sa of parts.as) {
    const sb = parts.bs.find((x) => x.tag === tagOf(sa.uidHex));
    if (sb) onStatus({ id: head.id, hops: sa.hops, uidHex: sa.uidHex, code: sb.code, acceptedS: sb.acceptedS, name: sb.name, a: sa.a, b: sb.b });
  }
}

function onStatus(st) {
  if (engine.profile && st.uidHex === uidToHex(engine.profile.uid)) return; // my own, echoed back
  const own = engine.own && engine.own.id === st.id ? engine.own : null;
  const n = engine.nearby.find((x) => x.id === st.id);
  const carried = engine.carry.find((c) => c.id === st.id);
  // Every copy that should remember this rescuer's status: my own SOS, my Nearby list, what I carry.
  if (own && !own.rescuers) own.rescuers = {};
  if (carried && !carried.rescuers) carried.rescuers = {};
  const holders = [own?.rescuers, n?.rescuers, carried?.rescuers].filter(Boolean);
  let fresh = false;
  for (const map of holders) {
    const old = map[st.uidHex];
    // Same rescuer: a newer accept wins; same accept, keep the later step
    // (accepted 1 -> on scene 2 -> rescued 3; gave back ends it). Old copies still going around are ignored.
    const rank = (c) => (c === STATUS.GAVE_BACK ? 9 : c);
    if (!old || st.acceptedS > old.acceptedS || (st.acceptedS === old.acceptedS && rank(st.code) > rank(old.code))) {
      map[st.uidHex] = { uidHex: st.uidHex, code: st.code, acceptedS: st.acceptedS, name: st.name };
      fresh = true;
    }
  }
  if (!fresh) return;
  if (own) saveOwn();
  if (n) saveNearby();
  if (carried) saveCarry();
  // Pass it on toward the resident (or toward other rescuers) for 30 minutes.
  if (carried || n) relayOnward(`status:${st.id}:${st.uidHex}`, st.a, st.b, st.hops, CANCEL_REPEAT_MS);
  if (isRescued(own) || isRescued(n) || isRescued(carried)) stopPassingOn(st.id);
  checkLostJob(st.id);
  notify();
}

// [BLE-ACCEPT] Two rescuers accepted the same SOS: the one who tapped first keeps it. The other
// phone stops, shows "<name> accepted first", and its accept is not uploaded.
function checkLostJob(id) {
  const job = activeJob();
  const n = engine.nearby.find((x) => x.id === id);
  if (!job || job.id !== id || !n) return;
  const mine = { uidHex: uidToHex(job.rescuer_uid), code: job.code, acceptedS: job.accepted_s, name: 'me' };
  const w = winnerOf({ ...n.rescuers, [mine.uidHex]: mine });
  if (w && w.uidHex !== mine.uidHex) {
    job.lost_to = w.name || 'Another rescuer';
    job.done_ms = Date.now();
    job.steps.forEach((s) => { if (!s.result) s.result = 'lost'; });
    // Say "gave back" for 30 minutes, so no phone keeps counting this rescuer as holding it.
    job.code = STATUS.GAVE_BACK;
    recordMine(job);
    const p = makeStatusPackets({ id, rescuerUid: job.rescuer_uid, code: job.code, acceptedS: job.accepted_s, name: job.name });
    broadcast(`mystatus:${id}`, p.a, p.b, CANCEL_REPEAT_MS);
    saveJobs();
  }
}

// [BLE-CANCEL] Nearby phones drop a cancelled SOS: stop passing it on, never deliver it,
// pass the cancel on (3 phones), and bring the cancel to the hall or the website.
function onCancel(a, head, carried) {
  const c = readCancelPacket(a);
  if (!c) return;
  const own = engine.own && engine.own.id === head.id;
  if (own) return; // my own cancel, echoed back
  const n = engine.nearby.find((x) => x.id === head.id);
  const already = (carried && carried.cancelled) || (n && n.cancel);
  if (already) return;
  if (carried) {
    carried.cancelled = { reason: c.reason, at_ms: c.atS * 1000 };
    engine.outbound.delete(`sos:${head.id}`); engine.outbound.delete(`info:${head.id}`);
    saveCarry();
  }
  if (n) {
    n.cancel = { reason: c.reason, at_ms: c.atS * 1000 };
    saveNearby();
    const job = engine.jobs.find((j) => j.id === head.id && !j.done_ms);
    if (job) { job.cancelled = c.reason; job.done_ms = Date.now(); engine.outbound.delete(`mystatus:${head.id}`); saveJobs(); }
  }
  if (carried || n) {
    relayOnward(`cancel:${head.id}`, a, '', c.hops, CANCEL_REPEAT_MS);
    queueCancelUpload(a, head.id);
  }
  notify();
}
function queueCancelUpload(a, id, mine = false) {
  if (engine.cancelUploads.some((u) => u.id === id)) return Promise.resolve();
  engine.cancelUploads.unshift({ a: withHops(a, 0), id, at_ms: Date.now(), done: false, hub: false, mine });
  setTimeout(deliverAll, 300);
  return saveCancelUploads();
}

// ---------- broadcasting ----------
function rotate() {
  const now = Date.now();
  for (const [k, v] of engine.outbound) if (v.until < now) engine.outbound.delete(k);
  const list = [...engine.outbound.values()];
  if (!list.length) { try { BleRelay.stopAdvertise(); } catch { /* ignore */ } return; }
  // [BLE-FAST] New messages first, then the round goes on.
  let next = null;
  while (!next && engine.sendNext.length) next = engine.outbound.get(engine.sendNext.shift()) || null;
  if (!next) next = list[engine.rotateIndex++ % list.length];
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

// One message to the hall laptop. true = the hall has it.
async function tellHall(url, path, body) {
  try {
    const res = await withTimeout(fetch(`${url}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), 4000, 'hub');
    return res.ok;
  } catch { return false; }
}
// One database call: { data }, { error }, or { offline: true } when it never reached the server.
async function tellWebsite(name, args, ms = 8000) {
  try {
    const { data, error } = await withTimeout(supabase.rpc(name, args), ms, 'server');
    if (!error) return { data };
    return isNoConnection(error) ? { offline: true } : { error };
  } catch (e) { return isNoConnection(e) ? { offline: true } : { error: e }; }
}

function markDelivered(item, where) {
  item.delivered = where;
  engine.outbound.delete(`sos:${item.id}`);
  broadcast(`done:${item.id}`, byteHex(KIND.DELIVERED * 16) + item.id + (where === 'internet' ? '02' : '01'), '', 600000);
}

// [BLE-UPLOAD] Brings what this phone holds to the hall laptop and the website: SOS it carries (or its
// own), cancels, and what a rescuer did. Runs every 20 seconds and right after something new.
// [BLE-FAST] The hall is looked for once per round, and the first "no connection" ends the internet
// part, so a phone with no signal does not wait 8 seconds for every SOS it carries.
let delivering = false;
let deliverAgain = false;
// [HOW] Syncing back online: what happened over Bluetooth goes to the hall laptop, and to the website once there is internet. Checked every 20 s.
async function deliverAll() {
  if (!engine.running) return;
  if (delivering) { deliverAgain = true; return; }
  delivering = true;
  try {
    const now = Date.now();
    const sos = engine.carry.filter((c) => !c.delivered && !c.cancelled && !isRescued(c) && now - c.got_ms < SOS_MAX_MS);
    if (ownOpen() && !engine.own.delivered && !isRescued(engine.own)) sos.push(engine.own);
    const cancels = engine.cancelUploads.filter((u) => !u.done && now - u.at_ms < SOS_MAX_MS);
    const jobs = isRescuer() ? engine.jobs.filter((j) => j.rescuer_uid === engine.profile?.uid && j.a && j.b && j.steps.some((x) => !x.result)) : [];
    if (!sos.length && !cancels.length && !jobs.length) return;
    let changed = false;

    // 1. The hall laptop, when this phone is on its WiFi.
    const hall = sos.length || cancels.some((u) => !u.hub) ? await reachableHub() : null;
    if (hall) {
      for (const item of sos) {
        if (item.cancelled) continue;
        if (await tellHall(hall, '/api/ble-sos', { a: deliverA(item), b: item.b, relay_uid: engine.profile?.uid || null })) { markDelivered(item, 'hall'); changed = true; }
      }
      // [BLE-CANCEL]
      for (const u of cancels) if (!u.hub && await tellHall(hall, '/api/ble-cancel', { a: u.a })) { u.hub = true; changed = true; }
    }

    // 2. The website, when there is internet. Rescuer steps go first: they bring their SOS with them
    // (database: ble_rescuer_sync), so an SOS already rescued never shows up there as a new one.
    let online = true;
    for (const job of jobs) {
      if (!online) break;
      const r = await tellWebsite('ble_rescuer_sync', {
        p_a: job.a, p_b: job.b, p_steps: job.steps.filter((x) => !x.result).map((x) => ({ id: x.id, kind: x.kind, at_ms: x.at_ms })),
      }, 10000);
      if (r.offline) online = false;
      const results = r.data?.results || [];
      for (const got of results) {
        const step = job.steps.find((x) => x.id === got.id);
        if (step) { step.result = got.result; step.reason = got.reason || null; changed = true; }
      }
      job.ticket_id = results.find((x) => x.ticket_id)?.ticket_id || job.ticket_id || null;
      // [BLE-RING] Rescued and on the website: the next SOS from this resident is a new one and rings.
      if (results.length && job.code === STATUS.RESCUED && !engine.nearby.find((n) => n.id === job.id)?.web) markNearby([job.id], { web: 'closed' });
    }
    for (const item of sos) {
      if (!online) break;
      if (item.delivered || item.cancelled) continue;
      const r = await tellWebsite('relay_ble_sos', { p_a: deliverA(item), p_b: item.b });
      if (r.offline) online = false;
      // 'cancelled': the resident cancelled it first, so the website never shows it. Done either way.
      else if (['created', 'already_active', 'cancelled'].includes(r.data?.result)) { markDelivered(item, 'internet'); changed = true; }
    }
    // [BLE-CANCEL] The website part is what counts as done: the SOS may have reached the website
    // through another phone.
    for (const u of cancels) {
      if (!online) break;
      const r = await tellWebsite('relay_ble_cancel', { p_a: u.a });
      if (r.offline) online = false;
      else if (r.data?.ok) { u.done = true; u.result = r.data.result; changed = true; }
    }
    if (changed) { saveCarry(); saveOwn(); saveCancelUploads(); saveJobs(); notify(); }
  } finally {
    delivering = false;
    if (deliverAgain) { deliverAgain = false; setTimeout(deliverAll, 300); }
  }
}

// ---------- start and stop (BleRelayHost calls these) ----------
const readJson = async (key, fallback) => { try { return JSON.parse((await AsyncStorage.getItem(key)) || 'null') ?? fallback; } catch { return fallback; } };

// [BLE-READY] Is the phone's Location switched on? If the phone does not answer, assume yes: this must never hold up an SOS.
async function locationIsOn() {
  try { return await withTimeout(hasServicesEnabledAsync(), 1500, 'location') !== false; } catch { return true; }
}
function startListening() {
  engine.scanAt = Date.now();
  try { BleRelay.stopScan(); BleRelay.startScan(); } catch { /* watchBluetooth tries again */ }
}

export async function startBle(profile) {
  if (!BleRelay) return;
  engine.profile = profile;
  if (engine.running) return;
  engine.relayOn = await getRelayEnabled();
  engine.carry = await readJson(CARRY_KEY, []);
  engine.own = await readJson(OWN_KEY, null);
  engine.jobs = (await readJson(JOBS_KEY, [])).filter((j) => Date.now() - (j.done_ms || j.accepted_s * 1000) < 24 * 3600000 || j.steps.some((s) => !s.result));
  engine.cancelUploads = await readJson(CANCEL_UP_KEY, []);
  const savedNearby = await readJson(NEARBY_KEY, null);
  engine.nearby = savedNearby?.uid === profile?.uid ? (savedNearby.list || []).filter((n) => Date.now() - n.heard_ms < 6 * 3600000) : [];
  if (engine.own && (engine.own.uid !== profile?.uid || Date.now() - engine.own.started_ms > SOS_MAX_MS)) engine.own = null;
  const ownCancelLive = engine.own?.cancel && Date.now() - engine.own.cancel.at_ms < CANCEL_REPEAT_MS;
  const jobLive = isRescuer() && engine.jobs.some((j) => j.rescuer_uid === profile?.uid && Date.now() - (j.done_ms || Date.now()) < CANCEL_REPEAT_MS);
  // Rescuers always listen (Nearby SOS). Others only when passing on is on or their own SOS needs it:
  // an open SOS keeps listening after the hall has it, because "Rescuer accepted" may come over Bluetooth.
  if (!engine.relayOn && !ownOpen() && !ownCancelLive && !isRescuer()) { engine.error = null; engine.checked = true; notify(); return; }
  const allowed = await hasBlePermissions();
  const locationOff = !(await locationIsOn());
  if (engine.running) return; // started by another call in the meantime
  engine.checked = true;
  if (!allowed) { engine.error = 'NEEDS_PERMISSION'; notify(); return; }
  if (!BleRelay.state()?.enabled) { engine.error = 'Bluetooth is off.'; notify(); return; }
  engine.error = null;
  engine.running = true;
  engine.locationOff = locationOff;
  // Pick up what was being broadcast before the app closed.
  if (ownOpen() && !engine.own.delivered && !isRescued(engine.own)) {
    broadcast(`sos:${engine.own.id}`, engine.own.a, engine.own.b, SOS_MAX_MS);
    if (engine.own.info) broadcast(`info:${engine.own.id}`, engine.own.info, '', SOS_MAX_MS);
  }
  if (ownCancelLive) broadcast(`cancel:${engine.own.id}`, engine.own.cancel.a, '', CANCEL_REPEAT_MS - (Date.now() - engine.own.cancel.at_ms));
  // [BLE-CANCEL] An earlier SOS I cancelled less than 30 minutes ago: keep telling nearby phones, also after a new SOS.
  for (const u of engine.cancelUploads) if (u.mine && u.id !== engine.own?.id && Date.now() - u.at_ms < CANCEL_REPEAT_MS) {
    broadcast(`cancel:${u.id}`, u.a, '', CANCEL_REPEAT_MS - (Date.now() - u.at_ms));
  }
  const over = (c) => c.delivered || c.cancelled || isRescued(c) || isRescued(engine.nearby.find((n) => n.id === c.id));
  for (const c of engine.carry) if (!over(c) && c.hops < MAX_HOPS && Date.now() - c.got_ms < 3600000) {
    broadcast(`sos:${c.id}`, withHops(c.a, c.hops), c.b, 3600000 - (Date.now() - c.got_ms));
    if (c.info) broadcast(`info:${c.id}`, withHops(c.info, c.hops), '', 3600000 - (Date.now() - c.got_ms));
  }
  if (jobLive) for (const j of engine.jobs) if (j.rescuer_uid === profile?.uid) broadcastJob(j);
  engine.sub = BleRelay.addListener('onPacket', onPacket);
  engine.heardAt = Date.now();
  startListening();
  engine.rotateTimer = setInterval(rotate, ROTATE_MS);
  engine.deliverTimer = setInterval(deliverAll, DELIVER_EVERY_MS);
  // Android quietly weakens a scan that runs for more than 30 minutes, so restart it every 10.
  engine.rescanTimer = setInterval(startListening, 600000);
  rotate();
  notify();
  setTimeout(deliverAll, 1000);
}

export function stopBle() {
  if (!BleRelay || !engine.running) return;
  engine.running = false;
  engine.checked = false;
  engine.scanDown = false;
  clearInterval(engine.rotateTimer); clearInterval(engine.deliverTimer); clearInterval(engine.rescanTimer);
  engine.sub?.remove(); engine.sub = null;
  engine.lastHeard.clear();
  try { BleRelay.stopScan(); BleRelay.stopAdvertise(); } catch { /* ignore */ }
  notify();
}

// [BLE-READY] Bluetooth can be switched on or off from the phone's pull-down menu while the app stays open.
// src/components/BleRelayHost.jsx calls this every 3 seconds: Bluetooth went off = stop and say so;
// it is back on (or was just allowed) = start again, and an open SOS is sent again by itself.
// It also checks that the phone is really listening. Android can stop that without telling anyone, for
// example after the app was opened and closed a few times within 30 seconds. Then it is started again here.
let watching = false;
async function checkListening() {
  watching = true;
  try {
    const locationOff = !(await locationIsOn());
    if (!engine.running) return;
    const scanDown = BleRelay.state()?.scanning === false;
    const changed = locationOff !== engine.locationOff || scanDown !== engine.scanDown;
    const locationBack = engine.locationOff && !locationOff;
    engine.locationOff = locationOff;
    engine.scanDown = scanDown;
    const now = Date.now();
    if (!locationOff && (locationBack || (scanDown && now - engine.scanAt >= RETRY_SCAN_MS)
      || now - Math.max(engine.heardAt, engine.scanAt) >= QUIET_SCAN_MS)) startListening();
    if (changed) notify();
  } finally { watching = false; }
}
export async function watchBluetooth() {
  if (!BleRelay || !engine.profile || watching || AppState.currentState !== 'active') return;
  const enabled = Boolean(BleRelay.state()?.enabled);
  if (engine.running) {
    if (enabled) { await checkListening(); return; }
    stopBle();
    engine.error = 'Bluetooth is off.'; engine.checked = true;
    notify();
  } else if (engine.error && enabled) {
    watching = true;
    try { if (await hasBlePermissions()) await startBle(engine.profile); } finally { watching = false; }
  }
}

// Turns the engine on or off after the switch or the own SOS changed.
export async function restartBle() {
  const profile = engine.profile;
  stopBle();
  if (profile && AppState.currentState === 'active') await startBle(profile);
}

// ---------- the resident's own SOS ----------
// [BLE-INFO] Needs of the household, from the resident's own record and the members list
// (the same data the SOS screen already has, so this works offline).
export function needsFromHousehold(resident, people = []) {
  let bits = 0;
  const age = resident?.birthdate ? (Date.now() - new Date(resident.birthdate).getTime()) / (365.25 * 864e5) : 0;
  if (age >= 60 || people.some((p) => p.age_group === 'senior')) bits |= NEEDS.SENIOR;
  const mob = [resident?.mobility_status, ...people.map((p) => p.mobility)];
  if (mob.some((m) => ['non_ambulatory', 'wheelchair', 'bedridden'].includes(m))) bits |= NEEDS.CANNOT_WALK;
  if (mob.some((m) => ['semi_ambulatory', 'assisted'].includes(m))) bits |= NEEDS.NEEDS_HELP_WALKING;
  if (people.some((p) => ['infant', 'child'].includes(p.age_group))) bits |= NEEDS.CHILD;
  if (resident?.is_pregnant || people.some((p) => p.is_pregnant)) bits |= NEEDS.PREGNANT;
  return bits;
}
export const shortNameOf = (f, l) => `${String(f || '').trim()}${l ? ` ${String(l).trim()[0]}.` : ''}`.slice(0, 12);

// Starts broadcasting this phone's SOS and its short info. Throws with a plain reason when Bluetooth can't be used.
// [HOW] Bluetooth SOS (BLE advertising): the phone broadcasts a small message, so no pairing. Nearby phones with the app open catch it and pass it on.
export async function sendSosOverBle({ profile, type, coords, headcount, needs = 0 }) {
  if (!BleRelay) throw new Error('This phone cannot send SOS over Bluetooth (Android app only).');
  if (!profile?.uid) throw new Error('Your account details are not loaded yet.');
  if (!(await ensureBlePermissions())) throw new Error('Bluetooth permission was not given. Allow "Nearby devices" for PriorityCare in the phone settings.');
  if (!BleRelay.state()?.enabled) throw new Error('Bluetooth is off. Turn on Bluetooth and press SOS again.');
  const id = randomHex(6);
  const packets = makeSosPackets({ id, uid: profile.uid, lat: coords?.lat, lng: coords?.lng, type, headcount });
  const info = makeInfoPacket({ id, shortName: shortNameOf(profile.f_name, profile.l_name), size: headcount, needs });
  engine.own = { id, uid: profile.uid, ...packets, info, started_ms: Date.now(), heard: [], delivered: null, cancelled: false, rescuers: {} };
  await saveOwn();
  engine.profile = profile;
  await restartBle();
  if (!engine.running) throw new Error(engine.error || 'Bluetooth could not start.');
  return { id, hubSosId: `ble-${id}` };
}

// [BLE-CANCEL] The resident cancelled. Stop the SOS, repeat the cancel over Bluetooth for 30 minutes
// (nearby phones pass it on and drop the SOS), and tell the hall / website once reachable, so the
// SOS never shows up there later. reason = 'self_evacuated' | 'threat_receded' | 'accidental'.
export async function cancelOwnBleSos(reason = 'accidental') {
  if (!engine.own || engine.own.cancelled) return;
  const id = engine.own.id;
  const a = makeCancelPacket({ id, reason, atS: nowS() });
  engine.own.cancelled = true;
  engine.own.cancel = { reason, a, at_ms: Date.now() };
  engine.outbound.delete(`sos:${id}`);
  engine.outbound.delete(`info:${id}`);
  await saveOwn();
  await queueCancelUpload(a, id, true); // saved first: a restart reads the list back from the phone
  if (!engine.running) await restartBle();
  broadcast(`cancel:${id}`, a, '', CANCEL_REPEAT_MS);
  notify();
}

// [BLE-AWAKE] A rescuer over Bluetooth, the hall or the website closed this SOS (rescued, or ended by staff):
// stop sending it and let the screen turn off again. since = when the website's SOS was made (an older one is not this SOS).
export function finishOwnBleSos(since = null) {
  if (!ownOpen()) return;
  if (since && new Date(since).getTime() < engine.own.started_ms - 120000) return;
  engine.own.finished_ms = Date.now();
  engine.outbound.delete(`sos:${engine.own.id}`);
  engine.outbound.delete(`info:${engine.own.id}`);
  saveOwn();
  notify();
}

// ---------- the rescuer's side ----------
// [BLE-STATUS] Keep broadcasting this rescuer's status for the SOS: while working on it, and 30
// minutes after it ends (so the resident hears "rescued" / "gave back").
function broadcastJob(job) {
  if (job.lost_to || job.cancelled) return;
  const left = job.done_ms ? CANCEL_REPEAT_MS - (Date.now() - job.done_ms) : SOS_MAX_MS;
  if (left <= 0) return;
  const p = makeStatusPackets({ id: job.id, rescuerUid: job.rescuer_uid, code: job.code, acceptedS: job.accepted_s, name: job.name });
  broadcast(`mystatus:${job.id}`, p.a, p.b, left);
}

// My own status, kept in the Nearby item too, so my list shows "Rescued by Jerome" (not "open")
// after I finish, and the first-to-accept check counts me. Also in the copy this phone carries, so an
// SOS I marked Rescued is not brought to the hall laptop as a new one when I am back on its WiFi.
function recordMine(job) {
  const uidHex = uidToHex(job.rescuer_uid);
  const mine = { uidHex, code: job.code, acceptedS: job.accepted_s, name: job.name };
  for (const x of [...engine.nearby, ...engine.carry]) {
    if (x.id === job.id) x.rescuers = { ...(x.rescuers || {}), [uidHex]: mine };
  }
  saveNearby();
  saveCarry();
}

// [BLE-ACCEPT] The rescuer taps Accept on the Nearby SOS screen.
export async function acceptBleSos(id) {
  const profile = engine.profile;
  if (!isRescuer()) throw new Error('Only rescuers can accept an SOS.');
  const cur = activeJob();
  if (cur && cur.id !== id) throw new Error('Finish or give back your current SOS first. One SOS at a time.');
  if (cur) return cur;
  const n = engine.nearby.find((x) => x.id === id);
  if (!n?.a || !n?.b) throw new Error('This SOS is no longer nearby.');
  if (n.cancel) throw new Error('The resident cancelled this SOS.');
  const w = winnerOf(n.rescuers);
  if (w) throw new Error(`${w.name || 'Another rescuer'} already accepted this SOS.`);
  const job = {
    id, a: n.a, b: n.b, rescuer_uid: profile.uid, name: String(profile.f_name || 'Rescuer').trim().slice(0, 9),
    accepted_s: nowS(), code: STATUS.ACCEPTED, steps: [{ id: newStepId(), kind: 'accept', at_ms: Date.now() }],
    lost_to: null, cancelled: null, done_ms: null, ticket_id: null,
  };
  engine.jobs.unshift(job);
  await saveJobs();
  recordMine(job);
  broadcastJob(job);
  notify();
  setTimeout(deliverAll, 500);
  return job;
}

// [BLE-STATUS] On scene, rescued, or gave back. Each step keeps its real time for the upload.
export async function updateBleJob(kind) {
  const job = activeJob();
  if (!job) throw new Error('You have no Bluetooth SOS right now.');
  const code = { on_scene: STATUS.ON_SCENE, rescued: STATUS.RESCUED, gave_back: STATUS.GAVE_BACK }[kind];
  if (code == null) throw new Error('Unknown step.');
  job.code = code;
  job.steps.push({ id: newStepId(), kind, at_ms: Date.now() });
  if (code === STATUS.RESCUED || code === STATUS.GAVE_BACK) job.done_ms = Date.now();
  await saveJobs();
  recordMine(job);
  broadcastJob(job);
  if (code === STATUS.RESCUED) stopPassingOn(job.id);
  notify();
  setTimeout(deliverAll, 500);
  return job;
}
