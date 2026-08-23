// The single-file tier: a LAS or LAZ with no index at all.
//
// Every other driver reads a file somebody already indexed — PotreeConverter
// wrote a directory, untwine wrote a COPC, Entwine wrote an EPT. This one is
// for the file as it came off the scanner: download it, build the octree in the
// browser, and hand the renderer the same neutral contracts the indexed drivers
// produce. Nothing downstream can tell the difference.
//
// The build is `@voxelkloud/wasm-build`, which is `voxelkloud convert`'s own
// partitioner compiled to wasm. The per-node decode is `@voxelkloud/format-las`,
// the same one COPC and EPT use, because what comes out of the builder is
// exactly what comes out of a COPC chunk: raw LAS point records.

import { VoxelkloudError, crsFromWkt } from "@voxelkloud/core";
import type {
  CrsDeclaration,
  LoadSourceOptions,
  PointCloudTransport,
} from "@voxelkloud/core";
import { lasCrs, lasLayout } from "@voxelkloud/format-las";
import {
  BuildSettings,
  buildFromFile,
  builtNodes,
  initBuilder,
} from "@voxelkloud/wasm-build";
import type { BuiltNodeInfo } from "@voxelkloud/wasm-build";
import { buildInWorker, workerAvailable } from "./build-in-worker.js";
import type { BuiltShape } from "./build-in-worker.js";
import type { SingleFileSource, SingleFileWarning } from "./types.js";

const defaultFetch = (input: string, init?: RequestInit): Promise<Response> =>
  globalThis.fetch(input, init);

export interface LoadSingleFileOptions extends LoadSourceOptions {
  /**
   * Points across a node's edge, the density knob. Default 128, which is what
   * Entwine and PotreeConverter both settle on and what the LOD defaults in
   * `@voxelkloud/view` were tuned against.
   */
  readonly span?: number;
  /**
   * Bytes already in hand — a `File` a user dropped, or a response you fetched
   * yourself. When set, no request is made and `url` is used only for messages.
   */
  readonly bytes?: Uint8Array;
  /**
   * Build off the main thread. Defaults to true wherever `Worker` exists.
   *
   * There is no reason to turn it off except a bundler that cannot emit the
   * worker chunk: a 20M-point build blocks for 31 seconds, and the 1.7 GB it
   * peaks at is freed with the worker rather than left in the page.
   */
  readonly worker?: boolean;
  /** Called with points partitioned so far, while a worker build runs. */
  readonly onProgress?: (points: number) => void;
}

/**
 * Read a whole `.las`/`.laz` and build its octree.
 *
 * THE WHOLE FILE, because there is nothing else to do: an unindexed file has no
 * hierarchy to range-request against, and the octree cannot be built from part
 * of it. That is the tier's defining cost and the reason the indexed formats
 * exist.
 *
 * @throws {VoxelkloudError} `"unsupported-format"` when the bytes are not LAS,
 *   and whatever the builder throws for a file too large to hold.
 */
export async function loadSingleFileSource(
  input: string | URL,
  options: LoadSingleFileOptions = {},
): Promise<SingleFileSource> {
  const url = input instanceof URL ? input.href : input;
  const transport: PointCloudTransport = {
    fetch: options.fetch ?? defaultFetch,
    requestInit: options.requestInit,
  };

  const bytes = options.bytes ?? (await fetchWhole(transport, url, options.signal));

  const useWorker = (options.worker ?? true) && workerAvailable();
  let built: BuiltShape;
  try {
    built = useWorker
      ? await buildInWorker(bytes, {
          ...(options.span !== undefined ? { span: options.span } : {}),
          ...(options.onProgress !== undefined
            ? { onProgress: options.onProgress }
            : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          // Ours to give away only when we fetched it; bytes handed in from
          // outside are copied rather than detached under their owner.
          transfer: options.bytes === undefined,
        })
      : await buildInline(bytes, options.span);
  } catch (cause) {
    if (
      cause instanceof Error &&
      (cause.name === "AbortError" || cause.name === "TimeoutError")
    ) {
      throw cause;
    }
    throw new VoxelkloudError(
      "unsupported-point-data",
      `Could not build an octree from ${url}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { url, cause },
    );
  }

  const warnings: SingleFileWarning[] = [];
  const nodes = built.nodes;

  const cube = built.cubeBounds;
  const extent = built.extentBounds;
  const bounds = {
    min: [cube[0]!, cube[1]!, cube[2]!] as [number, number, number],
    max: [cube[3]!, cube[4]!, cube[5]!] as [number, number, number],
  };
  const tightBoundingBox = {
    min: [extent[0]!, extent[1]!, extent[2]!] as [number, number, number],
    max: [extent[3]!, extent[4]!, extent[5]!] as [number, number, number],
  };

  // The CRS comes out of the same VLRs the COPC driver reads, through the same
  // parser — the builder just carried the payloads across the boundary.
  const wkt = built.wkt;
  const geoKeyDirectory = built.geoKeyDirectory;
  const geoAscii = built.geoAscii;
  let crs: CrsDeclaration | undefined;
  if (wkt !== undefined && wkt.trim() !== "") {
    crs = crsFromWkt(wkt);
  } else if (geoKeyDirectory !== undefined) {
    crs = lasCrs({
      geoKeyDirectory,
      ...(geoAscii !== undefined ? { geoAscii } : {}),
    });
  }

  const extraBytes = built.extraBytes;
  const layout = lasLayout({
    format: built.pointFormat,
    pointSize: built.pointSize,
    ...(extraBytes !== undefined ? { extraBytes } : {}),
    bounds: tightBoundingBox,
  });
  for (const w of layout.warnings) {
    warnings.push({ code: w.code, path: w.path, message: w.message });
  }

  const attributes = layout.attributes.map((a) => a.attribute);
  const scale = built.scale;
  const offset = built.offset;

  return Object.freeze<SingleFileSource>({
    url,
    records: built.records,
    nodes,
    builtInWorker: useWorker,
    byKey: new Map(nodes.map((n) => [n.key, n] as const)),
    layout,
    scale,
    offset,
    pointFormat: built.pointFormat,
    pointSize: built.pointSize,
    rootSpacing: built.rootSpacing,
    maxLevel: built.maxLevel,
    attributes,
    attributesByName: new Map(
      layout.attributes.map((a) => [a.attribute.name, a.attribute] as const),
    ),
    bounds,
    tightBoundingBox,
    pointCount: built.pointCount,
    ...(crs !== undefined ? { crs } : {}),
    warnings,
    transport,
  });
}

/**
 * Build on the calling thread.
 *
 * The records are copied out of wasm and the cloud freed immediately, so the
 * shape matches the worker's and nothing downstream can tell which path ran.
 * The peak is briefly twice the records either way; the difference is that a
 * worker's peak goes away with the worker.
 */
async function buildInline(
  bytes: Uint8Array,
  span: number | undefined,
): Promise<BuiltShape> {
  await initBuilder();
  let settings: BuildSettings | undefined;
  if (span !== undefined) {
    settings = new BuildSettings();
    settings.span = span;
  }
  const cloud = buildFromFile(bytes, settings);
  try {
    const nodes = builtNodes(cloud);
    return {
      nodes,
      records: nodes.map((n) => cloud.nodeRecords(n.index)),
      pointCount: cloud.pointCount,
      pointFormat: cloud.pointFormat,
      pointSize: cloud.pointSize,
      scale: [...cloud.scale] as [number, number, number],
      offset: [...cloud.offset] as [number, number, number],
      cubeBounds: [...cloud.cubeBounds],
      extentBounds: [...cloud.extentBounds],
      rootSpacing: cloud.rootSpacing,
      maxLevel: cloud.maxLevel,
      wkt: cloud.wkt,
      geoKeyDirectory: cloud.geoKeyDirectory,
      geoAscii: cloud.geoAscii,
      extraBytes: cloud.extraBytes,
    };
  } finally {
    cloud.free();
  }
}

/**
 * Fetch the file, all of it.
 *
 * No Range header: there is nothing partial to ask for, and a host that cannot
 * serve a plain GET cannot serve anything. This is the one driver in the set
 * with no Range requirement at all.
 */
async function fetchWhole(
  transport: PointCloudTransport,
  url: string,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await transport.fetch(url, { ...transport.requestInit, signal });
  } catch (cause) {
    if (
      cause instanceof Error &&
      (cause.name === "AbortError" || cause.name === "TimeoutError")
    ) {
      throw cause;
    }
    throw new VoxelkloudError("network-error", `Network error fetching ${url}.`, {
      url,
      cause,
    });
  }
  if (!res.ok) {
    throw new VoxelkloudError(
      "http-error",
      `GET ${url} failed: HTTP ${res.status} ${res.statusText}.`,
      { url, status: res.status },
    );
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** The nodes of a built cloud, ready for `createPagedOctree`. */
export function nodesOf(source: SingleFileSource): readonly BuiltNodeInfo[] {
  return source.nodes;
}
