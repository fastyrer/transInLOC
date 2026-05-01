import test from "node:test";
import assert from "node:assert/strict";

import {
  parseArgs,
  parseByteSize,
  parseRange,
  sanitizeRelativePath,
  sanitizeSegment
} from "../src/cli.js";

test("parseArgs separates options and positional arguments", () => {
  const parsed = parseArgs(["send", "--port", "9000", "--no-token", "file.txt"], new Set(["no-token"]));
  assert.deepEqual(parsed.positionals, ["send", "file.txt"]);
  assert.equal(parsed.options.port, "9000");
  assert.equal(parsed.options["no-token"], true);
});

test("parseByteSize supports binary suffixes", () => {
  assert.equal(parseByteSize("64M", 0), 64 * 1024 * 1024);
  assert.equal(parseByteSize("1.5GiB", 0), 1.5 * 1024 * 1024 * 1024);
  assert.equal(parseByteSize(undefined, 123), 123);
});

test("parseRange handles normal, open-ended, and suffix ranges", () => {
  assert.deepEqual(parseRange("bytes=10-19", 100), { valid: true, start: 10, end: 19 });
  assert.deepEqual(parseRange("bytes=90-", 100), { valid: true, start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=-10", 100), { valid: true, start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=100-110", 100), { valid: false });
});

test("sanitizeRelativePath rejects traversal and normalizes separators", () => {
  assert.equal(sanitizeRelativePath("folder\\file:name.txt"), `folder${process.platform === "win32" ? "\\" : "/"}file_name.txt`);
  assert.throws(() => sanitizeRelativePath("../secret.txt"), /Unsafe path/);
});

test("sanitizeSegment replaces Windows-incompatible filename characters", () => {
  assert.equal(sanitizeSegment('bad:name?.txt'), "bad_name_.txt");
  assert.equal(sanitizeSegment("..."), "_");
});
