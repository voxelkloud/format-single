// The page's half of the worker build.
//
// `worker.ts` is the code that runs off-thread; this is what the driver calls.
// It exists as its own module so `load.ts` never has to know whether a build
// happened here or over there — both paths return a {@link BuiltShape}, and the
// source is assembled from that.

import type { BuiltNodeInfo } from "@voxelkloud/wasm-build";
import type { BuildRequest, WorkerMessage } from "./worker.js";

/**
 * A finished build, with nothing left in wasm.
 *
 * The same shape whichever thread produced it. Everything is a plain JS value
 * on purpose: the worker's result has to survive a structured clone, and a
 * source that outlives the builder cannot hold a pointer into freed memory.
 */
export interface BuiltShape {
  readonly nodes: readonly BuiltNodeInfo[];
  /** One node's raw LAS records, in `nodes` order. */
  readonly records: readonly Uint8Array[];
  readonly pointCount: number;
  readonly pointFormat: number;
  readonly pointSize: number;
  readonly scale: readonly [number, number, number];
  readonly offset: readonly [number, number, number];
  readonly cubeBounds: readonly number[];
  readonly extentBounds: readonly number[];
  readonly rootSpacing: number;
  readonly maxLevel: number;
  readonly wkt: string | undefined;
  readonly geoKeyDirectory: Uint8Array | undefined;
  readonly geoAscii: Uint8Array | undefined;
  readonly extraBytes: Uint8Array | undefined;
}

export interface WorkerBuildOptions {
  readonly span?: number;
  /** Points partitioned so far, roughly four times a second. */
  readonly onProgress?: (points: number) => void;
  readonly signal?: AbortSignal;
  /**
   * Give the worker the input buffer instead of copying it.
   *
   * Only for bytes the caller owns outright — a transfer DETACHES the array on
   * this side, so passing someone else's buffer would empty it under them. The
   * driver sets this for a file it fetched itself and leaves it off for bytes
   * handed in from outside.
   */
  readonly transfer?: boolean;
}

/** Whether a build can run off the main thread here. */
export function workerAvailable(): boolean {
  return typeof Worker !== "undefined";
}

/**
 * Build in a worker and terminate it.
 *
 * The worker is created per build and killed the moment its result lands. That
 * is deliberate: the build peaks at roughly twice the records it produces, and
 * a terminated worker's heap goes back to the system whole. Keeping one alive
 * to save the ~10 ms of startup would keep the peak alive with it.
 *
 * @throws {DOMException} `AbortError` when `signal` fires; the worker is
 *   terminated, which is the only way to stop a build already inside wasm.
 */
export function buildInWorker(
  bytes: Uint8Array,
  options: WorkerBuildOptions = {},
): Promise<BuiltShape> {
  const worker = new Worker(new URL("./worker.js", import.meta.url), {
    type: "module",
  });

  return new Promise<BuiltShape>((resolve, reject) => {
    let settled = false;
    const finish = (act: () => void): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      act();
    };

    function onAbort(): void {
      finish(() => {
        reject(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new DOMException("Build aborted.", "AbortError"),
        );
      });
    }

    if (options.signal?.aborted === true) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    worker.addEventListener("message", (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (message.kind === "progress") {
        options.onProgress?.(message.points);
        return;
      }
      if (message.kind === "error") {
        finish(() => reject(new Error(message.message)));
        return;
      }
      finish(() =>
        resolve({
          nodes: message.nodes.map((node, index) => ({
            index,
            key: node.key,
            level: node.level,
            x: node.x,
            y: node.y,
            z: node.z,
            pointCount: node.pointCount,
          })),
          records: message.nodes.map((node) => new Uint8Array(node.records)),
          pointCount: message.pointCount,
          pointFormat: message.pointFormat,
          pointSize: message.pointSize,
          scale: [...message.scale] as [number, number, number],
          offset: [...message.offset] as [number, number, number],
          cubeBounds: message.cubeBounds,
          extentBounds: message.extentBounds,
          rootSpacing: message.rootSpacing,
          maxLevel: message.maxLevel,
          wkt: message.wkt,
          geoKeyDirectory: asBytes(message.geoKeyDirectory),
          geoAscii: asBytes(message.geoAscii),
          extraBytes: asBytes(message.extraBytes),
        }),
      );
    });

    // A worker that fails to load — a bundler that did not emit the chunk, a
    // CSP that blocks it — reports here and nowhere else. Without this the
    // promise would simply never settle.
    worker.addEventListener("error", (event: ErrorEvent) => {
      finish(() =>
        reject(new Error(event.message || "The build worker failed to start.")),
      );
    });

    const buffer = transferable(bytes, options.transfer === true);
    const request: BuildRequest = {
      kind: "build",
      bytes: buffer,
      ...(options.span !== undefined ? { span: options.span } : {}),
      ...(options.onProgress === undefined ? { progressEveryMs: 0 } : {}),
    };
    worker.postMessage(request, [buffer]);
  });
}

/**
 * A buffer this side can give away.
 *
 * Either the caller's own, or a copy of exactly the view — never the whole
 * backing store of a view into something bigger, which is what handing
 * `bytes.buffer` straight over would do.
 */
function transferable(bytes: Uint8Array, mayTransfer: boolean): ArrayBuffer {
  const whole =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  if (mayTransfer && whole) return bytes.buffer as ArrayBuffer;
  return bytes.slice().buffer as ArrayBuffer;
}

function asBytes(buffer: ArrayBuffer | undefined): Uint8Array | undefined {
  return buffer === undefined ? undefined : new Uint8Array(buffer);
}
