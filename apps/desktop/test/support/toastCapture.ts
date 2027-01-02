/**
 * Test-only toast observer subscribing directly to `appToastManager` instead of production mirror state.
 * Mounts the toast host by default so `appToast.*` emissions flow synchronously through Base UI's manager.
 */
import type { CommandFailureEnvelope } from "@pamu/contracts";
import { isCommandFailureEnvelope } from "@/agent/errors";
import {
  type AppToastTone,
  appToastManager,
  mountToastHost,
  unmountToastHost,
} from "@/state";

export interface CapturedToastData {
  tone: AppToastTone;
  errorKey?: string;
  infoKey?: string;
  infoParams?: Record<string, string | number>;
  failureEnvelope?: CommandFailureEnvelope;
  action?: { label: string; onClick: () => void };
}

export interface CapturedToast {
  id: string;
  description: string;
  timeout: number | undefined;
  type: string | undefined;
  data: CapturedToastData | undefined;
}

export interface ToastCapture {
  readonly toasts: readonly CapturedToast[];
  latestNotice: () => string | null;
  latestError: () => string | null;
  latestErrorKey: () => string | null;
  clear: () => void;
  dispose: () => void;
}

// Type guard validating non-null plain object records from Base UI toast manager payloads.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Narrows an optional toast tone field from an emitted Base UI event payload.
function readTone(value: unknown): AppToastTone | undefined {
  if (value === "success" || value === "info" || value === "error") {
    return value;
  }
  return undefined;
}

// Narrows an optional CommandFailureEnvelope attached to error toast metadata.
function readFailureEnvelope(
  value: unknown,
): CommandFailureEnvelope | undefined {
  if (!isCommandFailureEnvelope(value)) return undefined;
  return {
    code: value.code,
    errorId: value.errorId,
    detail: value.detail,
  };
}

// Narrows an optional action button descriptor attached to toast metadata.
function readAction(
  value: unknown,
): { label: string; onClick: () => void } | undefined {
  if (!isRecord(value)) return undefined;
  const handler = value.onClick;
  if (typeof value.label === "string" && typeof handler === "function") {
    return {
      label: value.label,
      onClick: () => {
        handler();
      },
    };
  }
  return undefined;
}

// Narrows an optional interpolation parameter record attached to informational toast metadata.
function readInfoParams(
  value: unknown,
): Record<string, string | number> | undefined {
  if (!isRecord(value)) return undefined;
  const params: Record<string, string | number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" || typeof entry === "number") {
      params[key] = entry;
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

// Extracts typed toast metadata from an emitted Base UI toast payload.
function readToastData(value: unknown): CapturedToastData | undefined {
  if (!isRecord(value)) return undefined;
  const tone = readTone(value.tone);
  if (!tone) return undefined;
  return {
    tone,
    errorKey: typeof value.errorKey === "string" ? value.errorKey : undefined,
    infoKey: typeof value.infoKey === "string" ? value.infoKey : undefined,
    infoParams: readInfoParams(value.infoParams),
    failureEnvelope: readFailureEnvelope(value.failureEnvelope),
    action: readAction(value.action),
  };
}

// Subscribes directly to `appToastManager` to observe real emitted toasts in unit tests.
export function createToastCapture(options?: {
  mountHost?: boolean;
}): ToastCapture {
  const shouldMount = options?.mountHost ?? true;
  const captured: CapturedToast[] = [];
  let latestNotice: string | null = null;
  let latestError: string | null = null;
  let latestErrorKey: string | null = null;

  const unsubscribe = appToastManager[" subscribe"]((event) => {
    const raw: unknown = event.options;
    if (event.action === "close") {
      if (!isRecord(raw) || raw.id === undefined) {
        captured.length = 0;
        latestNotice = null;
        latestError = null;
        latestErrorKey = null;
      }
      return;
    }
    if (event.action !== "add" || !isRecord(raw)) return;

    const description =
      typeof raw.description === "string" ? raw.description : "";
    const data = readToastData(raw.data);
    captured.push({
      id: typeof raw.id === "string" ? raw.id : "",
      description,
      timeout: typeof raw.timeout === "number" ? raw.timeout : undefined,
      type: typeof raw.type === "string" ? raw.type : undefined,
      data,
    });

    if (data?.tone === "error") {
      if (description.length > 0) {
        latestError = description;
        latestErrorKey = null;
      } else {
        latestError = null;
        latestErrorKey = data.errorKey ?? null;
      }
    } else if (description.length > 0) {
      latestNotice = description;
    }
  });

  if (shouldMount) {
    mountToastHost();
  }

  let disposed = false;
  return {
    get toasts() {
      return captured;
    },
    latestNotice: () => latestNotice,
    latestError: () => latestError,
    latestErrorKey: () => latestErrorKey,
    clear: () => {
      captured.length = 0;
      latestNotice = null;
      latestError = null;
      latestErrorKey = null;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      if (shouldMount) {
        unmountToastHost();
      }
    },
  };
}
