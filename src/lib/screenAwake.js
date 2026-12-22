// [BLE-AWAKE] Keeps the screen on while something needs it. Android turns the screen off after a minute
// or so, and the app's Bluetooth stops with it. Used by an open Bluetooth SOS
// (src/components/BleRelayHost.jsx) and by the Nearby SOS screen. Each has its own name here, and the
// phone's normal screen timeout comes back when none of them needs it any more.
//
// expo-keep-awake is part of the expo package itself (like expo-file-system in this app), so there is
// nothing to install.
// eslint-disable-next-line import/no-unresolved
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';

const awakeFor = new Set();

export function keepScreenOn(name, on) {
  if (Boolean(on) === awakeFor.has(name)) return;
  if (on) awakeFor.add(name); else awakeFor.delete(name);
  // Only fails when the app is closing (there is no screen left to keep on).
  (on ? activateKeepAwakeAsync(name) : deactivateKeepAwake(name)).catch(() => { awakeFor.delete(name); });
}
