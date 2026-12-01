// Run on the Mac. Pairing is consumed from stdin and never saved in the report.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

import { runOnLinux } from "./transport.mjs";
const envId = process.env.WB_T3_ID;
const destination =
  process.env.WB_PROOF_DIR ||
  path.join(os.homedir(), "Library/Application Support/remote-workbench/proofs");
fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
const dir = fs.mkdtempSync(path.join(destination, "native-"));
const repo = path.join(dir, "seed"),
  wt = path.join(dir, "worktree");
const proof = randomUUID();
const image = process.env.WB_TEST_IMAGE || "remote-workbench:dev";
const dockerHost = execFileSync(
  "docker",
  ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
  { encoding: "utf8" },
).trim();
assert.match(dockerHost, /^unix:\/\/\//);
function git(...args) {
  return execFileSync("git", args, { stdio: "pipe" });
}
git("init", "-q", repo);
fs.writeFileSync(path.join(repo, "sum.cjs"), "exports.add = (a, b) => a - b;\n");
fs.writeFileSync(
  path.join(repo, "sum.test.cjs"),
  `const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
if (!process.env.WORKBENCH_PROOF) {
  fs.writeFileSync('.cloud-fallback','unexpected local execution');
  throw Error('missing runner proof');
}
test('adds two numbers', t => {
  t.diagnostic(process.env.WORKBENCH_PROOF);
  assert.equal(require('./sum.cjs').add(2, 3), 5);
});
`,
);
git("-C", repo, "add", ".");
git(
  "-C",
  repo,
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "commit",
  "-qm",
  "Fixture",
);
git("-C", repo, "worktree", "add", "-q", "--detach", wt);
const events = [],
  ops = [];
const persist = () =>
  fs.writeFileSync(
    path.join(dir, "receipt.json"),
    JSON.stringify({ environmentId: envId, proof, events, ops }, null, 2),
    { mode: 0o600 },
  );
function dispatch(op) {
  if (op.op === "test") {
    const result = spawnSync(
      "docker",
      [
        "--host",
        dockerHost,
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=96",
        "--memory=256m",
        "--cpus=1",
        "--tmpfs",
        "/tmp:size=24m",
        "-u",
        process.getuid() + ":" + process.getgid(),
        "--mount",
        "type=bind,src=" + wt + ",dst=/repo,readonly",
        "-w",
        "/repo",
        "--env",
        "WORKBENCH_PROOF=" + proof,
        "--entrypoint",
        "node",
        image,
        "--test",
        "sum.test.cjs",
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    if (result.error) throw result.error;
    return { code: result.status ?? 1, output: (result.stdout + result.stderr).slice(-2200) };
  }
  if (!["sum.cjs", "sum.test.cjs"].includes(op.name)) throw Error("Unknown file");
  const p = path.join(wt, op.name),
    content = fs.readFileSync(p, "utf8");
  if (op.op === "read") return { content };
  if (
    op.op !== "edit" ||
    op.name !== "sum.cjs" ||
    op.before !== content ||
    typeof op.content !== "string" ||
    op.content.length > 2048
  )
    throw Error("Edit rejected");
  fs.writeFileSync(p + ".tmp", op.content);
  fs.renameSync(p + ".tmp", p);
  return { saved: true };
}
console.log("Proof directory:", dir);
let done = false,
  receiving = true;
await runOnLinux({
  originUrl: process.env.WB_T3_ORIGIN,
  environmentId: envId,
  credential: fs.readFileSync(0, "utf8").trim(),
  sources: { "cloud.cjs": new URL("./cloud.cjs", import.meta.url) },
  handle(e) {
    if (e.phase === "offline") receiving = false;
    if (e.request) {
      if (!receiving) {
        ops.push({
          id: e.id,
          operation: e.request.op,
          delivery: "dropped without execution or acknowledgement",
        });
        persist();
        return;
      }
      let response;
      try {
        response = dispatch(e.request);
      } catch (error) {
        response = { error: error.message };
      }
      ops.push({
        id: e.id,
        operation: e.request.op,
        name: e.request.name,
        code: response.code,
        error: response.error,
      });
      persist();
      return response;
    } else {
      events.push(e);
      console.log(
        e.phase || "end",
        e.tool ||
          e.finished ||
          (e.resultFor ? (e.error ? "tool error" : "tool success") : e.prompt ? "start" : "done"),
      );
      done = !!e.done;
    }
    persist();
  },
});
assert.ok(done, "run timed out");
assert.ok(
  events.some(
    (e) => e.phase === "online" && e.finished === "success" && e.models.includes("claude-opus-5-5"),
  ),
);
for (const name of ["Bash", "Read", "Edit"])
  assert.ok(
    events.some((e) => e.phase === "online" && e.tool === name),
    name + " missing",
  );
const tests = ops.filter((o) => o.operation === "test" && o.code !== undefined);
assert.ok(tests[0]?.code > 0 && tests.at(-1)?.code === 0, "expected red then green");
assert.ok(ops.some((o) => o.operation === "edit" && !o.error));
assert.ok(
  events.some((e) => e.phase === "online" && e.resultFor && !e.error && e.output.includes(proof)),
  "Mac proof missing in native result",
);
assert.ok(
  events.some(
    (e) =>
      e.phase === "offline" &&
      e.resultFor &&
      e.error &&
      e.output.includes("Workspace transport timed out"),
  ),
);
assert.ok(ops.some((o) => o.operation === "test" && o.delivery));
const first = events.find((e) => e.phase === "online" && e.finished);
const resumed = events.find((e) => e.phase === "offline" && e.finished);
assert.ok(first.sessionId && first.sessionId === resumed?.sessionId, "resume changed the session");
const modified = git("-C", wt, "diff", "--name-only").toString().trim();
assert.equal(modified, "sum.cjs");
assert.equal(events.at(-1).cloudFallback, false);
console.log(
  "PASS: native tools, Mac writeback, failure and success, offline failure without cloud fallback.",
);
