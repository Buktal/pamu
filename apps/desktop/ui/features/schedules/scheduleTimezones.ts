/**
 * Bounded IANA timezone catalog, localized `UTC±HH:MM · Name` formatting, offset/IANA/city
 * search matching, and keyboard-navigable picker state for scheduled tasks.
 */

import { LRUCache } from "lru-cache";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useComboboxKeyboard,
  useSearchableComboboxAria,
} from "@/components/searchable-combobox";

export const SYSTEM_TIMEZONE_OPTION = "__local__";
export const MAX_CACHED_TIMEZONE_CATALOGS = 4;

const HOUR_BUCKET_MS = 3_600_000;
const MINUTE_MS = 60_000;

const LEGACY_IANA_CANONICAL_MAP: Readonly<Record<string, string>> = {
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Europe/Kiev": "Europe/Kyiv",
  "America/Godthab": "America/Nuuk",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

const PREFERRED_PRIMARY_ZONES = [
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Bangkok",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Moscow",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Sao_Paulo",
  "Australia/Sydney",
  "Pacific/Auckland",
] as const;

const PREFERRED_ZONE_RANK = new Map<string, number>(
  PREFERRED_PRIMARY_ZONES.map((zone, index) => [zone, index]),
);

const EXTRA_CITY_KEYWORDS: Readonly<Record<string, string>> = {
  "Asia/Shanghai": "beijing shenzhen guangzhou hangzhou chengdu 北京 上海 深圳",
  "Asia/Tokyo": "osaka kyoto 东京 大阪",
  "Asia/Seoul": "首尔",
  "Asia/Singapore": "新加坡",
  "Asia/Kolkata": "mumbai delhi bangalore 孟买 新德里",
  "Europe/London": "uk britain 伦敦",
  "Europe/Berlin": "frankfurt munich 柏林 法兰克福",
  "Europe/Paris": "巴黎",
  "America/New_York": "nyc boston miami washington 纽约 波士顿",
  "America/Chicago": "dallas houston austin 芝加哥",
  "America/Los_Angeles":
    "sf san francisco seattle silicon valley 洛杉矶 旧金山 西雅图",
  "Australia/Sydney": "melbourne 悉尼 墨尔本",
};

export interface TimezoneGroupEntry {
  offsetMinutes: number;
  utcLabel: string;
  genericName: string;
  displayLabel: string;
  primaryZone: string;
  zones: readonly string[];
  searchText: string;
}

export interface TimezonePickerOption {
  value: string;
  label: string;
  title: string;
  searchText: string;
  pinned: boolean;
}

export interface TimezoneCatalogResolver {
  getCatalog: (locale: string, nowMs: number) => readonly TimezoneGroupEntry[];
  size: () => number;
}

// Formats signed offset minutes into canonical `UTC+HH:MM` / `UTC-HH:MM` display text.
export function formatUtcOffsetMinutes(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `UTC${sign}${hh}:${mm}`;
}

// Formats an epoch timestamp into `YYYY-MM-DD` date and `HH:mm` clock strings in `timezone` (or host local time).
export function formatDateAndTimeInputs(
  epochMs: number,
  timezone: string | null = null,
): {
  date: string;
  time: string;
} {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(epochMs);
      let year = "";
      let month = "";
      let day = "";
      let hour = "00";
      let minute = "00";
      for (const part of parts) {
        if (part.type === "year") year = part.value;
        else if (part.type === "month") month = part.value;
        else if (part.type === "day") day = part.value;
        else if (part.type === "hour") hour = pad2(Number(part.value) % 24);
        else if (part.type === "minute") minute = part.value;
      }
      if (year && month && day) {
        return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
      }
    } catch {
      // Fall back to local formatting if an invalid legacy timezone string was stored.
    }
  }
  const d = new Date(epochMs);
  return {
    date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
  };
}

// Reads civil wall-clock epoch milliseconds rendered at `instantMs` inside an explicit IANA timezone.
function readTimezoneWallUtcMs(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instantMs);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

// Converts a `YYYY-MM-DD` date and `HH:mm` clock in the chosen IANA (or local) timezone to UTC epoch ms.
export function resolveOnceEpochMs(
  dateStr: string,
  timeStr: string,
  timezone: string | null,
): number {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const timeMatch = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(timeStr.trim());
  if (!dateMatch || !timeMatch) return Number.NaN;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59
  ) {
    return Number.NaN;
  }
  const probeUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  if (
    probeUtc.getUTCFullYear() !== year ||
    probeUtc.getUTCMonth() !== month - 1 ||
    probeUtc.getUTCDate() !== day
  ) {
    return Number.NaN;
  }
  if (!timezone) {
    return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
  }
  try {
    const targetWallUtc = probeUtc.getTime();
    const offset1 =
      readTimezoneWallUtcMs(targetWallUtc, timezone) - targetWallUtc;
    const candidate1 = targetWallUtc - offset1;
    const wall1 = readTimezoneWallUtcMs(candidate1, timezone);
    if (wall1 === targetWallUtc) return candidate1;
    const offset2 = wall1 - candidate1;
    const candidate2 = targetWallUtc - offset2;
    if (readTimezoneWallUtcMs(candidate2, timezone) === targetWallUtc) {
      return candidate2;
    }
    return candidate1;
  } catch {
    return Number.NaN;
  }
}

// Resolves the host's active IANA timezone identifier, falling back to `UTC`.
export function resolveSystemIanaTimezone(): string {
  const raw = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return raw && raw.trim().length > 0 ? raw.trim() : "UTC";
}

// Evaluates `(offsetMinutes, genericName)` for one IANA timezone at `nowMs` in a single `Intl` pass.
function readTimezoneDescriptor(
  timeZone: string,
  locale: string,
  nowMs: number,
): { offsetMinutes: number; genericName: string } | null {
  try {
    const minuteUtc = Math.round(nowMs / MINUTE_MS) * MINUTE_MS;
    const parts = new Intl.DateTimeFormat(locale, {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longGeneric",
    }).formatToParts(minuteUtc);
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let minute = 0;
    let genericName = "";
    for (const part of parts) {
      if (part.type === "year") year = Number(part.value);
      else if (part.type === "month") month = Number(part.value);
      else if (part.type === "day") day = Number(part.value);
      else if (part.type === "hour") hour = Number(part.value) % 24;
      else if (part.type === "minute") minute = Number(part.value);
      else if (part.type === "timeZoneName") genericName = part.value.trim();
    }
    const wallUtc = Date.UTC(year, month - 1, day, hour, minute);
    const offsetMinutes = Math.round((wallUtc - minuteUtc) / MINUTE_MS);
    return { offsetMinutes, genericName };
  } catch {
    return null;
  }
}

// Chooses the better canonical representative between two IANA IDs sharing a timezone group.
function pickPreferredZone(current: string, candidate: string): string {
  const rankA = PREFERRED_ZONE_RANK.get(current) ?? Number.MAX_SAFE_INTEGER;
  const rankB = PREFERRED_ZONE_RANK.get(candidate) ?? Number.MAX_SAFE_INTEGER;
  if (rankB < rankA) return candidate;
  return current;
}

// Builds lowercase searchable keywords covering UTC offsets, localized names, IANA IDs, and city names.
function buildGroupSearchText(
  utcLabel: string,
  genericName: string,
  zones: readonly string[],
): string {
  const zoneTokens = zones.map((zone) => {
    const extra = EXTRA_CITY_KEYWORDS[zone] ?? "";
    return `${zone} ${zone.replaceAll("/", " ").replaceAll("_", " ")} ${extra}`;
  });
  return `${utcLabel} ${utcLabel.replace("UTC", "GMT")} ${genericName} ${zoneTokens.join(" ")}`
    .toLowerCase()
    .trim();
}

// Computes the deduplicated, offset-sorted IANA timezone catalog for one `(locale, hourBucket)`.
function computeTimezoneCatalog(
  locale: string,
  nowMs: number,
): readonly TimezoneGroupEntry[] {
  const rawZones = Intl.supportedValuesOf("timeZone");
  const groups = new Map<
    string,
    {
      offsetMinutes: number;
      genericName: string;
      primaryZone: string;
      zones: string[];
    }
  >();

  for (const rawZone of rawZones) {
    if (rawZone.startsWith("Etc/") || rawZone === "UTC") continue;
    const canonical = LEGACY_IANA_CANONICAL_MAP[rawZone] ?? rawZone;
    const desc = readTimezoneDescriptor(canonical, locale, nowMs);
    if (!desc?.genericName || /^GMT[+-]?/i.test(desc.genericName)) {
      continue;
    }
    const key = `${desc.offsetMinutes}|${desc.genericName}`;
    const existing = groups.get(key);
    if (existing) {
      if (!existing.zones.includes(canonical)) existing.zones.push(canonical);
      if (rawZone !== canonical && !existing.zones.includes(rawZone)) {
        existing.zones.push(rawZone);
      }
      existing.primaryZone = pickPreferredZone(existing.primaryZone, canonical);
    } else {
      const memberZones =
        rawZone === canonical ? [canonical] : [canonical, rawZone];
      groups.set(key, {
        offsetMinutes: desc.offsetMinutes,
        genericName: desc.genericName,
        primaryZone: canonical,
        zones: memberZones,
      });
    }
  }

  return [...groups.values()]
    .sort(
      (a, b) =>
        a.offsetMinutes - b.offsetMinutes ||
        a.genericName.localeCompare(b.genericName, locale),
    )
    .map((group) => {
      const utcLabel = formatUtcOffsetMinutes(group.offsetMinutes);
      return {
        offsetMinutes: group.offsetMinutes,
        utcLabel,
        genericName: group.genericName,
        displayLabel: `${utcLabel} · ${group.genericName}`,
        primaryZone: group.primaryZone,
        zones: group.zones,
        searchText: buildGroupSearchText(
          utcLabel,
          group.genericName,
          group.zones,
        ),
      };
    });
}

// Creates a bounded LRU timezone catalog resolver capped at `maxCachedCatalogs` entries.
export function createTimezoneCatalogResolver(
  maxCachedCatalogs = MAX_CACHED_TIMEZONE_CATALOGS,
): TimezoneCatalogResolver {
  const cache = new LRUCache<string, readonly TimezoneGroupEntry[]>({
    max: maxCachedCatalogs,
  });
  return {
    getCatalog: (locale, nowMs) => {
      const hourBucket = Math.floor(nowMs / HOUR_BUCKET_MS);
      const cacheKey = `${locale}|${hourBucket}`;
      const hit = cache.get(cacheKey);
      if (hit) return hit;
      const computed = computeTimezoneCatalog(locale, nowMs);
      cache.set(cacheKey, computed);
      return computed;
    },
    size: () => cache.size,
  };
}

const defaultCatalogResolver = createTimezoneCatalogResolver();

// Formats a single closed-trigger display label without materializing the full IANA catalog.
export function formatTimezoneTriggerLabel(params: {
  timezone: string | null;
  locale: string;
  formatSystem: (baseLabel: string) => string;
  nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  if (params.timezone === null) {
    const sysZone = resolveSystemIanaTimezone();
    if (sysZone === "UTC") return params.formatSystem("UTC+00:00");
    const desc = readTimezoneDescriptor(sysZone, params.locale, nowMs);
    if (!desc) return params.formatSystem(sysZone);
    const utc = formatUtcOffsetMinutes(desc.offsetMinutes);
    const base =
      !desc.genericName || /^GMT[+-]?/i.test(desc.genericName)
        ? `${utc} · ${sysZone}`
        : `${utc} · ${desc.genericName}`;
    return params.formatSystem(base);
  }
  if (params.timezone === "UTC") return "UTC+00:00";
  const desc = readTimezoneDescriptor(params.timezone, params.locale, nowMs);
  if (!desc) return params.timezone;
  const utc = formatUtcOffsetMinutes(desc.offsetMinutes);
  if (!desc.genericName || /^GMT[+-]?/i.test(desc.genericName)) {
    return `${utc} · ${params.timezone}`;
  }
  return `${utc} · ${desc.genericName}`;
}

// Builds pinned (`System`, `UTC+00:00`) and offset-sorted IANA options, preserving any custom `currentTimezone`.
export function buildTimezonePickerOptions(params: {
  currentTimezone: string | null;
  locale: string;
  formatSystem: (baseLabel: string) => string;
  nowMs?: number;
  resolver?: TimezoneCatalogResolver;
}): {
  pinned: readonly TimezonePickerOption[];
  zones: readonly TimezonePickerOption[];
} {
  const nowMs = params.nowMs ?? Date.now();
  const resolver = params.resolver ?? defaultCatalogResolver;
  const sysZone = resolveSystemIanaTimezone();
  const sysLabel = formatTimezoneTriggerLabel({
    timezone: null,
    locale: params.locale,
    formatSystem: params.formatSystem,
    nowMs,
  });
  const pinned: TimezonePickerOption[] = [
    {
      value: SYSTEM_TIMEZONE_OPTION,
      label: sysLabel,
      title: sysZone,
      searchText:
        `${sysLabel} ${sysZone} ${sysZone.replaceAll("/", " ").replaceAll("_", " ")} system 系统`.toLowerCase(),
      pinned: true,
    },
    {
      value: "UTC",
      label: "UTC+00:00",
      title: "UTC",
      searchText: "utc utc+00:00 gmt+00:00 +00:00 协调世界时",
      pinned: true,
    },
  ];

  const catalog = resolver.getCatalog(params.locale, nowMs);
  let matchedCurrent =
    params.currentTimezone === null || params.currentTimezone === "UTC";
  const zones: TimezonePickerOption[] = catalog.map((group) => {
    const ownsCurrent =
      params.currentTimezone !== null &&
      params.currentTimezone !== "UTC" &&
      group.zones.includes(params.currentTimezone);
    if (ownsCurrent) matchedCurrent = true;
    const value =
      ownsCurrent && params.currentTimezone
        ? params.currentTimezone
        : group.primaryZone;
    return {
      value,
      label: group.displayLabel,
      title: value,
      searchText: group.searchText,
      pinned: false,
    };
  });

  if (!matchedCurrent && params.currentTimezone) {
    const fallbackLabel = formatTimezoneTriggerLabel({
      timezone: params.currentTimezone,
      locale: params.locale,
      formatSystem: params.formatSystem,
      nowMs,
    });
    zones.push({
      value: params.currentTimezone,
      label: fallbackLabel,
      title: params.currentTimezone,
      searchText: `${fallbackLabel} ${params.currentTimezone}`.toLowerCase(),
      pinned: false,
    });
  }

  return { pinned, zones };
}

// Normalizes compact offset queries (`+8`, `utc+8`, `gmt-5`, `-9:30`) to canonical `utc±hh:mm`.
function normalizeOffsetQuery(needle: string): string | null {
  const match = /^(?:utc|gmt)?\s*([+-])\s*(\d{1,2})(?::(\d{1,2}))?$/i.exec(
    needle,
  );
  if (!match) return null;
  const hours = Number(match[2]);
  const mins = Number(match[3] ?? "0");
  if (hours > 14 || mins > 59) return null;
  return `utc${match[1]}${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

// Filters pinned and grouped timezone options by UTC offset, IANA identifier, or localized city/region name.
export function filterTimezonePickerOptions(
  source: {
    pinned: readonly TimezonePickerOption[];
    zones: readonly TimezonePickerOption[];
  },
  query: string,
): {
  pinned: readonly TimezonePickerOption[];
  zones: readonly TimezonePickerOption[];
  flat: readonly TimezonePickerOption[];
} {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return {
      pinned: source.pinned,
      zones: source.zones,
      flat: [...source.pinned, ...source.zones],
    };
  }
  const normalizedOffset = normalizeOffsetQuery(needle);
  const matches = (opt: TimezonePickerOption) =>
    opt.searchText.includes(needle) ||
    (normalizedOffset !== null && opt.searchText.includes(normalizedOffset));
  const pinned = source.pinned.filter(matches);
  const zones = source.zones.filter(matches);
  return { pinned, zones, flat: [...pinned, ...zones] };
}

const EMPTY_OPTIONS = {
  pinned: [] as readonly TimezonePickerOption[],
  zones: [] as readonly TimezonePickerOption[],
};

// Manages popover open state, lazy catalog loading, search query, and IME-safe keyboard selection.
export function useScheduleTimezonePicker(params: {
  timezone: string | null;
  locale: string;
  formatSystem: (baseLabel: string) => string;
  onSelectTimezone: (next: string | null) => void;
}) {
  const { timezone, locale, formatSystem, onSelectTimezone } = params;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);

  const selectedValue = timezone ?? SYSTEM_TIMEZONE_OPTION;
  const triggerLabel = useMemo(
    () => formatTimezoneTriggerLabel({ timezone, locale, formatSystem }),
    [formatSystem, locale, timezone],
  );
  const sourceOptions = useMemo(
    () =>
      open
        ? buildTimezonePickerOptions({
            currentTimezone: timezone,
            locale,
            formatSystem,
          })
        : EMPTY_OPTIONS,
    [formatSystem, locale, open, timezone],
  );
  const filtered = useMemo(
    () => filterTimezonePickerOptions(sourceOptions, query),
    [query, sourceOptions],
  );
  const clampedIndex =
    filtered.flat.length === 0
      ? -1
      : Math.min(Math.max(activeIndex, 0), filtered.flat.length - 1);

  useEffect(() => {
    if (!open) return;
    const selectedIdx = filtered.flat.findIndex(
      (opt) => opt.value === selectedValue,
    );
    if (selectedIdx >= 0 && query.length === 0) {
      setActiveIndex(selectedIdx);
    }
    queueMicrotask(() => {
      inputRef.current?.focus();
    });
  }, [filtered.flat, open, query.length, selectedValue]);

  useEffect(() => {
    if (!open || clampedIndex < 0) return;
    activeOptionRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIndex, open]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) setQuery("");
  }, []);

  const handleSelect = useCallback(
    (value: string) => {
      onSelectTimezone(value === SYSTEM_TIMEZONE_OPTION ? null : value);
      setOpen(false);
      setQuery("");
    },
    [onSelectTimezone],
  );

  const handleSearchChange = useCallback((next: string) => {
    setQuery(next);
    setActiveIndex(0);
  }, []);

  const handleSelectIndex = useCallback(
    (index: number) => {
      const option = filtered.flat[index];
      if (option) {
        handleSelect(option.value);
      }
    },
    [filtered.flat, handleSelect],
  );

  const handleClearQuery = useCallback(() => {
    setQuery("");
    setActiveIndex(0);
  }, []);

  const aria = useSearchableComboboxAria({
    open,
    itemCount: filtered.flat.length,
    activeIndex: clampedIndex,
  });

  const keyboard = useComboboxKeyboard({
    itemCount: filtered.flat.length,
    activeIndex: clampedIndex,
    query,
    onActiveIndexChange: setActiveIndex,
    onSelectIndex: handleSelectIndex,
    onClearQuery: handleClearQuery,
  });

  return {
    open,
    query,
    selectedValue,
    triggerLabel,
    filtered,
    clampedIndex,
    inputRef,
    activeOptionRef,
    aria,
    setActiveIndex,
    handleOpenChange,
    handleSelect,
    handleSearchChange,
    handleKeyDown: keyboard.handleKeyDown,
    handleCompositionStart: keyboard.handleCompositionStart,
    handleCompositionEnd: keyboard.handleCompositionEnd,
  };
}
