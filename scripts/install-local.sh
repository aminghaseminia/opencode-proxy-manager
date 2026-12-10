#!/bin/sh
# Install or remove this local plugin in the global OpenCode configuration.
#
# Safe by default: with no arguments it only prints instructions. It never
# starts or restarts the OpenCode service. Writes are backed up and atomic.

set -eu

usage() {
  cat <<'EOF'
Usage: sh scripts/install-local.sh [--write | --remove | --help]

  (no arguments)  Print the exact configuration entry and instructions.
  --write         Add this checkout to ~/.config/opencode/opencode.json.
                  Creates a timestamped backup first. Requires strict JSON.
  --remove        Remove only this checkout from the plugins array.
                  Creates a timestamped backup first. Requires strict JSON.
  --help          Show this help.

The script never runs "opencode service restart"; it prints that command as
the final step so you can review the change first.
EOF
}

if [ -z "${HOME:-}" ]; then
  echo "error: HOME is not set" >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd -P)

if [ ! -f "$REPO_ROOT/package.json" ]; then
  echo "error: cannot find package.json at $REPO_ROOT" >&2
  echo "Run this script from the repository's scripts/ directory." >&2
  exit 1
fi

CONFIG_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/opencode
CONFIG=$CONFIG_DIR/opencode.json
MODE=print

for arg in "$@"; do
  case "$arg" in
    --write)
      if [ "$MODE" != print ]; then
        echo "error: --write and --remove are mutually exclusive" >&2
        exit 2
      fi
      MODE=write
      ;;
    --remove)
      if [ "$MODE" != print ]; then
        echo "error: --write and --remove are mutually exclusive" >&2
        exit 2
      fi
      MODE=remove
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

print_snippet() {
  cat <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "plugins": [
    "$(json_escape "$REPO_ROOT")"
  ]
}
EOF
}

if [ "$MODE" = print ]; then
  echo "OpenCode proxy manager — local plugin installer"
  echo
  echo "Repository:"
  echo "  $REPO_ROOT"
  echo
  echo "Config file:"
  echo "  $CONFIG"
  if [ -f "$CONFIG" ]; then
    echo "  This file exists. Add the path below to its existing \"plugins\""
    echo "  array and leave every other entry and key untouched."
  else
    echo "  This file does not exist yet. The snippet below is a complete"
    echo "  minimal configuration file."
  fi
  echo
  echo "Exact configuration entry:"
  echo
  print_snippet
  echo
  echo "If you prefer to seed proxies through plugin options, use the object"
  echo "form instead (see examples/opencode.jsonc):"
  echo
  cat <<EOF
  {
    "package": "$(json_escape "$REPO_ROOT")",
    "options": {
      "proxies": [{ "name": "corp", "url": "http://proxy.example.com:8080" }],
      "active": "corp",
      "enabled": true,
      "forceHttpTransport": true
    }
  }
EOF
  echo
  echo "No runtime dependencies. OpenCode loads src/ and package.json"
  echo "directly; node_modules is not needed to run the plugin."
  echo "Run \"npm install\" only for development (typecheck/tests)."
  echo
  echo "Apply the edit automatically (timestamped backup first):"
  echo "  sh \"$REPO_ROOT/scripts/install-local.sh\" --write"
  echo
  echo "Remove this plugin later:"
  echo "  sh \"$REPO_ROOT/scripts/install-local.sh\" --remove"
  echo
  echo "Final step:"
  echo "  opencode service restart"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required for --write and --remove (Node.js 20 or newer)" >&2
  exit 1
fi

node -e '
const fs = require("fs")
const path = require("path")

const [configPath, pluginPath, mode] = process.argv.slice(1)

function fail(message) {
  console.error("error: " + message)
  process.exit(1)
}

// Find a JSONC comment outside strings so the error can name the line.
function commentAt(text) {
  let inString = false
  let escaped = false
  let line = 1
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1]
    if (c === "\n") line++
    if (inString) {
      if (escaped) escaped = false
      else if (c === "\\") escaped = true
      else if (c === "\"") inString = false
      continue
    }
    if (c === "\"") {
      inString = true
      continue
    }
    if (c === "/" && next === "/") return { line: line, kind: "//" }
    if (c === "/" && next === "*") return { line: line, kind: "/*" }
  }
  return null
}

const exists = fs.existsSync(configPath)
let target = configPath

if (exists) {
  const stat = fs.statSync(configPath)
  if (!stat.isFile()) fail(configPath + " is not a regular file")
  target = fs.realpathSync(configPath)
} else {
  try {
    if (fs.lstatSync(configPath).isSymbolicLink()) {
      fail(configPath + " is a symbolic link to a missing file; fix or remove it first")
    }
  } catch (error) {
    if (error && error.code !== "ENOENT") fail("cannot inspect " + configPath + ": " + error.message)
  }
}

let raw = ""
if (exists) raw = fs.readFileSync(target, "utf8")
if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)

const comment = raw ? commentAt(raw) : null
if (comment) {
  fail(configPath + " contains a " + comment.kind + " comment on line " + comment.line + ".\n" +
    "This installer edits strict JSON only, so it will not rewrite a JSONC file.\n" +
    "Remove the comment or edit the file by hand, then run the script again.")
}

let config = {}
if (raw.trim()) {
  try {
    config = JSON.parse(raw)
  } catch {
    fail(configPath + " is not valid JSON (check for a trailing comma, a missing bracket or an unquoted key).\n" +
      "Fix the file or edit it by hand, then run the script again.")
  }
}
if (!config || typeof config !== "object" || Array.isArray(config)) {
  fail(configPath + " must contain a JSON object at the top level")
}

function isOurs(entry) {
  return entry === pluginPath ||
    (entry !== null && typeof entry === "object" && !Array.isArray(entry) && entry.package === pluginPath)
}

function timestamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, "0")
  return String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate()) +
    pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds())
}

function backup() {
  const stamp = timestamp()
  let file = target + ".bak." + stamp
  let suffix = 1
  while (fs.existsSync(file)) {
    file = target + ".bak." + stamp + "-" + suffix
    suffix++
  }
  fs.copyFileSync(target, file, fs.constants.COPYFILE_EXCL)
  return file
}

function write() {
  const directory = path.dirname(target)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })

  let modeBits = 0o600
  if (exists) {
    try { modeBits = fs.statSync(target).mode & 0o777 } catch {}
  }

  const temp = target + ".tmp." + process.pid
  const text = JSON.stringify(config, null, 2) + "\n"
  const fd = fs.openSync(temp, "wx", modeBits)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }

  try {
    fs.chmodSync(temp, modeBits)
    fs.renameSync(temp, target)
  } catch (error) {
    try { fs.unlinkSync(temp) } catch {}
    throw error
  }
}

let changed = false
let message = ""

if (mode === "write") {
  if (!exists) {
    config = {
      "$schema": "https://opencode.ai/config.json",
      plugins: [pluginPath],
    }
    changed = true
    message = "created: " + configPath + "\nadded:   " + pluginPath
  } else {
    if (config.plugins !== undefined && !Array.isArray(config.plugins)) {
      fail(configPath + " has a top-level \"plugins\" value that is not an array; refusing to modify it")
    }
    if (!Array.isArray(config.plugins)) config.plugins = []
    if (config.plugins.some(isOurs)) {
      message = "already configured: " + pluginPath
    } else {
      config.plugins.push(pluginPath)
      changed = true
      message = "added: " + pluginPath
    }
  }
} else if (mode === "remove") {
  if (!exists) {
    console.log("No configuration file at " + configPath)
    console.log("Nothing to remove.")
    process.exit(0)
  }
  if (!Array.isArray(config.plugins) || !config.plugins.some(isOurs)) {
    console.log("Plugin is not configured in " + configPath)
    console.log("Nothing to remove.")
    process.exit(0)
  }
  config.plugins = config.plugins.filter((entry) => !isOurs(entry))
  changed = true
  message = "removed: " + pluginPath
} else {
  fail("unknown mode: " + mode)
}

let backupFile = ""
if (changed) {
  try {
    if (exists) backupFile = backup()
    write()
  } catch (error) {
    fail("could not update " + configPath + ": " + error.message)
  }
}

console.log(message)
if (backupFile) console.log("backup:  " + backupFile)
if (!changed) console.log("configuration was not changed")
' "$CONFIG" "$REPO_ROOT" "$MODE"

echo
echo "Final step:"
echo "  opencode service restart"
