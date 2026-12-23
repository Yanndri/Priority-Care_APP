// Nearby SOS (Bluetooth), rescuer screen. Dec 2026.
//
// ===== Ctrl+F guide (full list: docs/BLUETOOTH_RESCUER.md) =====
//   [BLE-NEARBY]  this screen: every SOS this phone heard over Bluetooth
//   [BLE-QUEUE]   order of the list (src/lib/bleRescue.js buildQueue)
//   [BLE-ACCEPT]  Accept button; one SOS at a time; first to accept wins
//   [BLE-STATUS]  On scene / Rescued / Give back buttons
//   [BLE-ROSTER]  names and needs come from the town list saved on this phone
//   [BLE-UPLOAD]  the footer says whether the steps reached the website yet
//   [BLE-DISTANCE] "120 m north-east of you" (src/lib/location.js distanceText)
//   [BLE-AWAKE]   the screen stays on while this list is open
//   [BLE-RING]    the siren for a new SOS is in src/components/SosAlarm.jsx
//
// Works with no internet and no hall WiFi: the rescuer hears SOS from resident phones (directly or
// passed on by up to 3 phones), accepts one, and the resident's phone shows who is coming.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Alert, Linking } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { useSession } from '../../components/SessionProvider';
import { subscribeBle, acceptBleSos, updateBleJob, allowBle, bleSupported, STATUS } from '../../lib/bleRelay';
import { loadRoster, refreshRoster, buildQueue } from '../../lib/bleRescue';
import { distanceText, watchCoords } from '../../lib/location';
import { getDemoSpot } from '../../lib/sharedLocation';
import { keepScreenOn } from '../../lib/screenAwake';
import { getVPITheme } from '../../utils/vpi';
import { EMERGENCY_TYPES } from '../../constants/options';

const clock = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
};
const CANCEL_TEXT = { self_evacuated: 'Household self-evacuated', threat_receded: 'Threat receded, safe at home', accidental: 'Accidental SOS' };
const typeLabel = (t) => { const e = EMERGENCY_TYPES.find((x) => x.id === t); return e ? `${e.icon} ${e.label}` : t; };

export default function NearbySosScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { profile } = useSession();
  const [ble, setBle] = useState(null);
  const [roster, setRoster] = useState(null);
  const [busy, setBusy] = useState(false);
  const [realGps, setRealGps] = useState(null);
  const told = useRef(new Set()); // jobs we already showed a "lost" / "cancelled" box for

  // [BLE-ROSTER] Saved town list: show it at once, refresh it when there is internet.
  useEffect(() => {
    let stop = false;
    loadRoster(profile).then((r) => { if (!stop) setRoster(r); });
    refreshRoster(profile).then((r) => { if (!stop && r) setRoster(r); });
    return () => { stop = true; };
  }, [profile?.uid]);

  useEffect(() => subscribeBle(setBle), []);

  // [BLE-DISTANCE] Follow this phone's own GPS while the screen is open. A demo location picked on the
  // map wins, like everywhere else in the app.
  useFocusEffect(useCallback(() => watchCoords(setRealGps), []));
  const me = getDemoSpot() || realGps;

  // [BLE-AWAKE] Bluetooth stops when the screen turns off, so it stays on while this list is open.
  const listening = Boolean(ble?.listening);
  useFocusEffect(useCallback(() => {
    keepScreenOn('nearby-sos', listening);
    return () => keepScreenOn('nearby-sos', false);
  }, [listening]));

  // [BLE-ACCEPT] Tell the rescuer once when another rescuer was first, or the resident cancelled.
  useEffect(() => {
    for (const j of ble?.jobs || []) {
      if (j.rescuer_uid !== profile?.uid || told.current.has(j.id + j.accepted_s)) continue;
      if (j.lost_to) {
        told.current.add(j.id + j.accepted_s);
        Alert.alert(`${j.lost_to} accepted first`, `${j.lost_to} tapped Accept before you, so they keep this SOS. Pick the next one on the list.`);
      } else if (j.cancelled) {
        told.current.add(j.id + j.accepted_s);
        Alert.alert('The resident cancelled', `Reason: ${CANCEL_TEXT[j.cancelled] || j.cancelled}. You can take the next SOS.`);
      }
    }
  }, [ble?.jobs, profile?.uid]);

  const job = ble?.job || null;
  const queue = buildQueue(ble?.nearby, roster, job, profile?.uid);
  const jobRow = job ? queue.find((q) => q.id === job.id) : null;
  const waiting = (ble?.jobs || []).filter((j) => j.rescuer_uid === profile?.uid).flatMap((j) => j.steps).filter((s) => !s.result).length;

  const run = async (fn, failTitle) => {
    setBusy(true);
    try { await fn(); } catch (e) { Alert.alert(failTitle, e.message); } finally { setBusy(false); }
  };
  const accept = (row) => run(() => acceptBleSos(row.id), 'Could not accept');
  const step = (kind, confirm) => Alert.alert(confirm.title, confirm.text, [
    { text: 'Not yet', style: 'cancel' },
    { text: confirm.ok, style: kind === 'gave_back' ? 'destructive' : 'default', onPress: () => run(() => updateBleJob(kind), 'Could not save') },
  ]);

  const status = !bleSupported() ? 'This phone cannot use Bluetooth SOS (Android app only).'
    : ble?.error === 'NEEDS_PERMISSION' ? 'Bluetooth permission needed.'
    : ble?.error ? `Not listening: ${ble.error}`
    : listening ? '🟢 Listening for SOS over Bluetooth • screen stays on'
    : 'Bluetooth is starting…';

  return (
    <View style={[styles.container, { paddingTop: insets.top + 8 }]}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}><Text style={styles.backText}>‹ Back</Text></TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>📡 Nearby SOS (Bluetooth)</Text>
          <Text style={styles.sub}>{status}</Text>
        </View>
      </View>
      {ble?.error === 'NEEDS_PERMISSION' || /Bluetooth is off/i.test(ble?.error || '') ? (
        <TouchableOpacity style={styles.permBtn} onPress={() => allowBle()}><Text style={styles.permText}>Allow Bluetooth</Text></TouchableOpacity>
      ) : null}

      {/* [BLE-ROSTER] which saved list is on this phone */}
      <Text style={styles.roster}>
        {roster ? `Saved resident list: ${(roster.towns || []).join(', ') || 'your town'}, ${roster.residents.length} residents (updated ${clock(new Date(roster.saved_at).getTime())})`
          : 'No saved resident list yet. Connect to the internet once so names and needs show offline.'}
      </Text>

      {/* [BLE-STATUS] The one SOS this rescuer is handling */}
      {job && jobRow ? (
        <View style={styles.jobCard}>
          <Text style={styles.jobLabel}>YOUR SOS • accepted {clock(job.accepted_s * 1000)}</Text>
          <Text style={styles.jobName}>{jobRow.name}{jobRow.onList ? '' : ' (not on your saved list)'}</Text>
          <Details row={jobRow} me={me} />
          <View style={styles.jobBtns}>
            {job.code === STATUS.ACCEPTED ? (
              <TouchableOpacity style={[styles.btn, styles.btnBlue]} disabled={busy}
                onPress={() => step('on_scene', { title: 'With the resident?', text: 'The resident\'s phone will show that you are there.', ok: 'Yes, on scene' })}>
                <Text style={styles.btnText}>📍 On scene</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity style={[styles.btn, styles.btnGreen]} disabled={busy}
              onPress={() => step('rescued', { title: 'Mark rescued?', text: 'This finishes the SOS. You can then take the next one.', ok: 'Rescued' })}>
              <Text style={styles.btnText}>✅ Rescued</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.btn, styles.btnGrey]} disabled={busy}
              onPress={() => step('gave_back', { title: 'Give this SOS back?', text: 'Another rescuer nearby can accept it.', ok: 'Give back' })}>
              <Text style={styles.btnText}>↩️ Give back</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {/* [BLE-NEARBY] [BLE-QUEUE] Everything heard, most urgent first */}
      <FlatList
        data={queue.filter((q) => !q.mine)}
        keyExtractor={(q) => q.id}
        contentContainerStyle={{ padding: 12, gap: 8 }}
        ListHeaderComponent={queue.length ? <Text style={styles.listHead}>{job ? 'WAITING (finish yours first)' : 'TAP ACCEPT ON THE ONE YOU WILL GO TO'}</Text> : null}
        ListEmptyComponent={job ? null : (
          <Text style={styles.empty}>No SOS heard over Bluetooth yet. Keep PriorityCare open and Bluetooth on. SOS from up to 3 phones away will show here.</Text>
        )}
        renderItem={({ item: q }) => {
          const theme = getVPITheme(q.priority);
          const closed = q.state === 'cancelled' || q.state === 'rescued';
          return (
            <View style={[styles.card, closed && { opacity: 0.55 }]}>
              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.name}>{q.name}</Text>
                  <Text style={styles.meta}>{typeLabel(q.n.sos.type)} • {q.size} {q.size === 1 ? 'person' : 'people'} • sent {clock(q.sent_ms)}</Text>
                </View>
                <View style={[styles.vpi, { backgroundColor: theme.color }]}><Text style={styles.vpiText}>{theme.label} • VPI {q.vpi}</Text></View>
              </View>
              <Details row={q} me={closed ? null : me} short />
              {q.state === 'cancelled' ? <Text style={styles.stateRed}>✕ Cancelled: {CANCEL_TEXT[q.n.cancel.reason] || q.n.cancel.reason}</Text>
                : q.state === 'rescued' ? <Text style={styles.stateGrey}>✅ Rescued by {q.holder.name}</Text>
                : q.state === 'taken' ? <Text style={styles.stateGrey}>🚑 {q.holder.name} accepted at {clock(q.holder.acceptedS * 1000)}</Text>
                : (
                  <TouchableOpacity style={[styles.btn, styles.btnRed, job && styles.btnOff]} disabled={busy || Boolean(job)} onPress={() => accept(q)}>
                    <Text style={styles.btnText}>{job ? 'Finish your current SOS first' : '🚑 Accept'}</Text>
                  </TouchableOpacity>
                )}
            </View>
          );
        }}
      />

      {/* [BLE-UPLOAD] */}
      <Text style={styles.footer}>
        {waiting ? `⏳ ${waiting} step${waiting === 1 ? '' : 's'} saved on this phone. They go to the website as a ticket when this phone has internet.`
          : (ble?.jobs || []).some((j) => j.rescuer_uid === profile?.uid && j.ticket_id) ? '✓ Your Bluetooth rescues are on the website.'
          : 'What you do here goes to the website when this phone has internet.'}
      </Text>
    </View>
  );
}

// Who is there, how far, and what they need. From the saved list when the resident is on it, otherwise
// from the short info their phone sent ([BLE-INFO]).
function Details({ row, me, short }) {
  const r = row.resident;
  // [BLE-DISTANCE] Until this phone has its own GPS position, the job card shows the SOS's coordinates.
  const away = distanceText(me, row.place, row.place?.fromHome)
    || (!short && row.place ? `📍 ${row.place.lat.toFixed(5)}, ${row.place.lng.toFixed(5)}` : '');
  const awayLine = away ? <Text style={styles.away}>{away}</Text> : null;
  if (!r) {
    return (
      <View>
        {awayLine}
        <Text style={styles.detail}>{row.needs?.length ? `Needs: ${row.needs.join(', ')}` : 'No special needs sent.'}</Text>
      </View>
    );
  }
  const people = (r.people || []).map((p) => `${p.name}${p.relationship ? ` (${p.relationship})` : ''}${p.mobility && p.mobility !== 'ambulatory' ? `, ${p.mobility}` : ''}${p.is_pregnant ? ', pregnant' : ''}`);
  return (
    <View>
      {awayLine}
      <Text style={styles.detail}>Brgy. {r.barangay}{r.sitio ? `, ${r.sitio}` : ''}{r.landmark ? ` • 🚩 ${r.landmark}` : ''}</Text>
      {!short && people.length ? <Text style={styles.detail}>👪 {people.join('; ')}</Text> : null}
      {!short && r.contact_no ? (
        <Text style={styles.link} onPress={() => Linking.openURL(`tel:${r.contact_no}`)}>📞 {r.contact_no}{r.emerg_no ? `  •  Emergency: ${r.emerg_name || ''} ${r.emerg_no}` : ''}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8FAFC' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingBottom: 10, backgroundColor: '#FFF', borderBottomWidth: 1, borderColor: '#E2E8F0' },
  back: { paddingVertical: 6, paddingRight: 6 },
  backText: { color: '#1E3A8A', fontWeight: '800', fontSize: 15 },
  title: { fontSize: 17, fontWeight: '900', color: '#0F172A' },
  sub: { fontSize: 11.5, color: '#475569', fontWeight: '700', marginTop: 2 },
  permBtn: { backgroundColor: '#1E3A8A', margin: 12, marginBottom: 0, padding: 10, borderRadius: 8, alignItems: 'center' },
  permText: { color: '#FFF', fontWeight: '900' },
  roster: { fontSize: 11, color: '#64748B', fontWeight: '600', paddingHorizontal: 14, paddingTop: 8 },
  jobCard: { backgroundColor: '#EFF6FF', borderWidth: 2, borderColor: '#1D4ED8', margin: 12, marginBottom: 0, padding: 12, borderRadius: 12 },
  jobLabel: { color: '#1D4ED8', fontSize: 10.5, fontWeight: '900' },
  jobName: { color: '#0F172A', fontSize: 17, fontWeight: '900', marginTop: 2 },
  jobBtns: { flexDirection: 'row', gap: 6, marginTop: 10, flexWrap: 'wrap' },
  listHead: { fontSize: 10.5, fontWeight: '900', color: '#64748B', marginBottom: 2 },
  empty: { textAlign: 'center', color: '#64748B', marginTop: 24, paddingHorizontal: 16 },
  card: { backgroundColor: '#FFF', padding: 12, borderRadius: 12, borderWidth: 1, borderColor: '#E2E8F0' },
  row: { flexDirection: 'row', alignItems: 'flex-start' },
  name: { fontSize: 15, fontWeight: '900', color: '#0F172A' },
  meta: { fontSize: 11.5, color: '#475569', fontWeight: '600', marginTop: 2 },
  vpi: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, marginLeft: 8 },
  vpiText: { color: '#FFF', fontSize: 10, fontWeight: '900' },
  detail: { fontSize: 12, color: '#334155', marginTop: 4 },
  away: { fontSize: 13.5, color: '#1E3A8A', fontWeight: '900', marginTop: 5 },
  link: { fontSize: 12, color: '#1D4ED8', fontWeight: '800', marginTop: 4 },
  stateRed: { color: '#DC2626', fontWeight: '800', fontSize: 12, marginTop: 8 },
  stateGrey: { color: '#475569', fontWeight: '800', fontSize: 12, marginTop: 8 },
  btn: { paddingHorizontal: 12, paddingVertical: 9, borderRadius: 8, alignItems: 'center', marginTop: 8 },
  btnRed: { backgroundColor: '#DC2626' },
  btnBlue: { backgroundColor: '#0EA5E9' },
  btnGreen: { backgroundColor: '#16A34A' },
  btnGrey: { backgroundColor: '#475569' },
  btnOff: { backgroundColor: '#94A3B8' },
  btnText: { color: '#FFF', fontWeight: '900', fontSize: 13 },
  footer: { fontSize: 11.5, color: '#475569', fontWeight: '700', padding: 12, backgroundColor: '#FFF', borderTopWidth: 1, borderColor: '#E2E8F0' },
});
