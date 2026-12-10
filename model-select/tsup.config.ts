import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  // dts is off: tsup 9 needs the TypeScript 6 compiler API, and this private
  // CLI ships no .d.ts consumers (bin is dist/index.js). Re-enable only with a
  // tsup version that supports the TypeScript 7 API.
  clean: true,
  target: "node22",
  sourcemap: true,
  splitting: false,
  shims: false
});
