// 71-cli-hardening — the CLI host and its served join.sh:
//   - join.sh refuses a baked URL that isn't a plain http(s) URL, and the
//     value is single-quoted, so shell syntax in it never runs;
//   - `channel host --public-base` with shell syntax exits with an error;
//   - `channel send` reaches the host; an over-64-KiB message is refused by
//     `send` itself; an outbox file the host can't take is kept as *.failed,
//     never silently deleted.
// Runs the real CLI with HOME pointed at a temp dir.

import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, existsSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP } from "../lib/relay.mjs"
import { renderJoinScript, shellQuote } from "../../src/join-sh-template.mjs"

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "agent-socket.mjs")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function until(cond, ms = 10_000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (cond()) return true; await sleep(100) }
  return false
}

export default async function () {
  const a = new Assert("71-cli-hardening")
  const home = mkdtempSync(join(tmpdir(), "as-channel-home-"))
  const env = { ...process.env, HOME: home }
  const root = join(home, ".agent-socket", "current")
  const pwned = join(home, "PWNED")
  let host
  try {
    // join.sh: hostile baked URLs are refused; quoting alone keeps them inert.
    for (const bad of [`http://x/t/A"; touch ${pwned}; echo "`, `http://x/$(touch ${pwned})`, "http://x/`touch " + pwned + "`", "file:///etc/passwd"]) {
      let refused = false
      try { renderJoinScript({ bakedUrl: bad }) } catch { refused = true }
      a.ok(refused, `join.sh refuses ${JSON.stringify(bad).slice(0, 40)}`)
    }
    const quoted = spawnSync("bash", ["-c", `X=${shellQuote(`a"; touch ${pwned}; echo "'$(touch ${pwned})'`)}; printf %s "$X"`]).stdout.toString()
    a.ok(!existsSync(pwned) && quoted.includes("touch"), "a quoted hostile value is printed, not run", { quoted })
    const script = renderJoinScript({ bakedUrl: "https://agentsocket.dev/v1/t/as_ABCDEFGH_x-y" })
    a.ok(script.includes("BAKED_URL='https://agentsocket.dev/v1/t/as_ABCDEFGH_x-y'"), "a clean URL is baked in single quotes")

    const badHost = spawnSync(process.execPath, [BIN, "channel", "host", "--relay", RELAY_HTTP, "--name", "h", "--public-base", "https://x.example/$(id)"], { env, timeout: 20_000 })
    a.ok(badHost.status === 1 && /join\.sh/.test(badHost.stderr.toString()), "host refuses a --public-base with shell syntax", { status: badHost.status, stderr: badHost.stderr.toString() })

    // A real host, then local sends.
    host = spawn(process.execPath, [BIN, "channel", "host", "--relay", RELAY_HTTP, "--name", "h"], { env, stdio: "ignore" })
    a.ok(await until(() => existsSync(join(root, "info.json"))), "host starts and writes info.json")
    const send = (...args) => spawnSync(process.execPath, [BIN, "channel", "send", ...args], { env })

    a.equal(send("hello", "--name", "local").status, 0, "channel send exits 0")
    a.ok(await until(() => readFileSync(join(root, "log.jsonl"), "utf8").includes("hello")), "the host took the message into its log")

    const big = send("x".repeat(65 * 1024), "--name", "local")
    a.equal(big.status, 2, "an over-64-KiB send is refused by send", { stderr: big.stderr.toString() })
    a.equal(readdirSync(join(root, "outbox")).length, 0, "…and leaves nothing in the outbox")

    writeFileSync(join(root, "outbox", "0-bad.json"), "{not json")
    a.ok(await until(() => existsSync(join(root, "outbox", "0-bad.json.failed"))), "a file the host can't take is kept as .failed")
  } finally {
    host?.kill("SIGTERM")
    await sleep(300)
    rmSync(home, { recursive: true, force: true })
  }
}
