// Rescuer phones connect to the barangay hall laptop by themselves, with no internet (Dec 24, 2026).
//
// [HALL-CODE] Every rescuer account has a secret hall code (database: rescuer_hall_codes). The phone gets it from
// the website while the rescuer is signed in, and the hall laptop gets it with its offline copy. On the hall WiFi
// the laptop asks a random question, and the phone answers it with the code. The code itself is never sent over
// the WiFi, and it can't be used to sign in.
// If the laptop can't check the phone (no code yet, or staff removed this phone), the old way still works:
// Profile > Connect to hall, and the hall staff press Allow.
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import BleRelay from '../../modules/ble-relay';
import { supabase } from './supabase';
import { connectRescuerToHub, forgetRescuerHub, getRescuerHubStatus } from './localHub';

const CODE_KEY = 'pc.hallCode.v1'; // { uid, code }
const OFF_KEY = 'pc.hallCode.off.v1'; // the rescuer who tapped Disconnect: stay off until they tap Connect to hall
const ASK_AGAIN_MS = 30000;
const REFUSED_WAIT_MS = 5 * 60000;
const deviceName = () => Constants.deviceName || 'Rescuer phone';

let asked = { uid: null, at: 0, got: false };

// The saved code. Asks the website for it once every time the app is opened (and again while there is none).
async function hallCode(uid) {
  let saved = null;
  try { saved = JSON.parse((await AsyncStorage.getItem(CODE_KEY)) || 'null'); } catch { /* ask again below */ }
  if (saved?.uid !== uid) saved = null;
  const mine = asked.uid === uid;
  if (!(mine && asked.got) && !(mine && Date.now() - asked.at < ASK_AGAIN_MS)) {
    asked = { uid, at: Date.now(), got: false };
    const ask = Promise.resolve(supabase.rpc('my_hall_code')).then(async ({ data }) => {
      if (!/^[0-9a-f]{32}$/.test(String(data || '')) || asked.uid !== uid) return null;
      asked.got = true;
      await AsyncStorage.setItem(CODE_KEY, JSON.stringify({ uid, code: data }));
      return data;
    }).catch(() => null); // no internet: use the saved one
    if (!saved) return Promise.race([ask, new Promise((done) => { setTimeout(() => done(null), 4000); })]);
  }
  return saved?.code || null;
}

// The answer to the laptop's question: the question scrambled with the code (AES-128). Android app only.
const answerWith = (code) => (question) => {
  try { return BleRelay && /^[0-9a-f]{32}$/.test(question) ? BleRelay.aesCtr(code, question, '0'.repeat(32)) : null; } catch { return null; }
};

let working = null; // the home screen, the Hall SOS list and the siren all ask: connect once
let refused = { uid: null, at: 0 };

// [HOW] Rescuers connect to the hall by themselves (no Allow button): the laptop asks a random question that only this rescuer's secret code can answer. Works with no internet.
// What the hall says about this phone, connecting it first when it can. Same answer as getRescuerHubStatus.
export async function hallStatus(profile) {
  const now = await getRescuerHubStatus(profile);
  if (now.status !== 'none' && now.status !== 'expired') return now;
  if (profile?.role !== 'rescuer') return now;
  if (working) return working;
  working = (async () => {
    if ((await AsyncStorage.getItem(OFF_KEY).catch(() => null)) === profile.uid) return { ...now, off: true };
    if (refused.uid === profile.uid && Date.now() - refused.at < REFUSED_WAIT_MS) return now;
    const code = await hallCode(profile.uid);
    if (!code) return now;
    try {
      return await connectRescuerToHub({ profile, device: deviceName(), answerWith: answerWith(code), auto: true });
    } catch (e) {
      if (/must press Allow|rescuer list/i.test(e.message)) refused = { uid: profile.uid, at: Date.now() };
      return now; // not on the hall WiFi, or the laptop can't check this phone by itself
    }
  })();
  try { return await working; } finally { working = null; }
}

// The Connect to hall button. Connects at once when the laptop can check the phone, else waits for Allow.
export async function connectToHall(profile) {
  await AsyncStorage.removeItem(OFF_KEY).catch(() => {});
  refused = { uid: null, at: 0 };
  const code = await hallCode(profile?.uid);
  return connectRescuerToHub({ profile, device: deviceName(), answerWith: code ? answerWith(code) : null });
}

// The Disconnect button: this phone stays off the hall's list until Connect to hall is tapped again.
export async function disconnectFromHall(profile) {
  if (profile?.uid) await AsyncStorage.setItem(OFF_KEY, profile.uid).catch(() => {});
  await forgetRescuerHub();
}

// Sign-out: the code leaves the phone (SessionProvider).
export async function wipeHallCode() {
  asked = { uid: null, at: 0, got: false };
  await AsyncStorage.removeItem(CODE_KEY).catch(() => {});
}
