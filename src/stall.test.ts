import { expect, it } from "vitest";
import { loadSingleFileSource } from "./load.js";

it("gives up on a server that accepts the request and never sends a byte", async () => {
  const silent = new Response(new ReadableStream<Uint8Array>({}), { status: 200 });
  for (const fetch of [() => new Promise<Response>(() => {}), async () => silent]) {
    await expect(loadSingleFileSource("https://h.test/c.laz", { fetch, idleTimeoutMs: 20 })).rejects.toMatchObject({
      name: "VoxelkloudError",
      code: "network-error",
    });
  }
});
