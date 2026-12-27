import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  AcpProcess,
  buildWindowsSpawnInvocation,
  parseAgyUsageOutput,
  queryAgyQuotaUsage,
  resolveAgyBinary,
} from "../src/acp-client.js"
import { buildAcpPromptBlocks, buildThinAcpPromptBlocks, fileDataToBase64 } from "../src/history-sanitizer.js"
import {
  buildExecInvocation,
  resolveLocalAgyBinary,
} from "../extensions/openchamber-acp-status/service/acp-status.js"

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

describe("v1.9.0 Windows binary discovery & batch-shim safety", () => {
  test("resolveAgyBinary and resolveLocalAgyBinary handle mixed-case Windows Path and agy.bat/agy.cmd", () => {
    const binDir = makeTempDir("agy-win-path-")
    const batPath = path.join(binDir, "agy.bat")
    fs.writeFileSync(batPath, "@echo off\r\n", "utf8")

    const env = { Path: binDir } as NodeJS.ProcessEnv
    expect(resolveAgyBinary(env, "win32")).toBe(batPath)
    expect(resolveLocalAgyBinary("", env, "win32")).toBe(batPath)

    const localAppData = makeTempDir("agy-win-localappdata-")
    const appBin = path.join(localAppData, "Programs", "Antigravity", "bin")
    fs.mkdirSync(appBin, { recursive: true })
    const cmdPath = path.join(appBin, "agy.cmd")
    fs.writeFileSync(cmdPath, "@echo off\r\n", "utf8")

    const fallbackEnv = { LocalAppData: localAppData, Path: "" } as NodeJS.ProcessEnv
    expect(resolveAgyBinary(fallbackEnv, "win32")).toBe(cmdPath)
    expect(resolveLocalAgyBinary("", fallbackEnv, "win32")).toBe(cmdPath)
  })

  test("buildWindowsSpawnInvocation and buildExecInvocation reject control newlines and NULs for .cmd/.bat", () => {
    expect(() =>
      buildWindowsSpawnInvocation("C:\\tools\\agy.cmd", ["usage", "safe\r\ncalc"], "win32"),
    ).toThrow(/newline or NUL/i)
    expect(() =>
      buildWindowsSpawnInvocation("C:\\tools\\agy.bat", ["acp\n--stdio"], "win32"),
    ).toThrow(/newline or NUL/i)
    expect(() =>
      buildWindowsSpawnInvocation("C:\\tools\\agy.cmd\0.exe", ["usage"], "win32"),
    ).not.toThrow()
    expect(() =>
      buildWindowsSpawnInvocation("C:\\tools\\agy.cmd", ["usage\0--json"], "win32"),
    ).toThrow(/newline or NUL/i)

    expect(() =>
      buildExecInvocation("C:\\tools\\agy.cmd", ["usage\ncalc"], "win32"),
    ).toThrow(/newline or NUL/i)
    expect(() =>
      buildExecInvocation("C:\\tools\\agy.bat", ["usage", "foo\rbar"], "win32"),
    ).toThrow(/newline or NUL/i)

    const okPlugin = buildWindowsSpawnInvocation(
      "C:\\Program Files\\Antigravity\\agy.cmd",
      ["usage", "--json"],
      "win32",
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    )
    expect(okPlugin.command).toBe("C:\\Windows\\System32\\cmd.exe")
    expect(okPlugin.windowsVerbatimArguments).toBe(true)

    const okExt = buildExecInvocation(
      "C:\\Program Files\\Antigravity\\agy.cmd",
      ["usage", "--json"],
      "win32",
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    )
    expect(okExt.file).toBe("C:\\Windows\\System32\\cmd.exe")
    expect(okExt.options.windowsVerbatimArguments).toBe(true)
  })
})

describe("v1.9.0 agy usage JSON schema flexibility & legacy TSV fallback", () => {
  test("parseAgyUsageOutput accepts top-level groups and camelCase bucket fields", () => {
    const raw = JSON.stringify({
      groups: [
        {
          name: "Gemini",
          buckets: [
            {
              id: "g-5h",
              name: "Five Hour",
              window: "5h",
              remainingFraction: 0.72,
              resetTime: "2026-12-27T18:00:00Z",
            },
          ],
        },
        {
          name: "Claude / GPT",
          buckets: [
            {
              id: "c-wk",
              name: "Weekly",
              window: "weekly",
              remainingPercent: 45,
              resetTime: "2027-01-01T00:00:00Z",
            },
          ],
        },
      ],
    })

    const parsed = parseAgyUsageOutput(raw, 1700000000000)
    expect(parsed.ok).toBe(true)
    expect(parsed.groups).toHaveLength(2)
    expect(parsed.groups[0]!.buckets[0]!.remainingPercent).toBe(72)
    expect(parsed.groups[0]!.buckets[0]!.resetTime).toBe("2026-12-27T18:00:00Z")
    expect(parsed.groups[1]!.buckets[0]!.remainingPercent).toBe(45)
    expect(parsed.groups[1]!.buckets[0]!.remainingFraction).toBeCloseTo(0.45, 5)
  })

  test("queryAgyQuotaUsage falls back from unsupported --json flag to plain TSV usage", async () => {
    const dir = makeTempDir("agy-usage-fallback-")
    const logPath = path.join(dir, "invocations.log")
    const helperPath = path.join(dir, "fake-agy.mjs")
    fs.writeFileSync(
      helperPath,
      [
        'import * as fs from "node:fs"',
        `const logPath = ${JSON.stringify(logPath)}`,
        "const args = process.argv.slice(2)",
        'fs.appendFileSync(logPath, JSON.stringify(args) + "\\n", "utf8")',
        'if (args.includes("--json")) {',
        '  process.stderr.write("unknown flag: --json\\n")',
        "  process.exit(2)",
        "}",
        'process.stdout.write("Gemini\\tFive Hour\\t88%\\tin 2h\\nClaude / GPT\\tWeekly\\t64%\\tin 4d\\n")',
      ].join("\n"),
      "utf8",
    )

    const isWin = process.platform === "win32"
    const scriptPath = path.join(dir, isWin ? "fake-agy.cmd" : "fake-agy")
    if (isWin) {
      fs.writeFileSync(
        scriptPath,
        `@echo off\r\n"${process.execPath}" "${helperPath}" %*\r\n`,
        "utf8",
      )
    } else {
      fs.writeFileSync(
        scriptPath,
        `#!/bin/sh\nexec "${process.execPath}" "${helperPath}" "$@"\n`,
        { mode: 0o755 },
      )
    }

    const res = await queryAgyQuotaUsage({ binaryPath: scriptPath, timeoutMs: 8_000 })
    expect(res.ok).toBe(true)
    expect(res.groups.length).toBeGreaterThanOrEqual(2)
    expect(res.groups[0]!.name).toBe("Gemini")
    expect(res.groups[0]!.buckets[0]!.remainingPercent).toBe(88)
    expect(res.groups[0]!.buckets[0]!.window).toBe("5h")
    expect(res.groups[1]!.name).toBe("Claude / GPT")
    expect(res.groups[1]!.buckets[0]!.remainingPercent).toBe(64)

    const calls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
    expect(calls).toEqual([["usage", "--json"], ["usage"]])
  })
})

describe("v1.9.0 AcpProcess async stdin write failure propagation", () => {
  test("async stdin.write callback error rejects pending RPC immediately via failOnStdinBroken", async () => {
    const proc = Object.create(AcpProcess.prototype) as any
    proc.closed = false
    proc.nextId = 1
    proc.pending = new Map()
    proc.inactivityPauses = 0
    proc.inFlightNativeTools = new Set()
    proc.proc = {
      exitCode: null,
      signalCode: null,
      stdin: Object.assign(new EventEmitter(), {
        writable: true,
        destroyed: false,
        write(_chunk: string, cb?: (err?: Error | null) => void) {
          queueMicrotask(() => cb?.(new Error("EPIPE async broken pipe")))
          return true
        },
      }),
    }

    await expect(proc.request("session/prompt", { sessionId: "s1" }, 30_000)).rejects.toThrow(
      /EPIPE async broken pipe/,
    )
    expect(proc.isClosed).toBe(true)
  })
})

describe("v1.9.0 multimodal URL data: URIs and MIME normalization", () => {
  const validPngB64 = Buffer.from("fake-png-binary-payload-for-test-1234").toString("base64")

  test("fileDataToBase64 supports URL data: objects and case-insensitive RFC 2397 headers while rejecting http/bad payloads", () => {
    expect(fileDataToBase64(new URL(`data:image/png;base64,${validPngB64}`))).toBe(validPngB64)
    expect(fileDataToBase64(new URL(`DATA:IMAGE/PNG;BASE64,${validPngB64}`))).toBe(validPngB64)
    expect(fileDataToBase64(`DATA:image/jpeg;charset=utf-8;BASE64,${validPngB64}`)).toBe(validPngB64)
    expect(fileDataToBase64(new URL("https://example.com/photo.png"))).toBeUndefined()
    expect(fileDataToBase64(new URL("data:image/png;base64,not valid!"))).toBeUndefined()
    expect(fileDataToBase64("DATA:image/png;BASE64,not base64!")).toBeUndefined()
  })

  test("buildThinAcpPromptBlocks and buildAcpPromptBlocks normalize uppercase and parameterized image/audio media types", () => {
    const thinBlocks = buildThinAcpPromptBlocks([
      {
        role: "user",
        content: [
          { type: "text", text: "inspect media" },
          {
            type: "file",
            data: new URL(`DATA:IMAGE/PNG;BASE64,${validPngB64}`),
            mediaType: "IMAGE/PNG; charset=utf-8",
            filename: "diagram.png",
          },
          {
            type: "file",
            data: Buffer.from("fake-wav-audio-bytes-1234567890"),
            mediaType: " Audio/WAV ; codecs=1 ",
            filename: "clip.wav",
          },
        ],
      },
    ] as any)

    const img = thinBlocks.find((b) => b.type === "image") as any
    const audio = thinBlocks.find((b) => b.type === "audio") as any
    expect(img).toBeDefined()
    expect(img.mimeType).toBe("image/png")
    expect(img.data).toBe(validPngB64)
    expect(audio).toBeDefined()
    expect(audio.mimeType).toBe("audio/wav")

    const legacyBlocks = buildAcpPromptBlocks([
      {
        role: "user",
        content: [
          {
            type: "file",
            data: `DATA:image/webp;BASE64,${validPngB64}`,
            mediaType: "IMAGE/WEBP; quality=80",
            filename: "shot.webp",
          },
        ],
      },
    ] as any)
    expect(legacyBlocks).toEqual([{ type: "image", data: validPngB64, mimeType: "image/webp" }])
  })
})
