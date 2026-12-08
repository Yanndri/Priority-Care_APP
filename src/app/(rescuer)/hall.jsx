// Hall SOS list (rescuers offline, step 3).
// When there is no internet, the barangay hall's WiFi hub still has every SOS that phones sent
// to it. A rescuer phone that the hall allowed (Profile > Connect to hall) sees that list here:
// who sent it, their household and needs, how far and which way from this phone, and pins on
// the map saved on this phone (Profile > Offline map). Refreshes every 10 seconds.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Linking, ActivityIndicator } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import BottomNav from '../../components/BottomNav';
import OfflineMap from '../../components/offlineMap';
import { useSession } from '../../components/SessionProvider';
import { rescuerHubFetch, getRescuerHubStatus } from '../../lib/localHub';
import { watchCoords, distanceMeters, formatDistance } from '../../lib/location';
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
// Compass direction from a to b, e.g. "north-east".
function direction(a, b) {
  if (!a || !b || b.lat == null) return '';
  const rad = (d) => (d * Math.PI) / 180;
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(deg / 45) % 8];
}
const needy = (p) => p.is_pregnant || (p.mobility && !/^(independent|normal|none|ambulatory)$/i.test(p.mobility)) || p.needs;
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
  const [gps, setGps] = useState(null);
  const [savedMap, setSavedMap] = useState(false);
  const [selected, setSelected] = useState(null);

  useEffect(() => watchCoords(setGps), []);
  useEffect(() => { getOfflineMapInfo().then((info) => setSavedMap(Boolean(info))).catch(() => {}); }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const status = await getRescuerHubStatus(profile);
      setHub(status);
      if (status.status !== 'allowed') { setData(null); setError(''); return; }
      setData(await rescuerHubFetch(profile, '/api/rescuer/sos'));
      setError('');
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [profile]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, [load]);

  const list = data?.sos || [];
  const pins = useMemo(() => list.filter((s) => s.lat != null).map((s) => ({
    id: s.id, name: s.name, lat: s.lat, lng: s.lng, homeLat: s.home_lat, homeLng: s.home_lng,
    sosActive: true, verificationStatus: 'UNVERIFIED', color: '#DC2626',
  })), [list]);
  const shelters = useMemo(() => (data?.centers || []).map((c) => ({
    id: c.center_id, name: c.name, lat: c.lat, lng: c.lng, occupied: 0, capacity: c.capacity || 0,
  })), [data]);
  const selectedPin = pins.find((p) => p.id === selected) || null;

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
          <Text style={styles.bigText}>This phone is not connected to the hall.</Text>
          <Text style={styles.help}>
            {hub.status === 'pending' ? 'The hall has not pressed Allow yet. Ask the staff at the hall laptop.'
              : 'On the hall WiFi, open Profile, type the hub address and tap Connect to hall. The staff then press Allow on their laptop.'}
          </Text>
          <TouchableOpacity style={styles.primary} onPress={() => router.replace('/(rescuer)/profile')}>
            <Text style={styles.primaryText}>Open Profile</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          {error ? <Text style={styles.error}>⚠️ {error}</Text> : null}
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
              const meters = distanceMeters(gps, s.lat != null ? { lat: s.lat, lng: s.lng } : null);
              const members = who.household?.members || [];
              const isSel = selected === s.id;
              return (
                <TouchableOpacity activeOpacity={0.85} onPress={() => setSelected(isSel ? null : s.id)} style={[styles.card, isSel && styles.cardSel]}>
                  <View style={styles.rowTop}>
                    <Text style={styles.name}>{s.name}</Text>
                    <Text style={styles.time}>{clock(s.received_ms)} • {ago(s.received_ms)}</Text>
                  </View>
                  <Text style={styles.meta}>
                    {TYPE[s.type] || s.type} • {s.headcount ? `${s.headcount} people` : 'headcount not given'}
                    {s.uploaded ? ' • on the website' : ' • not on the website yet'}
                  </Text>
                  {s.web?.team ? (
                    <Text style={styles.meta}>🚒 Website: {s.web.team}{s.web.ticket_status ? ` (${String(s.web.ticket_status).replace(/_/g, ' ')})` : ''}</Text>
                  ) : null}
                  {!who.found && <Text style={styles.warn}>⚠️ Not on the barangay list (number {s.contact})</Text>}
                  {meters != null && (
                    <Text style={styles.dist}>📍 {formatDistance(meters)} {direction(gps, s)} of you
                      {s.location_from === 'home' ? ' (home pin, no GPS in the SOS)' : ''}</Text>
                  )}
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
                  {who.center ? <Text style={styles.small}>Nearest center: {who.center.name} ({who.center.km} km)</Text> : null}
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
  bigText: { fontSize: 16, fontWeight: '900', color: '#0F172A', textAlign: 'center' },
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
  time: { fontSize: 11, color: '#64748B', fontWeight: '700' },
  meta: { fontSize: 12, color: '#475569', fontWeight: '700' },
  dist: { fontSize: 13, color: '#1D4ED8', fontWeight: '900' },
  line: { fontSize: 12.5, color: '#334155' },
  warn: { fontSize: 12, color: '#B45309', fontWeight: '800' },
  needBox: { backgroundColor: '#FEF2F2', borderRadius: 6, padding: 6 },
  need: { fontSize: 12, color: '#B91C1C', fontWeight: '800' },
  small: { fontSize: 11.5, color: '#64748B', fontWeight: '600' },
  hall: { fontSize: 12.5, color: '#1E3A8A', fontWeight: '900' },
  actions: { flexDirection: 'row', gap: 8, marginTop: 4 },
  callBtn: { backgroundColor: '#16A34A', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  callText: { color: '#FFF', fontSize: 12, fontWeight: '900' },
  ghostBtn: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  ghostText: { color: '#1E293B', fontSize: 12, fontWeight: '800' },
});
