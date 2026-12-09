// The packaged install keeps its helper venv in the writable data root and
// builds it in the background at boot, so "restart Kady" is the wrong advice
// there — restarting just re-runs the same download. These cases pin the
// wording to the state that actually produced it.
import { describe, expect, it } from "vitest";
import { missingHelperMessage } from "../src/api/office.ts";

describe("Office helper-dependency messages", () => {
  it("tells a source checkout that a restart retries the in-tree venv", () => {
    const message = missingHelperMessage(false, { state: "failed" });
    expect(message).toBe(
      "Office preview dependencies are unavailable. Restart Kady to finish helper setup.",
    );
  });

  it("says a packaged first launch is still downloading rather than broken", () => {
    const message = missingHelperMessage(true, { state: "syncing" });
    expect(message).toMatch(/still installing/);
    expect(message).not.toMatch(/Restart/);
  });

  it("names the missing prerequisite when uv was never found", () => {
    const message = missingHelperMessage(true, { state: "unavailable" });
    expect(message).toMatch(/uv was not found/);
  });

  it("reports why the sync failed, and what the user can do", () => {
    const message = missingHelperMessage(true, { state: "failed", detail: "exit status 2" });
    expect(message).toContain("exit status 2");
    expect(message).toMatch(/package mirror/);
  });

  it("omits an empty detail instead of printing empty parentheses", () => {
    const message = missingHelperMessage(true, { state: "failed" });
    expect(message).not.toContain("()");
    expect(message).toMatch(/failed to install\./);
  });

  it("uses the live state by default rather than requiring a caller to pass it", () => {
    // The default arguments are what the route relies on: packaged-ness from
    // DATA_ROOT and the state from helperVenvState(). Under Vitest no
    // KADY_DATA_ROOT is set, so this is the source-checkout wording.
    expect(missingHelperMessage()).toBe(
      "Office preview dependencies are unavailable. Restart Kady to finish helper setup.",
    );
  });
});
