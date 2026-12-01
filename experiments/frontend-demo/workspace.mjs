import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { regular } from "./files.mjs";
import frontend from "./frontend.cjs";
const hash = (s) => createHash("sha256").update(s).digest("hex");
export const files = frontend.files;
// Closing the client pipe or withholding pulses stops the container even if its caller dies.
const watchdog = `IFS= read -r command || exit 75
printf %s "$command" | base64 -d > /tmp/workbench-command || exit 75
bash /tmp/workbench-command </dev/null &
job=$!
while kill -0 "$job" 2>/dev/null; do
  IFS= read -r -t 4 pulse && [ "$pulse" = live ] || exit 75
done
wait "$job"`;
export function workspaceRunner(project, artifacts, proof, docker = {}) {
  const image = docker.image || process.env.WB_TEST_IMAGE || "remote-workbench:dev";
  const host =
    docker.host ||
    execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
      encoding: "utf8",
    }).trim();
  assert.match(host, /^unix:\/\/\//);
  return async function dispatch(op, { signal, requireOnline = () => {} } = {}) {
    signal?.throwIfAborted();
    requireOnline();
    if (op.op === "authorize") return { ok: true };
    if (op.op === "artifactRead") {
      assert.ok(["change-desktop.png", "change-mobile.png", "visual-review.png"].includes(op.file));
      const file = path.join(artifacts, op.file);
      assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file);
      return { ok: hash(fs.readFileSync(file)) === op.sha256 };
    }
    if (op.op === "shell") {
      assert.ok(typeof op.command === "string" && op.command.length <= 24000);
      if (["docker info", "docker --version", "docker version"].includes(op.command.trim())) {
        const result = spawnSync(
          "docker",
          ["--host", host, ...op.command.trim().split(" ").slice(1)],
          { encoding: "utf8", timeout: 10000 },
        );
        return {
          stdout: (result.stdout || "").slice(-5000),
          stderr: (result.stderr || result.error?.message || "").slice(-2000),
          code: result.status ?? 1,
        };
      }
      const gitfile = path.join(project, ".git");
      const gitMount = fs.existsSync(gitfile)
        ? ["--mount", "type=bind,src=/dev/null,dst=/repo/.git,readonly"]
        : [];
      const name = "workbench-" + randomUUID();
      const args = [
        "--host",
        host,
        "run",
        "-i",
        "--rm",
        "--name",
        name,
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=128",
        "--cpus=1",
        "--memory=384m",
        "--tmpfs",
        "/tmp:size=32m",
        "-u",
        process.getuid() + ":" + process.getgid(),
        "--mount",
        "type=bind,src=" + project + ",dst=/repo",
        ...gitMount,
        "-w",
        "/repo",
        "-e",
        "HOME=/tmp",
        "-e",
        "WB_RUN_PROOF=" + proof,
        "--entrypoint",
        "timeout",
        image,
        "-k",
        "2",
        "30",
        "bash",
        "-c",
        watchdog,
      ];
      return await new Promise((resolve, reject) => {
        let reason = null;
        const child = execFile(
          "docker",
          args,
          { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 40000 },
          (error, stdout, stderr) => {
            clearInterval(timer);
            signal?.removeEventListener("abort", cancel);
            if (reason || error?.killed) {
              execFile("docker", ["--host", host, "rm", "-f", name], { timeout: 5000 }, () =>
                reject(reason || Error("Sandbox timed out")),
              );
            } else if (error && !Number.isInteger(error.code)) reject(error);
            else
              resolve({
                stdout: stdout.slice(-5000),
                stderr: stderr.slice(-2000),
                code: error?.code ?? 0,
              });
          },
        );
        function cancel(error) {
          if (reason) return;
          reason = error instanceof Error ? error : Error("Mac workspace disconnected");
          child.stdin.destroy();
          child.kill("SIGTERM");
        }
        function tick() {
          try {
            signal?.throwIfAborted();
            requireOnline();
            if (!child.stdin.destroyed) child.stdin.write("live\n");
          } catch (e) {
            cancel(e);
          }
        }
        child.stdin.on("error", () => {});
        child.stdin.write(Buffer.from(op.command).toString("base64") + "\n");
        const timer = setInterval(tick, 350);
        signal?.addEventListener("abort", cancel, { once: true });
        tick();
      });
    }
    assert.ok(files.has(op.file), "file is not in the demo workspace");
    const current = regular(project, op.file);
    if (op.op === "read") return { content: current };
    assert.equal(op.op, "write");
    assert.equal(op.before, current === null ? null : hash(current), "concurrent file update");
    assert.ok(typeof op.content === "string" && Buffer.byteLength(op.content) <= 128 * 1024);
    const temp = path.join(project, ".wb-" + randomUUID());
    fs.writeFileSync(temp, op.content, { flag: "wx" });
    fs.renameSync(temp, path.join(project, op.file));
    return { saved: true };
  };
}
