const MAX_SIZE = 0xfffffffe;
const MAX_ENTRIES = 0xfffe;
const UTF8_NAMES = 0x0800;
const CHUNK_SIZE = 1024 * 1024;
const encoder = new TextEncoder();
const crcTable = new Uint32Array(256);

for (let initial = 0; initial < crcTable.length; initial++) {
  let remainder = initial;
  for (let bit = 0; bit < 8; bit++) {
    remainder = remainder & 1 ? 0xedb88320 ^ (remainder >>> 1) : remainder >>> 1;
  }
  crcTable[initial] = remainder;
}

async function crc32(blob) {
  let crc = 0xffffffff;
  for (let offset = 0; offset < blob.size; offset += CHUNK_SIZE) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK_SIZE).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) {
      crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return dosDate(new Date());
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  return {
    time: (date.getHours() << 11) + (date.getMinutes() << 5) + (date.getSeconds() >> 1),
    day: ((year - 1980) << 9) + ((date.getMonth() + 1) << 5) + date.getDate(),
  };
}

function localHeader(entry) {
  const header = new DataView(new ArrayBuffer(30));
  header.setUint32(0, 0x04034b50, true);
  header.setUint16(4, 20, true);
  header.setUint16(6, UTF8_NAMES, true);
  header.setUint16(10, entry.time, true);
  header.setUint16(12, entry.day, true);
  header.setUint32(14, entry.crc, true);
  header.setUint32(18, entry.size, true);
  header.setUint32(22, entry.size, true);
  header.setUint16(26, entry.name.length, true);
  return header.buffer;
}

function centralHeader(entry) {
  const header = new DataView(new ArrayBuffer(46));
  header.setUint32(0, 0x02014b50, true);
  header.setUint16(4, 20, true);
  header.setUint16(6, 20, true);
  header.setUint16(8, UTF8_NAMES, true);
  header.setUint16(12, entry.time, true);
  header.setUint16(14, entry.day, true);
  header.setUint32(16, entry.crc, true);
  header.setUint32(20, entry.size, true);
  header.setUint32(24, entry.size, true);
  header.setUint16(28, entry.name.length, true);
  header.setUint32(42, entry.offset, true);
  return header.buffer;
}

function archiveEnd(count, directorySize, directoryOffset) {
  const footer = new DataView(new ArrayBuffer(22));
  footer.setUint32(0, 0x06054b50, true);
  footer.setUint16(8, count, true);
  footer.setUint16(10, count, true);
  footer.setUint32(12, directorySize, true);
  footer.setUint32(16, directoryOffset, true);
  return footer.buffer;
}

function safeName(name) {
  return typeof name === 'string' && name.length > 0 && !/^[a-z]:|[\\\0]/i.test(name)
    && name.split('/').every(part => part && part !== '.' && part !== '..');
}

export async function makeZip(entries, timestamp = new Date()) {
  if (entries.length > MAX_ENTRIES) {
    throw new Error('這批紀錄的檔案太多，請分批匯出 ZIP。');
  }

  let dataSize = 0;
  let directorySize = 0;
  const usedNames = new Set();
  const dataParts = [];
  const directoryParts = [];

  for (const file of entries) {
    if (!safeName(file.name) || usedNames.has(file.name)) {
      throw new Error('ZIP 內的檔名無效或重複。');
    }
    usedNames.add(file.name);
    const name = encoder.encode(file.name);
    const data = file.data instanceof Blob ? file.data : new Blob([file.data]);
    const offset = dataSize;
    dataSize += 30 + name.length + data.size;
    directorySize += 46 + name.length;
    if (name.length > 0xffff || dataSize + directorySize + 22 > MAX_SIZE) {
      throw new Error('ZIP 檔案太大，請減少影片或分批匯出。');
    }

    const stamp = dosDate(file.date === undefined ? timestamp : file.date);
    const entry = { name, offset, size: data.size, crc: await crc32(data), ...stamp };
    dataParts.push(localHeader(entry), name, data);
    directoryParts.push(centralHeader(entry), name);
  }

  return new Blob(
    dataParts.concat(directoryParts, archiveEnd(entries.length, directorySize, dataSize)),
    { type: 'application/zip' },
  );
}
