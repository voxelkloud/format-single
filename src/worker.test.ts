// The off-thread build, driven through a Worker that isn't one.
//
// Node has no `Worker` global, so the driver's inline path is what every other
// test in this package exercises — which would leave the code that actually
// runs in a browser untested. This file supplies a stand-in: a fake `Worker`
// that loads the REAL `worker.ts` with a shimmed `self` and passes messages
// through `structuredClone`, transfer list and all. Nothing is mocked except
// the thread.
//
// The transfer list matters enough to be worth the trouble. `structuredClone`
// honours it in Node, so a buffer this code gives away is genuinely detached
// here, and the test that says a caller's bytes survive is a real test.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@voxelkloud/core";
import { buildInWorker, workerAvailable } from "./build-in-worker.js";
import { loadSingleFileSource } from "./load.js";
import type { BuildRequest } from "./worker.js";

const CLOUDS = new URL("../../../demo/potree/pointclouds/", import.meta.url);
const SMALL_LAS = fileURLToPath(new URL("lion_takanawa_las/data/r.las", CLOUDS));
const COPC = fileURLToPath(new URL("lion_takanawa.copc.laz", CLOUDS));
const HAS_LAS = existsSync(SMALL_LAS);
const HAS_COPC = existsSync(COPC);

/** The scope `worker.ts` registers itself on. */
interface Scope {
  addEventListener(type: string, fn: (event: { data: unknown }) => void): void;
  postMessage(data: unknown, transfer?: Transferable[]): void;
}

/** Every request the fake worker was handed, for the assertions about shape. */
const sent: BuildRequest[] = [];

/**
 * A `Worker` that runs the worker module in this thread.
 *
 * `vi.resetModules()` before the import is what makes each instance its own
 * worker: the module registers one listener on one `self`, so two live
 * instances sharing a module registry would share a listener too.
 */
class FakeWorker {
  #listeners = new Map<string, Set<(event: unknown) => void>>();
  #scope: Promise<Scope & { deliver(data: unknown): void }>;
  #terminated = false;

  constructor(url: URL | string) {
    expect(String(url).endsWith("worker.js")).toBe(true);
    this.#scope = this.#spawn();
  }

  async #spawn(): Promise<Scope & { deliver(data: unknown): void }> {
    let handler: ((event: { data: unknown }) => void) | undefined;
    const post = (data: unknown, transfer?: Transferable[]): void => {
      if (this.#terminated) return;
      const cloned = structuredClone(data, { transfer: transfer ?? [] });
      this.#emit("message", { data: cloned });
    };
    const scope = {
      addEventListener: (type: string, fn: (event: { data: unknown }) => void) => {
        if (type === "message") handler = fn;
      },
      postMessage: post,
      deliver: (data: unknown) => handler?.({ data }),
    };
    vi.resetModules();
    const previous = (globalThis as { self?: unknown }).self;
    (globalThis as { self?: unknown }).self = scope;
    try {
      await import("./worker.js");
    } finally {
      (globalThis as { self?: unknown }).self = previous;
    }
    return scope;
  }

  #emit(type: string, event: unknown): void {
    for (const fn of this.#listeners.get(type) ?? []) fn(event);
  }

  addEventListener(type: string, fn: (event: never) => void): void {
    let set = this.#listeners.get(type);
    if (set === undefined) this.#listeners.set(type, (set = new Set()));
    set.add(fn as (event: unknown) => void);
  }

  postMessage(data: unknown, transfer?: Transferable[]): void {
    sent.push(data as BuildRequest);
    const cloned = structuredClone(data, { transfer: transfer ?? [] });
    void this.#scope.then((scope) => {
      if (!this.#terminated) scope.deliver(cloned);
    });
  }

  terminate(): void {
    this.#terminated = true;
  }
}

/** Install the stand-in for the duration of one call. */
async function withFakeWorker<T>(run: () => Promise<T>): Promise<T> {
  const previous = (globalThis as { Worker?: unknown }).Worker;
  (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete (globalThis as { Worker?: unknown }).Worker;
    else (globalThis as { Worker?: unknown }).Worker = previous;
  }
}

function serve(path: string): FetchLike {
  const bytes = new Uint8Array(readFileSync(path));
  return async () => new Response(bytes, { status: 200 });
}

afterEach(() => {
  sent.length = 0;
});

describe("workerAvailable", () => {
  it("says no where there is no Worker, so the driver builds inline", () => {
    // Node. The fallback is not a degraded mode, it is the only mode here.
    expect(workerAvailable()).toBe(false);
  });

  it("says yes as soon as one exists", async () => {
    await withFakeWorker(async () => {
      expect(workerAvailable()).toBe(true);
    });
  });
});

describe.skipIf(!HAS_LAS)("a build that crossed a thread boundary", () => {
  it("produces exactly what the inline build produces", async () => {
    // The differential that justifies the worker existing: two code paths, one
    // through `postMessage` and one not, and every byte of every node has to
    // match. A wrong transfer, a lost field or a mis-ordered node list all show
    // up here.
    const inline = await loadSingleFileSource("https://example.test/r.las", {
      fetch: serve(SMALL_LAS),
      worker: false,
    });
    const threaded = await withFakeWorker(() =>
      loadSingleFileSource("https://example.test/r.las", {
        fetch: serve(SMALL_LAS),
      }),
    );

    expect(inline.builtInWorker).toBe(false);
    expect(threaded.builtInWorker).toBe(true);
    expect(threaded.pointCount).toBe(inline.pointCount);
    expect(threaded.pointFormat).toBe(inline.pointFormat);
    expect(threaded.pointSize).toBe(inline.pointSize);
    expect([...threaded.scale]).toEqual([...inline.scale]);
    expect([...threaded.offset]).toEqual([...inline.offset]);
    expect(threaded.rootSpacing).toBe(inline.rootSpacing);
    expect(threaded.maxLevel).toBe(inline.maxLevel);
    expect(threaded.bounds).toEqual(inline.bounds);
    expect(threaded.tightBoundingBox).toEqual(inline.tightBoundingBox);
    expect(threaded.attributes.map((a) => a.name)).toEqual(
      inline.attributes.map((a) => a.name),
    );

    expect(threaded.nodes.map((n) => n.key)).toEqual(inline.nodes.map((n) => n.key));
    expect(threaded.records).toHaveLength(inline.records.length);
    for (let i = 0; i < inline.records.length; i++) {
      expect(threaded.records[i]).toEqual(inline.records[i]);
    }
  });

  it.skipIf(!HAS_COPC)("carries the VLR payloads across as well", async () => {
    // The extra dimensions are a `Uint8Array` the builder lifted out of the
    // file's Extra Bytes VLR. It has to survive the clone as bytes, not as an
    // object with numeric keys, or the parser on the far side reads nothing —
    // and `OriginId` exists in the attribute list only if it did.
    //
    // No CRS assertion: neither test file has one. `lion_takanawa.copc.laz`
    // carries three VLRs (copc, laszip, Extra Bytes) and one EVLR (the COPC
    // hierarchy), with no WKT and no GeoTIFF keys anywhere.
    const threaded = await withFakeWorker(() =>
      loadSingleFileSource("https://example.test/lion.laz", {
        fetch: serve(COPC),
      }),
    );
    expect(threaded.attributes.map((a) => a.name)).toContain("OriginId");
    expect(threaded.crs).toBeUndefined();
  }, 60_000);

  it.skipIf(!HAS_COPC)("passes the span through, and it changes the tree", async () => {
    // The option is documented; without this it could be silently dropped on
    // the way to the worker and nothing would look wrong.
    // `r.las` cannot show this: 5202 points is under the 50,000 a leaf keeps,
    // so it is one node at every span. It takes a cloud that actually splits.
    const coarse = await withFakeWorker(() =>
      loadSingleFileSource("https://example.test/lion.laz", {
        fetch: serve(COPC),
        span: 32,
      }),
    );
    const fine = await withFakeWorker(() =>
      loadSingleFileSource("https://example.test/lion.laz", {
        fetch: serve(COPC),
        span: 256,
      }),
    );
    expect(sent[0]?.span).toBe(32);
    // A smaller span is a coarser grid, so a node keeps fewer points and the
    // same cloud needs more nodes.
    expect(coarse.nodes.length).toBeGreaterThan(fine.nodes.length);
  }, 60_000);

  it("asks for no progress messages when nobody is listening", async () => {
    await withFakeWorker(() =>
      loadSingleFileSource("https://example.test/r.las", {
        fetch: serve(SMALL_LAS),
      }),
    );
    // Posting numbers nobody reads is pure overhead on a thread that is meant
    // to be busy.
    expect(sent[0]?.progressEveryMs).toBe(0);
  });

  it("reports progress from inside the build, not from a timer", async () => {
    // The distinction is the whole feature. A build is one synchronous call —
    // a `setInterval` in the worker would not fire once before it returned, so
    // a bar driven that way sits at zero and then jumps to done. These numbers
    // exist only because the wasm calls back mid-loop.
    const points: number[] = [];
    const source = await withFakeWorker(() =>
      loadSingleFileSource("https://example.test/r.las", {
        fetch: serve(SMALL_LAS),
        onProgress: (n) => points.push(n),
      }),
    );
    expect(sent[0]?.progressEveryMs).toBeUndefined();
    expect(points.length).toBeGreaterThan(0);
    // Starts at zero, never goes backwards, and never claims more than there
    // are.
    expect(points[0]).toBe(0);
    for (let i = 1; i < points.length; i++) {
      expect(points[i]!).toBeGreaterThanOrEqual(points[i - 1]!);
    }
    expect(Math.max(...points)).toBeLessThanOrEqual(source.pointCount);
  });
});

describe.skipIf(!HAS_LAS)("who owns the input buffer", () => {
  it("leaves bytes handed in from outside intact", async () => {
    // The drop-a-file path: the page read the `File` itself and may well still
    // be holding the array. Detaching it under the caller would empty it.
    const bytes = new Uint8Array(readFileSync(SMALL_LAS));
    const source = await withFakeWorker(() =>
      loadSingleFileSource("file.las", { bytes }),
    );
    expect(source.pointCount).toBe(5202);
    expect(bytes.byteLength).toBe(readFileSync(SMALL_LAS).byteLength);
  });

  it("gives away a buffer it was told it owns", async () => {
    const bytes = new Uint8Array(readFileSync(SMALL_LAS));
    const built = await withFakeWorker(() =>
      buildInWorker(bytes, { transfer: true }),
    );
    expect(built.pointCount).toBe(5202);
    // Detached: the whole point of the transfer, and the reason the driver only
    // sets the flag for bytes it fetched itself.
    expect(bytes.byteLength).toBe(0);
  });

  it("copies a view rather than handing over what it looks into", async () => {
    // `bytes.buffer` on a view of something bigger is the WHOLE backing store.
    // Transferring it would take bytes the caller never offered.
    const file = readFileSync(SMALL_LAS);
    const backing = new Uint8Array(file.byteLength + 64);
    backing.set(file, 32);
    const view = backing.subarray(32, 32 + file.byteLength);
    const built = await withFakeWorker(() =>
      buildInWorker(view, { transfer: true }),
    );
    expect(built.pointCount).toBe(5202);
    expect(backing.byteLength).toBe(file.byteLength + 64);
  });
});

describe("when the worker cannot finish", () => {
  it("reports the build's own failure as the driver's error", async () => {
    const prose = new TextEncoder().encode(
      "This is a readme, not a point cloud.\nNo numbers here.",
    );
    await withFakeWorker(async () => {
      await expect(
        loadSingleFileSource("notes.txt", { bytes: prose }),
      ).rejects.toThrow(/Could not build an octree/);
    });
  });

  it("refuses immediately for a signal that has already fired", async () => {
    const bytes = new Uint8Array([0]);
    await withFakeWorker(async () => {
      await expect(
        buildInWorker(bytes, { signal: AbortSignal.abort() }),
      ).rejects.toThrow(/abort/i);
    });
  });

  it("terminates the worker when the signal fires mid-build", async () => {
    // Termination is the only stop there is: the build is a synchronous loop
    // inside wasm and cannot be asked to return early.
    const controller = new AbortController();
    const bytes = new Uint8Array(HAS_LAS ? readFileSync(SMALL_LAS) : [0]);
    await withFakeWorker(async () => {
      const promise = buildInWorker(bytes, { signal: controller.signal });
      controller.abort();
      await expect(promise).rejects.toThrow(/abort/i);
    });
  });
});
