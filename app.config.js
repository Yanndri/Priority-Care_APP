// [APP-VERSION] Expo reads app.json first and passes it in here as `config`. This only adds the time of the
// build, so the app can show "Built Dec 24, 2026, 12:30 AM" (src/components/BuildStamp.jsx).
// Nothing to update by hand: every APK build runs this file again. All other settings stay in app.json.
module.exports = ({ config }) => ({
  ...config,
  extra: { ...config.extra, builtAt: new Date().toISOString() },
});
