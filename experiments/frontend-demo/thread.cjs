"use strict";
const { setTimeout: delay } = require("node:timers/promises");
const bound = require("./bound.cjs");

module.exports = async function serveThread({ root, request }) {
  const binding = await request({ op: "binding" });
  await bound({
    binding,
    root,
    request,
    run: async () => {
      await request({ op: "connected" });
      while (true) {
        await delay(2500);
        if ((await request({ op: "connection" })).stop) return;
      }
    },
  });
};
