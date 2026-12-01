const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const {
  CHUNK,
  LIMIT,
  read,
  receiver,
  chunk,
  offer,
  filename,
} = require("../experiments/native-tools/file-wire.cjs");

function destination(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-transfer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "test.bin");
}
function copy(file, source) {
  const sink = receiver(file, offer(source));
  for (let offset = 0; offset < source.length; offset += CHUNK)
    sink.append(offset, chunk(source, offset));
  return sink.finish();
}
test("binary files preserve bytes and retries are idempotent", (t) => {
  const file = destination(t);
  const input = randomBytes(CHUNK * 2 + 1);
  assert.deepEqual(copy(file, input), offer(input));
  assert.deepEqual(copy(file, input), offer(input));
  assert.deepEqual(read(file), input);
  assert.throws(() => copy(file, randomBytes(23)), /different bytes/);
  assert.deepEqual(read(file), input);
});
test("zero-byte transfers create an empty file", (t) => {
  const file = destination(t);
  copy(file, Buffer.alloc(0));
  assert.equal(read(file).length, 0);
});
test("incomplete, corrupt and out-of-order data never publish a partial file", (t) => {
  const file = destination(t);
  const data = randomBytes(CHUNK + 1);
  const sink = receiver(file, offer(data));
  assert.throws(() => sink.append(CHUNK, chunk(data, CHUNK)), /offset/);
  sink.append(0, chunk(data, 0));
  assert.throws(() => sink.finish(), /Incomplete/);
  sink.append(
    CHUNK,
    chunk(Buffer.concat([data.subarray(0, CHUNK), Buffer.from([data[CHUNK] ^ 1])]), CHUNK),
  );
  assert.throws(() => sink.finish(), /mismatch/);
  assert.equal(fs.existsSync(file), false);
});
test("the endpoint enforces file size, names and existing links", (t) => {
  const file = destination(t);
  assert.throws(() => filename("../outside"));
  assert.throws(() => receiver(file, { bytes: LIMIT + 1, sha256: "0".repeat(64) }));
  fs.writeFileSync(file, Buffer.from([255]));
  fs.symlinkSync(file, file + ".sym");
  assert.throws(() => copy(file + ".sym", Buffer.from([255])));
  fs.linkSync(file, file + ".hard");
  assert.throws(() => read(file + ".hard"));
});
