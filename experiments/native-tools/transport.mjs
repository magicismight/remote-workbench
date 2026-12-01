import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

export async function runOnLinux({
  originUrl,
  environmentId,
  credential,
  sources,
  handle,
  deadlineMs = 400000,
}) {
  const origin = new URL(originUrl);
  assert.equal(origin.protocol, "https:");
  const descriptor = await (
    await fetch(new URL("/.well-known/t3/environment", origin), { redirect: "error" })
  ).json();
  assert.equal(descriptor.environmentId, environmentId);
  const code = credential;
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
  const pending = new Map();
  const link = new AbortController();
  ws.addEventListener("close", () => {
    link.abort(Error("T3 disconnected"));
    for (const finish of pending.values()) finish({ _tag: "Failure" });
  });
  let seq = 0;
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
      if (ws.readyState !== WebSocket.OPEN) {
        clearTimeout(timer);
        pending.delete(id);
        reject(Error("T3 disconnected"));
        return;
      }
      ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }
  const sid = randomUUID();
  const session = { threadId: "native-tool-proof-" + sid, terminalId: "term-1" };
  const open = { ...session, cwd: "/tmp", cols: 240, rows: 40 };
  const write = (data) => rpc("terminal.write", { ...session, data });
  const cloud = "/tmp/wb-native-" + sid;
  const jobs = new Set();
  let failure;
  let writes = Promise.resolve();
  function reply(id, response) {
    const ack = async () => {
      const encoded = Buffer.from(JSON.stringify({ id, response })).toString("base64");
      if (encoded.length < 3800) await write("ACK:" + encoded + "\n");
      else {
        for (let i = 0; i < encoded.length; i += 11600) {
          const lines = encoded.slice(i, i + 11600).match(/.{1,2900}/g);
          await write(lines.map((line) => "PART:" + line + "\n").join(""));
        }
        await write("ACKPART\n");
      }
    };
    writes = writes.then(ack);
    return writes;
  }
  async function process(event) {
    const response = await handle(event, link.signal);
    if (event.request && response !== undefined && !link.signal.aborted)
      await reply(event.id, response);
  }

  try {
    await rpc("terminal.open", open);
    await write("stty -echo; umask 077; mkdir -m 700 " + cloud + "\r");
    for (const [name, source] of Object.entries(sources)) {
      assert.match(name, /^[a-z][a-z0-9-]*\.cjs$/);
      const script = fs.readFileSync(source).toString("base64");
      for (let i = 0; i < script.length; i += 2200)
        await write(
          "printf %s '" + script.slice(i, i + 2200) + "' >> " + cloud + "/" + name + ".b64\r",
        );
      await write("base64 -d " + cloud + "/" + name + ".b64 > " + cloud + "/" + name + "\r");
    }
    await write("WB_SESSION=" + cloud + " node " + cloud + "/cloud.cjs; rm -rf -- " + cloud + "\r");

    let lastSequence = 0;
    let lastFrame;
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      link.signal.throwIfAborted();
      const { history } = await rpc("terminal.open", open);
      const anchor = lastFrame ? history.lastIndexOf(lastFrame) : -1;
      const tail = anchor < 0 ? history : history.slice(anchor + lastFrame.length);
      for (const match of tail.matchAll(/WB1:([A-Za-z0-9+/=]+):END/g)) {
        const event = JSON.parse(Buffer.from(match[1], "base64").toString());
        if (event.sequence <= lastSequence) continue;
        assert.equal(event.sequence, lastSequence + 1, "T3 terminal history has a gap");
        lastSequence = event.sequence;
        lastFrame = match[0];
        if (event.fatal) throw Error(event.fatal);
        if (event.request?.op === "shell") {
          if (jobs.size >= 4) {
            await reply(event.id, { error: "Mac workspace is busy" });
            continue;
          }
          const job = process(event)
            .catch((e) => {
              failure = e;
            })
            .finally(() => jobs.delete(job));
          jobs.add(job);
        } else await process(event);
        if (event.done) return;
      }
      await delay(300);
    }
    throw Error("Cloud operation timed out");
  } finally {
    link.abort(Error("Workspace connection ended"));
    await Promise.allSettled([...jobs]);
    try {
      await rpc("terminal.close", { ...session, deleteHistory: true });
    } finally {
      ws.close();
    }
  }
}
