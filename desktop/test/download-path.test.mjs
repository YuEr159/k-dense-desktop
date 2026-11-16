import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { chooseSavePath, safeFileName, uniqueSavePath } from "../download-path.mjs";

describe("safeFileName", () => {
  it("keeps an ordinary name", () => {
    assert.equal(safeFileName("figures.zip"), "figures.zip");
  });

  it("strips a directory prefix from a header value", () => {
    assert.equal(safeFileName("../../etc/passwd"), "passwd");
    assert.equal(safeFileName("C:\\Users\\x\\a.csv"), "a.csv");
  });

  it("unquotes a Content-Disposition filename", () => {
    assert.equal(safeFileName('"report final.pdf"'), "report final.pdf");
  });

  it("replaces characters Windows rejects", () => {
    assert.equal(safeFileName("a:b*c?d.csv"), "a_b_c_d.csv");
  });

  it("drops a trailing dot or space", () => {
    assert.equal(safeFileName("name. "), "name");
  });

  it("falls back for empty or dot-only names", () => {
    assert.equal(safeFileName(""), "download");
    assert.equal(safeFileName(".."), "download");
    assert.equal(safeFileName(null), "download");
  });

  it("truncates a very long name but keeps the extension", () => {
    const name = safeFileName("x".repeat(400) + ".csv");
    assert.ok(name.length < 200, `got ${name.length} chars`);
    assert.ok(name.endsWith(".csv"));
  });
});

describe("uniqueSavePath", () => {
  const none = () => false;

  it("uses the plain name when nothing collides", () => {
    assert.equal(uniqueSavePath("/d", "a.csv", none), path.join("/d", "a.csv"));
  });

  it("adds (1), (2) before the extension", () => {
    const taken = new Set([path.join("/d", "a.csv"), path.join("/d", "a (1).csv")]);
    assert.equal(
      uniqueSavePath("/d", "a.csv", (p) => taken.has(p)),
      path.join("/d", "a (2).csv"),
    );
  });

  it("handles a name with no extension", () => {
    const taken = new Set([path.join("/d", "notes")]);
    assert.equal(uniqueSavePath("/d", "notes", (p) => taken.has(p)), path.join("/d", "notes (1)"));
  });

  it("does not loop forever when every candidate is taken", () => {
    const p = uniqueSavePath("/d", "a.csv", () => true, 5);
    assert.equal(p, path.join("/d", "a.csv"));
  });
});

describe("chooseSavePath", () => {
  it("prefers the header filename over the URL", () => {
    const p = chooseSavePath("/d", "real.csv", "http://x/sandbox/download?path=other.csv", () => false);
    assert.equal(p, path.join("/d", "real.csv"));
  });

  it("falls back to the URL segment when the header name is empty", () => {
    const p = chooseSavePath("/d", "", "http://x/files/%E5%9B%BE.png", () => false);
    assert.equal(p, path.join("/d", "图.png"));
  });

  it("stays generic when neither yields a usable name", () => {
    const p = chooseSavePath("/d", "", "http://x/", () => false);
    assert.equal(p, path.join("/d", "download"));
  });
});
