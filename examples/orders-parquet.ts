import { S3Client } from "@aws-sdk/client-s3";
import { createPipeline, defineResource } from "datatap";
import { filesystem, localDirectory } from "datatap/filesystem";
import { s3 } from "datatap/filesystem/s3";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const file = new URL("data/orders.csv", import.meta.url);
const bucket = process.env["S3_BUCKET"];

const storage =
  bucket === undefined
    ? localDirectory(process.argv[2] ?? "lake")
    : s3({ bucket, prefix: "datatap-example", client: new S3Client({}) });

const orders = defineResource({
  name: "orders",
  incremental: { field: "created_at" },
  async *load() {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    let header: ReadonlyArray<string> | undefined;

    for await (const line of lines) {
      const cells = line.split(",");

      if (header === undefined) {
        header = cells;
      } else if (line.trim() !== "") {
        const record = new Map(header.map((column, index) => [column, cells[index] ?? null]));

        yield { ...Object.fromEntries(record), total: Number(record.get("total")) };
      }
    }
  },
});

const pipeline = createPipeline({
  name: "orders-parquet",
  destination: filesystem({ storage, format: "parquet" }),
});

for (const attempt of ["first run", "second run"]) {
  const result = await pipeline.run(orders);

  console.log(`${attempt}: ${result.resources[0]?.rowCount ?? 0} new orders`);
}

console.log(
  bucket === undefined
    ? `Query it with DuckDB: SELECT status, count(*) FROM '${process.argv[2] ?? "lake"}/orders/*.parquet' GROUP BY status;`
    : `Wrote s3://${bucket}/datatap-example/orders/ and the state object s3://${bucket}/datatap-example/_datatap/orders-parquet.json`,
);
