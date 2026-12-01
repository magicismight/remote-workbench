"use strict";
const { setTimeout: delay } = require("node:timers/promises");
const { install } = require("./guard.cjs");

// A pulse becomes fresh only after the bound Mac acknowledges this request.
module.exports = async function bound({ binding, root, request, run }) {
  const first = await request({ op: "pulse", owner: binding.owner });
  if (first.owner !== binding.owner) throw Error("Mac binding changed");
  const guard = install({ ...binding, root });
  let closed = false;
  let rejectLost;
  const lost = new Promise((_, reject) => {
    rejectLost = reject;
  });
  const heartbeat = (async () => {
    try {
      while (!closed) {
        const reply = await request({ op: "pulse", owner: binding.owner });
        if (closed) break;
        if (reply.owner !== binding.owner) throw Error("Mac binding changed");
        guard.beat();
        await delay(2500);
      }
    } catch (e) {
      if (!closed) rejectLost(e);
    }
  })();
  try {
    return await Promise.race([run(), lost]);
  } finally {
    closed = true;
    guard.release();
    void heartbeat;
  }
};
