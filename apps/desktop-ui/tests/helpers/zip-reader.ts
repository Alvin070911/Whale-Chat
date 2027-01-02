export interface ParsedZipEntry {
  name: string;
  data: Uint8Array;
  flags: number;
  method: number;
  crc: number;
}

/** 测试用 ZIP 读取器：只接受本项目导出的 store-only ZIP，按中央目录解析。 */
export function readZipEntries(zip: Uint8Array): ParsedZipEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let offset = zip.byteLength - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("EOCD not found");
  const total = view.getUint16(eocd + 10, true);
  let central = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const entries: ParsedZipEntry[] = [];
  for (let index = 0; index < total; index += 1) {
    if (view.getUint32(central, true) !== 0x02014b50) throw new Error("bad central header");
    const flags = view.getUint16(central + 8, true);
    const method = view.getUint16(central + 10, true);
    const crc = view.getUint32(central + 16, true);
    const compressed = view.getUint32(central + 20, true);
    const uncompressed = view.getUint32(central + 24, true);
    const nameLen = view.getUint16(central + 28, true);
    const extraLen = view.getUint16(central + 30, true);
    const commentLen = view.getUint16(central + 32, true);
    const localOffset = view.getUint32(central + 42, true);
    const name = decoder.decode(zip.subarray(central + 46, central + 46 + nameLen));
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error("bad local header: " + name);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (compressed !== uncompressed) throw new Error("unexpected compressed entry: " + name);
    entries.push({ name, data: zip.slice(dataStart, dataStart + compressed), flags, method, crc });
    central += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
