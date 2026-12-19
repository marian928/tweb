import { badRequest, forbidden, unauthorized, ApiError } from "../domain/errors.js";
import { dummyPasswordRecord, newOpaqueToken, sha256Hex, verifyPassword } from "../lib/security.js";

const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/i;
const ROLES = Object.freeze(["user", "admin"]);

export const toPrincipal = (user) => Object.freeze({
  id: user.id,
  email: user.email,
  displayName: user.displayName,
  role: user.role,
});

export function createAuth(db, { now = () => Date.now(), tokenTtlMs }) {
  async function login(request, response) {
    const { email, password } = request.body ?? {};
    if (typeof email !== "string" || !email.trim() || email.length > 254 ||
        typeof password !== "string" || !password || password.length > 1024) {
      throw badRequest("invalid_login", "Email and password are required");
    }
    const user = await db.User.findOne({ where: { email: email.trim().toLowerCase() }, raw: true });
    const valid = await verifyPassword(password, user ?? dummyPasswordRecord);
    if (!user || !valid || !user.enabled) throw new ApiError(401, "invalid_credentials", "Invalid email or password");

    const token = newOpaqueToken();
    const expiresAt = now() + tokenTtlMs;
    await db.writeTx((transaction) => db.Token.create({ userId: user.id, tokenHash: sha256Hex(token), expiresAt }, { transaction }));
    response.status(201).json({ data: { token, tokenType: "Bearer", expiresAt: new Date(expiresAt).toISOString(), user: toPrincipal(user) } });
  }

  async function authenticate(request, response, next) {
    const match = BEARER.exec(request.get("Authorization") ?? "");
    if (!match) {
      response.set("WWW-Authenticate", "Bearer");
      throw unauthorized();
    }
    const token = await db.Token.findOne({ where: { tokenHash: sha256Hex(match[1]) }, raw: true });
    const usable = token && token.revokedAt === null && Number(token.expiresAt) > now();
    const user = usable ? await db.User.findByPk(token.userId, { raw: true }) : null;
    if (!user || !user.enabled) {
      response.set("WWW-Authenticate", "Bearer");
      throw unauthorized();
    }
    request.principal = toPrincipal(user);
    request.tokenId = token.id;
    next();
  }

  async function logout(request, response) {
    await db.writeTx((transaction) => db.Token.update({ revokedAt: now() }, { where: { id: request.tokenId }, transaction }));
    response.status(204).end();
  }

  return { login, authenticate, logout };
}

export function requireRole(...roles) {
  if (roles.length === 0 || !roles.every((role) => ROLES.includes(role))) throw new TypeError("requireRole needs known roles");
  return function checkRole(request, _response, next) {
    if (!request.principal) throw unauthorized();
    if (!roles.includes(request.principal.role)) throw forbidden();
    next();
  };
}
