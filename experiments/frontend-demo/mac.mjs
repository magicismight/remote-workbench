import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runOnLinux } from "../native-tools/transport.mjs";
import { verifyBrowser, regular } from "./browser.mjs";

process.umask(0o077);
const out = fs.realpathSync(process.argv[2]);
const project = path.join(out, "project"),
  artifacts = path.join(out, "artifacts"),
  repo = path.join(out, "history.git");
fs.mkdirSync(project);
fs.mkdirSync(artifacts);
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
const image = process.env.WB_TEST_IMAGE || "remote-workbench:dev";
const host = execFileSync(
  "docker",
  ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
  { encoding: "utf8" },
).trim();
assert.match(host, /^unix:\/\/\//);
const proof = randomUUID(),
  events = [],
  ops = [],
  checks = [];
const hash = (s) => createHash("sha256").update(s).digest("hex");
const files = new Set(["index.html", "app.js", "styles.css", "package.json", "README.md"]);
let phase = "init";
let shellProbe;
function save() {
  const p = path.join(artifacts, "receipt.json");
  fs.writeFileSync(
    p + ".tmp",
    JSON.stringify(
      { environmentId: process.env.WB_T3_ID, shellProbe, events, ops, checkpoints: checks },
      null,
      2,
    ),
  );
  fs.renameSync(p + ".tmp", p);
}
function dispatch(op) {
  if (op.op === "shell") {
    assert.ok(typeof op.command === "string" && op.command.length <= 24000);
    const r = spawnSync(
      "docker",
      [
        "--host",
        host,
        "run",
        "-i",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=128",
        "--cpus=1",
        "--memory=384m",
        "--tmpfs",
        "/tmp:size=32m",
        "-u",
        process.getuid() + ":" + process.getgid(),
        "--mount",
        "type=bind,src=" + project + ",dst=/repo",
        "-w",
        "/repo",
        "-e",
        "HOME=/tmp",
        "-e",
        "WB_RUN_PROOF=" + proof,
        "--entrypoint",
        "timeout",
        image,
        "-k",
        "2",
        "30",
        "bash",
        "-s",
      ],
      { input: op.command, encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 40000 },
    );
    if (r.error) throw r.error;
    return { stdout: r.stdout.slice(-5000), stderr: r.stderr.slice(-2000), code: r.status ?? 1 };
  }
  assert.ok(files.has(op.file), "file is not in the demo workspace");
  const current = regular(project, op.file);
  if (op.op === "read") return { content: current };
  assert.equal(op.op, "write");
  assert.equal(op.before, current === null ? null : hash(current), "concurrent file update");
  assert.ok(typeof op.content === "string" && Buffer.byteLength(op.content) <= 128 * 1024);
  const temp = path.join(project, ".wb-" + randomUUID());
  fs.writeFileSync(temp, op.content, { flag: "wx" });
  fs.renameSync(temp, path.join(project, op.file));
  return { saved: true };
}

async function checkpoint(stage) {
  assert.equal(stage, checks.length ? "change" : "init");
  assert.ok(checks.length < 2);
  for (const name of ["index.html", "styles.css", "app.js", "package.json"])
    assert.ok(regular(project, name));
  const results = await verifyBrowser(project, artifacts, stage);
  for (const name of fs.readdirSync(project)) {
    assert.ok(files.has(name), "Unexpected project file: " + name);
    regular(project, name);
  }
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
const probe = dispatch({
  op: "shell",
  command: 'printf "%s" "$WB_RUN_PROOF"; printf stderr >&2; exit 17',
});
assert.deepEqual(probe, { stdout: proof, stderr: "stderr", code: 17 });
shellProbe = { expected: proof, ...probe };
save();
await runOnLinux({
  originUrl: process.env.WB_T3_ORIGIN,
  environmentId: process.env.WB_T3_ID,
  credential: control.credential,
  sources: {
    "cloud.cjs": new URL("../native-tools/cloud.cjs", import.meta.url),
    "frontend.cjs": new URL("./frontend.cjs", import.meta.url),
    ...(control.thread ? { "thread.cjs": new URL("./thread.cjs", import.meta.url) } : {}),
  },
  deadlineMs: 1000000,
  async handle(e) {
    if (e.phase) phase = e.phase;
    if (!e.request) {
      events.push(e);
      save();
      if (e.tool || e.finished) console.log(phase, e.tool || e.finished);
      return;
    }
    const op = e.request;
    if (op.op === "binding")
      return { workspace: control.thread.worktreePath, threadId: control.thread.threadId };
    if (op.op === "turn" || op.op === "state") {
      try {
        const script = fileURLToPath(new URL("../../bin/workbench_t3.py", import.meta.url));
        const result = execFileSync("python3", [script], {
          encoding: "utf8",
          timeout: 30000,
          input: JSON.stringify({ ...op, auth: control.auth, threadId: control.thread.threadId }),
        });
        return JSON.parse(result);
      } catch {
        return { error: "T3 thread operation failed" };
      }
    }
    if (op.op === "verifyRoute") {
      return ops.some((o) => o.phase === "probe" && o.op === "shell" && o.stdout?.trim() === proof)
        ? { verified: true }
        : { error: "This T3 provider did not run the Mac workspace hook" };
    }
    if (op.op === "checkpoint") {
      try {
        return await checkpoint(op.stage);
      } catch (error) {
        const failure = error.message.slice(0, 1600);
        ops.push({ phase, op: "browser-check", error: failure });
        save();
        console.error(phase, failure);
        return { failure };
      }
    }
    let response;
    try {
      response = dispatch(op);
    } catch (err) {
      response = { error: err.message };
    }
    ops.push({
      phase,
      op: op.op,
      file: op.file,
      command: op.command,
      code: response.code,
      stdout: response.stdout,
      stderr: response.stderr,
      error: response.error,
    });
    save();
    return response;
  },
});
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
