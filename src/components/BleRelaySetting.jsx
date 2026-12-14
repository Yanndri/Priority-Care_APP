// Profile card: "Pass on nearby SOS (Bluetooth)". See src/lib/bleRelay.js.
import React, { useEffect, useState } from 'react';
import { View, Text, Switch, StyleSheet, TouchableOpacity } from 'react-native';
import { bleSupported, subscribeBle, setRelayEnabled, restartBle, allowBle } from '../lib/bleRelay';
import { FONT_SIZES, FONT_WEIGHTS } from '../constants/typography';

export default function BleRelaySetting() {
  const [s, setS] = useState(null);
  useEffect(() => subscribeBle(setS), []);
  if (!bleSupported() || !s) return null;

  const toggle = async (on) => { await setRelayEnabled(on); await restartBle(); };
  let line;
  if (!s.relayOn) line = { ok: false, text: 'Off. This phone does not pass on other people\'s SOS.' };
  else if (s.error === 'NEEDS_PERMISSION') line = { ok: false, text: 'Not listening yet: PriorityCare needs permission to use Bluetooth.', allow: true };
  else if (s.error) line = { ok: false, text: `Not listening: ${s.error}` };
  else if (s.listening) line = { ok: true, text: `📡 Listening for nearby SOS${s.carrying ? ` · carrying ${s.carrying} SOS to the hall` : ''}` };
  else line = { ok: false, text: 'Starts when the app is open.' };

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>PASS ON NEARBY SOS (BLUETOOTH)</Text>
          <Text style={styles.help}>
            When someone near you has no internet, their SOS can hop through your phone to the barangay hall. It is scrambled, so your phone cannot read it. Works while PriorityCare is open.
          </Text>
        </View>
        <Switch value={s.relayOn} onValueChange={toggle} />
      </View>
      <Text style={[styles.status, { color: line.ok ? '#15803D' : '#64748B' }]}>{line.text}</Text>
      {line.allow ? (
        <TouchableOpacity style={styles.button} onPress={allowBle} activeOpacity={0.75}>
          <Text style={styles.buttonText}>Allow Bluetooth</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#FFF', padding: 14, borderRadius: 12, borderWidth: 1, borderColor: '#E2E8F0', elevation: 1 },
  row: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  title: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.black, color: '#1E293B', letterSpacing: 0.3 },
  help: { fontSize: FONT_SIZES.tiny, color: '#64748B', marginTop: 4 },
  button: { backgroundColor: '#1E3A8A', borderRadius: 8, paddingVertical: 10, alignItems: 'center', marginTop: 8 },
  buttonText: { color: '#FFF', fontWeight: FONT_WEIGHTS.extraBold, fontSize: FONT_SIZES.caption },
  status: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, marginTop: 8 },
});
