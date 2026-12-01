"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { strict: assert } = require("node:assert");

const LIMIT = 8 * 1024 * 1024;
const CHUNK = 12 * 1024;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function filename(value) {
  assert.ok(
    typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,119}$/.test(value),
    "Invalid exchange filename",
  );
  return value;
}

function read(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const s = fs.fstatSync(fd);
    assert.ok(
      s.isFile() && s.nlink === 1 && s.size <= LIMIT,
      "Expected a regular file of at most 8 MiB",
    );
    const data = Buffer.alloc(s.size);
    let offset = 0;
    while (offset < data.length) {
      const n = fs.readSync(fd, data, offset, data.length - offset, offset);
      assert.ok(n > 0, "File changed during read");
      offset += n;
    }
    assert.equal(fs.fstatSync(fd).size, s.size, "File changed during read");
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

function publish(file, data) {
  const temp = path.join(path.dirname(file), ".wb-transfer-" + randomUUID());
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    try {
      fs.linkSync(temp, file);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      assert.ok(read(file).equals(data), "Destination already contains different bytes");
    }
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(temp);
  }
}

function offer(data) {
  return { bytes: data.length, sha256: digest(data) };
}
function receiver(file, meta) {
  assert.ok(Number.isSafeInteger(meta.bytes) && meta.bytes >= 0 && meta.bytes <= LIMIT);
  assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  const data = Buffer.alloc(meta.bytes);
  let offset = 0;
  return {
    append(position, encoded) {
      assert.equal(position, offset, "Unexpected chunk offset");
      assert.ok(typeof encoded === "string" && encoded.length <= 4 * Math.ceil(CHUNK / 3));
      const part = Buffer.from(encoded, "base64");
      assert.equal(part.toString("base64"), encoded, "Invalid binary encoding");
      assert.ok(
        part.length > 0 && part.length === Math.min(CHUNK, data.length - offset),
        "Invalid chunk length",
      );
      part.copy(data, offset);
      offset += part.length;
    },
    finish() {
      assert.equal(offset, meta.bytes, "Incomplete transfer");
      assert.equal(digest(data), meta.sha256, "SHA-256 mismatch");
      publish(file, data);
      return offer(data);
    },
  };
}
const chunk = (data, offset) => {
  assert.ok(
    Number.isSafeInteger(offset) && offset >= 0 && offset < data.length && offset % CHUNK === 0,
  );
  return data.subarray(offset, offset + CHUNK).toString("base64");
};
module.exports = { LIMIT, CHUNK, filename, read, offer, receiver, chunk };
