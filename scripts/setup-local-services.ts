import { randomBytes } from "node:crypto";
import { chmod, rename, writeFile } from "node:fs/promises";
import { sign } from "hono/jwt";

const envPath = ".env";
const servicesPath = ".env.services";
if (!await Bun.file(envPath).exists() || !(process.env.ARK_API_KEY || process.env.API_KEY)) {
  throw new Error("Create .env from .env.example and set ARK_API_KEY (or API_KEY) before setup");
}
if (await Bun.file(servicesPath).exists()) {
  throw new Error(".env.services already exists. Reuse it with Docker Compose");
}

const secret = () => randomBytes(32).toString("hex");
const services = Object.fromEntries([
  "HONCHO_DB_PASSWORD", "HONCHO_JWT_SECRET", "SERVICES_REDIS_PASSWORD", "LANGFUSE_DB_PASSWORD",
  "LANGFUSE_SALT", "LANGFUSE_ENCRYPTION_KEY", "LANGFUSE_NEXTAUTH_SECRET",
  "CLICKHOUSE_PASSWORD", "MINIO_PASSWORD", "LANGFUSE_LOCAL_PASSWORD",
].map((name) => [name, secret()]));
services.LANGFUSE_LOCAL_EMAIL = "lucabot-local@example.test";

const workspaceId = process.env.HONCHO_WORKSPACE_ID || "lucabot";
const settings = {
  AUTH_SECRET: (process.env.AUTH_SECRET?.length ?? 0) >= 32 ? process.env.AUTH_SECRET! : secret(),
  LLM_PRIMARY_MODEL: process.env.LLM_PRIMARY_MODEL?.startsWith("ark:")
    ? process.env.LLM_PRIMARY_MODEL : "ark:deepseek-v4-1-flash-261017",
  LLM_FALLBACK_MODEL: process.env.LLM_FALLBACK_MODEL?.startsWith("ark:")
    ? process.env.LLM_FALLBACK_MODEL : "ark:doubao-seed-2-1-pro-260915",
  HONCHO_WORKSPACE_ID: workspaceId,
  HONCHO_BASE_URL: "http://127.0.0.1:18000",
  HONCHO_API_KEY: await sign({ w: workspaceId, t: new Date().toISOString() }, services.HONCHO_JWT_SECRET, "HS256"),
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
