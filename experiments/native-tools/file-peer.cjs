"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { strict: assert } = require("node:assert");
const { CHUNK, filename, read, offer, receiver, chunk } = require("./file-wire.cjs");

module.exports = async function run({ request, wire }) {
  const { group, mode, files } = await request({ op: "plan" });
  assert.match(group, /^(?:[a-z0-9][a-z0-9-]{0,127}\/)?[a-z0-9][a-z0-9-]{0,74}$/);
  assert.ok(["push", "pull"].includes(mode) && files.length > 0 && files.length <= 32);
  let root = fs.realpathSync(process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"));
  const parts = group.split("/");
  const target = parts.pop();
  function enter(segment, create) {
    root = path.join(root, segment);
    if (create && mode === "push") {
      try {
        fs.mkdirSync(root, { mode: 0o700 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    assert.ok(fs.lstatSync(root).isDirectory(), "Expected an exchange directory");
  }
  enter("scratch", true);
  if (parts.length) enter(parts[0], false);
  enter("remote-workbench", true);
  enter(target, true);
  for (const entry of files) {
    const file = path.join(root, filename(entry.name));
    let meta;
    if (mode === "push") {
      const sink = receiver(file, entry);
      for (let offset = 0; offset < entry.bytes; offset += CHUNK) {
        const { data } = await request({ op: "get", name: entry.name, offset });
        sink.append(offset, data);
      }
      meta = sink.finish();
    } else {
      const data = read(file);
      meta = offer(data);
      await request({ op: "begin", name: entry.name, ...meta });
      for (let offset = 0; offset < data.length; offset += CHUNK)
        await request({ op: "put", name: entry.name, offset, data: chunk(data, offset) });
      await request({ op: "publish", name: entry.name });
    }
    wire({ transferred: { name: entry.name, path: file, ...meta } });
  }
};
