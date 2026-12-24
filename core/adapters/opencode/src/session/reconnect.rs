//! Exponential backoff and consecutive short-connection circuit breaker for idle OpenCode SSE
//! stream reconnects.

use std::time::Duration;

/// Initial delay before reconnecting an idle OpenCode SSE stream that closed at clean EOF.
pub(crate) const IDLE_SSE_BACKOFF_INITIAL: Duration = Duration::from_millis(250);

/// Maximum delay between consecutive idle OpenCode SSE reconnect attempts.
pub(crate) const IDLE_SSE_BACKOFF_MAX: Duration = Duration::from_secs(16);

/// Minimum SSE connection lifetime considered healthy before resetting short-EOF failure streak.
pub(crate) const IDLE_SSE_SHORT_CONN_THRESHOLD: Duration = Duration::from_secs(5);

/// Consecutive short-lived idle SSE EOFs permitted before tripping the reconnect circuit breaker.
pub(crate) const IDLE_SSE_MAX_CONSECUTIVE_SHORT_EOFS: u32 = 5;

/// Exponential backoff and consecutive short-connection circuit breaker for idle SSE reconnects.
#[derive(Clone, Debug)]
pub(crate) struct SseReconnectPolicy {
    initial_delay: Duration,
    max_delay: Duration,
    short_connection_threshold: Duration,
    max_consecutive_short_eofs: u32,
    consecutive_short_eofs: u32,
}

impl Default for SseReconnectPolicy {
    /// Builds the production OpenCode SSE reconnect backoff and circuit-breaker policy.
    fn default() -> Self {
        Self::new(
            IDLE_SSE_BACKOFF_INITIAL,
            IDLE_SSE_BACKOFF_MAX,
            IDLE_SSE_SHORT_CONN_THRESHOLD,
            IDLE_SSE_MAX_CONSECUTIVE_SHORT_EOFS,
        )
    }
}

impl SseReconnectPolicy {
    /// Creates an SSE reconnect policy with explicit backoff bounds and circuit-breaker limits.
    pub(crate) fn new(
        initial_delay: Duration,
        max_delay: Duration,
        short_connection_threshold: Duration,
        max_consecutive_short_eofs: u32,
    ) -> Self {
        Self {
            initial_delay,
            max_delay,
            short_connection_threshold,
            max_consecutive_short_eofs,
            consecutive_short_eofs: 0,
        }
    }

    /// Computes the next backoff delay after an idle SSE EOF or trips the circuit breaker.
    pub(crate) fn on_idle_eof(
        &mut self,
        connection_lifetime: Duration,
    ) -> Result<Duration, String> {
        if connection_lifetime < self.short_connection_threshold {
            self.consecutive_short_eofs = self.consecutive_short_eofs.saturating_add(1);
            if self.consecutive_short_eofs >= self.max_consecutive_short_eofs {
                return Err(
                    "OpenCode event stream disconnected repeatedly; reconnect circuit breaker tripped. Check server status and retry."
                        .into(),
                );
            }
            let shift = self.consecutive_short_eofs.saturating_sub(1).min(16);
            return Ok(self
                .initial_delay
                .saturating_mul(1u32 << shift)
                .min(self.max_delay));
        }
        self.consecutive_short_eofs = 0;
        Ok(self.initial_delay)
    }
}
