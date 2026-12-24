// Hall SOS list (rescuers offline, step 3).
// When there is no internet, the barangay hall's WiFi hub still has every SOS that phones sent
// to it. A rescuer phone connects to the hall by itself on its WiFi (src/lib/hallConnect.js) and sees that
// list here, the most vulnerable household first (src/lib/hallSos.js): who sent it, their household and needs, how far and which way from this phone, and pins on
// the map saved on this phone (Profile > Offline map). Refreshes every 10 seconds.
// Steps 4 to 6: a team claims an SOS here (first claim wins), then taps I'm with them, Rescued here
// or Brought to center. Those three are saved on the phone if the hall can't be reached and sent
// later. While the team has an SOS, the phone tells the hall where it is every 30 seconds.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Linking, ActivityIndicator, Alert, Modal, TextInput, ScrollView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import BottomNav from '../../components/BottomNav';
import OfflineMap from '../../components/offlineMap';
import { useSession } from '../../components/SessionProvider';
import KeyboardSafe from '../../components/KeyboardSafe';
import {
  rescuerHubFetch, claimHallSos, giveBackHallSos, sendFieldUpdate, flushFieldUpdates,
  savedFieldUpdates, sendTeamPosition,
} from '../../lib/localHub';
import { hallStatus } from '../../lib/hallConnect';
import { hallQueue } from '../../lib/hallSos';
import { loadRoster } from '../../lib/bleRescue';
import { getVPITheme } from '../../utils/vpi';
import { watchCoords, distanceMeters, distanceText, formatDistance } from '../../lib/location';
import { getDemoSpot } from '../../lib/sharedLocation';
import { getOfflineMapInfo } from '../../services/tileDownloader';

const TYPE = { FLOOD: '🌊 Flood', FIRE: '🔥 Fire', MEDICAL: '🩺 Medical', TRAPPED: '🧱 Trapped', OTHER: '🆘 Emergency' };
const clock = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
};
const ago = (ms) => {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ${min % 60} min ago`;
};
const TEAM_NOW = { on_the_way: 'on the way', on_scene: 'with the resident', rescued: 'rescued them', brought: 'brought them to a center' };
const GIVE_BACK_REASONS = ['Road blocked', 'Need a bigger boat', 'Too far for us', 'Another team is closer'];
const needy = (p) => p.is_pregnant || (p.mobility && !/^(independent|normal|none|ambulatory)$/i.test(p.mobility)) || p.needs;
// [CENTER-FULL] "Full, go next" with no internet. The hall laptop counts the free spaces and picks the nearest
// open center with room for this group (centersNow and nearestCenter in the website's wifi-hub/server.mjs).
const centerLine = (c) => {
  if (c.arrived) return `🏫 Checked in at ${c.name}`;
  const place = `${c.name} (${c.km} km)`;
  if (c.full) return `🏫 Every open center is full. Nearest: ${place}`;
  return `🏫 Nearest center${c.room ? ' with space' : ''}: ${place}${c.room ? `, ${c.room}` : ''}${c.skipped ? `\n${c.skipped}` : ''}`;
};
const hasRoom = (c, people) => c.free == null || c.free >= people;
const needText = (p) => [p.is_pregnant ? 'pregnant' : '', p.mobility && !/^(independent|normal|none|ambulatory)$/i.test(p.mobility) ? String(p.mobility).replace(/_/g, ' ') : '', p.needs || '']
  .filter(Boolean).join(', ');

export default function HallSosScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { profile } = useSession();
  const [hub, setHub] = useState({ status: 'checking' });
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [realGps, setRealGps] = useState(null);
  const gps = getDemoSpot() || realGps; // a demo location picked on the map wins, like everywhere else
  const [savedMap, setSavedMap] = useState(false);
  const [selected, setSelected] = useState(null);
  const [saved, setSaved] = useState([]);          // field updates saved on this phone, not sent yet
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [backFor, setBackFor] = useState(null);    // the SOS being given back
  const [otherReason, setOtherReason] = useState('');
  const [bringFor, setBringFor] = useState(null);  // the SOS being brought to a center
  const [bringCount, setBringCount] = useState('');
  const gpsRef = useRef(null);
  gpsRef.current = gps;

  useEffect(() => watchCoords(setRealGps), []);
  useEffect(() => { getOfflineMapInfo().then((info) => setSavedMap(Boolean(info))).catch(() => {}); }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const status = await hallStatus(profile);
      setHub(status);
      if (status.status !== 'allowed') { setData(null); setError(''); return; }
      // Updates saved while away from the hall WiFi go first, so the list below already has them.
      const flushed = await flushFieldUpdates(profile);
      if (flushed.sent) setNotice(`✅ ${flushed.sent} saved update${flushed.sent === 1 ? '' : 's'} reached the hall.`);
      if (flushed.refused.length) setNotice(`⚠️ The hall did not use a saved update: ${flushed.refused[0].error}`);
      const next = await rescuerHubFetch(profile, '/api/rescuer/sos');
      setData(next);
      setError('');
      if (next?.me?.claims > 0) sendTeamPosition(profile, gpsRef.current);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaved(await savedFieldUpdates(profile).catch(() => []));
      setLoading(false);
    }
  }, [profile]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, [load]);

  // ---------- Team actions ----------
  const run = async (sosId, work) => {
    setBusyId(sosId);
    try { await work(); } catch (e) { Alert.alert('Not done', e.message); } finally { setBusyId(null); load(); }
  };
  const claim = (s) => run(s.id, async () => {
    await claimHallSos(profile, s.id);
    setNotice(`🚑 Your team has ${s.name}'s SOS. The hall and the resident now see you are on the way.`);
  });
  const update = (s, kind, extra = {}) => run(s.id, async () => {
    const out = await sendFieldUpdate(profile, { sosId: s.id, kind, ...extra });
    const what = kind === 'on_scene' ? "I'm with them" : kind === 'rescued' ? 'Rescued here' : `Brought to ${extra.center_name}`;
    setNotice(out.sent
      ? `✅ "${what}" reached the hall.${kind === 'on_scene' ? '' : ' The SOS is marked Rescued and leaves this list.'}`
      : `⏳ "${what}" is saved on this phone. It goes to the hall by itself when you are back on the hall WiFi.`);
  });
  const rescuedHere = (s) => Alert.alert('Rescued here?', `${s.name} is safe and stays where they are. The hall and the resident see Rescued.`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Yes, rescued', onPress: () => update(s, 'rescued') },
  ]);
  const giveBack = (reason) => {
    const s = backFor; const why = String(reason || '').trim();
    if (!why) return Alert.alert('Add a reason', 'Pick or type why your team is giving it back.');
    setBackFor(null); setOtherReason('');
    run(s.id, async () => {
      await giveBackHallSos(profile, s.id, why);
      setNotice(`↩️ You gave back ${s.name}'s SOS. It is back on every team's list, and the hall sees why.`);
    });
  };
  const openBring = (s) => {
    setBringFor(s);
    setBringCount(String(s.headcount || ((s.who?.household?.members?.length || 0) + 1)));
  };
  const bring = (c, sure = false) => {
    const s = bringFor; const n = Math.round(Number(bringCount));
    if (!(n >= 1 && n <= 50)) return Alert.alert('How many people?', 'Type 1 to 50.');
    if (!sure && !hasRoom(c, n)) { // [CENTER-FULL] ask, never refuse: they may already be at the door
      return Alert.alert(c.full ? `${c.name} is full` : `${c.name} has only ${c.free} space${c.free === 1 ? '' : 's'} left`,
        `Bring ${n} ${n === 1 ? 'person' : 'people'} there anyway?`, [
          { text: 'Pick another', style: 'cancel' },
          { text: 'Yes, bring them', onPress: () => bring(c, true) },
        ]);
    }
    setBringFor(null);
    update(s, 'brought', { center_id: c.center_id, center_name: c.name, headcount: n });
  };

  const [roster, setRoster] = useState(null); // the saved resident list, for the same score as in Nearby
  useEffect(() => { loadRoster(profile).then(setRoster).catch(() => {}); }, [profile]);
  const list = useMemo(() => hallQueue(data?.sos, roster), [data, roster]);
  const pins = useMemo(() => list.filter((s) => s.lat != null).map((s) => ({
    id: s.id, name: s.name, lat: s.lat, lng: s.lng, homeLat: s.home_lat, homeLng: s.home_lng,
    sosActive: true, verificationStatus: 'UNVERIFIED', color: '#DC2626',
  })), [list]);
  const shelters = useMemo(() => (data?.centers || []).map((c) => ({
    id: c.center_id, name: c.name, lat: c.lat, lng: c.lng, occupied: c.occupied || 0, capacity: c.capacity || 0,
  })), [data]);
  const selectedPin = pins.find((p) => p.id === selected) || null;
  // [CENTER-FULL] Centers with room for everyone first, nearest first; the full ones last.
  const bringPeople = Math.round(Number(bringCount)) || 1;
  const bringCenters = useMemo(() => {
    const from = bringFor?.lat != null ? { lat: bringFor.lat, lng: bringFor.lng } : gps;
    return (data?.centers || []).map((c) => ({ ...c, m: distanceMeters(from, { lat: c.lat, lng: c.lng }) }))
      .sort((a, b) => hasRoom(b, bringPeople) - hasRoom(a, bringPeople) || (a.m ?? 1e9) - (b.m ?? 1e9));
  }, [bringFor, data, gps, bringPeople]);
  const savedFor = (id) => saved.filter((u) => u.report_id === id);

  // The team part of each card: Claim, or this team's next step, or which team has it.
  const teamBox = (s) => {
    const t = s.team;
    const mine = s.mine || savedFor(s.id).length > 0;
    const busy = busyId === s.id;
    const pending = savedFor(s.id);
    const status = pending.length ? pending[pending.length - 1].kind : t?.status;
    const Big = ({ label, color, onPress }) => (
      <TouchableOpacity style={[styles.big, { backgroundColor: color }]} onPress={onPress} disabled={busy} activeOpacity={0.85}>
        {busy ? <ActivityIndicator color="#FFF" /> : <Text style={styles.bigText}>{label}</Text>}
      </TouchableOpacity>
    );
    if (!mine && t?.unit_id != null) {
      return <Text style={styles.otherTeam}>🚒 {t.team || 'Another team'} has this SOS ({TEAM_NOW[t.status] || t.status}).</Text>;
    }
    if (!mine) {
      return (
        <View style={styles.teamBox}>
          {t?.gave_back ? (
            <Text style={styles.warn}>↩️ {t.gave_back.team || 'A team'} gave this back: “{t.gave_back.reason}”</Text>
          ) : null}
          {data?.me?.unit_id == null ? (
            <Text style={styles.small}>You are not in a rescue team, so you can't claim. Ask the MDRRMO to add you to a team.</Text>
          ) : (
            <>
              <Big label="🚑 CLAIM & GO" color="#1E3A8A" onPress={() => claim(s)} />
              <Text style={styles.small}>Your team takes this SOS. The hall and the resident see you are on the way, and other teams can't take it.</Text>
            </>
          )}
        </View>
      );
    }
    return (
      <View style={styles.teamBox}>
        <Text style={styles.mineText}>🚑 YOUR TEAM HAS THIS SOS • {String(TEAM_NOW[status] || status).toUpperCase()}</Text>
        {status === 'on_the_way' && (
          <>
            <Big label="📍 I'M WITH THEM" color="#7C3AED" onPress={() => update(s, 'on_scene')} />
            <Text style={styles.small}>Tap when you reach them. The hall and the resident see it.</Text>
          </>
        )}
        {status === 'on_scene' && (
          <>
            <View style={styles.twoRow}>
              <TouchableOpacity style={[styles.half, { backgroundColor: '#1D4ED8' }]} onPress={() => openBring(s)} disabled={busy}>
                {busy ? <ActivityIndicator color="#FFF" /> : <Text style={styles.bigText}>🏫 Brought to center</Text>}
              </TouchableOpacity>
              <TouchableOpacity style={[styles.half, { backgroundColor: '#15803D' }]} onPress={() => rescuedHere(s)} disabled={busy}>
                <Text style={styles.bigText}>✅ Rescued here</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.small}>Brought to center also checks them in at that center. Both mark the SOS Rescued.</Text>
          </>
        )}
        {pending.length > 0 && (
          <Text style={styles.savedLine}>⏳ Saved on this phone. It goes to the hall by itself when you are back on the hall WiFi.</Text>
        )}
        {(status === 'on_the_way' || status === 'on_scene') && !pending.length && (
          <TouchableOpacity style={[styles.smallBtn, styles.smallBtnDanger]} onPress={() => setBackFor(s)} disabled={busy}>
            <Text style={[styles.smallBtnText, { color: '#B91C1C' }]}>↩️ Give back to the hall</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  };

  const notAllowed = hub.status !== 'allowed' && hub.status !== 'checking';
  return (
    <View style={[styles.container, { paddingTop: insets.top + 8 }]}>
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={styles.sub}>BARANGAY HALL WIFI HUB{data?.barangay ? ` • BRGY. ${data.barangay.toUpperCase()}` : ''}</Text>
          <Text style={styles.title}>Hall SOS list ({list.length})</Text>
        </View>
        {loading ? <ActivityIndicator color="#1E3A8A" /> : (
          <TouchableOpacity style={styles.refreshBtn} onPress={load}><Text style={styles.refreshText}>Refresh</Text></TouchableOpacity>
        )}
      </View>

      {notAllowed ? (
        <View style={styles.center}>
          <Text style={styles.centerTitle}>This phone is not connected to the hall.</Text>
          <Text style={styles.help}>
            {hub.status === 'pending' ? 'The hall has not pressed Allow yet. Ask the staff at the hall laptop.'
              : 'Connect to the hall WiFi. This phone then connects to the hall by itself. If it does not, open Profile and tap Connect to hall.'}
          </Text>
          <TouchableOpacity style={styles.primary} onPress={() => router.replace('/(rescuer)/profile')}>
            <Text style={styles.primaryText}>Open Profile</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          {error ? <Text style={styles.error}>⚠️ {error}</Text> : null}
          {notice ? <Text style={styles.notice} onPress={() => setNotice('')}>{notice}</Text> : null}
          {saved.length > 0 && error ? (
            <Text style={styles.savedBar}>⏳ {saved.length} update{saved.length === 1 ? ' is' : 's are'} saved on this phone. They go to the hall by themselves when you are back on the hall WiFi.</Text>
          ) : null}
          {data?.copy_stale ? (
            <Text style={styles.error}>⚠️ The hall's copy of residents is more than a day old. Names, addresses and households may be out of date.</Text>
          ) : null}
          <View style={styles.mapBox}>
            <OfflineMap
              role="rescuer"
              residents={pins}
              shelters={shelters}
              gpsLabel={data?.me?.team || 'You'}
              userGpsCoords={gps}
              gpsMode="REAL"
              isOffline={savedMap}
              selectedResident={selectedPin}
              onPinSelect={(p) => setSelected(p?.id || null)}
              onMapClick={() => setSelected(null)}
            />
            {!savedMap && (
              <Text style={styles.mapHint}>No map saved on this phone, so the map may be blank offline. Save it in Profile while online.</Text>
            )}
          </View>
          <FlatList
            data={list}
            keyExtractor={(s) => s.id}
            contentContainerStyle={{ padding: 12, gap: 10, paddingBottom: 24 }}
            ListEmptyComponent={<Text style={styles.empty}>{error && !data
              ? "Can't reach the hall laptop. Check that this phone and the hall laptop are both on the hall WiFi."
              : hub.status === 'checking' || !data ? 'Asking the hall…' : 'No SOS waiting at the hall right now.'}</Text>}
            renderItem={({ item: s }) => {
              const who = s.who || {};
              const away = distanceText(gps, s, s.location_from === 'home'); // [BLE-DISTANCE]
              const members = who.household?.members || [];
              const isSel = selected === s.id;
              return (
                <TouchableOpacity activeOpacity={0.85} onPress={() => setSelected(isSel ? null : s.id)} style={[styles.card, s.mine && styles.cardMine, isSel && styles.cardSel]}>
                  <View style={styles.rowTop}>
                    <Text style={styles.name}>{s.name}</Text>
                    <Text style={styles.time}>{clock(s.received_ms)} • {ago(s.received_ms)}</Text>
                  </View>
                  {who.found ? (
                    <View style={[styles.vpi, { backgroundColor: getVPITheme(s.priority).color }]}>
                      <Text style={styles.vpiText}>{getVPITheme(s.priority).label} • VPI {s.vpi}</Text>
                    </View>
                  ) : null}
                  <Text style={styles.meta}>
                    {TYPE[s.type] || s.type} • {s.headcount ? `${s.headcount} people` : 'headcount not given'}
                    {s.uploaded ? ' • on the website' : ' • not on the website yet'}
                  </Text>
                  {s.web?.team ? (
                    <Text style={styles.meta}>🚒 Website: {s.web.team}{s.web.ticket_status ? ` (${String(s.web.ticket_status).replace(/_/g, ' ')})` : ''}</Text>
                  ) : null}
                  {!who.found && <Text style={styles.warn}>⚠️ Not on the barangay list (number {s.contact})</Text>}
                  {away ? <Text style={styles.dist}>{away}</Text> : null}
                  {s.location_from === 'none' && <Text style={styles.warn}>No location in the SOS and no home pin.</Text>}
                  {who.found && (
                    <Text style={styles.line}>
                      🏠 {[who.address, who.sitio && !String(who.address || '').includes(who.sitio) ? who.sitio : '', who.landmark ? `near ${who.landmark}` : ''].filter(Boolean).join(' • ') || 'No address on file'}
                    </Text>
                  )}
                  {s.note ? <Text style={styles.line}>📝 “{s.note}”</Text> : null}
                  {(needy(who) || members.some(needy)) && (
                    <View style={styles.needBox}>
                      {needy(who) && <Text style={styles.need}>• {who.name}: {needText(who)}</Text>}
                      {members.filter(needy).map((m, i) => (
                        <Text key={i} style={styles.need}>• {m.name}{m.relationship ? ` (${m.relationship})` : ''}: {needText(m)}</Text>
                      ))}
                    </View>
                  )}
                  {who.found && members.length > 0 && (
                    <Text style={styles.small}>Household: {who.household?.name || '—'} • {members.length + 1} people{who.household?.floor_level ? ` • ${who.household.floor_level}` : ''}</Text>
                  )}
                  {s.hall?.text ? <Text style={styles.hall}>Hall: {s.hall.text} at {clock(s.hall.at_ms)}</Text> : null}
                  {who.center ? <Text style={styles.small}>{centerLine(who.center)}</Text> : null}
                  {teamBox(s)}
                  <View style={styles.actions}>
                    <TouchableOpacity style={styles.callBtn} onPress={() => Linking.openURL(`tel:${s.contact}`)}>
                      <Text style={styles.callText}>📞 Call {s.contact}</Text>
                    </TouchableOpacity>
                    {who.emerg_no ? (
                      <TouchableOpacity style={styles.ghostBtn} onPress={() => Linking.openURL(`tel:${who.emerg_no}`)}>
                        <Text style={styles.ghostText}>Emergency contact</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                </TouchableOpacity>
              );
            }}
          />
        </>
      )}

      {/* Give back: why */}
      <Modal visible={!!backFor} transparent animationType="slide" onRequestClose={() => setBackFor(null)}>
        <KeyboardSafe style={styles.backdrop}>
          <View style={styles.dialog}>
            <Text style={styles.dialogTitle}>Give back {backFor?.name}'s SOS?</Text>
            <Text style={styles.dialogSub}>It goes back on every team's list, and the hall sees your reason so they can send another team.</Text>
            {GIVE_BACK_REASONS.map((r) => (
              <TouchableOpacity key={r} style={styles.option} onPress={() => giveBack(r)}>
                <Text style={styles.optionText}>{r}</Text>
              </TouchableOpacity>
            ))}
            <TextInput
              style={styles.input} value={otherReason} onChangeText={setOtherReason}
              placeholder="Other (type why)" placeholderTextColor="#94A3B8" maxLength={200}
            />
            {otherReason.trim() ? (
              <TouchableOpacity style={[styles.option, { backgroundColor: '#B91C1C' }]} onPress={() => giveBack(otherReason)}>
                <Text style={[styles.optionText, { color: '#FFF' }]}>Give back: "{otherReason.trim()}"</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity onPress={() => { setBackFor(null); setOtherReason(''); }} style={{ alignItems: 'center', paddingTop: 6 }}>
              <Text style={styles.link}>Cancel, keep it</Text>
            </TouchableOpacity>
          </View>
        </KeyboardSafe>
      </Modal>

      {/* Brought to center: where, and how many */}
      <Modal visible={!!bringFor} transparent animationType="slide" onRequestClose={() => setBringFor(null)}>
        <KeyboardSafe style={styles.backdrop}>
          <View style={[styles.dialog, { maxHeight: '85%' }]}>
            <Text style={styles.dialogTitle}>Which center?</Text>
            <Text style={styles.dialogSub}>They are checked in there, and the SOS is marked Rescued. Nearest with space first.</Text>
            <View style={styles.countRow}>
              <Text style={styles.optionText}>How many people</Text>
              <TextInput style={[styles.input, { width: 80, textAlign: 'center' }]} value={bringCount} onChangeText={setBringCount}
                keyboardType="number-pad" maxLength={2} />
            </View>
            <ScrollView style={{ flexGrow: 0 }}>
              {bringCenters.map((c) => (
                <TouchableOpacity key={c.center_id} style={[styles.option, { marginBottom: 6 }]} onPress={() => bring(c)}>
                  <Text style={styles.optionText}>🏫 {c.name}</Text>
                  <Text style={[styles.small, !hasRoom(c, bringPeople) && styles.fullText]}>
                    {[c.m != null ? `${formatDistance(c.m)} away` : '', c.room ?? (c.capacity ? `holds ${c.capacity}` : '')].filter(Boolean).join(' • ')}
                  </Text>
                </TouchableOpacity>
              ))}
              {!bringCenters.length && <Text style={styles.small}>The hall has no evacuation centers saved. Ask the hall to press Download now while online.</Text>}
            </ScrollView>
            <TouchableOpacity onPress={() => setBringFor(null)} style={{ alignItems: 'center', paddingTop: 8 }}>
              <Text style={styles.link}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </KeyboardSafe>
      </Modal>
      <BottomNav />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8FAFC' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingBottom: 10, backgroundColor: '#FFF', borderBottomWidth: 1, borderColor: '#E2E8F0' },
  sub: { fontSize: 9.5, fontWeight: '800', color: '#64748B' },
  title: { fontSize: 17, fontWeight: '900', color: '#0F172A' },
  refreshBtn: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6 },
  refreshText: { fontSize: 11, fontWeight: '800', color: '#1E293B' },
  center: { flex: 1, padding: 24, justifyContent: 'center', gap: 10 },
  centerTitle: { fontSize: 16, fontWeight: '900', color: '#0F172A', textAlign: 'center' },
  help: { fontSize: 13, color: '#475569', textAlign: 'center' },
  primary: { alignSelf: 'center', backgroundColor: '#1E3A8A', borderRadius: 8, paddingHorizontal: 18, paddingVertical: 10, marginTop: 6 },
  primaryText: { color: '#FFF', fontWeight: '800' },
  error: { margin: 12, marginBottom: 0, padding: 10, borderRadius: 8, backgroundColor: '#FEF2F2', color: '#B91C1C', fontWeight: '700', fontSize: 12 },
  mapBox: { height: 230, borderBottomWidth: 1, borderColor: '#E2E8F0' },
  mapHint: { position: 'absolute', left: 8, right: 8, bottom: 8, backgroundColor: 'rgba(255,255,255,0.92)', padding: 6, borderRadius: 6, fontSize: 10.5, color: '#92400E', fontWeight: '700' },
  empty: { textAlign: 'center', color: '#64748B', marginTop: 24 },
  card: { backgroundColor: '#FFF', padding: 12, borderRadius: 12, borderWidth: 1, borderColor: '#E2E8F0', borderLeftWidth: 4, borderLeftColor: '#DC2626', gap: 4 },
  cardSel: { borderColor: '#1E3A8A', borderLeftColor: '#1E3A8A' },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 },
  name: { fontSize: 15, fontWeight: '900', color: '#0F172A', flex: 1 },
  vpi: { alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, marginTop: 4 },
  vpiText: { color: '#FFF', fontSize: 10, fontWeight: '900' },
  time: { fontSize: 11, color: '#64748B', fontWeight: '700' },
  meta: { fontSize: 12, color: '#475569', fontWeight: '700' },
  dist: { fontSize: 13, color: '#1D4ED8', fontWeight: '900' },
  line: { fontSize: 12.5, color: '#334155' },
  warn: { fontSize: 12, color: '#B45309', fontWeight: '800' },
  needBox: { backgroundColor: '#FEF2F2', borderRadius: 6, padding: 6 },
  need: { fontSize: 12, color: '#B91C1C', fontWeight: '800' },
  small: { fontSize: 11.5, color: '#64748B', fontWeight: '600' },
  fullText: { color: '#B91C1C', fontWeight: '900' },
  hall: { fontSize: 12.5, color: '#1E3A8A', fontWeight: '900' },
  actions: { flexDirection: 'row', gap: 8, marginTop: 4 },
  callBtn: { backgroundColor: '#16A34A', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  callText: { color: '#FFF', fontSize: 12, fontWeight: '900' },
  ghostBtn: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  ghostText: { color: '#1E293B', fontSize: 12, fontWeight: '800' },
  // Team actions (same look as the rescue card on the home screen)
  cardMine: { borderLeftColor: '#1D4ED8' },
  notice: { margin: 12, marginBottom: 0, padding: 10, borderRadius: 8, backgroundColor: '#EFF6FF', color: '#1E3A8A', fontWeight: '700', fontSize: 12 },
  savedBar: { margin: 12, marginBottom: 0, padding: 10, borderRadius: 8, backgroundColor: '#FFFBEB', color: '#92400E', fontWeight: '700', fontSize: 12 },
  teamBox: { gap: 6, marginTop: 6, paddingTop: 8, borderTopWidth: 1, borderTopColor: '#F1F5F9' },
  otherTeam: { fontSize: 12.5, color: '#475569', fontWeight: '800', marginTop: 4 },
  mineText: { fontSize: 10.5, fontWeight: '900', color: '#1D4ED8', letterSpacing: 0.4 },
  savedLine: { fontSize: 12, color: '#92400E', fontWeight: '800', backgroundColor: '#FFFBEB', padding: 6, borderRadius: 6 },
  big: { borderRadius: 8, paddingVertical: 13, alignItems: 'center' },
  bigText: { color: '#FFFFFF', fontWeight: '900', fontSize: 13, textAlign: 'center' },
  twoRow: { flexDirection: 'row', gap: 8 },
  half: { flex: 1, borderRadius: 8, paddingVertical: 13, paddingHorizontal: 6, alignItems: 'center' },
  smallBtn: { minHeight: 44, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1.5, borderColor: '#BFDBFE', backgroundColor: '#EFF6FF', justifyContent: 'center', alignSelf: 'flex-start' },
  smallBtnDanger: { borderColor: '#FCA5A5', backgroundColor: '#FFF' },
  smallBtnText: { fontSize: 14, fontWeight: '800', color: '#1D4ED8' },
  link: { fontSize: 12, fontWeight: '800', color: '#1D4ED8' },
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.55)', justifyContent: 'flex-end' },
  dialog: { backgroundColor: '#FFFFFF', borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 16, gap: 8 },
  dialogTitle: { fontSize: 17, fontWeight: '900', color: '#0F172A' },
  dialogSub: { fontSize: 12, color: '#475569' },
  option: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 10, paddingVertical: 12, paddingHorizontal: 12 },
  optionText: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  input: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, color: '#0F172A' },
  countRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
});
