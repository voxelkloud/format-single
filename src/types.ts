import type {
  PointAttribute,
  PointCloudSourceBase,
  PointCloudWarning,
} from "@voxelkloud/core";
import type { LasLayout, LasWarningCode } from "@voxelkloud/format-las";
import type { BuiltNodeInfo } from "@voxelkloud/wasm-build";

export type SingleFileWarningCode = LasWarningCode;
export type SingleFileWarning = PointCloudWarning<SingleFileWarningCode>;

/** A node's address in the built tree. The key IS the handle. */
export interface SingleFileNodePayload {
  /** Index into the built cloud, for `nodeRecords`. */
  readonly index: number;
}

/**
 * A cloud built in the browser from one unindexed file.
 *
 * The records live in JS, one array per node, for as long as this source is
 * alive. That is the tier's bargain: an indexed format leaves its points on the
 * server and fetches what the camera needs, and this one has nowhere to leave
 * them.
 *
 * They are held in JS rather than in wasm on purpose. The build peaks at
 * roughly twice the records, and when it runs in a worker — which it does
 * whenever the platform has one — that peak is freed with the worker the
 * instant the records are transferred out.
 */
export interface SingleFileSource extends PointCloudSourceBase {
  readonly url: string;
  /** One node's raw LAS records, indexed by `SingleFileNodePayload.index`. */
  readonly records: readonly Uint8Array[];
  readonly nodes: readonly BuiltNodeInfo[];
  /** True when the octree was built off the main thread. */
  readonly builtInWorker: boolean;
  readonly byKey: ReadonlyMap<string, BuiltNodeInfo>;
  readonly layout: LasLayout;
  readonly scale: readonly [number, number, number];
  readonly offset: readonly [number, number, number];
  readonly pointFormat: number;
  readonly pointSize: number;
  /** Distance between neighbouring points at the root, in CRS units. */
  readonly rootSpacing: number;
  readonly maxLevel: number;
  readonly attributes: readonly PointAttribute[];
  readonly warnings: readonly SingleFileWarning[];
}
