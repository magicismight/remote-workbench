import fs from "node:fs";
import path from "node:path";

export function regular(root, name) {
  const file = path.join(root, name);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024)
    throw Error("Unexpected file: " + name);
  return fs.readFileSync(file, "utf8");
}
