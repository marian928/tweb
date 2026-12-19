export const REPORTING_INDEXES = Object.freeze([
  {
    name: "sales_records_owner_date",
    purpose: "records keyset pages for one owner, ordered by (saleDate, id)",
    sql: `CREATE INDEX IF NOT EXISTS sales_records_owner_date ON sales_records ("ownerId", "saleDate", "id")`,
  },
  {
    name: "sales_records_owner_region_date",
    purpose: "records filtered by region and date range",
    sql: `CREATE INDEX IF NOT EXISTS sales_records_owner_region_date ON sales_records ("ownerId", "region", "saleDate")`,
  },
  {
    name: "sales_records_owner_date_agg",
    purpose: "covering index: per-owner aggregates by month/region/category over a date range",
    sql: `CREATE INDEX IF NOT EXISTS sales_records_owner_date_agg ON sales_records
          ("ownerId", "saleDate", "importId", "region", "category", "quantity", "amountCents")`,
  },
  {
    name: "sales_records_owner_category_agg",
    purpose: "covering index: per-owner aggregates filtered by category",
    sql: `CREATE INDEX IF NOT EXISTS sales_records_owner_category_agg ON sales_records
          ("ownerId", "category", "saleDate", "importId", "region", "quantity", "amountCents")`,
  },
  {
    name: "sales_records_date_agg",
    purpose: "covering index: admin (all owners) pages and aggregates by date range",
    sql: `CREATE INDEX IF NOT EXISTS sales_records_date_agg ON sales_records
          ("saleDate", "id", "importId", "ownerId", "region", "category", "quantity", "amountCents")`,
  },
  {
    name: "jobs_status_lease",
    purpose: "worker claim query",
    sql: `CREATE INDEX IF NOT EXISTS jobs_status_lease ON jobs ("status", "leaseExpiresAt")`,
  },
  {
    name: "imports_owner_created",
    purpose: "import history list per owner",
    sql: `CREATE INDEX IF NOT EXISTS imports_owner_created ON imports ("ownerId", "createdAt")`,
  },
]);

export async function applyReportingIndexes(sequelize, indexes = REPORTING_INDEXES) {
  for (const index of indexes) await sequelize.query(index.sql);
  await sequelize.query("ANALYZE");
}

export async function dropReportingIndexes(sequelize, indexes = REPORTING_INDEXES) {
  for (const index of indexes) await sequelize.query(`DROP INDEX IF EXISTS ${index.name}`);
}
