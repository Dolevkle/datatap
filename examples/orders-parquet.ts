import { S3Client } from "@aws-sdk/client-s3";
import { datatap, resource } from "datatap";
import { committedFiles, filesystem, localDirectory } from "datatap/filesystem";
import { s3 } from "datatap/filesystem/s3";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const file = new URL("data/orders.csv", import.meta.url);
const bucket = process.env["S3_BUCKET"];

const storage =
  bucket === undefined
    ? localDirectory(process.argv[2] ?? "lake")
    : s3({ bucket, prefix: "datatap-example", client: new S3Client({}) });

const orders = resource("orders", {
  write: "merge",
  primaryKey: "order_id",
  cursor: { field: "created_at" },
  async *load() {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    let header: ReadonlyArray<string> | undefined;

    for await (const line of lines) {
      const cells = line.split(",");

      if (header === undefined) {
        header = cells;
      } else if (line.trim() !== "") {
        const record = new Map<string, string | number | null>(
          header.map((column, index) => [column, cells[index] ?? null]),
        );

        record.set("total", Number(record.get("total")));

        yield Object.fromEntries(record);
      }
    }
  },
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
