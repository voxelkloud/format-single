// @voxelkloud/format-single — the single-file tier.
//
// A `.las` or `.laz` with no index: the file as it came off the scanner, with
// nobody having run a converter over it. Download it, build the octree in the
// browser, render it. No server, no upload, no preprocessing step the user has
// to be told about.
//
// THE BARGAIN, stated plainly: the whole file is downloaded and the whole cloud
// is held in memory, because an unindexed file offers nothing to range-request
// and no tree to descend. That is what COPC and EPT exist to avoid, and this
// tier is for the case where nobody produced one.
//
// What is genuinely here is small. The octree comes from
// @voxelkloud/wasm-build, which is the converter's own partitioner; the record
// decode from @voxelkloud/format-las, the same one COPC and EPT use; the tree
// from @voxelkloud/core's paged octree, resolving its one page out of the heap.

export { SINGLE_FILE_FORMAT_ID, singleFileFormat } from "./format.js";
export { loadSingleFileSource, nodesOf } from "./load.js";
export type { LoadSingleFileOptions } from "./load.js";
export { openSingleFileTree } from "./hierarchy.js";
export type { OpenSingleFileTreeOptions } from "./hierarchy.js";
export { buildInWorker, workerAvailable } from "./build-in-worker.js";
export type { BuiltShape, WorkerBuildOptions } from "./build-in-worker.js";
export type {
  BuildFailure,
  BuildProgress,
  BuildRequest,
  BuildResult,
  WorkerMessage,
  WorkerNode,
} from "./worker.js";
export { openSingleFilePoints } from "./points-reader.js";
export type { SingleFilePointReader } from "./points-reader.js";
export type {
  SingleFileNodePayload,
  SingleFileSource,
  SingleFileWarning,
  SingleFileWarningCode,
} from "./types.js";
