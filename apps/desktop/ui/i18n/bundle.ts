/**
 * Shared type utilities for domain-owned bilingual locale bundles.
 * Enforces compile-time key-tree parity between zh-CN and en-US without importing i18next.
 */

/** Recursive structural type mirroring a locale section tree with string leaf values. */
export type LocaleShape<T> = {
  readonly [K in keyof T]: T[K] extends string ? string : LocaleShape<T[K]>;
};

/** Paired zh-CN and en-US locale resource bundle owned by a single UI domain. */
export interface LocaleBundle<T extends Record<string, unknown>> {
  readonly "zh-CN": T;
  readonly "en-US": LocaleShape<T>;
}

// Defines a paired bilingual locale bundle with compile-time structural parity across locales.
export function defineLocaleBundle<const T extends Record<string, unknown>>(
  bundle: LocaleBundle<T>,
): LocaleBundle<T> {
  return bundle;
}
