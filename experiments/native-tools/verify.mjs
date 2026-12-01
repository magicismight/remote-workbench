// Run on the Mac. Pairing is consumed from stdin and never saved in the report.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const origin = new URL(process.env.WB_T3_ORIGIN);
assert.equal(origin.protocol, "https:");
const descriptor = await (
  await fetch(new URL("/.well-known/t3/environment", origin), { redirect: "error" })
).json();
assert.equal(descriptor.environmentId, process.env.WB_T3_ID);
const code = fs.readFileSync(0, "utf8").trim();
async function post(route, options) {
  const response = await fetch(new URL(route, origin), {
    method: "POST",
    redirect: "error",
    ...options,
  });
  if (!response.ok) throw Error(route + " HTTP " + response.status);
  return response.json();
}
const { access_token } = await post("/oauth/token", {
  body: new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: code,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    scope: "terminal:read terminal:operate",
  }),
});
const { ticket } = await post("/api/auth/websocket-ticket/rpc", {
  headers: { Authorization: "Bearer " + access_token },
});
const socket = new URL("/ws", origin);
socket.protocol = "wss:";
socket.searchParams.set("wsTicket", ticket);
socket.searchParams.set("orchestrationProtocol", "2");
const ws = new WebSocket(socket);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = () => rej(Error("T3 WebSocket failed"));
});
let seq = 0;
const pending = new Map();
ws.onmessage = ({ data }) => {
  const events = JSON.parse(data);
  for (const m of Array.isArray(events) ? events : [events]) {
    if (m._tag === "Ping") {
      ws.send(JSON.stringify({ _tag: "Pong" }));
      continue;
    }
    if (m._tag === "Exit") pending.get(String(m.requestId))?.(m.exit);
  }
};
function rpc(tag, payload) {
  const id = String(++seq);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error(tag + " timeout"));
    }, 15000);
    pending.set(id, (exit) => {
      clearTimeout(timer);
      pending.delete(id);
      if (exit._tag === "Success") resolve(exit.value);
      else reject(Error(tag + " failed"));
    });
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  });
}
const sid = randomUUID();
const session = { threadId: "native-tool-proof-" + sid, terminalId: "term-1" };
const open = { ...session, cwd: "/tmp", cols: 240, rows: 40 };
const write = (data) => rpc("terminal.write", { ...session, data });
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
  ops = [],
  seen = new Set();
const persist = () =>
  fs.writeFileSync(
    path.join(dir, "receipt.json"),
    JSON.stringify({ environmentId: descriptor.environmentId, proof, events, ops }, null, 2),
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
const cloud = "/tmp/wb-native-" + sid;
try {
  await rpc("terminal.open", open);
  await write("stty -echo; umask 077; mkdir -m 700 " + cloud + "\r");
  const script = fs.readFileSync(new URL("./cloud.cjs", import.meta.url)).toString("base64");
  for (let i = 0; i < script.length; i += 2200)
    await write("printf %s '" + script.slice(i, i + 2200) + "' >> " + cloud + "/src.b64\r");
  await write(
    "base64 -d " +
      cloud +
      "/src.b64 > " +
      cloud +
      "/cloud.cjs && WB_SESSION=" +
      cloud +
      " node " +
      cloud +
      "/cloud.cjs; rm -rf -- " +
      cloud +
      "\r",
  );
  console.log("Proof directory:", dir);
  let done = false,
    receiving = true;
  const deadline = Date.now() + 400000;
  while (!done && Date.now() < deadline) {
    const { history } = await rpc("terminal.open", open);
    for (const m of history.matchAll(/WB1:([A-Za-z0-9+/=]+):END/g)) {
      const e = JSON.parse(Buffer.from(m[1], "base64").toString());
      if (seen.has(e.sequence)) continue;
      seen.add(e.sequence);
      if (e.phase === "offline") receiving = false;
      if (e.request) {
        if (!receiving) {
          ops.push({
            id: e.id,
            operation: e.request.op,
            delivery: "dropped without execution or acknowledgement",
          });
          persist();
          continue;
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
        const data = Buffer.from(JSON.stringify({ id: e.id, response })).toString("base64");
        assert.ok(data.length < 4000);
        await write("ACK:" + data + "\n");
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
    }
    if (!done) await delay(350);
  }
  assert.ok(done, "run timed out");
  assert.ok(
    events.some(
      (e) =>
        e.phase === "online" && e.finished === "success" && e.models.includes("claude-opus-5-5"),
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
  assert.ok(
    first.sessionId && first.sessionId === resumed?.sessionId,
    "resume changed the session",
  );
  const modified = git("-C", wt, "diff", "--name-only").toString().trim();
  assert.equal(modified, "sum.cjs");
  assert.equal(events.at(-1).cloudFallback, false);
  console.log(
    "PASS: native tools, Mac writeback, failure and success, offline failure without cloud fallback.",
  );
} finally {
  try {
    await rpc("terminal.close", { ...session, deleteHistory: true });
  } finally {
    ws.close();
  }
}
