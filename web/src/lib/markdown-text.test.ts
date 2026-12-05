import { describe, expect, it } from "vitest";

import { normalizeMarkdown } from "./markdown-text";

describe("normalizeMarkdown", () => {
  it("keeps currency amounts literal", () => {
    expect(normalizeMarkdown("limit reached ($0.07 / $0.05).")).toBe(
      "limit reached (\\$0.07 / \\$0.05).",
    );
    expect(normalizeMarkdown("that run cost $0.42")).toBe("that run cost \\$0.42");
  });

  it("keeps currency literal even when real math follows", () => {
    expect(
      normalizeMarkdown("cost $0.07 of the $0.05 cap, and $x$ is math."),
    ).toBe("cost \\$0.07 of the \\$0.05 cap, and $x$ is math.");
  });

  it("leaves inline math alone", () => {
    expect(normalizeMarkdown("the term $E = mc^2$ holds")).toBe(
      "the term $E = mc^2$ holds",
    );
    expect(normalizeMarkdown("$a$ and $b$")).toBe("$a$ and $b$");
  });

  it("leaves display math alone", () => {
    expect(normalizeMarkdown("$$\n\\sum_i x_i\n$$")).toBe("$$\n\\sum_i x_i\n$$");
  });

  it("does not touch dollars inside code", () => {
    expect(normalizeMarkdown("run `echo $HOME` first")).toBe("run `echo $HOME` first");
    expect(normalizeMarkdown("```\ncost=$5 and $6\n```")).toBe(
      "```\ncost=$5 and $6\n```",
    );
  });

  it("escapes an opener whose partner is a paragraph away", () => {
    expect(normalizeMarkdown("costs $5\n\nand $6 more")).toBe(
      "costs \\$5\n\nand \\$6 more",
    );
  });

  it("keeps an already-escaped dollar single", () => {
    expect(normalizeMarkdown("\\$5 flat")).toBe("\\$5 flat");
  });

  it("separates a heading glued to the previous line", () => {
    expect(normalizeMarkdown("…by condition:## Results")).toBe(
      "…by condition:\n\n## Results",
    );
    expect(normalizeMarkdown("done.### Next up")).toBe("done.\n\n### Next up");
  });

  it("leaves a heading that already opens its line alone", () => {
    expect(normalizeMarkdown("## 已完成")).toBe("## 已完成");
    expect(normalizeMarkdown("text\n\n## Results\ntext")).toBe("text\n\n## Results\ntext");
  });

  it("does not treat a mid-word hash as a heading", () => {
    // The old regex split all of these — every `#` got a paragraph break.
    expect(normalizeMarkdown("C# 和 F# 语言")).toBe("C# 和 F# 语言");
    expect(normalizeMarkdown("用 C# 写")).toBe("用 C# 写");
    expect(normalizeMarkdown("issue # 5 is open")).toBe("issue # 5 is open");
    expect(normalizeMarkdown("#1 and #TODO stay literal")).toBe("#1 and #TODO stay literal");
  });

  it("does not treat a table cell as a heading", () => {
    const table = "| 表 | 值 |\n|---|---|\n| C# | 1 |\n| # | 2 |";
    expect(normalizeMarkdown(table)).toBe(table);
    // A cell that is only hashes (`| # | Step |`) must not open a heading either.
    const numbered = "| # | 步骤 |\n|---|---|\n| 1 | 预处理 |";
    expect(normalizeMarkdown(numbered)).toBe(numbered);
  });

  it("does not treat a seven-hash run as a heading", () => {
    expect(normalizeMarkdown("done:####### not a heading")).toBe("done:####### not a heading");
  });

  it("leaves hashes inside code alone", () => {
    const fenced = "```bash\n# a comment\necho done:## not a heading\n```";
    expect(normalizeMarkdown(fenced)).toBe(fenced);
    const span = "use `done:## x` here";
    expect(normalizeMarkdown(span)).toBe(span);
  });
});
