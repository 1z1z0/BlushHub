/** Minimal LevelDB 1.x reader and WAL encoder for Chromium Local Storage. */
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const BLOCK = 32768;
const LIMIT = 128 * 1024 * 1024;
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0x82f63b78 : 0);
  return i;
});

export function crc32c(bytes) {
  let n = -1;
  for (const b of bytes) n = crcTable[(n ^ b) & 255] ^ (n >>> 8);
  return ~n >>> 0;
}

export function maskedCRC(bytes) {
  const n = crc32c(bytes);
  return (((n >>> 15) | (n << 17)) + 0xa282ead8) >>> 0;
}

function check(ok) {
  if (!ok) throw new Error("LevelDB 格式不支持、数据不完整或校验失败，已停止操作。");
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }
  get left() { return this.bytes.length - this.pos; }
  take(n) {
    check(Number.isSafeInteger(n) && n >= 0 && n <= this.left);
    this.pos += n;
    return this.bytes.subarray(this.pos - n, this.pos);
  }
  byte() { return this.take(1)[0]; }
  number() {
    let n = 0;
    for (let shift = 0; shift <= 49; shift += 7) {
      const b = this.byte();
      n += (b & 127) * 2 ** shift;
      if (b < 128) {
        check(Number.isSafeInteger(n));
        return n;
      }
    }
    check(false);
  }
  slice() { return this.take(this.number()); }
}

function sized(bytes) {
  const header = [];
  let n = bytes.length;
  while (n >= 128) {
    header.push((n & 127) | 128);
    n >>>= 7;
  }
  return Buffer.concat([Buffer.from([...header, n]), bytes]);
}

export function appendBatch(log, sequence, puts) {
  const header = Buffer.alloc(12);
  check(sequence > 0n && sequence + BigInt(puts.length) <= 1n << 56n);
  header.writeBigUInt64LE(sequence);
  header.writeUInt32LE(puts.length, 8);
  let batch = Buffer.concat([header, ...puts.flatMap(([key, value]) =>
    [Buffer.from([1]), sized(key), sized(value)])]);
  const parts = [log];
  let left = BLOCK - log.length % BLOCK;
  let first = true;
  while (batch.length) {
    if (left < 7) {
      parts.push(Buffer.alloc(left));
      left = BLOCK;
    }
    const length = Math.min(batch.length, left - 7);
    const last = length === batch.length;
    const record = Buffer.alloc(7 + length);
    record.writeUInt16LE(length, 4);
    record[6] = first ? (last ? 1 : 2) : (last ? 4 : 3);
    batch.copy(record, 7, 0, length);
    record.writeUInt32LE(maskedCRC(record.subarray(6)));
    parts.push(record);
    batch = batch.subarray(length);
    left = BLOCK;
    first = false;
  }
  return Buffer.concat(parts);
}

export function* records(log) {
  let fragments = [];
  for (let start = 0; start < log.length; start += BLOCK) {
    const r = new Reader(log.subarray(start, start + BLOCK));
    while (r.left >= 7) {
      const header = r.take(7);
      const type = header[6];
      const data = r.take(header.readUInt16LE(4));
      check(maskedCRC(Buffer.concat([header.subarray(6), data])) === header.readUInt32LE());
      check(fragments.length ? type === 3 || type === 4 : type === 1 || type === 2);
      fragments.push(data);
      if (type === 1 || type === 4) {
        yield new Reader(Buffer.concat(fragments));
        fragments = [];
      }
    }
    check(!r.left || (r.bytes.length === BLOCK && r.take(r.left).every(b => !b)));
  }
  check(!fragments.length);
}

export function unsnappy(bytes) {
  const r = new Reader(bytes);
  const size = r.number();
  check(size <= LIMIT);
  const out = Buffer.alloc(size);
  let pos = 0;
  while (r.left) {
    const tag = r.byte();
    const kind = tag & 3;
    const high = tag >>> 2;
    if (!kind) {
      const len = 1 + (high < 60 ? high : r.take(high - 59).readUIntLE(0, high - 59));
      check(pos + len <= size);
      r.take(len).copy(out, pos);
      pos += len;
    } else {
      const len = kind === 1 ? 4 + (high & 7) : 1 + high;
      const offset = kind === 1 ? ((tag & 224) << 3) + r.byte()
        : kind === 2 ? r.take(2).readUInt16LE() : r.take(4).readUInt32LE();
      check(offset > 0 && offset <= pos && pos + len <= size);
      for (let i = 0; i < len; i++, pos++) out[pos] = out[pos - offset];
    }
  }
  check(pos === size);
  return out;
}

function* block(file, handle) {
  const start = handle.number();
  const end = start + handle.number();
  check(end + 5 <= file.length - 48 && file[end] <= 1);
  check(maskedCRC(file.subarray(start, end + 1)) === file.readUInt32LE(end + 1));
  const raw = file.subarray(start, end);
  const bytes = file[end] ? unsnappy(raw) : raw;
  const limit = bytes.length - 4 * (bytes.readUInt32LE(bytes.length - 4) + 1);
  check(limit >= 0);
  const r = new Reader(bytes.subarray(0, limit));
  let key = Buffer.alloc(0);
  while (r.left) {
    const shared = r.number(), fresh = r.number(), length = r.number();
    check(shared <= key.length && shared + fresh <= 1024 * 1024);
    key = Buffer.concat([key.subarray(0, shared), r.take(fresh)]);
    yield [key, r.take(length)];
  }
}

export function* tableEntries(file) {
  check(file.length >= 48 && file.readBigUInt64LE(file.length - 8) === 0xdb4775248b80fb57n);
  const footer = new Reader(file.subarray(-48));
  footer.number();
  footer.number();
  for (const [, handle] of block(file, footer)) {
    for (const [key, value] of block(file, new Reader(handle))) {
      check(key.length >= 8);
      const tag = key.readBigUInt64LE(key.length - 8);
      yield [key.subarray(0, -8), value, tag >> 8n, Number(tag & 255n)];
    }
  }
}

// Replay version edits so deleted tables, old logs and stale values cannot win.
function manifest(bytes) {
  const tables = new Map();
  let log, sequence, prev = 0;
  for (const r of records(bytes)) {
    while (r.left) {
      switch (r.number()) {
        case 1: check(r.slice().toString() === "leveldb.BytewiseComparator"); break;
        case 2: log = r.number(); break;
        case 3: r.number(); break;
        case 4: sequence = BigInt(r.number()); break;
        case 5: r.number(); r.slice(); break;
        case 6: r.number(); tables.delete(r.number()); break;
        case 7: {
          r.number();
          const id = r.number();
          tables.set(id, r.number());
          r.slice();
          r.slice();
          break;
        }
        case 9: prev = r.number(); break;
        default: check(false);
      }
    }
  }
  check(log != null && sequence != null);
  return { tables, log, prev, sequence };
}

export async function listDatabase(dir) {
  check((await lstat(dir)).isDirectory());
  const files = await readdir(dir, { withFileTypes: true });
  let size = 0;
  for (const file of files) {
    check(file.isFile() && /^(?:CURRENT|LOCK|LOG(?:\.old)?|MANIFEST-\d+|\d+\.(?:ldb|sst|log|dbtmp))$/.test(file.name));
    const info = await lstat(join(dir, file.name));
    size += info.size;
    check(info.isFile() && size <= LIMIT && (file.name !== "LOCK" || !info.size));
  }
  return files.map(f => f.name).sort();
}

export const PREFIX = "_app://-\x00\x01";
export async function readDatabase(dir) {
  const files = await listDatabase(dir);
  const read = name => readFile(join(dir, name));
  const name = (await read("CURRENT")).toString().trim();
  check(/^MANIFEST-\d+$/.test(name));
  const version = manifest(await read(name));
  const values = new Map();
  let sequence = version.sequence;
  function visit(key, value, seq, type) {
    check(type === 0 || type === 1);
    if (seq > sequence) sequence = seq;
    const name = key.toString("latin1");
    if (!name.startsWith(PREFIX + "statsig.")) return;
    if (values.has(name) && values.get(name).seq >= seq) return;
    values.set(name, { seq, value: type ? value : null });
  }
  for (const [id, size] of version.tables) {
    const file = files.find(f => /^\d+\.(ldb|sst)$/.test(f) && parseInt(f, 10) === id);
    check(file);
    const table = await read(file);
    check(table.length === size);
    for (const entry of tableEntries(table)) visit(...entry);
  }
  const logs = files.filter(f => /^\d+\.log$/.test(f) &&
    (parseInt(f, 10) >= version.log || parseInt(f, 10) === version.prev))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  check(logs.length && parseInt(logs.at(-1), 10) >= version.log);
  for (const file of logs) {
    for (const r of records(await read(file))) {
      let seq = r.take(8).readBigUInt64LE();
      const count = r.take(4).readUInt32LE();
      for (let i = 0; i < count; i++) {
        const type = r.byte();
        visit(r.slice(), type ? r.slice() : null, seq++, type);
      }
      check(!r.left);
    }
  }
  const entries = new Map();
  for (const [name, { value }] of values) {
    if (!value) continue;
    check(value[0] === 1 || (value[0] === 0 && value.length % 2 === 1));
    entries.set(name.slice(PREFIX.length), value.subarray(1).toString(value[0] ? "latin1" : "utf16le"));
  }
  return { entries, sequence, log: join(dir, logs.at(-1)) };
}
