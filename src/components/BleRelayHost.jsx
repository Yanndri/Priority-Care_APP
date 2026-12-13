// Runs the Bluetooth SOS relay (src/lib/bleRelay.js) while someone is signed in and the app is
// open. Android only; does nothing on iPhone, on the web and in Expo Go.
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useSession } from './SessionProvider';
import { bleSupported, startBle, stopBle } from '../lib/bleRelay';

export default function BleRelayHost() {
  const { profile } = useSession();
  const uid = profile?.uid || null;

  useEffect(() => {
    if (!bleSupported() || !uid) return undefined;
    if (AppState.currentState === 'active') startBle(profile);
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') startBle(profile);
      else stopBle();
    });
    return () => { sub.remove(); stopBle(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  return null;
}
