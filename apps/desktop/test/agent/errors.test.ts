/**
 * Unit tests for single-point IPC failure decoding, `CommandFailure` helpers,
 * and bilingual (`zh-CN` / `en-US`) error localization + `Pamu 错误编号` formatting.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { CommandFailureCode } from "@pamu/contracts";
import {
  CommandFailure,
  decodeCommandFailure,
  getCommandFailureCode,
  getCommandFailureErrorId,
  hasCommandFailureCode,
  isCommandFailure,
  isCommandFailureCode,
  isCommandFailureEnvelope,
} from "@/agent/errors";
import i18n, { extractErrorMessage, formatCommandFailureParts } from "@/i18n";

describe("CommandFailure single-point decoder and type guards", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  test("decodes structured CommandFailureEnvelope objects and JSON strings once without mutation", () => {
    const rawEnvelope = {
      code: "git_write_lease_busy",
      errorId: "550e8400-e29b-41d4-a716-446655440000",
      message: "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作",
    };

    expect(isCommandFailureCode(rawEnvelope.code)).toBe(true);
    expect(isCommandFailureCode("not_a_real_code")).toBe(false);
    expect(isCommandFailureEnvelope(rawEnvelope)).toBe(true);
    expect(isCommandFailureEnvelope({ code: "bogus", message: "x" })).toBe(
      false,
    );
    // The host always assigns an Error ID, so envelope payloads require it.
    expect(
      isCommandFailureEnvelope({ code: "terminal_not_found", message: "x" }),
    ).toBe(false);

    const decoded = decodeCommandFailure(rawEnvelope);
    expect(isCommandFailure(decoded)).toBe(true);
    expect(decoded).toBeInstanceOf(Error);
    expect(decoded.code).toBe("git_write_lease_busy");
    expect(decoded.errorId).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(decoded.message).toBe(rawEnvelope.message);

    // Passing an already-decoded CommandFailure returns the exact instance unchanged.
    expect(decodeCommandFailure(decoded)).toBe(decoded);

    // JSON-serialized envelope string also decodes cleanly.
    const fromJson = decodeCommandFailure(JSON.stringify(rawEnvelope));
    expect(fromJson.code).toBe("git_write_lease_busy");
    expect(fromJson.errorId).toBe("550e8400-e29b-41d4-a716-446655440000");

    expect(getCommandFailureCode(decoded)).toBe("git_write_lease_busy");
    expect(getCommandFailureErrorId(decoded)).toBe(
      "550e8400-e29b-41d4-a716-446655440000",
    );
    expect(hasCommandFailureCode(decoded, "git_write_lease_busy")).toBe(true);
    expect(hasCommandFailureCode(decoded, "disk_full")).toBe(false);
  });

  test("wraps arbitrary non-envelope rejections as unknown_failure", () => {
    const fromString = decodeCommandFailure("  unexpected transport error  ");
    expect(fromString.code).toBe("unknown_failure");
    expect(fromString.errorId).toBeNull();
    expect(fromString.message).toBe("unexpected transport error");

    const fromError = decodeCommandFailure(new Error("IPC channel closed"));
    expect(fromError.code).toBe("unknown_failure");
    expect(fromError.errorId).toBeNull();
    expect(fromError.message).toBe("IPC channel closed");

    const fromNull = decodeCommandFailure(null);
    expect(fromNull.code).toBe("unknown_failure");
    expect(fromNull.errorId).toBeNull();
    expect(fromNull.message).toBe("");
  });

  test("localizes high-frequency operational failure codes in zh-CN and en-US with correlated Pamu Error ID", async () => {
    const errorId = "123e4567-e89b-12d3-a456-426614174000";
    const diskFullError = new CommandFailure({
      code: "disk_full",
      errorId,
      message: "物理磁盘空间不足",
    });

    await i18n.changeLanguage("en-US");
    const enFormatted = extractErrorMessage(diskFullError);
    expect(enFormatted).toContain("disk space");
    expect(enFormatted).toContain(`Pamu Error ID: ${errorId}`);
    expect(enFormatted).not.toContain("物理磁盘");

    const enParts = formatCommandFailureParts(diskFullError);
    expect(enParts.code).toBe("disk_full");
    expect(enParts.errorId).toBe(errorId);
    expect(enParts.message).toContain("disk space");
    expect(enParts.message).not.toContain(errorId);

    await i18n.changeLanguage("zh-CN");
    const zhFormatted = extractErrorMessage(diskFullError);
    expect(zhFormatted).toContain("物理磁盘");
    expect(zhFormatted).toContain(`Pamu 错误编号：${errorId}`);

    // Low-level operational codes resolve via errors.codes.<code> + Pamu Error ID.
    await i18n.changeLanguage("en-US");
    const lowLevel = new CommandFailure({
      code: "io_error",
      errorId,
      message: "文件系统错误",
    });
    const lowLevelFormatted = extractErrorMessage(lowLevel);
    expect(lowLevelFormatted).toContain("Local file I/O failed");
    expect(lowLevelFormatted).toContain(`Pamu Error ID: ${errorId}`);
    expect(lowLevelFormatted).not.toContain("文件系统错误");

    // Unmapped future runtime codes fall back to the sanitized backend message + Pamu Error ID.
    const unmapped = new CommandFailure({
      code: "future_unmapped_code" as unknown as CommandFailureCode,
      errorId,
      message: "Sanitized host fallback",
    });
    expect(extractErrorMessage(unmapped)).toBe(
      `Sanitized host fallback\nPamu Error ID: ${errorId}`,
    );

    // Verify high-frequency operational & interactive codes render English copy in en-US without leaking Chinese fallback text.
    const localizedCodes = [
      "disk_full",
      "git_write_lease_busy",
      "terminal_execution_root_limit_reached",
      "terminal_global_limit_reached",
      "terminal_write_too_large",
      "terminal_not_found",
      "workspace_entry_not_found",
      "workspace_path_not_file",
      "invalid_workspace_reference",
      "attachment_count_limit_exceeded",
      "attachment_size_limit_exceeded",
      "archived_thread_read_only",
      "active_turn_cannot_archive",
      "request_closed",
      "turn_not_active",
      "workspace_has_threads",
      "provider_instance_deleted",
      "provider_instance_disabled",
      "worktree_not_managed",
      "worktree_workspace_limit_reached",
      "worktree_global_limit_reached",
      "worktree_invalid_start_ref",
      "worktree_start_ref_missing_subdir",
      "worktree_invalid_branch_name",
      "worktree_branch_already_exists",
      "worktree_branch_not_found",
      "worktree_branch_in_use",
      "worktree_create_timeout",
      "worktree_create_cancelled",
      "worktree_removing",
      "worktree_busy",
      "worktree_dirty",
      "worktree_locked",
      "worktree_has_submodules",
      "worktree_removal_failed",
      "checkpoint_not_found",
      "checkpoint_unavailable",
      "checkpoint_selection_empty",
      "checkpoint_conflict_confirmation_required",
      "checkpoint_restore_blocked",
      "checkpoint_restore_failed",
      "compaction_unsupported",
      "compaction_empty_thread",
      "compaction_already_queued",
      "compaction_in_progress",
      "compaction_timeout",
      "compaction_failed",
      "fork_unsupported",
      "fork_at_turn_unsupported",
      "fork_active_turn_blocked",
      "fork_source_instance_unavailable",
      "fork_source_binding_missing",
      "fork_timeout",
      "fork_failed",
      "native_session_list_unsupported",
      "native_session_scan_timeout",
      "native_session_external_lock_held",
      "native_session_not_found",
      "native_session_already_bound",
      "native_session_import_failed",
      "provider_switch_active_turn_blocked",
      "provider_switch_target_unavailable",
      "provider_switch_failed",
      "context_handoff_not_found",
      "session_operation_not_ready",
    ] as const;

    for (const code of localizedCodes) {
      const failure = new CommandFailure({
        code,
        errorId,
        message: "后端中文兜底摘要",
      });
      await i18n.changeLanguage("en-US");
      const enText = extractErrorMessage(failure);
      expect(enText).toBeTruthy();
      expect(enText).not.toContain("后端中文兜底摘要");
      expect(enText).toContain(`Pamu Error ID: ${errorId}`);

      await i18n.changeLanguage("zh-CN");
      const zhText = extractErrorMessage(failure);
      expect(zhText).toBeTruthy();
      expect(zhText).not.toContain("后端中文兜底摘要");
      expect(zhText).toContain(`Pamu 错误编号：${errorId}`);
    }
  });
});
