import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/database.js";
import { seedUsers } from "../src/db/seed.js";

const config = loadConfig();
const db = await createDatabase({ storage: config.storage });
try {
  const { created } = await seedUsers(db);
  console.log(created > 0 ? `Seeded ${created} demo users into ${config.storage}` : "Users already exist; nothing seeded");
} finally {
  await db.close();
}
