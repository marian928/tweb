import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { parse } from "csv-parse";
import { validateHeader, validateRow } from "../domain/csv-schema.js";
import { createJobStore, LeaseLostError } from "../services/job-store.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const SIMULATED_CRASH = Symbol("simulatedCrash");

export function createWorker(db, {
  workerId = `worker-${process.pid}-${randomUUID().slice(0, 8)}`,
  now = () => Date.now(),
  chunkSize = 1000,
  leaseMs = 15000,
  pollMs = 250,
  concurrency = 1,
  chunkDelayMs = 0,
  errorBudget,
  hooks = {},
  logger = console,
} = {}) {
  const store = createJobStore(db, { errorBudget });
  let running = false;
  let loops = [];

  async function processJob(job) {
    try {
      await access(job.storagePath);
    } catch {
      await store.fail({ job, workerId, now: now(), code: "file_missing", message: "The uploaded file is no longer available" });
      return { status: "failed", code: "file_missing" };
    }

    const parser = createReadStream(job.storagePath).pipe(parse({
      bom: true,
      relax_column_count: true,
      skip_empty_lines: true,
    }));

    let dataRows = 0;
    let records = [];
    let errors = [];
    let pendingRows = 0;

    const flush = async () => {
      if (pendingRows === 0) return;
      await store.commitChunk({ job, workerId, now: now(), leaseMs, records, errors, processedRows: dataRows });
      records = [];
      errors = [];
      pendingRows = 0;
      if (hooks.afterChunk) await hooks.afterChunk({ jobId: job.id, processedRows: dataRows, workerId });
      if (chunkDelayMs > 0) await sleep(chunkDelayMs);
    };

    try {
      let headerChecked = false;
      for await (const cells of parser) {
        if (!headerChecked) {
          headerChecked = true;
          const header = validateHeader(cells);
          if (!header.ok) {
            parser.destroy();
            await store.fail({ job, workerId, now: now(), code: "invalid_header", message: header.message });
            return { status: "failed", code: "invalid_header" };
          }
          continue;
        }

        dataRows += 1;
        if (dataRows <= job.processedRows) continue;

        const result = validateRow(cells);
        if (result.ok) {
          records.push({ ...result.record, rowNumber: dataRows, importId: job.importId, ownerId: job.ownerId });
        } else {
          for (const error of result.errors) {
            errors.push({ importId: job.importId, rowNumber: dataRows, field: error.field, message: error.message });
          }
        }
        pendingRows += 1;
        if (pendingRows >= chunkSize) await flush();
      }
      if (!headerChecked) {
        await store.fail({ job, workerId, now: now(), code: "empty_file", message: "The file has no header row" });
        return { status: "failed", code: "empty_file" };
      }
      await flush();
    } catch (error) {
      parser.destroy();
      if (error?.[SIMULATED_CRASH]) throw error;
      if (error instanceof LeaseLostError) {
        logger.warn?.(`[worker ${workerId}] ${error.message}; another worker owns it now`);
        return { status: "abandoned" };
      }
      if (error?.code?.startsWith?.("CSV_")) {
        await store.fail({ job, workerId, now: now(), code: "malformed_csv", message: error.message });
        return { status: "failed", code: "malformed_csv" };
      }
      await store.releaseAfterError({ job, workerId, now: now(), error });
      return { status: "released", error };
    }

    try {
      const decision = await store.finish({ job, workerId, now: now(), totalRows: dataRows });
      return { status: decision.outcome, code: decision.code };
    } catch (error) {
      if (error instanceof LeaseLostError) return { status: "abandoned" };
      throw error;
    }
  }

  async function runOnce() {
    const job = await store.claimNext({ workerId, now: now(), leaseMs });
    if (!job) return null;
    const result = await processJob(job);
    return { jobId: job.id, ...result };
  }

  async function runUntilIdle() {
    const results = [];
    for (;;) {
      const result = await runOnce();
      if (!result) return results;
      results.push(result);
    }
  }

  async function loop() {
    while (running) {
      try {
        const result = await runOnce();
        if (!result) await sleep(pollMs);
      } catch (error) {
        logger.error?.(`[worker ${workerId}] unexpected error: ${error?.message}`);
        await sleep(pollMs);
      }
    }
  }

  function start() {
    if (running) return;
    running = true;
    loops = Array.from({ length: concurrency }, () => loop());
  }

  async function stop() {
    running = false;
    await Promise.all(loops);
    loops = [];
  }

  return { workerId, runOnce, runUntilIdle, start, stop };
}
