# Bluetooth rescuer: where the code is (Ctrl+F guide)

Built Dec 18, 2026 for the re-oral demo (Scenario 1: Bluetooth, no internet, no admin).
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
| `[BLE-UPLOAD]` | Offline work becomes a real ticket on the website when a phone has internet | app `src/lib/bleRelay.js` (`uploadJobs`); database `ble_rescuer_sync` |

Database code: website repo `supabase/migrations/20261218_03_ble_rescuer.sql`.

## How it works (for the panel)

1. **Resident presses SOS with no internet and no hall WiFi.** The phone broadcasts 3 Bluetooth
   messages in turns: the SOS (who + where + type + headcount), and the short info (first name and
   last initial, household size, needs). They are scrambled with AES so scanner apps can't read them.
2. **Nearby phones pass it on** (up to 3 phones). Each one also sends a tiny "heard" back, so the
   resident sees "Heard by 2 nearby phones".
3. **A rescuer phone hears it** and lists it on **Nearby SOS**. If the resident is on the town
   list saved on the rescuer phone, it shows the full name, household members, landmark and
   phone numbers. If not, it shows the short info from the resident's phone.
4. **Queue:** the most urgent household (highest VPI) is on top; same urgency, whoever sent first.
5. **Accept:** the rescuer taps Accept. Only one SOS at a time; the rest wait. If two rescuers
   accept the same SOS, the one who tapped first keeps it, and the other phone says
   "Jerome accepted first". (Same second: the smaller account id wins, so all phones agree.)
6. **The resident sees it:** "Rescuer Jerome accepted at 3:05 PM and is coming", then
   "is with you", then "marked you rescued". This travels back over Bluetooth, through the same
   phones.
7. **Cancel:** if the resident cancels, the cancel is repeated over Bluetooth for 30 minutes and
   passed on by up to 3 phones. Phones drop the SOS, the rescuer sees "Cancelled: reason". If a
   rescuer had already accepted, the resident is asked "A rescuer is coming. Cancel anyway?" first.
8. **When internet comes back:** the rescuer's steps become a real dispatch ticket with the real
   times and the note "Handled over Bluetooth". If the website was already handling the SOS,
   the website wins and the steps are only added to the ticket's History. A cancel closes the SOS
   on the website, and a copy of a cancelled SOS that arrives later is never created.

## Limits (say these honestly)

- Android only, and PriorityCare must be open on every phone in the chain.
- Bluetooth reaches about 10 to 30 metres per phone; 3 phones in a chain at most.
- The scrambling key is in every copy of the app: it hides the SOS from strangers, it is not
  strong security.
- This is why the main offline method is the barangay hall router; Bluetooth is the last resort.

## Testing with 3 phones (needs a new APK, Bluetooth is native code)

1. Phone 1 resident, Phone 2 resident (carrier), Phone 3 rescuer (rescuer1.sanroque). Rescuer
   opens the app once **with internet** so the town list is saved (Nearby SOS says
   "Saved resident list: Cebu City, 14 residents").
2. Turn off mobile data and WiFi on all 3. Keep the app open.
3. Phone 1: SOS. Phone 3: tap **📡 Nearby** on the home screen, the SOS shows with the name.
4. Phone 3: Accept. Phone 1 shows "Rescuer Jerome accepted".
5. Phone 3: On scene, then Rescued. Phone 1 follows.
6. Turn internet back on for Phone 3: the ticket appears on the website, note "Handled over Bluetooth".
