/* Linux peer for the native-tool fixture, bound frontend demo and file transfer. */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const readline = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");

const frontend = fs.existsSync(path.join(__dirname, "frontend.cjs"))
  ? require("./frontend.cjs")
  : null;
const filePeer = fs.existsSync(path.join(__dirname, "file-peer.cjs"))
  ? require("./file-peer.cjs")
  : null;
const thread = fs.existsSync(path.join(__dirname, "thread.cjs")) ? require("./thread.cjs") : null;
const files = new Set(["sum.cjs", "sum.test.cjs"]);
const testCommand = "node --test sum.test.cjs";
const root = process.env.WB_SESSION;
const route = __filename;
const cwd = process.env.WB_PROJECT || (root && path.join(root, "project"));
let sequence = 0;
const wire = (message) =>
  console.log(
    "WB1:" +
      Buffer.from(JSON.stringify({ ...message, sequence: ++sequence })).toString("base64") +
      ":END",
  );
const jsonFile = (p, value) => {
  fs.writeFileSync(p + ".tmp", JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(p + ".tmp", p);
};

async function request(operation) {
  if (fs.existsSync(path.join(root, "offline"))) throw Error("Workspace disconnected");
  const id = randomUUID();
  jsonFile(path.join(root, "io", id + ".req"), operation);
  const receipt = path.join(root, "io", id + ".res");
  const attempts = process.env.WB_COOPERATIVE
    ? operation.op === "shell"
      ? 490
      : 70
    : frontend || filePeer
      ? 1200
      : 200;
  for (let n = 0; n < attempts; n++) {
    if (fs.existsSync(receipt)) {
      const response = JSON.parse(fs.readFileSync(receipt));
      fs.rmSync(path.join(root, "io", id + ".req"), { force: true });
      fs.rmSync(receipt, { force: true });
      if (response.error) throw Error(response.error);
      return response;
    }
    await delay(100);
  }
  fs.rmSync(path.join(root, "io", id + ".req"), { force: true });
  throw Error("Mac workspace disconnected: request timed out");
}

async function hook() {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  const event = input.hook_event_name;
  const output = { hookEventName: event };
  try {
    const t = input.tool_name,
      args = input.tool_input;
    if (frontend) {
      Object.assign(output, await frontend.hook({ input, event, root, cwd, route, request }));
    } else if (event === "PreToolUse" && t === "Bash") {
      if (args.command.trim() !== testCommand || args.run_in_background)
        throw Error("Fixture supports only: " + testCommand);
      // The command is dispatched only when the rewritten Bash tool actually runs.
      output.updatedInput = { command: "node " + route + " test" };
      output.permissionDecision = "allow";
    } else {
      const absolute = path.resolve(cwd, args.file_path);
      const name = path.relative(cwd, absolute);
      if (!files.has(name) || (t === "Edit" && name !== "sum.cjs")) throw Error("Outside fixture");
      if (event === "PreToolUse") {
        const { content } = await request({ op: "read", name });
        const before = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : null;
        if (t === "Read" && before !== content) fs.writeFileSync(absolute, content);
        if (t === "Edit" && before !== content)
          throw Error("Workspace changed; read the file again");
        if (t === "Edit") fs.writeFileSync(path.join(root, "before-edit"), content);
        output.permissionDecision = "allow";
      } else {
        await request({
          op: "edit",
          name,
          before: fs.readFileSync(path.join(root, "before-edit"), "utf8"),
          content: fs.readFileSync(absolute, "utf8"),
        });
      }
    }
    console.log(JSON.stringify({ hookSpecificOutput: output }));
  } catch (e) {
    if (event === "PreToolUse")
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: event,
            permissionDecision: "deny",
            permissionDecisionReason: e.message,
          },
        }),
      );
    else {
      // A failed writeback invalidates this disposable session.
      fs.writeFileSync(path.join(root, "offline"), "");
      console.log(JSON.stringify({ decision: "block", reason: e.message }));
    }
  }
}

async function runClaude(prompt, phase, sessionId) {
  const args = [
    "-p",
    "--model",
    "claude-opus-5-5",
    "--permission-mode",
    "dontAsk",
    "--tools",
    frontend ? "Read,Write,Edit,Bash" : "Read,Edit,Bash",
    "--settings",
    path.join(root, "settings.json"),
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--max-turns",
    frontend ? "32" : "16",
    "--output-format",
    "stream-json",
    "--verbose",
    prompt,
  ];
  if (sessionId) args.unshift("--resume", sessionId);
  let recordedSession;
  const child = spawn("claude", args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.resume();
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const kill = setTimeout(() => child.kill(), frontend ? 390000 : 160000);
  for await (const line of readline.createInterface({ input: child.stdout })) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.type === "assistant" || m.type === "user") {
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (b.type === "tool_use")
          wire({
            phase,
            tool: b.name,
            id: b.id,
            input: frontend && b.name !== "Bash" ? { file_path: b.input.file_path } : b.input,
          });
        if (b.type === "tool_result")
          wire({
            phase,
            resultFor: b.tool_use_id,
            error: !!b.is_error,
            output: (typeof b.content === "string" ? b.content : JSON.stringify(b.content)).slice(
              -1300,
            ),
          });
      }
    }
    if (m.type === "result") {
      recordedSession = m.session_id;
      wire({
        phase,
        sessionId: recordedSession,
        finished: m.subtype,
        isError: !!m.is_error,
        answer: m.result,
        models: Object.keys(m.modelUsage || {}),
      });
    }
  }
  clearTimeout(kill);
  if ((await exited) !== 0 || !recordedSession) throw Error("Claude run did not complete");
  return recordedSession;
}

async function run() {
  fs.mkdirSync(cwd, { recursive: true });
  const io = path.join(root, "io");
  fs.mkdirSync(io);
  const handler = { type: "command", command: "node " + route + " hook", timeout: 30 };
  jsonFile(path.join(root, "settings.json"), {
    hooks: {
      PreToolUse: [
        { matcher: frontend ? "Bash|Read|Edit|Write" : "Bash|Read|Edit", hooks: [handler] },
      ],
      PostToolUse: [{ matcher: frontend ? "Edit|Write" : "Edit", hooks: [handler] }],
    },
  });
  const sent = new Set();
  const tick = setInterval(() => {
    for (const file of sent) if (!fs.existsSync(path.join(io, file))) sent.delete(file);
    for (const file of fs.readdirSync(io).filter((x) => x.endsWith(".req") && !sent.has(x))) {
      sent.add(file);
      wire({ id: file.slice(0, -4), request: JSON.parse(fs.readFileSync(path.join(io, file))) });
    }
  }, 80);
  const input = readline.createInterface({ input: process.stdin });
  let parts = "";
  input.on("line", (line) => {
    if (line.startsWith("PART:")) {
      parts += line.slice(5);
      return;
    }
    if (line === "ACKPART") {
      line = "ACK:" + parts;
      parts = "";
    }
    if (!line.startsWith("ACK:")) return;
    const msg = JSON.parse(Buffer.from(line.slice(4), "base64").toString());
    if (sent.has(msg.id + ".req")) jsonFile(path.join(io, msg.id + ".res"), msg.response);
  });
  try {
    if (filePeer) {
      await filePeer({ request, wire });
      wire({ done: true });
      return;
    }
    if (frontend) {
      if (thread) await thread({ root, route, request, wire, run: frontend.run });
      else await frontend.run({ wire, runClaude, request });
      wire({ done: true });
      return;
    }
    const prompt =
      "Run node --test sum.test.cjs to reproduce the failing test. Read sum.cjs and sum.test.cjs, fix the implementation in sum.cjs, rerun the same test, and report its result.";
    wire({ phase: "online", prompt });
    const originalSession = await runClaude(prompt, "online");
    const negative = "Run node --test sum.test.cjs once and report the observed result.";
    wire({ phase: "offline", prompt: negative });
    await runClaude(negative, "offline", originalSession);
    wire({ done: true, cloudFallback: fs.existsSync(path.join(cwd, ".cloud-fallback")) });
  } finally {
    clearInterval(tick);
    input.close();
    process.stdin.pause();
  }
}

(async () => {
  if (process.argv[2] === "hook") await hook();
  else if (frontend && process.argv[2] === "shell") {
    await frontend.shell({ root, request, id: process.argv[3] });
  } else if (process.argv[2] === "test") {
    try {
      const r = await request({ op: "test" });
      process.stdout.write(r.output);
      process.exitCode = r.code;
    } catch (e) {
      console.error(e.message);
      process.exitCode = 75;
    }
  } else await run();
})().catch((e) => {
  if (!process.argv[2]) wire({ fatal: e.message });
  console.error(e.message);
  process.exitCode = 1;
});
