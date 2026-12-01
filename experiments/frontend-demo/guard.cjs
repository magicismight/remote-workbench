"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const expiry = 15000;
const offline = "Mac workspace disconnected; reconnect the bound Mac client.";
const methods = new Set(["Read", "Write", "Edit", "Bash"]);

function deny(event, reason) {
  if (event === "PreToolUse")
    return {
      hookSpecificOutput: {
        hookEventName: event,
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  return { decision: "block", reason };
}
function stamp(file, value) {
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, value, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function fresh(record) {
  if (!record) return false;
  const time =
    record.time ??
    fs.statSync(path.join(record.root, "mac-pulse"), { throwIfNoEntry: false })?.mtimeMs;
  const age = Date.now() - time;
  return Number.isFinite(age) && age >= -1000 && age < expiry;
}
function install({
  workspace,
  owner,
  root,
  home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"),
}) {
  assert.equal(path.dirname(workspace), path.join(home, "scratch"));
  assert.equal(fs.realpathSync(workspace), workspace);
  assert.match(owner, /^[0-9a-f-]{36}$/);
  for (const p of [workspace, root, home]) assert.match(p, /^[a-zA-Z0-9_./-]+$/);
  const state = path.join(
    home,
    "remote-workbench",
    createHash("sha256").update(workspace).digest("hex"),
  );
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  assert.equal(fs.realpathSync(state), state);
  const ownerFile = path.join(state, "owner");
  try {
    fs.writeFileSync(ownerFile, owner, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    assert.equal(
      fs.readFileSync(ownerFile, "utf8"),
      owner,
      "Scratch workspace already has another Mac binding",
    );
  }
  const stable = path.join(state, "guard.cjs");
  const src = fs.readFileSync(__filename);
  if (!fs.existsSync(stable) || !fs.readFileSync(stable).equals(src)) stamp(stable, src);
  const hooks = {};
  for (const event of ["PreToolUse", "PostToolUse"]) {
    const fallback = JSON.stringify(deny(event, offline));
    hooks[event] = [
      {
        matcher: event === "PreToolUse" ? ".*" : "Edit|Write",
        hooks: [
          {
            type: "command",
            timeout: 65,
            command: "node " + stable + " " + event + " || printf '%s\\n' '" + fallback + "'",
          },
        ],
      },
    ];
  }
  const settings = JSON.stringify({ hooks });
  const dir = path.join(workspace, ".claude");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assert.equal(fs.realpathSync(dir), dir);
  const file = path.join(dir, "settings.local.json");
  try {
    fs.writeFileSync(file, settings, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    assert.equal(
      fs.readFileSync(file, "utf8"),
      settings,
      "Existing Claude settings belong to another configuration",
    );
  }
  const active = path.join(state, "active.json");
  function current() {
    try {
      return JSON.parse(fs.readFileSync(active, "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }
  // Only attachment publishes a generation. Older processes can touch only their own pulse.
  const previous = current();
  if (previous?.root !== root && fresh(previous)) throw Error("Another Mac connection is active");
  const pulse = path.join(root, "mac-pulse");
  fs.writeFileSync(pulse, "", { flag: "wx", mode: 0o600 });
  stamp(active, JSON.stringify({ root, workspace }));
  function beat() {
    if (current()?.root !== root) throw Error("Mac connection was replaced");
    const now = new Date();
    fs.utimesSync(pulse, now, now);
  }
  function release() {
    fs.rmSync(pulse, { force: true });
  }
  return { beat, release, state };
}
function runHook(state, event, input) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(state, "active.json"), "utf8"));
    if (!fresh(a)) throw Error(offline);
    const call = JSON.parse(input);
    assert.equal(call.hook_event_name, event);
    if (!methods.has(call.tool_name)) throw Error("This tool has no Mac workspace route");
    const r = spawnSync(process.execPath, [path.join(a.root, "cloud.cjs"), "hook"], {
      input,
      encoding: "utf8",
      timeout: 55000,
      env: { ...process.env, WB_PROJECT: a.workspace, WB_SESSION: a.root, WB_COOPERATIVE: "1" },
    });
    if (r.status !== 0 || r.error) throw Error(offline);
    const result = JSON.parse(r.stdout);
    if (
      event === "PreToolUse" &&
      !["allow", "deny"].includes(result.hookSpecificOutput?.permissionDecision)
    )
      throw Error(offline);
    return result;
  } catch (e) {
    return deny(event, e.code === "ENOENT" ? offline : e.message);
  }
}
if (require.main === module)
  console.log(JSON.stringify(runHook(__dirname, process.argv[2], fs.readFileSync(0, "utf8"))));
module.exports = { install, runHook, expiry };
