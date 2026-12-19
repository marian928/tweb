import { Sequelize, DataTypes, Transaction } from "sequelize";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createMutex } from "../lib/mutex.js";
import { JobStatus } from "../domain/job-state.js";
import { applyReportingIndexes } from "./indexes.js";

const STATUSES = Object.values(JobStatus);

const ALLOWED_TRANSITIONS = [
  "queued>running",
  "running>completed",
  "running>failed",
  "queued>failed",
  "running>queued",
  "queued>cancelled",
  "failed>queued",
];

function defineModels(sequelize) {
  const User = sequelize.define("User", {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    email: { type: DataTypes.STRING(254), allowNull: false, unique: true },
    displayName: { type: DataTypes.STRING(80), allowNull: false },
    role: { type: DataTypes.STRING(16), allowNull: false, validate: { isIn: [["user", "admin"]] } },
    enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    passwordSalt: { type: DataTypes.STRING(64), allowNull: false },
    passwordHash: { type: DataTypes.STRING(128), allowNull: false },
    passwordParams: { type: DataTypes.STRING(120), allowNull: false },
  }, { tableName: "users", timestamps: true });

  const Token = sequelize.define("Token", {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    tokenHash: { type: DataTypes.STRING(64), allowNull: false, unique: true },
    expiresAt: { type: DataTypes.BIGINT, allowNull: false },
    revokedAt: { type: DataTypes.BIGINT, allowNull: true },
  }, { tableName: "tokens", timestamps: false });

  const Import = sequelize.define("Import", {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    fileName: { type: DataTypes.STRING(200), allowNull: false },
    contentHash: { type: DataTypes.STRING(64), allowNull: false },
    sizeBytes: { type: DataTypes.INTEGER, allowNull: false },
    estimatedRows: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    storagePath: { type: DataTypes.STRING(400), allowNull: false },
  }, {
    tableName: "imports",
    timestamps: true,
    indexes: [{ name: "imports_owner_content_unique", unique: true, fields: ["ownerId", "contentHash"] }],
  });

  const Job = sequelize.define("Job", {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: JobStatus.QUEUED, validate: { isIn: [STATUSES] } },
    attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    maxAttempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 3 },
    processedRows: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    validRows: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    invalidRows: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    totalRows: { type: DataTypes.INTEGER, allowNull: true },
    leaseOwner: { type: DataTypes.STRING(80), allowNull: true },
    leaseExpiresAt: { type: DataTypes.BIGINT, allowNull: true },
    startedAt: { type: DataTypes.BIGINT, allowNull: true },
    finishedAt: { type: DataTypes.BIGINT, allowNull: true },
    outcomeCode: { type: DataTypes.STRING(40), allowNull: true },
    errorCode: { type: DataTypes.STRING(40), allowNull: true },
    errorMessage: { type: DataTypes.STRING(400), allowNull: true },
  }, { tableName: "jobs", timestamps: true });

  const SalesRecord = sequelize.define("SalesRecord", {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    rowNumber: { type: DataTypes.INTEGER, allowNull: false },
    saleDate: { type: DataTypes.STRING(10), allowNull: false },
    region: { type: DataTypes.STRING(60), allowNull: false },
    category: { type: DataTypes.STRING(60), allowNull: false },
    product: { type: DataTypes.STRING(60), allowNull: false },
    quantity: { type: DataTypes.INTEGER, allowNull: false },
    unitPriceCents: { type: DataTypes.INTEGER, allowNull: false },
    amountCents: { type: DataTypes.INTEGER, allowNull: false },
  }, {
    tableName: "sales_records",
    timestamps: false,
    indexes: [{ name: "sales_records_import_row_unique", unique: true, fields: ["importId", "rowNumber"] }],
  });

  const RowError = sequelize.define("RowError", {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    rowNumber: { type: DataTypes.INTEGER, allowNull: false },
    field: { type: DataTypes.STRING(20), allowNull: false },
    message: { type: DataTypes.STRING(200), allowNull: false },
  }, {
    tableName: "row_errors",
    timestamps: false,
    indexes: [{ name: "row_errors_import_row_field_unique", unique: true, fields: ["importId", "rowNumber", "field"] }],
  });

  const required = (name) => ({ foreignKey: { name, allowNull: false }, onDelete: "CASCADE" });

  User.hasMany(Token, required("userId"));
  Token.belongsTo(User, required("userId"));
  User.hasMany(Import, { as: "imports", ...required("ownerId") });
  Import.belongsTo(User, { as: "owner", ...required("ownerId") });
  Import.hasOne(Job, { as: "job", foreignKey: { name: "importId", allowNull: false, unique: true }, onDelete: "CASCADE" });
  Job.belongsTo(Import, { as: "import", foreignKey: { name: "importId", allowNull: false, unique: true }, onDelete: "CASCADE" });
  Import.hasMany(SalesRecord, { as: "records", ...required("importId") });
  SalesRecord.belongsTo(Import, required("importId"));
  User.hasMany(SalesRecord, required("ownerId"));
  SalesRecord.belongsTo(User, required("ownerId"));
  Import.hasMany(RowError, { as: "rowErrors", ...required("importId") });
  RowError.belongsTo(Import, required("importId"));

  return { User, Token, Import, Job, SalesRecord, RowError };
}

async function applyIntegrityTriggers(sequelize) {
  const statusList = STATUSES.map((status) => `'${status}'`).join(",");
  const transitionList = ALLOWED_TRANSITIONS.map((pair) => `'${pair}'`).join(",");
  const statements = [
    `CREATE TRIGGER IF NOT EXISTS jobs_status_insert_check BEFORE INSERT ON jobs
       WHEN NEW.status NOT IN (${statusList})
       BEGIN SELECT RAISE(ABORT, 'invalid_job_status'); END`,
    `CREATE TRIGGER IF NOT EXISTS jobs_status_update_check BEFORE UPDATE OF status ON jobs
       BEGIN
         SELECT RAISE(ABORT, 'invalid_job_transition')
           WHERE OLD.status <> NEW.status AND (OLD.status || '>' || NEW.status) NOT IN (${transitionList});
         SELECT RAISE(ABORT, 'completed_job_counts_mismatch')
           WHERE NEW.status = 'completed' AND (NEW.totalRows IS NULL OR NEW.processedRows <> NEW.totalRows
             OR NEW.validRows + NEW.invalidRows <> NEW.totalRows);
       END`,
    `CREATE TRIGGER IF NOT EXISTS sales_records_positive_values BEFORE INSERT ON sales_records
       WHEN NEW.quantity <= 0 OR NEW.unitPriceCents <= 0 OR NEW.amountCents <> NEW.quantity * NEW.unitPriceCents
       BEGIN SELECT RAISE(ABORT, 'invalid_sales_record'); END`,
  ];
  for (const statement of statements) await sequelize.query(statement);
}

export async function createDatabase({ storage = ":memory:", reportingIndexes = true, logging = false } = {}) {
  if (storage !== ":memory:") await mkdir(dirname(storage), { recursive: true });

  const sequelize = new Sequelize({
    dialect: "sqlite",
    storage,
    logging,
    retry: { match: [/SQLITE_BUSY/], max: 10 },
  });

  const models = defineModels(sequelize);

  try {
    if (storage !== ":memory:") await sequelize.query("PRAGMA journal_mode = WAL");
    await sequelize.sync();
    await applyIntegrityTriggers(sequelize);
    if (reportingIndexes) await applyReportingIndexes(sequelize);
  } catch (error) {
    await sequelize.close();
    throw error;
  }

  const runExclusive = createMutex();
  const writeTx = (work) => runExclusive(() =>
    sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }, work));

  return { sequelize, ...models, writeTx, close: () => sequelize.close() };
}
