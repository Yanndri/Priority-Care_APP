# Bluetooth rescuer: where the code is (Ctrl+F guide)

Built Dec 18, 2026 for the re-oral demo (Scenario 1: Bluetooth, no internet, no admin). The siren, the
distance and the screen that stays on were added Dec 22. All three work by themselves: nothing to press.
Every part of this feature has a tag in its code comments. Press **Ctrl+F** (or **Ctrl+Shift+F**
in VS Code to search the whole folder) and type the tag.

| Tag | What it is | Main files |
|---|---|---|
| `[BLE-WIRE]` | What each Bluetooth message looks like, byte by byte | app `src/lib/bleRelay.js` (top) |
| `[BLE-INFO]` | Resident's short info sent with the SOS: name ("Jose D."), household size, needs | app `src/lib/bleRelay.js`, `src/app/(resident)/index.jsx` |
| `[BLE-RELAY]` | A phone catches a message and passes it on, at most 3 phones in a chain | app `src/lib/bleRelay.js` |
| `[BLE-NEARBY]` | Rescuer's "Nearby SOS" screen: every SOS the phone heard | app `src/app/(rescuer)/nearby.jsx`, `src/app/(rescuer)/index.jsx` |
| `[BLE-ROSTER]` | Town resident list saved on the rescuer phone, so names and needs show offline | app `src/lib/bleRescue.js`, `src/components/BleRelayHost.jsx`, `src/components/SessionProvider.jsx`; database `get_ble_rescuer_roster` |
| `[BLE-QUEUE]` | Order of the list: most urgent (VPI) first, then who sent first | app `src/lib/bleRescue.js` (`buildQueue`) |
| `[BLE-ACCEPT]` | Rescuer accepts; one SOS at a time; first to tap Accept wins | app `src/lib/bleRelay.js` (`acceptBleSos`, `winnerOf`, `checkLostJob`) |
| `[BLE-STATUS]` | Accepted / on scene / rescued / gave back, going back to the resident's phone | app `src/lib/bleRelay.js`, `src/app/(resident)/index.jsx` |
| `[BLE-CANCEL]` | Resident cancels over Bluetooth; nearby phones drop the SOS | app `src/lib/bleRelay.js`, `src/app/(resident)/index.jsx`; hall laptop `wifi-hub/server.mjs` (`/api/ble-cancel`); database `relay_ble_cancel` |
| `[BLE-UPLOAD]` | Offline work becomes a real ticket on the website when a phone has internet | app `src/lib/bleRelay.js` (`deliverAll`); database `ble_rescuer_sync` |
| `[BLE-RING]` | An SOS heard over Bluetooth rings the rescuer's siren and red screen, once per SOS | app `src/components/SosAlarm.jsx`, `src/lib/bleRescue.js` (`rowsToRing`, `bleTwin`) |
| `[BLE-DISTANCE]` | "120 m north-east of you", worked out on the phone from two GPS positions | app `src/lib/location.js` (`distanceText`), `src/app/(rescuer)/nearby.jsx` |
| `[BLE-AWAKE]` | The screen stays on by itself, because Bluetooth stops when it turns off | app `src/lib/bleRelay.js` (`needsScreenOn`), `src/components/BleRelayHost.jsx`, `src/lib/screenAwake.js` |
| `[BLE-READY]` | "🟢 Bluetooth ready" under the name on both Home screens. Orange when Bluetooth or Location is off. The app checks every 3 seconds that it is really listening and starts again by itself | app `src/components/BleStatusLine.jsx`, `src/lib/bleRelay.js` (`watchBluetooth`, `checkListening`), `src/components/BleRelayHost.jsx` |
| `[APP-VERSION]` | "Built Dec 24, 2026, 12:30 AM" on login and in Profile: same time = same APK | app `app.config.js`, `src/components/BuildStamp.jsx` |
| `[BLE-FAST]` | Small savings: new messages go out first, repeats are skipped, one hall search per round | app `src/lib/bleRelay.js` |

Not Bluetooth: `[CONSENT]` is the "I agree" box on the last step of registration (`src/app/(auth)/register.jsx`).

Not Bluetooth, but used right after it: `[CENTER-FULL]` ("full, go next" with no internet) is in the website
repo's `wifi-hub/server.mjs` (`centersNow`, `nearestCenter`) and in the app's `src/app/(rescuer)/hall.jsx`.

Database code: website repo `supabase/migrations/20261218_03_ble_rescuer.sql` and `20261223_01_ble_late_upload.sql`
(a rescue that uploads late never closes a newer SOS of the same resident).

## How it works (for the panel)

1. **Resident presses SOS with no internet and no hall WiFi.** The phone broadcasts 3 Bluetooth
   messages in turns: the SOS (who + where + type + headcount), and the short info (first name and
   last initial, household size, needs). They are scrambled with AES so scanner apps can't read them.
   The screen stays on by itself until the resident is rescued or cancels.
2. **Nearby phones pass it on** (up to 3 phones). Each one also sends a tiny "heard" back, so the
   resident sees "Heard by 2 nearby phones".
3. **A rescuer phone hears it, rings its siren** and lists it on **Nearby SOS**, with how far and which
   way ("120 m north-east of you"). If the resident is on the town list saved on the rescuer phone, it
   shows the full name, household members, landmark and phone numbers. If not, it shows the short info
   from the resident's phone.
4. **Queue:** the most urgent household (highest VPI) is on top; same urgency, whoever sent first.
5. **Accept:** the rescuer taps Accept. Only one SOS at a time; the rest wait. If two rescuers
   accept the same SOS, the one who tapped first keeps it, and the other phone says
   "Jerome accepted first". (Same second: the smaller account id wins, so all phones agree.)
6. **The resident sees it:** "Rescuer Jerome accepted at 3:05 PM and is coming", then
   "is with you", then "marked you rescued". This travels back over Bluetooth, through the same
   phones. Rescued ends the SOS: no phone passes it on any more, and the resident's SEND SOS button
   is back by itself.
7. **Cancel:** if the resident cancels, the cancel is repeated over Bluetooth for 30 minutes and
   passed on by up to 3 phones. Phones drop the SOS, the rescuer sees "Cancelled: reason". If a
   rescuer had already accepted, the resident is asked "A rescuer is coming. Cancel anyway?" first.
8. **When internet comes back:** the rescuer's steps become a real dispatch ticket with the real
   times and the note "Handled over Bluetooth". If the website was already handling the SOS,
   the website wins and the steps are only added to the ticket's History. A cancel closes the SOS
   on the website, and a copy of a cancelled SOS that arrives later is never created.

## Limits (say these honestly)

- Android only, and PriorityCare must be open on every phone in the chain. The screen stays on by itself on
  the resident's phone and on a rescuer's phone (Nearby SOS open, or an SOS accepted). A phone that only
  passes an SOS on keeps its normal screen timeout.
- The distance is a straight line between two GPS positions, so walls and rivers don't count, and it can be
  off by some metres. If the SOS had no GPS, it is the resident's home pin and the screen says so.
- Bluetooth reaches about 10 to 30 metres per phone; 3 phones in a chain at most.
- The scrambling key is in every copy of the app: it hides the SOS from strangers, it is not
  strong security.
- This is why the main offline method is the barangay hall router; Bluetooth is the last resort.

## Testing with 3 phones (needs a new APK, Bluetooth is native code)

1. Phone 1 resident, Phone 2 resident (carrier), Phone 3 rescuer (rescuer1.sanroque). Rescuer
   opens the app once **with internet** so the town list is saved (Nearby SOS says
   "Saved resident list: Cebu City, 14 residents").
2. Turn off mobile data and WiFi on all 3. Keep the app open.
3. Phone 1: SOS. Phone 3: the siren rings and the screen turns red. Tap **Open Nearby SOS** (or
   **📡 Nearby** on the home screen): the SOS shows with the name, distance and direction.
4. Phone 3: Accept. Phone 1 shows "Rescuer Jerome accepted".
5. Phone 3: On scene, then Rescued. Phone 1 follows, then shows **LAST SOS** and the SEND SOS button again.
6. Turn internet back on for Phone 3: the ticket appears on the website, note "Handled over Bluetooth",
   and the siren does not ring a second time for the same SOS.
7. Screen: leave Phone 1 alone for longer than its screen timeout during step 3. It must stay on. Check this
   with the APK, because in Expo development mode the screen always stays on.
