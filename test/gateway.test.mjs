// 网关自动拉起单测：覆盖 resolveGatewayConfig / isLoopback / findPython /
// tcpOpen / probeGateway / ensure 的关键分支，不依赖真实 uvicorn。
import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createServer } from "node:http"
import {
  resolveGatewayConfig,
  isLoopback,
  findPython,
  tcpOpen,
  probeGateway,
  createGatewayKeeper,
} from "../server/gateway.mjs"

describe("resolveGatewayConfig", () => {
  test("默认 127.0.0.1:18610", () => {
    const cfg = resolveGatewayConfig({ options: {}, input: {} })
    expect(cfg.host).toBe("127.0.0.1")
    expect(cfg.port).toBe(18610)
    expect(cfg.enabled).toBe(true)
    expect(cfg.keepAlive).toBe(true)
  })

  test("入参 baseUrl 优先，解析 host/port", () => {
    const cfg = resolveGatewayConfig({ options: {}, input: {}, baseUrl: "http://127.0.0.1:19999" })
    expect(cfg.port).toBe(19999)
  })

  test("不传参时从 options.baseUrl 解析（修复改端口不生效）", () => {
    const cfg = resolveGatewayConfig({ options: { baseUrl: "http://127.0.0.1:18888" }, input: {} })
    expect(cfg.port).toBe(18888)
  })

  test("从 magpie.option(baseUrl) 解析", () => {
    const input = { magpie: { option: (k) => (k === "baseUrl" ? "http://127.0.0.1:17777" : "") } }
    const cfg = resolveGatewayConfig({ options: {}, input })
    expect(cfg.port).toBe(17777)
  })

  test("gatewayEnabled=false 时 disabled", () => {
    const cfg = resolveGatewayConfig({ options: { gatewayEnabled: false }, input: {} })
    expect(cfg.enabled).toBe(false)
  })

  test("gatewayDir 从选项读取", () => {
    const cfg = resolveGatewayConfig({ options: { gatewayDir: "D:\\muse2api" }, input: {} })
    expect(cfg.dir).toBe("D:\\muse2api")
  })
})

describe("isLoopback", () => {
  test("识别回环", () => {
    expect(isLoopback("127.0.0.1")).toBe(true)
    expect(isLoopback("localhost")).toBe(true)
    expect(isLoopback("::1")).toBe(true)
    expect(isLoopback("127.0.0.5")).toBe(true)
  })
  test("拒绝远端", () => {
    expect(isLoopback("192.168.1.10")).toBe(false)
    expect(isLoopback("example.com")).toBe(false)
  })
})

describe("findPython", () => {
  let tmp
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gw-py-")) })
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

  test("找到 .venv 里的 python", () => {
    const venvDir = process.platform === "win32"
      ? path.join(tmp, ".venv\\Scripts")
      : path.join(tmp, ".venv/bin")
    fs.mkdirSync(venvDir, { recursive: true })
    const py = path.join(venvDir, process.platform === "win32" ? "python.exe" : "python")
    fs.writeFileSync(py, "")
    const found = findPython(tmp, undefined)
    expect(found).toBe(py)
  })

  test("显式配置优先", () => {
    const custom = path.join(tmp, "custom-python")
    fs.writeFileSync(custom, "")
    expect(findPython(tmp, custom)).toBe(custom)
  })

  test("裸命令名直接返回", () => {
    expect(findPython(tmp, "python")).toBe("python")
  })
})

describe("tcpOpen / probeGateway", () => {
  let server
  let port
  afterEach(async () => {
    if (server) await new Promise((r) => server.close(r))
    server = null
  })

  test("tcpOpen 对监听端口返回 true，对关闭端口返回 false", async () => {
    server = createServer((req, res) => { res.writeHead(200); res.end("{}") })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    port = server.address().port
    expect(await tcpOpen("127.0.0.1", port)).toBe(true)
    // 找一个肯定关闭的端口：先开再关
    const s2 = createServer()
    await new Promise((r) => s2.listen(0, "127.0.0.1", r))
    const closedPort = s2.address().port
    await new Promise((r) => s2.close(r))
    expect(await tcpOpen("127.0.0.1", closedPort, 300)).toBe(false)
  })

  test("probeGateway 对 muse2api 风格（401）返回 up", async () => {
    server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ detail: "缺少 Authorization" }))
      } else {
        res.writeHead(404); res.end("{}")
      }
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    port = server.address().port
    expect(await probeGateway("127.0.0.1", port)).toBe("up")
  })

  test("probeGateway 对其他 HTTP 服务返回 other", async () => {
    server = createServer((req, res) => {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    port = server.address().port
    expect(await probeGateway("127.0.0.1", port)).toBe("other")
  })

  test("probeGateway 对关闭端口返回 down", async () => {
    const s2 = createServer()
    await new Promise((r) => s2.listen(0, "127.0.0.1", r))
    const closedPort = s2.address().port
    await new Promise((r) => s2.close(r))
    expect(await probeGateway("127.0.0.1", closedPort)).toBe("down")
  })
})

describe("gateway ensure", () => {
  let server
  let tmpDir
  afterEach(async () => {
    if (server) await new Promise((r) => server.close(r))
    server = null
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  test("端口上已有 muse2api 时 ensure 返回 up，不 spawn", async () => {
    server = createServer((req, res) => {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ detail: "unauthorized" }))
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    const port = server.address().port
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-ensure-"))
    const keeper = createGatewayKeeper({
      input: {},
      options: { gatewayDir: tmpDir },
      log: () => {},
    })
    const res = await keeper.ensure(`http://127.0.0.1:${port}`, "k")
    expect(res.state).toBe("up")
    keeper.stop()
  })

  test("端口被别的程序占用时 ensure 明确报错", async () => {
    server = createServer((req, res) => {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    const port = server.address().port
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-ensure-"))
    const keeper = createGatewayKeeper({
      input: {},
      options: { gatewayDir: tmpDir },
      log: () => {},
    })
    await expect(keeper.ensure(`http://127.0.0.1:${port}`, "k")).rejects.toThrow(/已被其他程序占用/)
    keeper.stop()
  })

  test("gatewayEnabled=false 时 ensure 返回 disabled", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-ensure-"))
    const keeper = createGatewayKeeper({
      input: {},
      options: { gatewayEnabled: false, gatewayDir: tmpDir },
      log: () => {},
    })
    const res = await keeper.ensure("http://127.0.0.1:18610", "k")
    expect(res.state).toBe("disabled")
    keeper.stop()
  })

  test("远端地址时 ensure 返回 remote，不 spawn", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-ensure-"))
    const keeper = createGatewayKeeper({
      input: {},
      options: { gatewayDir: tmpDir },
      log: () => {},
    })
    const res = await keeper.ensure("http://192.168.1.100:18610", "k")
    expect(res.state).toBe("remote")
    keeper.stop()
  })

  test("网关目录不存在时 ensure 报错并提示 gatewayDir", async () => {
    // 用一个肯定关闭的端口 + 不存在的目录
    const s2 = createServer()
    await new Promise((r) => s2.listen(0, "127.0.0.1", r))
    const closedPort = s2.address().port
    await new Promise((r) => s2.close(r))
    const keeper = createGatewayKeeper({
      input: {},
      options: { gatewayDir: path.join(os.tmpdir(), "nonexistent-muse2api-xyz") },
      log: () => {},
    })
    await expect(
      keeper.ensure(`http://127.0.0.1:${closedPort}`, "k", { waitMs: 1000 }),
    ).rejects.toThrow(/找不到 muse2api 目录/)
    keeper.stop()
  })
})
