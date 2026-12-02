// 网关集成测试：真实 spawn 子进程 + marker 文件，补齐 m1/m2/m3 的自动覆盖。
// 用假 python 脚本模拟 uvicorn，不依赖 fastapi/uvicorn 安装。
import { describe, test, expect, afterEach } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createGatewayKeeper, probeGateway } from "../server/gateway.mjs"
import { Muse2ApiPlugin } from "../server/index.mjs"

const FAKE_PY = `#!/usr/bin/env python3
import sys, json
from http.server import BaseHTTPRequestHandler, HTTPServer

port = 18610
args = sys.argv
for i, a in enumerate(args):
    if a == "--port" and i + 1 < len(args):
        port = int(args[i + 1])

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/v1/models":
            body = json.dumps({"detail": "unauthorized"}).encode()
            self.send_response(401)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            body = b"{}"
            self.send_response(404)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    def log_message(self, *a):
        pass

HTTPServer(("127.0.0.1", port), H).serve_forever()
`

function makeFakeGatewayDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-int-"))
  fs.mkdirSync(path.join(dir, "data", "logs"), { recursive: true })
  fs.writeFileSync(path.join(dir, "app.py"), "# fake app\n")
  const py = path.join(dir, "fake-python.py")
  fs.writeFileSync(py, FAKE_PY)
  fs.chmodSync(py, 0o755)
  return { dir, py }
}

describe("gateway 集成：真实 spawn", () => {
  let keeper = null
  let dir = null
  afterEach(() => {
    try { keeper?.stop() } catch {}
    keeper = null
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  test("ensure 能真实 spawn 子进程并等到 HTTP 就绪（m1 自动核心）", async () => {
    const fake = makeFakeGatewayDir()
    dir = fake.dir
    // 选一个空闲端口
    const { createServer } = await import("node:http")
    const s = createServer()
    await new Promise((r) => s.listen(0, "127.0.0.1", r))
    const port = s.address().port
    await new Promise((r) => s.close(r))

    keeper = createGatewayKeeper({
      input: {},
      options: {
        gatewayDir: dir,
        gatewayPython: fake.py,
        gatewayHealthIntervalMs: 60000,
      },
      log: () => {},
    })
    const res = await keeper.ensure(`http://127.0.0.1:${port}`, "k", { waitMs: 15000 })
    expect(res.state).toBe("started")
    expect(await probeGateway("127.0.0.1", port)).toBe("up")
    // PID 文件应已写入
    const pidFile = path.join(dir, "data", "logs", "gateway.pid")
    expect(fs.existsSync(pidFile)).toBe(true)
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim())
    expect(pid).toBeGreaterThan(0)
    // 日志应有 spawned/ready
    const logText = fs.readFileSync(path.join(dir, "data", "logs", "gateway-keepalive.log"), "utf8")
    expect(logText).toContain("spawned pid=")
    expect(logText).toContain("ready on")
  }, 30000)

  test("插件入口写加载标记到 gatewayDir（m2 自动核心）", async () => {
    const fake = makeFakeGatewayDir()
    dir = fake.dir
    const hooks = await Muse2ApiPlugin(
      { directory: dir, magpie: { option: () => "" } },
      { gatewayDir: dir, gatewayEnabled: false },
    )
    expect(hooks).toBeTruthy()
    const marker = path.join(dir, "data", "logs", "plugin-load-marker.log")
    expect(fs.existsSync(marker)).toBe(true)
    const text = fs.readFileSync(marker, "utf8")
    expect(text).toContain("loaded pid=")
  }, 15000)
})
