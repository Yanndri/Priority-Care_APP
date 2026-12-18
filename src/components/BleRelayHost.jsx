// Runs the Bluetooth SOS relay (src/lib/bleRelay.js) while someone is signed in and the app is
// open. Android only; does nothing on iPhone, on the web and in Expo Go.
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useSession } from './SessionProvider';
import { bleSupported, startBle, stopBle } from '../lib/bleRelay';
import { refreshRoster } from '../lib/bleRescue';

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
    return () => { sub.remove(); stopBle(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  return null;
}
