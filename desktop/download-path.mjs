/**
 * Save-path choice for downloads started inside the app.
 *
 * Electron's default is to prompt with a native save dialog for every
 * download. Inside a research sandbox that is the wrong default twice over:
 * the dialog takes about a second to appear (the "why is this slow" report),
 * and the files are agent output the user already asked to keep — a save
 * prompt per plot is friction, not consent.
 *
 * So the shell answers `will-download` itself and drops the file into the
 * OS downloads folder, disambiguating a name collision the way a browser
 * would. Kept separate from `main.mjs` because that file cannot be tested
 * (it boots Electron on import) and this logic is entirely pure.
 */
import fs from "node:fs";
import path from "node:path";

/** Longest filename to try, before the extension, on filesystems that cap it. */
const MAX_STEM = 180;

/**
 * Strip anything that cannot appear in a filename on Windows, macOS or Linux.
 *
 * The name arrives from `Content-Disposition` (or the URL), which is
 * server-controlled, so this is not untrusted input in the injection sense —
 * but a sandbox file may legitimately be called `a:b.csv` (fine on Linux,
 * illegal on Windows) and a silent failure to save is worse than a renamed
 * file. Path separators are the dangerous case: without stripping them a
 * crafted name could write outside the downloads folder.
 */
export function safeFileName(raw, fallback = "download") {
  let name = String(raw ?? "").trim();
  // A Content-Disposition filename may be quoted and may carry a directory
  // prefix from a non-browser client; only the last segment is ours to use.
  name = name.replace(/^["']|["']$/g, "");
  name = name.split(/[\\/]/).pop() ?? "";
  // Reserved characters (Windows is the strictest of the three), plus control
  // chars. `:` also catches an `https:` URL leaking through as a "name".
  name = name.replace(/[\u0000-\u001f<>:"|?*]/g, "_");
  // Windows rejects a trailing dot or space; both are invisible in a listing.
  name = name.replace(/[. ]+$/g, "");
  if (!name || name === "." || name === "..") return fallback;
  const ext = path.extname(name);
  if (name.length > MAX_STEM + ext.length) {
    name = name.slice(0, MAX_STEM) + ext;
  }
  return name;
}

/**
 * First free path for `name` inside `dir`: `a.csv`, then `a (1).csv`, …
 *
 * Matches what a browser does, so two exports of the same figure do not
 * silently overwrite each other. Bounded: after `limit` collisions we stop
 * probing and overwrite the last candidate, because an unbounded loop over a
 * directory the user keeps filling would hang the download with no feedback.
 */
export function uniqueSavePath(dir, name, exists = fs.existsSync, limit = 1000) {
  const target = path.join(dir, name);
  if (!exists(target)) return target;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 1; n < limit; n++) {
    const candidate = path.join(dir, `${stem} (${n})${ext}`);
    if (!exists(candidate)) return candidate;
  }
  return target;
}

/**
 * Pick the save path for one `will-download` item.
 *
 * `item.getFilename()` is what Electron read from `Content-Disposition`; it
 * is empty for a URL with no name, so the URL's last segment is the fallback.
 */
export function chooseSavePath(downloadsDir, filename, url, exists = fs.existsSync) {
  let name = safeFileName(filename);
  if (name === "download") {
    try {
      const fromUrl = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
      const cleaned = safeFileName(fromUrl);
      if (cleaned !== "download") name = cleaned;
    } catch {
      // Keep the generic fallback.
    }
  }
  fs.mkdirSync(downloadsDir, { recursive: true });
  return uniqueSavePath(downloadsDir, name, exists);
}
