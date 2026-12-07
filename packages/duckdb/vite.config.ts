import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts"],
    format: ["esm"],
    platform: "node",
    dts: {
      generator: "tsgo",
    },
    sourcemap: true,
    exports: { devExports: true },
    publint: true,
    attw: {
      profile: "esm-only",
    },
  },
  test: {
    isolate: false,
    sequence: { groupOrder: 2, shuffle: { files: true, tests: true } },
    name: "duckdb",
    include: ["src/**/*.test.ts"],
    pool: "forks",
    expect: {
      requireAssertions: true,
    },
  },
});
