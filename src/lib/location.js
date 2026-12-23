// Device position helpers. Every function returns null instead of throwing
// when permission is refused or no fix is available.
import * as Location from 'expo-location';
import { getDemoSpot } from './sharedLocation';

// Resolves to null after ms, so a missing GPS fix never blocks the caller (an SOS above all).
const withTimeout = (promise, ms) => Promise.race([
  promise.catch(() => null),
  new Promise((resolve) => setTimeout(() => resolve(null), ms)),
]);

// Never waits longer than timeoutMs for a fresh fix (default 10 s when precise, 8 s otherwise).
// Without a fresh fix it falls back to the phone's last known position (up to 30 min old),
// then to null, so the caller can use the registered home location instead.
// A demo location picked on the map (e.g. for a demo outside Cordova) wins over the phone's GPS
// until "Use phone GPS" is chosen again, so the SOS, nearest shelters and hazard reports all use it.
// [HOW] GPS: works with no internet. Waits at most 10 s, then uses the last known spot (up to 30 min old), then the registered home pin.
export async function getCurrentCoords({ precise = false, timeoutMs } = {}) {
  const demo = getDemoSpot();
  if (demo) return demo;
  try {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== 'granted') return null;
    if (!precise) {
      const last = await Location.getLastKnownPositionAsync({ maxAge: 5 * 60 * 1000 }).catch(() => null);
      if (last) return { lat: last.coords.latitude, lng: last.coords.longitude };
    }
    const fix = await withTimeout(
      Location.getCurrentPositionAsync({
        accuracy: precise ? Location.Accuracy.High : Location.Accuracy.Balanced,
      }),
      timeoutMs ?? (precise ? 10000 : 8000),
    );
    const pos = fix || (await Location.getLastKnownPositionAsync({ maxAge: 30 * 60 * 1000 }).catch(() => null));
    return pos ? { lat: pos.coords.latitude, lng: pos.coords.longitude } : null;
  } catch {
    return null;
  }
}

// Follows the phone while it moves. Calls onChange({ lat, lng }) every time it
// moves about 10 m (or every 5 s). Returns a function that stops watching.
export function watchCoords(onChange) {
  let sub = null;
  let stopped = false;
  (async () => {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted' || stopped) return;
      sub = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.High, distanceInterval: 10, timeInterval: 5000 },
        (pos) => onChange({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      );
      if (stopped) sub.remove();
    } catch {
      // No location: the map keeps the last known position.
    }
  })();
  return () => {
    stopped = true;
    if (sub) sub.remove();
  };
}

// One precise reading with its accuracy, for pinning the home. Returns
// { lat, lng, accuracy, fromCache } or { error: 'denied' | 'services_off' | 'no_fix', canAskAgain }.
export async function getLocationFix({ timeoutMs = 15000 } = {}) {
  try {
    const perm = await Location.requestForegroundPermissionsAsync();
    if (perm.status !== 'granted') return { error: 'denied', canAskAgain: perm.canAskAgain !== false };
    if (!(await Location.hasServicesEnabledAsync())) return { error: 'services_off' };
    const fresh = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Highest }).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    const pos = fresh || (await Location.getLastKnownPositionAsync({ maxAge: 2 * 60 * 1000 }).catch(() => null));
    if (!pos) return { error: 'no_fix' };
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracy: pos.coords.accuracy != null ? Math.round(pos.coords.accuracy) : null,
      fromCache: !fresh,
    };
  } catch {
    return { error: 'no_fix' };
  }
}

// Straight-line distance in meters; null when either point is missing.
// [HOW] Haversine formula: straight-line distance in meters between two GPS points on a round earth.
export function distanceMeters(a, b) {
  if (!a || !b || a.lat == null || a.lng == null || b.lat == null || b.lng == null) return null;
  const R = 6371e3;
  const p1 = (a.lat * Math.PI) / 180;
  const p2 = (b.lat * Math.PI) / 180;
  const dp = ((b.lat - a.lat) * Math.PI) / 180;
  const dl = ((b.lng - a.lng) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

export const formatDistance = (m) => (m == null ? '' : m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`);

// Compass direction from a to b, e.g. "north-east".
export function direction(a, b) {
  if (!a || !b || b.lat == null) return '';
  const rad = (d) => (d * Math.PI) / 180;
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(deg / 45) % 8];
}

// [BLE-DISTANCE] "📍 120 m north-east of you", for the Nearby SOS and Hall SOS screens. Worked out on
// this phone from two positions, its own GPS and the one inside the SOS, so it needs no internet.
// Under 20 m a phone's GPS can't tell the direction, so it only says "very near you".
// fromHome = the SOS had no GPS, so the place is the resident's home pin.
export function distanceText(me, place, fromHome = false) {
  const m = distanceMeters(me, place);
  if (m == null) return '';
  const where = m < 20 ? 'Very near you (under 20 m)' : `${formatDistance(m)} ${direction(me, place)} of you`;
  return `📍 ${where}${fromHome ? ' (home pin, no GPS in the SOS)' : ''}`;
}

// Occupancy color and label used by every shelter card.
export function shelterLoad(center) {
  const capacity = Number(center.capacity) || 0;
  const occupied = Number(center.occupied) || 0;
  const percent = capacity ? Math.min(100, Math.round((occupied / capacity) * 100)) : 0;
  if (percent >= 100) return { percent, label: 'FULL', color: '#DC2626' };
  if (percent >= 80) return { percent, label: 'NEAR CAPACITY', color: '#D97706' };
  return { percent, label: 'OPEN', color: '#16A34A' };
}
