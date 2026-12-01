# LUCABot

Bun 1.4+、Hono 和 AI SDK v7 驱动的会话运行时。一个用户拥有一个 main 会话，以及按 `scopeId` 隔离的多个 side 会话。Gateway 按会话执行防抖、抢占和流式回放。Worker 独立消费 BullMQ 任务。

## 本地启动

```sh
brew install bun
bun install --frozen-lockfile
docker compose up -d --wait
DATABASE_URL=postgres://lucabot:lucabot@127.0.0.1:15491/lucabot bun run db:migrate
cp .env.example .env
```

在 `.env` 填入方舟 `ARK_API_KEY`，也可沿用 `API_KEY`。首次本地部署时生成 Honcho 工作区 JWT、Langfuse 项目和登录凭据，再启动服务。

```sh
bun scripts/setup-local-services.ts
docker compose --env-file .env --env-file .env.services -f compose.services.yml up -d --wait
```

Honcho 位于 `http://127.0.0.1:18000`，Langfuse 位于 `http://127.0.0.1:13000`。Langfuse 登录邮箱和密码保存在本机 `.env.services`。两个 Compose 项目使用独立的数据库卷。Honcho 默认用方舟 DeepSeek 派生记忆，向量适配器将其 OpenAI 批量协议转成方舟多模态向量请求，并使用 1024 维 pgvector。

模型前缀支持 `ark:`、`openai:`、`anthropic:` 和 `compatible:`。摘要模型默认使用备模型。方舟 Chat API 上报实际缓存读 token，Anthropic 配置使用 `cacheControl: { type: "ephemeral" }`。Langfuse 凭据在普通运行中可选。

分别启动网关和 Worker。

```sh
bun run start
bun run worker
```

## 调用接口

所有接口接收 `Authorization: Bearer <JWT>`。接入方使用 `AUTH_SECRET` 签发 HS256 JWT，包含 `sub`（用户 ID）、`aud: "lucabot"` 和 `exp`。本地可以签发一个短期令牌。

```sh
LUCABOT_TOKEN=$(bun -e 'import { sign } from "hono/jwt"; console.log(await sign({sub:"local-demo",aud:"lucabot",exp:Math.floor(Date.now()/1000)+600}, process.env.AUTH_SECRET!, "HS256"))')
curl -N http://127.0.0.1:3000/chat/stream \
  -H "Authorization: Bearer $LUCABOT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"scope":{"scopeType":"main"},"text":"派一个 mock_slow_research 任务，主题是城市步行"}'
```

| 接口 | 协议 |
| --- | --- |
| `POST /chat/stream` | 接收 `{scope, text}`。主线 scope 为 `{scopeType:"main"}`，side 为 `{scopeType:"side",scopeId:"room-a"}`。SSE 首帧 `ready` 提供 `sessionId` 和 `generationId`。 |
| `GET /chat/stream?generationId=…` | 同一用户用 `Last-Event-ID` 请求头或 `lastEventId` 参数接续。增量帧为 `delta`，结束帧为 `done`、`interrupted` 或 `failed`。Redis 保存 24 小时。 |
| `GET /events` | 持续接收登录用户的 `task` 事件。聊天流同时接收当前会话的任务事件。 |
| `GET /inbox` | 返回最早的 100 条待确认任务通知。 |
| `POST /inbox/ack` | 接收 `{taskIds:[…]}`，客户端展示后确认。以任务 ID 去重。 |
| `GET /tasks` | 返回当前用户最近 100 个任务的状态和摘要。 |

新输入连续 1.2 秒静默后合并发送。批次触发时抢占上一轮生成。Redis 租约控制同一会话的生成顺序。若网关进程退出，另一网关可以回收该批次并归档已缓冲的文本。主模型在单步产生首段文本或工具调用前报错或超时，网关切换备模型。已完成的工具步骤在下一次模型请求前提交到 PostgreSQL。抢占时，已发出的剩余文本以 `interrupted` 保存，可从 Redis 恢复。

## 运行时约定

- 时间和同会话任务账本随用户消息写入 PostgreSQL，时间以 UTC 分钟保存。压缩时以完整工具调用及结果为单位归档，并刷新冻结快照。
- Honcho 主线读取个人 Peer 的画像和表征。Side 通过专用 Peer 和会话白名单读取 L2，并在本地用枚举校验语气、详略和格式。每个 side 的历史写入独立 Peer，关闭该会话的推导。Honcho 启动快照限时 1.6 秒，读取失败时本压缩周期使用空快照。
- Worker 注册表自带默认五秒的 `mock_slow_research`，验收可传入 5 至 10 秒的 `durationSeconds`。新增处理器时为 payload 定义 Zod schema，通过 `context.step` 检查取消并使用派单时的参数。如果用户更改条件，主线先取消旧任务，再用完整新条件重新派单。任务处理器应遵守 AbortSignal，并用任务 ID 保护外部副作用的幂等性。
- Worker 每日 03:00 运行 `runDreamingCycle`。它重整最近 24 小时发过主线消息的用户画像，保留最新有效的脱敏结论；空闲超过 4 小时且估算 token 超过阈值一半的主线会话可提前压缩。提交时复查生成租约和待处理消息，聊天优先。
- 任务终态与信箱事件同事务提交。Redis Pub/Sub 唤醒在线客户端，轮询补偿丢失的通知。Worker 每分钟重新协调 PostgreSQL 中已登记的未终结任务。
- `src/gateway/guardrails.ts` 暴露输入和输出检查钩子。默认拒绝 NUL 字符。Langfuse 记录生成、用量、缓存命中量、网关与 Worker 状态及关联 ID。

## 通用扩展接口

- `recall_memory({query})` 和派单工具共用每轮两次的调用预算。Main 查询用户 Peer 的历史和结论。Side 只查询自己的 Honcho session，结果再次按 session ID 过滤。召回限时 3 秒，最多返回 2,000 个字符。`createHonchoMemory` 的第二个参数可注入受信的 `{schema, prompt}`，发布和读取 L2 使用同一份白名单。
- 在 Worker 注册表中给任务声明 payload schema，通过 `createLlmWorkerHandler({model, skillInstructions, tools})` 实现推理。最后一步留给摘要。当前演示类型 `llm_research_fixture` 接受 `{topic}`，通过本地工具得到引用码。内侧工具没有外侧聊天控制工具的权限。
- 通过 `createTriggerQueue(redis, prefix).emitTriggerEvent({userId, triggerType, eventKey, payload, quietHours})` 发布内部事件。每个用户的 eventKey 作为 BullMQ 的 Redis 作业幂等键，已完成和失败作业保留七天。免打扰窗口接受例如 `{start: "23:00", end: "08:00", timeZone: "Asia/Shanghai"}`，按当地时间左闭右开。Worker 启动时可注入 `isOptedOut`；分钟巡检插槽默认空，可注册接收 emit 函数的 Inspector。通过软 Gate 的任务沿用 Main 的任务表和信箱。默认冷却六小时，`LLM_GATE_MODEL` 可单独选择廉价模型。
- 配齐 `WECHAT_APP_ID` 和 `WECHAT_APP_SECRET` 后，网关会将聊天输入与待输出片段发往微信 v2 文本审核。默认用已认证的 JWT `sub` 作为该 App 的 OpenID。使用内部用户 ID 的部署可在装配适配器时注入 `resolveOpenId`。本地护栏先执行，微信判为违规或需要复核时阻止输出，接口超时或不可用时采用本地护栏结果。未启用适配器的部署仅运行本地护栏。

## 验收

```sh
bun run check
bun test
```

测试默认连接上述 Compose 实例。可以用 `TEST_DATABASE_URL` 和 `TEST_REDIS_URL` 指定独立的测试实例，并先迁移其数据库。测试使用真实 Bun HTTP、PostgreSQL、Redis 和 BullMQ，模型与 Honcho 服务采用本地测试替身。覆盖双网关防抖与抢占、断线补拉、异步派单与取消、任务超时、原子压缩与前缀稳定、Main / Side 隔离及模型降级。


真实服务验收单独执行。脚本和启动入口共用运行时装配，使用真实方舟、Honcho、Langfuse 与独立的 Redis 测试命名空间。输入均为合成数据。可以按编号重跑场景，也可单跑主备降级。

```sh
bun run smoke:real
bun run smoke:real 2 5
bun run smoke:real fallback
bun run smoke:real dreaming
bun run smoke:real recall proactive
```

验收日志提供生成、任务、Langfuse Trace ID 和 token 用量。测试会话和 Trace 会留在本地服务以供核验。已有的 `bun test` 独立运行，不使用方舟密钥或本地 Honcho、Langfuse。


任务通知统一由客户端调用 `POST /inbox/ack` 确认。客户端展示 SSE 的 task 事件、信箱通知，或从主线回复中展示 completed 任务结果后，使用任务 ID 确认。任务账本进入模型上下文时仍保留未确认状态，因为进入上下文无法证明回复已经送达并展示。确认操作幂等，且只更新当前用户的终态任务。
