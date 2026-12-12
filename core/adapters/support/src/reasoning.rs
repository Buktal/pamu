//! Shared reasoning/thinking effort vocabulary and clamping helpers reused across provider adapters.

/// Ordered canonical reasoning/thinking effort levels shared across native and ACP adapters.
pub const CANONICAL_REASONING_EFFORTS: &[&str] =
    &["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Normalizes an optional reasoning/thinking effort input into lowercase canonical form.
pub fn normalize_reasoning_effort(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lowered = trimmed.to_ascii_lowercase();
    if lowered == "none" {
        Some("off".to_string())
    } else {
        Some(lowered)
    }
}

/// Reports whether `level` is one of the canonical ordered reasoning/thinking levels.
pub fn is_canonical_reasoning_effort(level: &str) -> bool {
    CANONICAL_REASONING_EFFORTS.contains(&level)
}

/// Clamps `requested` to the closest supported level within `available` (exact -> nearest higher -> nearest lower).
pub fn clamp_reasoning_effort(requested: &str, available: &[String]) -> Option<String> {
    if available.is_empty() {
        return None;
    }
    let normalized = normalize_reasoning_effort(Some(requested))?;
    let requested_idx = CANONICAL_REASONING_EFFORTS
        .iter()
        .position(|&level| level == normalized)?;
    if available.iter().any(|level| level == &normalized) {
        return Some(normalized);
    }
    for &higher in &CANONICAL_REASONING_EFFORTS[requested_idx + 1..] {
        if available.iter().any(|level| level == higher) {
            return Some(higher.to_string());
        }
    }
    for &lower in CANONICAL_REASONING_EFFORTS[..requested_idx].iter().rev() {
        if available.iter().any(|level| level == lower) {
            return Some(lower.to_string());
        }
    }
    available.first().cloned()
}
