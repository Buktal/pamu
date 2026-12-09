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

  test("injects loopback Pamu HTTP MCP server only when both URL and ephemeral token exist", () => {
    expect(
      resolveBridgeMcpServers(undefined, undefined, undefined),
    ).toBeUndefined();
    expect(
      resolveBridgeMcpServers("http://127.0.0.1:41234/mcp", "", "pamu"),
    ).toBeUndefined();
    expect(
      resolveBridgeMcpServers(
        "http://127.0.0.1:41234/mcp",
        "ephemeral-tok",
        "pamu",
      ),
    ).toEqual({
      pamu: {
        type: "http",
        url: "http://127.0.0.1:41234/mcp",
        headers: { Authorization: "Bearer ephemeral-tok" },
      },
    });
  });
});
