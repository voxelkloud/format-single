import type { FormatProbe, PointCloudFormat } from "@voxelkloud/core";
import { openSingleFileTree } from "./hierarchy.js";
import { loadSingleFileSource } from "./load.js";
import { openSingleFilePoints } from "./points-reader.js";
import type { SingleFileSource } from "./types.js";

/**
 * The single-file driver, as a registry entry.
 *
 * ORDERED BELOW COPC on purpose. Both claim a `.laz`, and a COPC file is also a
 * perfectly valid plain LAZ — this driver could read one, by downloading all of
 * it and rebuilding an octree it already contains. Letting COPC win that tie is
 * the difference between three ranged reads and a two-gigabyte download.
 *
 * The other four formats it reads — E57, PLY, PCD and XYZ — are nobody else's,
 * so it claims those outright.
 */
export const singleFileFormat: PointCloudFormat<SingleFileSource> = {
  id: "las-file",
  label: "LAS / LAZ / E57 / PLY / PCD / XYZ",

  sniffUrl: (url) => urlScore(url),

  probeUrl: (url) => (urlScore(url) > 0 ? url : undefined),

  sniff(probe: FormatProbe) {
    // The same order the builder sniffs in, and it has to be: a file this
    // scores and the builder then rejects is a download spent on an error.
    if (probe.head.startsWith("LASF")) {
      // 1, below DECISIVE. The engine keeps looking, which is what lets COPC
      // take the same file when it turns out to carry a `copc` VLR — and this
      // driver is the fallback that makes an ordinary LAZ work at all.
      return 1;
    }
    // E57 puts its signature at byte 0 and nobody else uses it. The check is
    // on BYTES rather than on `head`: everything after those eight characters
    // is binary, and a text decode of a binary prefix is not guaranteed to
    // leave even the ASCII part where it was.
    if (isE57(probe)) return 3;
    if (probe.head.startsWith("ply")) return 3;
    // PCD opens with a `#` comment line in every writer's output, so the tokens
    // are looked for in the first block rather than at byte 0.
    const head = probe.head.slice(0, 512);
    if (head.includes("VERSION") && head.includes("FIELDS")) return 3;
    if (looksLikeXyz(probe)) return 2;
    return 0;
  },

  load: (url, options) => loadSingleFileSource(url, options),

  openTree: (source, options) =>
    openSingleFileTree(source, { signal: options?.signal }),

  openPoints: (source, options) => openSingleFilePoints(source, options),
};

/**
 * What the extension alone is worth.
 *
 * Two tiers, because two of these claims are certain and the rest are not.
 * `.ply` and `.pcd` belong to nobody else; `.txt` and `.csv` belong to
 * everybody, and only the bytes can settle it.
 */
function urlScore(url: string): number {
  const path = (url.split(/[?#]/)[0] ?? "").toLowerCase();
  // Never claim `.copc.laz`: that file has an octree in it already and the
  // COPC driver streams it instead of downloading it whole.
  if (path.endsWith(".copc.laz")) return 0;
  // 1, not 2. COPC scores 2 on a bare `.laz`, so it is probed first and this
  // driver only gets the file when COPC has declined it.
  if (path.endsWith(".laz") || path.endsWith(".las")) return 1;
  if (
    path.endsWith(".e57") ||
    path.endsWith(".ply") ||
    path.endsWith(".pcd") ||
    path.endsWith(".xyz") ||
    path.endsWith(".pts")
  ) {
    return 2;
  }
  // A scanner export is as likely to be `.txt` as anything. Worth a probe, not
  // worth a claim.
  if (path.endsWith(".txt") || path.endsWith(".csv")) return 1;
  return 0;
}

/** `ASTM-E57`, the eight bytes every E57 file opens with. */
const E57_SIGNATURE = [0x41, 0x53, 0x54, 0x4d, 0x2d, 0x45, 0x35, 0x37];

function isE57(probe: FormatProbe): boolean {
  const bytes = probe.bytes;
  if (bytes === undefined || bytes.length < E57_SIGNATURE.length) return false;
  return E57_SIGNATURE.every((byte, at) => bytes[at] === byte);
}

/**
 * Whether the probed bytes are rows of coordinates.
 *
 * Mirrors `looks_like_xyz` in the builder, and has to: this is the fallback
 * every unrecognised buffer lands in, so a readme that scores here costs a full
 * download before the builder says no.
 */
function looksLikeXyz(probe: FormatProbe): boolean {
  const bytes = probe.bytes ?? new TextEncoder().encode(probe.head);
  let head = bytes.subarray(0, 512);
  if (head.length === 0) return false;
  // A NUL in the first block means binary, whatever else is in there.
  if (head.includes(0)) return false;
  // Cut back to the last complete line, so a multi-byte character straddling
  // byte 512 does not make a perfectly good file fail the decode.
  const lastBreak = head.lastIndexOf(0x0a);
  if (lastBreak > 0) head = head.subarray(0, lastBreak);

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(head);
  } catch {
    return false;
  }
  let counted = false;
  for (const line of text.split("\n")) {
    const row = line.trim();
    if (row === "" || row.startsWith("#") || row.startsWith("//")) continue;
    // A Leica `.pts` opens with its point count, alone on a line.
    if (!counted && /^\d+$/.test(row)) {
      counted = true;
      continue;
    }
    const fields = row.split(/[\s,;]+/).filter((f) => f !== "");
    if (fields.length < 3) return false;
    return fields
      .slice(0, 3)
      .every((f) => f !== "" && Number.isFinite(Number(f)));
  }
  return false;
}

/** Re-exported so a caller can pin the driver by its stable id. */
export const SINGLE_FILE_FORMAT_ID = singleFileFormat.id;
