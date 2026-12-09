/**
 * Builds structured Markdown release notes for Pamu GitHub Releases and Tauri `latest.json`.
 * Keeps concise user-facing highlights strictly above `<details>` so the desktop updater modal
 * can truncate at `<details>` while GitHub Releases displays the full changelog and links.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isValidSemVer } from "./build-update-manifest.mjs";

const DEFAULT_REPO_URL = "https://github.com/Buktal/pamu";
const MAX_HIGHLIGHT_BULLETS = 7;
const CONVENTIONAL_COMMIT_PATTERN = /^([a-z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/i;
const PGP_SIGNATURE_HEADER_PATTERN =
  /(?:^|\r?\n)-----BEGIN PGP SIGNATURE-----[\s\S]*$/;

const HIGHLIGHT_TYPE_ORDER = new Map([
  ["feat", 0],
  ["fix", 1],
  ["perf", 2],
]);

const HIGHLIGHT_TYPE_LABELS = new Map([
  ["feat", "Feature"],
  ["fix", "Fix"],
  ["perf", "Performance"],
]);

// Strips an appended ASCII-armored PGP signature block from annotated git tag notes.
export function stripPgpSignature(rawText) {
  if (typeof rawText !== "string") {
    return "";
  }
  return rawText.replace(PGP_SIGNATURE_HEADER_PATTERN, "").trim();
}

// Normalizes a repository base URL by falling back to Pamu's repository and removing trailing slashes.
function normalizeRepoUrl(rawRepoUrl) {
  const candidate =
    typeof rawRepoUrl === "string" && rawRepoUrl.trim().length > 0
      ? rawRepoUrl.trim()
      : DEFAULT_REPO_URL;
  return candidate.replace(/\/+$/, "");
}

// Parses newline-delimited or structured commit inputs into normalized `{ subject, hash }` entries.
export function parseCommitEntries(rawCommits) {
  if (Array.isArray(rawCommits)) {
    return rawCommits
      .map((entry) => {
        if (typeof entry === "string") {
          return parseSingleCommitLine(entry);
        }
        if (entry && typeof entry.subject === "string") {
          const subject = entry.subject.trim();
          const hash =
            typeof entry.hash === "string" && entry.hash.trim().length > 0
              ? entry.hash.trim()
              : null;
          return subject ? { subject, hash } : null;
        }
        return null;
      })
      .filter(Boolean);
  }

  if (typeof rawCommits !== "string" || rawCommits.trim().length === 0) {
    return [];
  }

  return rawCommits
    .split(/\r?\n/)
    .map((line) => parseSingleCommitLine(line))
    .filter(Boolean);
}

// Parses a single commit log line in `<subject>\t<hash>`, `- <subject> (<hash>)`, or plain `<subject>` format.
function parseSingleCommitLine(rawLine) {
  const trimmed = rawLine.trim().replace(/^-\s+/, "");
  if (!trimmed) {
    return null;
  }

  const tabIndex = trimmed.lastIndexOf("\t");
  if (tabIndex > 0) {
    const subject = trimmed.slice(0, tabIndex).trim();
    const hash = trimmed.slice(tabIndex + 1).trim() || null;
    return subject ? { subject, hash } : null;
  }

  const parenMatch = trimmed.match(/^(.*)\s+\(([0-9a-f]{7,40})\)$/i);
  if (parenMatch) {
    const subject = parenMatch[1].trim();
    return subject ? { subject, hash: parenMatch[2] } : null;
  }

  return { subject: trimmed, hash: null };
}

// Parses a Conventional Commit subject into its normalized type, scope, and description.
function parseConventionalCommit(subject) {
  const match = CONVENTIONAL_COMMIT_PATTERN.exec(subject.trim());
  if (!match) {
    return null;
  }
  return {
    type: match[1].toLowerCase(),
    scope: match[2] ? match[2].trim() : "",
    breaking: Boolean(match[3]),
    description: match[4].trim(),
  };
}

// Capitalizes the leading ASCII letter of a sentence without altering acronyms or identifiers.
function capitalizeSentence(text) {
  if (!text) {
    return "";
  }
  return `${text[0].toUpperCase()}${text.slice(1)}`;
}

// Formats a single user-facing highlight bullet from a parsed conventional commit.
function formatHighlightBullet(parsed) {
  const fallbackLabel = HIGHLIGHT_TYPE_LABELS.get(parsed.type) ?? "Change";
  const label = parsed.scope ? capitalizeSentence(parsed.scope) : fallbackLabel;
  return `- **${label}:** ${capitalizeSentence(parsed.description)}`;
}

// Summarizes remaining user-facing commits omitted after hitting the highlight bullet cap.
function formatRemainingHighlightsNote(remainingEntries) {
  if (remainingEntries.length === 0) {
    return "";
  }
  const types = new Set(remainingEntries.map((item) => item.parsed.type));
  const count = remainingEntries.length;
  let kind = "changes";
  if (!types.has("feat")) {
    if (types.has("fix") && types.has("perf")) {
      kind = "bug fixes and performance improvements";
    } else if (types.has("fix")) {
      kind = count === 1 ? "bug fix" : "bug fixes";
    } else if (types.has("perf")) {
      kind =
        count === 1 ? "performance improvement" : "performance improvements";
    }
  }
  return `Plus ${count} more ${kind}.`;
}

// Derives the concise user-facing highlights block placed above `<details>`.
function buildHighlightsSection(version, cleanedTagNotes, commits) {
  if (cleanedTagNotes.length > 0) {
    return cleanedTagNotes;
  }
  if (commits.length === 0) {
    return `Maintenance and stability updates for Pamu v${version}.`;
  }

  // Prioritize user-visible capabilities, fixes, and performance improvements while keeping order stable within each tier.
  const highlightable = [];
  let maintenanceCount = 0;
  for (const [index, entry] of commits.entries()) {
    const parsed = parseConventionalCommit(entry.subject);
    if (parsed && HIGHLIGHT_TYPE_ORDER.has(parsed.type)) {
      highlightable.push({
        priority: HIGHLIGHT_TYPE_ORDER.get(parsed.type),
        index,
        parsed,
      });
    } else {
      maintenanceCount += 1;
    }
  }

  highlightable.sort(
    (left, right) => left.priority - right.priority || left.index - right.index,
  );

  if (highlightable.length === 0) {
    const unit = maintenanceCount === 1 ? "update" : "updates";
    return `Includes ${maintenanceCount} maintenance ${unit} and internal improvements.`;
  }

  const selected = highlightable.slice(0, MAX_HIGHLIGHT_BULLETS);
  const remaining = highlightable.slice(MAX_HIGHLIGHT_BULLETS);
  const bullets = selected.map((item) => formatHighlightBullet(item.parsed));
  const remainderLine = formatRemainingHighlightsNote(remaining);

  return remainderLine
    ? `${bullets.join("\n")}\n\n${remainderLine}`
    : bullets.join("\n");
}

// Formats the full commit list and optional GitHub compare link inside `<details>`.
function buildFullChangelogSection(commits, previousTag, tag, repoUrl) {
  const lines = commits.map((entry) =>
    entry.hash ? `- ${entry.subject} (${entry.hash})` : `- ${entry.subject}`,
  );
  const parts = [
    lines.length > 0
      ? lines.join("\n")
      : "_No commit entries were recorded for this release._",
  ];

  const normalizedPrevious =
    typeof previousTag === "string" ? previousTag.trim() : "";
  if (normalizedPrevious.length > 0 && normalizedPrevious !== tag) {
    parts.push(
      `**Full Changelog**: ${repoUrl}/compare/${normalizedPrevious}...${tag}`,
    );
  }

  return parts.join("\n\n");
}

// Assembles structured Markdown release notes with concise highlights above `<details>`.
export function buildReleaseNotes({
  tag = "",
  version = "",
  tagNotes = "",
  commits = "",
  previousTag = "",
  repoUrl = DEFAULT_REPO_URL,
}) {
  const rawVersion =
    typeof version === "string" && version.trim().length > 0
      ? version.trim().replace(/^v/, "")
      : typeof tag === "string"
        ? tag.trim().replace(/^v/, "")
        : "";
  if (!isValidSemVer(rawVersion)) {
    throw new Error(
      `Invalid SemVer release version "${version || tag}". Expected a valid SemVer string.`,
    );
  }

  const resolvedTag =
    typeof tag === "string" && tag.trim().length > 0
      ? tag.trim()
      : `v${rawVersion}`;
  const normalizedRepoUrl = normalizeRepoUrl(repoUrl);
  const cleanedTagNotes = stripPgpSignature(tagNotes);
  const commitEntries = parseCommitEntries(commits);

  const changeCountSuffix =
    commitEntries.length > 0
      ? ` · ${commitEntries.length} ${commitEntries.length === 1 ? "change" : "changes"}`
      : "";
  const header = `**v${rawVersion}**${changeCountSuffix}`;
  const highlights = buildHighlightsSection(
    rawVersion,
    cleanedTagNotes,
    commitEntries,
  );
  const fullChangelog = buildFullChangelogSection(
    commitEntries,
    previousTag,
    resolvedTag,
    normalizedRepoUrl,
  );

  // Desktop updater clients truncate release notes at `<details>`, so all folded details and links stay below it.
  const foldedBlock = [
    "<details>",
    "<summary>Full changelog</summary>",
    "",
    fullChangelog,
    "",
    "</details>",
  ].join("\n");
  const footerLinks = `[Install & Troubleshooting Guide](${normalizedRepoUrl}/blob/main/docs/user/install.md) · [Report a Bug](${normalizedRepoUrl}/issues/new?template=bug_report.yml)`;

  return `${[header, highlights, foldedBlock, footerLinks].join("\n\n")}\n`;
}

// Generates structured release notes and writes them to `outputPath`.
export async function writeReleaseNotes({
  tag = "",
  version = "",
  tagNotes = "",
  commits = "",
  previousTag = "",
  repoUrl = DEFAULT_REPO_URL,
  outputPath,
}) {
  const markdown = buildReleaseNotes({
    tag,
    version,
    tagNotes,
    commits,
    previousTag,
    repoUrl,
  });
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, markdown, "utf8");
  return markdown;
}

// Parses CLI flags for the release notes builder entrypoint.
function parseCliArgs(argv) {
  const options = {
    tag: "",
    version: "",
    tagNotes: "",
    tagNotesFile: null,
    commits: "",
    commitsFile: null,
    previousTag: "",
    repoUrl: DEFAULT_REPO_URL,
    outputPath: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--tag") {
      options.tag = argv[++index] ?? "";
    } else if (arg === "--version") {
      options.version = argv[++index] ?? "";
    } else if (arg === "--tag-notes") {
      options.tagNotes = argv[++index] ?? "";
    } else if (arg === "--tag-notes-file") {
      options.tagNotesFile = argv[++index] ?? "";
    } else if (arg === "--commits") {
      options.commits = argv[++index] ?? "";
    } else if (arg === "--commits-file") {
      options.commitsFile = argv[++index] ?? "";
    } else if (arg === "--previous-tag") {
      options.previousTag = argv[++index] ?? "";
    } else if (arg === "--repo-url") {
      options.repoUrl = argv[++index] ?? "";
    } else if (arg === "--output") {
      options.outputPath = argv[++index] ?? "";
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

// Executes the release notes builder CLI and writes to `--output` or stdout.
async function runCli() {
  const options = parseCliArgs(process.argv.slice(2));
  const tagNotes = options.tagNotesFile
    ? await readFile(options.tagNotesFile, "utf8")
    : options.tagNotes;
  const commits = options.commitsFile
    ? await readFile(options.commitsFile, "utf8")
    : options.commits;

  if (options.outputPath) {
    await writeReleaseNotes({
      tag: options.tag,
      version: options.version,
      tagNotes,
      commits,
      previousTag: options.previousTag,
      repoUrl: options.repoUrl,
      outputPath: options.outputPath,
    });
    console.log(
      `Generated release notes at ${options.outputPath} for ${options.tag || `v${options.version}`}.`,
    );
    return;
  }

  const markdown = buildReleaseNotes({
    tag: options.tag,
    version: options.version,
    tagNotes,
    commits,
    previousTag: options.previousTag,
    repoUrl: options.repoUrl,
  });
  process.stdout.write(markdown);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === currentFile) {
  await runCli();
}
