# dsh-scnet-fix

修复 DeepSeek Harness 使用 SCNet（`api.scnet.cn`）模型时，**每次都报 `INVALID_REQUEST / code: 10013`** 的问题。

不改 DSH 本体，不改 `node_modules`，卸载即完全恢复。

```
INVALID_REQUEST
400: {"message":"Invalid request parameters. Please check the request parameters.",
      "type":"invalid_request_error","param":null,"code":"10013"}
```

## 症状

- 选 `SCNet-Max` 发任何消息都失败，哪怕只发一句「你好」
- 错误码恒为 `10013`，`param` 恒为 `null`，看不出是哪个参数的问题
- 有时先出现 `429 RATE_LIMIT`，重试几次后变成 `10013`
- 换其他 provider（DeepSeek / GLM / 路由器网关）正常

## 根因

SCNet 网关的 JSON Schema 校验只实现了一个子集。而 DSH 通过 pi-ai 适配器发出的工具定义里，有两类写法它吃不下去。抓到真实请求后用二分法定位，确认是这样：

### 主因：裸参数 map（真凶）

有 4 个工具把参数名直接铺在 `parameters` 顶层，缺少 `type:"object"` 和 `properties` 包裹：

```json
{
  "ids":     { "type": "array", "items": { "type": "string" }, "required": true },
  "mode":    { "type": "string", "required": true },
  "confirm": { "type": "boolean", "required": true }
}
```

这不是合法 JSON Schema。SCNet 直接拒收整条请求。

| 形态 | SCNet 反应 |
|---|---|
| 裸参数 map | ❌ `400 / 10013` |
| `{ type:"object", properties:{...}, required:[...] }` | ✅ `200` |

受影响的 4 个工具：

- `manage_deletion_clean`
- `manage_deletion_files`
- `manage_deletion_scan`
- `manage_deletion_trash`

**关键点**：这 4 个工具只要出现在工具列表里，哪怕你根本不用它们，整条对话请求也会失败。这就是为什么只发「你好」也报错。

### 次因：可空写法

部分工具的 `oneOf: [{type:"string"},{type:"null"}]` 这类表达，SCNet 在特定场景下也会拒。

## 怎么修

在本机起一个环回 shim，请求经过时把工具 schema 规范化，再转发给 SCNet：

```
DSH ──▶ 127.0.0.1:17890 ──▶ https://api.scnet.cn
   （规范化 schema）              （固定上游）
     ◀──── SSE 原样回传 ────
```

规范化规则（`lib/schema-flatten.js`）：

| 原始形态 | 规范化后 |
|---|---|
| 裸参数 map | `{ type:"object", properties:{...}, required:[...] }`，属性里的 `required:true` 提升到顶层 |
| `oneOf` / `anyOf` / `allOf` | 收敛成单一等价分支（优先非 null、优先 object） |
| `type:["string","null"]` | `"string"` |
| `type:"json"` | `"object"` |
| `required` 引用不存在的属性 | 剔除该项 |
| 空 schema `{}` | `{ type:"object" }` |
| `additionalProperties` 为对象 | `true` |

`enum`、`description`、`required` 等说明信息全部保留，不影响模型对工具的理解。

## 限流与断连

SCNet 的限流是**时间窗口突发型**，不是平滑速率限制。实测数据：

| 场景 | 失败率 |
|---|---|
| 2 秒一发（顺序） | 约 40% |
| 10 路并发 | 更严重，且会连续 429 |

关键特征：

- **429 是快速失败**（几十到几百毫秒），重试成本极低
- 响应头里**没有任何限流元信息**（无 `X-RateLimit-*`、无 `Retry-After`），只能靠退避试探
- 并发数是最主要诱因，同时打开的请求越多越容易撞

### shim 的两层防护

**1. 并发闸门**

把同时在飞的请求压到 2 个（`DSH_SCNET_SHIM_CONCURRENCY` 可调），其余排队。从源头减少触发概率。

**2. 透明重试**

对 `429 / 503 / 502 / 504` 以及连接层错误自动重发：

- 指数退避，起始 400ms，上限 12s
- 抖动系数 0.5，打散重试风暴
- 最多重试 10 次（共 11 次机会）
- 若上游给了 `Retry-After` 就优先听它的

按实测 40% 失败率算，11 次机会的成功率 ≈ **99.996%**。

只对「还没向客户端写任何字节」的失败重试。SSE 一旦开始下发就不再重试，避免重复内容。

### 实测对比

10 路并发 × 3 波（30 次请求）：

| 配置 | 成功 | 重试次数 |
|---|---|---|
| 无重试（原始） | 22/30 | 0 |
| 6 次重试 + 并发2 | 26/30 | 40 |
| **10 次重试 + 并发2** | **30/30** | 22 |

### 可调环境变量

```bash
DSH_SCNET_SHIM_CONCURRENCY=2   # 并发上限，默认 2；网络好可调到 3
DSH_SCNET_SHIM_DEBUG=1         # 抓包，默认关闭
```

## 安装

```bash
git clone https://github.com/abaoxg/dsh-scnet-fix.git
dsh plugin --profile web add "$(pwd)/dsh-scnet-fix"
```

然后把 profile 里 scnet 的 `baseURL` 指过来（`~/.dsh/profiles/web/cordis.patch.yml`）：

```yaml
custom-scnet:
  api: openai-completions
  baseURL: http://127.0.0.1:17890/api/llm/v1
  apiKeyEnv: CUSTOM_SCNET_API_KEY
  models:
    - id: SCNet-Max
      contextWindow: 200000
      maxTokens: 32000
      input: [text, image]
```

改完**重启引擎**。插件会在引擎内自动拉起 shim，端口被占用时自动顺延（17890 起）。

## 验证

```bash
curl http://127.0.0.1:17890/__shim/health
```

```json
{"ok":true,"upstream":"https://api.scnet.cn","maxConcurrent":2,"active":0,
 "requests":30,"flattened":8,"lastStatus":200,"retries":22,"rateLimited":22,"connErrors":0}
```

- `flattened`：累计规范化的 schema 处数，说明 shim 确实在起作用
- `lastStatus`：最近一次请求的上游状态，应为 `200`
- `retries` / `rateLimited`：累计重试次数与其中因 429 触发的次数
- `active` / `maxConcurrent`：当前在飞请求数与并发上限

随后在 App 里选 `SCNet-Max` 发一条消息即可。

## 排查

需要看真实请求时，抓包默认关闭，这样开启：

```bash
PORT=17899 DSH_SCNET_SHIM_DEBUG=1 node standalone.mjs
```

请求体落在 `/tmp/dsh-scnet-shim/`，只保留最近 30 份。

二分定位问题工具的思路（本次就是这样找到 `manage_deletion_clean` 的）：

```bash
# 把 tools 截断成前 N 个逐个试，找到第一次开始报 400 的 N
# N=16 通过、N=18 失败 → 第 18 个工具就是元凶
```

## 单测

```bash
node lib/schema-flatten.test.mjs   # schema 规范化，22 项
node lib/shim-retry.test.mjs       # 限流重试逻辑，17 项
```

覆盖了「不该改的保持原样」和「该改的改对」两类，包括幂等性验证。

## 设计边界

- 只监听 `127.0.0.1`，不对外暴露
- 只转发到固定上游 `https://api.scnet.cn`，不是开放代理
- 请求/响应正文不落日志，只记计数与状态码
- SSE 逐块 pipe，绝不缓冲
- 只改 `tools[].function.parameters`，其余字段原样透传

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | 插件入口，用 `ctx.effect` 管理 shim 生命周期 |
| `lib/shim.js` | 环回转发服务 |
| `lib/schema-flatten.js` | schema 规范化引擎（核心） |
| `lib/schema-flatten.test.mjs` | schema 规范化单测 22 项 |
| `lib/shim-retry.test.mjs` | 限流重试逻辑单测 17 项 |
| `standalone.mjs` | 不依赖引擎的独立启动器 |
| `cordis.patch.yml` | bundle 声明 |

## 卸载

```bash
dsh plugin --profile web remove dsh-scnet-fix
```

再把 `baseURL` 改回 `https://api.scnet.cn/api/llm/v1`，重启引擎即可。

## License

MIT
