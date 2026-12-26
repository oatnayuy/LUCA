import { expect, spyOn, test } from "bun:test";
import { runDemo } from "../../scripts/demo";
import { IncompleteTaskError } from "../skills/completion";

test("the offline demo runs with an empty environment and prints a reproducible plain transcript", async () => {
  const cli = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/demo.ts"], {
    env: {}, stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  expect(cli.stderr.toString()).toBe("");
  expect(cli.exitCode).toBe(0);
  const lines: string[] = [];
  const request = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline demo attempted HTTP"));
  try {
    await runDemo(line => lines.push(line));
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
  const text = cli.stdout.toString();
  expect(text).toBe(lines.join("\n") + "\n");
  expect(text).not.toContain("\x1b");
  expect(text).toContain("Scripted model and client");
  expect(text).toMatch(/Main +Mina Chen\.\nSide +Mina Chen\.\nOther +I couldn't verify/);
  expect(text).toMatch(/pending.*Disconnected.*count_text verified.*Reconnect/s);
  expect(lines.filter(line => line.startsWith("Inbox"))).toEqual([
    "Inbox    #1  Publication precedes approval by one hour. (2 lines)",
  ]);
  expect(lines.at(-1)).toContain("Acknowledged #1  /  0 unread");
});

test("the worker rejects a scripted line count that would override its tool receipt", async () => {
  const lines: string[] = [];
  const forged = JSON.stringify({ finding: "Publication precedes approval by one hour.", lines: 9 });
  await expect(runDemo(line => lines.push(line), forged)).rejects.toBeInstanceOf(IncompleteTaskError);
  expect(lines.some(line => line.includes("completed") || line.startsWith("Inbox"))).toBeFalse();
});
