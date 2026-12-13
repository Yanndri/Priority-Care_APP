// src/app/_layout.jsx
import { Stack } from 'expo-router';
import { SessionProvider } from '../components/SessionProvider';
import BleRelayHost from '../components/BleRelayHost';

export default function RootLayout() {
  return (
    <SessionProvider>
      {/* Bluetooth SOS relay while the app is open (Android). */}
      <BleRelayHost />
      <Stack screenOptions={{ headerShown: false }} />
    </SessionProvider>
  );
}
