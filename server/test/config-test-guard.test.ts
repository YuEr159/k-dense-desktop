// A test run must never land in the real `projects/` directory. Vitest sets
// VITEST for every worker, and `vitest.config.ts` supplies an isolated
// KADY_PROJECTS_ROOT — so the guard in config.ts only fires when something
// bypassed that config. That is exactly the case worth checking, and it has to
// be checked in a separate process: the guard runs at import time, and the
// suite's own modules are already imported with the isolated root applied.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECTS_ROOT, REPO_ROOT } from "../src/config.ts";

const serverRoot = path.resolve(__dirname, "..");

/** Import config.ts in a fresh interpreter with the given environment. */
function importConfig(env: Record<string, string>) {
  const script = [
    "import('./src/config.ts').then(",
    "  (m) => console.log('OK ' + m.PROJECTS_ROOT),",
    "  (e) => { console.error(String(e.message ?? e)); process.exit(3); },",
    ");",
  ].join("");
  const result = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
    cwd: serverRoot,
    encoding: "utf8",
    // Only what the child needs: inheriting this process's VITEST_PROJECTS_ROOT
    // would make every case look isolated and the guard would never fire.
    env: { ...env, PATH: process.env.PATH ?? "" },
    timeout: 60_000,
  });
  return { status: result.status, out: (result.stdout ?? "") + (result.stderr ?? "") };
}

describe("the test-run projects-root guard", () => {
  it("refuses to import under VITEST with no isolated root", () => {
    const { status, out } = importConfig({ VITEST: "true" });
    expect(status, out).not.toBe(0);
    expect(out).toMatch(/isolated KADY_PROJECTS_ROOT/);
  });

  it("refuses a root that resolves to the repo's own projects directory", () => {
    const { status, out } = importConfig({
      VITEST: "true",
      KADY_PROJECTS_ROOT: path.join(REPO_ROOT, "projects"),
    });
    expect(status, out).not.toBe(0);
    expect(out).toMatch(/isolated KADY_PROJECTS_ROOT/);
  });

  it("accepts an isolated root", () => {
    const { status, out } = importConfig({
      VITEST: "true",
      KADY_PROJECTS_ROOT: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kady-guard-")), "projects"),
    });
    expect(status, out).toBe(0);
    expect(out).toMatch(/^OK /m);
  });

  it("leaves a normal process alone", () => {
    const { status, out } = importConfig({});
    expect(status, out).toBe(0);
    expect(out).toMatch(/^OK /m);
  });

  it("runs the suite itself with an isolated root", () => {
    // If this ever equals the repo's projects directory, every earlier test in
    // this repo has been writing into real user data.
    expect(PROJECTS_ROOT).not.toBe(path.join(REPO_ROOT, "projects"));
  });
});
