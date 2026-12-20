// Test-side zip reader: verifies the encoder's output by independent parsing —
// central-directory driven, inflating every entry back to its source bytes.
import { inflateRawSync } from "node:zlib";

export interface ZipEntryRead {
  name: string;
  bytes: Uint8Array;
  compressed: boolean;
}

export function parseZip(zip: Uint8Array): ZipEntryRead[] {
  const buf = Buffer.from(zip);
  // End-of-central-directory: sig PK\x05\x06, located within the last 64KB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("no end-of-central-directory signature");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize !== eocd) {
    throw new Error(`central directory does not abut the EOCD record (offset ${cdOffset} size ${cdSize} eocd ${eocd})`);
  }
  const entries: ZipEntryRead[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`bad central-directory sig at ${p}`);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    // Walk the local header to find the data start.
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`bad local sig for ${name}`);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compressedBytes = buf.subarray(dataStart, dataStart + compSize);
    const bytes = method === 8 ? new Uint8Array(inflateRawSync(compressedBytes)) : new Uint8Array(compressedBytes);
    entries.push({ name, bytes, compressed: method === 8 });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
