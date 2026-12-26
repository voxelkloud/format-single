// The single-file tier, against files this repo did not write.
//
// The strongest check available is a differential one, and it is available
// because `lion_takanawa.copc.laz` is BOTH a COPC and an ordinary LAZ file.
// Reading it through the COPC driver streams a tree untwine built; reading it
// through this driver downloads it and builds a tree ourselves. Same points,
// two completely different paths — so if the builder loses, duplicates or
// misplaces a point, the two disagree.
//
// The files are gitignored, so everything here skips when they are absent.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { FetchLike, PagedOctreeNode } from "@voxelkloud/core";
import { loadCopcSource, openCopcPoints, openCopcTree } from "@voxelkloud/format-copc";
import { singleFileFormat } from "./format.js";
import { loadSingleFileSource } from "./load.js";
import { openSingleFileTree } from "./hierarchy.js";
import { openSingleFilePoints } from "./points-reader.js";
import type { SingleFileNodePayload, SingleFileSource } from "./types.js";

const CLOUDS = new URL("../../../demo/potree/pointclouds/", import.meta.url);
const COPC = fileURLToPath(new URL("lion_takanawa.copc.laz", CLOUDS));
const SMALL_LAS = fileURLToPath(
  new URL("lion_takanawa_las/data/r.las", CLOUDS),
);

const BUNNY = fileURLToPath(
  new URL("../../../demo/potree/resources/models/stanford_bunny_reduced.ply", import.meta.url),
);

const HAS_COPC = existsSync(COPC);
const HAS_LAS = existsSync(SMALL_LAS);
const HAS_BUNNY = existsSync(BUNNY);
if (!HAS_COPC || !HAS_LAS) {
  console.warn(
    "@voxelkloud/format-single: demo/potree/pointclouds is missing, so the " +
      "driver tests are skipped. Fetch it with demo/data/fetch-large.sh.",
  );
}

/** Serves one local file over a plain GET — no Range, which this tier never uses. */
function serve(path: string): { fetch: FetchLike; requests: number } {
  const bytes = new Uint8Array(readFileSync(path));
  const state = { requests: 0 };
  const fetchLike: FetchLike = async () => {
    state.requests++;
    return new Response(bytes, { status: 200 });
  };
  return {
    get requests() {
      return state.requests;
    },
    fetch: fetchLike,
  };
}

let source: SingleFileSource;

beforeAll(async () => {
  if (!HAS_COPC) return;
  source = await loadSingleFileSource("https://example.test/lion.laz", {
    fetch: serve(COPC).fetch,
  });
});

describe.skipIf(!HAS_COPC)("loadSingleFileSource", () => {
  it("builds a tree from a file that had none of ours", async () => {
    expect(source.pointCount).toBe(341_989);
    expect(source.pointFormat).toBe(7);
    expect(source.pointSize).toBe(40);
    expect(source.nodes.length).toBeGreaterThan(1);
    expect(source.rootSpacing).toBeGreaterThan(0);

    // Every point ends up in exactly one node's own layer. A partition that
    // dropped or duplicated one would not add up.
    const sum = source.nodes.reduce((n, x) => n + x.pointCount, 0);
    expect(sum).toBe(source.pointCount);
  });

  it("reads the CRS and the extra dimensions out of the same VLRs", async () => {
    // The builder carries the VLR payloads across the wasm boundary so the
    // driver can use the parsers the other drivers already use.
    const names = source.attributes.map((a) => a.name);
    expect(names).toContain("position");
    expect(names).toContain("rgb");
    expect(names).toContain("gps-time");
    // The Extra Bytes VLR of this file.
    expect(names).toContain("OriginId");
  });

  it("derives the same indexing cube untwine did", async () => {
    // Not a coincidence to be pleased about — it is the check that the cube
    // rule matches. A different cube means a different tree and different node
    // boxes for the same points.
    const copc = await loadCopcSource("https://example.test/c.copc.laz", {
      fetch: rangeServer(COPC),
    });
    for (let axis = 0; axis < 3; axis++) {
      expect(source.bounds.min[axis]!).toBeCloseTo(copc.bounds.min[axis]!, 6);
      expect(source.bounds.max[axis]!).toBeCloseTo(copc.bounds.max[axis]!, 6);
    }
  });

  it("downloads the file once, and whole", async () => {
    const server = serve(SMALL_LAS);
    const s = await loadSingleFileSource("https://example.test/r.las", {
      fetch: server.fetch,
    });
    // One request, no Range. That is the tier's whole cost model.
    expect(server.requests).toBe(1);
    expect(s.pointCount).toBe(5202);
  });
});

describe.skipIf(!HAS_COPC)("openSingleFileTree", () => {
  it("materialises the whole tree with nothing to wait for", async () => {
    const tree = await openSingleFileTree(source);
    expect(tree.nodeCount).toBe(source.nodes.length);
    expect(tree.root.childMask).toBeDefined();

    // Every node is settled the moment the tree opens: there is no network, so
    // making the scheduler defer a frame for an expansion would be latency the
    // tier never had to pay.
    for (let i = 0; i < tree.nodeCount; i++) {
      expect(tree.tryExpandSync(tree.node(i)!)).toBe(true);
    }
    tree.dispose();
  });

  it("keeps every node inside its parent", async () => {
    const tree = await openSingleFileTree(source);
    for (let i = 1; i < tree.nodeCount; i++) {
      const node = tree.node(i)!;
      const parent = node.parent!;
      expect(node.minX).toBeGreaterThanOrEqual(parent.minX);
      expect(node.maxZ).toBeLessThanOrEqual(parent.maxZ);
      expect(node.level).toBe(parent.level + 1);
    }
    tree.dispose();
  });

  it("halves the spacing at each level", async () => {
    const tree = await openSingleFileTree(source);
    expect(tree.geometricErrorAt(0)).toBe(source.rootSpacing);
    expect(tree.pointSpacingAt(3)).toBeCloseTo(source.rootSpacing / 8, 12);
    tree.dispose();
  });
});

describe.skipIf(!HAS_COPC)("the built cloud holds the same points", () => {
  it("agrees with the COPC driver, point for point", async () => {
    // Two paths over one file: untwine's tree streamed by Range, against our
    // tree built from the same bytes. The node partition differs — different
    // builders, different leaf rule — so this compares the POINT SETS, which
    // must be identical whatever the trees look like.
    const canon = async (
      read: (i: number) => Promise<{
        positions: Int32Array | Float32Array;
        numPoints: number;
      }>,
      count: number,
    ): Promise<string[]> => {
      const out: string[] = [];
      for (let i = 0; i < count; i++) {
        const d = await read(i);
        for (let p = 0; p < d.numPoints; p++) {
          out.push(
            `${d.positions[3 * p]},${d.positions[3 * p + 1]},${d.positions[3 * p + 2]}`,
          );
        }
      }
      return out.sort();
    };

    const tree = await openSingleFileTree(source);
    const reader = openSingleFilePoints(source, { positionFormat: "int32" });
    const built = await canon(
      async (i) => reader.read(tree.node(i)!),
      tree.nodeCount,
    );

    const copcSource = await loadCopcSource("https://example.test/c.copc.laz", {
      fetch: rangeServer(COPC),
    });
    const copcTree = await openCopcTree(copcSource);
    await copcTree.expandAll();
    const copcReader = openCopcPoints(copcSource, { positionFormat: "int32" });
    const streamed = await canon(async (i) => {
      const node = copcTree.node(i) as PagedOctreeNode<unknown>;
      if (!copcReader.hasPayload(node)) return { positions: new Int32Array(), numPoints: 0 };
      return copcReader.read(node);
    }, copcTree.nodeCount);

    expect(built).toHaveLength(341_989);
    expect(streamed).toHaveLength(341_989);
    expect(built).toEqual(streamed);

    reader.dispose();
    copcReader.dispose();
    tree.dispose();
    copcTree.dispose();
  }, 120_000);
});

describe.skipIf(!HAS_LAS)("openSingleFilePoints", () => {
  it("decodes a node into the neutral shape", async () => {
    const s = await loadSingleFileSource("https://example.test/r.las", {
      fetch: serve(SMALL_LAS).fetch,
    });
    const tree = await openSingleFileTree(s);
    const reader = openSingleFilePoints(s, { computeBounds: true });
    const data = await reader.read(tree.root);

    expect(data.numPoints).toBe(tree.root.numPoints);
    expect(data.positions).toBeInstanceOf(Float32Array);
    expect(data.frame.originPolicy).toBe("cloud");
    expect(data.colors).toBeDefined();
    expect(data.bounds).toBeDefined();

    // Reconstructed coordinates land inside the node's box.
    const { origin } = data.frame;
    for (let i = 0; i < Math.min(data.numPoints, 500); i++) {
      const x = origin[0] + data.positions[3 * i]!;
      expect(x).toBeGreaterThanOrEqual(tree.root.minX - 0.01);
      expect(x).toBeLessThanOrEqual(tree.root.maxX + 0.01);
    }
    reader.dispose();
    tree.dispose();
  });

  it("frees the cloud's memory on dispose, and says so afterwards", async () => {
    const s = await loadSingleFileSource("https://example.test/r.las", {
      fetch: serve(SMALL_LAS).fetch,
    });
    const tree = await openSingleFileTree(s);
    const reader = openSingleFilePoints(s);
    reader.dispose();
    reader.dispose(); // idempotent
    await expect(reader.read(tree.root)).rejects.toThrow(/disposed/);
    tree.dispose();
  });
});

describe("singleFileFormat", () => {
  it("stands aside for COPC on the file they both claim", () => {
    // A COPC file IS a valid LAZ. This driver could read one — by downloading
    // all of it and rebuilding an octree it already contains.
    expect(singleFileFormat.sniffUrl("https://x.test/a.copc.laz")).toBe(0);
    expect(singleFileFormat.sniffUrl("https://x.test/a.laz")).toBe(1);
    expect(singleFileFormat.sniffUrl("https://x.test/a.las")).toBe(1);
    expect(singleFileFormat.sniffUrl("https://x.test/cloud/")).toBe(0);
  });

  it("sniffs below decisive so COPC can still take the file", () => {
    const score = singleFileFormat.sniff({
      url: "https://x.test/a.laz",
      json: undefined,
      head: "LASF...",
      bytes: new TextEncoder().encode("LASF..."),
      contentType: undefined,
    });
    expect(score).toBe(1);
    expect(
      singleFileFormat.sniff({
        url: "https://x.test/a.laz",
        json: undefined,
        head: "not las",
        bytes: new TextEncoder().encode("not las"),
        contentType: undefined,
      }),
    ).toBe(0);
  });

  it("recognises a Leica .pts, which opens with its point count", () => {
    const sniff = (head: string) =>
      singleFileFormat.sniff({
        url: "https://x.test/scan.pts",
        json: undefined,
        head,
        bytes: new TextEncoder().encode(head),
        contentType: undefined,
      });
    expect(sniff("2\n1 2 3 -100 10 20 30\n4 5 6 -90 40 50 60\n")).toBeGreaterThan(0);
    expect(sniff("2\n3\n1 2 3\n")).toBe(0);
  });

  it("claims the formats nobody else wants", () => {
    // E57, PLY, PCD and XYZ have no index and no second driver competing for
    // them, so unlike `.laz` there is no tie to lose.
    expect(singleFileFormat.sniffUrl("https://x.test/scan.e57")).toBe(2);
    expect(singleFileFormat.sniffUrl("https://x.test/scan.ply")).toBe(2);
    expect(singleFileFormat.sniffUrl("https://x.test/scan.pcd")).toBe(2);
    expect(singleFileFormat.sniffUrl("https://x.test/scan.xyz")).toBe(2);
    expect(singleFileFormat.sniffUrl("https://x.test/scan.pts")).toBe(2);
    // A scanner export is as likely to be `.txt` as anything; worth a probe,
    // not worth a claim.
    expect(singleFileFormat.sniffUrl("https://x.test/scan.txt")).toBe(1);
    expect(singleFileFormat.sniffUrl("https://x.test/readme.md")).toBe(0);
  });

  it("recognises them from their bytes, in the builder's own order", () => {
    const probe = (head: string) => ({
      url: "https://x.test/f",
      json: undefined,
      head,
      bytes: new TextEncoder().encode(head),
      contentType: undefined,
    });
    // E57's signature is at byte 0 and belongs to nobody else.
    expect(singleFileFormat.sniff(probe("ASTM-E57\u0000\u0000"))).toBe(3);
    expect(singleFileFormat.sniff(probe("ASTM-E5"))).toBe(0);
    expect(
      singleFileFormat.sniff(probe("ply\nformat ascii 1.0\nelement vertex 3\n")),
    ).toBe(3);
    expect(
      singleFileFormat.sniff(
        probe("# .PCD v0.7\nVERSION 0.7\nFIELDS x y z\nDATA ascii\n"),
      ),
    ).toBe(3);
    // Coordinates, so decisive — but scored below the two that have a magic
    // number, because this one is a guess from shape.
    expect(singleFileFormat.sniff(probe("# a comment\n1.5 2.5 3.5\n4 5 6\n"))).toBe(2);
    expect(singleFileFormat.sniff(probe("1.5,2.5,3.5\n4,5,6\n"))).toBe(2);

    // A readme is text with lines in it and must not cost a download.
    expect(
      singleFileFormat.sniff(probe("This is a readme.\nIt has words in it.\n")),
    ).toBe(0);
    // Two columns is not a point.
    expect(singleFileFormat.sniff(probe("1.5 2.5\n3.5 4.5\n"))).toBe(0);
  });

  it("rejects binary that happens to be full of newlines", () => {
    // The NUL check. Without it any compressed blob with a line feed in it
    // would reach the numeric test on a garbage first line.
    const bytes = new Uint8Array(64);
    bytes.set(new TextEncoder().encode("1 2 3\n"), 0);
    bytes[10] = 0;
    expect(
      singleFileFormat.sniff({
        url: "https://x.test/f",
        json: undefined,
        head: "1 2 3\n",
        bytes,
        contentType: undefined,
      }),
    ).toBe(0);
  });
});

describe.skipIf(!HAS_BUNNY)("a file that is not LAS at all", () => {
  it("builds a tree from the Stanford bunny", async () => {
    // End to end through the driver, on a binary PLY with a `face` element
    // after its vertices. Nothing downstream is told the file was not LAS: the
    // builder quantised it into LAS records, so the same decoder runs.
    const source = await loadSingleFileSource("bunny.ply", {
      bytes: new Uint8Array(readFileSync(BUNNY)),
    });
    expect(source.pointCount).toBe(3511);
    // No colour in this file, so LAS point format 0 and no `rgb` attribute.
    expect(source.pointFormat).toBe(0);
    expect(source.attributes.map((a) => a.name)).toEqual(
      expect.arrayContaining(["position"]),
    );
    expect(source.attributes.map((a) => a.name)).not.toContain("rgb");
    // PLY has nowhere to put a projection, and inventing one would place the
    // cloud somewhere specific and wrong.
    expect(source.crs).toBeUndefined();

    const tree = await openSingleFileTree(source);
    const reader = openSingleFilePoints(source, { computeBounds: true });
    const data = await reader.read(tree.root);
    expect(data.numPoints).toBe(3511);
    expect(data.colors).toBeUndefined();
    // The bunny's published extent, to the centimetre.
    expect(source.tightBoundingBox.min[0]).toBeCloseTo(-0.0948, 3);
    expect(source.tightBoundingBox.max[1]).toBeCloseTo(0.1874, 3);
    reader.dispose();
    tree.dispose();
  });
});

/** A Range-capable server, for the COPC driver in the differential test. */
function rangeServer(path: string): FetchLike {
  return rangeServerFor(new Uint8Array(readFileSync(path)));
}

/** The same, over bytes that were never on disk. */
function rangeServerFor(bytes: Uint8Array): FetchLike {
  // Bodies are handed over as `ArrayBuffer`, not as the view: a
  // `Uint8Array<ArrayBufferLike>` is not a `BodyInit` under the DOM lib, and a
  // view's buffer is the whole allocation rather than the slice.
  const body = (view: Uint8Array): ArrayBuffer =>
    view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  return async (_input, init) => {
    const range = new Headers(init?.headers).get("Range");
    const m = range === null ? null : /^bytes=(\d+)-(\d+)$/.exec(range);
    if (m === null) return new Response(body(bytes), { status: 200 });
    const from = Number(m[1]);
    const to = Math.min(Number(m[2]), bytes.byteLength - 1);
    return new Response(body(bytes.subarray(from, to + 1)), { status: 206 });
  };
}


describe.skipIf(!HAS_COPC)("converting in the page", () => {
  // The other direction of the same tier. B5 reads a file with no index and
  // views it; this writes one back out as a COPC, so the page that opened a
  // scan can hand the user a file that streams — with no server and no upload.
  //
  // It is tested HERE because this is the package that has both sides: the
  // builder that wrote the bytes and a driver that shares no code with it. The
  // strongest form of the check is the one the file header describes — the
  // same cloud through two completely different paths — and it applies again:
  // untwine's own COPC goes in as an ordinary LAZ, and what comes out is read
  // by the COPC driver.
  it("writes a COPC the driver reads back whole", async () => {
    const { convertFileToCopc, initBuilder } = await import("@voxelkloud/wasm-build");
    await initBuilder();

    const written = convertFileToCopc(new Uint8Array(readFileSync(COPC)), undefined);
    const url = "https://example.test/out.copc.laz";
    const fetchLike = rangeServerFor(written);

    const source = await loadCopcSource(url, { fetch: fetchLike });
    expect(source.pointCount).toBe(341989);
    expect(source.attributes.map((a) => a.name)).toContain("OriginId");

    const tree = await openCopcTree(source);
    await tree.expandAll();
    let counted = 0;
    const seen = new Set<string>();
    for (let i = 0; i < tree.nodeCount; i++) {
      const node = tree.node(i) as PagedOctreeNode<unknown>;
      seen.add(node.name);
      counted += node.numPoints;
    }
    // Every point, once. A tree that lost or duplicated one fails here and
    // nowhere else — the header would still say 341,989.
    expect(counted).toBe(341989);
    expect(seen.size).toBeGreaterThan(1);

    // And the points decode: a header that parses over a payload that does not
    // is exactly the failure a size check would miss.
    const reader = openCopcPoints(source);
    const decoded = await reader.read(tree.root);
    expect(decoded.numPoints).toBe(tree.root.numPoints);
    expect(decoded.colors).toBeDefined();
    reader.dispose();
  });
});
