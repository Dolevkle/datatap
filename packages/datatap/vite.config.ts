import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: [
      "src/index.ts",
      "src/rest.ts",
      "src/sqlite.ts",
      "src/postgres.ts",
      "src/duckdb.ts",
      "src/filesystem.ts",
      "src/filesystem/s3.ts",
    ],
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
    name: "datatap",
    include: ["src/**/*.test.ts"],
    expect: {
      requireAssertions: true,
    },
  },
});
