import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { readDatabaseUrl } from "../config/env";
import { connectDatabase } from "./index";

const { db, close } = connectDatabase(readDatabaseUrl());
try {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
} finally {
  await close();
}
