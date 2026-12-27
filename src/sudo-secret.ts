export const SUDO_SECRET_ENV = "SUDO_PASSWORD" as const

export interface SudoSecretRunParameters {
  readonly program: "bash"
  readonly args: readonly ["-c", string, "openchamber-sudo", string]
  readonly reason: string
  readonly inputs: readonly [
    {
      readonly env: typeof SUDO_SECRET_ENV
      readonly label: string
    },
  ]
}

export interface SudoSecretRunInput {
  readonly action: "secret.run"
  readonly parameters: SudoSecretRunParameters
}

export interface ParsedSudoSecretCommand {
  readonly command: string
  readonly request: SudoSecretRunInput
}

/**
 * Static bash wrapper that executes `$1` without ever exposing `SUDO_PASSWORD`
 * in child environments or consuming `stdin`.
 *
 * 1. Captures `SUDO_PASSWORD` and immediately `unset`s it from the environment.
 * 2. Writes a `0700` askpass helper and a `PATH`-prepended `sudo` shim inside an
 *    ephemeral `0700` tmpfs directory (`/dev/shm` preferred, `/tmp` fallback)
 *    cleaned unconditionally on `EXIT INT TERM HUP`.
 * 3. Invokes `real_sudo -A` via `SUDO_ASKPASS` only for interactive `sudo`
 *    calls, preserving `stdin` even when credentials are cached or piped.
 */
const SUDO_ASKPASS_WRAPPER_SCRIPT = [
  "set -eu",
  'pw="${SUDO_PASSWORD-}"',
  "unset SUDO_PASSWORD",
  'real_sudo="$(command -v sudo || true)"',
  'if [ -z "$real_sudo" ]; then echo "sudo: command not found" >&2; exit 127; fi',
  'd="$(umask 077 && mktemp -d /dev/shm/oc-sudo.XXXXXX 2>/dev/null || (umask 077 && mktemp -d "${TMPDIR:-/tmp}/oc-sudo.XXXXXX"))"',
  'cleanup() { rm -rf "$d"; }',
  "trap cleanup EXIT INT TERM HUP",
  "umask 077",
  'printf \'%s\\n\' "$pw" > "$d/pw"',
  "unset pw",
  'printf \'%s\\n\' "$real_sudo" > "$d/real_sudo"',
  'mkdir -p "$d/bin"',
  "cat > \"$d/askpass\" <<'EOF'",
  "#!/bin/sh",
  'd="${0%/*}"',
  'exec cat "$d/pw"',
  "EOF",
  "cat > \"$d/bin/sudo\" <<'EOF'",
  "#!/bin/sh",
  'd="${0%/*}/.."',
  'real_sudo="$(cat "$d/real_sudo")"',
  'if [ "$#" -eq 0 ]; then exec "$real_sudo"; fi',
  'if [ "$#" -eq 1 ]; then',
  '  case "$1" in',
  "    -K|--remove-timestamp|-k|--reset-timestamp|-V|--version|-h|--help)",
  '      exec "$real_sudo" "$@"',
  "      ;;",
  "  esac",
  "fi",
  'skip_next=0',
  'for a in "$@"; do',
  '  if [ "$skip_next" -eq 1 ]; then',
  '    skip_next=0',
  '    continue',
  '  fi',
  '  case "$a" in',
  '    --)',
  '      break',
  '      ;;',
  '    -n|--non-interactive|-K|--remove-timestamp|-V|--version|--help)',
  '      exec "$real_sudo" "$@"',
  '      ;;',
  '    -[nKV]*|-[AEHbiklmPsSv][nKV]*|-[AEHbiklmPsSv][AEHbiklmPsSv][nKV]*)',
  '      exec "$real_sudo" "$@"',
  '      ;;',
  '    -C|-D|-g|-h|-p|-R|-r|-t|-T|-U|-u|--close-from|--chdir|--group|--host|--prompt|--chroot|--role|--type|--command-timeout|--other-user|--user)',
  '      skip_next=1',
  '      ;;',
  '    -*)',
  '      ;;',
  '    *)',
  '      break',
  '      ;;',
  '  esac',
  'done',
  'SUDO_ASKPASS="$d/askpass" exec "$real_sudo" -A "$@"',
  "EOF",
  'chmod 700 "$d/askpass" "$d/bin/sudo"',
  'PATH="$d/bin:$PATH"',
  "export PATH",
  "set +e",
  'bash -c "$1"',
  "rc=$?",
  'exit "$rc"',
].join("\n")

interface ShellToken {
  readonly kind: "word" | "sep" | "redir"
  readonly value: string
  readonly quoted: boolean
  readonly start: number
  readonly end: number
  readonly substitutions?: ReadonlyArray<{ readonly expr: string; readonly offset: number }>
}

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/

const SIMPLE_WRAPPERS = new Set(["exec", "nohup", "time", "nice", "setsid", "stdbuf", "ionice", "chrt"])

const SIMPLE_WRAPPER_OPTS_WITH_ARG: Readonly<Record<string, ReadonlySet<string>>> = {
  nice: new Set(["-n", "--adjustment"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "-P", "-u"]),
}

const ENV_OPTS_WITH_ARG = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-a", "--argv0"])

const TIMEOUT_OPTS_WITH_ARG = new Set(["-k", "--kill-after", "-s", "--signal"])

const SUDO_OPTS_WITH_ARG = new Set([
  "-C",
  "--close-from",
  "-D",
  "--chdir",
  "-g",
  "--group",
  "-p",
  "--prompt",
  "-R",
  "--chroot",
  "-r",
  "--role",
  "-t",
  "--type",
  "-T",
  "--command-timeout",
  "-U",
  "--other-user",
  "-u",
  "--user",
])

function isSudoBinaryToken(value: string): boolean {
  return value === "sudo" || value === "/usr/bin/sudo" || value === "/bin/sudo"
}

function scanBalancedCommandSub(input: string, openParenIdx: number): number {
  const len = input.length
  let depth = 1
  let i = openParenIdx + 1
  while (i < len && depth > 0) {
    const ch = input[i]
    if (ch === "\\") {
      i += 2
      continue
    }
    if (ch === "'") {
      i++
      while (i < len && input[i] !== "'") i++
      if (i < len) i++
      continue
    }
    if (ch === '"') {
      i++
      while (i < len && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < len) {
          i += 2
          continue
        }
        i++
      }
      if (i < len) i++
      continue
    }
    if (ch === "(") depth++
    else if (ch === ")") depth--
    i++
  }
  return i
}

function tokenizeShell(input: string): ShellToken[] {
  const tokens: ShellToken[] = []
  const len = input.length
  let i = 0

  while (i < len) {
    const ch = input[i]

    if (ch === " " || ch === "\t" || ch === "\r") {
      i++
      continue
    }

    if (ch === "\n") {
      tokens.push({ kind: "sep", value: "\n", quoted: false, start: i, end: i + 1 })
      i++
      continue
    }

    if (ch === "#") {
      while (i < len && input[i] !== "\n") i++
      continue
    }

    if (ch === ";" || ch === "(" || ch === ")") {
      const start = i
      if (ch === ";" && input[i + 1] === ";") i += 2
      else i++
      tokens.push({ kind: "sep", value: input.slice(start, i), quoted: false, start, end: i })
      continue
    }

    if (ch === "|" || ch === "&") {
      const start = i
      if (ch === "&" && (input[i + 1] === ">" || input[i + 1] === "<")) {
        i += 2
        if (input[i] === ">") i++
        tokens.push({ kind: "redir", value: input.slice(start, i), quoted: false, start, end: i })
        continue
      }
      if (input[i + 1] === ch || (ch === "|" && input[i + 1] === "&")) {
        i += 2
      } else {
        i++
      }
      tokens.push({ kind: "sep", value: input.slice(start, i), quoted: false, start, end: i })
      continue
    }

    if (ch === "<" || ch === ">") {
      const start = i
      if (ch === "<" && input[i + 1] === "<" && input[i + 2] === "<") {
        i += 3
      } else if (
        (ch === "<" && (input[i + 1] === "<" || input[i + 1] === "&" || input[i + 1] === ">")) ||
        (ch === ">" && (input[i + 1] === ">" || input[i + 1] === "&" || input[i + 1] === "|"))
      ) {
        i += 2
        if (input[start] === "<" && input[start + 1] === "<" && input[i] === "-") i++
      } else {
        i++
      }
      tokens.push({ kind: "redir", value: input.slice(start, i), quoted: false, start, end: i })
      continue
    }

    // Check numeric file-descriptor prefix on redirection (e.g. `2>/dev/null`, `2>&1`)
    if (ch >= "0" && ch <= "9") {
      let j = i
      while (j < len && input[j] >= "0" && input[j] <= "9") j++
      if (input[j] === "<" || input[j] === ">") {
        const start = i
        i = j + 1
        if (input[i] === ">" || input[i] === "<" || input[i] === "&" || input[i] === "|") i++
        tokens.push({ kind: "redir", value: input.slice(start, i), quoted: false, start, end: i })
        continue
      }
    }

    // Parse a word token (handling single quotes, ANSI-C $'...', double quotes, escapes, and $(...) / `...` command substitutions)
    const start = i
    let value = ""
    let quoted = false
    const substitutions: Array<{ readonly expr: string; readonly offset: number }> = []

    while (i < len) {
      const c = input[i]
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === "(" ||
        c === ")" ||
        c === "<" ||
        c === ">"
      ) {
        break
      }

      if (c === "\\") {
        if (i + 1 < len && input[i + 1] === "\n") {
          i += 2
          continue
        }
        quoted = true
        if (i + 1 < len) {
          value += input[i + 1]
          i += 2
        } else {
          i++
        }
        continue
      }

      if (c === "'" || (c === "$" && input[i + 1] === "'")) {
        const ansi = c === "$"
        quoted = true
        i += ansi ? 2 : 1
        while (i < len && input[i] !== "'") {
          if (ansi && input[i] === "\\" && i + 1 < len) {
            value += input[i + 1]
            i += 2
          } else {
            value += input[i]
            i++
          }
        }
        if (i < len && input[i] === "'") i++
        continue
      }

      if (c === "`") {
        quoted = true
        i++
        const subOffset = i
        let expr = ""
        while (i < len && input[i] !== "`") {
          if (input[i] === "\\" && i + 1 < len && (input[i + 1] === "`" || input[i + 1] === "\\" || input[i + 1] === "$")) {
            expr += input[i + 1]
            i += 2
            continue
          }
          expr += input[i]
          i++
        }
        substitutions.push({ expr, offset: subOffset })
        value += `\`${expr}\``
        if (i < len && input[i] === "`") i++
        continue
      }

      if (c === '"') {
        quoted = true
        i++
        while (i < len && input[i] !== '"') {
          if (input[i] === "\\" && i + 1 < len) {
            const next = input[i + 1]
            if (next === "\n") {
              i += 2
              continue
            }
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              value += next
              i += 2
              continue
            }
          }
          if (input[i] === "$" && input[i + 1] === "(") {
            const afterClose = scanBalancedCommandSub(input, i + 1)
            const innerOffset = i + 2
            const innerEnd = afterClose > innerOffset && input[afterClose - 1] === ")" ? afterClose - 1 : afterClose
            const innerExpr = input.slice(innerOffset, innerEnd)
            substitutions.push({ expr: innerExpr, offset: innerOffset })
            value += input.slice(i, afterClose)
            i = afterClose
            continue
          }
          if (input[i] === "`") {
            i++
            const subOffset = i
            let expr = ""
            while (i < len && input[i] !== "`") {
              if (
                input[i] === "\\" &&
                i + 1 < len &&
                (input[i + 1] === "`" || input[i + 1] === "\\" || input[i + 1] === "$" || input[i + 1] === '"')
              ) {
                expr += input[i + 1]
                i += 2
                continue
              }
              expr += input[i]
              i++
            }
            substitutions.push({ expr, offset: subOffset })
            value += `\`${expr}\``
            if (i < len && input[i] === "`") i++
            continue
          }
          value += input[i]
          i++
        }
        if (i < len && input[i] === '"') i++
        continue
      }

      // `$()` command substitution inside or outside a word: split out `$(` as a separator so inner commands are scanned too
      if (c === "$" && input[i + 1] === "(") {
        if (value.length > 0 || quoted) {
          break
        }
        tokens.push({ kind: "sep", value: "$(", quoted: false, start: i, end: i + 2 })
        i += 2
        value = ""
        break
      }

      value += c
      i++
    }

    if (value.length > 0 || quoted) {
      tokens.push({
        kind: "word",
        value,
        quoted,
        start,
        end: i,
        ...(substitutions.length > 0 ? { substitutions } : {}),
      })
    }
  }

  return tokens
}

/**
 * Evaluates a single `sudo` invocation starting after the `sudo` command token
 * (within the current simple command, up to the next separator).
 * Returns true if this `sudo` call can interactively prompt for a password.
 */
function isInteractiveSudoInvocation(args: readonly ShellToken[]): boolean {
  if (args.length === 0) return false

  if (args.length === 1) {
    const only = args[0].value
    if (
      only === "-K" ||
      only === "--remove-timestamp" ||
      only === "-k" ||
      only === "--reset-timestamp" ||
      only === "-V" ||
      only === "--version" ||
      only === "-h" ||
      only === "--help" ||
      only === "-n" ||
      only === "--non-interactive"
    ) {
      return false
    }
  }

  let sawActionFlag = false
  let sawSubcommand = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i].value

    if (arg === "--") {
      sawSubcommand = i + 1 < args.length
      break
    }

    if (!arg.startsWith("-") || arg === "-") {
      sawSubcommand = true
      break
    }

    if (
      arg === "-n" ||
      arg === "--non-interactive" ||
      arg === "-K" ||
      arg === "--remove-timestamp" ||
      arg === "-V" ||
      arg === "--version" ||
      arg === "--help"
    ) {
      return false
    }

    if (arg === "-h") {
      // `sudo -h` alone is help; `sudo -h <host> <cmd>` specifies host
      if (i + 2 >= args.length) return false
      i++
      continue
    }

    if (SUDO_OPTS_WITH_ARG.has(arg)) {
      i++
      continue
    }

    if (/^--(close-from|chdir|group|host|prompt|chroot|role|type|command-timeout|other-user|user)=/.test(arg)) {
      continue
    }

    if (
      arg === "-l" ||
      arg === "--list" ||
      arg === "-v" ||
      arg === "--validate" ||
      arg === "-s" ||
      arg === "--shell" ||
      arg === "-i" ||
      arg === "--login" ||
      arg === "-e" ||
      arg === "--edit"
    ) {
      sawActionFlag = true
      continue
    }

    // Bundled short options such as `-En`, `-nu`, `-S`, `-E`, `-H`
    if (/^-[A-Za-z0-9]+$/.test(arg)) {
      const letters = arg.slice(1)
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k]
        if (ch === "n" || ch === "K" || ch === "V") {
          return false
        }
        if (ch === "l" || ch === "v" || ch === "s" || ch === "i" || ch === "e") {
          sawActionFlag = true
        }
        // Options in bundle that consume either the remainder of the bundle or the next token
        if ("CDgpRrtTUu".includes(ch)) {
          if (k === letters.length - 1) {
            i++
          }
          break
        }
      }
    }
  }

  return sawSubcommand || sawActionFlag
}

interface SudoAnalysis {
  readonly interactive: boolean
  readonly normalizedCommand: string
  readonly absoluteSudoSpans: ReadonlyArray<{ readonly start: number; readonly end: number }>
}

function analyzeSudoCommand(command: string): SudoAnalysis {
  const tokens = tokenizeShell(command)
  let expectCommand = true
  let skipRedirTarget = false
  let wrapperMode: "none" | "env" | "command" | "simple" | "timeout_opts" | "timeout_dur" = "none"
  let activeSimpleWrapper = ""
  let skipOptionValue = false
  let interactive = false
  const absoluteSudoSpans: Array<{ readonly start: number; readonly end: number }> = []

  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.substitutions) {
      for (const sub of tok.substitutions) {
        const inner = analyzeSudoCommand(sub.expr)
        if (inner.interactive) {
          interactive = true
          for (const span of inner.absoluteSudoSpans) {
            const absStart = sub.offset + span.start
            const absEnd = sub.offset + span.end
            const slice = command.slice(absStart, absEnd)
            if (slice === "/usr/bin/sudo" || slice === "/bin/sudo") {
              absoluteSudoSpans.push({ start: absStart, end: absEnd })
            }
          }
        }
      }
    }

    if (tok.kind === "sep") {
      expectCommand = true
      skipRedirTarget = false
      wrapperMode = "none"
      activeSimpleWrapper = ""
      skipOptionValue = false
      idx++
      continue
    }

    if (tok.kind === "redir") {
      skipRedirTarget = true
      idx++
      continue
    }

    if (skipRedirTarget) {
      skipRedirTarget = false
      idx++
      continue
    }

    if (!expectCommand) {
      idx++
      continue
    }

    if (skipOptionValue) {
      skipOptionValue = false
      idx++
      continue
    }

    const val = tok.value

    if (wrapperMode === "none") {
      if ((val === "{" || val === "}" || val === "!" || val === "then" || val === "do" || val === "else" || val === "elif") && !tok.quoted) {
        idx++
        continue
      }
      if (!tok.quoted && ASSIGNMENT_RE.test(val)) {
        idx++
        continue
      }
    }

    if (wrapperMode === "env") {
      if (val === "--") {
        wrapperMode = "none"
        idx++
        continue
      }
      if (ENV_OPTS_WITH_ARG.has(val)) {
        skipOptionValue = true
        idx++
        continue
      }
      if (val.startsWith("-") || (!tok.quoted && ASSIGNMENT_RE.test(val))) {
        idx++
        continue
      }
      wrapperMode = "none"
    } else if (wrapperMode === "command") {
      if (val === "--") {
        wrapperMode = "none"
        idx++
        continue
      }
      if (val === "-v" || val === "-V" || /^-[p]+?[vV]/.test(val) || /^-[vV]/.test(val)) {
        // `command -v sudo` / `command -V sudo` only queries PATH
        expectCommand = false
        wrapperMode = "none"
        idx++
        continue
      }
      if (val.startsWith("-")) {
        idx++
        continue
      }
      wrapperMode = "none"
    } else if (wrapperMode === "simple") {
      if (val === "--") {
        wrapperMode = "none"
        activeSimpleWrapper = ""
        idx++
        continue
      }
      if (SIMPLE_WRAPPER_OPTS_WITH_ARG[activeSimpleWrapper]?.has(val)) {
        skipOptionValue = true
        idx++
        continue
      }
      if (val.startsWith("-")) {
        idx++
        continue
      }
      wrapperMode = "none"
      activeSimpleWrapper = ""
    } else if (wrapperMode === "timeout_opts") {
      if (val === "--") {
        wrapperMode = "timeout_dur"
        idx++
        continue
      }
      if (TIMEOUT_OPTS_WITH_ARG.has(val)) {
        skipOptionValue = true
        idx++
        continue
      }
      if (val.startsWith("-")) {
        idx++
        continue
      }
      // This non-flag token is the timeout duration; the next token is the command
      wrapperMode = "none"
      idx++
      continue
    } else if (wrapperMode === "timeout_dur") {
      wrapperMode = "none"
      idx++
      continue
    }

    if (val === "env") {
      wrapperMode = "env"
      idx++
      continue
    }
    if (val === "command") {
      wrapperMode = "command"
      idx++
      continue
    }
    if (val === "timeout") {
      wrapperMode = "timeout_opts"
      idx++
      continue
    }
    if (SIMPLE_WRAPPERS.has(val)) {
      wrapperMode = "simple"
      activeSimpleWrapper = val
      idx++
      continue
    }

    if (isSudoBinaryToken(val)) {
      // Collect arguments to this sudo invocation up to the next separator (skipping redirections + targets)
      const sudoArgs: ShellToken[] = []
      let j = idx + 1
      let skipNextRedirWord = false
      while (j < tokens.length && tokens[j].kind !== "sep") {
        if (tokens[j].kind === "redir") {
          skipNextRedirWord = true
          j++
          continue
        }
        if (skipNextRedirWord) {
          skipNextRedirWord = false
          j++
          continue
        }
        sudoArgs.push(tokens[j])
        j++
      }

      if (isInteractiveSudoInvocation(sudoArgs)) {
        interactive = true
        if ((val === "/usr/bin/sudo" || val === "/bin/sudo") && !tok.quoted) {
          absoluteSudoSpans.push({ start: tok.start, end: tok.end })
        }
      }
      expectCommand = false
      idx = j
      continue
    }

    expectCommand = false
    idx++
  }

  if (!interactive) {
    return { interactive: false, normalizedCommand: command, absoluteSudoSpans: [] }
  }

  if (absoluteSudoSpans.length === 0) {
    return { interactive: true, normalizedCommand: command, absoluteSudoSpans: [] }
  }

  const orderedSpans = [...absoluteSudoSpans].sort((a, b) => a.start - b.start)
  let normalized = command
  for (let s = orderedSpans.length - 1; s >= 0; s--) {
    const span = orderedSpans[s]
    normalized = `${normalized.slice(0, span.start)}sudo${normalized.slice(span.end)}`
  }
  return { interactive: true, normalizedCommand: normalized, absoluteSudoSpans: orderedSpans }
}

export function readCommandLineFromToolInput(rawInput: unknown): string | undefined {
  let input: any = rawInput
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (!trimmed) return undefined
    try {
      input = JSON.parse(trimmed)
    } catch {
      return trimmed
    }
  }
  if (!input || typeof input !== "object") return undefined

  for (const key of ["CommandLine", "command", "cmd", "Command"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

function summarizeSudoReason(command: string): string {
  const singleLine = command.replace(/\s+/g, " ").trim()
  const preview = singleLine.length > 240 ? `${singleLine.slice(0, 237)}...` : singleLine
  return `执行需要 sudo 权限的命令：${preview}（密码仅通过私有 SUDO_ASKPASS 传给 sudo，不进入聊天、模型上下文或子进程环境变量）。`
}

/**
 * Parses a native command tool input and returns a canonical OpenChamber
 * `openchamber_secret` (`secret.run`) payload when the command contains at
 * least one interactive `sudo` invocation.
 */
export function parseSudoSecretCommand(rawInput: unknown): ParsedSudoSecretCommand | undefined {
  const command = readCommandLineFromToolInput(rawInput)
  if (!command) return undefined

  const analysis = analyzeSudoCommand(command)
  if (!analysis.interactive) return undefined

  return {
    command,
    request: {
      action: "secret.run",
      parameters: {
        program: "bash",
        args: ["-c", SUDO_ASKPASS_WRAPPER_SCRIPT, "openchamber-sudo", analysis.normalizedCommand],
        reason: summarizeSudoReason(command),
        inputs: [
          {
            env: SUDO_SECRET_ENV,
            label: "Linux sudo 密码",
          },
        ],
      },
    },
  }
}

export function buildSudoSecretRunInput(rawInput: unknown): SudoSecretRunInput | undefined {
  return parseSudoSecretCommand(rawInput)?.request
}
