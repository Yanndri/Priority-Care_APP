// Rescuer side of the Hall SOS list (hall WiFi, no internet): the order of the list and what rings the siren.
// Same rules as the Bluetooth list in src/lib/bleRescue.js, so both lists work the same way.
// The list itself comes from the hall laptop (website repo, wifi-hub/server.mjs, rescuerSosList).
import { getVPIPriority } from '../utils/vpi';
import { householdVpi, sosPlace } from './bleRescue';

// The household's priority score. The saved resident list comes first, so an SOS has the same score here and in
// Nearby. Not on it: worked out from the household details the laptop sends.
function vpiOf(s, roster) {
  const saved = roster?.byUid?.[s.uid];
  if (saved) return saved.vpi;
  if (!s.who?.found) return 0;
  const w = s.who;
  const people = [{ mobility: w.mobility, age_group: w.senior ? 'senior' : 'adult', is_pregnant: w.is_pregnant }, ...(w.household?.members || [])];
  return householdVpi(people, w.household?.house_type);
}

// [HOW] Hall SOS order (hall WiFi): your team's SOS first, then the highest priority score (VPI), then who sent first. SOS that another team has go last.
export function hallQueue(list = [], roster) {
  const group = (s) => (s.mine ? 0 : s.team?.unit_id == null ? 1 : 2);
  return list
    .map((s) => { const vpi = vpiOf(s, roster); return { ...s, vpi, priority: getVPIPriority(vpi) }; })
    .sort((a, b) => group(a) - group(b) || b.vpi - a.vpi || a.received_ms - b.received_ms);
}

// [HOW] Siren for a Hall SOS (hall WiFi): rings once for each new SOS no team has yet, and again when the hall gives one to this team.
// rung = what already rang on this phone. now = the laptop's time, since a phone's clock can be wrong. An SOS that waited more than 10 minutes stays quiet (it is still on the list).
const RING_FRESH_MS = 10 * 60000;
const givenKey = (s) => `given:${s.id}`;
export function hallRowsToRing(rows, rung, now = Date.now()) {
  return rows.filter((s) => {
    if (s.mine) return Boolean(s.team?.by_hall) && s.team.status === 'on_the_way' && !rung.has(givenKey(s));
    return s.team?.unit_id == null && !rung.has(s.id) && now - s.received_ms < RING_FRESH_MS;
  });
}
export const markHallRung = (rows, rung) => rows.forEach((s) => rung.add(s.mine ? givenKey(s) : s.id));

// The laptop uploads its SOS when the internet is back, so the same SOS shows up on the website and would ring
// again. This finds the Hall SOS it came from: by the website's own number, else the same resident (a ticket)
// or the same place, emergency and number of people. Each Hall SOS stands for one website SOS (s.web_same).
// web = one entry of sosItems() in src/components/SosAlarm.jsx.
export function hallTwin(web, rows, roster) {
  return rows.find((s) => {
    if (s.web_same) return s.web_same === web.sameAs;
    if (s.alert_id && web.key === `A-${s.alert_id}`) return true;
    if (web.uid) return web.uid === s.uid;
    const place = sosPlace({ lat: s.lat, lng: s.lng }, roster?.byUid?.[s.uid]);
    return Boolean(place) && web.type === s.type && web.headcount === s.headcount
      && Math.abs(web.lat - place.lat) < 0.00001 && Math.abs(web.lng - place.lng) < 0.00001;
  }) || null;
}
