/**
 * Public facade for shared visibility- and host-wake-aware wall-clock hooks.
 */

export {
  createRelativeTimeClock,
  notifyHostWake,
  useCountdownNow,
  useRelativeTimeNow,
} from "./wallClock";
