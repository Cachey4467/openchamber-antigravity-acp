import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { inflateRawSync } from "node:zlib"
import { parseManifestJson } from "@openchamber/sdk/schemas"
import {
  DEFAULT_GITHUB_SPEC,
  PACKAGE_ROOT,
  computeCrc32,
  packCompanionExtension,
  resolveOpenCodeConfigDir,
  runCli,
  runCliDoctor,
  setupOpenCodeConfig,
} from "../bin/openchamber-antigravity-acp.mjs"

const REPO_ROOT = path.resolve(import.meta.dir, "..")

describe("v0.9.0 Zero-Friction Onboarding CLI, Cold-Install Invariants & Pure-Node Extension Packager", () => {
  test("package.json enforces pacote zero-prepare invariant so `opencode plugin add github:...` succeeds in single-file OpenCode binaries", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"))
    expect(pkg.workspaces).toBeUndefined()

    // npm/pacote GitFetcher.#prepare triggers `this.npmBin` (`process.execPath`,
    // which is the `opencode` binary itself in compiled OpenCode builds) whenever
    // any of these 6 lifecycle script names are defined.
    const prepareTriggers = ["postinstall", "build", "preinstall", "install", "prepack", "prepare"]
    for (const scriptName of prepareTriggers) {
      expect(pkg.scripts?.[scriptName]).toBeUndefined()
    }

    expect(pkg.bin?.["openchamber-antigravity-acp"]).toBe("./bin/openchamber-antigravity-acp.mjs")
    expect(fs.existsSync(path.join(REPO_ROOT, "bin", "openchamber-antigravity-acp.mjs"))).toBe(true)
    expect(pkg.files).toEqual(expect.arrayContaining(["bin", "src", "gui", "extensions"]))
    expect(PACKAGE_ROOT).toBe(REPO_ROOT)
  })

  test("setupOpenCodeConfig supports --dry-run, preserves existing config, updates options idempotently, and warns on plugin symlinks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cli-setup-"))
    try {
      const cfgDir = path.join(tmpDir, "opencode-cfg")

      // 1. Dry-run writes nothing to disk
      const dry = setupOpenCodeConfig({
        configDir: cfgDir,
        mode: "ask",
        bridge: "pure",
        dryRun: true,
      })
      expect(dry.ok).toBe(true)
      expect(dry.action).toBe("added")
      expect(dry.entry).toEqual({
        package: DEFAULT_GITHUB_SPEC,
        options: { defaultMode: "default", defaultBridge: "pure-acp" },
      })
      expect(fs.existsSync(dry.configFile)).toBe(false)

      // 2. Seed existing opencode.json with unrelated providers & plugins
      fs.mkdirSync(cfgDir, { recursive: true })
      fs.writeFileSync(
        path.join(cfgDir, "opencode.json"),
        JSON.stringify(
          {
            theme: "dark",
            providers: { openai: { enabled: true } },
            plugins: ["some-other-plugin"],
          },
          null,
          2,
        ),
      )

      const added = setupOpenCodeConfig({ configDir: cfgDir })
      expect(added.action).toBe("added")
      const afterAdd = JSON.parse(fs.readFileSync(added.configFile, "utf8"))
      expect(afterAdd.theme).toBe("dark")
      expect(afterAdd.providers.openai.enabled).toBe(true)
      expect(afterAdd.plugins).toEqual(["some-other-plugin", DEFAULT_GITHUB_SPEC])

      // 3. Re-running with identical options is a no-op ("unchanged")
      const unchanged = setupOpenCodeConfig({ configDir: cfgDir })
      expect(unchanged.action).toBe("unchanged")

      // 4. Updating options upgrades string spec -> { package, options } in place
      const updated = setupOpenCodeConfig({
        configDir: cfgDir,
        mode: "accept-edits",
        bridge: "codemode",
      })
      expect(updated.action).toBe("updated")
      const afterUpdate = JSON.parse(fs.readFileSync(updated.configFile, "utf8"))
      expect(afterUpdate.plugins).toEqual([
        "some-other-plugin",
        {
          package: DEFAULT_GITHUB_SPEC,
          options: { defaultMode: "accept-edits", defaultBridge: "codemode" },
        },
      ])

      // 5. Symlink warning under plugins/ (when OS permits symlink creation)
      const pluginsDir = path.join(cfgDir, "plugins")
      const realTarget = path.join(tmpDir, "real-target")
      fs.mkdirSync(pluginsDir, { recursive: true })
      fs.mkdirSync(realTarget, { recursive: true })
      let symlinkCreated = false
      try {
        fs.symlinkSync(realTarget, path.join(pluginsDir, "openchamber-antigravity-acp"), "dir")
        symlinkCreated = true
      } catch {
        // Windows without Developer Mode may block directory symlinks
      }
      if (symlinkCreated) {
        const withWarn = setupOpenCodeConfig({ configDir: cfgDir, dryRun: true })
        expect(withWarn.warnings.length).toBe(1)
        expect(withWarn.warnings[0]).toContain("Symlink detected")
      }

      // 6. XDG / OPENCODE_CONFIG_DIR resolution precedence
      expect(
        resolveOpenCodeConfigDir(undefined, { OPENCODE_CONFIG_DIR: cfgDir }, "linux"),
      ).toBe(path.resolve(cfgDir))
      expect(
        resolveOpenCodeConfigDir(undefined, { XDG_CONFIG_HOME: tmpDir }, "linux"),
      ).toBe(path.join(path.resolve(tmpDir), "opencode"))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  test("runCliDoctor & spawned CLI subprocess evaluate healthy and missing-binary states cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cli-doc-"))
    try {
      const cfgDir = path.join(tmpDir, "cfg")
      setupOpenCodeConfig({ configDir: cfgDir, mode: "auto" })

      const fakeAgyMjs = path.join(tmpDir, "fake-agy.mjs")
      fs.writeFileSync(
        fakeAgyMjs,
        `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("1.6.4\\n")
  process.exit(0)
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({
    command: {
      data: {
        groups: [
          { name: "Gemini Models", buckets: [{ id: "g5", name: "Five Hour Limit", window: "5h", remaining_fraction: 0.88 }] }
        ]
      }
    }
  }) + "\\n")
  process.exit(0)
}
process.exit(0)
`,
        { mode: 0o755 },
      )

      const fakeOcMjs = path.join(tmpDir, "fake-oc.mjs")
      fs.writeFileSync(
        fakeOcMjs,
        '#!/usr/bin/env node\nprocess.stdout.write("opencode 2.6.7\\n")\n',
        { mode: 0o755 },
      )

      let agyBin = fakeAgyMjs
      let ocBin = fakeOcMjs
      if (process.platform === "win32") {
        agyBin = path.join(tmpDir, "fake-agy.cmd")
        fs.writeFileSync(agyBin, `@"${process.execPath}" "${fakeAgyMjs}" %*\r\n`)
        ocBin = path.join(tmpDir, "fake-oc.cmd")
        fs.writeFileSync(ocBin, `@"${process.execPath}" "${fakeOcMjs}" %*\r\n`)
      }

      const healthy = await runCliDoctor({
        configDir: cfgDir,
        agyBin,
        opencodeBin: ocBin,
        env: { PATH: process.env.PATH ?? "" },
      })
      expect(healthy.ok).toBe(true)
      expect(healthy.overall).toBe("healthy")
      expect(healthy.checks.every((c: any) => c.status === "pass")).toBe(true)

      const missing = await runCliDoctor({
        configDir: cfgDir,
        agyBin: path.join(tmpDir, "does-not-exist-agy"),
        opencodeBin: ocBin,
        env: { PATH: "" },
      })
      expect(missing.ok).toBe(false)
      expect(missing.overall).toBe("error")
      expect(missing.checks.find((c: any) => c.id === "agy-binary")?.status).toBe("fail")

      // Real subprocess execution of bin/openchamber-antigravity-acp.mjs
      const cliPath = path.join(REPO_ROOT, "bin", "openchamber-antigravity-acp.mjs")
      const stdout = execFileSync(
        process.execPath,
        [cliPath, "doctor", "--config-dir", cfgDir, "--agy-bin", agyBin, "--opencode-bin", ocBin, "--json"],
        { encoding: "utf8", windowsHide: true },
      )
      const parsedOut = JSON.parse(stdout)
      expect(parsedOut.ok).toBe(true)
      expect(parsedOut.overall).toBe("healthy")

      const helpCode = await runCli(["--help"])
      expect(helpCode).toBe(0)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  test("packCompanionExtension creates a valid, OpenChamber-compatible PKZIP archive with verified CRC-32 & manifest", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-ext-pack-"))
    try {
      const zipPath = path.join(tmpDir, "openchamber-acp-status.zip")
      const packed = packCompanionExtension({ outPath: zipPath })
      expect(packed.ok).toBe(true)
      expect(packed.files).toEqual([
        "README.md",
        "icon.svg",
        "package.json",
        "service/acp-status.js",
        "service/main.js",
      ])
      expect(fs.existsSync(zipPath)).toBe(true)

      // Walk local file headers using the exact constraints of OpenChamber's `extractZipBuffer`
      const buf = fs.readFileSync(zipPath)
      let offset = 0
      const extracted = new Map<string, Buffer>()
      while (offset + 4 <= buf.length) {
        const sig = buf.readUInt32LE(offset)
        if (sig === 0x02014b50) break // Central directory reached cleanly
        expect(sig).toBe(0x04034b50)
        const flags = buf.readUInt16LE(offset + 6)
        const method = buf.readUInt16LE(offset + 8)
        const crc = buf.readUInt32LE(offset + 14)
        const compSize = buf.readUInt32LE(offset + 18)
        const uncompSize = buf.readUInt32LE(offset + 22)
        const nameLen = buf.readUInt16LE(offset + 26)
        const extraLen = buf.readUInt16LE(offset + 28)

        // OpenChamber rejects encrypted (0x0001) and data-descriptor (0x0008) entries
        expect(flags & 0x0001).toBe(0)
        expect(flags & 0x0008).toBe(0)
        expect(method === 0 || method === 8).toBe(true)

        const nameStart = offset + 30
        const dataStart = nameStart + nameLen + extraLen
        const dataEnd = dataStart + compSize
        const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8")
        expect(name.includes("\\")).toBe(false)
        expect(name.startsWith("/")).toBe(false)

        const rawPayload = buf.subarray(dataStart, dataEnd)
        const data = method === 0 ? rawPayload : inflateRawSync(rawPayload)
        expect(data.length).toBe(uncompSize)
        expect(computeCrc32(data)).toBe(crc)
        extracted.set(name, data)
        offset = dataEnd
      }

      expect(extracted.size).toBe(5)
      const manifestRaw = extracted.get("package.json")!.toString("utf8")
      const parsedManifest = parseManifestJson(manifestRaw, { hostVersion: "2.12.0" })
      expect(parsedManifest.ok).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})
