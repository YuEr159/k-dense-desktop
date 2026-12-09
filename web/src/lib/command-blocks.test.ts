import { describe, expect, it } from "vitest";
import { commandPreview, parseCommandBlock, slashMenuItems } from "@/lib/command-blocks";

it("labels full and truncated command expansions without exposing wrapper paths", () => {
  expect(commandPreview('<skill name="audit" location="/private/path')).toBe('/skill:audit');
  expect(commandPreview('<prompt-template name="qc">\nRead a.csv\n</prompt-template>')).toBe('/qc — Read a.csv');
  expect(commandPreview('<skill name="audit" location="/path">\nInstructions\n</skill>\n\na.csv')).toBe('/skill:audit — a.csv');
  expect(commandPreview('Explain <skill name="audit"')).toBe('Explain <skill name="audit"');
});

describe("parseCommandBlock", () => {
  it("recognizes Pi's skill block with a trailing user message", () => {
    const text = `<skill name="qc-protocol" location="/sb/.pi/skills/qc-protocol/SKILL.md">\nReferences are relative to /sb/.pi/skills/qc-protocol.\n\n# QC\n</skill>\n\nuser_data/a.csv`;
    expect(parseCommandBlock(text)).toEqual({
      kind: "skill",
      name: "qc-protocol",
      body: "References are relative to /sb/.pi/skills/qc-protocol.\n\n# QC",
      tail: "user_data/a.csv",
    });
  });
  it("recognizes Kady's template block and passes plain text through", () => {
    expect(parseCommandBlock('<prompt-template name="qc">\nRun QC on a.csv.\n</prompt-template>')).toEqual({
      kind: "template",
      name: "qc",
      body: "Run QC on a.csv.",
      tail: "",
    });
    expect(parseCommandBlock("just a message")).toBeNull();
    expect(parseCommandBlock("<skill name=\"x\">broken")).toBeNull();
  });
});

describe("slashMenuItems", () => {
  const templates = [
    { name: "qc", description: "Quality control", argumentHint: "<file>" },
    { name: "stats-check", description: "Audit statistics" },
  ];
  const skills = [{ name: "lab-protocol", description: "Wet-lab protocol" }];
  // Built-in action commands are always offered first; they own their names,
  // so nothing can shadow them.
  const ACTIONS = ["/compact", "/autocompact"];
  it("lists action commands, then templates, then skills, prefix matches first", () => {
    expect(slashMenuItems("", templates, skills).map((i) => i.command)).toEqual([
      ...ACTIONS,
      "/qc",
      "/stats-check",
      "/skill:lab-protocol",
    ]);
    // Queries below match the actions' own descriptions too ("context"), so
    // they assert on the non-action subset.
    const nonAction = (query: string) =>
      slashMenuItems(query, templates, skills)
        .map((i) => i.command)
        .filter((command) => !ACTIONS.includes(command));
    expect(nonAction("s")).toEqual(["/stats-check", "/skill:lab-protocol"]);
    expect(nonAction("protocol")).toEqual(["/skill:lab-protocol"]);
    expect(slashMenuItems("zzz", templates, skills)).toEqual([]);
    expect(slashMenuItems("qc", templates, skills)[0]).toMatchObject({ argumentHint: "<file>", kind: "template" });
    expect(slashMenuItems("comp", templates, skills)[0]).toMatchObject({ command: "/compact", kind: "command" });
  });

  it("hides a template whose name a built-in command owns", () => {
    const shadowing = [...templates, { name: "compact", description: "Stale template" }];
    const commands = slashMenuItems("compact", shadowing, []).map((i) => i.command);
    expect(commands.filter((c) => c === "/compact")).toHaveLength(1);
  });
});
