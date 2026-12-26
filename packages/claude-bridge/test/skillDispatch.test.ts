/**
 * Unit tests for Claude bridge multi-skill dispatch planning.
 */
import { describe, expect, test } from "bun:test";
import { planClaudeSkillDispatch } from "@/skillDispatch";

describe("planClaudeSkillDispatch", () => {
  test("splits single leading or mid-prompt skill into final native /skill block", () => {
    expect(
      planClaudeSkillDispatch("$deploy staging", [
        { name: "deploy", path: null, userInvocationOnly: false },
      ]),
    ).toEqual(["/deploy staging"]);

    expect(
      planClaudeSkillDispatch("Please run $deploy on staging", [
        { name: "deploy", path: null, userInvocationOnly: false },
      ]),
    ).toEqual(["Please run", "/deploy on staging"]);
  });

  test("rewrites earlier normal skills inline and emits path pointers for userInvocationOnly skills", () => {
    expect(
      planClaudeSkillDispatch(
        "First $alpha then $beta and finally $gamma now",
        [
          { name: "alpha", path: null, userInvocationOnly: false },
          {
            name: "beta",
            path: ".claude/skills/beta/SKILL.md",
            resolvedPath: "/repo/.claude/skills/beta/SKILL.md",
            userInvocationOnly: true,
          },
          {
            name: "gamma",
            path: ".claude/skills/gamma/SKILL.md",
            resolvedPath: "/repo/.claude/skills/gamma/SKILL.md",
            userInvocationOnly: true,
          },
        ],
      ),
    ).toEqual([
      'First /alpha then and finally\n\n[User explicitly invoked skill "beta": /repo/.claude/skills/beta/SKILL.md]',
      "/gamma now",
    ]);
  });

  test("falls back cleanly when prompt omits explicit $mention tokens", () => {
    expect(
      planClaudeSkillDispatch("Ship the patch", [
        {
          name: "review",
          path: ".claude/skills/review/SKILL.md",
          resolvedPath: "/repo/.claude/skills/review/SKILL.md",
          userInvocationOnly: false,
        },
        { name: "deploy", path: null, userInvocationOnly: false },
      ]),
    ).toEqual([
      'Ship the patch\n\n[User invoked skill "review": /repo/.claude/skills/review/SKILL.md]',
      "/deploy",
    ]);
  });
});
