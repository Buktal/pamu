//! Unit tests for secret redaction and path normalization helpers.

mod secrets {
    use super::super::*;

    /// Verifies URL credentials, Bearer/Basic headers, API keys, JWTs, and key-value secrets are redacted cleanly.
    #[test]
    fn redacts_all_credential_patterns_without_touching_safe_fields() {
        let raw = concat!(
            "Proxy https://alice:supersecret@proxy.example.com:8443/v1 failed; ",
            "Authorization: Bearer tok_1234567890abcdef and Basic dXNlcjpwYXNz; ",
            "Authorization: Token custom_tok_xyz and Bearer abc; ",
            "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456; ",
            "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart12345; ",
            "x=sk-proj-assignedsecret9876543210; ",
            "{\"api_key\": \"raw-secret-val\", \"max_tokens\": 4096, \"token_count\": 12} ",
            "GITHUB_TOKEN=ghp_1234567890abcdefghij123456"
        );
        let redacted = redact_secrets(raw);
        assert!(redacted.contains("https://[REDACTED]@proxy.example.com:8443/v1"));
        assert!(redacted.contains("Bearer [REDACTED]"));
        assert!(redacted.contains("Basic [REDACTED]"));
        assert!(redacted.contains("Authorization: Token [REDACTED]"));
        assert!(redacted.contains("\"api_key\": \"[REDACTED]\""));
        assert!(redacted.contains("GITHUB_TOKEN=[REDACTED]"));
        assert!(redacted.contains("\"max_tokens\": 4096"));
        assert!(redacted.contains("\"token_count\": 12"));
        for leaked in [
            "alice:supersecret",
            "tok_1234567890abcdef",
            "dXNlcjpwYXNz",
            "sk-ant-api03",
            "sk-proj-assignedsecret9876543210",
            "eyJhbGciOiJIUzI1NiJ9",
            "raw-secret-val",
            "ghp_1234567890",
            "custom_tok_xyz",
            "Bearer abc",
        ] {
            assert!(!redacted.contains(leaked), "secret leaked: {leaked}");
        }
        // Unambiguous multi-segment prefixes embedded after `_` or `-` (e.g. filenames) still redact.
        let embedded = redact_secrets("id_rsa_sk-ant-api03-secretvalue1234567890");
        assert!(!embedded.contains("sk-ant-"));
        assert!(embedded.contains("[REDACTED]"));
    }

    /// Verifies sensitive-key families, URL query params, and plural credential tokens are redacted
    /// while explicit LLM token-count/budget allowlist fields remain intact across casing conventions.
    #[test]
    fn enforces_sensitive_key_family_and_explicit_token_count_allowlist() {
        let raw = concat!(
            "https://api.example.com/v1/chat?api_key=sk_query_secret_123&model=gpt-5&access_token=tok_query_456&key=raw_qkey_789#sec ",
            "{\"access_tokens\": [\"at_1\", \"at_2\"], \"refresh_tokens\": \"rt_secret\", ",
            "\"session_tokens\": \"st_secret\", \"cookie\": \"sid=cookie_val_99\", ",
            "\"credential\": \"cred_secret_1\", \"dsn\": \"postgres://u:p@db/app\", ",
            "\"database_url\": \"mysql://admin:pass@host/db\", \"connection_string\": \"Server=my;Pwd=abc;\", ",
            "\"max_tokens\": 4096, \"budget_tokens\": 2048, \"maxTokens\": 8192, \"budget-tokens\": 1024, ",
            "\"input_tokens\": 120, \"output_tokens\": 340, \"prompt_tokens\": 100, \"completion_tokens\": 200, ",
            "\"total_tokens\": 460, \"reasoning_tokens\": 64, \"max_output_tokens\": 4096, ",
            "\"max_completion_tokens\": 4096, \"cache_read_input_tokens\": 50, ",
            "\"cache_creation_input_tokens\": 25, \"cacheReadInputTokens\": 12, \"tokenCount\": 99, ",
            "\"author\": \"alice\", \"tokenizer\": \"cl100k_base\"}"
        );
        let redacted = redact_secrets(raw);

        assert!(
            redacted.contains(
                "https://api.example.com/v1/chat?api_key=[REDACTED]&model=gpt-5&access_token=[REDACTED]&key=[REDACTED]#sec"
            ),
            "unexpected query redaction: {redacted}"
        );
        for preserved in [
            "\"max_tokens\": 4096",
            "\"budget_tokens\": 2048",
            "\"maxTokens\": 8192",
            "\"budget-tokens\": 1024",
            "\"input_tokens\": 120",
            "\"output_tokens\": 340",
            "\"prompt_tokens\": 100",
            "\"completion_tokens\": 200",
            "\"total_tokens\": 460",
            "\"reasoning_tokens\": 64",
            "\"max_output_tokens\": 4096",
            "\"max_completion_tokens\": 4096",
            "\"cache_read_input_tokens\": 50",
            "\"cache_creation_input_tokens\": 25",
            "\"cacheReadInputTokens\": 12",
            "\"tokenCount\": 99",
            "\"author\": \"alice\"",
            "\"tokenizer\": \"cl100k_base\"",
        ] {
            assert!(
                redacted.contains(preserved),
                "expected allowlisted field {preserved} in: {redacted}"
            );
        }
        for leaked in [
            "sk_query_secret_123",
            "tok_query_456",
            "raw_qkey_789",
            "at_1",
            "at_2",
            "rt_secret",
            "st_secret",
            "cookie_val_99",
            "cred_secret_1",
            "postgres://u:p@db/app",
            "mysql://admin:pass@host/db",
            "Server=my;Pwd=abc;",
        ] {
            assert!(
                !redacted.contains(leaked),
                "secret leaked: {leaked} in {redacted}"
            );
        }
    }

    /// Verifies standalone `npm_` access tokens are scrubbed without touching `npm_config_*` env vars,
    /// and explicit `known_secrets` entries are trimmed before literal replacement.
    #[test]
    fn redacts_npm_tokens_and_trimmed_explicit_secrets_without_false_positives() {
        let raw = concat!(
            "npm_config_user_agent=npm/10.0.0 ",
            "token_leak npm_1234567890abcdef1234567890abcdef1234 ",
            "custom=my-vault-value    indented"
        );
        let redacted = redact_secrets_with_values(
            raw,
            &["  my-vault-value  ".to_string(), "     ".to_string()],
        );
        assert!(redacted.contains("npm_config_user_agent=npm/10.0.0"));
        assert!(redacted.contains("    indented"));
        assert!(!redacted.contains("npm_1234567890abcdef1234567890abcdef1234"));
        assert!(!redacted.contains("my-vault-value"));
    }

    /// Verifies `Basic` redaction scrubs credential-like tokens while keeping prose phrases intact,
    /// and multi-line JSON secret fields within the 4 KiB window are scrubbed cleanly.
    #[test]
    fn redacts_multiline_json_secrets_and_preserves_basic_prose() {
        let raw = concat!(
            "Error: Basic authentication failed for realm; ",
            "Authorization: Basic dXNlcjpwYXNz and Basic alice:topsecret; ",
            "{\n  \"token\":\n    \"multiline_raw_secret_987654\"\n} ",
            r#"{\"api_key\":\"escaped_json_secret_abc\"}"#,
            " ",
            r#"{"access_tokens": ["at_trunc_1", "at_trunc_2""#,
            " Invalid JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart12345.",
            " Invalid key AKIAIOSFODNN7EXAMPLE. Invalid token npm_1234567890abcdef1234."
        );
        let redacted = redact_secrets(raw);
        assert!(
            redacted.contains("Basic authentication failed"),
            "prose must not be misclassified as Basic credentials: {redacted}"
        );
        assert!(
            redacted.contains("Authorization: Basic [REDACTED] and Basic [REDACTED]"),
            "Basic credential tokens must still be redacted: {redacted}"
        );
        for leaked in [
            "dXNlcjpwYXNz",
            "alice:topsecret",
            "multiline_raw_secret_987654",
            "escaped_json_secret_abc",
            "at_trunc_1",
            "at_trunc_2",
            "eyJhbGciOiJIUzI1NiJ9",
            "AKIAIOSFODNN7EXAMPLE",
            "npm_1234567890abcdef1234",
        ] {
            assert!(
                !redacted.contains(leaked),
                "secret token `{leaked}` leaked: {redacted}"
            );
        }
    }

    /// Verifies `UrlRedactionPolicy` enforces distinct semantics across Freeform, GitRemote, and ExtensionDeclaration modes.
    #[test]
    fn enforces_all_three_url_redaction_policies() {
        assert_eq!(
            redact_url(
                "Proxy https://alice:pass@proxy.example.com:8443/v1 failed",
                UrlRedactionPolicy::Freeform,
            ),
            "Proxy https://[REDACTED]@proxy.example.com:8443/v1 failed"
        );
        assert_eq!(
            redact_url(
                "https://ghp_secretToken123@github.com/Buktal/pamu.git",
                UrlRedactionPolicy::GitRemote,
            ),
            "https://[REDACTED]@github.com/Buktal/pamu.git"
        );
        assert_eq!(
            redact_url(
                "ssh://git@github.com/Buktal/pamu.git",
                UrlRedactionPolicy::GitRemote,
            ),
            "ssh://git@github.com/Buktal/pamu.git"
        );
        assert_eq!(
            redact_url(
                "ssh://alice:topsecret@git.example.com:22/org/repo.git",
                UrlRedactionPolicy::GitRemote,
            ),
            "ssh://[REDACTED]@git.example.com:22/org/repo.git"
        );
        assert_eq!(
            redact_url(
                "https://user:pass@${env:HOST}/mcp?token=1#frag",
                UrlRedactionPolicy::ExtensionDeclaration,
            ),
            "https://${env:HOST}/mcp"
        );
        assert_eq!(
            redact_url(
                "https://alice:pw@mcp.example.com:8443/v1/sse?api_key=abc#frag",
                UrlRedactionPolicy::ExtensionDeclaration,
            ),
            "https://mcp.example.com:8443/v1/sse"
        );
    }
}

mod paths {
    use super::super::paths::*;

    /// Verifies Windows drive, UNC, extended-prefix, non-ASCII, and POSIX absolute paths are
    /// replaced with `[PATH]` while trailing prose, slash commands, URLs, and relative fragments
    /// stay readable and intact.
    #[test]
    fn redacts_absolute_filesystem_paths_and_preserves_surrounding_prose() {
        // Quoted Windows path with spaces stays fully covered while keeping surrounding prose.
        let installer = "探测安装状态失败：无法启动安装进程：程序 \"C:\\Program Files\\Vendor App\\claude.exe\" 无法启动（os error 2）";
        assert_eq!(
            redact_absolute_paths(installer),
            "探测安装状态失败：无法启动安装进程：程序 \"[PATH]\" 无法启动（os error 2）"
        );

        // Unquoted Windows path with spaced directory segments redacts the path but keeps trailing English prose.
        let unquoted_spaced = r"failed to open C:\Program Files\Vendor App\claude.exe for reading";
        assert_eq!(
            redact_absolute_paths(unquoted_spaced),
            "failed to open [PATH] for reading"
        );
        // Extended-prefix followed by multi-byte UTF-8 must never panic on char boundary.
        assert_eq!(redact_absolute_paths(r"\\?\🚀"), r"\\?\🚀");
        // JSON/Debug-escaped Windows drive and UNC paths must be redacted cleanly.
        assert_eq!(
            redact_absolute_paths(r#"{"path":"C:\\Users\\Alice\\AppData\\settings.json"}"#),
            r#"{"path":"[PATH]"}"#
        );
        assert_eq!(
            redact_absolute_paths(r#""\\\\FILESERVER\\shared\\secret.txt""#),
            r#""[PATH]""#
        );

        // Non-ASCII (CJK) Windows path segments are fully redacted without leaking usernames.
        let unicode_win = r"无法读取 C:\Users\张三\项目\secret.txt 文件";
        assert_eq!(redact_absolute_paths(unicode_win), "无法读取 [PATH] 文件");

        // Win32 extended drive prefix and bare root are both redacted.
        assert_eq!(
            redact_absolute_paths(&format!("读取 {} 失败", r"\\?\C:\Users\Alice\config.toml")),
            "读取 [PATH] 失败"
        );
        assert_eq!(
            redact_absolute_paths(r"cannot stat \\?\C:\ now"),
            "cannot stat [PATH] now"
        );

        // Win32 extended UNC prefix (`\\?\UNC\server\share...`) is redacted.
        assert_eq!(
            redact_absolute_paths(r"failed to read \\?\UNC\FILESERVER\shared\secret.key now"),
            "failed to read [PATH] now"
        );
        assert_eq!(
            redact_absolute_paths(r"mount \\?\UNC\FILESERVER\shared failed"),
            "mount [PATH] failed"
        );

        // Plain UNC paths (full and bare share root) redact without swallowing trailing English prose.
        assert_eq!(
            redact_absolute_paths(r"cannot open \\FILESERVER\shared\secrets.txt for reading"),
            "cannot open [PATH] for reading"
        );
        assert_eq!(
            redact_absolute_paths(r"cannot open \\FILESERVER\shared for reading"),
            "cannot open [PATH] for reading"
        );

        // Two separate Windows/POSIX paths in one sentence stay distinct without bridging across prose.
        assert_eq!(
            redact_absolute_paths(r"copy C:\Users\Alice\a.txt to D:\Users\Bob\b.txt failed"),
            "copy [PATH] to [PATH] failed"
        );
        assert_eq!(
            redact_absolute_paths("copy /tmp/a.txt to /tmp/b.txt failed"),
            "copy [PATH] to [PATH] failed"
        );

        // Multi-segment POSIX paths (quoted and unquoted) redact while keeping trailing English prose.
        assert_eq!(
            redact_absolute_paths("找不到可执行的 claude：/Users/alice/.claude/local/claude"),
            "找不到可执行的 claude：[PATH]"
        );
        assert_eq!(
            redact_absolute_paths("failed to read /etc/a.toml due to permission denied"),
            "failed to read [PATH] due to permission denied"
        );
        assert_eq!(
            redact_absolute_paths("cannot run '/Users/Alice Smith/my app/bin' right now"),
            "cannot run '[PATH]' right now"
        );
        assert_eq!(
            redact_absolute_paths("写入 /var/log/pamu/run.log 失败"),
            "写入 [PATH] 失败"
        );
        assert_eq!(
            redact_absolute_paths("spawned process with cwd=/Users/alice/repo right now"),
            "spawned process with cwd=[PATH] right now"
        );
        assert_eq!(
            redact_absolute_paths("opened file:///Users/alice/repo/main.rs in editor"),
            "opened [PATH] in editor"
        );
        assert_eq!(
            redact_absolute_paths("opened file:///C:/Users/alice/repo/main.rs in editor"),
            "opened [PATH] in editor"
        );

        // URLs, slash commands, relative fragments, times, and plain prose stay unchanged.
        for readable in [
            "登录地址 https://accounts.google.com/o/oauth2/auth?client_id=abc 已打开",
            "请求被拒绝：https://api.example.com/v1/chat 返回 403",
            "请先执行 /plan 或 /compact 命令再继续",
            "检测到 and/or 组合与 12:30 时间戳",
            "单文件编辑保存超过 2 MiB 上限",
            "找不到 Provider 实例：claude-work",
        ] {
            assert_eq!(
                redact_absolute_paths(readable),
                readable,
                "readable text must stay unchanged: {readable}"
            );
        }
    }
}
