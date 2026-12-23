/**
 * Positive and negative fixture tests for `.dependency-cruiser.cjs` verifying that
 * doNotFollow keeps forbidden boundary edges visible for test imports, UI primitives,
 * and `@tauri-apps/api/*` outside `apps/desktop/ui/agent/bridge.ts`.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { REPO_ROOT, useTempDirFactory, writeFixture } from "./support";

const DEPCRUISE_PKG_PATH = path.join(
  REPO_ROOT,
  "node_modules",
  "dependency-cruiser",
  "package.json",
);
const DEPCRUISE_PKG = JSON.parse(
  fs.readFileSync(DEPCRUISE_PKG_PATH, "utf8"),
) as { bin: { depcruise: string } };
const DEPCRUISE_BIN = path.resolve(
  path.dirname(DEPCRUISE_PKG_PATH),
  DEPCRUISE_PKG.bin.depcruise,
);
const DEPCRUISE_CONFIG = path.join(REPO_ROOT, ".dependency-cruiser.cjs");
const makeTempDir = useTempDirFactory("pamu-depcruise-");

// Creates an isolated workspace root mirroring apps/desktop package imports and tsconfig aliases.
function makeSyntheticWorkspace(): string {
  const root = makeTempDir();
  const write = (rel: string, content: string) =>
    writeFixture(root, rel, content);
  write(
    "apps/desktop/package.json",
    JSON.stringify({
      name: "@pamu/desktop",
      type: "module",
      imports: { "#test/*": "./test/*.ts" },
    }),
  );
  write(
    "apps/desktop/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        paths: {
          "@/*": ["./ui/*"],
        },
      },
    }),
  );
  write(
    "apps/desktop/ui/components/ui/button.tsx",
    "export const Button = () => null;\n",
  );
  write("apps/desktop/test/helper.ts", "export const makeFixture = () => 1;\n");
  write(
    "apps/desktop/ui/agent/bridge.ts",
    'import { listen } from "@tauri-apps/api/event";\nexport const ok = listen;\n',
  );
  return root;
}

describe(".dependency-cruiser.cjs", () => {
  test("blocks ui/lib imports from #test/*, @/components/ui/*, and @tauri-apps/api/* while allowing agent/bridge.ts", () => {
    const root = makeSyntheticWorkspace();
    const probePath = path.join(root, "apps/desktop/ui/lib/probe.ts");
    fs.mkdirSync(path.dirname(probePath), { recursive: true });
    fs.writeFileSync(
      probePath,
      [
        'import { makeFixture } from "#test/helper";',
        'import { Button } from "@/components/ui/button";',
        'import { listen } from "@tauri-apps/api/event";',
        "export const leak = [makeFixture, Button, listen];",
      ].join("\n"),
    );
    const featurePath = path.join(
      root,
      "apps/desktop/ui/features/threads/threadView.ts",
    );
    fs.mkdirSync(path.dirname(featurePath), { recursive: true });
    fs.writeFileSync(featurePath, "export const ThreadView = 1;\n");
    const compProbePath = path.join(
      root,
      "apps/desktop/ui/components/SharedWidget.tsx",
    );
    fs.mkdirSync(path.dirname(compProbePath), { recursive: true });
    fs.writeFileSync(
      compProbePath,
      'import { ThreadView } from "@/features/threads/threadView";\nexport const W = ThreadView;\n',
    );
    const agentProbePath = path.join(root, "apps/desktop/ui/agent/client.ts");
    fs.writeFileSync(
      agentProbePath,
      'import { ThreadView } from "@/features/threads/threadView";\nexport const C = ThreadView;\n',
    );

    const res = spawnSync(
      "node",
      [
        DEPCRUISE_BIN,
        "--config",
        DEPCRUISE_CONFIG,
        "--no-cache",
        "--output-type",
        "json",
        "apps/desktop/ui",
      ],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
    expect(
      res.status,
      `depcruise CLI failed (exit ${res.status}): ${res.stderr}`,
    ).toBe(0);

    const parsed = JSON.parse(res.stdout) as {
      summary: {
        error: number;
        violations: Array<{ from: string; rule: { name: string } }>;
      };
    };
    const violations = parsed.summary.violations;
    const ruleNames = new Set(violations.map((v) => v.rule.name));

    expect(parsed.summary.error).toBe(5);
    expect(ruleNames.has("ui-no-test-imports")).toBe(true);
    expect(ruleNames.has("ui-lib-state-no-business-layer")).toBe(true);
    expect(ruleNames.has("ui-components-agent-no-features-or-app")).toBe(true);
    expect(ruleNames.has("tauri-api-only-in-agent-bridge")).toBe(true);
    expect(
      violations.some((v) => v.from === "apps/desktop/ui/agent/bridge.ts"),
    ).toBe(false);
  }, 20_000);
});
