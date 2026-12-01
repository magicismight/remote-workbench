import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { runOnLinux } from "../native-tools/transport.mjs";
import { macPeer } from "./peer.mjs";
import { workspaceRunner } from "./workspace.mjs";
const output = fs.realpathSync(process.argv[2]);
const { credential, binding } = JSON.parse(fs.readFileSync(0, "utf8"));
const state = path.join(output, ".session");
const project = fs.realpathSync(path.join(output, "project"));
assert.equal(project, binding.project);
const proof = randomUUID();
const dispatch = workspaceRunner(project, path.join(output, "artifacts"), proof, binding.docker);
function status(value) {
  const file = path.join(state, "connection.json");
  fs.writeFileSync(
    file + ".tmp",
    JSON.stringify({
      ...value,
      updatedAt: Date.now(),
      owner: binding.owner,
      transportPid: process.pid,
      proof,
    }),
    { mode: 0o600 },
  );
  fs.renameSync(file + ".tmp", file);
}
const peer = macPeer(binding.owner);
let ready = false;
try {
  const sources = {};
  for (const file of ["cloud", "thread", "frontend", "guard", "bound"])
    sources[file + ".cjs"] = new URL(
      file === "cloud" ? "../native-tools/cloud.cjs" : "./" + file + ".cjs",
      import.meta.url,
    );
  await runOnLinux({
    originUrl: process.env.WB_T3_ORIGIN,
    environmentId: binding.environmentId,
    credential,
    sources,
    deadlineMs: Infinity,
    async handle(e, signal) {
      if (!e.request) return;
      const op = e.request;
      if (op.op === "binding")
        return {
          live: true,
          owner: binding.owner,
          workspace: binding.workspace,
          threadId: binding.threadId,
        };
      if (op.op === "connected") {
        ready = true;
        status({ state: "online" });
        return {};
      }
      if (op.op === "connection") return { stop: fs.existsSync(path.join(state, "stop")) };
      if (op.op === "pulse" && op.owner === binding.owner) {
        if (ready) status({ state: "online" });
        return peer.acknowledge(op.owner);
      }
      try {
        peer.requireOnline();
        if (!ready || fs.existsSync(path.join(state, "stop")))
          throw Error("Mac workspace is stopping");
        let phase;
        try {
          phase = fs.readFileSync(path.join(state, "capture"), "utf8");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        const result = await dispatch(op, {
          signal,
          requireOnline: () => {
            peer.requireOnline();
            if (fs.existsSync(path.join(state, "stop"))) throw Error("Mac workspace stopped");
          },
        });
        if (["probe", "init", "change"].includes(phase)) {
          const summary = {
            phase,
            op: op.op,
            file: op.file,
            command: op.command,
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
          };
          fs.appendFileSync(path.join(state, "demo-ops.jsonl"), JSON.stringify(summary) + "\n", {
            mode: 0o600,
          });
        }
        return result;
      } catch (error) {
        return { error: error.message };
      }
    },
  });
} finally {
  status({ state: "offline" });
}
