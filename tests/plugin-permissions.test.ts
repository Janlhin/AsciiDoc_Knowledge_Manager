/**
 * A10: manifest `permissions` parsing guard.
 *
 * The parser must keep recognized values, drop anything unknown without
 * silently swallowing it (an issue is recorded), de-duplicate repeats, and
 * stay defensive about non-object / non-array manifests.
 */
import { describe, expect, it } from "vitest";
import {
  parsePluginPermissions,
  PLUGIN_PERMISSIONS,
  type PluginPermission,
} from "@core/pluginPermissions";

describe("parsePluginPermissions", () => {
  it("returns an empty list when the field is omitted", () => {
    expect(parsePluginPermissions({})).toEqual({ permissions: [], issues: [] });
    expect(parsePluginPermissions({ name: "x", version: "1.0.0" })).toEqual({
      permissions: [],
      issues: [],
    });
  });

  it("accepts an empty array", () => {
    expect(parsePluginPermissions({ permissions: [] })).toEqual({
      permissions: [],
      issues: [],
    });
  });

  it("keeps every recognized permission", () => {
    const { permissions } = parsePluginPermissions({
      permissions: [...PLUGIN_PERMISSIONS],
    });
    expect(permissions).toEqual([...PLUGIN_PERMISSIONS]);
  });

  it("drops unknown strings and reports them as issues", () => {
    const res = parsePluginPermissions({
      permissions: ["vault.read", "shell", "network", "rm-rf"],
    });
    expect(res.permissions).toEqual(["vault.read", "network"]);
    expect(res.issues).toHaveLength(2);
    expect(res.issues[0].value).toBe("shell");
    expect(res.issues[1].value).toBe("rm-rf");
  });

  it("drops non-string entries and reports them", () => {
    const res = parsePluginPermissions({ permissions: [42, null, { write: true }] });
    expect(res.permissions).toEqual([]);
    expect(res.issues).toHaveLength(3);
  });

  it("de-duplicates repeated valid values (first occurrence wins)", () => {
    const res = parsePluginPermissions({
      permissions: ["clipboard", "network", "clipboard", "network"],
    });
    expect(res.permissions).toEqual(["clipboard", "network"]);
  });

  it("records one issue when permissions is not an array", () => {
    for (const bad of ["vault.read", 42, { read: true }, null, true]) {
      const res = parsePluginPermissions({ permissions: bad });
      expect(res.permissions).toEqual([]);
      expect(res.issues).toHaveLength(1);
    }
  });

  it("stays defensive against null / non-object manifests", () => {
    for (const bad of [null, undefined, "string", 42, ["vault.read"]]) {
      const res = parsePluginPermissions(bad);
      expect(res.permissions).toEqual([]);
      expect(res.issues).toEqual([]);
    }
  });

  it("exposes the exact four recognized permissions", () => {
    expect([...PLUGIN_PERMISSIONS] as PluginPermission[]).toEqual([
      "vault.read",
      "vault.write",
      "network",
      "clipboard",
    ]);
  });
});
