// One node's points, straight out of wasm memory.
//
// The shortest reader in the set: there is no request, no decompression and no
// chunk to locate, because the build already did all three. What is left is the
// same record decode COPC and EPT perform — the builder emits raw LAS records,
// so `@voxelkloud/format-las` reads them without knowing where they came from.

import { VoxelkloudError } from "@voxelkloud/core";
import type {
  DecodedPointData,
  OpenPointsOptions,
  PointCloudNode,
  PointNodeRef,
  PointReader,
  ReadPointsOptions,
} from "@voxelkloud/core";
import { createLasDecodePlan, decodeLasRecords } from "@voxelkloud/format-las";
import type { LasDecodePlan } from "@voxelkloud/format-las";
import type { SingleFileNodePayload, SingleFileSource } from "./types.js";

type SingleNode = PointCloudNode & {
  readonly payload?: SingleFileNodePayload | undefined;
};

export interface SingleFilePointReader extends PointReader {
  readonly plan: LasDecodePlan;
}

/** Open a reader over a built cloud. */
export function openSingleFilePoints(
  source: SingleFileSource,
  options: OpenPointsOptions = {},
): SingleFilePointReader {
  const plan = createLasDecodePlan(source.layout, {
    ...options,
    scale: [source.scale[0], source.scale[1], source.scale[2]],
    offset: [source.offset[0], source.offset[1], source.offset[2]],
    cloudOrigin: [
      source.bounds.min[0],
      source.bounds.min[1],
      source.bounds.min[2],
    ],
  });
  let disposed = false;

  return {
    plan,

    hasPayload(node: PointCloudNode) {
      return (node as SingleNode).payload !== undefined && node.numPoints > 0;
    },

    packingFor(name) {
      return plan.fields.find((f) => f.attribute.name === name)?.pack;
    },

    read(node: PointNodeRef, read: ReadPointsOptions = {}): Promise<DecodedPointData> {
      if (disposed) {
        return Promise.reject(
          new VoxelkloudError(
            "unsupported-point-data",
            `This reader has been disposed; the built cloud's memory is gone.`,
            { url: source.url },
          ),
        );
      }
      const payload = (node as unknown as SingleNode).payload;
      if (payload === undefined) {
        return Promise.reject(
          new VoxelkloudError(
            "unsupported-point-data",
            `Node ${node.name} is not part of this built cloud.`,
            { url: source.url, path: node.name },
          ),
        );
      }
      // Synchronous underneath, and deliberately still a promise: the contract
      // is shared with three drivers that genuinely wait on a network, and a
      // renderer that special-cased this one would be slower, not faster.
      const records = source.records[payload.index];
      if (records === undefined) {
        return Promise.reject(
          new VoxelkloudError(
            "unsupported-point-data",
            `Node ${node.name} has no records in this built cloud.`,
            { url: source.url, path: node.name },
          ),
        );
      }
      return Promise.resolve(
        decodeLasRecords(
          plan,
          node,
          records,
          read.computeBounds === undefined
            ? {}
            : { computeBounds: read.computeBounds },
        ),
      );
    },

    dispose() {
      // Nothing to free: the records are ordinary JS arrays and the wasm side
      // was released the moment they were extracted. What this marks is that
      // the reader is finished, so a stale one fails loudly instead of serving
      // a cloud the caller believes it has dropped.
      disposed = true;
    },
  };
}
