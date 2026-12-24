/**
 * Shared reduced-motion media query reader and live change subscription helper.
 */

const REDUCED_MOTION_MEDIA_QUERY = "(prefers-reduced-motion: reduce)";

// Returns whether the active environment requests reduced motion.
export function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches;
}

// Subscribes to live changes in the `(prefers-reduced-motion: reduce)` media query.
export function subscribeReducedMotion(
  listener: (reduced: boolean) => void,
): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return () => {};
  }
  const query = window.matchMedia(REDUCED_MOTION_MEDIA_QUERY);
  if (typeof query.addEventListener !== "function") {
    return () => {};
  }
  const handleChange = (event: MediaQueryListEvent) => {
    listener(event.matches);
  };
  query.addEventListener("change", handleChange);
  return () => {
    query.removeEventListener("change", handleChange);
  };
}
