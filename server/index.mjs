import { buildAuthHook, buildConfigHook, buildProviderHook } from "./provider.mjs"
import { buildTools } from "./tools.mjs"
import { createGatewayKeeper } from "./gateway.mjs"
import { resolveConfig } from "./config.mjs"

function makeLog(input) {
  return (level, message) => {
    try {
      input?.client?.app?.log?.({ level, service: "muse2api", message })
    } catch {}
  }
}

export const Muse2ApiPlugin = async (input, options) => {
  const log = makeLog(input)

  // 加载标记：确认 Magpie 是否真的执行到插件入口（诊断用，失败不影响加载）
  // 路径跟随 gatewayDir 配置，不再写死 E:\github\muse2api。
  try {
    const { appendFileSync, mkdirSync } = await import("node:fs")
    const opt = options && typeof options === "object" ? options : {}
    const optOf = (key) => {
      try { return input?.magpie?.option?.(key) } catch { return undefined }
    }
    const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")
    const gatewayDir =
      str(opt.gatewayDir) ||
      str(optOf("gatewayDir")) ||
      str(process.env.MUSE2API_GATEWAY_DIR) ||
      "E:\\github\\muse2api"
    const { join } = await import("node:path")
    const markerDir = join(gatewayDir, "data", "logs")
    mkdirSync(markerDir, { recursive: true })
    appendFileSync(
      join(markerDir, "plugin-load-marker.log"),
      `${new Date().toISOString()} loaded pid=${process.pid} entry=${import.meta.url}\n`,
    )
  } catch {}

  // 本地网关守护：插件一加载就后台预热（不阻塞宿主），并且之后每次
  // authorize / models 前都会再 ensure 一次。配置项见 gateway.mjs 的 resolveGatewayConfig。
  let gateway = null
  try {
    gateway = createGatewayKeeper({ input, options, log })
    // 显式把解析后的 baseUrl 传给 start()，否则改端口时仍盯默认 18610。
    const { baseUrl } = resolveConfig({ input, options })
    gateway.start(baseUrl || undefined)
  } catch (e) {
    log("warn", `网关守护初始化失败：${e?.message ?? e}`)
  }

  const hooks = {
    config: buildConfigHook(),
    auth: buildAuthHook({ input, options, log, gateway }),
    provider: buildProviderHook({ input, options, gateway }),
  }

  try {
    hooks.tool = await buildTools({ input, options })
  } catch (e) {
    // 工具注册失败不应让整个插件加载失败（provider 仍可用）
    log("warn", `工具注册失败：${e?.message ?? e}`)
  }

  return hooks
}
