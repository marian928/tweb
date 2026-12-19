import test from "node:test";
import assert from "node:assert/strict";
import { auth, getJson, login, PASSWORD, setup } from "../helpers.js";

const post = (url, path, body, headers = {}) => fetch(`${url}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

test("login issues a bearer token and denies bad credentials uniformly", async (t) => {
  const { url, db } = await setup(t);
  const ok = await post(url, "/api/auth/login", { email: " ANA@example.test ", password: PASSWORD });
  assert.equal(ok.status, 201);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("set-cookie"), null);
  const body = (await ok.json()).data;
  assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(body.user).sort(), ["displayName", "email", "id", "role"]);
  const stored = await db.Token.findOne({ raw: true });
  assert.notEqual(stored.tokenHash, body.token);

  const wrongPassword = await post(url, "/api/auth/login", { email: "ana@example.test", password: "nope" });
  const unknownUser = await post(url, "/api/auth/login", { email: "ghost@example.test", password: "nope" });
  assert.equal(wrongPassword.status, 401);
  assert.deepEqual(await wrongPassword.json(), await unknownUser.json());

  assert.equal((await post(url, "/api/auth/login", {})).status, 400);
  const malformed = await post(url, "/api/auth/login", "{");
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, "invalid_json");
});

test("every protected request needs a valid, unrevoked, unexpired token of an enabled user", async (t) => {
  const { url, db, users, advance } = await setup(t);
  const token = await login(url, "ana");

  const missing = await fetch(`${url}/api/auth/me`);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("www-authenticate"), "Bearer");
  assert.equal((await fetch(`${url}/api/auth/me`, { headers: { Authorization: `Basic ${token}` } })).status, 401);
  assert.equal((await fetch(`${url}/api/auth/me`, { headers: { Cookie: `token=${token}` } })).status, 401);

  const me = await getJson(url, "/api/auth/me", token);
  assert.equal(me.status, 200);
  assert.equal(me.body.data.role, "user");

  await db.User.update({ enabled: false }, { where: { id: users.ana.id } });
  assert.equal((await getJson(url, "/api/auth/me", token)).status, 401);
  await db.User.update({ enabled: true }, { where: { id: users.ana.id } });

  const second = await login(url, "ana");
  assert.equal((await fetch(`${url}/api/auth/logout`, { method: "POST", headers: auth(token) })).status, 204);
  assert.equal((await getJson(url, "/api/auth/me", token)).status, 401);
  assert.equal((await getJson(url, "/api/auth/me", second)).status, 200);

  advance(60 * 60 * 1000);
  assert.equal((await getJson(url, "/api/auth/me", second)).status, 401);
});

test("privileged admin endpoints are forbidden to ordinary users", async (t) => {
  const { url } = await setup(t);
  const user = await login(url, "ana");
  const admin = await login(url, "admin");
  const denied = await getJson(url, "/api/admin/users", user);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, "forbidden");
  const allowed = await getJson(url, "/api/admin/users", admin);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.data.length, 3);
  assert.equal(JSON.stringify(allowed.body).includes("password"), false);
});

test("unknown routes and ids return consistent JSON errors", async (t) => {
  const { url } = await setup(t);
  const token = await login(url, "ana");
  assert.equal((await getJson(url, "/api/nope", token)).body.error.code, "route_not_found");
  assert.equal((await getJson(url, "/api/imports/abc", token)).body.error.code, "invalid_id");
  assert.equal((await getJson(url, "/api/imports/999", token)).status, 404);
  assert.equal((await fetch(`${url}/health`)).status, 200);
});
