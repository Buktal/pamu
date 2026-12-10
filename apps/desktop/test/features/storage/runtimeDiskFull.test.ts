/**
 * Wire and rendering acceptance for runtime physical disk-full status.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { RuntimeDiskFullStatus } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { isRuntimeDiskFullStatus } from "@/agent/eventGuards";
import {
  DISK_FULL_STATUS_QUERY_KEY,
  RuntimeDiskFullBanner,
} from "@/features/storage";
import {
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

describe("Runtime disk-full banner", () => {
  afterEach(() => {
    resetTestTransports();
  });

  test("isRuntimeDiskFullStatus validates wire event payloads and RuntimeDiskFullBanner renders when full", () => {
    const channel = createEventChannel<RuntimeDiskFullStatus>();
    installTestTransports({
      shell: {
        getDiskFullStatus: async () => ({
          diskFull: true,
          message: "Disk full",
          requiredBytes: null,
          availableBytes: 4096,
          detectedAtMs: 1_765_000_000_000,
        }),
        subscribeDiskFull: channel.subscribe,
      },
    });

    expect(
      isRuntimeDiskFullStatus({
        diskFull: true,
        message: "Disk full",
        requiredBytes: null,
        availableBytes: 4096,
        detectedAtMs: 1_765_000_000_000,
      }),
    ).toBe(true);
    expect(isRuntimeDiskFullStatus({ diskFull: "yes" })).toBe(false);

    const queryClient = new QueryClient();
    queryClient.setQueryData<RuntimeDiskFullStatus>(
      DISK_FULL_STATUS_QUERY_KEY,
      {
        diskFull: true,
        message: "Physical disk full",
        requiredBytes: null,
        availableBytes: 4096,
        detectedAtMs: 1_765_000_000_000,
      },
    );

    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(RuntimeDiskFullBanner),
      ),
    );
    expect(html).toContain('data-testid="runtime-disk-full-banner"');
    expect(html).toContain('data-testid="disk-full-export-snapshot"');
    expect(html).toContain('data-testid="disk-full-open-data-backup"');
    expect(html).toContain('data-testid="disk-full-retry-check"');

    // When diskFull is false, banner renders nothing.
    queryClient.setQueryData<RuntimeDiskFullStatus>(
      DISK_FULL_STATUS_QUERY_KEY,
      {
        diskFull: false,
        message: null,
        requiredBytes: null,
        availableBytes: null,
        detectedAtMs: null,
      },
    );
    const clearedHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(RuntimeDiskFullBanner),
      ),
    );
    expect(clearedHtml).toBe("");
  });
});
