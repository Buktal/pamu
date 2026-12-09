/** Exports Pamu's light palette for the native installation wizard. */
import { readFileSync, writeFileSync } from "node:fs";

const stylesheet = readFileSync(
  new URL("../../../ui/App.css", import.meta.url),
  "utf8",
);
const lightTheme = /^:root\s*\{([^{}]*)\}/m.exec(stylesheet)?.[1] ?? "";
const tokens = [
  ["PAMU_SURFACE_COLOR", "card"],
  ["PAMU_TEXT_COLOR", "card-foreground"],
  ["PAMU_SIDEBAR_COLOR", "sidebar"],
];

// Reads a six-digit light theme token as an NSIS hexadecimal value.
function readColor(token) {
  const entry = new RegExp(`^\\s*--${token}:\\s*#([\\da-f]{6});`, "im").exec(
    lightTheme,
  );
  if (!entry) throw new Error(`Missing installer color token: ${token}`);
  return entry[1];
}

const definitions = tokens.map(
  ([name, token]) => `!define ${name} "${readColor(token)}"`,
);
writeFileSync(process.argv[2], `${definitions.join("\n")}\n`);
