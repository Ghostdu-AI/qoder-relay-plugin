import { createWriteStream, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const version = process.argv[2] ||
  JSON.parse(readFileSync(path.join(root, ".qoder-plugin", "plugin.json"), "utf8")).version;
const out = path.join(root, "dist", `qoder-relay-plugin-${version}.zip`);
const items = [".qoder-plugin", ".mcp.json", "server", "runtime", "ui", "assets", "scripts", "README.md", "package.json"];

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(date) {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function walk(target, outList) {
  const full = path.join(root, target);
  const info = statSync(full);
  if (info.isDirectory()) {
    for (const entry of readdirSync(full).sort()) walk(path.join(target, entry), outList);
  } else {
    outList.push(target.split(path.sep).join("/"));
  }
}

const files = [];
for (const item of items) {
  const full = path.join(root, item);
  if (statSync(full, { throwIfNoEntry: false })) walk(item, files);
}

const localParts = [];
const centralParts = [];
let offset = 0;

for (const name of files) {
  const data = readFileSync(path.join(root, name));
  const compressed = deflateRawSync(data, { level: 9 });
  const checksum = crc32(data);
  const { time, date } = dosTime(statSync(path.join(root, name)).mtime);
  const nameBuffer = Buffer.from(name, "utf8");

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuffer.length, 26);
  local.writeUInt16LE(0, 28);
  localParts.push(local, nameBuffer, compressed);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(date, 14);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuffer.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(offset, 42);
  centralParts.push(central, nameBuffer);

  offset += local.length + nameBuffer.length + compressed.length;
}

const centralBuffer = Buffer.concat(centralParts);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralBuffer.length, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

mkdirSync(path.join(root, "dist"), { recursive: true });
const stream = createWriteStream(out);
for (const part of [...localParts, centralBuffer, end]) stream.write(part);
stream.end(() => {
  console.log(`created ${out} (${files.length} files)`);
  for (const name of files) console.log(`  ${name}`);
});
