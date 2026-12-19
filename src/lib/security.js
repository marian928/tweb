import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt);
const KEY_LENGTH = 32;

export const DEFAULT_SCRYPT_COST = Object.freeze({ N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export async function hashPassword(password, cost = DEFAULT_SCRYPT_COST) {
  const salt = randomBytes(16).toString("hex");
  const hash = await derive(password, salt, KEY_LENGTH, cost);
  return {
    passwordSalt: salt,
    passwordHash: hash.toString("hex"),
    passwordParams: JSON.stringify({ alg: "scrypt", N: cost.N, r: cost.r, p: cost.p }),
  };
}

export async function verifyPassword(password, record) {
  const params = JSON.parse(record.passwordParams);
  const cost = { N: params.N, r: params.r, p: params.p, maxmem: DEFAULT_SCRYPT_COST.maxmem };
  const actual = await derive(password, record.passwordSalt, KEY_LENGTH, cost);
  const expected = Buffer.from(record.passwordHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export const dummyPasswordRecord = Object.freeze({
  passwordSalt: "00000000000000000000000000000000",
  passwordHash: "0".repeat(64),
  passwordParams: JSON.stringify({ alg: "scrypt", N: DEFAULT_SCRYPT_COST.N, r: 8, p: 1 }),
});

export const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

export const newOpaqueToken = () => randomBytes(32).toString("base64url");
