// [APP-VERSION] "Built Dec 24, 2026, 12:30 AM" at the bottom of the login screen and of Profile.
// Phones that show the same time have the same APK. The time comes from app.config.js, which runs
// again on every build.
import React from 'react';
import { Text, StyleSheet } from 'react-native';
import Constants from 'expo-constants';
import { FONT_SIZES } from '../constants/typography';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export default function BuildStamp() {
  const d = new Date(Constants.expoConfig?.extra?.builtAt || NaN);
  if (Number.isNaN(d.getTime())) return null;
  const time = `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  return <Text style={styles.text}>Built {MONTHS[d.getMonth()]} {d.getDate()}, {d.getFullYear()}, {time}</Text>;
}

const styles = StyleSheet.create({
  text: { fontSize: FONT_SIZES.tiny, color: '#64748B', textAlign: 'center', marginTop: 12 },
});
