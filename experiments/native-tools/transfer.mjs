import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import codec from "./file-wire.cjs";
import { runOnLinux } from "./transport.mjs";

const [mode, group, ...paths] = process.argv.slice(2);
const { filename, read, offer, chunk, receiver } = codec;
assert.match(group, /^(?:[a-z0-9][a-z0-9-]{0,127}\/)?[a-z0-9][a-z0-9-]{0,74}$/);
assert.ok(["push", "pull"].includes(mode) && paths.length > 0 && paths.length <= 32);
const entries = new Map(paths.map((p) => [filename(path.basename(p)), path.resolve(p)]));
assert.equal(entries.size, paths.length, "Choose distinct filenames");
const files = [...entries.keys()].map((name) => ({
  name,
  ...(mode === "push" ? offer(read(entries.get(name))) : {}),
}));
const receipts = [];
let active;
await runOnLinux({
  originUrl: process.env.WB_T3_ORIGIN,
  environmentId: process.env.WB_T3_ID,
  credential: fs.readFileSync(0, "utf8").trim(),
  sources: Object.fromEntries(
    ["cloud.cjs", "file-wire.cjs", "file-peer.cjs"].map((n) => [n, new URL(n, import.meta.url)]),
  ),
  deadlineMs: 1200000,
  handle(e) {
    const op = e.request;
    if (e.transferred) {
      const item = e.transferred;
      assert.equal(item.name, files[receipts.length]?.name);
      assert.deepEqual(offer(read(entries.get(item.name))), {
        bytes: item.bytes,
        sha256: item.sha256,
      });
      receipts.push(item);
      active = null;
      return;
    }
    if (!op) return;
    try {
      if (op.op === "plan") return { group, mode, files };
      assert.equal(op.name, files[receipts.length]?.name, "File is outside this transfer");
      const p = entries.get(op.name);
      if (mode === "push" && op.op === "get") {
        active ??= read(p);
        return { data: chunk(active, op.offset) };
      }
      assert.equal(mode, "pull");
      if (op.op === "begin") {
        assert.ok(!active);
        active = receiver(p, op);
      } else if (op.op === "put") active.append(op.offset, op.data);
      else if (op.op === "publish") active.finish();
      else throw Error("Unknown transfer operation");
      return {};
    } catch (e) {
      return { error: e.message };
    }
  },
});
assert.equal(receipts.length, files.length);
console.log(JSON.stringify({ mode, group, files: receipts }));
