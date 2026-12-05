/**
 * 环回 shim —— 本插件的数据面。
 *
 * 为什么需要它：pi-ai 的 openai-completions 适配器按标准 JSON Schema 生成
 * 工具参数（大量 `oneOf: [{type:"string"},{type:"null"}]`），而 SCNet 网关的
 * schema 解析器只实现子集，带工具时回 `400 invalid_request_error` / `code:"10013"`。
 *
 * shim 夹在两者之间，把差异全部吸收掉：
 *
 *     dsh ──OpenAI 请求──▶ shim（压平 schema）──原样转发──▶ api.scnet.cn
 *         ◀──SSE 原样回传──      ◀──SSE──
 *
 * 边界：
 *  1. 只听 127.0.0.1，不对外暴露；
 *  2. 只转发到固定上游 origin，不接受任意目标（避免变成开放代理）；
 *  3. 请求/响应体不落盘、不日志化正文，只记计数与状态码；
 *  4. Authorization 头原样透传，不在本地留存；
 *  5. 流式响应逐块 pipe，绝不 buffer。
 *
 * @module lib/shim
 */

import http from 'node:http'
import https from 'node:https'
import { flattenRequestBody } from './schema-flatten.js'

/** 上游固定 origin。可用 DSH_SCNET_SHIM_UPSTREAM 覆盖（仅供自测，生产保持默认）。 */
const UPSTREAM_ORIGIN = process.env.DSH_SCNET_SHIM_UPSTREAM || 'https://api.scnet.cn'

/** 需要转发但不应由转发层自行决定的请求头（长度、连接由 node 重算）。 */
const DROP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
])

/** 逐跳、不应回传给客户端的响应头。 */
const DROP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
])

/**
 * 读取完整请求体（有上限，避免被大包撑爆内存）。
 * @param {http.IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error(`请求体超过 ${limit} 字节上限`))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * 把请求头整理成可转发的副本。
 * @param {http.IncomingHttpHeaders} headers
 * @returns {Record<string,string|string[]>}
 */
function forwardHeaders(headers) {
  const out = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue
    if (DROP_REQUEST_HEADERS.has(k.toLowerCase())) continue
    out[k] = v
  }
  return out
}

/**
 * 转发一次请求到上游并把响应（含 SSE）原样回传。
 *
 * SCNet 的限流是「时间窗口突发」型：即使 2 秒一发，仍约 40% 返回 429，
 * 且 429 是快速失败（几十到几百毫秒），重试成本极低。这里在转发层做透明重试，
 * 对 429 / 503 自动退避重发，让上层完全感知不到限流。
 *
 * 只对「还没向客户端写任何字节」的失败重试，SSE 已开始下发的一律不重试，
 * 避免重复内容。
 *
 * @param {{method:string, path:string, headers:object, body:Buffer|null}} req
 * @param {http.ServerResponse} res
 * @param {{agent:https.Agent, retry?:object}} opts
 */
function proxy(req, res, opts) {
  const target = new URL(UPSTREAM_ORIGIN + req.path)
  if (target.origin !== UPSTREAM_ORIGIN) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'shim 只转发到固定上游', type: 'shim_error' } }))
    return
  }

  const retry = opts.retry || DEFAULT_RETRY
  let attempt = 0
  let finished = false

  const giveUpPayload = (message) =>
    JSON.stringify({ error: { message, type: 'shim_error' } })

  const sendError = (message) => {
    if (finished || res.headersSent) {
      if (!res.writableEnded) res.destroy()
      return
    }
    finished = true
    res.writeHead(502, { 'content-type': 'application/json' })
    res.end(giveUpPayload(message))
  }

  const attemptOnce = () => {
    if (finished) return

    const headers = forwardHeaders(req.headers)
    if (req.body) headers['content-length'] = Buffer.byteLength(req.body)

    const up = https.request(
      {
        method: req.method,
        hostname: target.hostname,
        port: 443,
        path: target.pathname + target.search,
        headers,
        agent: opts.agent,
      },
      (upRes) => {
        const status = upRes.statusCode || 502

        // 命中可重试状态且还有次数：把响应读完（必须消费掉才能复用连接）后重发。
        if (retryable(status) && attempt < retry.maxRetries && !res.headersSent) {
          const retryAfter = parseRetryAfter(upRes.headers)
          upRes.resume() // 丢弃错误响应体
          upRes.on('end', () => {
            attempt += 1
            if (opts.onRetry) opts.onRetry({ attempt, status, path: req.path })
            const delay = computeDelay(retry, attempt, retryAfter)
            const timer = setTimeout(attemptOnce, delay)
            timer.unref?.()
          })
          return
        }

        const outHeaders = {}
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v === undefined) continue
          if (DROP_RESPONSE_HEADERS.has(k.toLowerCase())) continue
          outHeaders[k] = v
        }
        finished = true
        res.writeHead(status, outHeaders)
        // 逐块 pipe：SSE 必须实时下发，不能攒。
        upRes.pipe(res)
        upRes.on('error', () => res.destroy())
      },
    )

    up.on('error', (e) => {
      // 连接层错误（断连、超时）也重试，这类是最常见的「动不动断连」。
      if (attempt < retry.maxRetries && !res.headersSent) {
        attempt += 1
        if (opts.onRetry) opts.onRetry({ attempt, status: 0, error: e.message, path: req.path })
        const delay = computeDelay(retry, attempt, undefined)
        const timer = setTimeout(attemptOnce, delay)
        timer.unref?.()
        return
      }
      sendError(`shim 上游连接失败: ${e.message}`)
    })

    // 客户端提前断开时中止上游，避免连接泄漏。
    res.on('close', () => {
      if (!res.writableEnded) {
        finished = true
        up.destroy()
      }
    })

    if (req.body) up.write(req.body)
    up.end()
  }

  attemptOnce()
}

/** 默认重试参数：对 40% 随机限流，6 次重试成功率 ≈ 1 - 0.4^7 ≈ 99.8%。 */
export const DEFAULT_RETRY = Object.freeze({
  maxRetries: 10,
  initialDelayMs: 400,
  maxDelayMs: 12000,
  jitterRatio: 0.5,
})

/** 这些状态视为可重试（限流与服务端临时不可用）。 */
export function retryable(status) {
  return status === 429 || status === 503 || status === 502 || status === 504
}

/** 解析上游可能给出的 Retry-After（秒或 HTTP 日期）。 */
export function parseRetryAfter(headers) {
  const raw = headers && headers['retry-after']
  if (!raw) return undefined
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 0) return n * 1000
  const when = Date.parse(String(raw))
  if (Number.isFinite(when)) return Math.max(0, when - Date.now())
  return undefined
}

/** 指数退避 + 抖动；上游给了 Retry-After 就优先听它的。 */
export function computeDelay(retry, attempt, retryAfterMs) {
  if (retryAfterMs !== undefined && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, retry.maxDelayMs)
  }
  const exp = Math.min(retry.initialDelayMs * 2 ** (attempt - 1), retry.maxDelayMs)
  const jitter = 1 - retry.jitterRatio + 2 * retry.jitterRatio * Math.random()
  return Math.min(exp * jitter, retry.maxDelayMs)
}

/**
 * 创建 shim 的 HTTP 服务（尚未 listen）。
 *
 * @param {{onStats?:(s:{requests:number,flattened:number,lastStatus:number})=>void}} [options]
 * @returns {{server: http.Server, stats: {requests:number,flattened:number,lastStatus:number}}}
 */
export function createShimServer(options = {}) {
  const stats = { requests: 0, flattened: 0, lastStatus: 0, retries: 0, rateLimited: 0, connErrors: 0 }
  // 并发闸门：SCNet 对同时打开的请求数很敏感，并发是触发 429 的主因。
  // 把同时在飞的请求压到 maxConcurrent，其余排队，从源头减少限流。
  const maxConcurrent = Number(process.env.DSH_SCNET_SHIM_CONCURRENCY) || 2
  const agent = new https.Agent({ keepAlive: true, maxSockets: maxConcurrent })
  let active = 0
  const waiters = []
  const acquire = () =>
    new Promise((resolve) => {
      if (active < maxConcurrent) {
        active += 1
        resolve()
      } else {
        waiters.push(resolve)
      }
    })
  const release = () => {
    const next = waiters.shift()
    if (next) next()
    else active -= 1
  }

  const server = http.createServer(async (req, res) => {
    try {
      // 健康检查：给插件面板/自检用
      if (req.method === 'GET' && (req.url === '/__shim/health' || req.url === '/health')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            upstream: UPSTREAM_ORIGIN,
            maxConcurrent,
            active,
            ...stats,
          }),
        )
        return
      }

      const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readBody(req)

      // 抓包：仅当 DSH_SCNET_SHIM_DEBUG=1 时开启，用于排查上游拒收的真实形态。
      
      if (body && process.env.DSH_SCNET_SHIM_DEBUG === '1') {
        try {
          const fs = await import('node:fs')
          const dir = process.env.DSH_SCNET_SHIM_DEBUG_DIR || '/tmp/dsh-scnet-shim'
          fs.mkdirSync(dir, { recursive: true })
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          const file = `${dir}/req-${stamp}-${stats.requests}.json`
          fs.writeFileSync(file, body)
          // 只留最近 30 份，避免堆满
          const kept = fs
            .readdirSync(dir)
            .filter((f) => f.startsWith('req-'))
            .sort()
          for (const old of kept.slice(0, Math.max(0, kept.length - 30))) {
            try {
              fs.unlinkSync(`${dir}/${old}`)
            } catch {
              // 单个删不掉不影响抓包
            }
          }
          // 同时记一份响应状态，便于对应
          fs.writeFileSync(`${file}.meta`, JSON.stringify({ url: req.url, status: stats.lastStatus }))
        } catch {
          // 调试写盘失败不影响转发
        }
      }

      let outBody = body
      let changed = 0

      // 只处理 chat/completions 的 JSON 体
      if (body && req.url && req.url.includes('/chat/completions')) {
        const isJson = (req.headers['content-type'] || '').includes('application/json')
        if (isJson) {
          try {
            const parsed = JSON.parse(body.toString('utf8'))
            const result = flattenRequestBody(parsed)
            changed = result.changed
            if (changed > 0) {
              outBody = Buffer.from(JSON.stringify(result.body), 'utf8')
              stats.flattened += changed
            }
          } catch {
            // 解析不了就原样转发，不拦请求。
          }
        }
      }

      stats.requests += 1

      // 排队进入并发闸门；一个请求（含其全部重试）算一个槽位。
      await acquire()
      let released = false
      const done = () => {
        if (!released) {
          released = true
          release()
        }
      }

      proxy(
        { method: req.method, path: req.url, headers: req.headers, body: outBody },
        res,
        {
          agent,
          retry: options.retry || DEFAULT_RETRY,
          onRetry: ({ attempt, status, error }) => {
            stats.retries += 1
            if (status === 429) stats.rateLimited += 1
            if (error) stats.connErrors += 1
            if (options.onRetry) options.onRetry({ attempt, status, error })
          },
        },
      )
      res.on('finish', () => {
        stats.lastStatus = res.statusCode
        done()
        if (options.onStats) options.onStats({ ...stats })
      })
      res.on('close', done)
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(e && e.message), type: 'shim_error' } }))
      } else {
        res.destroy()
      }
    }
  })

  server.on('close', () => agent.destroy())

  return { server, stats }
}
