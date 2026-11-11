/// <reference types="vite/client" />
/**
 * Properties of the repository itself that the brief promises.
 */

import { describe, expect, it } from "vitest";
import pkg from "../package.json";
import * as entry from "../src/index";
import { VERSION } from "../src/version";
import license from "../LICENSE?raw";
import npmrc from "../.npmrc?raw";
import wrangler from "../wrangler.toml?raw";

describe("repository", () => {
  it("keeps src/version.ts in step with package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });

  it("exports nothing but the handler from the entry module", () => {
    // workerd refuses to start a Worker whose entry module exports anything else,
    // a constant included. Types are erased and do not count.
    expect(Object.keys(entry)).toEqual(["default"]);
    expect(typeof entry.default.fetch).toBe("function");
  });

  it("has no runtime dependencies", () => {
    expect("dependencies" in pkg).toBe(false);
  });

  it("names the Worker pingroom-integrations and invents no route or domain", () => {
    expect(wrangler).toMatch(/^name = "pingroom-integrations"$/m);
    // Comments may mention routes; configuration must not set any.
    const configuration = wrangler
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(configuration).not.toMatch(/\broutes?\b/);
    expect(configuration).not.toMatch(/\bzone_name\b|\bcustom_domain\b|\bpattern\b/);
  });

  it("does not put secrets in plaintext vars", () => {
    const configuration = wrangler
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(configuration).not.toMatch(/WEBHOOK_SECRET|SIGNING_TOKEN/);
  });

  it("holds new dependencies back for 14 days", () => {
    expect(npmrc).toMatch(/^min-release-age=14$/m);
  });

  it("is MIT licensed to PingRoom, like the SDK", () => {
    expect(license.startsWith("MIT License\n\nCopyright (c) 2026 PingRoom\n")).toBe(true);
  });
});
