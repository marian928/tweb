import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { once } from "node:events";

export const REGIONS = Object.freeze(["North", "South", "East", "West", "Central", "Islands"]);
export const CATEGORIES = Object.freeze(["Books", "Electronics", "Garden", "Grocery", "Health", "Home", "Sports", "Toys"]);
export const HEADER = "date,region,category,product,quantity,unit_price";

export function createRandom(seed = 42) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (random, values) => values[Math.floor(random() * values.length)];

export function makeRow(random, { invalid = false } = {}) {
  const start = Date.UTC(2024, 0, 1);
  const day = Math.floor(random() * 731);
  const date = new Date(start + day * 86400000).toISOString().slice(0, 10);
  const category = pick(random, CATEGORIES);
  const row = [
    date,
    pick(random, REGIONS),
    category,
    `${category.slice(0, 3).toUpperCase()}-${1 + Math.floor(random() * 400)}`,
    String(1 + Math.floor(random() * 20)),
    (1 + random() * 499).toFixed(2),
  ];
  if (invalid) {
    const kind = Math.floor(random() * 3);
    if (kind === 0) row[0] = "2025-02-30";
    else if (kind === 1) row[4] = "-3";
    else row[5] = "abc";
  }
  return row.join(",");
}

export function buildCsv(rows, { seed = 42, invalidRatio = 0 } = {}) {
  const random = createRandom(seed);
  const lines = [HEADER];
  for (let index = 0; index < rows; index += 1) lines.push(makeRow(random, { invalid: random() < invalidRatio }));
  return `${lines.join("\n")}\n`;
}

export async function writeCsv(path, rows, { seed = 42, invalidRatio = 0 } = {}) {
  await mkdir(dirname(path), { recursive: true });
  const random = createRandom(seed);
  const out = createWriteStream(path);
  out.write(`${HEADER}\n`);
  let invalid = 0;
  for (let index = 0; index < rows; index += 1) {
    const isInvalid = random() < invalidRatio;
    if (isInvalid) invalid += 1;
    if (!out.write(`${makeRow(random, { invalid: isInvalid })}\n`)) await once(out, "drain");
  }
  out.end();
  await once(out, "finish");
  return { path, rows, invalid };
}
