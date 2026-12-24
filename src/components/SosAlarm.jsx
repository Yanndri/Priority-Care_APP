// Rings the rescuer's phone when a new SOS comes in: a loud siren, vibration, a phone
// notification (src/lib/alarm.js), and a full-screen red alert. Mounted once in the rescuer layout so it works
// on every rescuer screen. Alerts that are already open when the app starts do not ring.
//
// [BLE-RING] An SOS heard over Bluetooth rings the same siren, with no internet and no hall WiFi. Each SOS
// rings once: if it reaches the website later, the phone stays quiet (src/lib/bleRescue.js bleTwin).
//
// [HALL-RING] A new SOS on the hall laptop's list rings it too, on the hall WiFi with no internet. The phone asks
// the laptop every 5 seconds. Also once each, whichever way the SOS reaches this phone (src/lib/hallSos.js).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { useSession } from './SessionProvider';
import { prepareAlarm, soundAlarm, stopAlarm, onAlarmTap } from '../lib/alarm';
import { bleState, markNearby, subscribeBle } from '../lib/bleRelay';
import { bleTwin, buildQueue, loadRoster, rowsToRing } from '../lib/bleRescue';
import { hallQueue, hallRowsToRing, hallTwin, markHallRung } from '../lib/hallSos';
import { hallStatus } from '../lib/hallConnect';
import { rescuerHubFetch } from '../lib/localHub';
import { getRescuerFeed, listBarangays, onLiveSignal, subscribe } from '../services/api';
import { EMERGENCY_TYPES } from '../constants/options';

const POLL_MS = 15000;
const HALL_POLL_MS = 5000; // [HALL-RING]

const LEVEL = { 3: 'Critical', 2: 'Needs help', 1: 'Low' };
const typeLabel = (type) => {
  const t = EMERGENCY_TYPES.find((e) => e.id === type);
  return t ? `${t.icon} ${t.label}` : `⚠️ ${type ? type.charAt(0) + type.slice(1).toLowerCase() : 'Emergency'}`;
};

// One entry per SOS the rescuer can see: their unit's tickets and the open SOS calls.
function sosItems(feed, barangayNames) {
  const items = [];
  (feed.tickets || []).forEach((t) => {
    if (!t.sos || t.sos.status === 'cancelled' || t.sos.status === 'resolved') return;
    items.push({
      key: `T-${t.ticket_id}`,
      sameAs: `${t.sos.created_at}|${t.sos.alert_type}`,
      mine: true,
      type: t.sos.alert_type,
      level: t.sos.alert_level,
      name: t.resident?.name || t.subject || 'Resident',
      place: t.barangay_name ? `Brgy. ${t.barangay_name}` : '',
      headcount: t.sos.headcount,
      uid: t.resident?.uid || null, // [BLE-RING] for bleTwin
    });
  });
  (feed.active_sos || []).forEach((a) => {
    items.push({
      key: `A-${a.alert_id}`,
      sameAs: `${a.created_at}|${a.alert_type}`,
      mine: false,
      type: a.alert_type,
      level: a.alert_level,
      name: a.resident_name || 'Resident',
      place: barangayNames[a.barangay_id] ? `Brgy. ${barangayNames[a.barangay_id]}` : '',
      headcount: a.headcount,
      lat: Number(a.latitude), // [BLE-RING] for bleTwin
      lng: Number(a.longitude),
    });
  });
  return items;
}

// [BLE-RING] The same kind of entry for an SOS heard over Bluetooth (q = a row of buildQueue). Its name comes
// from the saved resident list, or from the short info the resident's phone sends a moment later.
const bleItem = (q) => ({
  key: `B-${q.id}`,
  ble: q.id,
  type: q.n.sos.type,
  level: { CRITICAL: 3, ASSISTED: 2, LOW: 1 }[q.priority],
  name: q.onList || q.n.info?.shortName ? q.name : 'Resident nearby',
  place: q.resident?.barangay ? `Brgy. ${q.resident.barangay}` : '',
  headcount: q.size,
});

// [HALL-RING] The same kind of entry for an SOS on the hall laptop's list (s = a row of hallQueue).
const hallItem = (s) => ({
  key: `H-${s.id}`,
  hall: s.id,
  mine: s.mine,
  type: s.type,
  level: { CRITICAL: 3, ASSISTED: 2, LOW: 1 }[s.priority],
  name: s.name,
  place: s.who?.barangay ? `Brgy. ${s.who.barangay}` : '',
  headcount: s.headcount,
});

export function SosWatcher({ enabled = true }) {
  const router = useRouter();
  const pathname = usePathname();
  const { profile } = useSession();
  const uid = profile?.uid || null;
  const [ringing, setRinging] = useState([]); // the new SOS calls shown on the red screen
  const seen = useRef(null);
  const names = useRef({});
  const lastFeed = useRef({ items: [], at: 0 }); // [BLE-RING] what the website showed last
  const hallRows = useRef([]); // [HALL-RING] the hall's list as last seen, and what this team had
  const hallRung = useRef(new Set()); // [HALL-RING] what already rang
  const me = useRef(profile);
  useEffect(() => { me.current = profile; }, [profile]);

  const silence = useCallback(() => {
    stopAlarm();
    setRinging([]);
  }, []);

  const ring = useCallback((fresh) => {
    setRinging((now) => [...fresh, ...now].slice(0, 5));
    const first = fresh[0];
    soundAlarm({
      title: fresh.length > 1
        ? `🚨 ${fresh.length} new SOS alerts`
        : `🚨 ${first.ble ? 'New SOS nearby' : first.hall ? (first.mine ? 'The hall sent your team to an SOS' : 'New SOS at the hall') : first.mine ? 'SOS assigned to your unit' : 'New SOS alert'}`,
      body: fresh.map((s) => `${typeLabel(s.type)} • ${s.name}${s.place ? `, ${s.place}` : ''}`).join('\n'),
      data: { kind: first.ble ? 'ble-sos' : first.hall ? 'hall-sos' : 'sos' },
    });
  }, []);

  // [BLE-RING] Did this phone already ring for this SOS over Bluetooth? A ticket for it ("assigned to
  // your unit") is still news, unless this rescuer is the one who accepted it over Bluetooth.
  const rangOverBle = useCallback((s, roster) => {
    const { nearby, jobs } = bleState();
    const twin = bleTwin(s, nearby, roster);
    if (!twin) return false;
    markNearby([twin.id], { web: s.sameAs });
    return jobs.some((j) => j.id === twin.id && j.rescuer_uid === uid && !j.lost_to) || Boolean(twin.rang && !s.mine);
  }, [uid]);

  // [HALL-RING] Did this phone already ring for this SOS on the hall WiFi, or does its team already have it there?
  const rangAtHall = useCallback((s, roster) => {
    const twin = hallTwin(s, hallRows.current, roster);
    if (!twin) return false;
    twin.web_same = s.sameAs;
    return Boolean(twin.mine) || (hallRung.current.has(twin.id) && !s.mine);
  }, []);

  const check = useCallback(async () => {
    try {
      const [feed, roster] = await Promise.all([getRescuerFeed(), loadRoster({ uid })]);
      const items = sosItems(feed, names.current);
      lastFeed.current = { items, at: Date.now() };
      const fresh = items.filter((s) => !seen.current?.has(s.key) && !rangOverBle(s, roster) && !rangAtHall(s, roster));
      if (seen.current) {
        // A ticket for an SOS that already rang only rings again because it was just assigned to you.
        const byCall = new Map();
        fresh.forEach((s) => { if (!byCall.has(s.sameAs) || s.mine) byCall.set(s.sameAs, s); });
        if (byCall.size) ring([...byCall.values()]);
        items.forEach((s) => seen.current.add(s.key));
      } else {
        seen.current = new Set(items.map((s) => s.key));
      }
    } catch { /* offline: try again on the next change or poll */ }
  }, [ring, rangOverBle, rangAtHall, uid]);

  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    prepareAlarm();
    listBarangays()
      .then((list) => { if (alive) names.current = Object.fromEntries(list.map((b) => [b.barangay_id, b.barangay_name])); })
      .catch(() => {})
      .finally(() => { if (alive) check(); });

    const unsubscribe = subscribe(['sos_alerts', 'dispatch_tickets'], check);
    const unsignal = onLiveSignal(['sos', 'tickets'], check);
    const timer = setInterval(check, POLL_MS);
    // Tapping the phone notification opens the SOS list and stops the siren.
    const untap = onAlarmTap('sos', () => {
      setRinging([]);
      router.push('/(rescuer)');
    });
    return () => {
      alive = false;
      unsubscribe();
      unsignal();
      clearInterval(timer);
      untap();
      stopAlarm();
    };
  }, [enabled, check, silence, router]);

  // [BLE-RING] Rings for every SOS this phone hears over Bluetooth, once each. If the resident cancels, or
  // another rescuer accepts first, it leaves the red screen (and the siren stops when nothing is left).
  useEffect(() => {
    if (!enabled || !uid) return undefined;
    let alive = true;
    const unsubscribe = subscribeBle(async (s) => {
      const roster = await loadRoster({ uid });
      if (!alive) return;
      const rows = buildQueue(s.nearby, roster, s.job, uid);
      const open = new Map(rows.filter((q) => q.state === 'open').map((q) => [q.id, q]));
      setRinging((now) => (now.some((x) => x.ble)
        ? now.flatMap((x) => (!x.ble ? [x] : open.has(x.ble) ? [bleItem(open.get(x.ble))] : []))
        : now));
      const news = rowsToRing(rows);
      if (!news.length) return;
      markNearby(news.map((q) => q.id), { rang: true });
      // The other way around: the website showed (and rang) this same SOS in the last minute.
      const onWeb = Date.now() - lastFeed.current.at < 60000 ? lastFeed.current.items : [];
      const fresh = news.filter((q) => {
        const web = onWeb.find((w) => bleTwin(w, [q.n], roster));
        if (web) markNearby([q.id], { web: web.sameAs });
        return !web && !hallRung.current.has(`ble-${q.id}`); // or it already rang from the hall's list [HALL-RING]
      });
      if (fresh.length) ring(fresh.map(bleItem));
    });
    return () => { alive = false; unsubscribe(); };
  }, [enabled, uid, ring]);

  // [HALL-RING] Rings for every new SOS on the hall laptop's list, and when the hall sends this team to one. If it
  // is canceled, or a team takes it, it leaves the red screen (and the siren stops when nothing is left).
  useEffect(() => {
    if (!enabled || !uid) return undefined;
    let alive = true;
    let timer = null;
    let first = true;
    const look = async () => {
      if ((await hallStatus(me.current)).status !== 'allowed') return;
      const data = await rescuerHubFetch(me.current, '/api/rescuer/sos');
      const roster = await loadRoster({ uid });
      if (!alive) return;
      const before = hallRows.current;
      const rows = hallQueue(data?.sos, roster).map((s) => ({ ...s, web_same: before.find((b) => b.id === s.id)?.web_same }));
      hallRows.current = [...rows, ...before.filter((b) => b.mine && !rows.some((s) => s.id === b.id))];
      const open = new Map(rows.filter((s) => (s.mine ? s.team?.by_hall : s.team?.unit_id == null)).map((s) => [s.id, s]));
      setRinging((now) => (now.some((x) => x.hall)
        ? now.flatMap((x) => (!x.hall ? [x] : open.has(x.hall) ? [hallItem(open.get(x.hall))] : []))
        : now));
      if (first) markHallRung(rows.filter((s) => s.mine), hallRung.current); // the team already knew these
      first = false;
      const news = hallRowsToRing(rows, hallRung.current, data?.now_ms);
      if (!news.length) return;
      markHallRung(news, hallRung.current);
      // The same SOS may have rung already, over Bluetooth or from the website in the last minute.
      const { nearby } = bleState();
      const onWeb = Date.now() - lastFeed.current.at < 60000 ? lastFeed.current.items : [];
      const fresh = news.filter((s) => {
        const web = onWeb.find((w) => hallTwin(w, [s], roster));
        if (web) s.web_same = web.sameAs;
        return s.mine || (!web && !nearby.some((n) => `ble-${n.id}` === s.id && n.rang));
      });
      if (fresh.length) ring(fresh.map(hallItem));
    };
    const loop = async () => {
      await look().catch(() => {}); // not on the hall WiFi right now
      if (alive) timer = setTimeout(loop, HALL_POLL_MS);
    };
    loop();
    return () => { alive = false; clearTimeout(timer); };
  }, [enabled, uid, ring]);

  // The red screen went empty by itself (cancelled, or taken by another rescuer): stop the siren too.
  const wasRinging = useRef(false);
  useEffect(() => {
    if (!ringing.length && wasRinging.current) stopAlarm();
    wasRinging.current = ringing.length > 0;
  }, [ringing.length]);

  // [BLE-RING] [HALL-RING] The newest one decides which list opens: Nearby SOS for Bluetooth, Hall SOS for the
  // hall laptop's list, SOS calls for the rest.
  const openList = useCallback((list) => {
    silence();
    if (!list) router.push('/(rescuer)');
    else if (pathname !== `/${list}`) router.push(`/(rescuer)/${list}`);
  }, [silence, router, pathname]);
  useEffect(() => (enabled ? onAlarmTap('ble-sos', () => openList('nearby')) : undefined), [enabled, openList]);
  useEffect(() => (enabled ? onAlarmTap('hall-sos', () => openList('hall')) : undefined), [enabled, openList]);
  const newestList = ringing[0]?.ble ? 'nearby' : ringing[0]?.hall ? 'hall' : null;

  return (
    <Modal visible={ringing.length > 0} animationType="fade" transparent={false} onRequestClose={silence}>
      <View style={styles.screen} accessibilityRole="alert">
        <Text style={styles.siren}>🚨</Text>
        <Text style={styles.title}>{ringing.length > 1 ? `${ringing.length} NEW SOS ALERTS` : 'NEW SOS ALERT'}</Text>
        <View style={styles.list}>
          {ringing.map((s) => (
            <View key={s.key} style={styles.card}>
              <Text style={styles.type}>{typeLabel(s.type)}</Text>
              <Text style={styles.name}>{s.name}{s.place ? ` • ${s.place}` : ''}</Text>
              <Text style={styles.meta}>
                {[LEVEL[s.level], s.headcount ? `${s.headcount} ${s.headcount === 1 ? 'person' : 'people'}` : null,
                  s.mine ? 'Assigned to your unit' : s.ble ? 'Heard over Bluetooth' : s.hall ? 'At the barangay hall' : null]
                  .filter(Boolean).join(' • ')}
              </Text>
            </View>
          ))}
        </View>
        <TouchableOpacity style={styles.primary} onPress={() => openList(newestList)} accessibilityRole="button">
          <Text style={styles.primaryText}>{newestList === 'nearby' ? 'Open Nearby SOS' : newestList === 'hall' ? 'Open Hall SOS' : 'Open SOS list'}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.secondary} onPress={silence} accessibilityRole="button">
          <Text style={styles.secondaryText}>Silence alarm</Text>
        </TouchableOpacity>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#B91C1C', alignItems: 'center', justifyContent: 'center', padding: 24 },
  siren: { fontSize: 64 },
  title: { color: '#FFF', fontSize: 28, fontWeight: '900', letterSpacing: 1, marginTop: 8, textAlign: 'center' },
  list: { alignSelf: 'stretch', gap: 10, marginVertical: 24 },
  card: { backgroundColor: 'rgba(255,255,255,0.14)', borderRadius: 12, padding: 14 },
  type: { color: '#FFF', fontSize: 18, fontWeight: '800' },
  name: { color: '#FFF', fontSize: 15, fontWeight: '600', marginTop: 4 },
  meta: { color: '#FEE2E2', fontSize: 13, marginTop: 4 },
  primary: { alignSelf: 'stretch', backgroundColor: '#FFF', borderRadius: 12, paddingVertical: 16, alignItems: 'center' },
  primaryText: { color: '#B91C1C', fontSize: 17, fontWeight: '800' },
  secondary: { alignSelf: 'stretch', paddingVertical: 14, alignItems: 'center', marginTop: 8 },
  secondaryText: { color: '#FFF', fontSize: 15, fontWeight: '700' },
});
