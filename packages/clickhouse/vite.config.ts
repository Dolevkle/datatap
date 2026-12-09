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
    sequence: { groupOrder: 10, shuffle: { files: true, tests: true } },
    name: "clickhouse",
    globalSetup: ["./src/container.test-utils.ts"],
    include: ["src/**/*.test.ts"],
    expect: {
      requireAssertions: true,
    },
  },
});
