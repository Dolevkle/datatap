import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts", "src/s3.ts"],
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
    sequence: { groupOrder: 3, shuffle: { files: true, tests: true } },
    name: "filesystem",
    include: ["src/**/*.test.ts"],
    globalSetup: ["./src/container.test-utils.ts"],
    expect: {
      requireAssertions: true,
    },
  },
});
