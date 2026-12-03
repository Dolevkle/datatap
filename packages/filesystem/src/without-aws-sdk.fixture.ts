import { registerHooks } from "node:module";

registerHooks({
  resolve: (specifier, context, nextResolve) => {
    if (specifier.startsWith("@aws-sdk/")) {
      throw new Error(`Cannot find package '${specifier}'`);
    }

    return nextResolve(specifier, context);
  },
});

const [directory = ""] = process.argv.slice(2);

const { createPipeline, defineResource } = await import("@datatap/core");
const { filesystem, localDirectory } = await import("./index.ts");

const result = await createPipeline({
  name: "without-sdk",
  destination: filesystem({ storage: localDirectory(directory), format: "parquet" }),
}).run(defineResource({ name: "rows", load: () => [{ id: 1 }] }));

const s3Import = await import("./s3.ts").then(() => "loaded", String);

process.stdout.write(
  `${JSON.stringify({
    rows: result.resources.map(({ resource, rowCount }) => ({ resource, rowCount })),
    s3Import,
  })}\n`,
);
