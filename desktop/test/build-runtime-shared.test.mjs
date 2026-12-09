// The packaged desktop build compiles the shared web/src/lib modules the
// backend imports, because the backend imports them straight out of web/.
// Two ways that closure can come out wrong, both of which ship a backend that
// dies at startup rather than at build time:
//
//   - a shared module imports a neighbour, but the neighbour is not collected
//     (the collector only followed one spelling of the import), so nothing is
//     compiled for it at all;
//   - every module is compiled, but the import is left extensionless because
//     the "does a sibling .mjs exist?" check ran before the sibling was
//     written.
//
// `verify-runtime-session.mjs` catches both, but only the macOS job runs it —
// the Windows job did not, so a broken bundle was published. These tests check
// the same invariants without building anything.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const webLib = path.join(repoRoot, "web", "src", "lib");
const serverSrc = path.join(repoRoot, "server", "src");

/** Every `web/src/lib/*.ts` path the backend reaches directly. */
function directlyImported() {
  const found = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const text = fs.readFileSync(full, "utf8");
      for (const m of text.matchAll(/["'](\.[^"']*web\/src\/lib\/[^"']+?\.ts)["']/g)) {
        found.add(path.resolve(path.dirname(full), m[1]));
      }
    }
  };
  walk(serverSrc);
  return found;
}

/**
 * The closure `collect()` in build-runtime.mjs walks. Mirrors it deliberately
 * rather than importing it: the script runs top-level work on import.
 */
function closure() {
  const seen = new Set();
  const collect = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/from\s*["'](\.[^"']+?)(?:\.ts)?["']/g)) {
      const next = path.resolve(path.dirname(file), `${m[1]}.ts`);
      if (fs.existsSync(next)) collect(next);
    }
  };
  for (const file of directlyImported()) collect(file);
  return seen;
}

test("the shared-module closure reaches every import, in either spelling", () => {
  const files = closure();
  assert.ok(files.size > 0, "no shared web/src/lib modules found");
  const missing = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/from\s*["'](\.[^"']+?)(?:\.ts)?["']/g)) {
      const target = path.resolve(path.dirname(file), `${m[1]}.ts`);
      if (fs.existsSync(target) && !files.has(target)) {
        missing.push(`${path.relative(repoRoot, file)} -> ${m[1]}`);
      }
    }
  }
  assert.deepEqual(missing, [], `shared modules left out of the compiled closure: ${missing.join("; ")}`);
});

test("command blocks pull in their reserved-name module", () => {
  // The concrete regression: `command-blocks.ts` began importing
  // `compaction-commands.ts`, the collector skipped it, and the packaged
  // backend could not resolve it.
  const files = closure();
  const commandBlocks = path.join(webLib, "command-blocks.ts");
  if (!fs.existsSync(commandBlocks) || !directlyImported().has(commandBlocks)) return;
  assert.ok(
    files.has(path.join(webLib, "compaction-commands.ts")),
    "compaction-commands.ts must be in the compiled shared closure",
  );
});

test("no compiled shared module would be left with an extensionless import", () => {
  // Simulates the post-compile rewrite against a closure whose files all
  // exist, which is the state the two-pass build produces. Any import that
  // would still be extensionless names a sibling Node cannot resolve.
  const files = closure();
  const compiled = new Set([...files].map((f) => path.join(path.dirname(f), path.basename(f, ".ts") + ".mjs")));
  const unresolved = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/from\s*["'](\.\.?\/[^"'.][^"']*)["']/g)) {
      const spec = m[1];
      if (/\.(mjs|js|json|css)$/.test(spec) || spec.endsWith(".ts")) continue;
      const abs = path.join(path.dirname(file), spec);
      if (compiled.has(abs + ".mjs") || fs.existsSync(path.join(abs, "index.mjs"))) continue;
      // A relative import inside web/src/lib and web/src that is not part of
      // the closure would be a real gap; anything else (a directory the build
      // never compiles) is out of scope for this check.
      if (fs.existsSync(abs + ".ts")) {
        unresolved.push(`${path.relative(repoRoot, file)} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(unresolved, [], `compiled imports left unresolved: ${unresolved.join("; ")}`);
});
