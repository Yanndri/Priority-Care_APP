import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { View, Text, StyleSheet, TouchableOpacity, Modal, TextInput, Alert, ActivityIndicator } from 'react-native';
import KeyboardSafe from '../../components/KeyboardSafe';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import OfflineMap from '../../components/offlineMap';
import { isInCordova, OUTSIDE_CORDOVA_MESSAGE } from '../../lib/cordovaArea';
import BottomNav from '../../components/BottomNav';
import { useSession } from '../../components/SessionProvider';
import { HAZARD_OPTIONS } from '../../constants/options';
import { FONT_SIZES, FONT_WEIGHTS } from '../../constants/typography';
import { getMyHazardReports, getNearbyHazards, getPublicMap, reportHazard, subscribe, withdrawMyHazard } from '../../services/api';
import { getCurrentCoords, distanceMeters, watchCoords } from '../../lib/location';
import { isNoConnection } from '../../lib/localHub';
import { toMapDisaster, toMapHazard, toMapShelter } from '../../lib/mapData';
import { useActiveDisasters } from '../../components/DisasterBanner';
import { useMyRescue, centerTargetOf, RescueStatusCard } from '../../components/RescueWatcher';
import * as Network from 'expo-network';
import { getOfflineMapInfo } from '../../services/tileDownloader';
import { getDemoSpot, getSharedLocation, setDemoSpot, setSharedLocation } from '../../lib/sharedLocation';

// Cordova town center, used only when the account has no saved home location.
const TOWN_CENTRE = { lat: 10.2546, lng: 123.952 };

export default function ResidentEvacMapScreen() {
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams();
  // Set when "Show on map" is pressed on a disaster: the map flies to it.
  const disasterFocus = useMemo(() => (params.focusDisasterTs ? {
    key: String(params.focusDisasterTs),
    lat: params.focusDisasterLat ? Number(params.focusDisasterLat) : null,
    lng: params.focusDisasterLng ? Number(params.focusDisasterLng) : null,
    label: params.focusDisasterLabel || 'Disaster',
    note: params.focusDisasterNote || '',
    icon: params.focusDisasterIcon || '⚠️',
    barangay: params.focusDisasterBarangay || '',
  } : null), [params.focusDisasterTs]);
  // Set when "Show on map" is pressed on a hazard: the map flies to its existing pin (no extra marker).
  const hazardFocus = useMemo(() => (params.focusHazardTs && params.focusHazardLat ? {
    id: `${params.focusHazardId || 'hazard'}|${params.focusHazardTs}`,
    lat: Number(params.focusHazardLat),
    lng: Number(params.focusHazardLng),
  } : null), [params.focusHazardTs]);
  const { profile } = useSession();
  const resident = profile?.resident || {};
  const homeCoords = resident.gps_lat != null
    ? { lat: Number(resident.gps_lat), lng: Number(resident.gps_long) }
    : TOWN_CENTRE;
  const myHousehold = [{ id: 'home', lat: homeCoords.lat, lng: homeCoords.lng, homeLat: homeCoords.lat, homeLng: homeCoords.lng }];

  const [gpsMode, setGpsMode] = useState('SIMULATED'); // 'REAL' | 'SIMULATED'
  const [isSettingSimGps, setIsSettingSimGps] = useState(false);
  const [userGpsCoords, setUserGpsCoords] = useState(homeCoords);
  const [triggerGpsQuery, setTriggerGpsQuery] = useState(0);
  const [isLocatingGps, setIsLocatingGps] = useState(false);
  const [gpsModalVisible, setGpsModalVisible] = useState(false);

  const [hazards, setHazards] = useState([]);
  const [myReports, setMyReports] = useState([]);
  // Other people's reports within 1 km (last 6 h) that nobody has confirmed yet: shown faded.
  const [nearbyUnchecked, setNearbyUnchecked] = useState([]);
  const [shelters, setShelters] = useState([]);
  // Every disaster declared right now in Cordova, always on the map (refreshes live).
  const { events: activeDisasters } = useActiveDisasters();
  const mapDisasters = useMemo(() => activeDisasters.map(toMapDisaster), [activeDisasters]);
  const [sending, setSending] = useState(false);
  const [isDroppingHazard, setIsDroppingHazard] = useState(false);
  const [pendingCoords, setPendingCoords] = useState(null);
  const [selectedHazard, setSelectedHazard] = useState(HAZARD_OPTIONS[0]);
  const [hazardNote, setHazardNote] = useState('');

  // The rescue unit coming to this resident (live position and reserved center).
  const rescue = useMyRescue();
  const missionTarget = centerTargetOf(rescue.mission);
  // "Show me the way" on the Shelters tab: draw the route to that centre. A rescue's reserved
  // centre still wins, so the household is never pointed two ways at once.
  const goShelter = params.goCenterId ? shelters.find((c) => String(c.id) === String(params.goCenterId)) : null;
  const shelterTarget = goShelter
    ? { key: `go:${goShelter.id}:${params.goCenterTs || ''}`, lat: goShelter.lat, lng: goShelter.lng, name: goShelter.name, note: 'Evacuation center' }
    : null;

  const distFromHome = distanceMeters(userGpsCoords, homeCoords) || 0;
  const isDisplaced = distFromHome > 35;

  // [HOW] No internet: the map uses the street pictures saved on this phone (Profile, Offline map).
  const [savedMap, setSavedMap] = useState(false);
  const [noInternet, setNoInternet] = useState(false);
  useEffect(() => {
    getOfflineMapInfo().then((info) => setSavedMap(Boolean(info)));
    Network.getNetworkStateAsync().then((net) => { if (net.isInternetReachable === false) setNoInternet(true); }).catch(() => {});
  }, []);

  const load = useCallback(async () => {
    try {
      const map = await getPublicMap();
      setNoInternet(false);
      setHazards((map?.hazards || []).map(toMapHazard));
      setShelters((map?.centers || []).map(toMapShelter));
      // This resident's own reports stay on the map until they are closed, even after leaving the screen.
      const spot = getSharedLocation() || getDemoSpot();
      const near = spot ? await getNearbyHazards(spot).catch(() => null) : null;
      if (near) setNearbyUnchecked(near.filter((h) => h.status !== 'confirmed').map(toMapHazard));
      const own = await getMyHazardReports().catch(() => null);
      if (own) {
        setMyReports(own.filter((h) => ['unverified', 'under_review', 'confirmed'].includes(h.status)).map(toMapHazard));
      }
    } catch (e) {
      // Keep what is already on the map when offline.
      if (isNoConnection(e)) setNoInternet(true);
    }
  }, []);

  useEffect(() => {
    load();
    const unsubscribe = subscribe(['hazard_reports'], load);
    const timer = setInterval(load, 30000);
    return () => { unsubscribe(); clearInterval(timer); };
  }, [load]);

  // "Report hazard" on the Hazards screen opens this map ready to drop the pin.
  useEffect(() => {
    if (params.reportHazardTs) setIsDroppingHazard(true);
  }, [params.reportHazardTs]);

  // Let the nearby-hazard watcher check from the same spot (phone GPS or demo).
  // Only a real fix or a demo spot the user picked counts; the starting guess (home) is not shared,
  // so "Do you see it too?" is never asked from a place the person is not at.
  const [positionKnown, setPositionKnown] = useState(false);
  useEffect(() => { if (positionKnown) setSharedLocation(userGpsCoords); }, [userGpsCoords, positionKnown]);
  const placeMe = (coords) => { setPositionKnown(true); setUserGpsCoords(coords); };
  // Reload nearby unchecked reports when you (or your demo spot) move.
  useEffect(() => { if (positionKnown) load(); }, [positionKnown, userGpsCoords.lat, userGpsCoords.lng, load]);

  // Start from the demo spot picked earlier in this session (so changing screens does not
  // snap back to real GPS); otherwise from the phone's real position when location is allowed.
  useEffect(() => {
    const demo = getDemoSpot();
    if (demo) {
      setGpsMode('SIMULATED');
      placeMe(demo);
      return;
    }
    getCurrentCoords().then((coords) => {
      if (coords && !getDemoSpot()) {
        setGpsMode('REAL');
        placeMe(coords);
      }
    });
  }, []);

  // Remember a demo spot for other screens; choosing real GPS forgets it.
  useEffect(() => {
    if (gpsMode === 'REAL') setDemoSpot(null);
    else if (positionKnown) setDemoSpot(userGpsCoords);
  }, [gpsMode, positionKnown, userGpsCoords]);

  // While this map is open and on real GPS, follow the phone as it moves so the
  // position dot and the route to a disaster or SOS stay current.
  useFocusEffect(
    useCallback(() => {
      if (gpsMode !== 'REAL') return undefined;
      return watchCoords(placeMe);
    }, [gpsMode])
  );

  // Confirmed hazards, this phone's own open reports, and unchecked reports near you (faded).
  const shownHazards = [...hazards, ...myReports, ...nearbyUnchecked]
    .filter((h, i, all) => all.findIndex((x) => x.id === h.id) === i);

  const handleGpsFound = (coords) => {
    setIsLocatingGps(false);
    placeMe({ lat: coords.lat, lng: coords.lng });
  };

  const handleGpsError = () => {
    setIsLocatingGps(false);
    Alert.alert(
      'Indoor GPS Signal Weak ⚠️',
      'Could not get your location. Use a demo location instead?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Align with Home 🏠',
          onPress: () => {
            setGpsMode('SIMULATED');
            handleGpsFound(homeCoords);
          },
        },
        {
          text: 'Open GPS Simulator 🕹️',
          onPress: () => {
            setGpsMode('SIMULATED');
            setGpsModalVisible(true);
          },
        },
      ]
    );
  };

  const takeBack = async (id) => {
    try {
      await withdrawMyHazard(id);
      setMyReports((prev) => prev.filter((r) => r.id !== id));
      Alert.alert('Report taken back', 'It is no longer on the map.');
    } catch (e) {
      Alert.alert('Could not take it back', e.message);
    }
  };

  const handleBroadcastHazard = async () => {
    if (!hazardNote.trim()) return Alert.alert('Required', 'Please enter a description.');
    setSending(true);
    try {
      const report = await reportHazard({
        type: selectedHazard.id, description: hazardNote.trim(), lat: pendingCoords.lat, lng: pendingCoords.lng,
      });
      setMyReports((prev) => [...prev, toMapHazard({
        hazard_id: report || `local-${Date.now()}`, hazard_type: selectedHazard.id, description: hazardNote.trim(),
        latitude: pendingCoords.lat, longitude: pendingCoords.lng, status: 'unverified',
      })]);
      setPendingCoords(null);
      setHazardNote('');
      Alert.alert(
        'Hazard reported ⚠️',
        'Saved as not yet confirmed. A responder or the MDRRMO will check it. Made a mistake? You can take it back now, or later from Hazards → My reports.',
        report ? [
          { text: 'Take it back', style: 'destructive', onPress: () => takeBack(report) },
          { text: 'OK' },
        ] : undefined
      );
    } catch (e) {
      Alert.alert('Hazard not sent', e.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={styles.container}>
      <View style={[styles.topBar, { paddingTop: insets.top + 6 }]}>
        <View style={styles.headerTextGroup}>
          <Text style={styles.sub}>MAP</Text>
          <Text style={styles.title} numberOfLines={1}>Hazard & evacuation center map</Text>
        </View>
        <TouchableOpacity
          style={[styles.badgeGps, isDisplaced && { backgroundColor: '#FEF3C7' }]}
          onPress={() => setGpsModalVisible(true)}
        >
          <Text style={[styles.badgeGpsText, isDisplaced && { color: '#B45309' }]}>
            {gpsMode === 'REAL' ? '🛰️ PHONE GPS' : '🕹️ DEMO LOCATION'} • {isDisplaced ? `${distFromHome}m AWAY` : 'AT HOME'}
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.legendBar}>
        <Text style={styles.legendText}>🏠 My Home</Text>
        <Text style={styles.legendText}>🔵 My GPS ({gpsMode})</Text>
        <Text style={styles.legendText}>🟦 Evacuation center [H]</Text>
      </View>

      <RescueStatusCard mission={rescue.mission} online={rescue.online} style={{ marginHorizontal: 10, marginTop: 6 }} />

      {noInternet && !savedMap && (
        <Text style={styles.mapHint}>No internet, so the streets are blank. Save the map in Profile the next time you are online.</Text>
      )}

      {isSettingSimGps && (
        <View style={[styles.dropBanner, { backgroundColor: '#1E3A8A' }]}>
          <Text style={styles.dropText}>🕹️ DEMO: TAP MAP TO SET YOUR LOCATION</Text>
          <TouchableOpacity onPress={() => setIsSettingSimGps(false)}>
            <Text style={styles.dropCancel}>CANCEL</Text>
          </TouchableOpacity>
        </View>
      )}

      {isDroppingHazard && (
        <View style={styles.dropBanner}>
          <Text style={styles.dropText}>📍 TAP THE MAP WHERE THE HAZARD IS</Text>
          <TouchableOpacity onPress={() => setIsDroppingHazard(false)}>
            <Text style={styles.dropCancel}>CANCEL</Text>
          </TouchableOpacity>
        </View>
      )}

      <OfflineMap
        role="resident"
        isOffline={savedMap && noInternet}
        residents={myHousehold}
        hazards={shownHazards}
        shelters={shelters}
        userGpsCoords={userGpsCoords}
        gpsMode={gpsMode}
        isSettingSimGps={isSettingSimGps}
        isDroppingHazard={isDroppingHazard}
        triggerGpsQuery={triggerGpsQuery}
        focusPoint={disasterFocus}
        disasters={mapDisasters}
        selectedHazardPin={hazardFocus}
        missionTarget={missionTarget || shelterTarget}
        onHazardCoordinateDrop={(c) => {
          setIsDroppingHazard(false);
          if (!isInCordova(c.lat, c.lng)) {
            Alert.alert('Outside coverage area', OUTSIDE_CORDOVA_MESSAGE);
            return;
          }
          setPendingCoords(c);
        }}
        onSimGpsCoordinateDrop={(c) => {
          setIsSettingSimGps(false);
          setGpsMode('SIMULATED');
          placeMe(c);
        }}
        onGpsLocationFound={handleGpsFound}
        onGpsLocationError={handleGpsError}
      />

      {!isDroppingHazard && !isSettingSimGps && (
        <View style={[styles.fabRow, { bottom: 65 + insets.bottom }]}>
          <TouchableOpacity
            style={[styles.btnGps, gpsMode === 'REAL' && { backgroundColor: '#15803D' }]}
            onPress={() => setGpsModalVisible(true)}
          >
            <Text style={styles.btnText}>
              {isLocatingGps ? '🛰️ LOCATING...' : `📍 GPS (${gpsMode === 'REAL' ? 'PHONE' : 'DEMO'})`}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.btnHazard} onPress={() => setIsDroppingHazard(true)}>
            <Text style={styles.btnText}>🚨 REPORT HAZARD</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Resident GPS Mode Selector Modal */}
      <Modal visible={gpsModalVisible} transparent animationType="fade">
        <View style={styles.modalBg}>
          <View style={styles.dialog}>
            <Text style={[styles.dialogTitle, { color: '#1E3A8A' }]}>📍 YOUR LOCATION</Text>
            <Text style={styles.modalSub}>
              Use the phone's GPS, or a demo location to test being away from home (more than 35 m):
            </Text>

            <View style={{ gap: 8, marginVertical: 10 }}>
              <TouchableOpacity
                style={[styles.optBtn, gpsMode === 'REAL' && styles.optBtnReal]}
                onPress={() => {
                  setGpsMode('REAL');
                  setIsLocatingGps(true);
                  setGpsModalVisible(false);
                  setTriggerGpsQuery(Date.now());
                }}
              >
                <Text style={styles.optTitle}>🛰️ Use phone GPS</Text>
                <Text style={styles.optSub}>Your real location.</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.optBtn}
                onPress={() => {
                  setGpsMode('SIMULATED');
                  setGpsModalVisible(false);
                  setIsSettingSimGps(true);
                }}
              >
                <Text style={[styles.optTitle, { color: '#1E3A8A' }]}>👆 Demo: tap the map to set location</Text>
                <Text style={styles.optSub}>For testing only. Moves your blue dot.</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.optBtn}
                onPress={() => {
                  setGpsMode('SIMULATED');
                  placeMe(homeCoords);
                  setGpsModalVisible(false);
                  setTriggerGpsQuery(Date.now());
                }}
              >
                <Text style={styles.optTitle}>🏠 Demo: at my home</Text>
                <Text style={styles.optSub}>For testing only. Puts your dot on your house pin.</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.optBtn}
                onPress={() => {
                  setGpsMode('SIMULATED');
                  placeMe({ lat: 10.2505, lng: 123.9488 });
                  setGpsModalVisible(false);
                  setTriggerGpsQuery(Date.now());
                }}
              >
                <Text style={[styles.optTitle, { color: '#D97706' }]}>🏃 Demo: at the public market (~570 m away)</Text>
                <Text style={styles.optSub}>For testing only. Shows you as away from home.</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity style={styles.btnCancelFull} onPress={() => setGpsModalVisible(false)}>
              <Text style={styles.btnCancelText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Hazard Pinning Modal */}
      <Modal visible={Boolean(pendingCoords)} transparent animationType="slide">
        <KeyboardSafe style={styles.modalBg}>
          <View style={styles.dialog}>
            <Text style={styles.dialogTitle}>REPORT A HAZARD</Text>
            <View style={{ gap: 6, marginVertical: 8 }}>
              {HAZARD_OPTIONS.map((opt) => (
                <TouchableOpacity
                  key={opt.id}
                  style={[styles.optBtn, selectedHazard.id === opt.id && styles.optBtnActive]}
                  onPress={() => setSelectedHazard(opt)}
                >
                  <Text style={styles.optText}>{opt.icon} {opt.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <TextInput style={styles.input} placeholder="Describe hazard..." value={hazardNote} onChangeText={setHazardNote} />
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TouchableOpacity style={styles.btnCancel} onPress={() => setPendingCoords(null)}>
                <Text style={styles.btnCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.btnSubmit} onPress={handleBroadcastHazard} disabled={sending}>
                {sending ? <ActivityIndicator color="#FFF" /> : <Text style={styles.btnSubmitText}>Send</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardSafe>
      </Modal>

      <BottomNav />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8FAFC' },
  topBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 14, paddingBottom: 8, backgroundColor: '#FFF', borderBottomWidth: 1, borderColor: '#E2E8F0' },
  headerTextGroup: { flex: 1, paddingRight: 10 },
  sub: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.extraBold, color: '#64748B' },
  title: { fontSize: FONT_SIZES.subtitle, fontWeight: FONT_WEIGHTS.black, color: '#0F172A' },
  badgeGps: { backgroundColor: '#DCFCE7', paddingHorizontal: 7, paddingVertical: 4, borderRadius: 6, flexShrink: 0 },
  badgeGpsText: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.extraBold, color: '#15803D' },
  legendBar: { flexDirection: 'row', justifyContent: 'space-around', backgroundColor: '#EFF6FF', paddingVertical: 6, borderBottomWidth: 1, borderColor: '#BFDBFE' },
  legendText: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.extraBold, color: '#1E3A8A' },
  mapHint: { fontSize: FONT_SIZES.tiny, color: '#92400E', backgroundColor: '#FEF3C7', paddingHorizontal: 14, paddingVertical: 6 },
  dropBanner: { backgroundColor: '#DC2626', flexDirection: 'row', justifyContent: 'space-between', padding: 8 },
  dropText: { color: '#FFF', fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.extraBold, flex: 1, paddingRight: 8 },
  dropCancel: { color: '#FEE2E2', fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.extraBold },
  fabRow: { position: 'absolute', right: 14, left: 14, flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  btnGps: { backgroundColor: '#1E3A8A', paddingVertical: 10, paddingHorizontal: 14, borderRadius: 20, elevation: 6 },
  btnHazard: { backgroundColor: '#DC2626', paddingVertical: 10, paddingHorizontal: 14, borderRadius: 20, elevation: 6 },
  btnText: { color: '#FFF', fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.black },
  modalBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', padding: 18 },
  dialog: { backgroundColor: '#FFF', borderRadius: 10, padding: 14 },
  dialogTitle: { fontSize: FONT_SIZES.bodyBold, fontWeight: FONT_WEIGHTS.black, color: '#DC2626' },
  modalSub: { fontSize: FONT_SIZES.tiny, color: '#475569', marginTop: 4 },
  optBtn: { padding: 10, borderRadius: 8, backgroundColor: '#F8FAFC', borderWidth: 1, borderColor: '#E2E8F0' },
  optBtnActive: { backgroundColor: '#FEF2F2', borderColor: '#FCA5A5' },
  optBtnReal: { backgroundColor: '#F0FDF4', borderColor: '#86EFAC' },
  optTitle: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.extraBold, color: '#0F172A' },
  optSub: { fontSize: FONT_SIZES.tiny, color: '#64748B', marginTop: 2 },
  optText: { fontSize: FONT_SIZES.body },
  input: { backgroundColor: '#F8FAFC', borderWidth: 1, borderColor: '#E2E8F0', borderRadius: 6, padding: 8, fontSize: FONT_SIZES.body, marginVertical: 8 },
  btnCancel: { flex: 1, backgroundColor: '#F1F5F9', padding: 10, borderRadius: 6, alignItems: 'center' },
  btnCancelFull: { backgroundColor: '#F1F5F9', padding: 10, borderRadius: 6, alignItems: 'center', marginTop: 4 },
  btnCancelText: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, color: '#64748B' },
  btnSubmit: { flex: 1, backgroundColor: '#DC2626', padding: 10, borderRadius: 6, alignItems: 'center' },
  btnSubmitText: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.extraBold, color: '#FFF' },
});