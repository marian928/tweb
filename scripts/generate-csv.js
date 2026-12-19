import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeCsv } from "./lib/dataset.js";

const { values } = parseArgs({
  options: {
    rows: { type: "string", default: "100000" },
    invalid: { type: "string", default: "0.02" },
    seed: { type: "string", default: "42" },
    out: { type: "string", default: "data/samples/sales-100k.csv" },
  },
});

const result = await writeCsv(resolve(values.out), Number(values.rows), {
  seed: Number(values.seed),
  invalidRatio: Number(values.invalid),
});
console.log(`Wrote ${result.rows} data rows (${result.invalid} intentionally invalid) to ${result.path}`);
