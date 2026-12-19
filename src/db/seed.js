import { hashPassword } from "../lib/security.js";

export const SEED_USERS = Object.freeze([
  { email: "admin@example.test", displayName: "Admin", role: "admin" },
  { email: "ana@example.test", displayName: "Ana", role: "user" },
  { email: "ben@example.test", displayName: "Ben", role: "user" },
]);

export async function seedUsers(db, { password, cost } = {}) {
  if ((await db.User.count()) > 0) return { created: 0 };
  const secret = password ?? process.env.SEED_PASSWORD;
  if (!secret) throw new Error("SEED_PASSWORD must be set to seed the demo users");
  const rows = [];
  for (const user of SEED_USERS) rows.push({ ...user, ...(await hashPassword(secret, cost)) });
  await db.writeTx((transaction) => db.User.bulkCreate(rows, { transaction }));
  return { created: rows.length };
}
