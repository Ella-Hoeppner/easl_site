// Zip files, for downloading a sketch's files and uploading them back:
// `writeZip` makes stored (uncompressed) zips, and `readZip` reads stored
// and deflated entries (deflated by the browser's DecompressionStream),
// which covers what common zip tools make. Zip64 and encryption aren't
// supported.

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
// General-purpose flag bit 11: names are UTF-8.
const UTF8_NAMES = 0x0800;
// MS-DOS attribute marking a directory entry.
const DIRECTORY = 0x10;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** `date` as MS-DOS time and date fields. */
function dosTime(date) {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((Math.max(date.getFullYear(), 1980) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * A zip of `entries`, as a Blob: `{path, text}` for a file (its text stored
 * as UTF-8), `{path}` with a path ending in "/" for a folder.
 */
export function writeZip(entries, date = new Date()) {
  const encoder = new TextEncoder();
  const { time, day } = dosTime(date);
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const folder = entry.text === undefined;
    const data = folder ? new Uint8Array() : encoder.encode(entry.text);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, LOCAL_HEADER, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, UTF8_NAMES, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, time, true);
    local.setUint16(12, day, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(local, name, data);
    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, CENTRAL_HEADER, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 20, true);
    header.setUint16(8, UTF8_NAMES, true);
    header.setUint16(10, 0, true);
    header.setUint16(12, time, true);
    header.setUint16(14, day, true);
    header.setUint32(16, crc, true);
    header.setUint32(20, data.length, true);
    header.setUint32(24, data.length, true);
    header.setUint16(28, name.length, true);
    header.setUint32(38, folder ? DIRECTORY : 0, true);
    header.setUint32(42, offset, true);
    central.push(header, name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((size, part) => size + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, END_OF_CENTRAL, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}

/** Inflates raw deflate data, failing once it passes `limit` bytes. */
async function inflate(raw, limit) {
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      reader.cancel();
      throw new Error("The zip's files are too large.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/**
 * The entries of the zip in `buffer` (an ArrayBuffer): `{path, bytes}` for
 * files and `{path}` for folders (whose paths end in "/"). Fails with an
 * Error saying what's wrong, including when its entries number more than
 * `maxEntries` or its files hold more than `maxBytes` together.
 */
export async function readZip(buffer, { maxEntries = 1000, maxBytes = 8 * 1024 * 1024 } = {}) {
  const view = new DataView(buffer);
  const damaged = () => new Error("The zip file is damaged.");
  let end = -1;
  const lowest = Math.max(0, buffer.byteLength - 22 - 0xffff);
  for (let i = buffer.byteLength - 22; i >= lowest; i--) {
    if (view.getUint32(i, true) === END_OF_CENTRAL) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("That isn't a zip file.");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) throw new Error("Zip64 files aren't supported.");
  if (count > maxEntries) throw new Error("The zip has too many files.");
  const decoder = new TextDecoder();
  const entries = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > buffer.byteLength || view.getUint32(at, true) !== CENTRAL_HEADER) throw damaged();
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const compressedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const localOffset = view.getUint32(at + 42, true);
    if (at + 46 + nameLength > buffer.byteLength) throw damaged();
    const path = decoder.decode(new Uint8Array(buffer, at + 46, nameLength)).replaceAll("\\", "/");
    at += 46 + nameLength + extraLength + commentLength;
    if (path.endsWith("/")) {
      entries.push({ path });
      continue;
    }
    if (flags & 1) throw new Error("Encrypted zips aren't supported.");
    total += size;
    if (total > maxBytes) throw new Error("The zip's files are too large.");
    if (localOffset + 30 > buffer.byteLength || view.getUint32(localOffset, true) !== LOCAL_HEADER) throw damaged();
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    if (start + compressedSize > buffer.byteLength) throw damaged();
    const raw = new Uint8Array(buffer, start, compressedSize);
    let bytes;
    if (method === 0) bytes = raw;
    else if (method === 8) bytes = await inflate(raw, maxBytes - total + size);
    else throw new Error(`${path} is compressed in a way this can't read.`);
    entries.push({ path, bytes });
  }
  return entries;
}
