import { spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { McpRelayServer } from "../src/mcp-relay.js"
import {
  SUDO_SECRET_ENV,
  buildSudoSecretRunInput,
  parseSudoSecretCommand,
} from "../src/sudo-secret.js"
import {
  DynamicTitleTranslator,
  cleanTranslatedTitle,
  isDuplicateSubtitle,
  shouldTranslateTitleToZh,
} from "../src/title-translator.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe("v1.10.0 sudo-secret shim & lexer hardening", () => {
  test("rewrites /usr/bin/sudo inside command substitutions and recognizes nice/stdbuf option-arg wrappers", () => {
    const subDouble = parseSudoSecretCommand({
      CommandLine: 'echo "uid=$(/usr/bin/sudo id -u)"',
    })
    expect(subDouble).toBeDefined()
    expect(subDouble?.request.parameters.args[3]).toBe('echo "uid=$(sudo id -u)"')

    const subBare = parseSudoSecretCommand({
      CommandLine: "OUT=$(/bin/sudo cat /etc/hostname)",
    })
    expect(subBare).toBeDefined()
    expect(subBare?.request.parameters.args[3]).toBe("OUT=$(sudo cat /etc/hostname)")

    const subBacktick = parseSudoSecretCommand({
      CommandLine: 'echo "`/usr/bin/sudo whoami`"',
    })
    expect(subBacktick).toBeDefined()
    expect(subBacktick?.request.parameters.args[3]).toBe('echo "`sudo whoami`"')

    expect(
      buildSudoSecretRunInput({ CommandLine: "nice -n 10 sudo systemctl reload nginx" }),
    ).toBeDefined()
    expect(
      buildSudoSecretRunInput({ CommandLine: "stdbuf -o L sudo tail -n 20 /var/log/syslog" }),
    ).toBeDefined()
    expect(
      buildSudoSecretRunInput({ CommandLine: "ionice -c 2 -n 7 sudo rsync -a /a /b" }),
    ).toBeDefined()
  })

  test.skipIf(process.platform === "win32")(
    "SUDO_ASKPASS shim stops option scanning at subcommand so sudo tail -n, sudo df -h, and $(/usr/bin/sudo ...) receive -A / SUDO_ASKPASS",
    () => {
      const dir = makeTempDir("agy-sudo-v110-")
      const fakeBin = path.join(dir, "bin")
      fs.mkdirSync(fakeBin, { recursive: true })
      const fakeSudo = path.join(fakeBin, "sudo")
      const logPath = path.join(dir, "calls.log")

      fs.writeFileSync(
        fakeSudo,
        [
          "#!/usr/bin/env python3",
          "import os, sys, subprocess",
          "args = sys.argv[1:]",
          "askpass = False",
          "while args and args[0].startswith('-'):",
          "    a = args.pop(0)",
          "    if a == '--': break",
          "    if a == '-A': askpass = True",
          "    elif a in ('-u', '-p', '-g', '-h', '-C'): args.pop(0)",
          "pw = None",
          "if askpass:",
          "    assert os.environ.get('SUDO_ASKPASS'), 'missing SUDO_ASKPASS'",
          "    pw = subprocess.check_output([os.environ['SUDO_ASKPASS'], 'Password:']).decode().rstrip('\\n')",
          "with open(os.environ['FAKE_SUDO_LOG'], 'a') as f:",
          "    f.write(f'askpass={askpass} pw_ok={pw == os.environ[\"EXPECTED_PW\"]} cmd={\" \".join(args)}\\n')",
          "print('OK:' + ' '.join(args))",
        ].join("\n"),
        { mode: 0o755 },
      )

      const pw = "v110-secret!"
      const cmd =
        'sudo tail -n 5 /var/log/syslog && sudo df -h && sudo -u postgres psql -h localhost -c "SELECT 1" && echo "sub=$(/usr/bin/sudo id -u)"'
      const req = buildSudoSecretRunInput({ CommandLine: cmd })!
      expect(req).toBeDefined()

      const res = spawnSync(req.parameters.program, [...req.parameters.args], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          [SUDO_SECRET_ENV]: pw,
          EXPECTED_PW: pw,
          FAKE_SUDO_LOG: logPath,
        },
      })

      expect(res.status).toBe(0)
      const lines = fs.readFileSync(logPath, "utf8").trim().split("\n")
      expect(lines).toEqual([
        "askpass=True pw_ok=True cmd=tail -n 5 /var/log/syslog",
        "askpass=True pw_ok=True cmd=df -h",
        "askpass=True pw_ok=True cmd=psql -h localhost -c SELECT 1",
        "askpass=True pw_ok=True cmd=id -u",
      ])
    },
  )
})

describe("v1.10.0 McpRelayServer JSON-RPC correlation, param validation & fast 413", () => {
  test("preserves request id on internal errors, validates tools/call params & id types, and fast-rejects oversized Content-Length", async () => {
    const relay = new McpRelayServer(
      {
        getTools: () => [],
        callTool: async (_sid, name) => {
          if (name === "boom") throw new Error("handler exploded")
          return { content: [{ type: "text", text: "ok" }] }
        },
      },
      { maxBodyBytes: 256 },
    )
    await relay.start()
    try {
      const url = relay.urlForSession("ses-v110")
      const headers = {
        Authorization: `Bearer ${relay.token}`,
        "Content-Type": "application/json",
      }

      // 1. Thrown handler preserves caller's JSON-RPC id (instead of id: null)
      const boomRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "req-42",
          method: "tools/call",
          params: { name: "boom", arguments: {} },
        }),
      })
      expect(boomRes.status).toBe(500)
      const boomJson = (await boomRes.json()) as any
      expect(boomJson.id).toBe("req-42")
      expect(boomJson.error.code).toBe(-32603)
      expect(boomJson.error.message).toContain("handler exploded")

      // 2. Empty tool name -> JSON-RPC -32602
      const emptyNameRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "   ", arguments: {} },
        }),
      })
      expect(emptyNameRes.status).toBe(200)
      const emptyNameJson = (await emptyNameRes.json()) as any
      expect(emptyNameJson.id).toBe(7)
      expect(emptyNameJson.error.code).toBe(-32602)

      // 3. Non-object arguments -> JSON-RPC -32602
      const badArgsRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "execute", arguments: ["not", "object"] },
        }),
      })
      const badArgsJson = (await badArgsRes.json()) as any
      expect(badArgsJson.id).toBe(8)
      expect(badArgsJson.error.code).toBe(-32602)

      // 4. Invalid JSON-RPC id type (boolean) -> HTTP 400 -32600
      const badIdRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: true, method: "ping" }),
      })
      expect(badIdRes.status).toBe(400)
      const badIdJson = (await badIdRes.json()) as any
      expect(badIdJson.id).toBeNull()
      expect(badIdJson.error.code).toBe(-32600)

      // 5. Fast-reject oversized declared Content-Length before reading body
      const port = relay.getStatus().port
      const raw413 = await new Promise<string>((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port })
        let data = ""
        sock.on("connect", () => {
          sock.write(
            [
              "POST /mcp/ses-v110 HTTP/1.1",
              "Host: 127.0.0.1",
              `Authorization: Bearer ${relay.token}`,
              "Content-Type: application/json",
              "Content-Length: 99999",
              "Connection: close",
              "",
              "{}",
            ].join("\r\n"),
          )
        })
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8")
        })
        sock.on("end", () => resolve(data))
        sock.on("error", reject)
      })
      expect(raw413).toContain("HTTP/1.1 413")
      expect(raw413).toContain("exceeded 256 bytes")
    } finally {
      await relay.stop()
    }
  })
})

describe("v1.10.0 DynamicTitleTranslator fence/thought hygiene, timeout rejection safety & bounded LCS", () => {
  test("cleanTranslatedTitle strips <thought> tags and fenced code blocks without returning literal ```", () => {
    expect(cleanTranslatedTitle("<thought>reasoning...</thought>\n修复会话锁恢复")).toBe("修复会话锁恢复")
    expect(cleanTranslatedTitle("<thought>unclosed reasoning")).toBeUndefined()
    expect(cleanTranslatedTitle("```\n修复 MCP Relay 异常关联\n```")).toBe("修复 MCP Relay 异常关联")
    expect(cleanTranslatedTitle("```text\n排查 Windows 路径发现\n```")).toBe("排查 Windows 路径发现")
    expect(cleanTranslatedTitle("```\n```")).toBeUndefined()
  })

  test("shouldTranslateTitleToZh skips already-Chinese titles with [topic] prefixes and tech identifiers", () => {
    expect(shouldTranslateTitleToZh("[ACP] 修复 OpenCode MCP Relay 连接泄漏")).toBe(false)
    expect(shouldTranslateTitleToZh("优化 Windows cmd.exe 批处理安全校验")).toBe(false)
    expect(shouldTranslateTitleToZh("[ACP] Fix OpenCode MCP Relay leak")).toBe(true)
  })

  test("isDuplicateSubtitle stays fast on multi-kilobyte inputs and timeout swallows late rejections cleanly", async () => {
    const longA = "a".repeat(2_000)
    const longB = "b".repeat(2_000)
    const start = Date.now()
    expect(isDuplicateSubtitle(longA, longB)).toBe(false)
    expect(Date.now() - start).toBeLessThan(150)

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      const mockCtx = {
        model: {
          list: () =>
            Effect.succeed({
              data: [{ providerID: "opencode", id: "hy4-flash-free", type: "chat" }],
            }),
        },
        experimental: {
          generate: {
            text: () =>
              Effect.tryPromise({
                try: () =>
                  new Promise<never>((_, reject) => {
                    setTimeout(() => reject(new Error("late upstream failure after timeout")), 35)
                  }),
                catch: (e) => e as Error,
              }),
          },
        },
      } as any

      const translator = new DynamicTitleTranslator(mockCtx, {
        enabled: true,
        timeoutMs: 10,
        maxAttempts: 1,
      })
      const out = await translator.translate("Fix MCP relay correlation bug")
      expect(out).toBe("Fix MCP relay correlation bug")
      // Allow the late promise rejection timer to fire and confirm zero unhandledRejection events
      await new Promise((r) => setTimeout(r, 70))
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})
