import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts", "src/internal.ts"],
    format: ["esm"],
    platform: "neutral",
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
    name: "core",
    include: ["src/**/*.test.ts"],
    expect: {
      requireAssertions: true,
    },
  },
});
