import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

export function connectDatabase(url: string) {
  const client = postgres(url, { connect_timeout: 5 });
  return { db: drizzle(client), close: () => client.end({ timeout: 5 }) };
}

export type Database = ReturnType<typeof connectDatabase>["db"];
