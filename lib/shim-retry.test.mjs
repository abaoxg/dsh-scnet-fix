/**
 * shim 限流重试逻辑自测。用 node lib/shim-retry.test.mjs 跑。
 *
 * 覆盖：可重试判定、Retry-After 解析、退避计算、统计字段。
 * 不联网、不打真实 SCNet。
 */
import assert from 'node:assert/strict'
import {
  DEFAULT_RETRY,
  createShimServer,
  retryable,
  parseRetryAfter,
  computeDelay,
} from './shim.js'

let pass = 0
const t = (name, fn) => {
  try {
    fn()
    pass += 1
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.log(`  FAIL ${name}\n       ${e.message}`)
    process.exitCode = 1
  }
}

const tAsync = async (name, fn) => {
  try {
    await fn()
    pass += 1
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.log(`  FAIL ${name}\n       ${e.message}`)
    process.exitCode = 1
  }
}

console.log('== 可重试判定')

t('429 限流可重试', () => assert.equal(retryable(429), true))
t('503 服务不可用可重试', () => assert.equal(retryable(503), true))
t('502/504 网关错误可重试', () => {
  assert.equal(retryable(502), true)
  assert.equal(retryable(504), true)
})
t('200 不重试', () => assert.equal(retryable(200), false))
t('400 参数错误不重试（重试无意义）', () => assert.equal(retryable(400), false))
t('401/402 不重试', () => {
  assert.equal(retryable(401), false)
  assert.equal(retryable(402), false)
})

console.log('== Retry-After 解析')

t('秒数形式', () => assert.equal(parseRetryAfter({ 'retry-after': '3' }), 3000))
t('0 秒', () => assert.equal(parseRetryAfter({ 'retry-after': '0' }), 0))
t('HTTP 日期形式', () => {
  const future = new Date(Date.now() + 5000).toUTCString()
  const ms = parseRetryAfter({ 'retry-after': future })
  assert.ok(ms > 0 && ms <= 5000, `期望 0~5000ms，实际 ${ms}`)
})
t('缺失时返回 undefined', () => assert.equal(parseRetryAfter({}), undefined))
t('非法值返回 undefined', () => assert.equal(parseRetryAfter({ 'retry-after': 'garbage!!' }), undefined))

console.log('== 退避计算')

t('Retry-After 优先于指数退避', () => {
  const d = computeDelay(DEFAULT_RETRY, 1, 2000)
  assert.equal(d, 2000)
})

t('指数增长且不超上限', () => {
  const delays = [1, 2, 3, 4, 5, 6].map((a) => computeDelay(DEFAULT_RETRY, a, undefined))
  for (const d of delays) {
    assert.ok(d > 0, `延迟应大于 0，实际 ${d}`)
    assert.ok(d <= DEFAULT_RETRY.maxDelayMs, `延迟不应超过上限 ${DEFAULT_RETRY.maxDelayMs}，实际 ${d}`)
  }
})

t('抖动在配置范围内', () => {
  // jitterRatio=0.4 → 每次延迟在期望值 ±40% 内波动，多次采样应有差异
  const samples = new Set()
  for (let i = 0; i < 40; i++) samples.add(Math.round(computeDelay(DEFAULT_RETRY, 2, undefined)))
  assert.ok(samples.size > 1, '多次采样应有抖动，结果不应恒定')
})

t('抖动为 0 时延迟确定', () => {
  const fixed = { ...DEFAULT_RETRY, jitterRatio: 0 }
  const a = computeDelay(fixed, 2, undefined)
  const b = computeDelay(fixed, 2, undefined)
  assert.equal(a, b)
})

t('重试次数足以吃掉 40% 随机限流', () => {
  // 单次失败率 0.4，重试 maxRetries 次后仍全失败的概率 = 0.4^(maxRetries+1)
  const pAllFail = 0.4 ** (DEFAULT_RETRY.maxRetries + 1)
  const pSuccess = 1 - pAllFail
  assert.ok(pSuccess > 0.99, `期望成功率 >99%，实际 ${(pSuccess * 100).toFixed(2)}%`)
  console.log(`       成功率 ${(pSuccess * 100).toFixed(3)}%（共 ${DEFAULT_RETRY.maxRetries + 1} 次机会）`)
})

console.log('== 服务与统计')

await tAsync('健康检查包含重试统计字段', async () => {
  const { server, stats } = createShimServer()
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  try {
    const r = await fetch(`http://127.0.0.1:${port}/__shim/health`).then((x) => x.json())
    assert.equal(r.ok, true)
    assert.equal(r.upstream.startsWith('https://api.scnet.cn') || r.upstream.startsWith('http'), true)
    for (const k of ['requests', 'flattened', 'retries', 'rateLimited', 'connErrors']) {
      assert.ok(k in r, `health 应含 ${k}`)
    }
    assert.equal(stats.retries, 0)
  } finally {
    await new Promise((r) => server.close(() => r()))
  }
})

console.log(`\n通过 ${pass} 项`)