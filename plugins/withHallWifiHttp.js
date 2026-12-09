// Lets the app talk to the barangay hall WiFi hub (a laptop on the hall's WiFi) over plain
// http://, which Android blocks in release builds unless the app allows it. The hub has no
// internet and no certificate, so it cannot use https. Keeps the setting when the android
// folder is made again by `npx expo prebuild`.
const { withAndroidManifest } = require('expo/config-plugins');

module.exports = function withHallWifiHttp(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    if (app) app.$['android:usesCleartextTraffic'] = 'true';
    return cfg;
  });
};
