import { randomBytes } from "node:crypto";
import { chmod, rename, writeFile } from "node:fs/promises";

const envPath = ".env";
const servicesPath = ".env.services";
if (!await Bun.file(envPath).exists()) {
  throw new Error("Create .env from .env.example before setup");
}
const primary = process.env.LLM_PRIMARY_MODEL || "openai:gpt-5.4-mini";
const fallback = process.env.LLM_FALLBACK_MODEL ||
  (primary.startsWith("ark:") ? "ark:doubao-seed-2-1-pro-260915" : "openai:gpt-5.4");
for (const spec of [primary, fallback]) {
  if (spec.startsWith("openai:") && !process.env.OPENAI_API_KEY?.trim()) throw new Error("Set OPENAI_API_KEY in .env");
  if (spec.startsWith("ark:") && !(process.env.ARK_API_KEY || process.env.API_KEY)) throw new Error("Set ARK_API_KEY in .env");
}
if (await Bun.file(servicesPath).exists()) {
  throw new Error(".env.services already exists. Reuse it with Docker Compose");
}

const secret = () => randomBytes(32).toString("hex");
const services = Object.fromEntries([
  "SERVICES_REDIS_PASSWORD", "LANGFUSE_DB_PASSWORD",
  "LANGFUSE_SALT", "LANGFUSE_ENCRYPTION_KEY", "LANGFUSE_NEXTAUTH_SECRET",
  "CLICKHOUSE_PASSWORD", "MINIO_PASSWORD", "LANGFUSE_LOCAL_PASSWORD",
].map((name) => [name, secret()]));
services.LANGFUSE_LOCAL_EMAIL = "luca-local@example.test";

const settings = {
  AUTH_SECRET: (process.env.AUTH_SECRET?.length ?? 0) >= 32 ? process.env.AUTH_SECRET! : secret(),
  LLM_PRIMARY_MODEL: primary,
  LLM_FALLBACK_MODEL: fallback,
  HINDSIGHT_BASE_URL: process.env.HINDSIGHT_BASE_URL || "http://127.0.0.1:18888",
  LANGFUSE_BASE_URL: "http://127.0.0.1:13000",
  LANGFUSE_PUBLIC_KEY: "pk-lf-" + secret(),
  LANGFUSE_SECRET_KEY: "sk-lf-" + secret(),
};

let dotenv = await Bun.file(envPath).text();
for (const [name, value] of Object.entries(settings)) {
  const pattern = new RegExp(`^(?:export )?${name}=.*$`, "m");
  dotenv = pattern.test(dotenv) ? dotenv.replace(pattern, () => `${name}=${value}`)
    : `${dotenv.trimEnd()}\n${name}=${value}\n`;
}
await writeFile(servicesPath, Object.entries(services).map(([name, value]) => `${name}=${value}\n`).join(""), {
  flag: "wx", mode: 0o600,
});
const temporary = `${envPath}.setup-${process.pid}`;
await writeFile(temporary, dotenv, { flag: "wx", mode: 0o600 });
await rename(temporary, envPath);
await chmod(envPath, 0o600);
console.log("Local credentials prepared. Langfuse UI login is stored in .env.services.");
