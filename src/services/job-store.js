import { QueryTypes } from "sequelize";
import { JobStatus } from "../domain/job-state.js";
import { evaluateImport } from "../domain/import-policy.js";

export class LeaseLostError extends Error {
  constructor(jobId) {
    super(`Lease lost for job ${jobId}`);
    this.name = "LeaseLostError";
    this.jobId = jobId;
  }
}

const CLAIMABLE = `("status" = 'queued' OR ("status" = 'running' AND "leaseExpiresAt" < :now))`;

export function createJobStore(db, { errorBudget } = {}) {
  const { sequelize } = db;

  async function fencedUpdate(transaction, jobId, workerId, setClause, replacements) {
    const [, changes] = await sequelize.query(
      `UPDATE jobs SET ${setClause}, "updatedAt" = :updatedAt
       WHERE "id" = :jobId AND "status" = 'running' AND "leaseOwner" = :workerId`,
      { replacements: { ...replacements, jobId, workerId, updatedAt: new Date() }, transaction, type: QueryTypes.UPDATE },
    );
    if (changes !== 1) throw new LeaseLostError(jobId);
  }

  async function deleteImportedRows(transaction, importId) {
    await sequelize.query(`DELETE FROM sales_records WHERE "importId" = :importId`, { replacements: { importId }, transaction });
  }

  async function loadClaimed(transaction, jobId) {
    const [row] = await sequelize.query(
      `SELECT j."id", j."importId", j."attempts", j."maxAttempts", j."processedRows", j."validRows", j."invalidRows",
              i."ownerId", i."storagePath"
       FROM jobs j JOIN imports i ON i."id" = j."importId" WHERE j."id" = :jobId`,
      { replacements: { jobId }, type: QueryTypes.SELECT, transaction },
    );
    return row;
  }

  async function claimNext({ workerId, now, leaseMs }) {
    return db.writeTx(async (transaction) => {
      for (;;) {
        const [candidate] = await sequelize.query(
          `SELECT "id", "status", "attempts", "maxAttempts" FROM jobs WHERE ${CLAIMABLE} ORDER BY "id" LIMIT 1`,
          { replacements: { now }, type: QueryTypes.SELECT, transaction },
        );
        if (!candidate) return null;

        if (candidate.status === JobStatus.RUNNING && candidate.attempts >= candidate.maxAttempts) {
          const [importRow] = await sequelize.query(`SELECT "importId" FROM jobs WHERE "id" = :id`,
            { replacements: { id: candidate.id }, type: QueryTypes.SELECT, transaction });
          await deleteImportedRows(transaction, importRow.importId);
          await sequelize.query(
            `UPDATE jobs SET "status" = 'failed', "errorCode" = 'worker_lost',
               "errorMessage" = 'The job was interrupted more times than allowed', "finishedAt" = :now,
               "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = :updatedAt
             WHERE "id" = :id AND "status" = 'running' AND "leaseExpiresAt" < :now`,
            { replacements: { id: candidate.id, now, updatedAt: new Date() }, transaction },
          );
          continue;
        }

        const [, changes] = await sequelize.query(
          `UPDATE jobs SET "status" = 'running', "leaseOwner" = :workerId, "leaseExpiresAt" = :leaseExpiresAt,
             "attempts" = "attempts" + 1, "startedAt" = COALESCE("startedAt", :now), "updatedAt" = :updatedAt
           WHERE "id" = :id AND ${CLAIMABLE}`,
          { replacements: { id: candidate.id, workerId, now, leaseExpiresAt: now + leaseMs, updatedAt: new Date() }, transaction, type: QueryTypes.UPDATE },
        );
        if (changes === 1) return loadClaimed(transaction, candidate.id);
      }
    });
  }

  async function commitChunk({ job, workerId, now, leaseMs, records, errors, processedRows }) {
    const validDelta = records.length;
    const invalidDelta = new Set(errors.map((error) => error.rowNumber)).size;
    await db.writeTx(async (transaction) => {
      await fencedUpdate(transaction, job.id, workerId,
        `"processedRows" = :processedRows, "validRows" = "validRows" + :validDelta,
         "invalidRows" = "invalidRows" + :invalidDelta, "leaseExpiresAt" = :leaseExpiresAt`,
        { processedRows, validDelta, invalidDelta, leaseExpiresAt: now + leaseMs });
      if (records.length > 0) await db.SalesRecord.bulkCreate(records, { transaction, ignoreDuplicates: true, validate: false });
      if (errors.length > 0) await db.RowError.bulkCreate(errors, { transaction, ignoreDuplicates: true, validate: false });
    });
  }

  async function finish({ job, workerId, now, totalRows }) {
    return db.writeTx(async (transaction) => {
      const [current] = await sequelize.query(
        `SELECT "invalidRows", "validRows", "processedRows" FROM jobs WHERE "id" = :id AND "leaseOwner" = :workerId AND "status" = 'running'`,
        { replacements: { id: job.id, workerId }, type: QueryTypes.SELECT, transaction },
      );
      if (!current) throw new LeaseLostError(job.id);

      const decision = evaluateImport({ totalRows, invalidRows: current.invalidRows, errorBudget });
      if (decision.outcome === "completed") {
        await fencedUpdate(transaction, job.id, workerId,
          `"status" = 'completed', "totalRows" = :totalRows, "outcomeCode" = :code, "finishedAt" = :now,
           "errorCode" = NULL, "errorMessage" = NULL, "leaseOwner" = NULL, "leaseExpiresAt" = NULL`,
          { totalRows, code: decision.code, now });
        return decision;
      }
      await deleteImportedRows(transaction, job.importId);
      await fencedUpdate(transaction, job.id, workerId,
        `"status" = 'failed', "totalRows" = :totalRows, "errorCode" = :code, "errorMessage" = :message,
         "finishedAt" = :now, "leaseOwner" = NULL, "leaseExpiresAt" = NULL`,
        { totalRows, code: decision.code, message: decision.message, now });
      return decision;
    });
  }

  async function fail({ job, workerId, now, code, message }) {
    await db.writeTx(async (transaction) => {
      await deleteImportedRows(transaction, job.importId);
      await fencedUpdate(transaction, job.id, workerId,
        `"status" = 'failed', "errorCode" = :code, "errorMessage" = :message, "finishedAt" = :now,
         "leaseOwner" = NULL, "leaseExpiresAt" = NULL`,
        { code, message: String(message).slice(0, 400), now });
    });
  }

  async function releaseAfterError({ job, workerId, now, error }) {
    await db.writeTx(async (transaction) => {
      const [current] = await sequelize.query(
        `SELECT "attempts", "maxAttempts" FROM jobs WHERE "id" = :id AND "leaseOwner" = :workerId AND "status" = 'running'`,
        { replacements: { id: job.id, workerId }, type: QueryTypes.SELECT, transaction },
      );
      if (!current) return;
      const message = `Attempt ${current.attempts} failed: ${String(error?.message ?? error).slice(0, 300)}`;
      if (current.attempts < current.maxAttempts) {
        await fencedUpdate(transaction, job.id, workerId,
          `"status" = 'queued', "errorMessage" = :message, "leaseOwner" = NULL, "leaseExpiresAt" = NULL`,
          { message });
        return;
      }
      await deleteImportedRows(transaction, job.importId);
      await fencedUpdate(transaction, job.id, workerId,
        `"status" = 'failed', "errorCode" = 'attempts_exhausted', "errorMessage" = :message, "finishedAt" = :now,
         "leaseOwner" = NULL, "leaseExpiresAt" = NULL`,
        { message, now });
    });
  }

  return { claimNext, commitChunk, finish, fail, releaseAfterError };
}
