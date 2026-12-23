// [BLE-READY] The small Bluetooth line under the name on the resident's and the rescuer's Home screen.
//   🟢 Bluetooth ready   = this phone is listening for nearby SOS right now
//   🟠 Bluetooth is off  = Bluetooth is off, not allowed, or "Pass on nearby SOS" is switched off.
//   🟠 Location is off   = Android hears nothing over Bluetooth while Location is off.
//   🟠 Bluetooth is restarting = Android stopped the listening; the app starts it again by itself.
// Tap an orange line: Profile says how to fix it.
// It follows the phone by itself (watchBluetooth in src/lib/bleRelay.js). Hidden where Bluetooth SOS
// does not exist (iPhone, Expo Go) and until the first check is done, so it never flashes orange.
import React, { useEffect, useState } from 'react';
import { Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import { bleSupported, subscribeBle } from '../lib/bleRelay';
import { FONT_SIZES, FONT_WEIGHTS } from '../constants/typography';

export default function BleStatusLine({ profilePath }) {
  const router = useRouter();
  const [problem, setProblem] = useState(null); // null = not checked yet, '' = ready
  useEffect(() => subscribeBle((s) => {
    if (s.checked) setProblem(s.ready ? '' : !s.running ? 'Bluetooth is off' : s.locationOff ? 'Location is off' : 'Bluetooth is restarting');
  }), []);
  if (!bleSupported() || problem === null) return null;
  if (!problem) return <Text style={[styles.line, styles.on]}>🟢 Bluetooth ready</Text>;
  return (
    <TouchableOpacity style={styles.tap} onPress={() => router.push(profilePath)} hitSlop={10} activeOpacity={0.7}>
      <Text style={[styles.line, styles.off]}>🟠 {problem} ›</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  tap: { alignSelf: 'flex-start' },
  line: { fontSize: FONT_SIZES.tiny, fontWeight: FONT_WEIGHTS.bold, marginTop: 2 },
  on: { color: '#15803D' },
  off: { color: '#B45309' },
});
