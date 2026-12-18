import { Stack } from 'expo-router';
import { DisasterWatcher } from '../../components/DisasterBanner';
import { SosWatcher } from '../../components/SosAlarm';
import NearbyHazardWatcher from '../../components/NearbyHazardWatcher';

export default function RescuerLayout() {
  return (
    <>
    {/* Pops up any disaster declared in Cordova, on any screen. */}
    <DisasterWatcher />
    {/* Siren, vibration and a phone notification when a new SOS comes in. */}
    <SosWatcher />
    <NearbyHazardWatcher />
    <Stack
      screenOptions={{
        headerShown: false, // Screens manage their own headers
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="map" />
      <Stack.Screen name="alerts" />
      <Stack.Screen name="profile" />
      <Stack.Screen name="hall" />
      {/* [BLE-NEARBY] SOS heard over Bluetooth, accept with no internet */}
      <Stack.Screen name="nearby" />
    </Stack>
    </>
  );
}