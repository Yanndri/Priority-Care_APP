import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Alert, Modal, ActivityIndicator, RefreshControl, TextInput } from 'react-native';
import KeyboardSafe from '../../components/KeyboardSafe';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import BottomNav from '../../components/BottomNav';
import { useSession } from '../../components/SessionProvider';
import { EMERGENCY_TYPES } from '../../constants/options';
import { FONT_SIZES, FONT_WEIGHTS } from '../../constants/typography';
import {
  getMySos, raiseSos, cancelSos, getHouseholdStatus, setMemberMissing, getPublicMap, subscribe, onLiveSignal,
  getMyPreemptive, personBadge, MOBILITY_LABELS,
} from '../../services/api';
import BleStatusLine from '../../components/BleStatusLine';
import DisasterBanner, { EndedDisasterNotice } from '../../components/DisasterBanner';
import AtCentreCard from '../../components/AtCentreCard';
import { useMyRescue, RescueStatusCard } from '../../components/RescueWatcher';
import { getCurrentCoords, distanceMeters, formatDistance, shelterLoad } from '../../lib/location';
import { isInCordova } from '../../lib/cordovaArea';
import { sendSosToHub, sendCancelToHub, isNoConnection, getHubSosStatus, hallLineFromNote, noteWithoutHub } from '../../lib/localHub';
import { useMySos, hallSaysDone, sosAfterWebsite } from '../../lib/mySos';
import { sendSosOverBle, cancelOwnBleSos, finishOwnBleSos, bleState, subscribeBle, needsFromHousehold } from '../../lib/bleRelay';

const clock = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
};

// Last loaded data, kept while the app runs. Switching tabs from another screen remounts this
// screen; starting from the cached state stops the "no emergency" view flashing before the reload.
let cache = { uid: null };
// The same data saved on the phone, so the app opened with no internet still shows the SOS button.
const SAVED_KEY = 'pc.residentHome.v1';

// Quick taps for a panicking resident, matched to the emergency (the type itself is already sent).
// Situations only, no illnesses (scope rule).
const NOTE_HINTS = {
  FLOOD: ['Water above the knee', 'Water above the waist', 'We are on the roof', 'Someone cannot walk', 'Children with us', 'Senior with us'],
  FIRE: ['Fire is spreading', 'Smoke inside the house', 'Someone has burns', 'Someone cannot walk', 'Children with us', 'Senior with us'],
  MEDICAL: ['Unconscious', 'Heavy bleeding', 'Hard to breathe', 'In labor', 'Cannot walk', 'Senior'],
  TRAPPED: ['Under debris', 'Door or way out blocked', 'Someone is injured', 'Someone cannot walk', 'Children with us', 'Senior with us'],
};

export default function ResidentDashboard() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams();
  const { profile } = useSession();
  const rescue = useMyRescue();
  const cached = cache.uid != null && cache.uid === profile?.uid ? cache : null;
  const resident = profile?.resident || {};
  const fullName = [profile?.f_name, profile?.l_name].filter(Boolean).join(' ');
  const homeCoords = resident.gps_lat != null ? { lat: Number(resident.gps_lat), lng: Number(resident.gps_long) } : null;

  const [currentGps, setCurrentGps] = useState(null);
  const distFromHome = distanceMeters(currentGps, homeCoords);
  const isDisplaced = distFromHome != null && distFromHome > 150;

  const [activeTab, setActiveTab] = useState(params.tab || 'SOS');
  const [sos, setSos] = useMySos(profile?.uid); // one SOS shared by every open home screen (src/lib/mySos.js)
  const [loaded, setLoaded] = useState(Boolean(cached));
  const [restored, setRestored] = useState(Boolean(cached)); // saved data read back (so it is not overwritten first)
  const [selectedEmergency, setSelectedEmergency] = useState(EMERGENCY_TYPES[0]);
  // Optional note so the MDRRMO knows what to bring (water level, who can't walk, injuries).
  // Optional details, asked on the confirm sheet after SEND SOS (tap chips and/or type).
  const [sosNote, setSosNote] = useState('');
  const [sosChips, setSosChips] = useState([]);
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [sosWith, setSosWith] = useState([]); // member_ids of household members with the resident
  const [sosOthers, setSosOthers] = useState(0); // people with them who are not in the household
  const toggleChip = (h) => setSosChips((c) => (c.includes(h) ? c.filter((x) => x !== h) : [...c, h]));
  const [cancelModalVisible, setCancelModalVisible] = useState(false);
  const [busy, setBusy] = useState(false);

  const [people, setPeople] = useState(cached?.people ?? []);
  const [centers, setCenters] = useState(cached?.centers ?? []);
  const [events, setEvents] = useState(cached?.events ?? []);
  const [plan, setPlan] = useState(cached?.plan ?? null);
  const [refreshing, setRefreshing] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [lastSynced, setLastSynced] = useState('');

  const load = useCallback(async () => {
    try {
      const [mySos, household, map] = await Promise.all([getMySos(), getHouseholdStatus(), getPublicMap()]);
      // An SOS still waiting on the hall laptop is not on the website yet: keep showing it
      // until the hub says it was uploaded (or 6 hours pass).
      setSos((cur) => sosAfterWebsite(cur, mySos));
      // [BLE-AWAKE] Closed on the website: Bluetooth stops sending it and the screen may turn off again.
      if (mySos && mySos.status !== 'active') finishOwnBleSos(mySos.created_at);
      setPeople(household?.people || []);
      setCenters(map?.centers || []);
      // Only declarations for the resident's own barangay.
      setEvents((map?.events || []).filter((e) => e.barangay_id === profile?.resident?.barangay_id));
      // The last pre-emptive report; optional, so a failure here is not "offline".
      getMyPreemptive().then(setPlan).catch(() => {});
      setIsOffline(false);
      setLoaded(true);
      setLastSynced(clock(new Date().toISOString()));
    } catch {
      setIsOffline(true);
      // No internet: show the screen anyway (the last saved data, or an empty one) so the SOS
      // button is there. An SOS then goes through the barangay WiFi hub.
      setLoaded(true);
    }
  }, [profile?.resident?.barangay_id, setSos]);

  useEffect(() => {
    if (!loaded || !restored || !profile?.uid) return;
    cache = { uid: profile.uid, sos, people, centers, events, plan };
    AsyncStorage.setItem(SAVED_KEY, JSON.stringify(cache)).catch(() => {});
  }, [loaded, restored, profile?.uid, sos, people, centers, events, plan]);

  // Opened fresh with no internet: start from what was saved on the phone last time.
  useEffect(() => {
    if (cached || !profile?.uid) return;
    AsyncStorage.getItem(SAVED_KEY).then((text) => {
      const saved = text ? JSON.parse(text) : null;
      if (!saved || saved.uid !== profile.uid) return;
      setSos((cur) => cur ?? saved.sos ?? null);
      setPeople((cur) => (cur.length ? cur : saved.people || []));
      setCenters((cur) => (cur.length ? cur : saved.centers || []));
      setEvents((cur) => (cur.length ? cur : saved.events || []));
      setPlan((cur) => cur ?? saved.plan ?? null);
    }).catch(() => {}).finally(() => setRestored(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.uid]);

  useEffect(() => {
    if (params.tab) setActiveTab(params.tab);
  }, [params.tab]);

  useEffect(() => {
    load();
    getCurrentCoords().then(setCurrentGps);
    // Live changes where row access allows it, plus a periodic refresh for the rest
    // (ticket and shelter updates the resident cannot subscribe to directly).
    const unsubscribe = subscribe(['sos_alerts', 'evacuation_records', 'hazard_reports'], load);
    // Changes made from the web console (declarations, centers, tickets, missing reports).
    const unsignal = onLiveSignal(['events', 'centers', 'shelter_plans', 'tickets', 'missing', 'preemptive'], load);
    const timer = setInterval(load, 20000);
    return () => { unsubscribe(); unsignal(); clearInterval(timer); };
  }, [load]);

  // SOS sent through the barangay WiFi hub: ask the hub every 10 s what the hall answered
  // (🚑 Help is on the way / ✅ Rescued), which rescue team took it, and whether it reached the website yet.
  const hubSosId = sos?.via_hub && sos?.status === 'active' ? sos.hub_sos_id : null;
  useEffect(() => {
    if (!hubSosId) return undefined;
    let stop = false;
    const ask = () => getHubSosStatus(hubSosId).then((data) => {
      if (stop) return;
      // [HOW] The SOS ends by itself: once the hall says rescued or brought to a center, it becomes "LAST SOS" and SEND SOS is back.
      const done = hallSaysDone(data);
      if (done) finishOwnBleSos(); // [BLE-AWAKE] the hall closed it
      setSos((cur) => (cur && cur.hub_sos_id === hubSosId && cur.status === 'active'
        ? { ...cur, hall: data.hall || null, hub_status: data.status, hub_team: data.team || null,
            ...(done ? { status: 'resolved', app_status: 'RESOLVED' } : {}) } : cur));
    }).catch(() => {});
    ask();
    const timer = setInterval(ask, 10000);
    return () => { stop = true; clearInterval(timer); };
  }, [hubSosId, setSos]);

  // SOS sent over Bluetooth: how many nearby phones heard it, whether one delivered it, and
  // [BLE-STATUS] which rescuer accepted it over Bluetooth (accepted / on scene / rescued).
  const bleId = sos?.via_ble && sos?.status === 'active' ? sos.ble_id : null;
  useEffect(() => {
    if (!bleId) return undefined;
    return subscribeBle((s) => {
      if (!s.own || s.own.id !== bleId) return;
      const rescuer = s.own.rescuer || null;
      const rescued = rescuer?.code === 3; // the SOS is over: it becomes "LAST SOS" and SEND SOS is back
      setSos((cur) => (cur && cur.ble_id === bleId
        && (rescued || cur.ble_heard !== s.own.heard || cur.ble_delivered !== s.own.delivered
          || JSON.stringify(cur.ble_rescuer || null) !== JSON.stringify(rescuer) || Boolean(cur.ble_gave_back) !== s.own.gaveBack)
        ? { ...cur, ble_heard: s.own.heard, ble_delivered: s.own.delivered, ble_rescuer: rescuer, ble_gave_back: s.own.gaveBack,
            ...(rescued ? { status: 'resolved', app_status: 'RESOLVED' } : {}) } : cur));
      if (rescued) finishOwnBleSos();
    });
  }, [bleId, setSos]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const sosActive = sos?.status === 'active';
  const sosType = EMERGENCY_TYPES.find((t) => t.id === sos?.alert_type) || selectedEmergency;

  const householdMembers = people.filter((p) => p.member_id);
  const sosTotal = 1 + sosWith.length + sosOthers;
  const handleTriggerSOS = () => { setSosWith(householdMembers.filter((m) => !m.missing).map((m) => m.member_id)); setSosOthers(0); setConfirmVisible(true); };

  // [HOW] Offline SOS (fallback): tries 1) internet, 2) the hall laptop over WiFi, 3) Bluetooth through nearby phones. The first one that works is used.
  const sendSos = async () => {
    setConfirmVisible(false);
    setBusy(true);
    try {
      const note = [...sosChips, sosNote.trim()].filter(Boolean).join(', ');
      // Never let the GPS step hold up an SOS: some phones and tablets (e.g. Huawei without Google
      // services) can leave the location request hanging. After 12 s, go on without a fresh fix.
      const coords = await Promise.race([
        getCurrentCoords({ precise: true }),
        new Promise((resolve) => setTimeout(() => resolve(null), 12000)),
      ]);
      let sent;
      try {
        // A router with WiFi but no mobile data can leave the request hanging, so give up after 12 s.
        sent = await Promise.race([
          raiseSos(selectedEmergency.id, coords, note, { headcount: sosTotal, withMembers: sosWith }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('The server timed out.')), 12000)),
        ]);
      } catch (e) {
        if (!isNoConnection(e)) throw e;
        // No internet: hand the SOS to the barangay WiFi hub, which uploads it when internet returns.
        let hubReply;
        try {
          hubReply = await sendSosToHub({ profile, type: selectedEmergency.id, coords, note, headcount: sosTotal, withMembers: sosWith });
        } catch (hubError) {
          // Last way out: nearby PriorityCare phones over Bluetooth pass it on to the hall.
          let ble;
          try {
            // [BLE-INFO] also sends a short name, household size and needs, for rescuers with no saved list
            ble = await sendSosOverBle({ profile, type: selectedEmergency.id, coords, headcount: sosTotal,
                                         needs: needsFromHousehold(profile?.resident, people) });
          } catch (bleError) {
            throw new Error(`No internet, and the barangay WiFi hub was not reached either.
${hubError.message}

Bluetooth: ${bleError.message}`);
          }
          setSos({ status: 'active', via_hub: true, via_ble: true, ble_id: ble.id, hub_sos_id: ble.hubSosId, ble_heard: 0, ble_delivered: null,
                   alert_type: selectedEmergency.id, created_at: new Date().toISOString(), headcount: sosTotal, alert_level: '–', note });
          setSosNote('');
          setSosChips([]);
          Alert.alert('SOS sent over Bluetooth 📡',
            'There is no internet and no hall WiFi, so your phone is calling nearby PriorityCare phones over Bluetooth. They pass it on to the barangay hall. Keep PriorityCare open and Bluetooth on (the screen stays on by itself). Your note stays on this phone; only your location and the type of help are sent.');
          return;
        }
        // Show it as active (so it can be canceled, and not sent twice) until the app is back online.
        setSos({ status: 'active', via_hub: true, hub_sos_id: hubReply?.id, alert_type: selectedEmergency.id,
                 created_at: new Date().toISOString(), headcount: sosTotal, alert_level: '–', note });
        setSosNote('');
        setSosChips([]);
        Alert.alert('SOS sent to the barangay hall ✅',
          'There is no internet, so your SOS went to the barangay hall over its WiFi. Staff there can see it now, and it goes to the responders as soon as the internet is back. Stay where you are if it is safe.');
        return;
      }
      setSos(sent);
      setSosNote('');
      setSosChips([]);
      if (!coords) Alert.alert('SOS sent', 'Location was not available, so your registered home location was sent instead.');
      else if (!isInCordova(coords.lat, coords.lng)) {
        Alert.alert('You are outside the coverage area',
          'Your SOS was sent to your home barangay. They will contact the MDRRMO of the town where you are. If it is life-threatening, also call 911.');
      }
    } catch (e) {
      Alert.alert('SOS not sent', `${e.message}\n\nIf you cannot get through, call the MDRRMO hotline.`);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmCancelSOS = async (reason) => {
    setCancelModalVisible(false);
    setBusy(true);
    try {
      // [BLE-CANCEL] Sent over Bluetooth: the cancel goes out over Bluetooth too (repeated for 30 minutes,
      // passed on by up to 3 phones, which then drop the SOS). The phone keeps trying to tell the
      // website and the hall by itself, so the SOS never shows up there later. bleState().own = it went out
      // over Bluetooth first, and the website has it by now: nearby phones still need the cancel.
      if (sos?.via_ble || bleState().own) {
        await cancelOwnBleSos(reason);
        let told = '';
        try {
          await Promise.race([cancelSos(reason), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000))]);
          told = 'The responders were told. ';
        } catch {
          try {
            await sendCancelToHub({ profile, reason, alertId: sos?.alert_id, sosId: sos?.hub_sos_id });
            told = 'The barangay hall was told over its WiFi. ';
          } catch { /* the Bluetooth cancel keeps trying */ }
        }
        setSos({ ...sos, status: 'cancelled', app_status: 'CANCELLED', cancel_reason: reason });
        Alert.alert('SOS canceled ✅', `${told}Your phone also tells nearby phones over Bluetooth for the next 30 minutes, so they stop passing your SOS on${sos.ble_rescuer ? ' and the rescuer knows' : ''}. Keep PriorityCare open for a while.`);
        return;
      }
      try {
        if (sos?.via_hub) throw new Error('No connection to the server.');
        setSos(await Promise.race([
          cancelSos(reason),
          new Promise((_, reject) => setTimeout(() => reject(new Error('The server timed out.')), 12000)),
        ]));
        Alert.alert('SOS canceled ✅', 'The responders were told your household no longer needs rescue.');
      } catch (e) {
        if (!isNoConnection(e)) throw e;
        // No internet: cancel through the barangay WiFi hub, which tells the website when internet returns.
        let answer;
        try {
          answer = await sendCancelToHub({ profile, reason, alertId: sos?.alert_id, sosId: sos?.hub_sos_id });
        } catch (hubError) {
          throw new Error(`No internet, and the barangay WiFi hub was not reached either.
${hubError.message}`);
        }
        if (answer?.already_rescued) { // the rescue was finished a moment ago: it stays on record
          setSos({ ...sos, status: 'resolved', app_status: 'RESOLVED' });
          Alert.alert('Nothing to cancel ✅', 'The barangay hall already marked you rescued, so this SOS is finished.');
          return;
        }
        setSos({ ...sos, status: 'cancelled', app_status: 'CANCELLED', cancel_reason: reason });
        Alert.alert('SOS canceled ✅', 'There is no internet, so the barangay hall was told over its WiFi. The responders get it as soon as the internet is back.');
      }
    } catch (e) {
      Alert.alert('Could not cancel', e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMissing = (person) => {
    if (person.kind !== 'member') return;
    const isMissing = person.missing;
    Alert.alert(isMissing ? 'Mark Safe?' : 'Report Missing?', `Tell the MDRRMO about ${person.name}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: isMissing ? 'Mark Safe' : 'Flag Missing',
        style: isMissing ? 'default' : 'destructive',
        onPress: async () => {
          try {
            await setMemberMissing(person.member_id, !isMissing);
            await load();
          } catch (e) {
            Alert.alert('Not updated', e.message);
          }
        },
      },
    ]);
  };

  // Shelter suggestion: nearest open center to home, or to where the resident is now when away.
  const withDistance = (from) => centers
    .map((c) => ({ ...c, distance: distanceMeters(from, { lat: Number(c.latitude), lng: Number(c.longitude) }) }))
    .filter((c) => shelterLoad(c).label !== 'FULL')
    .sort((a, b) => (a.distance ?? 1e12) - (b.distance ?? 1e12));
  // One rule everywhere: the nearest open center that still has room.
  const homeShelter = withDistance(homeCoords)[0];
  const nearestShelter = withDistance(currentGps || homeCoords)[0];
  const suggested = isDisplaced ? nearestShelter : homeShelter;
  const sortedCenters = centers
    .map((c) => ({ ...c, distance: distanceMeters(currentGps || homeCoords, { lat: Number(c.latitude), lng: Number(c.longitude) }) }))
    .sort((a, b) => (a.distance ?? 1e12) - (b.distance ?? 1e12));

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      {/* Top Header */}
      <View style={styles.topHeader}>
        <View>
          <Text style={styles.headerSub}>MY HOUSEHOLD</Text>
          <Text style={styles.headerTitle}>{fullName || 'Resident'}</Text>
          <BleStatusLine profilePath="/(resident)/profile" />
        </View>
        <TouchableOpacity
          style={[styles.badgeVerified, !profile?.is_verified && styles.badgePending]}
          disabled={Boolean(profile?.is_verified)}
          accessibilityRole="button"
          onPress={() => Alert.alert(
      'Get verified at your barangay hall 🪪',
      'Bring a valid ID to your barangay hall. Until your account is verified:\n\n• You can still send an SOS at any time.\n• You can have 1 hazard report waiting to be checked (3 when verified).\n• Your "I see it too" does not raise a hazard\'s alarm level.',
          )}
        >
          <Text style={[styles.badgeVerifiedText, !profile?.is_verified && { color: '#B45309' }]}>
            {profile?.is_verified ? '✓ VERIFIED' : 'NOT VERIFIED YET ⓘ'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Active disaster declarations for the resident's barangay (live from the web console) */}
      <DisasterBanner compact events={events} style={{ marginHorizontal: 14, marginTop: 8 }} />
      {/* After a disaster ends: the admin's advice (go home / stay at the center) */}
      <EndedDisasterNotice barangayId={profile?.resident?.barangay_id ?? null} activeCount={events.length} style={{ marginHorizontal: 14, marginTop: 8 }} />

      {/* Who in the household is at an evacuation center, with Check out */}
      <AtCentreCard people={people} profileUid={profile?.uid} activeDisasters={events} onDone={load}
        style={{ marginHorizontal: 14, marginTop: 8 }} />

      {/* Sync Status Strip */}
      <View style={[styles.syncStrip, isOffline ? styles.bgOffline : styles.bgOnline]}>
        <Text style={styles.syncText}>{isOffline ? '● OFFLINE • SHOWING LAST KNOWN DATA' : `● ONLINE • SYNCED ${lastSynced}`}</Text>
      </View>

      {activeTab === 'SOS' ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={styles.tabContent}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        >
          {/* Summary & Evacuation Vector Bar */}
          <View style={styles.summaryBar}>
            <View style={styles.summaryCol}>
              <Text style={styles.label}>BARANGAY</Text>
              <Text style={styles.val}>{resident.barangay_name || '—'}</Text>
              <Text style={styles.sub}>{resident.sitio || ' '}</Text>
            </View>
            <View style={styles.vDivider} />
            <View style={styles.summaryCol}>
              <Text style={styles.label}>{isDisplaced ? 'NEAREST SHELTER' : 'NEAREST SHELTER TO HOME'}</Text>
              <Text style={[styles.val, { color: '#1E3A8A' }]} numberOfLines={1}>
                {suggested ? suggested.center_name : 'None open'}
              </Text>
              <Text style={styles.sub}>
                {isDisplaced ? `Away from home (${formatDistance(distFromHome)})` : suggested ? formatDistance(suggested.distance) : ' '}
              </Text>
            </View>
          </View>

          <TouchableOpacity
            style={[styles.evacReportBtn, events.length > 0 && styles.evacReportBtnUrgent]}
            onPress={() => router.push('/(resident)/evacuate')}
            accessibilityRole="button"
          >
            <Text style={[styles.evacReportText, events.length > 0 && { color: '#FFF' }]}>
              🏃 Tell your barangay where you are
            </Text>
            <Text style={[styles.evacReportSub, events.length > 0 && { color: '#DBEAFE' }]}>
              {plan?.latest ? `Last report: ${plan.latest.status.replace(/_/g, ' ')}` : 'Staying home, leaving, or arrived at an evacuation center'}
            </Text>
          </TouchableOpacity>

          {!loaded ? (
            <ActivityIndicator style={{ marginTop: 40 }} size="large" color="#DC2626" />
          ) : !sosActive ? (
            <>
              {sos && sos.app_status !== 'CANCELLED' && (
                <View style={[styles.card, { backgroundColor: '#F0FDF4', borderColor: '#BBF7D0', marginTop: 10 }]}>
                  <Text style={[styles.label, { color: '#15803D' }]}>LAST SOS • {clock(sos.created_at)}</Text>
                  <Text style={styles.val}>
                    {sos.app_status === 'EVACUATED' ? `Household admitted to ${sos.shelter}.`
                      : sos.ble_rescuer?.code === 3 ? `Rescuer ${sos.ble_rescuer.name} marked you rescued.` // [BLE-STATUS]
                      : sos.hub_team?.status === 'brought' ? `${sos.hub_team.team || 'A rescue team'} brought you to ${sos.hub_team.center || 'an evacuation center'}.`
                      : sos.hub_team?.status === 'rescued' ? `${sos.hub_team.team || 'A rescue team'} marked you rescued.`
                      : sos.hall?.status === 'rescued' ? 'The barangay hall marked you rescued.'
                      : 'Rescue completed and closed by the responders.'}
                  </Text>
                </View>
              )}
              {/* Emergency Selector Grid */}
              <View style={[styles.card, { marginTop: 10 }]}>
                <Text style={styles.label}>1. WHAT IS THE EMERGENCY?</Text>
                <View style={styles.grid}>
                  {EMERGENCY_TYPES.map((t) => (
                    <TouchableOpacity
                      key={t.id}
                      style={[styles.pill, selectedEmergency.id === t.id && styles.pillActive]}
                      onPress={() => { setSelectedEmergency(t); setSosChips([]); }}
                    >
                      <Text style={{ fontSize: 14 }}>{t.icon}</Text>
                      <Text style={[styles.pillText, selectedEmergency.id === t.id && styles.pillTextActive]}>{t.label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              {/* Large SOS Button */}
              <View style={styles.sosWrap}>
                <TouchableOpacity style={styles.sosButton} onPress={handleTriggerSOS} activeOpacity={0.85} disabled={busy}>
                  {busy ? <ActivityIndicator color="#FFF" size="large" /> : (
                    <>
                      <Text style={styles.sosIcon}>{selectedEmergency.icon}</Text>
                      <Text style={styles.sosLabel}>SEND SOS</Text>
                      <Text style={styles.sosSub}>{selectedEmergency.label}</Text>
                    </>
                  )}
                </TouchableOpacity>
                <Text style={styles.sub}>Sends your location and household details to the MDRRMO</Text>
              </View>
            </>
          ) : (
            /* Active Distress State with Cancel / Self-Evacuation Flow */
            <View style={[styles.activeSosCard, { marginTop: 10 }]}>
              <Text style={styles.activeSosTitle}>⚠️ {sosType.icon} {sosType.label.toUpperCase()} ACTIVE</Text>
              <Text style={styles.activeSosSub}>
                Sent at {clock(sos.created_at)} • {sos.headcount} person(s) • Priority level {sos.alert_level}
              </Text>
              {noteWithoutHub(sos.note) ? <Text style={styles.activeSosSub}>📝 Your note: {noteWithoutHub(sos.note)}</Text> : null}

              <View style={styles.trackerBox}>
                <Text style={styles.stepDone}>
                  {sos.via_ble && !sos.ble_delivered
                    ? `📡 1. Calling nearby phones over Bluetooth… ${sos.ble_heard ? `Heard by ${sos.ble_heard} nearby phone${sos.ble_heard === 1 ? '' : 's'}.` : 'No phone has heard it yet. Keep PriorityCare open, the screen stays on by itself.'}`
                    : sos.via_ble && sos.ble_delivered === 'internet' && sos.hub_status !== 'synced' ? '✓ 1. Passed on over Bluetooth and reached the MDRRMO'
                    : sos.via_ble && sos.hub_status !== 'synced' ? '✓ 1. Passed on over Bluetooth and reached the barangay hall'
                    : !sos.via_hub ? '✓ 1. SOS sent to the MDRRMO'
                    : sos.hub_status === 'synced' ? '✓ 1. SOS sent to the barangay hall, and it has reached the MDRRMO'
                    : '✓ 1. SOS sent to the barangay hall over its WiFi (it reaches the MDRRMO when the internet is back)'}
                </Text>
                {(() => {
                  // The barangay hall's answer: from the hub while offline, or from the note once online.
                  const hall = sos.hall?.text
                    ? `${sos.hall.text}${sos.hall.at_ms ? ` at ${clock(new Date(sos.hall.at_ms).toISOString())}` : ''}`
                    : hallLineFromNote(sos.note);
                  // Which rescue team took it through the hall WiFi, and how far they are.
                  const t = sos.hub_team;
                  const name = t?.team || 'A rescue team';
                  const team = !t ? null
                    : t.status === 'on_the_way' ? `🚑 ${name} is on the way`
                    : t.status === 'on_scene' ? `📍 ${name} is with you`
                    : t.status === 'rescued' ? `✅ ${name} marked you rescued`
                    : t.status === 'brought' ? `🏫 ${name} brought you to ${t.center || 'an evacuation center'}`
                    : t.gave_back ? '↩️ The rescue team could not come. The hall is finding another team. Stay where you are if it is safe.'
                    : null;
                  return hall || team ? (
                    <View style={[styles.hallBox, /Rescued|rescued|brought/.test(`${hall} ${team}`) && styles.hallBoxDone]}>
                      <Text style={styles.hallLabel}>BARANGAY HALL SAYS</Text>
                      {hall ? <Text style={styles.hallText}>{hall}</Text> : null}
                      {team ? <Text style={styles.hallTeam}>{team}{t?.since_ms ? ` (since ${clock(new Date(t.since_ms).toISOString())})` : ''}</Text> : null}
                    </View>
                  ) : null;
                })()}
                <Text style={sos.ticket || sos.hub_team?.team || sos.ble_rescuer ? styles.stepDone : styles.stepActive}>
                  {/* [BLE-STATUS] a rescuer accepted over Bluetooth (no internet needed) */}
                  {sos.ble_rescuer?.code === 2 ? `📍 2. Rescuer ${sos.ble_rescuer.name} is with you`
                    : sos.ble_rescuer ? `🚑 2. Rescuer ${sos.ble_rescuer.name} accepted at ${clock(new Date(sos.ble_rescuer.accepted_ms).toISOString())} and is coming (told over Bluetooth)`
                    : sos.via_ble && sos.ble_gave_back && !sos.ticket ? '↩️ 2. The rescuer could not come. Waiting for another rescuer. Stay where you are if it is safe.'
                    : sos.ticket ? `✓ 2. ${sos.ticket.unit_name || 'Rescue team'} assigned (${sos.ticket.status.replace('_', ' ')})`
                    : sos.hub_team?.team ? `✓ 2. ${sos.hub_team.team} took your SOS at the barangay hall`
                    : '● 2. Waiting for a rescue team to be assigned'}
                </Text>
                <Text style={sos.app_status === 'EVACUATED' || sos.hub_team?.status === 'brought' ? styles.stepDone : styles.stepPending}>
                  {sos.app_status === 'EVACUATED' ? `✓ 3. Admitted to ${sos.shelter}`
                    : sos.hub_team?.status === 'brought' ? `✓ 3. Brought to ${sos.hub_team.center || 'an evacuation center'} (told by the barangay hall)`
                    : '○ 3. Admitted to an evacuation center'}
                </Text>
              </View>

              {/* Live rescue unit: distance, GPS accuracy and how fresh the position is */}
              <RescueStatusCard mission={rescue.mission} online={rescue.online} style={{ marginBottom: 8 }} />

              <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                <TouchableOpacity style={styles.btnPrimary} onPress={() => router.push('/(resident)/evac-map')}>
                  <Text style={styles.btnPrimaryText}>🗺️ Map</Text>
                </TouchableOpacity>
                {/* Cancel SOS button */}
                {/* [BLE-CANCEL] A rescuer already accepted over Bluetooth: ask first */}
                <TouchableOpacity style={styles.btnCancelDistress} disabled={busy}
                  onPress={() => (sos.ble_rescuer && sos.ble_rescuer.code < 3
                    ? Alert.alert('A rescuer is coming', `Rescuer ${sos.ble_rescuer.name} accepted your SOS. Cancel anyway?`, [
                      { text: 'Keep my SOS', style: 'cancel' },
                      { text: 'Cancel anyway', style: 'destructive', onPress: () => setCancelModalVisible(true) },
                    ])
                    : setCancelModalVisible(true))}>
                  <Text style={styles.btnCancelDistressText}>✕ Cancel SOS</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </ScrollView>
      ) : (
        /* Shelters & Household Tab */
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 14 }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        >
          <View style={[styles.card, { backgroundColor: isDisplaced ? '#FFFBEB' : '#EFF6FF', borderColor: isDisplaced ? '#FDE68A' : '#BFDBFE' }]}>
            <Text style={[styles.label, { color: isDisplaced ? '#B45309' : '#1E3A8A' }]}>
              {isDisplaced ? '🏃 YOU ARE AWAY FROM HOME' : '🏠 NEAREST OPEN SHELTER TO YOUR HOME'}
            </Text>
            <Text style={[styles.val, { fontSize: 13 }]}>
              {!suggested
                ? 'No evacuation center is open right now.'
                : isDisplaced
                  ? `You are ${formatDistance(distFromHome)} from home. The nearest shelter is ${suggested.center_name}`
                  : `${suggested.center_name} (${formatDistance(suggested.distance)})`}
            </Text>
          </View>

          {/* Household Roster */}
          <View style={styles.card}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 }}>
              <Text style={styles.label}>HOUSEHOLD MEMBERS (TAP TO REPORT MISSING)</Text>
              <TouchableOpacity onPress={() => router.push('/(resident)/profile')}>
                <Text style={{ color: '#1E3A8A', fontWeight: FONT_WEIGHTS.extraBold, fontSize: FONT_SIZES.caption }}>+ Edit</Text>
              </TouchableOpacity>
            </View>
            {people.map((m) => {
              const badge = personBadge(m);
              return (
                <TouchableOpacity
                  key={m.member_id || m.uid}
                  style={styles.memberRow}
                  onPress={() => handleToggleMissing(m)}
                  disabled={m.kind !== 'member'}
                >
                  <View style={{ flex: 1, paddingRight: 8 }}>
                    <Text style={styles.val}>{m.name}</Text>
                    <Text style={styles.sub}>
                      {[m.kind === 'resident' ? 'Account holder' : m.relationship, MOBILITY_LABELS[m.mobility], m.center_name]
                        .filter(Boolean).join(' • ')}
                    </Text>
                  </View>
                  <View style={[styles.badge, badge === 'MISSING' ? styles.bgDanger : styles.bgNeutral]}>
                    <Text style={[styles.badgeText, badge === 'MISSING' && { color: '#B91C1C' }]}>{badge}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>

          <Text style={[styles.sectionHeader, { marginTop: 12 }]}>LIVE SHELTER CAPACITY</Text>
          {sortedCenters.length === 0 && <Text style={styles.sub}>No evacuation center is open right now.</Text>}
          {sortedCenters.map((s) => {
            const occ = shelterLoad(s);
            return (
              <View key={s.center_id} style={styles.card}>
                <View style={styles.shelterHeaderRow}>
                  <Text style={styles.shelterTitle}>{s.center_name}</Text>
                  <Text style={[styles.shelterPercent, { color: occ.color }]}>
                    {occ.percent}% • {occ.label}
                  </Text>
                </View>
                <Text style={styles.sub}>
                  {s.distance != null ? `📍 ${formatDistance(s.distance)} • ` : ''}{s.occupied}/{s.capacity} Occupied ({Math.max(0, s.capacity - s.occupied)} Slots Left)
                </Text>
                <View style={styles.barBg}>
                  <View style={{ height: '100%', width: `${occ.percent}%`, backgroundColor: occ.color }} />
                </View>
              </View>
            );
          })}
        </ScrollView>
      )}

      {/* Cancel SOS dialog */}
      {/* Confirm SOS: optional details for the MDRRMO and responders, then send */}
      <Modal visible={confirmVisible} transparent animationType="slide" onRequestClose={() => setConfirmVisible(false)}>
        <KeyboardSafe style={styles.sheetBg}>
          <ScrollView style={styles.sheet} contentContainerStyle={{ paddingBottom: 28 }}>
            <Text style={styles.sheetTitle}>{selectedEmergency.icon} Send {selectedEmergency.label} SOS?</Text>
            <Text style={styles.sheetSub}>Your location will be sent to the MDRRMO.</Text>
            <Text style={[styles.label, { marginTop: 12 }]}>WHO IS WITH YOU RIGHT NOW?</Text>
            {householdMembers.length > 0 && <Text style={styles.sheetSub}>Untick anyone in your household who is not with you.</Text>}
            {householdMembers.map((m) => {
              const on = sosWith.includes(m.member_id);
              return (
                <TouchableOpacity key={m.member_id} style={styles.withRow} accessibilityRole="checkbox" accessibilityState={{ checked: on }}
                  onPress={() => setSosWith((w) => (on ? w.filter((x) => x !== m.member_id) : [...w, m.member_id]))}>
                  <Text style={styles.withTick}>{on ? '☑' : '☐'}</Text>
                  <Text style={styles.withName}>{m.name}{m.relationship ? ` (${m.relationship})` : ''}</Text>
                </TouchableOpacity>
              );
            })}
            <Text style={[styles.sheetSub, { marginTop: 8 }]}>Others with you (not in your household)</Text>
            <View style={styles.counterRow}>
              <TouchableOpacity style={styles.counterBtn} onPress={() => setSosOthers((n) => Math.max(0, n - 1))}
                accessibilityRole="button" accessibilityLabel="One less person">
                <Text style={styles.counterBtnText}>−</Text>
              </TouchableOpacity>
              <Text style={styles.counterValue} accessibilityLiveRegion="polite">{sosOthers}</Text>
              <TouchableOpacity style={styles.counterBtn} onPress={() => setSosOthers((n) => Math.min(49 - sosWith.length, n + 1))}
                accessibilityRole="button" accessibilityLabel="One more person">
                <Text style={styles.counterBtnText}>+</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.withTotal}>{sosTotal} {sosTotal === 1 ? 'person' : 'people'} in total, including you</Text>
            <Text style={[styles.label, { marginTop: 12 }]}>ANYTHING THE RESPONDERS SHOULD KNOW? (OPTIONAL)</Text>
            <View style={styles.hintRow}>
              {(NOTE_HINTS[selectedEmergency.id] || []).map((h) => {
                const on = sosChips.includes(h);
                return (
                  <TouchableOpacity key={h} style={[styles.hintChip, on && styles.hintChipOn]} onPress={() => toggleChip(h)}
                    accessibilityRole="checkbox" accessibilityState={{ checked: on }}>
                    <Text style={[styles.hintText, on && styles.hintTextOn]}>{on ? '✓ ' : ''}{h}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            <TextInput
              style={styles.noteInput}
              value={sosNote}
              onChangeText={setSosNote}
              placeholder="Other details (e.g. water is waist deep)"
              placeholderTextColor="#94A3B8"
              multiline
              maxLength={400}
            />
            <TouchableOpacity style={styles.sheetSend} onPress={sendSos} accessibilityRole="button">
              <Text style={styles.sheetSendText}>SEND SOS NOW</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.sheetCancel} onPress={() => setConfirmVisible(false)}>
              <Text style={styles.sheetCancelText}>Cancel</Text>
            </TouchableOpacity>
          </ScrollView>
        </KeyboardSafe>
      </Modal>

      <Modal visible={cancelModalVisible} transparent animationType="fade">
        <View style={styles.modalBg}>
          <View style={styles.dialog}>
            <Text style={styles.dialogTitle}>CANCEL YOUR SOS?</Text>
            <Text style={styles.dialogSub}>
              Why are you canceling?
            </Text>

            <View style={{ gap: 8, marginVertical: 12 }}>
              <TouchableOpacity style={styles.cancelReasonBtn} onPress={() => handleConfirmCancelSOS('self_evacuated')}>
                <Text style={styles.cancelReasonTitle}>🚶 We left on our own</Text>
                <Text style={styles.cancelReasonDesc}>We reached a safe place or an upper floor.</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.cancelReasonBtn} onPress={() => handleConfirmCancelSOS('threat_receded')}>
                <Text style={styles.cancelReasonTitle}>🏡 Safe at home now</Text>
                <Text style={styles.cancelReasonDesc}>The danger passed; we no longer need help.</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.cancelReasonBtn} onPress={() => handleConfirmCancelSOS('accidental')}>
                <Text style={[styles.cancelReasonTitle, { color: '#DC2626' }]}>⚠️ Sent by mistake</Text>
                <Text style={styles.cancelReasonDesc}>Cancel with no penalty.</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity style={styles.btnKeepSos} onPress={() => setCancelModalVisible(false)}>
              <Text style={styles.btnKeepSosText}>Keep my SOS</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <BottomNav activeTab={activeTab} onTabChange={setActiveTab} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F8FAFC' },
  topHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 14, backgroundColor: '#FFF', borderBottomWidth: 1, borderColor: '#E2E8F0' },
  headerSub: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.extraBold, color: '#64748B' },
  headerTitle: { fontSize: FONT_SIZES.title, fontWeight: FONT_WEIGHTS.black, color: '#0F172A' },

  evacReportBtn: { marginTop: 10, backgroundColor: '#EFF6FF', borderWidth: 1, borderColor: '#BFDBFE', borderRadius: 10, paddingVertical: 12, paddingHorizontal: 14 },
  evacReportBtnUrgent: { backgroundColor: '#1D4ED8', borderColor: '#1D4ED8' },
  evacReportText: { fontSize: 16, fontWeight: '800', color: '#1D4ED8' },
  evacReportSub: { fontSize: 13, color: '#475569', marginTop: 2 },

  syncStrip: { paddingVertical: 4, paddingHorizontal: 14 },
  bgOnline: { backgroundColor: '#F0FDF4' },
  bgOffline: { backgroundColor: '#FEF2F2' },
  syncText: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.extraBold, color: '#334155' },
  tabContent: { flexGrow: 1, padding: 14 },
  summaryBar: { flexDirection: 'row', backgroundColor: '#FFF', borderRadius: 10, padding: 10, borderWidth: 1, borderColor: '#E2E8F0', alignItems: 'center' },
  summaryCol: { flex: 1, alignItems: 'center' },
  vDivider: { width: 1, height: 28, backgroundColor: '#E2E8F0' },
  label: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.extraBold, color: '#64748B', marginBottom: 4 },
  val: { fontSize: FONT_SIZES.body, fontWeight: FONT_WEIGHTS.extraBold, color: '#0F172A' },
  sub: { fontSize: FONT_SIZES.tiny, color: '#64748B', marginTop: 1 },
  badgeVerified: { backgroundColor: '#DCFCE7', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
  badgePending: { backgroundColor: '#FEF3C7' },
  badgeVerifiedText: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.black, color: '#15803D' },
  card: { backgroundColor: '#FFF', padding: 12, borderRadius: 10, borderWidth: 1, borderColor: '#E2E8F0', marginBottom: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 5, padding: 8, borderRadius: 6, backgroundColor: '#F8FAFC', borderWidth: 1, borderColor: '#E2E8F0', width: '48.5%' },
  pillActive: { backgroundColor: '#FEF2F2', borderColor: '#DC2626' },
  hintRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
  hintChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, backgroundColor: '#F1F5F9', borderWidth: 1, borderColor: '#E2E8F0' },
  hintText: { fontSize: 13, fontWeight: '700', color: '#334155' },
  hintChipOn: { backgroundColor: '#FEE2E2', borderColor: '#DC2626' },
  hintTextOn: { color: '#B91C1C' },
  sheetBg: { flex: 1, backgroundColor: 'rgba(15,23,42,0.6)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: '#FFF', borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 18, flexGrow: 0, maxHeight: '90%' },
  withRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#F1F5F9' },
  withTick: { fontSize: 22, color: '#B91C1C' },
  withName: { fontSize: 15, fontWeight: '700', color: '#0F172A', flex: 1 },
  withTotal: { fontSize: 13, fontWeight: '800', color: '#B91C1C', marginTop: 6 },
  sheetTitle: { fontSize: 19, fontWeight: '900', color: '#0F172A' },
  sheetSub: { fontSize: 13, color: '#475569', marginTop: 4 },
  counterRow: { flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: 6 },
  counterBtn: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, borderColor: '#CBD5E1', backgroundColor: '#F8FAFC', alignItems: 'center', justifyContent: 'center' },
  counterBtnText: { fontSize: 22, fontWeight: '900', color: '#0F172A' },
  counterValue: { fontSize: 17, fontWeight: '900', color: '#0F172A', minWidth: 90, textAlign: 'center' },
  sheetSend: { backgroundColor: '#DC2626', borderRadius: 12, paddingVertical: 15, alignItems: 'center', marginTop: 14 },
  sheetSendText: { color: '#FFF', fontWeight: '900', fontSize: 17, letterSpacing: 0.5 },
  sheetCancel: { alignItems: 'center', paddingVertical: 12 },
  sheetCancelText: { color: '#475569', fontWeight: '800', fontSize: 14 },
  noteInput: { marginTop: 8, minHeight: 60, borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, padding: 10, fontSize: 14, color: '#0F172A', textAlignVertical: 'top', backgroundColor: '#FFF' },
  pillText: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, color: '#475569' },
  pillTextActive: { color: '#DC2626', fontWeight: FONT_WEIGHTS.extraBold },
  sosWrap: { alignItems: 'center', flex: 1, justifyContent: 'center' },
  sosIcon: { fontSize: FONT_SIZES.display },
  sosButton: { width: 175, height: 175, borderRadius: 88, backgroundColor: '#DC2626', alignItems: 'center', justifyContent: 'center', elevation: 8, borderWidth: 4, borderColor: '#FEE2E2', marginBottom: 8 },
  sosLabel: { fontSize: FONT_SIZES.subtitle, fontWeight: FONT_WEIGHTS.black, color: '#FFF', marginTop: 4 },
  sosSub: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, color: '#FEE2E2' },
  activeSosCard: { backgroundColor: '#FEF2F2', padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#FECACA' },
  activeSosTitle: { fontSize: FONT_SIZES.bodyBold, fontWeight: FONT_WEIGHTS.black, color: '#B91C1C', textAlign: 'center' },
  activeSosSub: { fontSize: FONT_SIZES.caption, color: '#7F1D1D', textAlign: 'center', marginTop: 2, fontWeight: FONT_WEIGHTS.bold },
  trackerBox: { backgroundColor: '#FFF', borderRadius: 8, padding: 10, marginVertical: 10, gap: 6 },
  stepDone: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, color: '#16A34A' },
  stepActive: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, color: '#D97706' },
  hallBox: { backgroundColor: '#EFF6FF', borderColor: '#BFDBFE', borderWidth: 1, borderRadius: 8, padding: 8 },
  hallBoxDone: { backgroundColor: '#F0FDF4', borderColor: '#86EFAC' },
  hallLabel: { fontSize: 10, fontWeight: FONT_WEIGHTS.bold, color: '#475569', letterSpacing: 0.5 },
  hallText: { fontSize: FONT_SIZES.body, fontWeight: FONT_WEIGHTS.bold, color: '#0F172A', marginTop: 2 },
  hallTeam: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, color: '#1E3A8A', marginTop: 4 },
  stepPending: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.medium, color: '#94A3B8' },
  btnPrimary: { flex: 1, minHeight: 48, backgroundColor: '#1E3A8A', borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  btnPrimaryText: { color: '#FFF', fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.extraBold, textAlign: 'center' },
  btnCancelDistress: { flex: 1, minHeight: 48, backgroundColor: '#FFF', borderWidth: 1.5, borderColor: '#DC2626', borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  btnCancelDistressText: { color: '#DC2626', fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.black, textAlign: 'center' },
  sectionHeader: { fontSize: FONT_SIZES.body, fontWeight: FONT_WEIGHTS.black, color: '#0F172A', marginBottom: 8 },
  searchInput: { backgroundColor: '#FFF', borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, padding: 8, fontSize: FONT_SIZES.body, marginBottom: 8 },
  searchRow: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#EFF6FF', padding: 8, borderRadius: 6, marginBottom: 6 },
  memberRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6, borderBottomWidth: 1, borderColor: '#F1F5F9' },
  badge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, flexShrink: 0 },
  bgDanger: { backgroundColor: '#FEE2E2' },
  bgNeutral: { backgroundColor: '#F1F5F9' },
  badgeText: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.extraBold, color: '#475569' },

  shelterHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 4 },
  shelterTitle: { flex: 1, fontSize: FONT_SIZES.bodyBold, fontWeight: FONT_WEIGHTS.extraBold, color: '#0F172A' },
  shelterPercent: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.extraBold, flexShrink: 0 },
  barBg: { height: 6, backgroundColor: '#E2E8F0', borderRadius: 3, overflow: 'hidden', marginTop: 6 },

  modalBg: { flex: 1, backgroundColor: 'rgba(15,23,42,0.7)', justifyContent: 'center', padding: 18 },
  dialog: { backgroundColor: '#FFF', borderRadius: 12, padding: 16 },
  dialogTitle: { fontSize: FONT_SIZES.bodyBold, fontWeight: FONT_WEIGHTS.black, color: '#DC2626' },
  dialogSub: { fontSize: FONT_SIZES.caption, color: '#475569', marginTop: 4 },
  cancelReasonBtn: { padding: 10, borderRadius: 8, backgroundColor: '#F8FAFC', borderWidth: 1, borderColor: '#CBD5E1' },
  cancelReasonTitle: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.black, color: '#0F172A' },
  cancelReasonDesc: { fontSize: FONT_SIZES.tiny, color: '#64748B', marginTop: 2 },
  btnKeepSos: { backgroundColor: '#1E3A8A', paddingVertical: 10, borderRadius: 8, alignItems: 'center', marginTop: 4 },
  btnKeepSosText: { color: '#FFF', fontWeight: FONT_WEIGHTS.extraBold, fontSize: FONT_SIZES.caption },
});