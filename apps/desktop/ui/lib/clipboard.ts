/**
 * Shared system clipboard write helper tolerating missing browser/WebView permissions.
 */

// Writes plain text to the system clipboard and returns whether the write succeeded.
export async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
