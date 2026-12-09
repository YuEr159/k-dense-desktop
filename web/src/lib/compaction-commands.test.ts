import { describe, it, expect } from "vitest";
import {
  AUTOCOMPACT_BOUNDS,
  RESERVED_COMMAND_NAMES,
  describeCompactionCommand,
  isCompactionCommandName,
  parseCompactionCommand,
  resolveAutocompactValue,
} from "./compaction-commands";

describe("parseCompactionCommand", () => {
  it.each([
    ["/compact", { kind: "compact" }],
    ["/compact merge the tool output", { kind: "compact", instructions: "merge the tool output" }],
    ["  /compact  ", { kind: "compact" }],
    ["/COMPACT", { kind: "compact" }],
    ["/autocompact 400k", { kind: "autocompact", value: 400_000, unit: "tokens" }],
    ["/autocompact 400000", { kind: "autocompact", value: 400_000, unit: "tokens" }],
    ["/autocompact 1_000_000", { kind: "autocompact", value: 1_000_000, unit: "tokens" }],
    ["/autocompact 2m", { kind: "autocompact", value: 2_000_000, unit: "tokens" }],
    ["/autocompact 70%", { kind: "autocompact", value: 70, unit: "percent" }],
    ["/autocompact 12.5%", { kind: "autocompact", value: 12.5, unit: "percent" }],
    ["/autocompact off", { kind: "autocompact", value: null, unit: "tokens" }],
    ["/autocompact 0", { kind: "autocompact", value: null, unit: "tokens" }],
  ])("parses %s", (input, expected) => {
    expect(parseCompactionCommand(input)).toEqual(expected);
  });

  it.each([
    ["/autocompact"],
    ["/autocompact off the record"],
    ["/autocompact 100%"],
    ["/autocompact 0%"],
    ["/autocompact abc"],
    ["hello /compact"],
    ["/compactx"],
    ["/qc"],
    ["/skill:my-skill"],
    [""],
  ])("rejects %s", (input) => {
    expect(parseCompactionCommand(input)).toBeNull();
  });

  it("reads only the first line, so composer context cannot break it", () => {
    const text = "/compact\n\n<composer-context>…</composer-context>";
    expect(parseCompactionCommand(text)).toEqual({ kind: "compact" });
  });

  it("shares its trigger range with the server's bounds", async () => {
    // The parser is imported by the server; a drifted range would let the
    // composer accept a value the route then refuses (or the reverse). The
    // comparison lives in the server suite, whose config resolves `.ts`
    // specifiers — importing the server module from web's typecheck does not.
    expect(AUTOCOMPACT_BOUNDS).toEqual({ min: 4_000, max: 1_000_000 });
  });

  it("keeps the reserved names the template writer refuses", () => {
    expect([...RESERVED_COMMAND_NAMES].sort()).toEqual(["autocompact", "compact"]);
    // A reserved name must be reachable in some form, or a template would be
    // rejected for a command that does not exist. `/compact` needs no
    // arguments; `/autocompact` without one is deliberately a parse error,
    // which both callers turn into a usage message ("invalid_command").
    expect(parseCompactionCommand("/compact")).not.toBeNull();
    expect(parseCompactionCommand("/autocompact")).toBeNull();
    expect(parseCompactionCommand("/autocompact 400k")).not.toBeNull();
  });
});

describe("isCompactionCommandName", () => {
  it("recognizes a reserved name even when its arguments do not parse", () => {
    // This is what keeps a typo'd `/autocompact` from being sent to the model.
    for (const text of ["/autocompact", "/autocompact nonsense", "/AUTOCOMPACT 1%%", "/compact"]) {
      expect(isCompactionCommandName(text)).toBe(true);
    }
    for (const text of ["/autocompacted", "/qc", "autocompact", "/skill:autocompact"]) {
      expect(isCompactionCommandName(text)).toBe(false);
    }
  });
});

describe("resolveAutocompactValue", () => {
  it("passes token counts through", () => {
    expect(
      resolveAutocompactValue({ kind: "autocompact", value: 400_000, unit: "tokens" }, 1_000_000),
    ).toBe(400_000);
  });

  it("scales a percentage by the model window", () => {
    expect(
      resolveAutocompactValue({ kind: "autocompact", value: 70, unit: "percent" }, 1_000_000),
    ).toBe(700_000);
    expect(
      resolveAutocompactValue({ kind: "autocompact", value: 50, unit: "percent" }, 128_000),
    ).toBe(64_000);
  });

  it("returns null when the window is unknown, rather than 0", () => {
    // 0 would clamp to MIN_REPLY_HEADROOM inside reserveForWindow, i.e.
    // compact on every single turn.
    for (const window of [null, undefined, 0, -1]) {
      expect(
        resolveAutocompactValue({ kind: "autocompact", value: 70, unit: "percent" }, window),
      ).toBeNull();
    }
  });

  it("returns null for the clearing form", () => {
    expect(
      resolveAutocompactValue({ kind: "autocompact", value: null, unit: "tokens" }, 1_000_000),
    ).toBeNull();
  });
});

describe("describeCompactionCommand", () => {
  it.each([
    [{ kind: "compact" as const }, "/compact"],
    [{ kind: "compact" as const, instructions: "keep the tables" }, "/compact keep the tables"],
    [{ kind: "autocompact" as const, value: 400_000, unit: "tokens" as const }, "/autocompact 400k"],
    [{ kind: "autocompact" as const, value: 1_000_000, unit: "tokens" as const }, "/autocompact 1M"],
    [{ kind: "autocompact" as const, value: 70, unit: "percent" as const }, "/autocompact 70%"],
    [{ kind: "autocompact" as const, value: null, unit: "tokens" as const }, "/autocompact off"],
  ])("prints %o as %s", (command, expected) => {
    expect(describeCompactionCommand(command)).toBe(expected);
  });
});
