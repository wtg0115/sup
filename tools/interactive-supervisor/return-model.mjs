import { memoryStale } from './usage-memory.mjs';
const window = (w, minutes) => w?.window_minutes === minutes && Number.isFinite(w.resets_at)
  && Number.isFinite(w.used_percent) && w.used_percent >= 0 && w.used_percent <= 100;
// The test clock is allocated once, after the first successful usage departure.
export function departureReturnTest(clock,left,minutes,now) {
  if(clock||!left||!Number.isFinite(minutes)||minutes<=0||!Number.isFinite(now+minutes*60000))return clock??null;
  return {left_at:left.at,at:now+minutes*60000};
}
export const returnTestAt = (clock,left) => clock&&left&&clock.left_at===left.at?clock.at:null;
export const leftWindowReset = (left, returnAt) => Number.isFinite(returnAt) && Number.isFinite(left?.at) && left.at < returnAt
  ? returnAt : left?.until;
// Pure readiness. A reset invalidates the old percentage; it does not establish a new zero reading.
export function returnDecision({ reading, now, returnAt = null, mode = 'reset-short', leftWindows = null }) {
  const wait = (reason, detail) => ({ ready: false, reason, detail });
  if (!Number.isFinite(now)) return wait('wait-short', 'clock');
  if (leftWindows) {
    const until = leftWindowReset(leftWindows, returnAt);
    if (!Number.isFinite(until) || now < until) return wait('wait-short', 'left-window');
  }
  if (!reading) return wait('wait-short', 'missing');
  if (memoryStale(reading, now)) return wait('wait-short', 'stale');
  if(mode==='available') {
    if(!window(reading.long,10080))return wait('wait-long','missing');
    if(reading.long.resets_at*1000>now&&reading.long.used_percent>=98)return wait('wait-long','threshold');
    if(reading.short!=null&&(!window(reading.short,300)||reading.short.resets_at*1000>now&&reading.short.used_percent>=95))return wait('wait-short','threshold');
    if(Number.isFinite(returnAt)&&now<returnAt)return wait('wait-short','not-reset');
    return {ready:true,reason:'ready'};
  }
  const test = Number.isFinite(returnAt);
  if (!test && !window(reading.short, 300)) return wait('wait-short', 'missing');
  if (now < (test ? returnAt : reading.short.resets_at * 1000)) return wait('wait-short', 'not-reset');
  if (!window(reading.long, 10080)) return wait('wait-long', 'missing');
  if (reading.long.resets_at * 1000 <= now) return wait('wait-long', 'expired');
  if (reading.long.used_percent >= 98) return wait('wait-long', 'threshold');
  return { ready: true, reason: 'ready' };
}
