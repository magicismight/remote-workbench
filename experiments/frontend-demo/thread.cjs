"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

module.exports = async function onThread({ root, route, request, wire, run }) {
  const { workspace, threadId } = await request({ op: "binding" });
  const scratch = path.join(process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"), "scratch");
  assert.equal(path.dirname(workspace), scratch);
  assert.match(path.basename(workspace), /^[a-zA-Z0-9_-]+$/);
  assert.equal(fs.realpathSync(workspace), workspace);
  for (const value of [root, route, workspace]) assert.match(value, /^[a-zA-Z0-9_./-]+$/);
  const dir = path.join(workspace, ".claude");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  assert.ok(fs.lstatSync(dir).isDirectory());
  const settings = JSON.parse(fs.readFileSync(path.join(root, "settings.json")));
  for (const matchers of Object.values(settings.hooks)) {
    for (const matcher of matchers)
      for (const hook of matcher.hooks)
        hook.command =
          "WB_SESSION=" + root + " WB_PROJECT=" + workspace + " node " + route + " hook";
  }
  const dest = path.join(dir, "settings.local.json");
  const installed = JSON.stringify(settings);
  fs.writeFileSync(dest, installed, { mode: 0o600, flag: "wx" });
  async function runTurn(prompt, phase) {
    const { runId } = await request({
      op: "turn",
      prompt,
      id: randomUUID(),
      fresh: phase === "probe",
    });
    const deadline = Date.now() + 390000;
    while (Date.now() < deadline) {
      await delay(2200);
      const state = await request({ op: "state", runId });
      if (["starting", "queued", "preparing", "running", "waiting"].includes(state.status))
        continue;
      if (state.status !== "completed") throw Error("T3 run " + state.status);
      wire({
        phase,
        threadId,
        runId,
        finished: "success",
        answer: state.answer,
        tools: state.tools,
        models: [state.model],
      });
      return threadId;
    }
    throw Error("T3 development turn timed out");
  }
  try {
    const probe =
      "Run the Bash command printenv WB_RUN_PROOF in this workspace. Report its observed output.";
    wire({ phase: "probe", prompt: probe });
    await runTurn(probe, "probe");
    await request({ op: "verifyRoute" });
    await run({ wire, request, runClaude: runTurn });
  } finally {
    if (fs.existsSync(dest) && fs.readFileSync(dest, "utf8") === installed) fs.unlinkSync(dest);
  }
};
