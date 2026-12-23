// Profile card "OFFLINE MAP": saves the street map on this phone once, so the map also works with no
// signal. The same card is on the resident's and the rescuer's Profile.
// [HOW] Map with no internet: tap Download once while online, the street pictures are kept on the phone (see src/services/tileDownloader.js).
import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Alert } from 'react-native';
import { downloadCordovaMap, getOfflineMapInfo, removeOfflineMap } from '../services/tileDownloader';

export default function OfflineMapCard() {
  const [mapInfo, setMapInfo] = useState(null);
  const [progress, setProgress] = useState(null); // 'done/total' while downloading
  useEffect(() => { getOfflineMapInfo().then(setMapInfo); }, []);
  const handleDownloadMap = async () => {
    setProgress('0');
    try {
      const info = await downloadCordovaMap((done, total) => setProgress(`${done}/${total}`));
      setMapInfo(info);
      Alert.alert('Map saved 📦', info.tiles < info.total
        ? `${info.tiles} of ${info.total} map pieces saved. Tap Update with a better signal to get the rest.`
        : 'The area map is saved on this phone and works without signal.');
    } catch (e) {
      Alert.alert('Not saved', 'Could not save the map. Check your connection and try again.');
    } finally {
      setProgress(null);
    }
  };
  const handleRemoveMap = () => Alert.alert('Remove the offline map?', 'Frees about 10 MB. The map still works with signal.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Remove', style: 'destructive', onPress: async () => { await removeOfflineMap(); setMapInfo(null); } },
  ]);

  return (
    <View style={styles.card}>
      <Text style={styles.label}>OFFLINE MAP</Text>
      <View style={styles.toolRow}>
        <View style={{ flex: 1, paddingRight: 8 }}>
          <Text style={styles.val}>{mapInfo ? 'Area map saved' : 'Not saved yet'}</Text>
          <Text style={styles.subVal}>
            {progress ? `Saving… ${progress}` : mapInfo
              ? `Saved ${new Date(mapInfo.savedAt).toLocaleDateString()} • works without signal`
              : 'Save it before a disaster (about 10 MB) so the map works without signal.'}
          </Text>
        </View>
        <TouchableOpacity style={styles.btnActionSmall} onPress={handleDownloadMap} disabled={Boolean(progress)}>
          <Text style={styles.btnActionSmallText}>{progress ? '…' : mapInfo ? 'Update' : 'Download'}</Text>
        </TouchableOpacity>
      </View>
      {mapInfo && !progress && (
        <TouchableOpacity onPress={handleRemoveMap} style={{ marginTop: 8 }}>
          <Text style={{ fontSize: 11, color: '#DC2626', fontWeight: '800' }}>Remove offline map</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#FFF', padding: 14, borderRadius: 12, borderWidth: 1, borderColor: '#E2E8F0' },
  label: { fontSize: 9.5, fontWeight: '800', color: '#94A3B8', letterSpacing: 0.5, marginBottom: 8 },
  val: { fontSize: 13, fontWeight: '800', color: '#0F172A' },
  subVal: { fontSize: 11, color: '#64748B', marginTop: 2, fontWeight: '600' },
  toolRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  btnActionSmall: { backgroundColor: '#1E3A8A', paddingHorizontal: 12, paddingVertical: 7, borderRadius: 6 },
  btnActionSmallText: { color: '#FFF', fontSize: 11, fontWeight: '800' },
});
