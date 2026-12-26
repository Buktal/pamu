/**
 * Pre-parse normalizer wrapping bare http(s) URLs adjacent to CJK letters or full-width
 * punctuation in angle brackets so GFM autolinking stops cleanly at script boundaries.
 */
import { mapMarkdownProseOutsideCode } from "./markdownCodeScanner";

const BARE_URL_AT_CURSOR =
  /^https?:\/\/[^\s<>\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/;
const CJK_OR_FULLWIDTH_AFTER = /[\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]/;
const EMPHASIS_THEN_CJK = /^[*_~]+[\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]/;

// Checks whether trailing ASCII punctuation should stay outside an autolinked bare URL.
function trimTrailingUrlPunctuation(url: string): {
  cleanUrl: string;
  trailing: string;
} {
  let end = url.length;
  let openParens = 0;
  let closeParens = 0;
  for (let i = 0; i < url.length; i += 1) {
    if (url[i] === "(") openParens += 1;
    else if (url[i] === ")") closeParens += 1;
  }
  while (end > 0) {
    const ch = url[end - 1];
    if (
      ch === "." ||
      ch === "," ||
      ch === ";" ||
      ch === ":" ||
      ch === "!" ||
      ch === "?"
    ) {
      end -= 1;
      continue;
    }
    if (ch === ")" && closeParens > openParens) {
      closeParens -= 1;
      end -= 1;
      continue;
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      end -= 1;
      continue;
    }
    break;
  }
  return { cleanUrl: url.slice(0, end), trailing: url.slice(end) };
}

// Rewrites bare URLs outside angle-bracket autolinks inside one plain-prose segment.
function normalizeProseSegmentCjkUrls(segment: string): string {
  if (!segment.includes("http://") && !segment.includes("https://")) {
    return segment;
  }
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === "<") {
      const closeAngle = segment.indexOf(">", i + 1);
      if (
        closeAngle !== -1 &&
        /^https?:\/\//i.test(segment.slice(i + 1, closeAngle))
      ) {
        out += segment.slice(i, closeAngle + 1);
        i = closeAngle + 1;
        continue;
      }
    }
    if (ch === "h") {
      const urlMatch = BARE_URL_AT_CURSOR.exec(segment.slice(i));
      if (urlMatch?.[0]) {
        const rawUrl = urlMatch[0];
        const prev = i > 0 ? segment[i - 1] : "";
        const after = segment.slice(i + rawUrl.length);
        const touchesLinkSyntax =
          prev === "(" || prev === '"' || prev === "'" || prev === "[";
        const needsWrap =
          !touchesLinkSyntax &&
          (CJK_OR_FULLWIDTH_AFTER.test(after[0] ?? "") ||
            EMPHASIS_THEN_CJK.test(after));
        if (needsWrap) {
          const { cleanUrl, trailing } = trimTrailingUrlPunctuation(rawUrl);
          out +=
            cleanUrl.length > "https://".length
              ? `<${cleanUrl}>${trailing}`
              : rawUrl;
        } else {
          out += rawUrl;
        }
        i += rawUrl.length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Wraps bare http(s) URLs adjacent to CJK characters outside fenced (including quoted) and inline code.
export function normalizeMarkdownCjkBareUrls(markdown: string): string {
  if (!markdown.includes("http://") && !markdown.includes("https://")) {
    return markdown;
  }
  return mapMarkdownProseOutsideCode(markdown, normalizeProseSegmentCjkUrls);
}
