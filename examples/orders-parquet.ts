import { S3Client } from "@aws-sdk/client-s3";
import { datatap } from "datatap";
import { committedFiles, filesystem, filesystemSource, localDirectory } from "datatap/filesystem";
import { s3 } from "datatap/filesystem/s3";
import { fileURLToPath } from "node:url";

const bucket = process.env["S3_BUCKET"];

const storage =
  bucket === undefined
    ? localDirectory(process.argv[2] ?? "lake")
    : s3({ bucket, prefix: "datatap-example", client: new S3Client({}) });

const orders = filesystemSource({
  storage: localDirectory(fileURLToPath(new URL("data", import.meta.url))),
}).files("orders", {
  prefix: "orders.csv",
  write: "merge",
  primaryKey: "order_id",
  csv: { numbers: ["total"] },
});

const tap = datatap({ destination: filesystem({ storage, format: "parquet" }) });

for (const attempt of ["first run", "second run"]) {
  const result = await tap.run(orders);

  console.log(`${attempt}: ${result.resources[0]?.rowCount ?? 0} new orders`);
}

const files = (await committedFiles(storage, "orders")) ?? [];
const locations = files.map((committed) => `'${committed.location}'`).join(", ");

console.log(
  `Query the committed files with DuckDB: SELECT status, count(*) FROM read_parquet([${locations}]) GROUP BY status;`,
);
