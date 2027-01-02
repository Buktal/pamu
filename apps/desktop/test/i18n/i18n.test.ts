/**
 * Per-domain localization integrity and shortcut-registry tests.
 * Verifies non-overlapping domain section ownership, registry-to-runtime assembly parity,
 * exact zh-CN / en-US key and interpolation parity within each domain bundle, leaf-only
 * `isTranslationKey` narrowing, Chinese "线程" terminology consistency, and conflict-free
 * shortcut definitions. Static and dynamic `t(...)` key resolution is enforced at compile time
 * via i18next `CustomTypeOptions` in `apps/desktop/ui/i18n/index.ts`.
 */
import { describe, expect, test } from "bun:test";
import type {
  CliGuidanceChannelKind,
  CliGuidanceTemplateKind,
  CommandFailureCode,
  UpdaterMessageCode,
} from "@pamu/contracts";
import {
  getCliGuidanceChannelKey,
  getCliGuidanceTemplateKey,
} from "@/features/providers/cliGuidanceFormat";
import { getUpdaterMessageCodeKey } from "@/features/settings/updater/updaterFormat";
import i18n, {
  DOMAIN_LOCALE_BUNDLES,
  isTranslationKey,
  localizeCliBrokenReason,
  localizeElicitationOption,
  parseMcpConfirmationTitle,
  resolveLocale,
  type TranslationKey,
  type TranslationParams,
} from "@/i18n";
import { APP_SHORTCUTS } from "@/lib/shortcuts";

// Flattens a nested i18n translation resource tree into dotted `section.key` leaf entries.
function flattenBundle(
  bundle: Record<string, unknown>,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(bundle)) {
    const dotted = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenBundle(value as Record<string, unknown>, dotted, out);
    } else if (typeof value === "string") {
      out[dotted] = value;
    }
  }
  return out;
}

// Extracts sorted `{{placeholder}}` variable names from an i18next template string.
function extractPlaceholders(template: string): string[] {
  const matches = new Set<string>();
  for (const match of template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
    if (match[1]) matches.add(match[1]);
  }
  return [...matches].sort();
}

// Removes `{{placeholder}}` interpolation tokens before checking user-facing wording.
function stripPlaceholders(template: string): string {
  return template.replace(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g, "");
}

const BANNED_ZH_LAYER_B =
  /线程|轮次|Provider|原生会话|执行根目录|受管 Worktree|系统宿主|桌面宿主|游离 HEAD|将在后续版本接入|将在后续步骤接入|数据与存储|重置凭据库|Providers（智能体市场）|子 Agent|SQLite|原生内联|ACP Registry payload/i;
const BANNED_EN_LAYER_B =
  /\b(thread|threads|turn|turns|provider|providers|native session|execution root|managed worktree|desktop host|fail-closed|redacted stderr|schema version|subprocess tree|pagination cursor|SQLite|native inline|over-cap|exit code is 0)\b|Data & Storage|Reset credential vault|Providers \(Agent Marketplace\)|ACP Registry payload/i;

// Documented key-level allowlist for legitimate external domain terms that overlap with Layer A words.
const LAYER_B_TERMINOLOGY_ALLOWLIST: Readonly<
  Record<"zh-CN" | "en-US", ReadonlySet<string>>
> = {
  "zh-CN": new Set([
    // GitHub pull request review threads ("评论线程"), not Pamu Thread.
    "pullRequests.reviewThreadsTruncatedNotice",
    // Literal Pi CLI flag `--provider`.
    "provider.diagPiArgsProviderNeedsModel",
  ]),
  "en-US": new Set([
    // GitHub pull request review threads, not Pamu Thread.
    "pullRequests.reviewThreadsTruncatedNotice",
    // Literal Pi CLI flag `--provider`.
    "provider.diagPiArgsProviderNeedsModel",
    // External API service provider label ("自定义服务商"), not Pamu Provider runtime.
    "provider.authLabelCustomProvider",
    // English verb "Turn ... on or off" in switch aria-labels, not Pamu Turn.
    "extensions.toggleUserSkillLabel",
    "extensions.toggleWorkspaceSkillLabel",
    "extensions.mcp.toggleAriaLabel",
  ]),
};

// Scans a domain bundle dictionary for forbidden Layer-A or backend jargon outside the allowlist.
function findLayerBTerminologyViolations(
  bundles: Record<
    string,
    {
      readonly "zh-CN": Record<string, unknown>;
      readonly "en-US": Record<string, unknown>;
    }
  >,
): {
  zhViolations: string[];
  enViolations: string[];
  seenZhKeys: Set<string>;
  seenEnKeys: Set<string>;
} {
  const zhViolations: string[] = [];
  const enViolations: string[] = [];
  const seenZhKeys = new Set<string>();
  const seenEnKeys = new Set<string>();

  for (const [domainName, bundle] of Object.entries(bundles)) {
    const domainZh = flattenBundle(bundle["zh-CN"]);
    const domainEn = flattenBundle(bundle["en-US"]);

    for (const [key, value] of Object.entries(domainZh)) {
      seenZhKeys.add(key);
      if (LAYER_B_TERMINOLOGY_ALLOWLIST["zh-CN"].has(key)) continue;
      if (BANNED_ZH_LAYER_B.test(stripPlaceholders(value))) {
        zhViolations.push(`${domainName}:zh-CN:${key}: ${value}`);
      }
    }

    for (const [key, value] of Object.entries(domainEn)) {
      seenEnKeys.add(key);
      if (LAYER_B_TERMINOLOGY_ALLOWLIST["en-US"].has(key)) continue;
      if (BANNED_EN_LAYER_B.test(stripPlaceholders(value))) {
        enViolations.push(`${domainName}:en-US:${key}: ${value}`);
      }
    }
  }

  return { zhViolations, enViolations, seenZhKeys, seenEnKeys };
}

describe("i18n domain locality, parity, and terminology", () => {
  const zhRaw = i18n.getResourceBundle("zh-CN", "translation") as Record<
    string,
    unknown
  >;
  const enRaw = i18n.getResourceBundle("en-US", "translation") as Record<
    string,
    unknown
  >;
  const zhBundle = flattenBundle(zhRaw);

  test("assigns every top-level resource section to exactly one domain bundle and assembles all of them", () => {
    const owners = new Map<string, string>();
    const duplicates: string[] = [];

    for (const [domainName, bundle] of Object.entries(DOMAIN_LOCALE_BUNDLES)) {
      const zhSections = Object.keys(bundle["zh-CN"]).sort();
      const enSections = Object.keys(bundle["en-US"]).sort();
      expect(zhSections).toEqual(enSections);

      for (const section of zhSections) {
        const existingOwner = owners.get(section);
        if (existingOwner) {
          duplicates.push(`${section}: ${existingOwner} vs ${domainName}`);
        } else {
          owners.set(section, domainName);
        }
      }
    }

    expect(duplicates).toEqual([]);
    const registeredSections = [...owners.keys()].sort();
    expect(Object.keys(zhRaw).sort()).toEqual(registeredSections);
    expect(Object.keys(enRaw).sort()).toEqual(registeredSections);
  });

  test("maintains exact key and interpolation placeholder parity within every domain bundle", () => {
    const placeholderMismatches: string[] = [];
    const emptyEntries: string[] = [];

    for (const [domainName, bundle] of Object.entries(DOMAIN_LOCALE_BUNDLES)) {
      const domainZh = flattenBundle(bundle["zh-CN"]);
      const domainEn = flattenBundle(bundle["en-US"]);
      const zhKeys = Object.keys(domainZh).sort();
      const enKeys = Object.keys(domainEn).sort();

      expect(zhKeys).toEqual(enKeys);

      for (const key of zhKeys) {
        const zhVal = domainZh[key] ?? "";
        const enVal = domainEn[key] ?? "";
        if (zhVal.trim().length === 0) {
          emptyEntries.push(`${domainName}:zh-CN:${key}`);
        }
        if (enVal.trim().length === 0) {
          emptyEntries.push(`${domainName}:en-US:${key}`);
        }
        const zhVars = extractPlaceholders(zhVal);
        const enVars = extractPlaceholders(enVal);
        if (zhVars.join(",") !== enVars.join(",")) {
          placeholderMismatches.push(
            `${domainName}:${key} (zh=[${zhVars.join(",")}], en=[${enVars.join(",")}])`,
          );
        }
      }
    }

    expect(emptyEntries).toEqual([]);
    expect(placeholderMismatches).toEqual([]);
  });

  test("narrows only leaf translation keys in isTranslationKey and rejects branch objects", () => {
    expect(isTranslationKey("errors.codes.unknown_provider")).toBe(true);
    expect(isTranslationKey("composer.slashSectionTitle")).toBe(true);
    expect(isTranslationKey("errors")).toBe(false);
    expect(isTranslationKey("errors.codes")).toBe(false);
    expect(isTranslationKey("errors.codes.not_a_real_code")).toBe(false);
  });

  test("uses consistent zh-CN user-facing copy without leaking 会话 outside 终端会话", () => {
    const leakedKeys = Object.entries(zhBundle)
      .filter(([, value]) => {
        const stripped = value.replace(/终端会话/g, "");
        return stripped.includes("会话");
      })
      .map(([key, value]) => `${key}: ${value}`);
    expect(leakedKeys).toEqual([]);
  });

  test("enforces Layer-B vocabulary and excludes backend jargon across all domain bundles", () => {
    const { zhViolations, enViolations, seenZhKeys, seenEnKeys } =
      findLayerBTerminologyViolations(DOMAIN_LOCALE_BUNDLES);

    for (const key of LAYER_B_TERMINOLOGY_ALLOWLIST["zh-CN"]) {
      expect(seenZhKeys.has(key)).toBe(true);
    }
    for (const key of LAYER_B_TERMINOLOGY_ALLOWLIST["en-US"]) {
      expect(seenEnKeys.has(key)).toBe(true);
    }

    expect(zhViolations).toEqual([]);
    expect(enViolations).toEqual([]);
  });

  test("flags forbidden Layer-A and backend terms on non-allowlisted keys with key and value", () => {
    const { zhViolations, enViolations } = findLayerBTerminologyViolations({
      sample: {
        "zh-CN": {
          demo: {
            providerLeak: "请检查 Provider 配置",
            sqliteLeak: "无法打开 SQLite 快照",
            nativeSessionLeak: "尚未绑定原生会话",
            placeholderOnly: "正在连接 {{provider}}",
          },
        },
        "en-US": {
          demo: {
            providerLeak: "Open Provider settings",
            executionRootLeak: "Already running in this execution root",
            nativeSessionLeak: "No bound native session",
            sqliteLeak: "Failed SQLite integrity check",
            placeholderOnly: "Connecting to {{provider}}",
          },
        },
      },
    });

    expect(zhViolations).toEqual([
      "sample:zh-CN:demo.providerLeak: 请检查 Provider 配置",
      "sample:zh-CN:demo.sqliteLeak: 无法打开 SQLite 快照",
      "sample:zh-CN:demo.nativeSessionLeak: 尚未绑定原生会话",
    ]);
    expect(enViolations).toEqual([
      "sample:en-US:demo.providerLeak: Open Provider settings",
      "sample:en-US:demo.executionRootLeak: Already running in this execution root",
      "sample:en-US:demo.nativeSessionLeak: No bound native session",
      "sample:en-US:demo.sqliteLeak: Failed SQLite integrity check",
    ]);
  });

  test("keeps the errors bundle free of legacy units/punctuation and uses updated navigation paths", () => {
    const errorsZh = flattenBundle(DOMAIN_LOCALE_BUNDLES.errors["zh-CN"]);
    const errorsEn = flattenBundle(DOMAIN_LOCALE_BUNDLES.errors["en-US"]);

    const bannedStyle = /\b(KiB|MiB|GiB)\b|->|\.\.\./;

    const zhViolations = Object.entries(errorsZh)
      .filter(([, value]) => bannedStyle.test(value))
      .map(([key, value]) => `${key}: ${value}`);
    const enViolations = Object.entries(errorsEn)
      .filter(([, value]) => bannedStyle.test(value))
      .map(([key, value]) => `${key}: ${value}`);

    expect(zhViolations).toEqual([]);
    expect(enViolations).toEqual([]);
    expect(errorsZh["errors.codes.credential_vault_unreadable"]).toContain(
      "设置 → 数据与备份 → 清除凭据",
    );
    expect(errorsEn["errors.codes.credential_vault_unreadable"]).toContain(
      "Settings → Data & backup → Clear credentials",
    );
    expect(errorsZh["errors.codes.marketplace_agent_not_found"]).toContain(
      "设置 → 智能体市场",
    );
    expect(errorsEn["errors.codes.marketplace_agent_not_found"]).toContain(
      "Settings → Agent Marketplace",
    );
  });

  test("localizes known backend CLI reasons, adapter notices, and elicitation options with safe fallback", () => {
    const translate = (locale: "zh-CN" | "en-US") => {
      const fixed = i18n.getFixedT(locale);
      return (key: TranslationKey, params?: TranslationParams) =>
        params ? String(fixed(key, params)) : String(fixed(key));
    };
    const tZh = translate("zh-CN");
    const tEn = translate("en-US");

    expect(localizeCliBrokenReason("CLI version check timed out", tZh)).toBe(
      "检测命令行版本超时，请检查该工具能否正常运行。",
    );
    expect(
      localizeCliBrokenReason("CLI version check failed (exit status: 1)", tZh),
    ).toBe("检测命令行版本失败（exit status: 1）。");
    expect(
      localizeCliBrokenReason(
        "CLI version check failed: permission denied",
        tZh,
      ),
    ).toBe("检测命令行版本失败：permission denied");
    expect(
      localizeCliBrokenReason("Failed to launch CLI: not found", tZh),
    ).toBe("无法启动该命令行工具：not found");
    expect(localizeCliBrokenReason("Could not find node on PATH", tZh)).toBe(
      "未在 PATH 中找到 Node.js，请先安装 Node.js。",
    );
    expect(localizeCliBrokenReason("CLI is missing stdout", tZh)).toBe(
      "无法读取命令行工具的输出。",
    );
    expect(
      localizeCliBrokenReason("Managed subprocess limit reached", tZh),
    ).toBe("同时运行的后台工具数量已达上限，请稍后再试。");
    expect(localizeCliBrokenReason("Some custom tool error", tZh)).toBe(
      "Some custom tool error",
    );

    expect(localizeElicitationOption("Yes", tZh)).toBe("是");
    expect(localizeElicitationOption("No", tZh)).toBe("否");
    expect(localizeElicitationOption("Allow", tZh)).toBe("确认继续");
    expect(localizeElicitationOption("Decline", tZh)).toBe("拒绝");
    expect(localizeElicitationOption("Yes", tEn)).toBe("Yes");
    expect(localizeElicitationOption("No", tEn)).toBe("No");
    expect(localizeElicitationOption("Allow", tEn)).toBe("Confirm");
    expect(localizeElicitationOption("Decline", tEn)).toBe("Decline");
    expect(localizeElicitationOption("Maybe", tZh)).toBe("Maybe");

    expect(parseMcpConfirmationTitle("MCP confirmation (github)")).toEqual({
      serverName: "github",
      customTitle: null,
    });
    expect(parseMcpConfirmationTitle("MCP confirmation")).toEqual({
      serverName: null,
      customTitle: null,
    });
    expect(parseMcpConfirmationTitle("Custom OAuth prompt")).toEqual({
      serverName: null,
      customTitle: "Custom OAuth prompt",
    });
  });

  test("registers all application shortcuts without key-combo conflicts", () => {
    const seenCombos = new Map<string, string>();
    const conflicts: string[] = [];

    for (const spec of APP_SHORTCUTS) {
      const combo = `${spec.requiresMod ? "Mod+" : ""}${spec.requiresAlt ? "Alt+" : ""}${spec.requiresShift ? "Shift+" : ""}${spec.key.toLowerCase()}`;
      const existing = seenCombos.get(combo);
      if (existing) {
        conflicts.push(`${combo}: ${existing} vs ${spec.id}`);
      } else {
        seenCombos.set(combo, spec.id);
      }
    }

    expect(conflicts).toEqual([]);
  });

  test("covers newly added CommandFailureCode entries and omits retired workspace_file_too_large", () => {
    const addedCodes = [
      "provider_instance_invalid",
      "provider_auth_failed",
      "invalid_path",
      "unexpected_session",
      "database_error",
      "io_error",
      "git_command_failed",
      "terminal_spawn_failed",
      "diagnostic_bundle_failed",
      "invalid_settings",
      "settings_io_error",
      "host_open_failed",
      "dialog_failed",
      "subscription_conflict",
      "subscription_state_unavailable",
      "host_command_failed",
      "unknown_failure",
    ];
    for (const code of addedCodes) {
      expect(isTranslationKey(`errors.codes.${code}`)).toBe(true);
    }
    expect(isTranslationKey("errors.codes.workspace_file_too_large")).toBe(
      false,
    );
  });

  test("resolves language='system' with the exact same zh* -> zh-CN / else -> en-US fallback as the Rust host", () => {
    expect(resolveLocale("zh-cn", "en-US")).toBe("zh-CN");
    expect(resolveLocale("en-us", "zh-CN")).toBe("en-US");
    expect(resolveLocale("system", "zh-CN")).toBe("zh-CN");
    expect(resolveLocale("system", "zh-Hans-CN")).toBe("zh-CN");
    expect(resolveLocale("system", "zh-TW")).toBe("zh-CN");
    expect(resolveLocale("system", "  ZH_hk  ")).toBe("zh-CN");
    expect(resolveLocale("system", "en-US")).toBe("en-US");
    expect(resolveLocale("system", "ja-JP")).toBe("en-US");
    expect(resolveLocale("system", "de-DE")).toBe("en-US");
    expect(resolveLocale("system", "")).toBe("en-US");
    expect(resolveLocale("system", null)).toBe("en-US");
  });

  test("renders all structured updater, backup validation, and CLI guidance codes bilingually with zero CJK in en-US", () => {
    const enBundle = flattenBundle(enRaw);
    const cjkPattern = /[一-鿿]/;

    const backupCodes: CommandFailureCode[] = [
      "backup_file_unreadable",
      "backup_path_not_regular_file",
      "backup_file_truncated",
      "backup_file_too_large",
      "backup_invalid_magic",
      "backup_sqlite_open_failed",
      "backup_incompatible_version",
      "backup_integrity_check_failed",
      "backup_missing_baseline_tables",
    ];
    for (const code of backupCodes) {
      const key = `errors.codes.${code}`;
      expect(isTranslationKey(key)).toBe(true);
      expect(zhBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(enBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(cjkPattern.test(enBundle[key] ?? "")).toBe(false);
    }

    const updaterCodes: UpdaterMessageCode[] = [
      "disabled_by_env",
      "endpoint_invalid_url",
      "endpoint_https_required",
      "endpoint_embedded_credentials",
      "check_failed",
      "download_failed",
      "download_size_exceeded",
      "download_timeout",
      "signature_verification_failed",
      "data_action_in_progress",
      "version_withdrawn",
      "version_superseded",
      "host_exiting",
      "install_failed",
      "install_failed_post_settlement",
    ];
    for (const code of updaterCodes) {
      const key = getUpdaterMessageCodeKey(code);
      expect(zhBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(enBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(cjkPattern.test(enBundle[key] ?? "")).toBe(false);
    }

    const channelKinds: CliGuidanceChannelKind[] = [
      "official_power_shell",
      "official_shell",
      "cli_self_update",
      "official_docs",
      "npm_global",
      "open_code_cli",
      "npm_npx",
      "uv_tool",
      "official_website",
    ];
    for (const kind of channelKinds) {
      const key = getCliGuidanceChannelKey(kind);
      expect(zhBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(enBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(cjkPattern.test(enBundle[key] ?? "")).toBe(false);
    }

    const templateKinds: CliGuidanceTemplateKind[] = [
      "claude_install_power_shell",
      "claude_install_shell",
      "claude_upgrade",
      "claude_uninstall",
      "codex_install",
      "codex_upgrade",
      "codex_uninstall",
      "antigravity_install_power_shell",
      "antigravity_install_shell",
      "antigravity_uninstall",
      "open_code_install_power_shell",
      "open_code_install_shell",
      "open_code_upgrade",
      "open_code_uninstall",
      "pi_install",
      "pi_upgrade",
      "pi_uninstall",
      "registry_npx_install",
      "registry_npx_upgrade",
      "registry_npx_uninstall",
      "registry_uvx_install",
      "registry_uvx_upgrade",
      "registry_uvx_uninstall",
      "registry_binary_website",
    ];
    for (const kind of templateKinds) {
      const key = getCliGuidanceTemplateKey(kind);
      expect(zhBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(enBundle[key]?.trim().length).toBeGreaterThan(0);
      expect(cjkPattern.test(enBundle[key] ?? "")).toBe(false);
    }
  });
});
