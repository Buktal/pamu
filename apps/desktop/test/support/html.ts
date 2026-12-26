/**
 * Shared HTML entity decoder for React `renderToStaticMarkup` test assertions
 * when matching localized text that may contain `&`, quotes, or angle brackets.
 */

// Decodes standard HTML character entities produced by React `renderToStaticMarkup`.
export function decodeHtml(html: string): string {
  return html
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
