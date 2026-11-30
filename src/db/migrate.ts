import { migrate } from "drizzle-orm/postgres-js/migrator";
import { readDatabaseUrl } from "../config/env";
import { connectDatabase } from "./index";

const { db, close } = connectDatabase(readDatabaseUrl());
try {
  await migrate(db, { migrationsFolder: new URL("../../drizzle", import.meta.url).pathname });
} finally {
  await close();
}
