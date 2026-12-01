import type Redis from "ioredis";
import { untilAborted } from "../llm/abort";

export interface Guardrails {
  input(text: string, userId?: string): boolean | Promise<boolean>;
  output(delta: string, emitted: string, userId?: string): boolean | Promise<boolean>;
}

export const guardrails: Guardrails = {
  input: (text) => !text.includes("\0"),
  output: (delta) => !delta.includes("\0"),
};

export function createWechatGuardrails({ appId, appSecret, redis, fallback, request = fetch, timeoutMs = 1500,
  resolveOpenId = (userId: string) => userId }: {
  appId: string; appSecret: string; redis: Redis; fallback: Guardrails; request?: typeof fetch; timeoutMs?: number;
  resolveOpenId?(userId: string): string | Promise<string>;
}): Guardrails {
  const key = "wechat:access-token:" + appId;
  async function post(path: string, body: object, signal: AbortSignal) {
    const response = await request("https://api.weixin.qq.com/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal, redirect: "error",
    });
    if (!response.ok) throw new Error("WeChat HTTP error");
    return response.json();
  }

  async function check(text: string, userId?: string) {
    if (!userId) return true;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return await untilAborted((async () => {
        const openid = await resolveOpenId(userId);
        let token = await redis.get(key);
        const chars = Array.from(text);
        for (let offset = 0; offset < chars.length; offset += 2400) {
          const content = chars.slice(offset, offset + 2500).join("");
          for (let attempt = 0; attempt < 2; attempt++) {
            if (!token) {
              const data = await post("cgi-bin/stable_token", { grant_type: "client_credential", appid: appId, secret: appSecret }, signal);
              if (typeof data.access_token !== "string" || !data.access_token) throw new Error("WeChat token unavailable");
              token = data.access_token as string;
              await redis.set(key, token, "EX", Math.max(1, Math.floor(data.expires_in) - 120));
            }
            const result = await post("wxa/msg_sec_check?access_token=" + encodeURIComponent(token),
              { version: 2, scene: 2, openid, content }, signal);
            if (result.errcode === 87014) return false;
            if (!attempt && [40001, 40014, 42001].includes(result.errcode)) {
              await redis.eval("if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end", 1, key, token);
              token = null;
              continue;
            }
            if (result.errcode !== 0 || !result.result?.suggest) throw new Error("WeChat check unavailable");
            if (result.result.suggest !== "pass") return false;
            break;
          }
          if (offset + 2500 >= chars.length) break;
        }
        return true;
      })(), signal);
    } catch {
      console.warn("wechat_check_unavailable");
      return true; // The configured fallback has already checked this input or delta.
    }
  }
  return {
    input: async (text, id) => await fallback.input(text, id) && check(text, id),
    output: async (delta, emitted, id) => await fallback.output(delta, emitted, id) && check(emitted.slice(-100) + delta, id),
  };
}
