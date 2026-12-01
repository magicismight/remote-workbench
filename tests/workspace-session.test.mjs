import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import guard from "../experiments/frontend-demo/guard.cjs";
import { macPeer } from "../experiments/frontend-demo/peer.mjs";
import { workspaceRunner } from "../experiments/frontend-demo/workspace.mjs";

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wb-session-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "scratch", "thread");
  fs.mkdirSync(workspace, { recursive: true });
  return { workspace, home: dir, root: dir, owner: randomUUID() };
}
function tool(event = "PreToolUse", name = "Bash") {
  return JSON.stringify({
    hook_event_name: event,
    tool_name: name,
    tool_input: { command: "true" },
  });
}
test("Mac refuses project work before a matching pulse and after the pulse expires", () => {
  let clock = 0;
  const id = randomUUID(),
    p = macPeer(id, () => clock);
  assert.throws(() => p.requireOnline());
  assert.throws(() => p.acknowledge(randomUUID()));
  p.acknowledge(id);
  p.requireOnline();
  clock += guard.expiry;
  assert.throws(() => p.requireOnline());
  p.acknowledge(id);
  p.requireOnline();
});
test("scratch guard persists after disconnect, rejects stale owners and fails closed for unbound tools", (t) => {
  const a = fixture(t);
  const first = guard.install(a);
  assert.throws(() => guard.install({ ...a, owner: randomUUID() }), /another Mac binding/);
  assert.throws(() => guard.install({ ...a, root: a.root + "-another" }), /Another Mac/);
  assert.equal(
    guard.runHook(first.state, "PreToolUse", tool("PreToolUse", "Agent")).hookSpecificOutput
      .permissionDecision,
    "deny",
  );
  first.release();
  const settings = JSON.parse(
    fs.readFileSync(path.join(a.workspace, ".claude", "settings.local.json")),
  );
  for (const e of ["PreToolUse", "PostToolUse"]) {
    const command = settings.hooks[e][0].hooks[0].command;
    const invoke = () =>
      JSON.parse(
        spawnSync("/bin/sh", ["-c", command], { input: tool(e), encoding: "utf8" }).stdout,
      );
    assert.equal(
      e === "PreToolUse" ? invoke().hookSpecificOutput.permissionDecision : invoke().decision,
      e === "PreToolUse" ? "deny" : "block",
    );
  }
  const newRoot = fs.mkdtempSync(path.join(a.root, "new-"));
  const second = guard.install({ ...a, root: newRoot });
  first.release();
  assert.throws(() => first.beat(), /replaced/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(first.state, "active.json"))).root, newRoot);
  const expired = new Date(Date.now() - 2 * guard.expiry);
  fs.utimesSync(path.join(newRoot, "mac-pulse"), expired, expired);
  assert.equal(
    guard.runHook(first.state, "PreToolUse", tool()).hookSpecificOutput.permissionDecision,
    "deny",
  );
  second.release();
  fs.unlinkSync(path.join(first.state, "guard.cjs"));
  const r = spawnSync("/bin/sh", ["-c", settings.hooks.PreToolUse[0].hooks[0].command], {
    input: tool(),
    encoding: "utf8",
  });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
});
test("an existing independent hook file is preserved", (t) => {
  const a = fixture(t),
    dir = path.join(a.workspace, ".claude");
  fs.mkdirSync(dir);
  const settings = path.join(dir, "settings.local.json");
  fs.writeFileSync(settings, "{}");
  assert.throws(() => guard.install(a), /Existing Claude settings/);
  assert.equal(fs.readFileSync(settings, "utf8"), "{}");
});
test(
  "a running sandbox command stops when the Linux peer disappears",
  { skip: !process.env.WORKBENCH_TEST_IMAGE },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.homedir(), ".workbench-session-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, ".git"), "external pointer");
    const runner = workspaceRunner(dir, dir, "fixture", {
      image: process.env.WORKBENCH_TEST_IMAGE,
    });
    let online = true;
    const started = path.join(dir, "started");
    const result = runner(
      { op: "shell", command: "touch started; sleep 4; touch should-not-exist" },
      {
        requireOnline() {
          if (!online) throw Error("peer offline");
        },
      },
    );
    const timer = setInterval(() => {
      if (fs.existsSync(started)) online = false;
    }, 50);
    try {
      await assert.rejects(result, /peer offline/);
    } finally {
      clearInterval(timer);
    }
    assert.equal(fs.existsSync(started), true);
    await new Promise((r) => setTimeout(r, 4200));
    assert.equal(fs.existsSync(path.join(dir, "should-not-exist")), false);
  },
);
