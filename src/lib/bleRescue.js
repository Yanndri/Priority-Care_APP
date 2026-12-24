// Rescuer side of Bluetooth SOS (Dec 2026): the saved resident list, the queue, and what rings the siren.
//
// ===== Ctrl+F guide (full list: docs/BLUETOOTH_RESCUER.md) =====
//   [BLE-ROSTER]  the town's resident list saved on the rescuer phone (for names and needs offline)
//   [BLE-QUEUE]   the order of the Nearby SOS list: most urgent first, then who sent first
//   [BLE-RING]    which SOS ring the siren on this phone, each one once
//   [BLE-DISTANCE] where the resident is, for "120 m north-east of you"
//
// The Bluetooth messages themselves (SOS, info, accept, cancel) are in src/lib/bleRelay.js.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase } from './supabase';
import { calculateVPI, getVPIPriority } from '../utils/vpi';
import { NEEDS, NEED_LABELS, winnerOf } from './bleRelay';

// [BLE-ROSTER] Saved on the rescuer phone while signed in. Only rescue details: name, place,
// household people and their needs, contact numbers. Wiped on sign-out (SessionProvider) and
// only opened for the same rescuer who saved it.
const ROSTER_KEY = 'pc.ble.roster.v1';
const REFRESH_EVERY_MS = 10 * 60000; // refresh at most every 10 minutes while online

let memory = null; // { owner, saved_at, towns, residents, byUid }

const ageOf = (birthdate) => (birthdate ? (Date.now() - new Date(birthdate).getTime()) / (365.25 * 864e5) : 0);

// [BLE-QUEUE] Same VPI formula as the rest of the app (src/utils/vpi.js), from the saved list.
// [HOW] Which SOS comes first in the rescuer's Nearby list: the highest priority score (VPI), worked out on the phone with no internet.
export function rosterVpi(r) {
  return householdVpi([{ mobility: r.mobility, age_group: ageOf(r.birthdate) >= 60 ? 'senior' : 'adult', is_pregnant: r.is_pregnant }, ...(r.people || [])], r.house_type);
}
// people: everyone in the household, [{ mobility, age_group, is_pregnant }]. Also used for Hall SOS (src/lib/hallSos.js).
export function householdVpi(people, houseType) {
  const count = (fn) => people.filter(fn).length;
  return calculateVPI({
    nonAmbulatoryCount: count((p) => ['bedridden', 'wheelchair', 'non_ambulatory'].includes(p.mobility)),
    semiCount: count((p) => ['assisted', 'semi_ambulatory'].includes(p.mobility)),
    childrenCount: count((p) => ['infant', 'child'].includes(p.age_group)),
    seniorsCount: count((p) => p.age_group === 'senior'),
    pregnantCount: count((p) => p.is_pregnant),
    houseType: houseType || 'concrete',
  });
}
// [BLE-QUEUE] Not on the saved list: a rough VPI from the needs the resident's phone sent ([BLE-INFO]).
export function needsVpi(needs = 0) {
  return calculateVPI({
    nonAmbulatoryCount: needs & NEEDS.CANNOT_WALK ? 1 : 0,
    semiCount: needs & NEEDS.NEEDS_HELP_WALKING ? 1 : 0,
    childrenCount: needs & NEEDS.CHILD ? 1 : 0,
    seniorsCount: needs & NEEDS.SENIOR ? 1 : 0,
    pregnantCount: needs & NEEDS.PREGNANT ? 1 : 0,
  });
}
export const needsText = (needs = 0) => NEED_LABELS.filter(([bit]) => needs & bit).map(([, label]) => label);

function index(saved) {
  const byUid = {};
  for (const r of saved.residents || []) byUid[r.uid] = { ...r, vpi: rosterVpi(r) };
  return { ...saved, byUid };
}

// [BLE-ROSTER] Read the saved list (only for the rescuer who saved it).
export async function loadRoster(profile) {
  if (!profile?.uid) return null;
  if (memory?.owner === profile.uid) return memory;
  try {
    const saved = JSON.parse((await AsyncStorage.getItem(ROSTER_KEY)) || 'null');
    memory = saved && saved.owner === profile.uid ? index(saved) : null;
  } catch { memory = null; }
  return memory;
}

// [BLE-ROSTER] Download the town's residents again (database: get_ble_rescuer_roster). Quietly
// does nothing with no internet; the old saved list stays.
export async function refreshRoster(profile, { force = false } = {}) {
  if (profile?.role !== 'rescuer') return null;
  const cur = await loadRoster(profile);
  if (!force && cur && Date.now() - new Date(cur.saved_at).getTime() < REFRESH_EVERY_MS) return cur;
  try {
    const { data, error } = await supabase.rpc('get_ble_rescuer_roster');
    if (error || !data) return cur;
    const saved = { owner: profile.uid, saved_at: data.saved_at, towns: data.towns || [], residents: data.residents || [] };
    await AsyncStorage.setItem(ROSTER_KEY, JSON.stringify(saved));
    memory = index(saved);
    return memory;
  } catch { return cur; }
}

// [BLE-ROSTER] Sign-out: the list leaves the phone.
export async function wipeRoster() {
  memory = null;
  await AsyncStorage.removeItem(ROSTER_KEY).catch(() => {});
}

// [BLE-DISTANCE] Where the resident is: the GPS inside the SOS, or their home pin from the saved list
// when the SOS had no GPS (sent as 0, 0). null when neither is known.
export function sosPlace(sos, resident) {
  if (sos.lat || sos.lng) return { lat: sos.lat, lng: sos.lng, fromHome: false };
  if (resident?.lat != null && resident?.lng != null) return { lat: Number(resident.lat), lng: Number(resident.lng), fromHome: true };
  return null;
}

// [BLE-QUEUE] Turns what the rescuer phone heard into the Nearby SOS list.
// Each row: who (saved list first, else the short Bluetooth info), urgency, and its state.
// Order: open SOS by VPI (highest first), ties by who sent first; then taken by others; then closed.
export function buildQueue(nearby = [], roster, myJob, myUid) {
  const rows = nearby.filter((n) => n.sos).map((n) => {
    const r = roster?.byUid?.[n.sos.uid] || null;
    const vpi = r ? r.vpi : needsVpi(n.info?.needs);
    const holder = winnerOf(n.rescuers);
    const mine = myJob?.id === n.id;
    const state = n.cancel ? 'cancelled'
      : mine ? 'mine'
      : holder?.code === 3 ? 'rescued'
      : holder ? 'taken'
      : 'open';
    return {
      id: n.id, n, resident: r, vpi, priority: getVPIPriority(vpi), state, holder, mine,
      name: r?.name || n.info?.shortName || 'Unknown resident',
      onList: Boolean(r),
      needs: r ? null : needsText(n.info?.needs),
      size: n.sos.headcount || n.info?.size || 1,
      place: sosPlace(n.sos, r),
      sent_ms: n.sent_ms || n.heard_ms,
    };
  });
  const group = { mine: 0, open: 1, taken: 2, rescued: 3, cancelled: 4 };
  return rows.sort((x, y) => group[x.state] - group[y.state] || y.vpi - x.vpi || x.sent_ms - y.sent_ms);
}

// [BLE-RING] Rows of the queue that must ring the siren now: still open, first heard in the last 10
// minutes, and not rung before. src/components/SosAlarm.jsx rings them and marks them (rang: true).
const RING_FRESH_MS = 10 * 60000;
export const rowsToRing = (rows) =>
  rows.filter((q) => q.state === 'open' && !q.n.rang && Date.now() - q.n.heard_ms < RING_FRESH_MS);

// [BLE-RING] When a phone brings a Bluetooth SOS to the website, it shows up there as a new SOS and would
// ring again. This finds the Bluetooth SOS it came from, so one SOS never rings twice: the same place,
// emergency and number of people (for a ticket: the same resident). Each Bluetooth SOS stands for one
// website SOS (n.web) and only for 30 minutes, so a new SOS from the same resident always rings.
// web = one entry of sosItems() in SosAlarm.jsx.
const TWIN_MS = 30 * 60000;
export function bleTwin(web, nearby = [], roster) {
  return nearby.find((n) => {
    if (!n.sos || n.cancel) return false;
    if (n.web) return n.web === web.sameAs;
    if (Date.now() - n.heard_ms > TWIN_MS) return false;
    if (web.uid) return web.uid === n.sos.uid;
    const place = sosPlace(n.sos, roster?.byUid?.[n.sos.uid]);
    return Boolean(place) && web.type === n.sos.type && web.headcount === n.sos.headcount
      && Math.abs(web.lat - place.lat) < 0.00001 && Math.abs(web.lng - place.lng) < 0.00001;
  }) || null;
}
