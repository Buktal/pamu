import { describe, expect, test } from "bun:test";
import {
  resolveBridgeMcpServers,
  resolveBridgeRestrictedSettingsPath,
  resolveBridgeSettingSources,
} from "../src/query";

describe("Claude bridge untrusted workspace settingSources", () => {
  test("defaults fail-closed to user-only settingSources when env is unset or blank", () => {
    expect(resolveBridgeSettingSources(undefined)).toEqual(["user"]);
    expect(resolveBridgeSettingSources("")).toEqual(["user"]);
    expect(resolveBridgeSettingSources("invalid")).toEqual(["user"]);
  });

  test("honors explicit trusted settingSources and ignores unknown entries", () => {
    expect(resolveBridgeSettingSources("user")).toEqual(["user"]);
    expect(resolveBridgeSettingSources("user,project,local")).toEqual([
      "user",
      "project",
      "local",
    ]);
    expect(resolveBridgeSettingSources("user,unknown,project")).toEqual([
      "user",
      "project",
    ]);
  });

  test("resolves optional restricted settings file path cleanly", () => {
    expect(resolveBridgeRestrictedSettingsPath(undefined)).toBeUndefined();
    expect(resolveBridgeRestrictedSettingsPath("   ")).toBeUndefined();
    expect(
      resolveBridgeRestrictedSettingsPath(" /tmp/pamu-restricted.json "),
    ).toBe("/tmp/pamu-restricted.json");
  });

  test("parses native Claude SDK mcpServers JSON preserving server names and transports", () => {
    expect(resolveBridgeMcpServers(undefined)).toBeUndefined();
    expect(resolveBridgeMcpServers("   ")).toBeUndefined();
    expect(resolveBridgeMcpServers("{}")).toBeUndefined();
    expect(resolveBridgeMcpServers("not-json")).toBeUndefined();
    expect(
      resolveBridgeMcpServers(
        JSON.stringify({
          github: {
            type: "stdio",
            command: "npx",
            args: ["-y", "mcp-github"],
            env: { GITHUB_TOKEN: "ghp_secret" },
          },
          linear: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: "Bearer lin_tok" },
          },
        }),
      ),
    ).toEqual({
      github: {
        type: "stdio",
        command: "npx",
        args: ["-y", "mcp-github"],
        env: { GITHUB_TOKEN: "ghp_secret" },
      },
      linear: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer lin_tok" },
      },
    });
  });
});
