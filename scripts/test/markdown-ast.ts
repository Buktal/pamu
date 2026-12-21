/**
 * Shared GitHub Flavored Markdown AST (`mdast`) query helpers for documentation invariant tests.
 */
import type {
  Content,
  Definition,
  Heading,
  Html,
  Image,
  InlineCode,
  Link,
  ListItem,
  Root,
  Table,
} from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { visit } from "unist-util-visit";

// Parses a GitHub Flavored Markdown document into an mdast syntax tree.
export function parseMarkdown(markdown: string): Root {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

// Extracts concatenated plain text from any mdast subtree (headings, cells, etc.).
export function extractNodeText(node: Content | Root): string {
  const parts: string[] = [];
  visit(node, (child) => {
    if (
      (child.type === "text" || child.type === "inlineCode") &&
      typeof child.value === "string"
    ) {
      parts.push(child.value);
    }
  });
  return parts.join("");
}

// Collects all inline code spans from an mdast node or slice of top-level nodes.
export function collectInlineCodeSpans(
  nodes: readonly (Content | Root)[],
): string[] {
  const spans: string[] = [];
  for (const node of nodes) {
    visit(node, "inlineCode", (code: InlineCode) => {
      spans.push(code.value.trim());
    });
  }
  return spans;
}

// Returns the top-level mdast nodes belonging to the first level-2 section whose heading contains `headingFragment`.
export function extractH2SectionNodes(
  tree: Root,
  headingFragment: string,
): Content[] {
  const startIdx = tree.children.findIndex(
    (node): node is Heading =>
      node.type === "heading" &&
      node.depth === 2 &&
      extractNodeText(node).includes(headingFragment),
  );
  if (startIdx === -1) {
    throw new Error(`Missing level-2 heading matching "${headingFragment}"`);
  }
  const section: Content[] = [];
  for (let i = startIdx + 1; i < tree.children.length; i += 1) {
    const child = tree.children[i];
    if (child.type === "heading" && child.depth <= 2) {
      break;
    }
    section.push(child);
  }
  return section;
}

// Collects inline code spans from data rows of tables in `nodes` (optionally restricted to one column index).
export function collectTableInlineCodeSpans(
  nodes: readonly Content[],
  columnIndex?: number,
): string[] {
  const spans: string[] = [];
  for (const node of nodes) {
    if (node.type !== "table") continue;
    const table = node as Table;
    for (const row of table.children.slice(1)) {
      const cells =
        columnIndex === undefined
          ? row.children
          : row.children.slice(columnIndex, columnIndex + 1);
      for (const cell of cells) {
        spans.push(...collectInlineCodeSpans([cell]));
      }
    }
  }
  return spans;
}

// Normalizes a raw link target to its local relative path, returning null for URLs, mailto, or bare anchors.
function normalizeRelativeTarget(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "");
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return null;
  }
  const withoutFragment = trimmed.split("#")[0];
  return withoutFragment || null;
}

// Extracts local relative Markdown link targets from mdast link/image/definition (and optional HTML href) nodes.
export function extractRelativeLinksFromNodes(
  nodes: readonly (Content | Root)[],
  includeHtmlHref = false,
): string[] {
  const targets: string[] = [];
  const pushIfRelative = (raw: string): void => {
    const target = normalizeRelativeTarget(raw);
    if (target) targets.push(target);
  };
  for (const node of nodes) {
    visit(node, (child) => {
      if (
        child.type === "link" ||
        child.type === "image" ||
        child.type === "definition"
      ) {
        pushIfRelative((child as Link | Image | Definition).url);
      } else if (includeHtmlHref && child.type === "html") {
        for (const match of (child as Html).value.matchAll(
          /href\s*=\s*["']([^"']+)["']/g,
        )) {
          pushIfRelative(match[1]);
        }
      }
    });
  }
  return targets;
}

// Collects local relative link targets from bullet list items within `nodes`.
export function extractListItemRelativeLinks(
  nodes: readonly (Content | Root)[],
): string[] {
  const listItems: ListItem[] = [];
  for (const node of nodes) {
    visit(node, "listItem", (item: ListItem) => {
      listItems.push(item);
    });
  }
  return extractRelativeLinksFromNodes(listItems);
}
