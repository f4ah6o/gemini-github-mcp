const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

export interface ZipEntry {
  path: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let offset = bytes.byteLength - 22; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory record not found.");
}

export function listZipEntries(bytes: Uint8Array): ZipEntry[] {
  if (bytes.byteLength < 22) {
    throw new Error("Invalid ZIP archive: file is too small.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error("Invalid ZIP archive: Central Directory exceeds buffer bounds.");
  }

  const decoder = new TextDecoder("utf-8");
  const entries: ZipEntry[] = [];
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > bytes.byteLength || view.getUint32(pos, true) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error("Invalid ZIP archive: malformed Central Directory entry.");
    }
    const compressionMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const fileNameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const nameEnd = nameStart + fileNameLength;
    if (nameEnd > bytes.byteLength) {
      throw new Error("Invalid ZIP archive: file name exceeds buffer bounds.");
    }
    const path = decoder.decode(bytes.subarray(nameStart, nameEnd));
    entries.push({
      path,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = nameEnd + extraLength + commentLength;
  }

  return entries;
}

export async function extractZipEntry(
  bytes: Uint8Array,
  entry: ZipEntry,
  maxBytes: number,
): Promise<Uint8Array> {
  if (entry.uncompressedSize > maxBytes) {
    throw new Error(
      `Artifact file "${entry.path}" exceeds size limit (${entry.uncompressedSize} > max ${maxBytes} bytes).`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > bytes.byteLength || view.getUint32(offset, true) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error(`Invalid ZIP archive: malformed local file header for "${entry.path}".`);
  }

  const fileNameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + fileNameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength) {
    throw new Error(`Invalid ZIP archive: entry data exceeds buffer bounds for "${entry.path}".`);
  }

  const raw = bytes.subarray(dataStart, dataEnd);

  if (entry.compressionMethod === 0) {
    return raw;
  }
  if (entry.compressionMethod === 8) {
    const body = new Response(raw).body;
    if (!body) {
      return new Uint8Array();
    }
    const decompressed = body.pipeThrough(new DecompressionStream("deflate-raw"));
    const buffer = await new Response(decompressed).arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new Error(
        `Artifact file "${entry.path}" exceeds size limit after decompression (${buffer.byteLength} > max ${maxBytes} bytes).`,
      );
    }
    return new Uint8Array(buffer);
  }

  throw new Error(
    `Unsupported ZIP compression method (${entry.compressionMethod}) for "${entry.path}".`,
  );
}
