import { defineConfig } from "tsup";

export default defineConfig({
  // Two entries, not one: `worker.ts` has to land in `dist` as its own file so
  // `new URL("./worker.js", import.meta.url)` resolves next to `index.js`.
  entry: ["src/index.ts", "src/worker.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
});
