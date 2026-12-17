/**
 * Narrow facade for the new-thread home view.
 */
export { HomeView } from "./HomeView";
export {
  computeAdaptiveGreetingFontSize,
  GREETING_MAX_FONT_PX,
  GREETING_MIN_FONT_PX,
  greetingKeyForHour,
  type HomeGreetingKey,
  msUntilNextGreetingBoundary,
} from "./useAdaptiveGreeting";
