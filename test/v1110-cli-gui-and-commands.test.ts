import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import {
  isDirectCliInvocation,
  parseFlags,
  resolveLiveOpenCodeTarget,
  runCliDoctor,
  setupOpenCodeConfig,
} from "../bin/openchamber-antigravity-acp.mjs"
import pluginEntry, { formatAcpUsageNotice } from "../src/index.js"

const REPO_ROOT = path.resolve(import.meta.dir, "..")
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
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {}
  }
})

describe("v1.11.0 CLI flag parsing, symlink entrypoint & legacy usage fallback", () => {
  test("parseFlags keeps subcommands intact after boolean flags and handles -v/-h/--", () => {
    expect(parseFlags(["--json", "doctor"])).toEqual({
      positional: ["doctor"],
      flags: { json: true },
    })
    expect(parseFlags(["--dry-run", "--local", "setup", "--mode", "plan"])).toEqual({
      positional: ["setup"],
      flags: { "dry-run": true, local: true, mode: "plan" },
    })
    expect(parseFlags(["-v", "--json"])).toEqual({
      positional: [],
      flags: { version: true, json: true },
    })
    expect(parseFlags(["doctor", "--json", "-h"])).toEqual({
      positional: ["doctor"],
      flags: { json: true, help: true },
    })
    expect(parseFlags(["setup", "--", "--not-a-flag"])).toEqual({
      positional: ["setup", "--not-a-flag"],
      flags: {},
    })
  })

  test("isDirectCliInvocation resolves symlinks so npx/bunx/node_modules/.bin invocations execute cleanly", () => {
    const cliPath = path.join(REPO_ROOT, "bin", "openchamber-antigravity-acp.mjs")
    expect(isDirectCliInvocation(cliPath, cliPath)).toBe(true)

    const dir = makeTempDir("agy-cli-symlink-")
    const linkPath = path.join(dir, "openchamber-antigravity-acp")
    let symlinkCreated = false
    try {
      fs.symlinkSync(cliPath, linkPath)
      symlinkCreated = true
    } catch {
      // Windows without symlink privilege
    }

    if (symlinkCreated) {
      expect(isDirectCliInvocation(linkPath, cliPath)).toBe(true)
      const stdout = execFileSync(process.execPath, [linkPath, "--version", "--json"], {
        encoding: "utf8",
        windowsHide: true,
      })
      const parsed = JSON.parse(stdout)
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"))
      expect(parsed).toEqual({ name: "openchamber-antigravity-acp", version: pkg.version })
    }
  })

  test("resolveLiveOpenCodeTarget rejects non-HTTP(S) schemes safely", () => {
    expect(resolveLiveOpenCodeTarget({ opencodeUrl: "ftp://127.0.0.1:49375" })).toEqual({
      explicit: true,
      invalidUrl: "ftp://127.0.0.1:49375",
    })
    expect(resolveLiveOpenCodeTarget({ opencodeUrl: "file:///etc/passwd" })).toEqual({
      explicit: true,
      invalidUrl: "file:///etc/passwd",
    })
    const valid = resolveLiveOpenCodeTarget({ opencodeUrl: "http://alice:pw@127.0.0.1:49375/" })
    expect(valid?.baseUrl).toBe("http://127.0.0.1:49375")
    expect(valid?.username).toBe("alice")
    expect(valid?.password).toBe("pw")
  })

  test("runCliDoctor falls back from unsupported `agy usage --json` to plain TSV `agy usage`", async () => {
    const dir = makeTempDir("agy-cli-tsv-fallback-")
    const cfgDir = path.join(dir, "cfg")
    setupOpenCodeConfig({ configDir: cfgDir })

    const logPath = path.join(dir, "calls.log")
    const helperPath = path.join(dir, "fake-agy.mjs")
    fs.writeFileSync(
      helperPath,
      [
        'import * as fs from "node:fs"',
        `const logPath = ${JSON.stringify(logPath)}`,
        "const args = process.argv.slice(2)",
        'fs.appendFileSync(logPath, JSON.stringify(args) + "\\n", "utf8")',
        'if (args.includes("--version")) {',
        '  process.stdout.write("1.5.9\\n")',
        "  process.exit(0)",
        "}",
        'if (args.includes("--json")) {',
        '  process.stderr.write("unknown flag: --json\\n")',
        "  process.exit(2)",
        "}",
        'process.stdout.write("Gemini\\tFive Hour\\t77%\\tin 3h\\n")',
      ].join("\n"),
      "utf8",
    )

    const isWin = process.platform === "win32"
    const agyBin = path.join(dir, isWin ? "fake-agy.cmd" : "fake-agy")
    if (isWin) {
      fs.writeFileSync(agyBin, `@echo off\r\n"${process.execPath}" "${helperPath}" %*\r\n`, "utf8")
    } else {
      fs.writeFileSync(agyBin, `#!/bin/sh\nexec "${process.execPath}" "${helperPath}" "$@"\n`, {
        mode: 0o755,
      })
    }

    const report = await runCliDoctor({
      configDir: cfgDir,
      agyBin,
      opencodeBin: agyBin,
      env: { PATH: process.env.PATH ?? "" },
    })
    const authCheck = report.checks.find((c: any) => c.id === "acp-auth")
    expect(authCheck?.status).toBe("pass")
    expect(authCheck?.detail).toContain("77%")

    const calls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
    expect(calls).toContainEqual(["usage", "--json"])
    expect(calls).toContainEqual(["usage"])
  })
})

describe("v1.11.0 Slash command escaping, /agy-doctor force flag & Desktop GUI reconnect/draft prewarm", () => {
  test("formatAcpUsageNotice escapes pipes and newlines inside Markdown table cells", () => {
    const md = formatAcpUsageNotice({
      ok: true,
      groups: [
        {
          name: "Gemini | Pro\nTier",
          description: null,
          buckets: [
            {
              id: "b1",
              name: "5h | Burst",
              window: "5h",
              remainingFraction: 0.65,
              remainingPercent: 65,
              resetTime: "2026-12-27\n18:00Z | UTC",
              description: null,
            },
          ],
        },
      ],
      rawText: "",
      error: null,
      fetchedAt: Date.now(),
    })
    const dataLine = md.split("\n").at(-1)!
    expect(dataLine).toBe(
      "| Gemini \\| Pro Tier | 5h \\| Burst | **65%** | 2026-12-27 18:00Z \\| UTC |",
    )
  })

  test("/agy-doctor accepts optional force/--fresh argument cleanly", async () => {
    const commands = new Map<string, any>()
    const notices: string[] = []
    const store = new Map<string, unknown>()

    const mockCtx: any = {
      location: { directory: "/tmp/acp-v1110-test" },
      options: {},
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) => Effect.sync(() => void store.delete(k)),
      },
      provider: {
        transform: () => Effect.void,
        reload: () => Effect.void,
      },
      model: {
        transform: () => Effect.void,
      },
      aisdk: {
        hook: () => Effect.void,
      },
      session: {
        hook: () => Effect.void,
        synthetic: (input: any) =>
          Effect.sync(() => {
            notices.push(input.text)
          }),
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-v1110-test" } }),
        update: () => Effect.void,
      },
      rpc: {
        register: () => Effect.void,
      },
      command: {
        transform: (fn: any) =>
          Effect.sync(() => {
            fn({
              add: (cmd: any) => commands.set(cmd.name, cmd),
            })
          }),
      },
      event: {
        subscribe: () => Stream.empty,
      },
    }

    const prevAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD
    const prevKey = process.env.GEMINI_API_KEY
    process.env.ANTIGRAVITY_ACP_AUTH_METHOD = "gemini-api-key"
    process.env.GEMINI_API_KEY = "test-placeholder-value"
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* (pluginEntry as any).effect(mockCtx)
            const doctorCmd = commands.get("agy-doctor")
            expect(doctorCmd).toBeDefined()
            expect(doctorCmd.description).toContain("[force]")
            yield* doctorCmd.execute({
              sessionID: "ses-doc-1",
              prompt: { text: "--fresh" },
            })
          }),
        ),
      )
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain("[Antigravity ACP] Health Diagnostics")
    } finally {
      if (prevAuth === undefined) delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD
      else process.env.ANTIGRAVITY_ACP_AUTH_METHOD = prevAuth
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = prevKey
    }
  })

  test("gui/init.ts resets stale caches on Server.Connected reconnect and prewarms draft WarmSpare", () => {
    const guiSrc = fs.readFileSync(path.join(REPO_ROOT, "gui", "init.ts"), "utf8")
    expect(guiSrc).toContain("function warmDraftSpare(")
    expect(guiSrc).toContain('rpcState("warmSession", { sessionID: "" }, directory)')
    expect(guiSrc).toContain("loaded.clear()")
    expect(guiSrc).toContain("warmedSessions.clear()")
    expect(guiSrc).toContain("warmedDraftDirs.clear()")
    expect(guiSrc).toContain("startFetch(routed.id, dir, true)")
  })
})
