// The build, off the main thread.
//
// A 20M-point file takes 31 seconds to decode and partition, and none of it
// yields — so on the main thread the tab is frozen for half a minute with no
// spinner, no cancel and no paint. This module is the whole reason the tier is
// usable on a file worth using it for.
//
// WHAT CROSSES BACK is every node's records, TRANSFERRED rather than copied.
// That matters twice: the transfer itself is a pointer move whatever the size,
// and the 1.7 GB peak the build needs stays inside a worker that is terminated
// immediately afterwards. Building on the main thread leaves that peak in the
// page for as long as the cloud is open.

/// <reference lib="webworker" />

import {
  BuildSettings,
  buildFromFile,
  builtNodes,
  initBuilder,
  onBuildProgress,
} from "@voxelkloud/wasm-build";

/** What the page sends. */
export interface BuildRequest {
  readonly kind: "build";
  /** The file, transferred in — the page does not need it afterwards. */
  readonly bytes: ArrayBuffer;
  readonly span?: number;
  /** Least time between progress messages, in milliseconds. 0 disables them. */
  readonly progressEveryMs?: number;
}

/** One node, as it comes back. */
export interface WorkerNode {
  readonly key: string;
  readonly level: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly pointCount: number;
  readonly records: ArrayBuffer;
}

/** Everything the driver needs to build a source, with no wasm left over. */
export interface BuildResult {
  readonly kind: "done";
  readonly nodes: readonly WorkerNode[];
  readonly pointCount: number;
  readonly pointFormat: number;
  readonly pointSize: number;
  readonly scale: readonly number[];
  readonly offset: readonly number[];
  readonly cubeBounds: readonly number[];
  readonly extentBounds: readonly number[];
  readonly rootSpacing: number;
  readonly maxLevel: number;
  readonly wkt: string | undefined;
  readonly geoKeyDirectory: ArrayBuffer | undefined;
  readonly geoAscii: ArrayBuffer | undefined;
  readonly extraBytes: ArrayBuffer | undefined;
}

export interface BuildProgress {
  readonly kind: "progress";
  /** Points decoded and partitioned so far. */
  readonly points: number;
}

export interface BuildFailure {
  readonly kind: "error";
  readonly message: string;
}

export type WorkerMessage = BuildResult | BuildProgress | BuildFailure;

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.addEventListener("message", (event: MessageEvent<BuildRequest>) => {
  void run(event.data);
});

async function run(request: BuildRequest): Promise<void> {
  try {
    await initBuilder();

    // PUSHED from inside the build, not polled. The build is one synchronous
    // call: a `setInterval` here would not fire once until it returned, so a
    // timer-driven bar would sit at zero for the whole thirty seconds and then
    // jump to done. The callback runs on this thread, mid-loop, and the
    // `postMessage` reaches a main thread that is free to paint.
    const every = request.progressEveryMs ?? 250;
    if (every > 0) {
      let last = 0;
      onBuildProgress((points) => {
        const now = Date.now();
        // Throttled here rather than in wasm, because "how often is too often"
        // is a question about the receiving thread.
        if (points > 0 && now - last < every) return;
        last = now;
        scope.postMessage({ kind: "progress", points } satisfies BuildProgress);
      });
    }

    let settings: BuildSettings | undefined;
    if (request.span !== undefined) {
      settings = new BuildSettings();
      settings.span = request.span;
    }
    const cloud = buildFromFile(new Uint8Array(request.bytes), settings);
    onBuildProgress(undefined);

    const nodes: WorkerNode[] = [];
    const transfer: ArrayBuffer[] = [];
    for (const info of builtNodes(cloud)) {
      // `nodeRecords` copies out of wasm; that copy is then given away rather
      // than cloned again by the postMessage.
      const records = cloud.nodeRecords(info.index);
      const buffer = records.buffer as ArrayBuffer;
      transfer.push(buffer);
      nodes.push({
        key: info.key,
        level: info.level,
        x: info.x,
        y: info.y,
        z: info.z,
        pointCount: info.pointCount,
        records: buffer,
      });
    }

    const geoKeyDirectory = cloud.geoKeyDirectory;
    const geoAscii = cloud.geoAscii;
    const extraBytes = cloud.extraBytes;
    const result: BuildResult = {
      kind: "done",
      nodes,
      pointCount: cloud.pointCount,
      pointFormat: cloud.pointFormat,
      pointSize: cloud.pointSize,
      scale: [...cloud.scale],
      offset: [...cloud.offset],
      cubeBounds: [...cloud.cubeBounds],
      extentBounds: [...cloud.extentBounds],
      rootSpacing: cloud.rootSpacing,
      maxLevel: cloud.maxLevel,
      wkt: cloud.wkt,
      geoKeyDirectory: geoKeyDirectory?.buffer as ArrayBuffer | undefined,
      geoAscii: geoAscii?.buffer as ArrayBuffer | undefined,
      extraBytes: extraBytes?.buffer as ArrayBuffer | undefined,
    };
    for (const buffer of [
      result.geoKeyDirectory,
      result.geoAscii,
      result.extraBytes,
    ]) {
      if (buffer !== undefined) transfer.push(buffer);
    }

    // The wasm side is done with the cloud the moment its records are out.
    // Freeing before the post means the peak has already fallen when the page
    // starts holding the result.
    cloud.free();
    scope.postMessage(result, transfer);
  } catch (error) {
    onBuildProgress(undefined);
    scope.postMessage({
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
    } satisfies BuildFailure);
  }
}
