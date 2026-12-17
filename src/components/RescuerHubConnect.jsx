// Rescuer profile: connect this phone to the barangay hall's WiFi hub (rescuers offline, step 2).
// The phone finds the hub by itself (or the rescuer types its address), the rescuer taps Connect to hall, and the hall staff press Allow on
// their laptop. While waiting, this card checks every 5 seconds. See src/lib/localHub.js.
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import Constants from 'expo-constants';
import HubSetting from './HubSetting';
import { connectRescuerToHub, getRescuerHubStatus, forgetRescuerHub } from '../lib/localHub';
import { FONT_SIZES, FONT_WEIGHTS } from '../constants/typography';

const clock = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
};

const LOOK = {
  none: { color: '#475569', bg: '#F1F5F9', text: 'Not connected to the hall.' },
  pending: { color: '#B45309', bg: '#FEF3C7', text: '⏳ Waiting for the hall to press Allow on their laptop…' },
  allowed: { color: '#15803D', bg: '#DCFCE7', text: '✅ Connected to the hall' },
  denied: { color: '#B91C1C', bg: '#FEE2E2', text: 'The hall did not allow this phone.' },
  removed: { color: '#B91C1C', bg: '#FEE2E2', text: 'The hall removed this phone.' },
  expired: { color: '#475569', bg: '#F1F5F9', text: 'Your 12-hour shift at the hall ended. Connect again.' },
};

export default function RescuerHubConnect({ profile }) {
  const [hub, setHub] = useState({ status: 'none' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try { setHub(await getRescuerHubStatus(profile)); setError(''); }
    catch (e) { setError(e.message); }
  }, [profile]);

  useEffect(() => { refresh(); }, [refresh]);
  // Check again every 5 s while waiting for the hall, every 60 s once allowed.
  useEffect(() => {
    if (hub.status !== 'pending' && hub.status !== 'allowed') return undefined;
    const timer = setInterval(refresh, hub.status === 'pending' ? 5000 : 60000);
    return () => clearInterval(timer);
  }, [hub.status, refresh]);

  const connect = async () => {
    setBusy(true);
    setError('');
    try {
      setHub(await connectRescuerToHub({ profile, device: Constants.deviceName || 'Rescuer phone' }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async () => { await forgetRescuerHub(); setHub({ status: 'none' }); };

  const look = LOOK[hub.status] || LOOK.none;
  const canConnect = hub.status !== 'pending' && hub.status !== 'allowed';
  return (
    <View style={{ gap: 8 }}>
      <HubSetting
        title="BARANGAY HALL WIFI HUB (OFFLINE)"
        help="When there is no internet, the hall laptop shares its SOS list with rescuers on its WiFi. The phone finds the hall by itself. Tap Find hall, then connect."
        onSaved={refresh /* a new address has no connection yet; the same address keeps it */}
      />
      <View style={styles.card}>
        <View style={[styles.state, { backgroundColor: look.bg }]}>
          <Text style={[styles.stateText, { color: look.color }]}>{look.text}</Text>
          {hub.status === 'allowed' && (
            <Text style={styles.small}>
              {hub.name}{hub.team ? ` • ${hub.team}` : ''}{hub.barangay ? ` • Brgy. ${hub.barangay}` : ''}
              {hub.expires_ms ? ` • until ${clock(hub.expires_ms)}` : ''}
            </Text>
          )}
          {hub.status === 'pending' && <Text style={styles.small}>Show the hall staff your name: {hub.name}{hub.team ? ` (${hub.team})` : ''}.</Text>}
        </View>
        {error ? <Text style={styles.error}>{error}</Text> : null}
        <View style={styles.row}>
          {canConnect ? (
            <TouchableOpacity style={styles.button} onPress={connect} disabled={busy} activeOpacity={0.75}>
              {busy ? <ActivityIndicator color="#FFF" /> : <Text style={styles.buttonText}>Connect to hall</Text>}
            </TouchableOpacity>
          ) : (
            <TouchableOpacity style={styles.buttonGhost} onPress={refresh} activeOpacity={0.75}>
              <Text style={styles.buttonGhostText}>Check again</Text>
            </TouchableOpacity>
          )}
          {hub.status !== 'none' && (
            <TouchableOpacity onPress={disconnect} activeOpacity={0.75}>
              <Text style={styles.link}>{hub.status === 'pending' ? 'Cancel' : 'Disconnect'}</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#FFF', padding: 14, borderRadius: 12, borderWidth: 1, borderColor: '#E2E8F0', gap: 10 },
  state: { borderRadius: 8, padding: 10 },
  stateText: { fontSize: FONT_SIZES.body, fontWeight: FONT_WEIGHTS.extraBold },
  small: { fontSize: FONT_SIZES.tiny, color: '#334155', marginTop: 4, fontWeight: FONT_WEIGHTS.medium },
  error: { fontSize: FONT_SIZES.caption, color: '#B91C1C', fontWeight: FONT_WEIGHTS.bold },
  row: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  button: { backgroundColor: '#1E3A8A', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 16, minWidth: 140, alignItems: 'center' },
  buttonText: { color: '#FFF', fontWeight: FONT_WEIGHTS.extraBold, fontSize: FONT_SIZES.caption },
  buttonGhost: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, paddingVertical: 9, paddingHorizontal: 16 },
  buttonGhostText: { color: '#1E293B', fontWeight: FONT_WEIGHTS.extraBold, fontSize: FONT_SIZES.caption },
  link: { color: '#DC2626', fontWeight: FONT_WEIGHTS.extraBold, fontSize: FONT_SIZES.caption },
});
