// The tree over a cloud that is already entirely in memory.
//
// `createPagedOctree` was written for hierarchies that arrive in pages over the
// network, and it fits this too — the page just resolves from the heap instead
// of from a socket. Using it rather than a second tree implementation is the
// point: the scheduler, the expansion contract and the backoff are one piece of
// code whether the nodes came from S3 or from a file the user dropped.

import { createPagedOctree } from "@voxelkloud/core";
import type { OctreePage, PagedOctree } from "@voxelkloud/core";
import type { SingleFileNodePayload, SingleFileSource } from "./types.js";

/** There is one page — the whole tree — and it is already here. */
type PageRef = "all";

export interface OpenSingleFileTreeOptions {
  readonly signal?: AbortSignal | undefined;
  readonly maxDepth?: number | undefined;
  readonly maxNodes?: number | undefined;
}

/**
 * Open the LOD tree over a built cloud.
 *
 * Resolves with the whole tree materialised: there is no network to wait on, so
 * making a caller expand node by node would be latency it never had to pay.
 */
export async function openSingleFileTree(
  source: SingleFileSource,
  options: OpenSingleFileTreeOptions = {},
): Promise<PagedOctree<SingleFileNodePayload>> {
  const page: OctreePage<SingleFileNodePayload, PageRef> = {
    nodes: source.nodes.map((n) => ({
      level: n.level,
      x: n.x,
      y: n.y,
      z: n.z,
      pointCount: n.pointCount,
      payload: { index: n.index },
    })),
    links: [],
  };

  const tree = createPagedOctree<SingleFileNodePayload, PageRef>({
    bounds: source.bounds,
    rootPage: "all",
    loadPage: () => Promise.resolve(page),
    // An octree's refinement quantum IS its point pitch. The builder guarantees
    // it: a node holds at most one point per cell of its own span-cubed grid,
    // so the spacing halves with every level by construction.
    geometricErrorAt: (level) => source.rootSpacing / 2 ** level,
    pointSpacingAt: (level) => source.rootSpacing / 2 ** level,
    ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
    ...(options.maxNodes !== undefined ? { maxNodes: options.maxNodes } : {}),
  });

  await tree.expand(
    tree.root,
    options.signal === undefined ? {} : { signal: options.signal },
  );
  return tree;
}
