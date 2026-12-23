// Runs the Bluetooth SOS relay (src/lib/bleRelay.js) while someone is signed in and the app is
// open. Android only; does nothing on iPhone, on the web and in Expo Go.
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useSession } from './SessionProvider';
import { bleState, bleSupported, startBle, stopBle, subscribeBle, watchBluetooth } from '../lib/bleRelay';
import { refreshRoster } from '../lib/bleRescue';
import { keepScreenOn } from '../lib/screenAwake';

export default function BleRelayHost() {
  const { profile } = useSession();
  const uid = profile?.uid || null;

  useEffect(() => {
    if (!bleSupported() || !uid) return undefined;
    // [BLE-ROSTER] Rescuers: keep the town's resident list fresh while there is internet, so names
    // and needs show on the Nearby SOS screen when the internet is gone.
    const refresh = () => { if (profile?.role === 'rescuer') refreshRoster(profile).catch(() => {}); };
    if (AppState.currentState === 'active') { startBle(profile); refresh(); }
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') { startBle(profile); refresh(); }
      else stopBle();
    });
    // [BLE-READY] Notice Bluetooth being switched on or off while the app is open.
    const watch = setInterval(watchBluetooth, 3000);
    return () => { sub.remove(); clearInterval(watch); stopBle(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  // [BLE-AWAKE] The screen stays on by itself while an SOS needs this phone's Bluetooth. When that is, is
  // decided in bleRelay.js (needsScreenOn). Checked on every change, and every 30 seconds for its time limits.
  useEffect(() => {
    if (!bleSupported() || !uid) return undefined;
    const check = (s) => keepScreenOn('bluetooth-sos', s.awake);
    const unsubscribe = subscribeBle(check);
    const timer = setInterval(() => check(bleState()), 30000);
    return () => { unsubscribe(); clearInterval(timer); keepScreenOn('bluetooth-sos', false); };
  }, [uid]);

  return null;
}
