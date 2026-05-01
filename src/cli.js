#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { URL, fileURLToPath } from "node:url";

const VERSION = "0.1.0";
const DEFAULT_PORT = 8787;
const DEFAULT_PARALLEL = 8;
const DEFAULT_PART_SIZE = 64 * 1024 * 1024;
const STREAM_BUFFER_SIZE = 1024 * 1024;
const TAR_BLOCK_SIZE = 512;

const __filename = fileURLToPath(import.meta.url);

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  const args = argv.slice(1);

  try {
    switch (command) {
      case "send":
        await sendCommand(args);
        break;
      case "receive":
      case "recv":
        await receiveCommand(args);
        break;
      case "help":
      case "--help":
      case "-h":
      case undefined:
        printHelp();
        break;
      case "version":
      case "--version":
      case "-v":
        console.log(`transinloc ${VERSION}`);
        break;
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`\nError: ${error.message}`);
    process.exitCode = 1;
  }
}

function printHelp() {
  console.log(`transinloc ${VERSION}

Fast file transfer inside one local network.

Usage:
  transinloc send <file-or-folder...> [--port 8787] [--token TOKEN] [--checksum]
  transinloc receive <url> [--out DIR] [--parallel 8] [--part-size 64M]

Examples:
  transinloc send ~/Movies/video.mov
  transinloc send ~/Desktop/photos --port 9000
  transinloc receive "http://192.168.1.20:8787/?token=abc" --out D:\\Inbox

Commands:
  send       Start a local HTTP transfer server.
  receive    Download a transfer. Uses parallel ranged reads for large files.
`);
}

export function parseArgs(args, booleanOptions = new Set()) {
  const options = {};
  const positionals = [];

  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index];

    if (raw === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }

    if (!raw.startsWith("--")) {
      positionals.push(raw);
      continue;
    }

    const withoutPrefix = raw.slice(2);
    const equalsIndex = withoutPrefix.indexOf("=");

    if (equalsIndex >= 0) {
      const key = withoutPrefix.slice(0, equalsIndex);
      const value = withoutPrefix.slice(equalsIndex + 1);
      options[key] = value;
      continue;
    }

    const key = withoutPrefix;
    if (booleanOptions.has(key)) {
      options[key] = true;
      continue;
    }

    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) {
      options[key] = true;
      continue;
    }

    options[key] = next;
    index += 1;
  }

  return { options, positionals };
}

export function parseByteSize(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.floor(value);
  }

  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?i?b?|b)?$/i);
  if (!match) {
    throw new Error(`Invalid byte size: ${value}`);
  }

  const amount = Number(match[1]);
  const suffix = (match[2] || "b").toLowerCase();
  const multipliers = {
    b: 1,
    k: 1024,
    kb: 1024,
    kib: 1024,
    m: 1024 ** 2,
    mb: 1024 ** 2,
    mib: 1024 ** 2,
    g: 1024 ** 3,
    gb: 1024 ** 3,
    gib: 1024 ** 3,
    t: 1024 ** 4,
    tb: 1024 ** 4,
    tib: 1024 ** 4
  };

  return Math.floor(amount * (multipliers[suffix] || 1));
}

async function sendCommand(args) {
  const { options, positionals } = parseArgs(args, new Set(["checksum", "hash", "no-token"]));
  if (positionals.length === 0) {
    throw new Error("send requires at least one file or folder path");
  }

  const host = String(options.host || "0.0.0.0");
  const port = Number(options.port || DEFAULT_PORT);
  const token = options["no-token"] ? "" : String(options.token || randomToken());
  const transferName = String(options.name || defaultTransferName(positionals));
  const roots = positionals.map((entry) => path.resolve(entry));
  const manifest = await createManifest(roots, transferName);
  if (options.checksum || options.hash) {
    console.log("Calculating SHA-256 checksums...");
    await attachChecksums(manifest.files);
    manifest.checksum = "sha256";
  }
  const filesById = new Map(manifest.files.map((file) => [file.id, file]));

  const server = http.createServer(async (request, response) => {
    try {
      await handleTransferRequest({
        request,
        response,
        manifest,
        filesById,
        token
      });
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(error.statusCode || 500, { "content-type": "text/plain; charset=utf-8" });
      }
      response.end(error.message || "Internal server error");
    }
  });

  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port }, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const urls = shareHostsForBinding(host).map((ip) => buildShareUrl(ip, actualPort, token));

  console.log(`\ntransinloc is ready`);
  console.log(`Transfer: ${manifest.name}`);
  console.log(`Files: ${manifest.files.length}`);
  console.log(`Total: ${formatBytes(manifest.totalBytes)}`);
  if (manifest.checksum) {
    console.log(`Integrity: ${manifest.checksum}`);
  }
  console.log("");
  console.log("Open on Windows browser:");
  for (const url of urls) {
    console.log(`  ${url}`);
  }
  console.log("");
  console.log("Fast CLI download on Windows:");
  console.log(`  transinloc receive "${urls[0] || buildShareUrl("127.0.0.1", actualPort, token)}" --out . --parallel ${DEFAULT_PARALLEL}`);
  console.log("");
  console.log("Press Ctrl+C to stop.");
}

async function handleTransferRequest({ request, response, manifest, filesById, token }) {
  const requestUrl = new URL(request.url || "/", "http://local");
  const pathname = decodeURIComponent(requestUrl.pathname);

  if (!isAuthorized(request, requestUrl, token)) {
    response.writeHead(401, {
      "content-type": "text/plain; charset=utf-8",
      "www-authenticate": "Bearer"
    });
    response.end("Unauthorized. Use the exact URL printed by transinloc.");
    return;
  }

  if (request.method === "GET" && pathname === "/") {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    });
    response.end(renderIndexPage(manifest, request, token));
    return;
  }

  if ((request.method === "GET" || request.method === "HEAD") && pathname === "/manifest.json") {
    const body = JSON.stringify(publicManifest(manifest), null, 2);
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(body)
    });
    if (request.method !== "HEAD") {
      response.end(body);
    } else {
      response.end();
    }
    return;
  }

  if ((request.method === "GET" || request.method === "HEAD") && pathname === "/archive.tar") {
    await serveTarArchive(request, response, manifest);
    return;
  }

  if ((request.method === "GET" || request.method === "HEAD") && pathname.startsWith("/files/")) {
    const parts = pathname.split("/");
    const fileId = parts[2];
    const file = filesById.get(fileId);
    if (!file) {
      throw httpError(404, "File not found");
    }
    await serveFile(request, response, file);
    return;
  }

  throw httpError(404, "Not found");
}

function isAuthorized(request, requestUrl, token) {
  if (!token) {
    return true;
  }

  const queryToken = requestUrl.searchParams.get("token");
  const headerToken = request.headers["x-transinloc-token"] || request.headers.authorization?.replace(/^Bearer\s+/i, "");
  return queryToken === token || headerToken === token;
}

async function serveFile(request, response, file) {
  const size = file.size;
  const range = parseRange(request.headers.range, size);
  const safeName = encodeRFC5987ValueChars(path.basename(file.path));
  const commonHeaders = {
    "accept-ranges": "bytes",
    "content-type": "application/octet-stream",
    "content-disposition": `attachment; filename*=UTF-8''${safeName}`,
    "cache-control": "no-store"
  };

  if (request.method === "HEAD") {
    response.writeHead(200, {
      ...commonHeaders,
      "content-length": size
    });
    response.end();
    return;
  }

  if (!range) {
    response.writeHead(200, {
      ...commonHeaders,
      "content-length": size
    });
    fs.createReadStream(file.absolutePath, { highWaterMark: STREAM_BUFFER_SIZE }).pipe(response);
    return;
  }

  if (!range.valid) {
    response.writeHead(416, {
      "content-range": `bytes */${size}`
    });
    response.end();
    return;
  }

  response.writeHead(206, {
    ...commonHeaders,
    "content-length": range.end - range.start + 1,
    "content-range": `bytes ${range.start}-${range.end}/${size}`
  });
  fs.createReadStream(file.absolutePath, {
    start: range.start,
    end: range.end,
    highWaterMark: STREAM_BUFFER_SIZE
  }).pipe(response);
}

async function serveTarArchive(request, response, manifest) {
  const archiveName = `${sanitizeSegment(manifest.name || "transinloc-transfer")}.tar`;
  const headers = {
    "content-type": "application/x-tar",
    "content-disposition": `attachment; filename*=UTF-8''${encodeRFC5987ValueChars(archiveName)}`,
    "cache-control": "no-store",
    "content-length": tarArchiveSize(manifest.files)
  };

  response.writeHead(200, headers);
  if (request.method === "HEAD") {
    response.end();
    return;
  }

  for (const file of manifest.files) {
    const tarPath = sanitizeTarPath(file.path);
    const paxData = needsPaxPath(tarPath) ? Buffer.from(paxRecord("path", tarPath), "utf8") : null;

    if (paxData) {
      await writeToResponse(response, createTarHeader({
        name: `PaxHeaders/${file.id}`,
        size: paxData.length,
        mtimeMs: file.mtimeMs,
        typeflag: "x"
      }));
      await writeToResponse(response, paxData);
      await writeTarPadding(response, paxData.length);
    }

    await writeToResponse(response, createTarHeader({
      name: paxData ? tarFallbackName(file) : tarPath,
      size: file.size,
      mtimeMs: file.mtimeMs,
      typeflag: "0"
    }));

    for await (const chunk of fs.createReadStream(file.absolutePath, { highWaterMark: STREAM_BUFFER_SIZE })) {
      await writeToResponse(response, chunk);
    }
    await writeTarPadding(response, file.size);
  }

  await writeToResponse(response, Buffer.alloc(TAR_BLOCK_SIZE * 2));
  response.end();
}

function tarArchiveSize(files) {
  let total = TAR_BLOCK_SIZE * 2;
  for (const file of files) {
    const tarPath = sanitizeTarPath(file.path);
    if (needsPaxPath(tarPath)) {
      const paxSize = Buffer.byteLength(paxRecord("path", tarPath));
      total += TAR_BLOCK_SIZE + roundUpToTarBlock(paxSize);
    }
    total += TAR_BLOCK_SIZE + roundUpToTarBlock(file.size);
  }
  return total;
}

function createTarHeader({ name, size, mtimeMs, typeflag }) {
  const buffer = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  const split = splitTarPath(name) || splitTarPath(tarSafeShortName(name));
  if (!split) {
    throw new Error(`Cannot fit path into tar header: ${name}`);
  }

  writeString(buffer, split.name, 0, 100);
  writeOctal(buffer, 0o644, 100, 8);
  writeOctal(buffer, 0, 108, 8);
  writeOctal(buffer, 0, 116, 8);
  writeTarNumber(buffer, size, 124, 12);
  writeTarNumber(buffer, Math.floor(Number(mtimeMs || Date.now()) / 1000), 136, 12);
  buffer.fill(0x20, 148, 156);
  writeString(buffer, typeflag, 156, 1);
  writeString(buffer, "ustar", 257, 6);
  writeString(buffer, "00", 263, 2);
  writeString(buffer, "transinloc", 265, 32);
  writeString(buffer, "transinloc", 297, 32);
  writeString(buffer, split.prefix, 345, 155);

  let checksum = 0;
  for (const byte of buffer) {
    checksum += byte;
  }
  writeOctal(buffer, checksum, 148, 8);
  return buffer;
}

function splitTarPath(name) {
  const bytes = Buffer.byteLength(name);
  if (bytes <= 100) {
    return { name, prefix: "" };
  }

  const parts = name.split("/");
  for (let index = 1; index < parts.length; index += 1) {
    const prefix = parts.slice(0, index).join("/");
    const basename = parts.slice(index).join("/");
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(basename) <= 100) {
      return { name: basename, prefix };
    }
  }

  return null;
}

function needsPaxPath(name) {
  return !splitTarPath(name);
}

function paxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 2;
  for (;;) {
    const candidate = Buffer.byteLength(`${length} ${body}`);
    if (candidate === length) {
      return `${length} ${body}`;
    }
    length = candidate;
  }
}

function sanitizeTarPath(value) {
  return sanitizeRelativePath(value).split(path.sep).join("/");
}

function tarFallbackName(file) {
  return tarSafeShortName(`${file.id}-${path.posix.basename(file.path)}`);
}

function tarSafeShortName(value) {
  const clean = sanitizeSegment(path.posix.basename(value));
  const bytes = Buffer.from(clean);
  if (bytes.length <= 96) {
    return clean;
  }
  return bytes.subarray(0, 96).toString("utf8").replace(/\uFFFD/g, "_");
}

function writeString(buffer, value, offset, length) {
  const bytes = Buffer.from(String(value), "utf8");
  bytes.copy(buffer, offset, 0, Math.min(bytes.length, length));
}

function writeOctal(buffer, value, offset, length) {
  const text = Math.floor(Number(value)).toString(8).padStart(length - 1, "0").slice(-(length - 1));
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function writeTarNumber(buffer, value, offset, length) {
  const number = Number(value);
  const maxOctal = 8 ** (length - 1) - 1;
  if (Number.isSafeInteger(number) && number <= maxOctal) {
    writeOctal(buffer, number, offset, length);
    return;
  }

  let big = BigInt(number);
  buffer.fill(0, offset, offset + length);
  for (let index = offset + length - 1; index >= offset; index -= 1) {
    buffer[index] = Number(big & 0xffn);
    big >>= 8n;
  }
  buffer[offset] |= 0x80;
}

function roundUpToTarBlock(size) {
  return Math.ceil(Number(size || 0) / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
}

async function writeTarPadding(response, size) {
  const padding = roundUpToTarBlock(size) - size;
  if (padding > 0) {
    await writeToResponse(response, Buffer.alloc(padding));
  }
}

function writeToResponse(response, chunk) {
  return new Promise((resolve, reject) => {
    response.write(chunk, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

export function parseRange(header, size) {
  if (!header) {
    return null;
  }

  const match = String(header).match(/^bytes=(\d*)-(\d*)$/);
  if (!match || size < 0) {
    return { valid: false };
  }

  let start;
  let end;

  if (match[1] === "" && match[2] === "") {
    return { valid: false };
  }

  if (match[1] === "") {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { valid: false };
    }
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
    return { valid: false };
  }

  return {
    valid: true,
    start,
    end: Math.min(end, size - 1)
  };
}

async function receiveCommand(args) {
  const { options, positionals } = parseArgs(args, new Set(["overwrite"]));
  const shareUrl = positionals[0];
  if (!shareUrl) {
    throw new Error("receive requires a transfer URL");
  }

  const parallel = Math.max(1, Number(options.parallel || DEFAULT_PARALLEL));
  const partSize = Math.max(1024 * 1024, parseByteSize(options["part-size"], DEFAULT_PART_SIZE));
  const rootUrl = new URL(shareUrl);
  const token = String(options.token || rootUrl.searchParams.get("token") || "");
  const manifest = await fetchManifest(rootUrl, token);
  const outputRoot = path.resolve(String(options.out || `./${sanitizeSegment(manifest.name || "transinloc-download")}`));
  const destinationPlan = buildDestinationPlan(manifest.files, outputRoot);
  const filesToDownload = await preflightDestinationPlan(destinationPlan, Boolean(options.overwrite));
  const bytesToDownload = filesToDownload.reduce((sum, item) => sum + Number(item.file.size || 0), 0);
  const progress = createProgress(bytesToDownload);

  console.log(`\nReceiving: ${manifest.name}`);
  console.log(`Files: ${manifest.files.length}`);
  console.log(`Total: ${formatBytes(manifest.totalBytes)}`);
  if (manifest.checksum) {
    console.log(`Integrity: ${manifest.checksum}`);
  }
  console.log(`Output: ${outputRoot}`);
  console.log(`Parallel: ${parallel}, part size: ${formatBytes(partSize)}`);
  console.log("");

  if (filesToDownload.length === 0) {
    console.log("Everything already exists with matching size.");
    return;
  }

  progress.start();
  for (const item of filesToDownload) {
    await downloadFile({
      rootUrl,
      token,
      file: item.file,
      destination: item.destination,
      parallel,
      partSize,
      overwrite: Boolean(options.overwrite),
      progress
    });
  }
  progress.stop();

  console.log("");
  console.log(`Done: ${outputRoot}`);
}

async function fetchManifest(rootUrl, token) {
  const manifestUrl = new URL("/manifest.json", rootUrl.origin);
  if (token) {
    manifestUrl.searchParams.set("token", token);
  }

  const response = await fetch(manifestUrl, authFetchOptions(token));
  if (!response.ok) {
    throw new Error(`Cannot fetch manifest: HTTP ${response.status}`);
  }

  const manifest = await response.json();
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error("Invalid manifest received from sender");
  }

  manifest.totalBytes = manifest.files.reduce((sum, file) => sum + Number(file.size || 0), 0);
  return manifest;
}

function authFetchOptions(token, headers = {}) {
  return token
    ? { headers: { ...headers, "x-transinloc-token": token } }
    : { headers };
}

async function downloadFile({ rootUrl, token, file, destination, parallel, partSize, overwrite, progress }) {
  await fsp.mkdir(path.dirname(destination), { recursive: true });

  const tempPath = `${destination}.part`;
  try {
    await fsp.rm(tempPath, { force: true });
    const handle = await fsp.open(tempPath, "w");
    await handle.truncate(file.size);
    await handle.close();

    const shouldUseRanges = file.size > partSize && parallel > 1;
    if (shouldUseRanges) {
      await downloadFileInParts({
        rootUrl,
        token,
        file,
        tempPath,
        parallel,
        partSize,
        progress
      });
    } else {
      await downloadWholeFile({
        rootUrl,
        token,
        file,
        tempPath,
        progress
      });
    }

    const stat = await fsp.stat(tempPath);
    if (stat.size !== file.size) {
      throw new Error(`Size mismatch for ${file.path}: expected ${file.size}, got ${stat.size}`);
    }

    if (file.sha256) {
      const actual = await hashFile(tempPath, "sha256");
      if (actual !== file.sha256) {
        throw new Error(`Checksum mismatch for ${file.path}`);
      }
    }

    if (overwrite) {
      await fsp.rm(destination, { force: true });
    }
    await fsp.rename(tempPath, destination);
    if (file.mtimeMs) {
      await fsp.utimes(destination, new Date(), new Date(file.mtimeMs)).catch(() => {});
    }
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function downloadWholeFile({ rootUrl, token, file, tempPath, progress }) {
  const url = fileUrl(rootUrl, token, file);
  const response = await fetch(url, authFetchOptions(token));
  if (!response.ok) {
    throw new Error(`Failed to download ${file.path}: HTTP ${response.status}`);
  }

  const handle = await fsp.open(tempPath, "r+");
  try {
    await writeResponseBodyAtOffset(response, handle, 0, progress, file.id);
  } finally {
    await handle.close();
  }
}

async function downloadFileInParts({ rootUrl, token, file, tempPath, parallel, partSize, progress }) {
  const ranges = [];
  for (let start = 0; start < file.size; start += partSize) {
    ranges.push({
      start,
      end: Math.min(start + partSize - 1, file.size - 1)
    });
  }

  let nextIndex = 0;
  let fallbackUsed = false;

  async function worker() {
    while (nextIndex < ranges.length && !fallbackUsed) {
      const range = ranges[nextIndex];
      nextIndex += 1;

      const ok = await downloadRange({
        rootUrl,
        token,
        file,
        tempPath,
        range,
        progress
      });

      if (!ok) {
        fallbackUsed = true;
        break;
      }
    }
  }

  const workerCount = Math.min(parallel, ranges.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (fallbackUsed) {
    progress.subtract(progress.fileBytes.get(file.id) || 0);
    progress.fileBytes.set(file.id, 0);
    await downloadWholeFile({ rootUrl, token, file, tempPath, progress });
  }
}

async function downloadRange({ rootUrl, token, file, tempPath, range, progress }) {
  const response = await fetch(
    fileUrl(rootUrl, token, file),
    authFetchOptions(token, {
      range: `bytes=${range.start}-${range.end}`
    })
  );

  if (response.status !== 206) {
    return false;
  }

  const handle = await fsp.open(tempPath, "r+");
  try {
    await writeResponseBodyAtOffset(response, handle, range.start, progress, file.id);
  } finally {
    await handle.close();
  }

  return true;
}

async function writeResponseBodyAtOffset(response, handle, offset, progress, fileId) {
  if (!response.body) {
    throw new Error("HTTP response has no body");
  }

  const reader = response.body.getReader();
  let position = offset;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    await handle.write(buffer, 0, buffer.length, position);
    position += buffer.length;
    progress.add(buffer.length, fileId);
  }
}

function fileUrl(rootUrl, token, file) {
  const url = new URL(`/files/${encodeURIComponent(file.id)}/${encodeURIComponent(path.basename(file.path))}`, rootUrl.origin);
  if (token) {
    url.searchParams.set("token", token);
  }
  return url;
}

function createProgress(totalBytes) {
  let downloaded = 0;
  const startedAt = Date.now();
  const fileBytes = new Map();
  let timer = null;

  function render() {
    const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.001);
    const speed = downloaded / elapsedSeconds;
    const percent = totalBytes > 0 ? (downloaded / totalBytes) * 100 : 100;
    const remaining = Math.max(totalBytes - downloaded, 0);
    const eta = speed > 0 ? `${Math.ceil(remaining / speed)}s` : "?";
    process.stdout.write(
      `\r${percent.toFixed(1).padStart(5)}%  ${formatBytes(downloaded)} / ${formatBytes(totalBytes)}  ${formatBytes(speed)}/s  ETA ${eta}     `
    );
  }

  return {
    fileBytes,
    start() {
      render();
      timer = setInterval(render, 500);
    },
    stop() {
      if (timer) {
        clearInterval(timer);
      }
      render();
      process.stdout.write("\n");
    },
    add(bytes, fileId) {
      downloaded += bytes;
      if (fileId) {
        fileBytes.set(fileId, (fileBytes.get(fileId) || 0) + bytes);
      }
    },
    subtract(bytes) {
      downloaded = Math.max(downloaded - bytes, 0);
    }
  };
}

async function createManifest(rootPaths, transferName) {
  const files = [];
  const seenRelativePaths = new Set();
  const skipped = [];

  for (const rootPath of rootPaths) {
    const rootStat = await fsp.lstat(rootPath).catch(() => null);
    if (!rootStat) {
      throw new Error(`Path does not exist: ${rootPath}`);
    }

    await walkPath({
      absolutePath: rootPath,
      relativePath: path.basename(rootPath),
      files,
      seenRelativePaths,
      skipped
    });
  }

  if (files.length === 0) {
    throw new Error("No regular files found to send");
  }

  files.sort((left, right) => left.path.localeCompare(right.path));
  files.forEach((file, index) => {
    file.id = index.toString(36);
  });

  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);

  if (skipped.length > 0) {
    console.warn(`Skipped ${skipped.length} symlink(s).`);
  }

  return {
    version: 1,
    name: transferName,
    createdAt: new Date().toISOString(),
    range: true,
    checksum: null,
    totalBytes,
    files
  };
}

async function attachChecksums(files) {
  for (const file of files) {
    file.sha256 = await hashFile(file.absolutePath, "sha256");
  }
}

async function hashFile(absolutePath, algorithm) {
  const hash = crypto.createHash(algorithm);
  for await (const chunk of fs.createReadStream(absolutePath, { highWaterMark: STREAM_BUFFER_SIZE })) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function walkPath({ absolutePath, relativePath, files, seenRelativePaths, skipped }) {
  const stat = await fsp.lstat(absolutePath);
  if (stat.isSymbolicLink()) {
    skipped.push(absolutePath);
    return;
  }

  const relativePosixPath = toPosixPath(relativePath);

  if (stat.isDirectory()) {
    const entries = await fsp.readdir(absolutePath);
    entries.sort((left, right) => left.localeCompare(right));
    for (const entry of entries) {
      await walkPath({
        absolutePath: path.join(absolutePath, entry),
        relativePath: path.join(relativePath, entry),
        files,
        seenRelativePaths,
        skipped
      });
    }
    return;
  }

  if (!stat.isFile()) {
    return;
  }

  if (seenRelativePaths.has(relativePosixPath)) {
    throw new Error(`Duplicate relative path in transfer: ${relativePosixPath}`);
  }
  seenRelativePaths.add(relativePosixPath);

  files.push({
    id: "",
    path: relativePosixPath,
    size: stat.size,
    mtimeMs: Math.floor(stat.mtimeMs),
    absolutePath
  });
}

function publicManifest(manifest) {
  return {
    version: manifest.version,
    name: manifest.name,
    createdAt: manifest.createdAt,
    range: manifest.range,
    checksum: manifest.checksum,
    totalBytes: manifest.totalBytes,
    files: manifest.files.map((file) => ({
      id: file.id,
      path: file.path,
      size: file.size,
      mtimeMs: file.mtimeMs,
      sha256: file.sha256 || null
    }))
  };
}

function buildDestinationPlan(files, outputRoot) {
  const used = new Map();
  return files.map((file) => {
    const safeRelativePath = sanitizeRelativePath(file.path);
    let destination = path.join(outputRoot, safeRelativePath);
    const normalized = destination.toLowerCase();

    if (used.has(normalized)) {
      const parsed = path.parse(destination);
      destination = path.join(parsed.dir, `${parsed.name}.${file.id}${parsed.ext}`);
    }

    used.set(destination.toLowerCase(), file.path);
    return { file, destination };
  });
}

async function preflightDestinationPlan(plan, overwrite) {
  const result = [];
  const conflicts = [];

  for (const item of plan) {
    const stat = await fsp.stat(item.destination).catch(() => null);
    if (!stat) {
      result.push(item);
      continue;
    }

    if (stat.isFile() && stat.size === item.file.size && !overwrite) {
      if (!item.file.sha256) {
        continue;
      }
      const actual = await hashFile(item.destination, "sha256");
      if (actual === item.file.sha256) {
        continue;
      }
    }

    if (!overwrite) {
      conflicts.push(item.destination);
      continue;
    }

    result.push(item);
  }

  if (conflicts.length > 0) {
    throw new Error(`Destination already contains different file(s). Use --overwrite or choose another --out:\n${conflicts.join("\n")}`);
  }

  return result;
}

export function sanitizeRelativePath(value) {
  const raw = String(value).replaceAll("\\", "/");
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw) || raw.split("/").includes("..")) {
    throw new Error(`Unsafe path in manifest: ${value}`);
  }

  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === "." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    throw new Error(`Unsafe path in manifest: ${value}`);
  }

  return normalized
    .split("/")
    .map(sanitizeSegment)
    .join(path.sep);
}

export function sanitizeSegment(value) {
  const cleaned = String(value)
    .replace(/[<>:"|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  return cleaned || "_";
}

function renderIndexPage(manifest, request, token) {
  const host = request.headers.host || "localhost";
  const pageUrl = `http://${host}/?${token ? `token=${encodeURIComponent(token)}` : ""}`;
  const manifestUrl = `/manifest.json${token ? `?token=${encodeURIComponent(token)}` : ""}`;
  const archiveUrl = `/archive.tar${token ? `?token=${encodeURIComponent(token)}` : ""}`;
  const downloadLinks = manifest.files.slice(0, 200).map((file) => {
    const url = `/files/${encodeURIComponent(file.id)}/${encodeURIComponent(path.basename(file.path))}${token ? `?token=${encodeURIComponent(token)}` : ""}`;
    return `<li><a href="${escapeHtml(url)}">${escapeHtml(file.path)}</a><span>${escapeHtml(formatBytes(file.size))}</span></li>`;
  }).join("");
  const hiddenCount = Math.max(manifest.files.length - 200, 0);
  const cliCommand = `transinloc receive "${pageUrl}" --out . --parallel ${DEFAULT_PARALLEL}`;

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(manifest.name)} - transinloc</title>
  <style>
    :root {
      color-scheme: light dark;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --line: color-mix(in srgb, currentColor 14%, transparent);
      --muted: color-mix(in srgb, currentColor 68%, transparent);
      --accent: #1677ff;
    }
    body { margin: 0; padding: 28px; line-height: 1.45; }
    main { max-width: 980px; margin: 0 auto; }
    header { display: flex; align-items: flex-end; justify-content: space-between; gap: 24px; margin-bottom: 28px; border-bottom: 1px solid var(--line); padding-bottom: 22px; }
    h1 { margin: 0 0 8px; font-size: clamp(28px, 5vw, 42px); line-height: 1.05; }
    h2 { font-size: 18px; margin: 28px 0 12px; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    pre { overflow-x: auto; padding: 14px 16px; border: 1px solid var(--line); border-radius: 8px; margin: 0; }
    ul { padding: 0; list-style: none; }
    li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 16px; padding: 10px 0; border-bottom: 1px solid var(--line); }
    li a { overflow-wrap: anywhere; }
    a { color: LinkText; }
    button, .button { border: 1px solid var(--line); border-radius: 8px; background: Canvas; color: CanvasText; padding: 10px 13px; text-decoration: none; font: inherit; cursor: pointer; }
    .button.primary { background: var(--accent); color: white; border-color: var(--accent); }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .meta { margin: 0; color: var(--muted); }
    .command { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: start; }
    .small { color: var(--muted); font-size: 14px; }
    @media (max-width: 700px) {
      body { padding: 18px; }
      header, .command { display: block; }
      .actions { margin-top: 18px; }
      .command button { margin-top: 10px; width: 100%; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>${escapeHtml(manifest.name)}</h1>
        <p class="meta">${manifest.files.length} file(s), ${escapeHtml(formatBytes(manifest.totalBytes))}${manifest.checksum ? `, ${escapeHtml(manifest.checksum)}` : ""}</p>
      </div>
      <div class="actions">
        <a class="button primary" href="${escapeHtml(archiveUrl)}">Download TAR</a>
        <a class="button" href="${escapeHtml(manifestUrl)}">Manifest</a>
      </div>
    </header>
    <h2>Fast CLI download</h2>
    <div class="command">
      <pre id="cli">${escapeHtml(cliCommand)}</pre>
      <button type="button" data-copy="cli">Copy</button>
    </div>
    <h2>Files</h2>
    <ul>${downloadLinks}</ul>
    ${hiddenCount ? `<p class="small">${hiddenCount} more file(s). Use CLI, TAR, or manifest for the full transfer.</p>` : ""}
  </main>
  <script>
    document.querySelector("[data-copy]")?.addEventListener("click", async (event) => {
      const element = document.getElementById(event.currentTarget.dataset.copy);
      await navigator.clipboard.writeText(element.textContent);
      event.currentTarget.textContent = "Copied";
      setTimeout(() => { event.currentTarget.textContent = "Copy"; }, 1200);
    });
  </script>
</body>
</html>`;
}

function randomToken() {
  return crypto.randomBytes(8).toString("hex");
}

function defaultTransferName(positionals) {
  if (positionals.length === 1) {
    return path.basename(path.resolve(positionals[0])) || "transinloc-transfer";
  }
  return `transinloc-${positionals.length}-items`;
}

function toPosixPath(value) {
  return String(value).split(path.sep).join("/");
}

function shareHostsForBinding(host) {
  if (host && host !== "0.0.0.0" && host !== "::") {
    return [host];
  }

  const adapters = [];
  for (const [name, networkEntries] of Object.entries(os.networkInterfaces())) {
    for (const entry of networkEntries || []) {
      if (entry.family === "IPv4" && !entry.internal) {
        adapters.push({ name, address: entry.address, virtual: isLikelyVirtualInterface(name, entry.address) });
      }
    }
  }

  const physical = adapters.filter((adapter) => !adapter.virtual).map((adapter) => adapter.address);
  const virtual = adapters.filter((adapter) => adapter.virtual).map((adapter) => adapter.address);
  const result = [...physical, ...virtual];
  return result.length > 0 ? result : ["127.0.0.1"];
}

function isLikelyVirtualInterface(name, address) {
  const lowerName = name.toLowerCase();
  if (/docker|bridge|vmnet|vbox|utun|awdl|llw|tailscale|zt|zerotier/.test(lowerName)) {
    return true;
  }
  if (address.startsWith("169.254.")) {
    return true;
  }
  return false;
}

function buildShareUrl(host, port, token) {
  const safeHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const portPart = port ? `:${port}` : "";
  const tokenPart = token ? `?token=${encodeURIComponent(token)}` : "";
  return `http://${safeHost}${portPart}/${tokenPart}`;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unitIndex = 0;
  let amount = value;
  while (amount >= 1024 && unitIndex < units.length - 1) {
    amount /= 1024;
    unitIndex += 1;
  }
  return `${amount.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function encodeRFC5987ValueChars(value) {
  return encodeURIComponent(value)
    .replace(/['()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\*/g, "%2A");
}

if (process.argv[1] === __filename) {
  await main();
}
