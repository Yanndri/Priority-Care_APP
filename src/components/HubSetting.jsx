// Profile card for the barangay WiFi hub address (offline SOS). See src/lib/localHub.js.
import React, { useEffect, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { getHubUrl, setHubUrl, pingHub, DEFAULT_HUB_URL } from '../lib/localHub';
import { FONT_SIZES, FONT_WEIGHTS } from '../constants/typography';

// title / help / onSaved let the rescuer profile reuse this card (RescuerHubConnect).
export default function HubSetting({ title, help, onSaved } = {}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null); // {ok, text}

  useEffect(() => { getHubUrl().then(setUrl); }, []);

  const saveAndTest = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const saved = await setHubUrl(url);
      setUrl(saved);
      onSaved?.(saved);
      const now = saved || (await getHubUrl());
      if (!saved) setUrl(now);
      const hub = await pingHub(now);
      setStatus({ ok: true, text: `Connected to ${hub.name}. Internet at the hall: ${hub.online ? 'online' : 'offline'}.` });
    } catch (e) {
      setStatus({ ok: false, text: `Saved, but the hub did not answer. ${e.message}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{title || 'BARANGAY WIFI HUB (OFFLINE SOS)'}</Text>
      <Text style={styles.help}>
        {help || 'If your phone has no internet but is on the barangay hall WiFi, your SOS goes to the hall instead. This is already filled in. Change it only if the hall gives you a different address. Clear it to go back to the default.'}
      </Text>
      <View style={styles.row}>
        <TextInput
          style={styles.input}
          value={url}
          onChangeText={(v) => { setUrl(v); setStatus(null); }}
          placeholder={DEFAULT_HUB_URL.replace('http://', '')}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <TouchableOpacity style={styles.button} onPress={saveAndTest} disabled={busy} activeOpacity={0.75}>
          {busy ? <ActivityIndicator color="#FFF" /> : <Text style={styles.buttonText}>Save & test</Text>}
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
