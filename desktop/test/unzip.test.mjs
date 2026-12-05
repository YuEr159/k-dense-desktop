/**
 * Zip extraction for the staged binaries.
 *
 * The fallback matters because a CI runner was seen to make `Expand-Archive`
 * exit 0 while writing nothing, which failed the v0.15.0d8 Windows build at
 * "uv.exe not found inside the wheel". These tests build real zips in memory so
 * the pure-JS reader is exercised on the machine that runs the suite, not only
 * on whichever runner happens to need it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { unzipFallback } from "../scripts/unzip.mjs";

/** Minimal zip writer: enough of the format for what a wheel contains. */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, method = 8 } of entries) {
    const raw = Buffer.from(data);
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, body);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

let table = null;
function crc32(buf) {
  if (!table) {
    table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let c = -1;
  for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "kady-unzip-"));

test("extracts a wheel the way the wheel lays it out", () => {
  const dir = scratch();
  try {
    const zip = path.join(dir, "uv.whl");
    fs.writeFileSync(zip, makeZip([
      { name: "uv/__init__.py", data: "x = 1\n" },
      { name: "uv-0.12.13.data/scripts/uv.exe", data: "MZ fake executable payload" },
      { name: "uv-0.12.13.dist-info/METADATA", data: "Name: uv\n", method: 0 },
    ]));
    const out = path.join(dir, "out");
    unzipFallback(zip, out);
    assert.equal(fs.readFileSync(path.join(out, "uv", "__init__.py"), "utf8"), "x = 1\n");
    assert.equal(
      fs.readFileSync(path.join(out, "uv-0.12.13.data/scripts/uv.exe"), "utf8"),
      "MZ fake executable payload",
    );
    // A stored (uncompressed) entry takes the other branch of the reader.
    assert.equal(fs.readFileSync(path.join(out, "uv-0.12.13.dist-info/METADATA"), "utf8"), "Name: uv\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("creates destination directories it has to walk into", () => {
  const dir = scratch();
  try {
    const zip = path.join(dir, "nested.zip");
    fs.writeFileSync(zip, makeZip([{ name: "a/b/c/deep.txt", data: "deep" }]));
    const out = path.join(dir, "out");
    unzipFallback(zip, out);
    assert.equal(fs.readFileSync(path.join(out, "a/b/c/deep.txt"), "utf8"), "deep");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses an entry that would escape the destination", () => {
  const dir = scratch();
  try {
    const zip = path.join(dir, "evil.zip");
    fs.writeFileSync(zip, makeZip([{ name: "../escaped.txt", data: "nope" }]));
    assert.throws(() => unzipFallback(zip, path.join(dir, "out")), /escapes the destination/);
    assert.equal(fs.existsSync(path.join(dir, "escaped.txt")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reports a file that is not a zip", () => {
  const dir = scratch();
  try {
    const zip = path.join(dir, "not.zip");
    fs.writeFileSync(zip, "this is not an archive");
    assert.throws(() => unzipFallback(zip, path.join(dir, "out")), /not a zip archive/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
