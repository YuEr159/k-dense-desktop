/**
 * Zip extraction for the binaries staged into a desktop build.
 *
 * Lives in its own module so it can be tested without running the downloader,
 * and so the fallback path is exercised by a real test rather than only on the
 * runner where it happens to be needed.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { inflateRawSync } from "node:zlib";

/**
 * Extract a .zip, preferring the OS's own unzip and falling back to a pure-JS
 * reader.
 *
 * `Expand-Archive` is not dependable here. A runner has been seen to exit 0
 * without writing the archive's files — the v0.15.0d8 Windows build failed on
 * `uv.exe not found inside the wheel` three seconds after "extracting uv", with
 * the same wheel and the same script that the d7 build unpacked in sixteen. A
 * zero exit is therefore not enough evidence that it worked: the destination
 * has to be non-empty too, and the fallback covers the case where it is not.
 */
export function unzip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const res =
    process.platform === "win32"
      ? spawnSync("powershell", [
          "-NoProfile",
          "-Command",
          `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destDir}' -Force`,
        ])
      : spawnSync("unzip", ["-o", "-q", zipPath, "-d", destDir]);
  if (res.status === 0 && fs.readdirSync(destDir).length > 0) return;
  unzipFallback(zipPath, destDir);
}

/**
 * Read the zip's central directory and inflate every entry to `destDir`.
 *
 * Only the stored and deflated methods a PyPI wheel uses are supported; an
 * entry in any other format is a corrupt or unexpected archive, which is worth
 * failing on rather than silently skipping.
 */
export function unzipFallback(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const buf = fs.readFileSync(zipPath);
  // End of central directory: 0x06054b50, scanned from the tail because the
  // archive may be followed by a comment of up to 64 KiB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`not a zip archive: ${zipPath}`);
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = buf.readUInt16LE(at + 10);
    const compSize = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const localOffset = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    at += 46 + nameLen + extraLen + commentLen;
    // Directories and the paths above them carry no data of their own.
    if (name.endsWith("/")) continue;
    // A wheel is written by a sane tool, but an entry that escapes the
    // destination would still be a path traversal.
    const target = path.resolve(destDir, name);
    if (!target.startsWith(path.resolve(destDir) + path.sep)) {
      throw new Error(`zip entry escapes the destination: ${name}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // The local header repeats the name and extra fields at variable length;
    // its sizes are only trustworthy here for what precedes the payload.
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(start, start + compSize);
    if (method === 0) fs.writeFileSync(target, data);
    else if (method === 8) fs.writeFileSync(target, inflateRawSync(data));
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
  }
}
