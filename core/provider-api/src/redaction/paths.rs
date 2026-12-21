//! Absolute filesystem path redaction for dynamic host and runtime failure summaries.
//! Replaces Win32 extended-prefix (`\\?\C:\...`, `\\?\UNC\...`), Windows drive-letter,
//! UNC share, and multi-segment POSIX absolute paths with `[PATH]` while keeping surrounding
//! prose, slash commands, URLs, and relative fragments intact.

/// Replacement marker substituted for redacted absolute filesystem paths.
pub const REDACTED_PATH_MARKER: &str = "[PATH]";

/// Maximum interior spaces bridged when looking ahead for a backslash segment terminator
/// inside an unquoted Windows or UNC directory name (e.g. `Program Files\...`).
const MAX_UNQUOTED_SEGMENT_SPACES: usize = 3;

/// Redacts absolute filesystem paths (Win32 extended-prefix, Windows drive-letter, UNC, and
/// POSIX) so dynamic host error messages never expose raw filesystem locations while keeping
/// surrounding prose, slash commands, URLs, and relative fragments readable.
pub fn redact_absolute_paths(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        let prev = if cursor == 0 {
            None
        } else {
            Some(bytes[cursor - 1])
        };
        if let Some(token_len) = match_absolute_path_at(&input[cursor..], prev) {
            out.push_str(REDACTED_PATH_MARKER);
            cursor += token_len;
            continue;
        }
        let ch = input[cursor..].chars().next().expect("char at boundary");
        out.push(ch);
        cursor += ch.len_utf8();
    }
    out
}

/// Returns the byte length of an absolute filesystem path token starting at the beginning of
/// `rest`, given the raw byte immediately before it, or `None` when this is not a path token.
fn match_absolute_path_at(rest: &str, prev: Option<u8>) -> Option<usize> {
    let bytes = rest.as_bytes();
    let enclosing_quote = prev.filter(|byte| matches!(byte, b'"' | b'\''));
    if bytes.len() >= 8
        && bytes[..8].eq_ignore_ascii_case(b"file:///")
        && is_posix_path_boundary(prev)
    {
        if let Some(len) = match_posix_path(&rest[7..], enclosing_quote) {
            return Some(7 + len);
        }
        let drive = &rest[8..];
        let drive_bytes = drive.as_bytes();
        if drive_bytes.len() >= 3
            && drive_bytes[0].is_ascii_alphabetic()
            && drive_bytes[1] == b':'
            && matches!(drive_bytes[2], b'\\' | b'/')
            && let Some(len) = match_drive_path(drive, enclosing_quote)
        {
            return Some(8 + len);
        }
    }
    match bytes[0] {
        // POSIX absolute path (boundary rules also exclude URL path segments).
        b'/' if is_posix_path_boundary(prev) => match_posix_path(rest, enclosing_quote),
        // UNC share or Win32 extended-prefix path.
        b'\\' if bytes.len() >= 2 && bytes[1] == b'\\' && is_unc_path_boundary(prev) => {
            match_unc_path(rest, enclosing_quote)
        }
        // Windows drive-letter path; rejects `scheme://` separators so URLs never match.
        letter
            if letter.is_ascii_alphabetic()
                && bytes.len() >= 4
                && bytes[1] == b':'
                && matches!(bytes[2], b'\\' | b'/')
                && is_drive_path_boundary(prev) =>
        {
            match_drive_path(rest, enclosing_quote)
        }
        _ => None,
    }
}

/// Returns true when the preceding byte permits the start of a POSIX absolute path token.
/// Excludes alphanumerics and URL syntax (`scheme:`, `//`, `?`, `&`) so links stay intact while permitting `cwd=/path`.
fn is_posix_path_boundary(prev: Option<u8>) -> bool {
    prev.is_none_or(|byte| {
        !byte.is_ascii_alphanumeric() && !matches!(byte, b'/' | b':' | b'.' | b'?' | b'&')
    })
}

/// Returns true when the preceding byte permits the start of a UNC share path token.
fn is_unc_path_boundary(prev: Option<u8>) -> bool {
    prev.is_none_or(|byte| !byte.is_ascii_alphanumeric() && !matches!(byte, b'\\' | b':' | b'.'))
}

/// Returns true when the preceding byte permits the start of a Windows drive-letter path token.
fn is_drive_path_boundary(prev: Option<u8>) -> bool {
    prev.is_none_or(|byte| {
        !byte.is_ascii_alphanumeric() && !matches!(byte, b'/' | b'\\' | b':' | b'.')
    })
}

/// Matches a Windows drive-letter absolute path (`C:\...`, `C:/...`, or JSON/Debug-escaped `C:\\...`).
fn match_drive_path(rest: &str, enclosing_quote: Option<u8>) -> Option<usize> {
    let bytes = rest.as_bytes();
    let sep_end = if bytes[2] == b'\\' && bytes.get(3) == Some(&b'\\') {
        4
    } else {
        3
    };
    let first_after = rest[sep_end..].chars().next()?;
    if matches!(first_after, '\\' | '/') || !is_path_char(first_after) {
        return None;
    }
    if let Some(end) = match_quoted_span(rest, sep_end, enclosing_quote) {
        return Some(end);
    }
    let bridge_backslash_spaces = bytes[2] == b'\\';
    consume_unquoted_path(rest, sep_end, bridge_backslash_spaces)
}

/// Matches a multi-segment POSIX absolute path (`/a/b...`), rejecting single-segment slash
/// commands such as `/plan` or `/compact`.
fn match_posix_path(rest: &str, enclosing_quote: Option<u8>) -> Option<usize> {
    let first_after = rest[1..].chars().next()?;
    if first_after == '/' || !is_path_char(first_after) {
        return None;
    }
    let end = match_quoted_span(rest, 1, enclosing_quote)
        .or_else(|| consume_unquoted_path(rest, 1, false))?;
    // Require at least two non-empty segments so `/plan` and `/plan/` stay intact.
    let inner = rest[1..end].trim_end_matches('/');
    inner.contains('/').then_some(end)
}

/// Matches Win32 extended-prefix (`\\?\C:\...`, `\\?\UNC\server\share...`), plain UNC
/// (`\\server\share...`), and JSON/Debug-escaped UNC (`\\\\server\\share...`) paths.
fn match_unc_path(rest: &str, enclosing_quote: Option<u8>) -> Option<usize> {
    let (escaped, prefix_len) = if rest.starts_with(r"\\\\") {
        (true, 4)
    } else {
        (false, 2)
    };
    let body = &rest[prefix_len..];
    let ext_sep = if escaped { r"?\\" } else { r"?\" };
    if let Some(after_prefix) = body.strip_prefix(ext_sep) {
        let sep_len = if escaped { 2 } else { 1 };
        let unc_sep = if escaped { b"\\\\" as &[u8] } else { b"\\" };
        // Extended UNC prefix: `\\?\UNC\server\share[\...]` (ASCII case-insensitive `UNC`).
        if after_prefix.len() >= 3 + sep_len
            && after_prefix.as_bytes()[..3].eq_ignore_ascii_case(b"UNC")
            && after_prefix.as_bytes()[3..3 + sep_len] == *unc_sep
        {
            let share_start = prefix_len + ext_sep.len() + 3 + sep_len;
            let share_end = consume_server_and_share(rest, share_start, escaped)?;
            return Some(extend_unc_tail(rest, share_end, enclosing_quote));
        }
        // Extended drive prefix: `\\?\C:\[...]` or `\\?\C:/[...]`.
        let bytes = after_prefix.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/')
        {
            let drive_sep = if bytes[2] == b'\\' && bytes.get(3) == Some(&b'\\') {
                2
            } else {
                1
            };
            let root_end = prefix_len + ext_sep.len() + 2 + drive_sep;
            return Some(extend_unc_tail(rest, root_end, enclosing_quote));
        }
        return None;
    }
    let share_end = consume_server_and_share(rest, prefix_len, escaped)?;
    Some(extend_unc_tail(rest, share_end, enclosing_quote))
}

/// Consumes `<server>\<share>` (or escaped `<server>\\<share>`) starting at `start`.
fn consume_server_and_share(rest: &str, start: usize, escaped: bool) -> Option<usize> {
    let server_end = consume_segment(rest, start);
    let sep = if escaped { b"\\\\" as &[u8] } else { b"\\" };
    if server_end == start || rest.as_bytes().get(server_end..server_end + sep.len()) != Some(sep) {
        return None;
    }
    let share_start = server_end + sep.len();
    let share_end = consume_segment(rest, share_start);
    (share_end > share_start).then_some(share_end)
}

/// Extends a matched UNC or extended-prefix root through any optional subpath while preserving
/// the matched root itself when no subpath follows.
fn extend_unc_tail(rest: &str, root_end: usize, enclosing_quote: Option<u8>) -> usize {
    if let Some(quoted_end) = match_quoted_span(rest, root_end, enclosing_quote) {
        return quoted_end;
    }
    consume_unquoted_path(rest, root_end, true).unwrap_or(root_end)
}

/// Consumes a single path segment (excluding `/` and `\`) starting at `start`.
fn consume_segment(text: &str, start: usize) -> usize {
    let mut end = start;
    for (rel, ch) in text[start..].char_indices() {
        if matches!(ch, '\\' | '/') || !is_path_char(ch) {
            break;
        }
        end = start + rel + ch.len_utf8();
    }
    end
}

/// When the path is immediately preceded by `"` or `'`, consumes through the matching closing
/// quote on the same line so spaced filenames inside quotes stay fully covered.
fn match_quoted_span(text: &str, min_end: usize, enclosing_quote: Option<u8>) -> Option<usize> {
    let quote = enclosing_quote? as char;
    for (rel, ch) in text[min_end..].char_indices() {
        if matches!(ch, '\n' | '\r' | '\0') {
            return None;
        }
        if ch == quote {
            let end = min_end + rel;
            return (end >= min_end).then_some(end);
        }
    }
    None
}

/// Consumes the longest unquoted path-token run from `start`, optionally bridging interior
/// spaces only when a backslash segment separator follows within the same Windows/UNC segment,
/// then trims trailing ASCII sentence punctuation.
fn consume_unquoted_path(text: &str, start: usize, bridge_backslash_spaces: bool) -> Option<usize> {
    let mut end = start;
    let bytes = text.as_bytes();
    while end < bytes.len() {
        let ch = text[end..].chars().next().expect("char at boundary");
        if is_path_char(ch) {
            end += ch.len_utf8();
            continue;
        }
        if bridge_backslash_spaces
            && ch == ' '
            && end > start
            && has_backslash_segment_continuation(text, end)
        {
            end += 1;
            continue;
        }
        break;
    }
    while end > start && matches!(bytes[end - 1], b'.' | b',' | b';' | b':' | b'!' | b'?') {
        end -= 1;
    }
    (end > start).then_some(end)
}

/// Returns true when the space at `space_idx` sits inside an unquoted Windows/UNC directory
/// segment that continues to a `\` separator within `MAX_UNQUOTED_SEGMENT_SPACES` spaces,
/// preventing trailing English prose from being absorbed into `[PATH]`.
fn has_backslash_segment_continuation(text: &str, space_idx: usize) -> bool {
    let mut idx = space_idx + 1;
    let mut saw_word_char = false;
    let mut spaces = 0usize;
    while idx < text.len() {
        let ch = text[idx..].chars().next().expect("char at boundary");
        if ch == '\\' {
            // Reject a new UNC token (` \\server`) immediately after a space.
            return saw_word_char;
        }
        if ch == '/' {
            return false;
        }
        if is_path_char(ch) {
            saw_word_char = true;
            idx += ch.len_utf8();
            continue;
        }
        if ch == ' ' && saw_word_char && spaces < MAX_UNQUOTED_SEGMENT_SPACES {
            spaces += 1;
            saw_word_char = false;
            idx += 1;
            continue;
        }
        return false;
    }
    false
}

/// Returns true for characters allowed inside an unquoted filesystem path token.
/// Includes Unicode letters/digits (e.g. CJK folder names) while excluding whitespace,
/// quotes, brackets, and ASCII/CJK sentence punctuation.
fn is_path_char(ch: char) -> bool {
    if ch.is_ascii() {
        ch.is_ascii_alphanumeric()
            || matches!(
                ch,
                '\\' | '/' | '.' | '_' | '-' | '~' | '+' | '@' | '#' | '%' | '=' | '$'
            )
    } else {
        ch.is_alphanumeric()
    }
}
