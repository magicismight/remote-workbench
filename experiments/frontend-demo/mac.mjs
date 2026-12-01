import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import frontend from "./frontend.cjs";
import { files } from "./workspace.mjs";
import { verifyBrowser, regular } from "./browser.mjs";

process.umask(0o077);
const out = fs.realpathSync(process.argv[2]);
const project = path.join(out, "project"),
  artifacts = path.join(out, "artifacts"),
  repo = path.join(out, "history.git");
fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(artifacts, { recursive: true });
execFileSync("git", ["init", "--bare", "-q", repo]);
function git(...args) {
  return execFileSync(
    "git",
    [
      "--git-dir",
      repo,
      "--work-tree",
      project,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Workbench",
      "-c",
      "user.email=workbench@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { encoding: "utf8", cwd: project },
  );
}
const events = [],
  ops = [],
  checks = [];
let phase = "probe";
const state = path.join(out, ".session");
function connected() {
  const active = JSON.parse(fs.readFileSync(path.join(state, "connection.json")));
  assert.ok(
    active.state === "online" &&
      active.owner === control.owner &&
      active.updatedAt <= Date.now() &&
      Date.now() - active.updatedAt < 15000,
    "Mac workspace disconnected",
  );
  return active;
}
function save() {
  const p = path.join(artifacts, "receipt.json");
  fs.writeFileSync(
    p + ".tmp",
    JSON.stringify(
      { environmentId: process.env.WB_T3_ID, events, ops, checkpoints: checks },
      null,
      2,
    ),
  );
  fs.renameSync(p + ".tmp", p);
}

async function checkpoint(stage) {
  assert.equal(stage, checks.length ? "change" : "init");
  assert.ok(checks.length < 2);
  for (const name of ["index.html", "styles.css", "app.js", "package.json"])
    if (!regular(project, name)) return { failure: "Missing project file: " + name };
  let results;
  try {
    results = await verifyBrowser(project, artifacts, stage);
  } catch (error) {
    if (error.name === "TimeoutError" || error.code === "ERR_ASSERTION")
      return { failure: error.message.slice(0, 1600) };
    throw error;
  }
  for (const name of fs.readdirSync(project)) {
    assert.ok(files.has(name), "Unexpected project file: " + name);
    regular(project, name);
  }
  connected();
  git("add", "--", ...fs.readdirSync(project));
  git(
    "commit",
    "-qm",
    stage === "init" ? "Initialize Reading Room" : "Add reading status, filters and persistence",
  );
  const commit = git("rev-parse", "HEAD").trim();
  checks.push({ stage, commit, results });
  save();
  console.log(
    stage,
    "browser checks passed:",
    results.map((r) => r.device).join(", "),
    commit.slice(0, 8),
  );
  return { verified: true };
}

console.log("Project and evidence:", out);
const control = JSON.parse(fs.readFileSync(0, "utf8"));
const api = fileURLToPath(new URL("../../bin/workbench_t3.py", import.meta.url));
const audit = path.join(state, "capture");
const transcript = path.join(state, "demo-ops.jsonl");
function call(data) {
  return JSON.parse(
    execFileSync("python3", [api], {
      input: JSON.stringify({ ...data, auth: control.auth, threadId: control.thread.threadId }),
      encoding: "utf8",
      timeout: 30000,
    }),
  );
}
function wire(e) {
  phase = e.phase;
  events.push(e);
  fs.writeFileSync(audit, phase);
  save();
}
async function runTurn(prompt, stage) {
  connected();
  const { runId } = call({ op: "turn", prompt, id: randomUUID(), fresh: stage === "probe" });
  const deadline = Date.now() + 390000;
  while (Date.now() < deadline) {
    await delay(2200);
    connected();
    const reply = call({ op: "state", runId });
    if (["starting", "queued", "preparing", "running", "waiting"].includes(reply.status)) continue;
    assert.equal(reply.status, "completed");
    wire({
      phase: stage,
      threadId: control.thread.threadId,
      runId,
      finished: "success",
      answer: reply.answer,
      tools: reply.tools,
      models: [reply.model],
    });
    return control.thread.threadId;
  }
  throw Error("T3 development turn timed out");
}
try {
  const proof = connected().proof;
  const prompt = "Run printenv WB_RUN_PROOF using Bash and report its exact output.";
  wire({ phase: "probe", prompt });
  await runTurn(prompt, "probe");
  assert.ok(events.at(-1).answer.includes(proof), "The bound Mac did not answer the probe");
  await frontend.run({
    wire,
    runClaude: runTurn,
    request: async (op) => {
      assert.equal(op.op, "checkpoint");
      connected();
      return await checkpoint(op.stage);
    },
  });
} finally {
  fs.rmSync(audit, { force: true });
  if (fs.existsSync(transcript)) {
    for (const line of fs.readFileSync(transcript, "utf8").split("\n").filter(Boolean))
      ops.push(JSON.parse(line));
  }
  save();
}
assert.equal(checks.length, 2);
const turns = events.filter((e) => e.finished);
assert.ok(turns.length >= 2);
assert.ok(
  turns.every(
    (e) => !e.isError && e.finished === "success" && e.models.includes("claude-opus-5-5"),
  ),
);
assert.ok(
  turns.every((e) =>
    control.thread ? e.threadId === control.thread.threadId : e.sessionId === turns[0].sessionId,
  ),
);
for (const stage of ["init", "change"])
  assert.ok(
    ops.some(
      (o) =>
        o.phase === stage && o.op === "shell" && o.code === 0 && o.stdout?.includes("Syntax OK"),
    ),
    "Missing successful syntax check for " + stage,
  );
assert.ok(checks[0].commit !== checks[1].commit);
fs.writeFileSync(
  path.join(artifacts, "change.patch"),
  git("diff", checks[0].commit, checks[1].commit),
);
console.log("PASS: two cloud phases, two recorded revisions, four browser scenarios.");
