import { QueryTypes } from "sequelize";
import { badRequest, forbidden } from "../domain/errors.js";

const GROUP_KEYS = Object.freeze({
  region: `r."region"`,
  category: `r."category"`,
  month: `substr(r."saleDate", 1, 7)`,
});
export const GROUP_BY_VALUES = Object.freeze(Object.keys(GROUP_KEYS));

const SUMMARY_SORTS = Object.freeze({
  key: `"key" ASC`,
  "-key": `"key" DESC`,
  revenue: `"revenueCents" ASC, "key" ASC`,
  "-revenue": `"revenueCents" DESC, "key" ASC`,
  rows: `"rows" ASC, "key" ASC`,
  "-rows": `"rows" DESC, "key" ASC`,
});
export const SUMMARY_SORT_VALUES = Object.freeze(Object.keys(SUMMARY_SORTS));
export const RECORD_SORT_VALUES = Object.freeze(["saleDate", "-saleDate"]);

export function encodeCursor(record) {
  return Buffer.from(JSON.stringify({ d: record.saleDate, i: record.id })).toString("base64url");
}

export function decodeCursor(cursor) {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof value?.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.d) || !Number.isSafeInteger(value.i) || value.i < 1) {
      throw new Error("shape");
    }
    return { saleDate: value.d, id: value.i };
  } catch {
    throw badRequest("invalid_cursor", "The cursor is not valid");
  }
}

function scope(principal, filters) {
  const where = [];
  const replacements = {};
  if (principal.role !== "admin") {
    if (filters.ownerId !== undefined) throw forbidden();
    where.push(`r."ownerId" = :ownerId`);
    replacements.ownerId = principal.id;
  } else if (filters.ownerId !== undefined) {
    where.push(`r."ownerId" = :ownerId`);
    replacements.ownerId = filters.ownerId;
  }
  if (filters.region !== undefined) { where.push(`r."region" = :region`); replacements.region = filters.region; }
  if (filters.category !== undefined) { where.push(`r."category" = :category`); replacements.category = filters.category; }
  if (filters.dateFrom !== undefined) { where.push(`r."saleDate" >= :dateFrom`); replacements.dateFrom = filters.dateFrom; }
  if (filters.dateTo !== undefined) { where.push(`r."saleDate" <= :dateTo`); replacements.dateTo = filters.dateTo; }
  if (filters.dateFrom !== undefined && filters.dateTo !== undefined && filters.dateFrom > filters.dateTo) {
    throw badRequest("invalid_query", "dateFrom must not be after dateTo");
  }
  return { where, replacements };
}

const VISIBLE_JOIN = `JOIN jobs j ON j."importId" = r."importId" AND j."status" = 'completed'`;

export function buildRecordsQuery(principal, filters) {
  const { where, replacements } = scope(principal, filters);
  const descending = filters.sort === "-saleDate";
  if (filters.cursor !== undefined) {
    const cursor = decodeCursor(filters.cursor);
    const op = descending ? "<" : ">";
    where.push(`(r."saleDate" ${op} :cursorDate OR (r."saleDate" = :cursorDate AND r."id" ${op} :cursorId))`);
    replacements.cursorDate = cursor.saleDate;
    replacements.cursorId = cursor.id;
  }
  const direction = descending ? "DESC" : "ASC";
  const sql = `SELECT r."id", r."importId", r."ownerId", r."rowNumber", r."saleDate", r."region", r."category",
                      r."product", r."quantity", r."unitPriceCents", r."amountCents"
               FROM sales_records r ${VISIBLE_JOIN}
               ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
               ORDER BY r."saleDate" ${direction}, r."id" ${direction}
               LIMIT :limit`;
  return { sql, replacements: { ...replacements, limit: filters.limit + 1 } };
}

export function buildSummaryQuery(principal, filters, { paginate = true } = {}) {
  const { where, replacements } = scope(principal, filters);
  const key = GROUP_KEYS[filters.groupBy];
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const grouped = `SELECT ${key} AS "key", COUNT(*) AS "rows", SUM(r."quantity") AS "quantity", SUM(r."amountCents") AS "revenueCents"
                   FROM sales_records r ${VISIBLE_JOIN} ${whereSql} GROUP BY ${key}`;
  const sql = paginate
    ? `${grouped} ORDER BY ${SUMMARY_SORTS[filters.sort]} LIMIT :limit OFFSET :offset`
    : `${grouped} ORDER BY ${SUMMARY_SORTS[filters.sort]}`;
  const pageReplacements = paginate ? { limit: filters.pageSize, offset: (filters.page - 1) * filters.pageSize } : {};
  return {
    sql,
    countSql: `SELECT COUNT(*) AS "total" FROM (${grouped})`,
    replacements: { ...replacements, ...pageReplacements },
  };
}

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function createReportService(db) {
  const { sequelize } = db;

  async function listRecords(principal, filters) {
    const { sql, replacements } = buildRecordsQuery(principal, filters);
    const rows = await sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
    const hasMore = rows.length > filters.limit;
    const data = hasMore ? rows.slice(0, filters.limit) : rows;
    return {
      data,
      page: { limit: filters.limit, nextCursor: hasMore ? encodeCursor(data[data.length - 1]) : null },
    };
  }

  async function summary(principal, filters) {
    const { sql, countSql, replacements } = buildSummaryQuery(principal, filters);
    const [rows, [{ total }]] = await Promise.all([
      sequelize.query(sql, { replacements, type: QueryTypes.SELECT }),
      sequelize.query(countSql, { replacements, type: QueryTypes.SELECT }),
    ]);
    return {
      data: rows,
      page: { page: filters.page, pageSize: filters.pageSize, total },
      meta: { groupBy: filters.groupBy, currency: "EUR", amountsIn: "cents" },
    };
  }

  async function summaryCsv(principal, filters) {
    const { sql, replacements } = buildSummaryQuery(principal, filters, { paginate: false });
    const rows = await sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
    const lines = [[filters.groupBy, "rows", "quantity", "revenue"].join(",")];
    for (const row of rows) {
      lines.push([csvCell(row.key), row.rows, row.quantity, (row.revenueCents / 100).toFixed(2)].join(","));
    }
    return `${lines.join("\r\n")}\r\n`;
  }

  return { listRecords, summary, summaryCsv };
}
