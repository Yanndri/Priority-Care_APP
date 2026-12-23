import SosDetails from '../../components/SosDetails';
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Vibration } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import BottomNav from '../../components/BottomNav';
import BleStatusLine from '../../components/BleStatusLine';
import { useRescuerFeed } from '../../lib/rescuerFeed';
import { sortResidentsByVPI, getVPITheme } from '../../utils/vpi';
import { useSession } from '../../components/SessionProvider';
import { rescuerHubFetch, getRescuerHubStatus, flushFieldUpdates, sendTeamPosition, teamPositionDue } from '../../lib/localHub';
import { getCurrentCoords } from '../../lib/location';
import { subscribeBle } from '../../lib/bleRelay';

// [BLE-NEARBY] How many SOS this phone heard over Bluetooth that still need a rescuer (red badge
// on "Nearby SOS"), and whether this rescuer is handling one.
function useNearbyBleCount() {
  const [state, setState] = useState({ open: 0, mine: false });
  useEffect(() => subscribeBle((s) => {
    const open = (s.nearby || []).filter((n) => n.sos && !n.cancel
      && !Object.values(n.rescuers || {}).some((r) => r.code !== 0)).length;
    setState((cur) => (cur.open === open && cur.mine === Boolean(s.job) ? cur : { open, mine: Boolean(s.job) }));
  }), []);
  return state;
}

// How many SOS the barangay hall's WiFi hub is holding, for the red badge on "Hall SOS", and the
// SOS the hall gave this phone's team (sent by the hall or claimed), for the blue banner.
// Only asks when the hall allowed this phone; count is null when there is nothing to show.
const TEAM_DONE = ['rescued', 'brought'];
function useHallSosCount(profile) {
  const [count, setCount] = useState(null);
  const [mine, setMine] = useState([]);
  const seen = useRef(null); // SOS ids this phone already knew were its team's
  useEffect(() => {
    if (!profile?.uid) return undefined;
    let stop = false;
    const ask = async () => {
      try {
        const status = await getRescuerHubStatus(profile);
        if (status.status !== 'allowed') { if (!stop) { setCount(null); setMine([]); } return; }
        await flushFieldUpdates(profile); // updates saved on this phone while away from the hall WiFi
        const data = await rescuerHubFetch(profile, '/api/rescuer/sos');
        if (stop) return;
        const list = data?.sos || [];
        setCount(list.length);
        const ours = list.filter((s) => s.mine && !TEAM_DONE.includes(s.team?.status));
        // Buzz when the hall sends this team to an SOS it did not have before (not on the first look).
        if (seen.current && ours.some((s) => s.team?.by_hall && !seen.current.has(s.id))) Vibration.vibrate([0, 600, 200, 600]);
        seen.current = new Set(ours.map((s) => s.id));
        setMine(ours);
        // While the team has a Hall SOS, the hall map shows where this phone is (every 30 s at most).
        if (data?.me?.claims > 0 && teamPositionDue()) sendTeamPosition(profile, await getCurrentCoords({ precise: true }));
      } catch {
        if (!stop) { setCount(null); setMine([]); } // not on the hall WiFi right now
      }
    };
    ask();
    const timer = setInterval(ask, 10000);
    return () => { stop = true; clearInterval(timer); };
  }, [profile?.uid]);
  return { count, mine };
}

function getDistanceMeters(lat1, lon1, lat2, lon2) {
  if (!lat1 || !lon1 || !lat2 || !lon2) return 0;
  const R = 6371e3;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export default function RescuerDispatchScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [filter, setFilter] = useState('ALL');
  const feed = useRescuerFeed();
  const { profile } = useSession();
  const { count: hallCount, mine: hallMine } = useHallSosCount(profile);
  const nearbyBle = useNearbyBleCount();
  const unitLabel = feed.me?.unitLabel || '—';

  // Filter: calls assigned to my unit first, then my barangay, then all of Cordova (mutual aid).
  const myBarangays = (feed.me?.units || []).map((u) => feed.barangayNames?.[u.barangay_id]).filter(Boolean);
  const [pickedArea, setArea] = useState(null);
  const assignedCount = feed.incidents.filter((r) => r.isMine).length;
  // Until the user picks: "Assigned to me" when the unit has a call, otherwise my barangay.
  const area = pickedArea || (assignedCount > 0 ? 'ASSIGNED' : myBarangays.length ? 'BRGY' : 'ALL');
  const inMyBarangay = (r) => myBarangays.includes(r.barangay);
  const inArea = (r) => (area === 'ASSIGNED' ? r.isMine : area === 'BRGY' ? inMyBarangay(r) : true);
  const showAll = area === 'ALL';
  const activeTickets = feed.incidents.filter(inArea);
  const myAreaCount = feed.incidents.filter(inMyBarangay).length;
  const areaChips = [
    ['ASSIGNED', `Assigned to me (${assignedCount})`],
    ...(myBarangays.length ? [['BRGY', `Brgy. ${myBarangays.join(', ')} (${myAreaCount})`]] : []),
    ['ALL', `All barangays (${feed.incidents.length})`],
  ];

  // My unit's tickets first, then the rest of the active SOS calls, each by vulnerability.
  const sorted = [...sortResidentsByVPI(activeTickets.filter((r) => r.isMine)), ...sortResidentsByVPI(activeTickets.filter((r) => !r.isMine))].filter((r) =>
    filter === 'ALL' ? true : r.priority === filter
  );

  const handleCardPress = (ticket) => {
    router.push({
      pathname: '/(rescuer)/map',
      params: { focusResidentId: ticket.id, focusTs: String(Date.now()) },
    });
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top + 8 }]}>
      {/* Header */}
      <View style={styles.header}>
        {/* flex: 1 = a long team name wraps instead of pushing the Map button off the screen */}
        <View style={{ flex: 1 }}>
          <Text style={styles.sub} numberOfLines={2}>MY UNIT: {unitLabel.toUpperCase()}</Text>
          <Text style={styles.title}>SOS calls ({sorted.length})</Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <TouchableOpacity style={[styles.mapBtn, styles.hallBtn]} onPress={() => router.push('/(rescuer)/hall')}>
            <Text style={styles.mapBtnText}>🏛️ Hall SOS</Text>
            {hallCount > 0 && (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{hallCount > 99 ? '99+' : hallCount}</Text>
              </View>
            )}
          </TouchableOpacity>
          {/* [BLE-NEARBY] SOS heard over Bluetooth (no internet, no hall WiFi needed) */}
          <TouchableOpacity style={[styles.mapBtn, styles.bleBtn]} onPress={() => router.push('/(rescuer)/nearby')}>
            <Text style={styles.mapBtnText}>📡 Nearby</Text>
            {nearbyBle.open > 0 && (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{nearbyBle.open > 99 ? '99+' : nearbyBle.open}</Text>
              </View>
            )}
          </TouchableOpacity>
          <TouchableOpacity style={styles.mapBtn} onPress={() => router.replace('/(rescuer)/map')}>
            <Text style={styles.mapBtnText}>🗺️ Map</Text>
          </TouchableOpacity>
        </View>
        <View style={{ width: '100%' }}><BleStatusLine profilePath="/(rescuer)/profile" /></View>
      </View>

      {/* The hall sent this team to an SOS (or the team claimed one): say so on the main screen too. */}
      {hallMine.length > 0 && (
        <TouchableOpacity style={styles.hallJob} onPress={() => router.push('/(rescuer)/hall')} activeOpacity={0.85}>
          <Text style={styles.hallJobTitle}>🚑 YOUR TEAM HAS {hallMine.length === 1 ? 'A HALL SOS' : `${hallMine.length} HALL SOS`}</Text>
          {hallMine.slice(0, 3).map((s) => (
            <Text key={s.id} style={styles.hallJobText}>
              {s.name || 'Resident'} · {s.headcount || 1} {s.headcount === 1 ? 'person' : 'people'}{s.team?.by_hall ? ' · sent by the hall' : ''}
            </Text>
          ))}
          <Text style={styles.hallJobOpen}>Open Hall SOS →</Text>
        </TouchableOpacity>
      )}

      {/* [BLE-STATUS] This rescuer accepted an SOS over Bluetooth */}
      {nearbyBle.mine && (
        <TouchableOpacity style={styles.hallJob} onPress={() => router.push('/(rescuer)/nearby')} activeOpacity={0.85}>
          <Text style={styles.hallJobTitle}>📡 YOU ACCEPTED A BLUETOOTH SOS</Text>
          <Text style={styles.hallJobOpen}>Open Nearby SOS →</Text>
        </TouchableOpacity>
      )}

      {/* No internet: the barangay hall's WiFi hub still has the SOS phones sent to it. */}
      {feed.error ? (
        <TouchableOpacity style={styles.hallBanner} onPress={() => router.push('/(rescuer)/hall')} activeOpacity={0.85}>
          <Text style={styles.hallBannerText}>📶 No internet. On the hall WiFi? Open the hall's SOS list →</Text>
        </TouchableOpacity>
      ) : null}

      {/* Assigned to me / my barangay / all of Cordova */}
      {true && (
        <View style={[styles.filterRow, { flexWrap: 'wrap' }]}>
          {areaChips.map(([key, text]) => (
            <TouchableOpacity key={key} style={[styles.chip, area === key && styles.chipActive]} onPress={() => setArea(key)} accessibilityRole="button">
              <Text style={[styles.chipText, area === key && styles.chipTextActive]}>{text}</Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {/* VPI Priority Filter Chips */}
      <View style={styles.filterRow}>
        {['ALL', 'CRITICAL', 'ASSISTED', 'LOW'].map((f) => (
          <TouchableOpacity
            key={f}
            style={[styles.chip, filter === f && styles.chipActive]}
            onPress={() => setFilter(f)}
          >
            <Text style={[styles.chipText, filter === f && styles.chipTextActive]}>{f}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <FlatList
        data={sorted}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ padding: 14, gap: 10 }}
        refreshing={feed.loading}
        onRefresh={feed.reload}
        ListEmptyComponent={
          <Text style={{ textAlign: 'center', color: '#64748B', marginTop: 24 }}>
            {feed.error ? `Could not load the queue: ${feed.error}`
              : area === 'ASSIGNED' && feed.incidents.length > 0 ? 'No calls assigned to your unit right now. Tap your barangay or "All barangays" to see other SOS calls.'
              : !showAll && feed.incidents.length > 0 ? `No SOS in your barangay. ${feed.incidents.length} in other barangays: tap "All barangays".`
              : 'No active SOS calls right now.'}
          </Text>
        }
        renderItem={({ item }) => {
          const theme = getVPITheme(item.priority);
          const distFromHome = getDistanceMeters(item.lat, item.lng, item.homeLat, item.homeLng);
          const isDisplaced = distFromHome > 35;
          const isCritical = item.priority === 'CRITICAL' || item.vpiScore >= 80;
          const isAssignedToMe = item.isMine;

          return (
            <TouchableOpacity
              style={[styles.card, isCritical && styles.cardCriticalBorder]}
              onPress={() => handleCardPress(item)}
              activeOpacity={0.85}
            >
              {/* Critical Triage Notice */}
              {isCritical && (
                <View style={styles.criticalStrip}>
                  <Text style={styles.criticalStripText}>
                    ⚡ HIGH PRIORITY • GO FIRST
                  </Text>
                </View>
              )}

              <View style={styles.cardTop}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.name}>{item.name}</Text>
                  <Text style={styles.meta}>
                    {item.emergencyType} • Brgy. {item.barangay}{item.sitio ? ` (${item.sitio})` : ''} • {item.reportedAt}
                  </Text>
                </View>
                <View style={[styles.badge, { backgroundColor: theme.color }]}>
                  <Text style={styles.badgeText}>
                    {theme.label} • VPI {item.vpiScore}
                  </Text>
                </View>
              </View>

              {/* Status and Verification Row */}
              <View style={styles.verificationRow}>
                {item.verificationStatus === 'CONFIRMED' ? (
                  <View style={[styles.verifBadge, styles.badgeConfirmed]}>
                    <Text style={styles.verifTextConfirmed}>✓ CONFIRMED BY MDRRMO</Text>
                  </View>
                ) : (
                  <View style={[styles.verifBadge, styles.badgeUnverified]}>
                    <Text style={styles.verifTextUnverified}>⚠️ RESIDENT SOS (CHECK ON ARRIVAL)</Text>
                  </View>
                )}

                {isDisplaced && (
                  <View style={[styles.verifBadge, styles.badgeDisplaced]}>
                    <Text style={styles.verifTextDisplaced}>🏃 DISPLACED ({distFromHome}m AWAY)</Text>
                  </View>
                )}

                {item.duplicateAlert && (
                  <View style={[styles.verifBadge, styles.badgeDuplicate]}>
                    <Text style={styles.verifTextDuplicate}>🔁 SENT MORE THAN ONCE</Text>
                  </View>
                )}
              </View>

              {/* What the resident said, the MDRRMO's instructions and what to bring */}
              {item.isMine ? <SosDetails res={item} style={{ marginTop: 8 }} />
                : item.landmark ? <Text style={styles.landmark}>🚩 {item.landmark}</Text> : null}

              {/* CAD Action Footer */}
              <View style={styles.cardFooter}>
                {!item.isMine && (
                  <Text style={styles.gearText} numberOfLines={1}>
                    GEAR: {item.requiredGear}
                  </Text>
                )}
                <View
                  style={[
                    styles.unitPill,
                    isAssignedToMe
                      ? styles.unitAssigned
                      : item.assignedUnit
                      ? styles.unitOther
                      : styles.unitUnassigned,
                  ]}
                >
                  <Text
                    style={[
                      styles.unitText,
                      isAssignedToMe
                        ? styles.unitTextAssigned
                        : item.assignedUnit
                        ? styles.unitTextOther
                        : styles.unitTextUnassigned,
                    ]}
                  >
                    {isAssignedToMe
                      ? '🚑 ASSIGNED TO YOUR UNIT • VIEW 📍'
                      : item.assignedUnit
                      ? `${item.assignedUnit} ASSIGNED`
                      : '⏳ AWAITING DISPATCH 📍'}
                  </Text>
                </View>
              </View>
            </TouchableOpacity>
          );
        }}
      />
      <BottomNav />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8FAFC' },
  header: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 8, justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 10, backgroundColor: '#FFF', borderBottomWidth: 1, borderColor: '#E2E8F0' },
  sub: { fontSize: 9.5, fontWeight: '800', color: '#64748B' },
  title: { fontSize: 17, fontWeight: '900', color: '#0F172A' },
  mapBtn: { backgroundColor: '#1E3A8A', paddingHorizontal: 9, paddingVertical: 7, borderRadius: 8 },
  mapBtnText: { color: '#FFF', fontSize: 11, fontWeight: '800' },
  hallBtn: { backgroundColor: '#0F766E' },
  bleBtn: { backgroundColor: '#7C3AED' },
  badge: { position: 'absolute', top: -7, right: -7, minWidth: 19, height: 19, borderRadius: 10, paddingHorizontal: 4,
    backgroundColor: '#DC2626', borderWidth: 2, borderColor: '#FFF', alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#FFF', fontSize: 10, fontWeight: '900' },
  hallJob: { backgroundColor: '#1D4ED8', paddingHorizontal: 14, paddingVertical: 10, marginHorizontal: 12, marginBottom: 8, borderRadius: 12 },
  hallJobTitle: { color: '#FFF', fontSize: 13, fontWeight: '900', letterSpacing: 0.4 },
  hallJobText: { color: '#DBEAFE', fontSize: 13, fontWeight: '700', marginTop: 3 },
  hallJobOpen: { color: '#FFF', fontSize: 12, fontWeight: '900', marginTop: 6 },
  hallBanner: { backgroundColor: '#FEF3C7', paddingHorizontal: 14, paddingVertical: 9, borderBottomWidth: 1, borderColor: '#FDE68A' },
  hallBannerText: { color: '#92400E', fontSize: 12, fontWeight: '800' },
  filterRow: { flexDirection: 'row', gap: 6, paddingHorizontal: 14, paddingVertical: 8, backgroundColor: '#FFF' },
  chip: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 16, backgroundColor: '#F1F5F9' },
  chipActive: { backgroundColor: '#1E3A8A' },
  chipText: { fontSize: 11, fontWeight: '700', color: '#64748B' },
  chipTextActive: { color: '#FFF', fontWeight: '800' },

  card: { backgroundColor: '#FFF', padding: 14, borderRadius: 12, borderWidth: 1, borderColor: '#E2E8F0', elevation: 2 },
  cardCriticalBorder: { borderColor: '#FCA5A5', borderWidth: 1.5 },
  criticalStrip: { backgroundColor: '#FEF2F2', paddingVertical: 3, paddingHorizontal: 6, borderRadius: 4, marginBottom: 8, borderWidth: 1, borderColor: '#FECACA' },
  criticalStripText: { color: '#DC2626', fontSize: 9, fontWeight: '900' },

  cardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  name: { fontSize: 15, fontWeight: '900', color: '#0F172A' },
  meta: { fontSize: 11.5, color: '#475569', fontWeight: '600', marginTop: 2 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, marginLeft: 8 },
  badgeText: { color: '#FFF', fontSize: 10, fontWeight: '900' },

  verificationRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 6 },
  verifBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, borderWidth: 1 },
  badgeConfirmed: { backgroundColor: '#F0FDF4', borderColor: '#BBF7D0' },
  verifTextConfirmed: { fontSize: 9.5, fontWeight: '800', color: '#16A34A' },
  badgeUnverified: { backgroundColor: '#FFFBEB', borderColor: '#FDE68A' },
  verifTextUnverified: { fontSize: 9.5, fontWeight: '800', color: '#D97706' },
  badgeDisplaced: { backgroundColor: '#EFF6FF', borderColor: '#BFDBFE' },
  verifTextDisplaced: { fontSize: 9.5, fontWeight: '800', color: '#1D4ED8' },
  badgeDuplicate: { backgroundColor: '#FEF2F2', borderColor: '#FECACA' },
  verifTextDuplicate: { fontSize: 9.5, fontWeight: '800', color: '#DC2626' },

  landmark: { fontSize: 11, color: '#D97706', fontWeight: '700' },
  cardFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#F8FAFC', padding: 8, borderRadius: 6, marginTop: 8 },
  gearText: { fontSize: 10, fontWeight: '800', color: '#DC2626', flex: 1, paddingRight: 6 },
  unitPill: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  unitAssigned: { backgroundColor: '#DBEAFE' },
  unitOther: { backgroundColor: '#F1F5F9' },
  unitUnassigned: { backgroundColor: '#1E3A8A' },
  unitText: { fontSize: 9.5, fontWeight: '900' },
  unitTextAssigned: { color: '#1E3A8A' },
  unitTextOther: { color: '#64748B' },
  unitTextUnassigned: { color: '#FFF' },
});