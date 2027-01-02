/**
 * Shared lifecycle helpers for stateless AI Git text generation requests
 * (commit messages and pull request drafts), covering request tracking,
 * provider context resolution, staleness gating, cancellation, and error filtering.
 */

import { cancelTextGeneration } from "@/agent/client";
import { isCommandFailure } from "@/agent/errors";
import { extractErrorMessage } from "@/i18n";
import {
  type ActiveGenerationProviderContext,
  resolveActiveGenerationProviderContext,
} from "./generationProviderContext";

interface RunStatelessTextGenerationOptions<TResult> {
  onStart: (requestId: string) => void;
  run: (
    requestId: string,
    providerContext: ActiveGenerationProviderContext,
  ) => Promise<TResult>;
  isCurrent: (requestId: string) => boolean;
  onSuccess: (result: TResult) => void;
  onError: (errorMessage: string | null) => void;
  fallbackErrorMessage: string;
}

// Cancels an active stateless AI text generation request on the host without throwing.
export function cancelStatelessTextGeneration(
  requestId: string | null,
  onClear?: () => void,
): void {
  if (!requestId) return;
  onClear?.();
  void cancelTextGeneration(requestId).catch(() => {});
}

// Runs a stateless AI text generation request with UUID tracking, staleness guards, and cancellation filtering.
export async function runStatelessTextGeneration<TResult>(
  options: RunStatelessTextGenerationOptions<TResult>,
): Promise<boolean> {
  const requestId = crypto.randomUUID();
  const providerContext = resolveActiveGenerationProviderContext();
  options.onStart(requestId);
  try {
    const result = await options.run(requestId, providerContext);
    if (!options.isCurrent(requestId)) {
      return false;
    }
    options.onSuccess(result);
    return true;
  } catch (error) {
    if (!options.isCurrent(requestId)) {
      return false;
    }
    const cancelled =
      isCommandFailure(error) && error.code === "text_generation_cancelled";
    options.onError(
      cancelled
        ? null
        : extractErrorMessage(error) || options.fallbackErrorMessage,
    );
    return false;
  }
}
