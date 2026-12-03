/**
 * Retry policy settings (sandbox/.pi/settings.json → retry.*).
 *
 * Pi owns the retry loop; Kady only edits the four counts it reads and pushes
 * them onto live sessions. What is worth locking down here is the read/write
 * contract: preserve keys we do not own, refuse to rewrite a malformed file,
 * and reject values Pi's own getter would misbehave on.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { piSettingsPath } from "../src/agent/capability-state.ts";
import {
  DEFAULT_RETRY_SETTINGS,
  RETRY_BOUNDS,
  readProviderRetryInfo,
  readRetrySettings,
  validateRetryPatch,
  writeRetrySettings,
} from "../src/agent/retry-settings.ts";
import type { ProjectPaths } from "../src/projects.ts";

let sandbox: string;
let paths: ProjectPaths;
beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "kady-retry-"));
  paths = { sandbox } as ProjectPaths;
  fs.mkdirSync(path.join(sandbox, ".pi"), { recursive: true });
});
afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const writeFile = (value: unknown) =>
  fs.writeFileSync(piSettingsPath(paths), typeof value === "string" ? value : JSON.stringify(value, null, 2));
const readFile = () => JSON.parse(fs.readFileSync(piSettingsPath(paths), "utf-8")) as Record<string, unknown>;

describe("readRetrySettings", () => {
  it("returns Pi's defaults when the file is missing", () => {
    expect(readRetrySettings(paths)).toEqual(DEFAULT_RETRY_SETTINGS);
  });

  it("returns Pi's defaults when retry is absent", () => {
    writeFile({ defaultTools: ["+grep"] });
    expect(readRetrySettings(paths)).toEqual(DEFAULT_RETRY_SETTINGS);
  });

  it("reads stored values and ignores fields of the wrong type", () => {
    writeFile({ retry: { enabled: false, maxRetries: 5, baseDelayMs: "soon", maxAgentDelayMs: 12_000 } });
    expect(readRetrySettings(paths)).toEqual({
      enabled: false,
      maxRetries: 5,
      baseDelayMs: DEFAULT_RETRY_SETTINGS.baseDelayMs,
      maxAgentDelayMs: 12_000,
    });
  });
});

describe("readProviderRetryInfo", () => {
  it("reports unset provider fields as null rather than inventing defaults", () => {
    writeFile({ retry: { enabled: true } });
    expect(readProviderRetryInfo(paths)).toEqual({ maxRetryDelayMs: null, maxRetries: null, timeoutMs: null });
  });

  it("reads the provider block Pi migrated to from maxDelayMs", () => {
    writeFile({ retry: { provider: { timeoutMs: 600_000, maxRetries: 2, maxRetryDelayMs: 60_000 } } });
    expect(readProviderRetryInfo(paths)).toEqual({ timeoutMs: 600_000, maxRetries: 2, maxRetryDelayMs: 60_000 });
  });
});

describe("validateRetryPatch", () => {
  it("accepts a well-formed patch", () => {
    expect(validateRetryPatch({ enabled: false, maxRetries: 0, baseDelayMs: 1_000, maxAgentDelayMs: 30_000 })).toBeNull();
  });

  it("rejects non-integers and out-of-range values", () => {
    expect(validateRetryPatch({ enabled: "yes" })).toMatch(/boolean/);
    expect(validateRetryPatch({ maxRetries: 1.5 })).toMatch(/maxRetries/);
    expect(validateRetryPatch({ maxRetries: -1 })).toMatch(/maxRetries/);
    expect(validateRetryPatch({ maxRetries: RETRY_BOUNDS.maxRetries.max + 1 })).toMatch(/maxRetries/);
    expect(validateRetryPatch({ baseDelayMs: -5 })).toMatch(/baseDelayMs/);
    expect(validateRetryPatch({ maxAgentDelayMs: 999 })).toMatch(/maxAgentDelayMs/);
  });

  it("ignores keys it does not own", () => {
    expect(validateRetryPatch({ provider: { maxRetries: 2 }, somethingElse: true })).toBeNull();
  });
});

describe("writeRetrySettings", () => {
  it("merges the patch and preserves foreign keys, including retry.provider", () => {
    writeFile({
      defaultTools: ["+grep"],
      compaction: { reserveTokens: 20_000 },
      retry: { enabled: true, maxRetries: 1, provider: { maxRetryDelayMs: 30_000 } },
    });
    const written = writeRetrySettings(paths, { maxRetries: 6, baseDelayMs: 1_500 });
    expect(written).toMatchObject({ enabled: true, maxRetries: 6, baseDelayMs: 1_500, maxAgentDelayMs: 60_000 });
    const file = readFile();
    expect(file.defaultTools).toEqual(["+grep"]);
    expect(file.compaction).toEqual({ reserveTokens: 20_000 });
    // The provider block is not the card's to erase.
    expect((file.retry as Record<string, unknown>).provider).toEqual({ maxRetryDelayMs: 30_000 });
  });

  it("creates the retry block when the file has none", () => {
    writeFile({});
    expect(writeRetrySettings(paths, { enabled: false })).toMatchObject({ enabled: false });
    expect((readFile().retry as Record<string, unknown>).enabled).toBe(false);
  });

  it("leaves a malformed file untouched and reports failure", () => {
    writeFile("{ not json");
    expect(writeRetrySettings(paths, { enabled: false })).toBeNull();
    expect(fs.readFileSync(piSettingsPath(paths), "utf-8")).toBe("{ not json");
  });
});
