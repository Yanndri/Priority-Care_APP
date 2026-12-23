// The resident's own SOS, shared by every screen that is open.
//
// Going to the map and back opens the home screen a second time while the first one is still there
// underneath. Each used to keep its own copy of the SOS, so an old one could come back and be the one
// that got canceled. Now there is one copy per account, and every home screen shows and changes that one.
import { useCallback, useSyncExternalStore } from 'react';

const byUser = {}; // account id -> its SOS (or null)
const screens = new Set();
const watch = (redraw) => { screens.add(redraw); return () => screens.delete(redraw); };

// [HOW] One SOS for all screens: works like useState, but every open home screen sees the same SOS.
export function useMySos(uid) {
  const sos = useSyncExternalStore(watch, () => (uid && byUser[uid]) || null);
  const setSos = useCallback((next) => {
    if (!uid) return;
    const now = byUser[uid] || null;
    const value = typeof next === 'function' ? next(now) : next;
    if (value === now) return;
    byUser[uid] = value;
    screens.forEach((redraw) => redraw());
  }, [uid]);
  return [sos, setSos];
}

// The hall laptop says the rescue is finished (the hall pressed Rescued, or a team marked them
// rescued or brought them to a center).
export const hallSaysDone = (data) =>
  data?.hall?.status === 'rescued' || ['rescued', 'brought'].includes(data?.team?.status);

const SIX_HOURS = 6 * 3600e3;
const JUST_NOW = 2 * 60e3;

// Which SOS to show once the website answers: the website's (web), or the one on this phone (cur) that
// went to the hall or out over Bluetooth and is not on the website yet.
export function sosAfterWebsite(cur, web) {
  if (!cur?.via_hub || !['active', 'resolved'].includes(cur.status)) return web;
  if (Date.now() - new Date(cur.created_at).getTime() > SIX_HOURS) return web;
  if (web && new Date(web.created_at) >= new Date(cur.created_at)) {
    // It was just uploaded, and the steps of its finished rescue follow a moment later: do not show it as active again.
    const justNow = Math.abs(Date.now() - new Date(web.created_at).getTime()) < JUST_NOW;
    return cur.status === 'resolved' && web.status === 'active' && justNow ? cur : web;
  }
  if (web?.status === 'active' || (cur.hub_status ?? 'queued') !== 'queued') return web;
  return cur;
}
