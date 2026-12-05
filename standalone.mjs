/**
 * shim 常驻启动器 —— 供系统/引擎外的守护方式使用。
 *
 * 插件本身（index.js）会在引擎加载时自动拉起 shim；这个文件是独立的
 * 兜底入口，适合在引擎不重载、或想单独调试时手动跑：
 *
 *     node /root/workspace/dsh-scnet-fix/standalone.mjs
 *
 * @module standalone
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createShimServer } from './lib/shim.js'

const HOST = '127.0.0.1'
// 独立启动器默认用 17899，避免和引擎内插件占用的 17890 抢端口。
// 需要固定在 17890 时：PORT=17890 node standalone.mjs
const DEFAULT_PORT = Number(process.env.PORT) || 17899

const { server, stats } = createShimServer({
  onRetry: ({ attempt, status }) => {
    console.log(`  [重试] 上游${status || '断连'}，第 ${attempt} 次`)
  },
  onStats: (s) => {
    if (s.requests % 20 === 0) console.log('[stats]', JSON.stringify(s))
  },
})

const port = await new Promise((resolve, reject) => {
  let p = DEFAULT_PORT
  const attempt = () => {
    const onError = (e) => {
      server.removeListener('listening', onListening)
      if (e && e.code === 'EADDRINUSE' && p < DEFAULT_PORT + 40) {
        p += 1
        attempt()
        return
      }
      reject(e)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve(p)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(p, HOST)
  }
  attempt()
})

try {
  const dir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  fs.writeFileSync(path.join(dir, 'scnet-shim-port'), String(port))
} catch {
  // 端口文件只是便利设施，写不了也能跑
}

console.log(`[dsh-scnet-fix] shim 已就绪 http://${HOST}:${port} → https://api.scnet.cn`)
console.log(`[dsh-scnet-fix] 配置写法：baseURL: http://${HOST}:${port}/api/llm/v1`)

const shutdown = () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
