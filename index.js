/**
 * dsh-scnet-fix —— 让 custom-scnet 路由在带工具时可用的本地 shim 插件。
 *
 * 做的事：在本机环回地址起一个转发服务，把 pi-ai 发出的工具 JSON Schema
 * 压平成 SCNet 网关接受的子集，再转发到真实上游。DSH 本体、第三方包、
 * node_modules 一行不改；卸载插件即完全恢复。
 *
 * 生效方式：把 profile 里 custom-scnet 的 baseURL 指向本 shim，
 *
 *     baseURL: http://127.0.0.1:17890/api/llm/v1
 *
 * 端口默认 17890；被占用时自动顺延，实际端口写在日志与 /__shim/health 里。
 *
 * @module index.js
 */

import { createShimServer } from './lib/shim.js'

export const name = 'dsh-scnet-fix'

export const inject = []

const DEFAULT_PORT = 17890
const HOST = '127.0.0.1'

/**
 * 在端口区间内找一个能监听的端口。
 * @param {import('node:http').Server} server
 * @param {number} from
 * @param {number} to
 * @returns {Promise<number>}
 */
function listenInRange(server, from, to) {
  return new Promise((resolve, reject) => {
    let port = from
    const attempt = () => {
      const onError = (e) => {
        server.removeListener('listening', onListening)
        if (e && e.code === 'EADDRINUSE' && port < to) {
          port += 1
          attempt()
          return
        }
        reject(e)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve(port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, HOST)
    }
    attempt()
  })
}

/**
 * 插件主体。
 * @param {any} ctx cordis 上下文
 */
export function apply(ctx) {
  const logger = ctx.logger ?? console

  // ctx.effect 在插件挂载时立即执行，返回的函数在卸载/重载时清理。
  ctx.effect(() => {
    let server = null
    let closed = false

    const boot = async () => {
      try {
        const created = createShimServer({
          onRetry: ({ attempt, status }) => {
            // 只在偶尔重试时记一行，避免刷屏
            if (attempt === 1) {
              logger.info?.(`[dsh-scnet-fix] 上游限流(${status || '断连'})，自动重试中…`)
            }
          },
        })
        server = created.server
        const port = await listenInRange(server, DEFAULT_PORT, DEFAULT_PORT + 40)
        if (closed) {
          server.close()
          return
        }
        logger.info?.(`[dsh-scnet-fix] shim 已就绪 http://${HOST}:${port} → https://api.scnet.cn`)
        logger.info?.('[dsh-scnet-fix] 已启用限流重试：429/503 自动退避重发，并发上限 2')
        logger.info?.(`[dsh-scnet-fix] 生效方式：custom-scnet.baseURL = http://${HOST}:${port}/api/llm/v1`)
        // 把实际端口写到一个固定文件，配置与排查都读它。
        try {
          const fs = await import('node:fs')
          const os = await import('node:os')
          const path = await import('node:path')
          const dir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
          fs.writeFileSync(path.join(dir, 'scnet-shim-port'), String(port))
        } catch {
          // 写文件失败不影响服务
        }
      } catch (e) {
        logger.error?.(`[dsh-scnet-fix] shim 启动失败：${e && e.message}`)
      }
    }

    void boot()

    return () => {
      closed = true
      if (server) {
        try {
          server.close()
        } catch {
          // 关闭失败不抛出，避免拖住卸载
        }
        server = null
      }
      logger.info?.('[dsh-scnet-fix] shim 已关闭')
    }
  }, 'dsh-scnet-fix: loopback schema shim')
}
