/**
 * Unit tests for the animated two-eyed AgentAvatar, 10-color AgentAvatarColorPicker,
 * and imperative DOM motion controller helpers.
 */

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AGENT_AVATAR_PICKER_ORDER,
  AgentAvatar,
  AgentAvatarColorPicker,
  type AgentFaceState,
  BASE_AGENT_EXPRESSION,
  resetAgentFaceDom,
  startAgentFaceMotion,
} from "@/components/agent-avatar";
import { DEFAULT_PROVIDER_ACCENT_COLOR } from "@/lib/providerDescriptors";

const ALL_EXPRESSIONS = [
  "dots",
  "pill",
  "happy",
  "sleepy",
  "focused",
  "sad",
  "confused",
] as const;

// Builds a minimal SVG element double for exercising DOM motion helpers without a browser.
function createFakeFaceNode() {
  const dataset: Record<string, string> = {};
  const properties = new Map<string, string>();
  const face = {
    dataset,
    style: {
      setProperty: (key: string, value: string) => {
        properties.set(key, value);
      },
      getPropertyValue: (key: string) => properties.get(key) ?? "",
    },
  };
  return { face: face as unknown as SVGSVGElement, dataset, properties };
}

describe("AgentAvatar", () => {
  test("renders all 5 semantic states with expected base expressions", () => {
    const states: readonly AgentFaceState[] = [
      "idle",
      "waiting",
      "scanning",
      "content",
      "sad",
    ];
    for (const state of states) {
      const html = renderToStaticMarkup(<AgentAvatar state={state} />);
      expect(html).toContain("data-agent-avatar");
      expect(html).toContain(`data-face-state="${state}"`);
      expect(html).toContain(
        `data-expression="${BASE_AGENT_EXPRESSION[state]}"`,
      );
      expect(html).toContain('data-motion="idle"');
    }
  });

  test("binds body fill CSS custom property with explicit, provider, and default fallbacks", () => {
    const explicit = renderToStaticMarkup(<AgentAvatar color="orange" />);
    expect(explicit).toContain("--pamu-face-body:var(--agent-avatar-orange)");

    const fromProviderId = renderToStaticMarkup(
      <AgentAvatar providerKind="claude" />,
    );
    expect(fromProviderId).toContain(
      `--pamu-face-body:var(--agent-avatar-${DEFAULT_PROVIDER_ACCENT_COLOR.claude})`,
    );

    const fallback = renderToStaticMarkup(<AgentAvatar />);
    expect(fallback).toContain("--pamu-face-body:var(--agent-avatar-cyan)");
  });

  test("renders tilted-dome body, all 7 eye expression layers, and dedicated closed blink pills", () => {
    const html = renderToStaticMarkup(<AgentAvatar />);
    expect(html).toContain('class="pamu-agent-face-body"');
    expect(html).toContain("rotate(-6)");
    expect(html).not.toContain('rx="7"');
    for (const expression of ALL_EXPRESSIONS) {
      expect(html).toContain(`data-eye-expression="${expression}"`);
    }
    expect(html).toContain('class="pamu-agent-face-closed"');
    expect(html).toContain('width="2" height="1.05" rx="0.525"');
  });

  test("renders outer bottom-left outcome badge with expected coordinates", () => {
    const html = renderToStaticMarkup(
      <AgentAvatar state="scanning" badge="completed" />,
    );
    expect(html).toContain('data-agent-result-badge="completed"');
    expect(html).toContain('cx="3" cy="17" r="5.5"');
    expect(html).toContain('stroke-width="1.5"');
  });
});

describe("AgentAvatarColorPicker", () => {
  test("renders 10 radio options in warm-to-cool order with expected test IDs, roving tabIndex, and localized labels", () => {
    const html = renderToStaticMarkup(
      <AgentAvatarColorPicker
        value="orange"
        ariaLabel="Avatar color"
        colorLabels={{ orange: "暖橙", amber: "琥珀" }}
        testIdPrefix="detail-accent"
        onChange={() => {}}
      />,
    );

    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Avatar color"');
    expect(html).toContain("w-fit!");
    expect(html).toContain("grid-cols-[repeat(10,1.75rem)]");
    expect(AGENT_AVATAR_PICKER_ORDER).toHaveLength(10);
    const positions = AGENT_AVATAR_PICKER_ORDER.map((color) =>
      html.indexOf(`data-testid="detail-accent-${color}"`),
    );
    expect(positions.every((pos) => pos > -1)).toBe(true);
    for (let index = 1; index < positions.length; index += 1) {
      expect(positions[index]).toBeGreaterThan(positions[index - 1] ?? -1);
    }
    expect(html).toMatch(
      /data-checked=""[^>]*role="radio"[^>]*aria-checked="true"[^>]*data-composite-item-active=""[^>]*aria-label="暖橙"/,
    );
    expect(html).toMatch(
      /data-unchecked=""[^>]*role="radio"[^>]*tabindex="-1"[^>]*aria-checked="false"[^>]*aria-label="琥珀"/,
    );
    expect(html).toContain('data-testid="detail-accent-pink"');
    expect(html).toContain('data-testid="detail-accent-indigo"');
    expect(html).toContain("--pamu-face-body:var(--agent-avatar-amber)");
    expect(html).toContain("--pamu-face-body:var(--agent-avatar-pink)");
    expect(html).toContain("--pamu-face-body:var(--agent-avatar-indigo)");
    expect(html).toContain("--pamu-face-body:var(--agent-avatar-slate)");
  });

  test("marks options disabled and dims group when disabled", () => {
    const html = renderToStaticMarkup(
      <AgentAvatarColorPicker
        value="blue"
        disabled
        testIdPrefix="add-accent"
        onChange={() => {}}
      />,
    );
    expect(html).toContain("opacity-50");
    expect(html).toContain('data-testid="add-accent-blue"');
    expect(html).toContain("disabled");
  });
});

describe("agentAvatarMotion", () => {
  test("resetAgentFaceDom restores expression, idle motion, and sad gaze offset", () => {
    const { face, dataset, properties } = createFakeFaceNode();
    dataset.motion = "blink";
    dataset.expression = "confused";
    properties.set("--pamu-face-x", "-1.5px");

    resetAgentFaceDom(face, "sad");
    expect(dataset.expression).toBe("sad");
    expect(dataset.motion).toBe("idle");
    expect(properties.get("--pamu-face-x")).toBe("0px");
    expect(properties.get("--pamu-face-y")).toBe("0.35px");

    resetAgentFaceDom(face, "idle");
    expect(dataset.expression).toBe("pill");
    expect(properties.get("--pamu-face-y")).toBe("0px");
  });

  test("startAgentFaceMotion safely resets DOM and returns a working disposer outside browser globals", () => {
    const { face, dataset, properties } = createFakeFaceNode();
    const stop = startAgentFaceMotion(face, "content");
    expect(dataset.expression).toBe("happy");
    expect(dataset.motion).toBe("idle");
    expect(properties.get("--pamu-face-x")).toBe("0px");

    dataset.motion = "hop";
    stop();
    expect(dataset.expression).toBe("happy");
    expect(dataset.motion).toBe("idle");
  });
});
