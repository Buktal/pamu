//! Unit tests for the built-in and generic provider adapter registry.

#![allow(clippy::too_many_lines)]

mod catalog {
    use std::path::PathBuf;

    use crate::catalog::*;

    /// Verifies the converged catalog exposes exactly the 5 built-in drivers + 1 generic ACP driver
    /// and contains none of the retired 17 static vendor ACP declarations.
    #[test]
    fn catalog_exposes_only_five_builtins_and_generic_acp() {
        let adapters = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
        let ids: Vec<&str> = adapters.iter().map(|a| a.description().id).collect();
        assert_eq!(ids, ALL_DRIVERS);
        for retired in [
            "gemini", "copilot", "qwen", "kimi", "cursor", "deepseek", "grok",
        ] {
            assert!(
                !ids.contains(&retired),
                "retired hardcoded ACP vendor {retired} must not be registered"
            );
        }
    }
}
