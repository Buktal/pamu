/**
 * Lightweight mdast remark plugins for GFM callout alerts, code-fence metadata forwarding,
 * and Windows backslash path recovery without introducing extra remark dependencies.
 */

export type GfmAlertKind = "note" | "tip" | "important" | "warning" | "caution";

interface MdastPosition {
  start: { offset?: number };
  end: { offset?: number };
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  meta?: string | null;
  position?: MdastPosition;
  data?: {
    hProperties?: Record<string, unknown>;
    [key: string]: unknown;
  };
  children?: MdastNode[];
}

interface VFileLike {
  value?: unknown;
}

const ALERT_PREFIX_PATTERN =
  /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i;
const WINDOWS_OR_UNC_DEST_PATTERN = /^(?:[a-zA-Z]:[\\/]|\\\\|file:\/\/)/i;
const PUNCT_ESCAPE_PATTERN = /\\([!-/:-@[-`{-~])/g;

// Attaches an hProperties key/value pair onto an mdast node without clobbering existing metadata.
function setHProperty(node: MdastNode, key: string, value: unknown): void {
  const data = node.data ?? {};
  const hProperties = data.hProperties ?? {};
  hProperties[key] = value;
  data.hProperties = hProperties;
  node.data = data;
}

// Strips a leading `[!KIND]` marker from a blockquote and tags it with `data-gfm-alert`.
function transformAlertBlockquote(node: MdastNode): void {
  const firstChild = node.children?.[0];
  if (firstChild?.type !== "paragraph" || !firstChild.children?.length) {
    return;
  }
  const firstInline = firstChild.children[0];
  if (firstInline?.type !== "text" || typeof firstInline.value !== "string") {
    return;
  }
  const match = ALERT_PREFIX_PATTERN.exec(firstInline.value);
  if (!match?.[1]) return;

  const kind = match[1].toLowerCase() as GfmAlertKind;
  setHProperty(node, "data-gfm-alert", kind);

  const remainder = firstInline.value.slice(match[0].length);
  if (remainder.length > 0) {
    firstInline.value = remainder;
  } else {
    firstChild.children.shift();
    if (firstChild.children[0]?.type === "break") {
      firstChild.children.shift();
    }
    if (firstChild.children.length === 0) {
      node.children?.shift();
    }
  }
}

// Walks an mdast tree recursively applying alert transformations to every blockquote.
function visitAlerts(node: MdastNode): void {
  if (node.type === "blockquote") {
    transformAlertBlockquote(node);
  }
  if (!node.children) return;
  for (const child of node.children) {
    visitAlerts(child);
  }
}

// Remark plugin parsing GFM `[!NOTE]`..`[!CAUTION]` blockquotes prior to `remark-breaks`.
export function gfmAlertRemarkPlugin() {
  return (tree: MdastNode) => {
    visitAlerts(tree);
  };
}

// Walks an mdast tree forwarding fenced code `meta` strings onto `data.hProperties["data-fence-meta"]`.
function visitCodeMeta(node: MdastNode): void {
  if (
    node.type === "code" &&
    typeof node.meta === "string" &&
    node.meta.trim().length > 0
  ) {
    setHProperty(node, "data-fence-meta", node.meta.trim());
  }
  if (!node.children) return;
  for (const child of node.children) {
    visitCodeMeta(child);
  }
}

// Remark plugin preserving fenced code block info metadata so headers can show file titles.
export function codeFenceMetaRemarkPlugin() {
  return (tree: MdastNode) => {
    visitCodeMeta(tree);
  };
}

// Extracts the raw link/image destination slice from source text to recover eaten Windows backslashes.
function recoverRawWindowsDestination(
  rawSource: string,
  node: MdastNode,
): string | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || end <= start) return null;
  const slice = rawSource.slice(start, end);
  const openIdx = slice.indexOf("](");
  if (openIdx === -1 || !slice.endsWith(")")) return null;
  let dest = slice.slice(openIdx + 2, -1).trim();
  if (dest.startsWith("<") && dest.endsWith(">")) {
    dest = dest.slice(1, -1);
  }
  if (!WINDOWS_OR_UNC_DEST_PATTERN.test(dest)) return null;
  return dest.replace(PUNCT_ESCAPE_PATTERN, "\\$1");
}

// Walks links and images restoring Windows path backslashes eaten by CommonMark escape parsing.
function visitWindowsFileLinks(node: MdastNode, rawSource: string): void {
  if (
    (node.type === "link" || node.type === "image") &&
    typeof node.url === "string" &&
    WINDOWS_OR_UNC_DEST_PATTERN.test(node.url)
  ) {
    const recovered = recoverRawWindowsDestination(rawSource, node);
    if (recovered) {
      node.url = recovered;
    }
  }
  if (!node.children) return;
  for (const child of node.children) {
    visitWindowsFileLinks(child, rawSource);
  }
}

// Remark plugin preserving literal Windows drive and UNC backslashes (such as `\.env`) in Markdown links/images.
export function windowsFileLinkRemarkPlugin() {
  return (tree: MdastNode, file?: VFileLike) => {
    const rawSource = typeof file?.value === "string" ? file.value : "";
    if (!rawSource?.includes("\\")) return;
    visitWindowsFileLinks(tree, rawSource);
  };
}
