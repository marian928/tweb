import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { QueryTypes, UniqueConstraintError } from "sequelize";
import { parse as parseSync } from "csv-parse/sync";
import { validateHeader } from "../domain/csv-schema.js";
import { allowedFromStatuses, canTransition, JobStatus } from "../domain/job-state.js";
import { badRequest, conflict, forbidden, notFound, payloadTooLarge } from "../domain/errors.js";

const NEWLINE = 0x0a;
const HEADER_PROBE_LIMIT = 4096;

export function toImportView(row) {
  const progress = row.jobStatus === JobStatus.COMPLETED
    ? 1
    : row.estimatedRows > 0 ? Math.min(0.99, row.processedRows / row.estimatedRows) : 0;
  return {
    id: row.id,
    ownerId: row.ownerId,
    fileName: row.fileName,
    sizeBytes: row.sizeBytes,
    contentHash: row.contentHash,
    estimatedRows: row.estimatedRows,
    createdAt: new Date(row.createdAt).toISOString(),
    job: {
      id: row.jobId,
      status: row.jobStatus,
      attempts: row.attempts,
      maxAttempts: row.maxAttempts,
      processedRows: row.processedRows,
      validRows: row.validRows,
      invalidRows: row.invalidRows,
      totalRows: row.totalRows,
      progress: Number(progress.toFixed(4)),
      outcomeCode: row.outcomeCode,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
      startedAt: row.startedAt ? new Date(Number(row.startedAt)).toISOString() : null,
      finishedAt: row.finishedAt ? new Date(Number(row.finishedAt)).toISOString() : null,
    },
  };
}

const IMPORT_SELECT = `
  SELECT i."id", i."ownerId", i."fileName", i."sizeBytes", i."contentHash", i."estimatedRows", i."createdAt",
         j."id" AS "jobId", j."status" AS "jobStatus", j."attempts", j."maxAttempts", j."processedRows",
         j."validRows", j."invalidRows", j."totalRows", j."outcomeCode", j."errorCode", j."errorMessage",
         j."startedAt", j."finishedAt"
  FROM imports i JOIN jobs j ON j."importId" = i."id"`;

const SORTS = Object.freeze({
  createdAt: `i."createdAt" ASC, i."id" ASC`,
  "-createdAt": `i."createdAt" DESC, i."id" DESC`,
  fileName: `i."fileName" ASC, i."id" ASC`,
  "-fileName": `i."fileName" DESC, i."id" DESC`,
});
export const IMPORT_SORT_KEYS = Object.freeze(Object.keys(SORTS));

function sanitizeFileName(value) {
  const name = String(value ?? "").replace(/[^\w.\- ]+/g, "_").trim().slice(0, 200);
  return name || "upload.csv";
}

async function receiveUpload(stream, { uploadsDir, maxBytes }) {
  const tempDir = join(uploadsDir, "tmp");
  await mkdir(tempDir, { recursive: true });
  const tempPath = join(tempDir, `${randomUUID()}.part`);
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let newlines = 0;
  let lastByte = null;
  let probe = Buffer.alloc(0);

  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      sizeBytes += chunk.length;
      if (sizeBytes > maxBytes) {
        callback(payloadTooLarge(`Upload exceeds ${maxBytes} bytes`));
        return;
      }
      hash.update(chunk);
      for (const byte of chunk) if (byte === NEWLINE) newlines += 1;
      lastByte = chunk[chunk.length - 1];
      if (probe.length < HEADER_PROBE_LIMIT) probe = Buffer.concat([probe, chunk.subarray(0, HEADER_PROBE_LIMIT - probe.length)]);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(stream, meter, createWriteStream(tempPath));
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }

  const lines = newlines + (lastByte !== null && lastByte !== NEWLINE ? 1 : 0);
  return { tempPath, sizeBytes, contentHash: hash.digest("hex"), estimatedRows: Math.max(0, lines - 1), probe };
}

function checkHeader(probe) {
  const text = probe.toString("utf8");
  const end = text.indexOf("\n");
  const firstLine = (end === -1 ? text : text.slice(0, end)).replace(/\r$/, "");
  let cells;
  try {
    [cells] = parseSync(firstLine, { bom: true });
  } catch {
    cells = null;
  }
  const result = cells ? validateHeader(cells) : { ok: false, message: "Header row could not be parsed" };
  if (!result.ok) throw badRequest("invalid_csv_header", result.message);
}

export function createImportService(db, { uploadsDir, maxUploadBytes, maxAttempts = 3 }) {
  const { sequelize } = db;

  async function findView(id, transaction) {
    const [row] = await sequelize.query(`${IMPORT_SELECT} WHERE i."id" = :id`,
      { replacements: { id }, type: QueryTypes.SELECT, transaction });
    return row ? toImportView(row) : null;
  }

  async function findExisting(ownerId, contentHash, transaction) {
    const existing = await db.Import.findOne({ where: { ownerId, contentHash }, attributes: ["id"], transaction });
    return existing ? findView(existing.id, transaction) : null;
  }

  async function upload({ principal, stream, fileName }) {
    const received = await receiveUpload(stream, { uploadsDir, maxBytes: maxUploadBytes });
    try {
      if (received.sizeBytes === 0) throw badRequest("empty_upload", "The uploaded file is empty");
      checkHeader(received.probe);
    } catch (error) {
      await rm(received.tempPath, { force: true });
      throw error;
    }

    const storagePath = join(uploadsDir, `${principal.id}-${received.contentHash}.csv`);

    try {
      return await db.writeTx(async (transaction) => {
        const existing = await findExisting(principal.id, received.contentHash, transaction);
        if (existing) return { duplicate: true, view: existing };
        await rename(received.tempPath, storagePath);
        const created = await db.Import.create({
          ownerId: principal.id,
          fileName: sanitizeFileName(fileName),
          contentHash: received.contentHash,
          sizeBytes: received.sizeBytes,
          estimatedRows: received.estimatedRows,
          storagePath,
        }, { transaction });
        await db.Job.create({ importId: created.id, status: JobStatus.QUEUED, maxAttempts }, { transaction });
        return { duplicate: false, view: await findView(created.id, transaction) };
      });
    } catch (error) {
      if (error instanceof UniqueConstraintError) {
        const existing = await findExisting(principal.id, received.contentHash);
        if (existing) return { duplicate: true, view: existing };
      }
      throw error;
    } finally {
      await rm(received.tempPath, { force: true });
    }
  }

  async function getVisible(principal, id) {
    const view = await findView(id);
    if (!view || (principal.role !== "admin" && view.ownerId !== principal.id)) throw notFound("import");
    return view;
  }

  async function list(principal, { status, sort, page, pageSize, ownerId }) {
    const where = [];
    const replacements = {};
    if (principal.role !== "admin") {
      if (ownerId !== undefined) throw forbidden();
      where.push(`i."ownerId" = :ownerId`);
      replacements.ownerId = principal.id;
    } else if (ownerId !== undefined) {
      where.push(`i."ownerId" = :ownerId`);
      replacements.ownerId = ownerId;
    }
    if (status !== undefined) {
      where.push(`j."status" = :status`);
      replacements.status = status;
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const [{ total }] = await sequelize.query(
      `SELECT COUNT(*) AS total FROM imports i JOIN jobs j ON j."importId" = i."id" ${whereSql}`,
      { replacements, type: QueryTypes.SELECT },
    );
    const rows = await sequelize.query(
      `${IMPORT_SELECT} ${whereSql} ORDER BY ${SORTS[sort]} LIMIT :limit OFFSET :offset`,
      { replacements: { ...replacements, limit: pageSize, offset: (page - 1) * pageSize }, type: QueryTypes.SELECT },
    );
    return { data: rows.map(toImportView), page: { page, pageSize, total } };
  }

  async function listErrors(principal, id, { page, pageSize }) {
    await getVisible(principal, id);
    const [{ total }] = await sequelize.query(`SELECT COUNT(*) AS total FROM row_errors WHERE "importId" = :id`,
      { replacements: { id }, type: QueryTypes.SELECT });
    const data = await sequelize.query(
      `SELECT "rowNumber", "field", "message" FROM row_errors WHERE "importId" = :id
       ORDER BY "rowNumber", "field" LIMIT :limit OFFSET :offset`,
      { replacements: { id, limit: pageSize, offset: (page - 1) * pageSize }, type: QueryTypes.SELECT },
    );
    return { data, page: { page, pageSize, total } };
  }

  async function transition(principal, id, action, actor, setClause) {
    const view = await getVisible(principal, id);
    if (!canTransition(action, view.job.status, actor)) {
      if (!canTransition(action, allowedFromStatuses(action)[0], actor)) throw forbidden();
      throw conflict("invalid_job_transition", `Cannot ${action} an import whose job is ${view.job.status}`);
    }
    const from = allowedFromStatuses(action);
    const changed = await db.writeTx(async (transaction) => {
      if (action === "retry") {
        await sequelize.query(`DELETE FROM row_errors WHERE "importId" = :id`, { replacements: { id }, transaction });
        await sequelize.query(`DELETE FROM sales_records WHERE "importId" = :id`, { replacements: { id }, transaction });
      }
      const [, changes] = await sequelize.query(
        `UPDATE jobs SET ${setClause}, "updatedAt" = :updatedAt
         WHERE "importId" = :id AND "status" IN (${from.map((_, index) => `:from${index}`).join(",")})`,
        {
          replacements: { id, updatedAt: new Date(), now: Date.now(), ...Object.fromEntries(from.map((status, index) => [`from${index}`, status])) },
          transaction,
          type: QueryTypes.UPDATE,
        },
      );
      return changes === 1;
    });
    if (!changed) throw conflict("invalid_job_transition", `The job changed state; ${action} was not applied`);
    return findView(id);
  }

  const cancel = (principal, id) => transition(principal, id, "cancel",
    principal.role === "admin" ? "admin" : "owner",
    `"status" = 'cancelled', "finishedAt" = :now`);

  const retry = (principal, id) => {
    if (principal.role !== "admin") throw forbidden();
    return transition(principal, id, "retry", "admin",
      `"status" = 'queued', "attempts" = 0, "processedRows" = 0, "validRows" = 0, "invalidRows" = 0,
       "totalRows" = NULL, "outcomeCode" = NULL, "errorCode" = NULL, "errorMessage" = NULL, "finishedAt" = NULL,
       "startedAt" = NULL, "leaseOwner" = NULL, "leaseExpiresAt" = NULL`);
  };

  async function storedFileExists(id) {
    const row = await db.Import.findByPk(id, { attributes: ["storagePath"] });
    if (!row) return false;
    return stat(row.storagePath).then(() => true, () => false);
  }

  return { upload, getVisible, list, listErrors, cancel, retry, storedFileExists };
}
