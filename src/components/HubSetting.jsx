// Profile card for the barangay WiFi hub address (offline SOS). See src/lib/localHub.js.
import React, { useEffect, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { getTypedHubUrl, setHubUrl, pingHub, findHub } from '../lib/localHub';
import { FONT_SIZES, FONT_WEIGHTS } from '../constants/typography';

// title / help / onSaved let the rescuer profile reuse this card (RescuerHubConnect).
export default function HubSetting({ title, help, onSaved } = {}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null); // {ok, text}

  // The box is only for typing an address by hand; empty means "find the hall by itself".
  useEffect(() => { getTypedHubUrl().then(setUrl); }, []);

  const saveAndTest = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const saved = await setHubUrl(url);
      setUrl(saved);
      onSaved?.(saved);
      const now = saved || (await findHub({ force: true }));
      if (!now) throw new Error('No hall hub answered on this WiFi. Are you on the barangay hall WiFi, and is the hall laptop on?');
      const hub = await pingHub(now);
      const where = now.replace('http://', '');
      setStatus({ ok: true, text: `Connected to ${hub.name} (${where}). Internet at the hall: ${hub.online ? 'online' : 'offline'}.` });
    } catch (e) {
      setStatus({ ok: false, text: url.trim() ? `Saved, but the hub did not answer. ${e.message}` : e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{title || 'BARANGAY WIFI HUB (OFFLINE SOS)'}</Text>
      <Text style={styles.help}>
        {help || 'If your phone has no internet but is on the barangay hall WiFi, your SOS goes to the hall instead. The phone finds the hall by itself. Leave the box empty and tap Find hall to check. Type an address only if the hall gives you one.'}
      </Text>
      <View style={styles.row}>
        <TextInput
          style={styles.input}
          value={url}
          onChangeText={(v) => { setUrl(v); setStatus(null); }}
          placeholder="Finds it by itself"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <TouchableOpacity style={styles.button} onPress={saveAndTest} disabled={busy} activeOpacity={0.75}>
          {busy ? <ActivityIndicator color="#FFF" /> : <Text style={styles.buttonText}>{url.trim() ? 'Save & test' : 'Find hall'}</Text>}
        </TouchableOpacity>
      </View>
      {status && <Text style={[styles.status, { color: status.ok ? '#15803D' : '#B91C1C' }]}>{status.text}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#FFF', padding: 14, borderRadius: 12, borderWidth: 1, borderColor: '#E2E8F0', elevation: 1 },
  title: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.black, color: '#1E293B', letterSpacing: 0.3 },
  help: { fontSize: FONT_SIZES.tiny, color: '#64748B', marginTop: 4, marginBottom: 8 },
  row: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  input: { flex: 1, backgroundColor: '#F8FAFC', borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, fontSize: FONT_SIZES.body, color: '#0F172A' },
  button: { backgroundColor: '#1E3A8A', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 12, minWidth: 96, alignItems: 'center' },
  buttonText: { color: '#FFF', fontWeight: FONT_WEIGHTS.extraBold, fontSize: FONT_SIZES.caption },
  status: { fontSize: FONT_SIZES.caption, fontWeight: FONT_WEIGHTS.bold, marginTop: 8 },
});
