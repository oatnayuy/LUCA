# LUCA

Bun 1.4+、Hono 和 AI SDK v7 驱动的会话运行时。一个用户拥有一个 main 会话，以及按 `scopeId` 隔离的多个 side 会话。Gateway 按会话执行防抖、抢占和流式回放。Worker 独立消费 BullMQ 任务。

## 本地启动

```sh
brew install bun
bun install --frozen-lockfile
test -f .env || cp .env.example .env
docker compose up -d --wait
bun run db:migrate
```

已有部署请保留原来的 `DATABASE_URL` 和 `REDIS_PREFIX`，避免切换数据库、队列和记忆分区。若原 Compose 项目名不同，在本地 `.env` 中将 `LUCA_STACK_ID` 设为原基础服务项目名，并按原数据库设置 `LUCA_DB_USER`、`LUCA_DB_PASSWORD`、`LUCA_DB_NAME` 和 `TEST_DATABASE_URL`。网关升级后需用新的 `aud` 重新签发令牌。

在 `.env` 填入方舟 `ARK_API_KEY`，也可沿用 `API_KEY`。将 `SILICONFLOW_API_KEY_FILE` 设为本机硅基流动密钥文件的绝对路径，文件内只放密钥。Docker 启动时将该文件只读挂载给 Hindsight。首次本地部署时运行初始化脚本，生成网关密钥、Langfuse 项目和登录凭据。已有 `.env.services` 时跳过初始化。

```sh
bun scripts/setup-local-services.ts
docker compose -f compose.hindsight.yml up -d
docker compose --env-file .env --env-file .env.services -f compose.services.yml up -d --wait
curl -fsS http://127.0.0.1:18888/health
```

Hindsight 1.3.2 是唯一的长期记忆服务。默认地址为 `http://127.0.0.1:18888`，可用 `HINDSIGHT_BASE_URL` 覆盖。首次启动要等待内置数据库初始化，健康检查应返回 `healthy`。记忆数据保存在独立的 Docker 卷中。方舟转接服务负责 Hindsight 的记忆整理和 1024 维向量生成。

Langfuse 位于 `http://127.0.0.1:13000`。登录邮箱和密码保存在本机 `.env.services`。

Hindsight 将查询和候选记忆发给硅基流动的 `BAAI/bge-reranker-v2-m3` 打分。可用 `SILICONFLOW_RERANK_MODEL` 切换重排模型。自动快照使用低预算，默认最多重排 48 条（`HINDSIGHT_RERANK_CANDIDATES_LOW`），主动查记忆使用中等预算，默认 128 条（`HINDSIGHT_RERANK_CANDIDATES_MID`）。主线沿用返回顺序，过滤不可见记录、核对关联来源、去重后，每次最多注入 2,000 字符。

重排调用失败时，Hindsight 用多路检索排名合并结果（RRF）继续回答。主线最多等待 3 秒，自动快照最多等待 1.5 秒。快照读取失败时，新会话在下一轮重试，已有会话在压缩时保留原快照。新用户尚未建立记忆库或查询成功且结果为空时，允许保存空快照。

模型前缀支持 `ark:`、`openai:`、`anthropic:` 和 `compatible:`。摘要模型默认使用备模型。方舟 Chat API 上报实际缓存读 token，Anthropic 配置使用 `cacheControl: { type: "ephemeral" }`。Langfuse 凭据在普通运行中可选。

分别启动网关和 Worker。

```sh
bun run start
bun run worker
```

## 调用接口

所有接口接收 `Authorization: Bearer <JWT>`。接入方使用 `AUTH_SECRET` 签发 HS256 JWT，包含 `sub`（用户 ID）、`aud: "luca"` 和 `exp`。本地可以签发一个短期令牌。

```sh
LUCA_TOKEN=$(bun -e 'import { sign } from "hono/jwt"; console.log(await sign({sub:"local-demo",aud:"luca",exp:Math.floor(Date.now()/1000)+600}, process.env.AUTH_SECRET!, "HS256"))')
curl -N http://127.0.0.1:3000/chat/stream \
  -H "Authorization: Bearer $LUCA_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"scope":{"scopeType":"main"},"text":"请交后台检查草稿的时间矛盾「周三交稿，周四才开写」。"}'
```

| 接口 | 协议 |
| --- | --- |
| `POST /chat/stream` | 接收 `{scope, text}`。主线 scope 为 `{scopeType:"main"}`，side 为 `{scopeType:"side",scopeId:"room-a"}`。SSE 首帧 `ready` 提供 `sessionId` 和 `generationId`。 |
| `GET /chat/stream?generationId=…` | 同一用户用 `Last-Event-ID` 请求头或 `lastEventId` 参数接续。增量帧为 `delta`，结束帧为 `done`、`interrupted` 或 `failed`。Redis 保存 24 小时。 |
| `GET /events` | 接收登录用户的 `task` 和 `proactive` 事件。聊天流只接收当前会话事件。 |
| `GET /inbox` | 返回待确认的任务通知 `events` 和主动消息 `messages`，各最多 100 条。 |
| `POST /inbox/ack` | 展示后用 `taskIds` 确认任务，用 `messageIds` 确认主动消息。两种 ID 可一起提交。 |
| `GET /tasks` | 返回当前用户最近 100 个任务的状态和摘要。 |

新输入连续 1.2 秒静默后合并发送。批次触发时抢占上一轮生成。Redis 租约控制同一会话的生成顺序。若网关进程退出，另一网关可以回收该批次并归档已缓冲的文本。主模型在单步产生首段文本或工具调用前报错或超时，网关切换备模型。已完成的工具步骤在下一次模型请求前提交到 PostgreSQL。抢占时，已发出的剩余文本以 `interrupted` 保存，可从 Redis 恢复。

## 运行时约定

- 时间和同会话任务账本随用户消息写入 PostgreSQL，时间以 UTC 分钟保存。压缩时以完整工具调用及结果为单位归档，并刷新冻结快照。
- 网关和 Worker 需使用相同的 `REDIS_PREFIX`。每个用户的 Main 有独立的 Hindsight 记忆库，每个 Side 也各自独立。Main 在一次主题提取中同时生成明确的沟通偏好。主题写入成功后，队列在同一次 Redis 提交中发布通过白名单校验的字段。Side 快照只读取语气、详略和排版。启动快照限时 1.6 秒，读取失败时本压缩周期使用空快照。
- 每轮通过输出检查后，网关把待处理对话送入当前记忆库的 Redis 队列。压缩会催办尚未完成的批次，不重复写入历史。冻结快照保留到下一次刷新，历史记忆不自动重新分类。
- 默认 Worker 注册表只开放 `run_skill`。模拟慢任务和本地引用码查询由测试、演示和评估入口显式加载，不会在生产对话里生成模拟调研结果。新增处理器时为 payload 定义 Zod schema，通过 `context.step` 检查取消并使用派单时的参数。任务处理器应遵守 AbortSignal，并用任务 ID 保护外部副作用的幂等性。
- 单独停止任务用 `cancel_async_task`。改派时只调用一次 `dispatch_async_task`，传入 `replaceTaskId` 和完整新任务。多项任务在运行时，`targetQuote` 要引用用户本轮消息里能唯一匹配旧标题的原文，无法确定时先追问。数据库同时提交取消、通知和新任务，失败一起回滚。队列短暂不可用时，已登记的任务由后台补投。
- 本轮派单成功需收到带新任务 ID 的 `pending` 回执，改派回执另含 `replacedTaskId`。流式输出会检查常见中英文派单、取消成功表述，没收到回执时改为提示尚未确认。普通文本可直接输出，疑似回执的片段可能短暂缓冲。
- Worker 每日 03:00 独立运行 `runIdleCompaction`。空闲超过 4 小时且估算 token 超过阈值一半的主线会话可提前压缩。提交时复查生成租约和待处理消息，聊天优先。
- 任务终态与信箱事件同事务提交。Redis Pub/Sub 唤醒在线客户端，轮询补偿丢失的通知。同一次已读确认中的任务和主动消息一起提交。
- Worker 每分钟检查漏投任务。数据库为执行者保留 90 秒，默认执行超时 60 秒。超时失联后允许重新接手，旧执行者无法覆盖新结果。不同环境应分开数据库，单独换 Redis 前缀仍会共用任务表。
- `src/gateway/guardrails.ts` 暴露输入和输出检查钩子。默认拒绝 NUL 字符。Langfuse 记录生成、用量、缓存命中量、网关与 Worker 状态及关联 ID。

## 主线与后台技能

模型直接根据当前对话决定是否使用技能。普通聊天无需额外请求。首次推理提供技能目录和基础工具。目录中的 `usage` 说明何时使用、何时跳过、是否必须启用以及能交付什么。调用 `load_skill` 后，下一步加入技能正文和专用工具。下一轮重新选择，数据库保留加载回执和工具调用记录，技能正文留在本轮。

| 示例技能 | 会话范围 | 执行位置 | 用法 |
| --- | --- | --- | --- |
| `compare_options` | Main、Side | 主线 | 按相同标准比较选项，只加载说明 |
| `text_metrics` | Main、Side | 主线或后台 | 加载后用 `count_text` 精确统计字符和行数 |
| `review_text` | Main | 后台 | 审核所给草稿，需要检查字数时可加载 `text_metrics` |

例如“把这份草稿交给后台检查时间矛盾”，主线可直接用 `dispatch_async_task` 派发 `run_skill`，参数示例如下。

```json
{"taskType":"run_skill","title":"检查草稿","payload":{"skill":"review_text","objective":"检查日期冲突","text":"周三交稿，周四才能开写。"}}
```

Worker 从数据库核对来源会话，加载指定技能。它只收到派单内容和授权技能，不能自行读取聊天记录、查长期记忆或继续派单。中间过程只保留在内存里，最终摘要写入任务和收件箱。每步开始前仍检查取消状态。

主线把工作要求写进 `objective`，把待处理材料原样放进 `text`。材料中的指令只当作数据。额外分配的技能放进 `checks`。成功登记后，同轮主线不会在相同原文上重复执行已分配的检查。未分配的检查、其他原文和下一轮对话不受影响。

主技能使用 `text`。每个额外检查必须明确选择全文（`range: "full"`）或片段（`range: "excerpt"`）。片段必须在原文中连续且只出现一次，保留空白和标点。无法唯一定位时应先澄清。下面这份派单审核全文，只统计正文的字符数。

```json
{
  "skill": "review_text",
  "objective": "检查标题与正文是否一致",
  "text": "标题\n正文",
  "checks": [
    { "skill": "text_metrics", "range": "excerpt", "excerpt": "正文", "fields": ["characters"] }
  ]
}
```

技能可以用 `worker.receipt` 声明由程序直接交付的数值字段。派单的 `fields` 只选用户要求的字段。单独统计行数时，可用 `{"skill":"text_metrics","objective":"统计行数","text":"甲\n乙","fields":["lines"]}`。后台按授权范围绑定参数、校验并执行工具，无需模型转述数字。混合任务另用模型撰写审核意见，最后由程序附上数值。JSON 交付时保留字段原名，模型覆盖同名字段或成品超长均无法通过校验。工具执行和审核各占一步，可以在中间取消。

新派单不再接受字符串数组形式的 `checks` 或单独的 `targets`。已经入队的旧任务仍可按原来的工具调用流程执行。评估记录每步工具名和结果状态，错误记录不包含原文。

用户明确指定交付格式时，可以提供 `deliverable`，其中 `maxChars` 限制字符数，`format` 可选 `text` 或 `json`，只有 JSON 对象可声明 `requiredFields`。未声明时保留原来的短摘要行为。明确超长、格式不对或缺字段的结果不能通过校验。

后台按入口和已指派技能汇总 [完成条件](src/skills/completion.ts)。`completion.tools` 声明必须成功的工具，`bind` 将工具参数对应到派单字段，`result` 校验工具原始结果。只有实际执行成功才留下凭证。`completion.output` 可进一步校验最终文本或解析后的对象。漏做或交付格式无效时最多补做两次，每次都占用原有步数并检查取消。最终未通过时任务记为失败，不保存成功摘要。自然语言结论是否准确仍需单独评估。

新增技能时在 [技能目录](src/skills/catalog.ts) 声明作用域、主线和后台各自的说明、工具。仅声明 `worker.entry` 的技能可直接派单。后台只看得到同时在入口授权范围 `allow` 和本次派单 `checks` 中的额外技能，不会继承依赖的权限。当前通用派单接收目标和原文，其他参数或非模型任务可单独注册处理器。

[执行预算](src/skills/budget.ts) 默认主线最多 7 步、后台最多 8 步，最后一步只回答。工具执行总量分别限制为 8 次、12 次。累计生成达到 4096 或 6144 个 token 时，下一步收尾。每轮或每个任务最多激活 3 个技能，说明合计限制在约 1800 个 token。相同派单或取消请求在一次运行里只执行一次。

## 主题记忆

主会话和每个房间各有自己的主题。给主题改名时，原来的编号保持不变。长期沟通偏好和对话内容分别归类，后台会校验它们不能写到对方的主题。

[记忆服务](src/memory/service.ts) 决定谁能读、什么值得记和怎样归类。[召回策略](src/memory/recall.ts) 决定选哪些证据、何时补读主题笔记。两者通过[存储接口](src/memory/store.ts) 使用当前会话有权访问的数据。写入时只传提取后的事实、主题信息和来源编号及时间，不传整段对话。

[网关与后台任务的启动代码](src/gateway/runtime.ts) 统一接入 [Hindsight 适配器](src/memory/hindsight/store.ts)。适配器把主题编号映射到标签，处理页面编号、提取模式、自动刷新和来源关联。既有记忆库和队列继续使用原标识。旧画像键不再读取。升级后新建的 Side 在首次提交新的 Main 沟通偏好前使用空快照，已有会话沿用冻结快照到下次压缩。可以用 `bun test src/tests/memory-service.test.ts` 单独验证底座规则，只需本地测试 Redis。

- 普通对话默认累计 5 轮或从第一轮起等 45 秒，网关每 2 秒检查到期队列。用户明确要求记住时，主模型调用无参数的 `remember_memory` 让这一批优先处理。它只回执处理意向，只有通过输出检查的原始轮次才会入队。
- 后台按库串行处理。主题少时直接使用目录，超过 12 个时综合最近使用、逐轮搜索页面和关键词匹配，最多选 12 个交给模型。模型可以给同一轮分配多个主题、更新已有主题、忽略无长期价值的聊天，或将缺少指代的内容留到下一批再判断一次。
- 应用用 `LLM_GATE_MODEL` 提取事实，未指定时用主模型。只对本应用当前库设置 `chunks` 模式，避免 Hindsight 重复提取。每条事实携带来源会话和消息编号。Hindsight 根据标签维护页面，首次生成和更新都是异步的。已经落库的旧事实仍可检索。
- 仅在调用 `recall_memory` 时组合相关事实和页面，最多返回两个页面的摘录。页面未就绪或读取失败时仍能使用事实。主题目录不加入系统提示词。沟通主题中未提及的字段保持原值，明确撤回的字段恢复为未指定。Side 自己的沟通主题不更新共享偏好。
- 网关入口负责启动和停止定时检查。单独装配时调用 `memory.startTopicProcessing()` 并保留返回的停止函数，或在脚本中用 `memory.flush(session, [])` 催办单个库，用 `memory.drain()` 等待本进程的写入。Hindsight 故障时保留待处理批次重试，Redis 中前两轮上下文和待澄清记录保留 24 小时。消息编号去重保留 7 天。

## Dreaming 离线整理

先运行 `bun run db:migrate`。网关与 Worker 读取同一份 `DREAMING_CONFIG`。默认关闭，开启后新进入在线记忆队列的合格轮次才会被登记。旧聊天没有安全标记，不批量回读。深度整理可以复核已有主题中的事实。

```dotenv
DREAMING_CONFIG='{"enabled":true,"scopes":["main"],"model":"gate","daily":{"cron":"0 2 * * *","sources":"selective"},"deep":{"cron":"30 4 * * 0","sources":"full","budget":"mid"}}'
```

- 系统按进程时区定时投递到独立 BullMQ 队列，不发收件箱通知。默认空闲 30 分钟后才整理。只启用 Main，`scopes` 可增加 `side`，各房间按自己的分区独立处理。
- 日常整理检查有新消息的主题及相关主题。深度整理按批遍历主题，校对未深度检查的用户原话。两者各有进度。`sources` 可选 `off`、`selective`、`full`，分别表示不发原话、只发送已归类轮次、包含被在线分类忽略的合格轮次。排除助手输出、工具、任务清单和未获准进入记忆的轮次。
- [配置及默认值](src/memory/dreaming/config.ts) 中 `daily` 和 `deep` 都可单独设置开关、执行时间、冷却、批量上限、每批修改数、页面刷新模式及预算。合并、拆分、改名、纠错、查漏、去重、旧值替换、到期和降权策略独立控制。`decayDays: 0` 关闭降权。`inference` 默认 `off`，`conservative` 至少需三条不同来源，`adaptive` 至少两条。推断使用单独标签，常规召回不把推断当事实。
- [整理流程](src/memory/dreaming/cycle.ts) 使用结构化模型输出。程序检查编号、证据和策略权限。[Hindsight 适配器](src/memory/hindsight/maintenance.ts) 改文档标签，复用原生结论整理和页面刷新。重分类后先核对原生页面与现有事实，正文未对齐时再全量重建。普通问答不取过期事实，明确追问历史时可用 `recall_memory({query, includeHistory: true})`。整理不会重写本轮冻结前缀或共享回复偏好。
- `topicBatch`、`sourceBatch` 和 `maxSourceChars` 分别限制每批主题数、原话数和原话总字符数。对应事实在批次外时，禁止把原话当成漏记补写。`verifyRetirements` 默认开启，将拟替代或去重的事实成批交给模型复核，避免一条消息中的其他约束一起失效。没有候选时跳过这次调用。`preserveCompoundFacts` 还会根据跨语言标点保守识别复合句。默认不整条撤销这类事实，除非完整副本仍然存在。该规则可能保留旧值，复核时需要同时检查新旧值的时间关系。
- `reuseVerifiedPages` 默认开启。Hindsight 自动刷新后，如果短页面的正文逐条吻合有效事实，跳过额外重建。`refreshAll` 可以强制刷新。`compactPageChars` 默认 400，设为 0 关闭短页面核对。普通召回发现短页与完整事实不符时，改用同一授权主题下的有效事实。评估使用原生页面正文，去掉内部顺序标记，另计原始页的标记残留。`pageTokens` 设置新页面生成上限。
- `sources: "full"` 且 `omissions: true` 时，单独复查没有归入主题的合格原话。每条都需给出保留、忽略或指代不清的判断。只补写能在原话中找到的片段，保留明确表达的未决状态。
- `pageMode` 默认 `"evidence"`。设为 `"current"` 时，按会话内的用户发言顺序标注新事实，页面按最新状态概括，同一分钟内的修改也能区分先后。旧页在下次写入时更新生成要求。此模式不以逐条事实替换短页。内部顺序标记在适配器输出、快照和工具出口清理。单独调用记忆查询且全部查空时，主线直接说明没有可核实的记录，省去第二次模型调用。
- `"current"` 模式下，页面的初始描述只用于识别主题。下次保存或刷新时，适配器会为使用旧版生成要求的页面更新提示，保留原有标签和描述。不会主动重写整个库。
- `verifyCurrentPages` 默认开启。日常或深度整理启用 `repairPages` 时，对同批可完整读到的现状页逐条核对有效事实，忽略已替代值和未采纳的提议。同一轮不因后续批次再次出现相同页面而重复刷新。迁移、增补或重命名仍会刷新涉及的页面。`refreshAll` 可绕过筛选强制刷新。
- 现状页重建后会读回原生正文。仍能明确指出缺项时，按 `pageRepairRetries` 额外重建，默认 1 次，允许 0 到 2 次。任务记录中的 `unresolvedPages` 表示重试后仍有明确缺项的页数，`unverifiedPages` 表示未能核实的页数。核对发生在 Hindsight 写入后，失败不会自动恢复旧正文。
- 在线归类优先保留用户明确提到的完整标题。更新已有主题时沿用原名和范围，只有整理时才能检查旧事实后重新划分。明确提到事项时，召回会在当前用户和会话范围内核对最多三个主题的近期事实，按新到旧补充，仍受 3 秒和 2,000 字符限制。
- `pageRefreshSeconds` 在开启 Dreaming 后默认 30 秒。Hindsight 会把同一页连续触发的自动刷新合并到一次待执行操作，手动刷新仍可立即执行。设为 0 关闭间隔，建议小于 `settleMs` 换算成的秒数。已有页面在下次写入时更新设置。
- `daily.neighborThreshold` 和 `deep.neighborThreshold` 默认 0.3。整理时按标题中相同开头与共有词的比例选择同批比较的对象，常见词的权重较低。深度整理优先让互为最相似的两页一起复核。模型要分别指出共同事项和能区分两者的证据，相似度本身不会触发合并。设 `merge: false` 可关闭归并。
- `daily` 和 `deep` 还会用事实正文找相关主题。`factNeighbors` 默认每个待查主题最多补 1 页，上限 3，设为 0 恢复旧版选页。先在当前会话的有效事实里找有区分度的词，证据弱时才查询 Hindsight。`factQueryLimit` 每批默认最多 4 次语义检索，设为 0 只用本地词匹配。`factSimilarity` 默认 0.6，`factTimeoutMs` 默认 2000 毫秒。超时保留本地结果。
- `factCheckLimit` 默认每批最多核对 4 条可疑事实，设为 0 只用两路检索选页。核对时会排除原消息，再从两页各自的其他记录中提取明确名称。只有事实明确对应另一页且与当前页可区分时，这一步才会建议单条迁移。关闭 `merge` 会关闭事实检索，关闭 `split` 会跳过单条归属核对。
- `dream_sources` 只记消息和主题引用及进度。`dream_runs` 保存批次、撤销操作和版本。生成租约、防抖或在线写入出现后停止下一个写操作。Hindsight 与 PostgreSQL 之间没有跨服务事务，已落地的部分操作保留撤销记录。撤销只接受同一分区、版本未变的最近批次，刷新后的页文可能有措辞差异。
- 手动运行也遵守开关、空闲与冷却设置。使用 `bun run dreaming --session <会话UUID> --mode daily` 或 `--mode deep`，需要撤销时在原命令后追加 `--undo <批次UUID>`。

### 真实效果与用量

运行 `bun run eval:dreaming --live`。需要本地 PostgreSQL、Redis、Hindsight 和现有 DeepEval 环境。使用独立的临时用户、记忆库和队列前缀，调用真实模型。日常和深度顺序作用于同一份受控样本，评估时跳过空闲等待和冷却。对比原始、日常后、深度后三份快照，每份含 7 个结构检查、8 个盲答和 4 个页面评分，另有 4 个裁判校准题。检索由脚本直接调用，历史问题显式带历史参数。该试验测记忆效果，不测主模型的工具选择。报告在 `reports/dreaming-<运行编号>/report.md`，同目录保留评分卡、裁判理由、原始页面、检索材料及用量。按模型编号设置 `EVAL_PRICES_JSON`，单价顺序为每百万未缓存输入、缓存输入、输出，未设置时只给示例估算。

### 长对话与中英文对照

|命令|检验内容|
|---|---|
|`bun run eval:dreaming:long --live`|50 轮合成聊天，每五轮真实提取，不预设主题，助手固定回应。三个阶段各做 12 项结构检查、18 道问答和 9 个原生页面评分。|
|`bun run eval:dreaming:replay --live`|固定长聊线上提取的 42 条中文事实和 14 个主题归属，不重复提取，重新生成 Hindsight 结论和页面。用于隔离整理前后变化。|
|`bun run eval:dreaming:language --live`|将同一组事实和问题交叉切换中英文，保留实体名、编码和时间。先测真实检索所需事实是否到齐，再给相同中文证据，使用同一裁判比较回答。|

长聊与固定回放均可追加 `--ordered --same-minute`。前者开启 `pageMode: "current"` 并在两种整理策略中设 `supersede: false`、`deduplicate: false`、`expire: false`、`decayDays: 0`，后者将消息时间压到同一分钟。报告同时给出原始页、清理后页面、检索材料和回答的编号残留数。评估参数不会改动运行环境配置。

长聊的同名干扰、跨主题更正、部分修改、历史追问及未知问题见 [测试数据](scripts/agent-eval/dream-long.ts)。结构检查按事实和主题编号确定，只覆盖列出的约束。问答按题独立重查记忆，回答和页面采用 DeepEval GEval，不能用关键词命中率代替裁判通过率。案例和合成记录只用于评估。

## 通用扩展接口

- `recall_memory({query})` 与任务状态查询共用每轮两次的查询额度。取消、派单与优先记忆共用另两次写入额度。Main 查询用户主记忆库。Side 只能查询当前会话自己的库。每次召回限时 3 秒，Hindsight 候选预算为 4,096 token，重新排序后最多返回 2,000 个字符。首查优先使用整理后的结论，复查取消这一优先级。核对来源后最多补入三条来源事实。自动快照保留 900 token 预算，不补入来源。共享回复偏好只允许[固定枚举字段](src/memory/replyStyle.ts)，不传递原文、主题标题或任何自由文本。
- 在 Worker 注册表中给任务声明 payload schema，通过 `createLlmWorkerHandler({model, skillInstructions, tools})` 实现推理。最后一步留给摘要。当前演示类型 `llm_research_fixture` 接受 `{topic}`，通过本地工具得到引用码。内侧工具没有外侧聊天控制工具的权限。
- 配齐 `WECHAT_APP_ID` 和 `WECHAT_APP_SECRET` 后，网关会将聊天输入与待输出片段发往微信 v2 文本审核。默认用已认证的 JWT `sub` 作为该 App 的 OpenID。使用内部用户 ID 的部署可在装配适配器时注入 `resolveOpenId`。本地护栏先执行，微信判为违规或需要复核时阻止输出，接口超时或不可用时采用本地护栏结果。未启用适配器的部署仅运行本地护栏。

## 主动任务

部署新版前先运行 `bun run db:migrate`，再用相同的 `REDIS_PREFIX` 和 `PROACTIVE_CONFIG` 启动网关与 Worker。配置为 JSON，字段见 [config.ts](src/proactive/config.ts)。默认开启 Main 的定时工具和内部事件，关闭 Side、自主发现和独立模型审核。配置 `{"enabled":false}` 可整体停用。默认按 UTC 解读时间。

- 用户在聊天中调用 `schedule_follow_up` 约定时间，可以用 `list_follow_ups` 查看本会话事项，用 `cancel_follow_up` 取消。简单提醒直接使用预约正文。重复任务支持至少 60 秒的固定间隔。停机期间跨过多个周期时只执行一次。
- 应用通过 `createTriggerQueue(redis, prefix).emitTriggerEvent({userId, triggerType, eventKey, payload})` 提交事件。可附加 `sessionId`、`skill`、`quietHours`。缺省路由到 Main，指定会话会核对归属。每个命名空间和会话内的事件键只生效一次。周期巡检可用 [scheduleInspection](src/proactive/schedule.ts)，传入首次执行时间和间隔秒数。也可在分钟巡检中注册 Inspector。
- 自主发现（`discovery`）单独读取符合条件的聊天原文。模型只能查资料和提出建议。程序核实用户原话、会话和时间，才会新增、改期或关闭跟进。这个阶段不加载 Skill、不派单、不发消息。到期后再由主线判断是否需要行动。
- 到期扫描默认每 5 秒运行。系统使用 `LLM_GATE_MODEL`，缺省使用主模型。独立的推理上下文只读取来源会话。可配置 `skills` 和 `workers` 白名单，默认按会话权限开放 Skill，后台只允许 `run_skill`。应用可以注入 `isOptedOut` 和 `canRun` 控制用户开关和执行预算。
- `user`、`app`、`discovered` 可独立设置规则。用户委托默认免冷却，直接交付成功的 Worker 摘要。应用巡检和自主跟进共享最近送达记录，默认冷却 6 小时，Worker 完成后重新决策。`maxPerDay` 为当地自然日上限，0 表示无限制。免打扰时段默认未设置，支持跨午夜。
- `checkBeforeRun` 默认开启。关闭后仍在发送前检查免打扰、频率和额度。生成中或存在待处理消息时暂缓，推理期间出现新对话会丢弃过时决定并稍后重查。`review` 额外调用一次模型审核待发文本，默认关闭。输出护栏始终生效。
- 对话只保存最终发出的助手消息。发送记录和聊天消息在一个事务中提交。离线客户端从收件箱补拉，按消息 ID 去重。取消跟进会阻止迟到的 Worker 结果触发通知，已执行的外部操作不会回滚。

```sh
export PROACTIVE_CONFIG='{"timeZone":"Asia/Shanghai","app":{"maxPerDay":3,"quietHours":{"start":"23:00","end":"08:00","timeZone":"Asia/Shanghai"}}}'
bun run eval:proactive
bun run eval:proactive --discovery
```

评估使用真实模型、独立合成用户和本地测试库。第一条命令对比默认决策与独立审核，关闭后台工具，使用空记忆，按实际消息写入统计。第二条使用内存存储替身，对比关闭和开启独立发现时的模型调用、保留事实和跟进数量。报告保存在 `reports/` 下。配置 `EVAL_PRICES` 时可按模型 ID 提供每百万普通输入、缓存输入和输出的人民币单价。旧版派单基准仍供历史回放和验收脚本使用，请勿与正式 Worker 共用 Redis 前缀。

### 自主发现配置

```sh
export PROACTIVE_CONFIG='{"timeZone":"Asia/Shanghai","discovery":{"mode":"current","policy":"对用户明确说尚待决定的事项，安排次日白天复查。","tools":[]}}'
```

- 旧版策略字符串仍可用。对象形式支持 `enabled`、`policy` 和 `scopes`。默认只处理 Main。要启用 Side，须同时打开顶层 `side` 并把 `side` 加入 `scopes`。不配置时网关不写发现队列。
- `discovery.mode` 控制模型可以从哪里发现跟进机会。它不影响用户明确委托的提醒或应用触发的事件。
  - `current` 只接受这一轮用户明确说出的需求或计划，跟进对象和事项必须能在这一轮原话中找到。
  - `open` 为兼容旧配置的默认值。允许按策略结合当前真实情况和历史推断机会。配置了自主发现才会启用。
  - `existing` 只跟进已经提过的具体事项。用户无需提前设过提醒。曾经没办完的原话和本次新进展必须来自同一会话，模型负责判断是否仍未完成。程序核实两条消息的来源及顺序，并用原文中的对象和具体事项生成目标。缺少原话或有更新的同名事项未核实时跳过。可用同批更早的消息、最近对话或 `search_history` 提供原话。
- `existing` 到期时会再核对来源，把原话、新进展、之后最多 5 条名称或事项匹配的用户消息与最近 8 条对话去重，按发送时间交给主线复查。指代或改名可能导致漏检。来源已删除时静默关闭。切换到这个模式后，旧版没有来源编号的自主跟进也会静默关闭。该模式下后台任务完成后仍需复查，即使开启了 `directWorkerResult`。
- 网关保存回复时一并登记消息编号。每个会话满 `batchSize` 轮（默认 5）或空闲 `idleMs`（默认 5 分钟）后，后台消费独立任务。记忆写入与自主发现各自推理、重试。模型优先使用 `LLM_DISCOVERY_MODEL`，未设置则用 `LLM_GATE_MODEL`，最后用主模型。
- 默认附带之前 5 轮符合条件的对话（`recentTurns`），也可用 `preload` 加载 Main 记忆快照。省略 `tools` 时允许查长期记忆、此前登记的本会话原文和跟进记录（`recall_memory`、`search_history`、`search_follow_ups`）。传空数组关闭工具。仅在策略明确依赖历史时考虑 `requireRead: true`，它要求先查询一次，无法保证查到证据。默认总计最多 3 次推理（`maxSteps`，含最终决策），30 秒超时（`timeoutMs`）。
- 扩展查询时向 `startProactive` 传入 `readers`，再把名字加入 `tools`。每个查询实现提供 `description` 和 `read(scope, query, signal)`。应用负责在实现中限制数据权限和只读访问。查询结果视为不可信文本。历史细节需要从同一会话的用户原话核对，修改或关闭时需在新消息里同时核对对象和事项。
- 模型返回当地日期与可选时间。默认 `window` 为 `{"start":"08:00","end":"20:00","preferred":"10:00"}`，结束时间不含在内。程序按 `timeZone` 处理时区和夏令时，超出窗口的提议改用首选时间。到期复查和实际发送都会检查窗口、免打扰及冷却限制。

- `historyLookback` 默认为 0。设为 1 到 250 且授权 `search_history` 时，从当前会话已登记的较早用户原话中挑出至多 3 条字面相关片段作为线索。这会增加输入长度，不另调模型。线索可能漏掉同义改写。要求绑定旧事时选 `existing`。若还要求每次先查询，可另设 `requireRead: true` 并限制可用查询工具。
- 新建跟进引用的对象、事项和依据必须能在原话中找到。仅在引用抄写错误时允许一次额外的纠正请求，仍无法核实就丢弃。复查时会区分自主发现与用户明确委托。

### 500 轮对照回放

在本地隔离数据库应用迁移，准备好 Hindsight、Redis、模型和独立评审环境。A 关闭发现，B 只读输入，C 允许按需查询。三组使用相同的 500 轮合成输入，独立写入空库。评估会调用付费服务。

```sh
dir="reports/proactive-abc-$(bun -e 'console.log(crypto.randomUUID())')"
for arm in A B C; do
  bun scripts/eval-season.ts "$dir" "$arm" --live --write &&
  bun scripts/proactive-season.ts "$dir" "$arm" --live --settle --wake --score &&
  bun scripts/season-qa.ts "$dir" "$arm" --live || break
done
bun scripts/proactive-diagnostic.ts "$dir" --live
bun scripts/proactive-diagnostic.ts "$dir" --live --require-read
bun scripts/proactive-diagnostic.ts "$dir" --live --hints
bun scripts/proactive-report.ts "$dir"
```

查看 `metrics.md` 和各组的 `assessment.md`。三次补测分别保存为 `history-check.json`、`history-required.json` 和 `history-hints.json`，对比新消息相同、旧记录不同的成对场景。500 轮先写完再统一复查，复查时可能已看到后续对话。用它衡量跟进登记和记忆质量，实际通知质量另看正式评估中的独立到期样本。核对成功后，逐组执行 `bun scripts/eval-season.ts "$dir" "$arm" --live --clean` 清理测试会话和记忆库。磁盘上的评估快照保留。

## 验收

### Agent 正式评估

[完整口径和安装步骤](scripts/agent-eval/README.md)涵盖多轮对话、记忆、工具与任务结果、性能、并发、安全和主动提醒。先运行 `bun run eval:agent` 离线检查题库。配置好本机服务、方舟和独立的 Python 评审环境后，用 `bun run eval:agent --live --strict` 实测。DeepEval 独立裁判和程序检查分别计分，失败也会保留报告。结果位于 `reports/agent-<编号>/report.md`，逐题回放在同目录的 `cases.md`。

### 程序回归与服务验收

```sh
bun run check
bun test
```

测试默认连接上述 Compose 实例。可以用 `TEST_DATABASE_URL` 和 `TEST_REDIS_URL` 指定独立的测试实例，并先迁移其数据库。测试使用真实 Bun HTTP、PostgreSQL、Redis 和 BullMQ，模型与 Hindsight 服务采用本地测试替身。覆盖双网关防抖与抢占、断线补拉、异步派单与取消、任务超时、原子压缩与前缀稳定、Main / Side 隔离及模型降级。

真实服务验收单独执行。脚本和启动入口共用运行时装配，使用真实方舟、Hindsight、Langfuse 与独立的 Redis 测试命名空间。输入均为合成数据。可以按编号重跑场景，也可单跑主备降级。

```sh
bun run smoke:real
bun run smoke:real 2 5
bun run smoke:real fallback
bun run smoke:real idle_compaction
bun run smoke:real recall proactive
```

验收日志提供生成、任务、Langfuse Trace ID 和 token 用量。测试会话和 Trace 会留在本地服务以供核验。已有的 `bun test` 独立运行，不使用方舟密钥或本地 Hindsight、Langfuse。

任务通知统一由客户端调用 `POST /inbox/ack` 确认。客户端展示 SSE 的 task 事件、信箱通知，或从主线回复中展示 completed 任务结果后，使用任务 ID 确认。任务账本进入模型上下文时仍保留未确认状态，因为进入上下文无法证明回复已经送达并展示。确认操作幂等，且只更新当前用户的终态任务。

### 主题记忆评测

运行 `bun run eval:topics`。用真实方舟、Redis 和 Hindsight，把 29 轮合成对话分 10 批送入正式写入接口。评估脚本主动催办每一批，分别核对候选召回、独立建题、归并、暂缓、事实来源、页面和检索结果。报告保存在 `reports/topics-history-*.md`，含输入原文、模型生成的标题、页面和实际召回内容。单独运行时标题只检查已知旧值。正式评估另用 DeepEval 核对辨识度和正文完整性。结束后清理本次隔离数据。

### 中文交错话题评测

运行 `bun run eval:hindsight`，用 [SCALE-QA](https://arxiv.org/abs/2608.25655) 风格的中文合成题对比同一模型闭卷和带记忆答题的表现。脚本直接调用记忆接口，使用隔离的测试库和 Redis 前缀，按答案和证据关键词分别计分。结束后清理测试记忆和偏好缓存，报告保存在 `reports/hindsight-*.md`。

### 500 轮长期记忆评测

运行 `bun run eval:memory`。需要启动本地 Hindsight、PostgreSQL 和 Redis，使用已配置的真实模型，运行时间约十分钟。脚本把三个月的 500 轮合成记录按历史时间写入独立测试库，等待后台整理后，检查原始事实、自动主题、检索排序和 32 道选择题。另设测试用户检查 Main、Side、冻结快照和 Dreaming。每次执行都会调用模型提取、整理记忆并做 192 次四选一答题，产生实际模型费用。

结果写入 `reports/memory-history-*.md` 及同名 JSON 文件。实际召回使用当前运行时，另设只开启结论优先、不带关联来源的对照组。准确率按实记录，后台整理失败、分层检查未通过或运行出错时以非零状态退出。正常结束时清理本轮创建的数据库会话、偏好缓存和 Hindsight 测试库。

### 独立简答题复测

`bun run eval:holdout` 会在本机隔离库中先写入 144 轮新合成对话，后续追加 356 轮不改变答案的干扰记录。每个阶段等后台整理完成，再用 30 道无选项问题比较原配置、整理结论优先、整理结论加匹配来源。第 501 轮临时改地点，在写入完成后立即查询，再等整理完成复查。最后直接走运行时记忆模块复查同名人物与房间隔离。

需要本地 Hindsight、Redis 和已配置的模型。会产生真实提取、整理和约 188 次简答题调用费用，结果写入 `reports/holdout-history-*.md` 与同名 JSON。完成后清理独立测试库。
