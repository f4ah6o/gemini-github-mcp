import { describe, expect, it } from "vitest";
import { extractZipEntry, listZipEntries } from "../src/zip.js";

async function deflateRaw(input: Uint8Array): Promise<Uint8Array> {
  const body = new Response(input).body;
  if (!body) return new Uint8Array();
  const compressed = body.pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

function buildTestZip(
  files: Array<{ name: string; data: Uint8Array; compressed: Uint8Array; method: number }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, file.method, true);
    lv.setUint32(18, file.compressed.length, true);
    lv.setUint32(22, file.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);

    const cdHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, file.method, true);
    cv.setUint32(20, file.compressed.length, true);
    cv.setUint32(24, file.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdHeader.set(nameBytes, 46);

    localParts.push(localHeader, file.compressed);
    cdParts.push(cdHeader);
    offset += localHeader.length + file.compressed.length;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const allParts = [...localParts, ...cdParts, eocd];
  const totalLen = allParts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const part of allParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

describe("zip", () => {
  it("lists and extracts both stored and deflate-compressed entries", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const plain = encoder.encode("hello stored\n");
    const deflatedSource = encoder.encode("hello deflated ".repeat(20));
    const deflated = await deflateRaw(deflatedSource);

    const zip = buildTestZip([
      { name: "report.txt", data: plain, compressed: plain, method: 0 },
      { name: "logs/build.log", data: deflatedSource, compressed: deflated, method: 8 },
    ]);

    const entries = listZipEntries(zip);
    expect(entries.map((e) => e.path)).toEqual(["report.txt", "logs/build.log"]);

    const [first, second] = entries;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) {
      throw new Error("Expected two ZIP entries");
    }

    const storedBytes = await extractZipEntry(zip, first, 1024);
    expect(decoder.decode(storedBytes)).toBe("hello stored\n");

    const deflatedBytes = await extractZipEntry(zip, second, 1024);
    expect(decoder.decode(deflatedBytes)).toBe("hello deflated ".repeat(20));

    await expect(extractZipEntry(zip, second, 10)).rejects.toThrow("size limit");
  });
});
