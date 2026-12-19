import express from "express";
import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { ApiError, notFound, unsupportedMedia } from "../domain/errors.js";
import { JobStatus } from "../domain/job-state.js";
import { createAuth, requireRole } from "./auth.js";
import { field, parseId, parseQuery } from "./query.js";
import { createImportService, IMPORT_SORT_KEYS } from "../services/imports.js";
import {
  createReportService, GROUP_BY_VALUES, RECORD_SORT_VALUES, SUMMARY_SORT_VALUES,
} from "../services/reports.js";

const recordFilters = {
  region: field.text(60),
  category: field.text(60),
  dateFrom: field.date(),
  dateTo: field.date(),
  ownerId: field.int(1, 1e9),
};

export function createApp(db, {
  uploadsDir,
  maxUploadBytes = 50 * 1024 * 1024,
  tokenTtlMs = 60 * 60 * 1000,
  maxAttempts = 3,
  now = () => Date.now(),
  clientDir,
  logger = console,
} = {}) {
  const app = express();
  const auth = createAuth(db, { now, tokenTtlMs });
  const imports = createImportService(db, { uploadsDir, maxUploadBytes, maxAttempts });
  const reports = createReportService(db);

  app.disable("x-powered-by");
  app.use((_request, response, next) => {
    response.set("X-Content-Type-Options", "nosniff");
    response.set("Referrer-Policy", "no-referrer");
    next();
  });

  app.get("/health", (_request, response) => response.json({ data: { status: "ok" } }));

  const api = express.Router();
  api.use((_request, response, next) => { response.set("Cache-Control", "no-store"); next(); });

  api.post("/auth/login", express.json({ limit: "4kb" }), auth.login);
  api.use(auth.authenticate);
  api.get("/auth/me", (request, response) => response.json({ data: request.principal }));
  api.post("/auth/logout", auth.logout);

  api.post("/imports", async (request, response) => {
    if (!request.is("text/csv")) throw unsupportedMedia("Upload the file body with Content-Type: text/csv");
    const fileName = request.get("X-File-Name") ?? "upload.csv";
    const result = await imports.upload({ principal: request.principal, stream: request, fileName });
    if (result.duplicate) {
      return response.status(200).json({ data: result.view, meta: { duplicate: true } });
    }
    return response.status(202).location(`/api/imports/${result.view.id}`).json({ data: result.view, meta: { duplicate: false } });
  });

  api.get("/imports", async (request, response) => {
    const query = parseQuery(request.query, {
      status: field.enumOf(Object.values(JobStatus)),
      sort: field.enumOf(IMPORT_SORT_KEYS, "-createdAt"),
      page: field.int(1, 100000, 1),
      pageSize: field.int(1, 100, 20),
      ownerId: field.int(1, 1e9),
    });
    response.json(await imports.list(request.principal, query));
  });

  api.get("/imports/:importId", async (request, response) => {
    response.json({ data: await imports.getVisible(request.principal, parseId(request.params.importId, "Import")) });
  });

  api.get("/imports/:importId/errors", async (request, response) => {
    const query = parseQuery(request.query, { page: field.int(1, 100000, 1), pageSize: field.int(1, 200, 50) });
    response.json(await imports.listErrors(request.principal, parseId(request.params.importId, "Import"), query));
  });

  api.post("/imports/:importId/cancel", async (request, response) => {
    response.json({ data: await imports.cancel(request.principal, parseId(request.params.importId, "Import")) });
  });

  api.post("/imports/:importId/retry", requireRole("admin"), async (request, response) => {
    response.json({ data: await imports.retry(request.principal, parseId(request.params.importId, "Import")) });
  });

  api.get("/records", async (request, response) => {
    const query = parseQuery(request.query, {
      ...recordFilters,
      sort: field.enumOf(RECORD_SORT_VALUES, "saleDate"),
      limit: field.int(1, 200, 50),
      cursor: field.text(200),
    });
    response.json(await reports.listRecords(request.principal, query));
  });

  const summarySchema = {
    ...recordFilters,
    groupBy: field.enumOf(GROUP_BY_VALUES, "month"),
    sort: field.enumOf(SUMMARY_SORT_VALUES, "key"),
    page: field.int(1, 100000, 1),
    pageSize: field.int(1, 200, 50),
  };

  api.get("/reports/summary", async (request, response) => {
    response.json(await reports.summary(request.principal, parseQuery(request.query, summarySchema)));
  });

  api.get("/reports/summary.csv", async (request, response) => {
    const query = parseQuery(request.query, summarySchema);
    const csv = await reports.summaryCsv(request.principal, query);
    response.set("Content-Type", "text/csv; charset=utf-8");
    response.set("Content-Disposition", `attachment; filename="summary-by-${query.groupBy}.csv"`);
    response.send(csv);
  });

  api.get("/admin/users", requireRole("admin"), async (_request, response) => {
    const users = await db.User.findAll({ attributes: ["id", "email", "displayName", "role", "enabled"], order: [["id", "ASC"]], raw: true });
    response.json({ data: users.map((user) => ({ ...user, enabled: Boolean(user.enabled) })) });
  });

  api.use((_request, _response, next) => next(notFound("route")));

  app.use("/api", api);

  if (clientDir && existsSync(resolve(clientDir, "index.html"))) {
    const directory = resolve(clientDir);
    app.use(express.static(directory, { index: false }));
    app.use((request, response, next) => {
      if (!["GET", "HEAD"].includes(request.method) || extname(request.path) !== "" || !request.accepts("html")) return next();
      response.sendFile("index.html", { root: directory }, (error) => { if (error) next(error); });
    });
  }

  app.use((_request, _response, next) => next(notFound("route")));

  app.use((error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error instanceof ApiError) {
      const body = { error: { code: error.code, message: error.message } };
      if (error.details !== undefined) body.error.details = error.details;
      return response.status(error.status).json(body);
    }
    if (error?.type === "entity.parse.failed") {
      return response.status(400).json({ error: { code: "invalid_json", message: "Malformed JSON body" } });
    }
    if (error?.type === "entity.too.large") {
      return response.status(413).json({ error: { code: "payload_too_large", message: "Request body too large" } });
    }
    logger.error?.(`[http] ${error?.name ?? "Error"}: ${error?.message ?? error}`);
    return response.status(500).json({ error: { code: "internal_error", message: "Internal server error" } });
  });

  return app;
}
