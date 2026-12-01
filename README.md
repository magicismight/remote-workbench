# Remote Workbench

Run a coding agent on Linux and give it a working copy of a Mac project. The Mac makes the outbound connection, takes a snapshot of the files you select, runs the agent's commands inside a local Docker container, and sends the output back. You review the diff and decide when to apply it to your worktree.

## How it works

| Component | Responsibility |
| --- | --- |
| `bin/remote-agent` | Start or reuse a Linux T3 host, verify its identity, and pair it with the Mac. |
| `bin/workspace-client` | Start a remote thread, interpret a command request from a completed turn, run it against the Mac snapshot, and return the result to that thread. |
| `bin/workspace-session` | Keep the frontend demo’s native Claude tools connected to one Mac worktree and reconnect to the same T3 environment after transport loss. |
| `container/` | Build the Linux host with T3, Claude Code, and Codex CLI. Provider credentials come from your deployment. |

A thread started from the T3 desktop app can chat with the remote model. For the snapshot workflow, start a thread with `workspace-client` and drive it with `wait` and `step`. Each step accepts a single structured request from the selected agent. The agent can run shell commands in the offline checkout. The host shell, source worktree, and Docker socket are outside that container.

## Quick start

You need macOS, Python 3.13 or newer, Git 2.38 or newer, a local Docker engine with a shared home directory, and a T3 CLI with `t3 environment link`. Enable **Linked environments** in the Mac T3 settings. The container build pins a T3 version that supports this workflow.

### 1. Prepare the host and project

From the repository root, add the commands to your shell for this session:

```sh
export PATH="$PWD/bin:$PATH"
docker build -t remote-workbench:dev container
docker pull node:24-bookworm-slim
```

For a fresh setup, install the example profiles:

```sh
config_dir="$HOME/.config/remote-agent"
mkdir -p "$config_dir/connections" "$config_dir/projects"
cp -n examples/permissions.toml "$config_dir/permissions.toml"
cp -n examples/lab.toml "$config_dir/connections/lab.toml"
cp -n examples/demo.toml "$config_dir/projects/demo.toml"
```

If you already have a permissions file, merge the `lab` and `demo` entries into it. In `connections/lab.toml`, set `provider.context` to the output of `docker context show`. In `projects/demo.toml`, set `project.root` to the absolute path of your Git worktree and choose the files that may be copied and written back. Tracked changes and non-ignored untracked files matching the snapshot policy are included.

### 2. Pair with the Linux host

```sh
remote-agent up lab
remote-agent status lab
```

Copy the verified `environmentId` from `up` into the top-level `allowed_environment_ids` list in `connections/lab.toml`. The workspace client checks that ID before it uses its saved credential. To also use the desktop model picker, run `remote-agent up lab --desktop` and confirm the address in T3. Desktop pairing and the workspace client's login are separate.

For the example Docker host, authenticate the model CLI inside the Linux container using your provider's supported login flow. The named home volume persists its state. For Claude Code, open `docker exec -it remote-agent-lab claude` on the host's Docker context and complete sign-in.

### 3. Authenticate the workspace client

Issue a fresh pairing code on the Linux T3 host and pass it to the Mac client. Run the following with Docker pointed at that host:

```sh
docker exec remote-agent-lab t3 auth pairing create --ttl 2m --json \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["credential"])' \
  | workspace-client login --connection lab
workspace-client providers --connection lab
```

Set `provider_instance` and `model` in the project profile to values offered by your authenticated provider. Both CLIs are included in the image. The reference workflow has been exercised with Claude.

### 4. Run a task on a Mac worktree

The example uses a JavaScript project with tests supported by Node's built-in test runner. For a project with additional dependencies, prepare a trusted checkout image with the tools it needs. It must provide `sh` and GNU `timeout`.

```sh
printf '%s\n' 'Run node --test on the checkout. Report the result.' \
  | workspace-client start --connection lab --project demo \
      --agent claude --model claude-opus-5-5
```

Set `run_id` to the returned `localRun`. Keep your Docker CLI pointed at the **local** engine for these operations.

```sh
workspace-client wait --connection lab "$run_id"
workspace-client step --connection lab "$run_id"
```

If the wait times out, wait again. When a turn completes, `step` runs a requested command and posts its exit code and bounded output to the cloud thread. Repeat until `step` returns `"finished": true`. For tasks that edited files:

```sh
workspace-client diff --connection lab "$run_id"
# Inspect the patch at the path printed above, then apply it:
workspace-client apply --connection lab "$run_id"
```

Writeback checks the allowed paths and uses a three-way Git merge against the original snapshot to preserve concurrent edits or report a conflict. The Mac stores run receipts under `~/Library/Application Support/remote-agent/runs/`. Use `retry` to redeliver a pending message after a connection loss. If command execution was interrupted before its result was saved, inspect the checkout before continuing.

## Using a remote Linux deployment

The Docker example runs the Linux host in a local VM. For a separate server, build the image on the target Docker context and expose its T3 endpoint through an authenticated route with HTTPS and WebSocket support, or an SSH tunnel terminating on Mac loopback. For a remote Docker context, the published loopback port belongs to the **server**. For example, `ssh -N -L 47841:127.0.0.1:47841 dev-host` forwards it to the example Mac origin. The workspace execution engine stays on the Mac.

A cloud deployment can replace the Docker provider with two commands in the connection profile:

```toml
[provider]
type = "command"
ensure = ["/absolute/path/to/adapter", "ensure"]
pair = ["/absolute/path/to/adapter", "pair"]
```

- `ensure` starts or reuses the target and prints `{"environmentId":"<uuid>"}` from the trusted control plane. The launcher compares it with the public endpoint's Linux identity.
- `pair` issues a fresh one-time T3 credential on that host and prints `{"credential":"<code>"}` to the caller.

For a renewable idle lease, add an optional `keepalive = ["/absolute/path/to/adapter", "keepalive"]` to the same provider table. The command reads the bound environment UUID from stdin, renews only that live identity, and prints `{"environmentId":"<uuid>","idleUntil":<unix-milliseconds>}`. The timestamp is optional. The connected Mac client calls this about every 30 seconds.

The adapter owns placement, account leases, secret delivery, and shutdown. Preserve the Linux T3 home and workspace across container replacements if devices and conversations need to survive. Keep credentials, pairing links, live profiles, and run receipts outside this repository.

## Verification

Run `python3 -m unittest discover -s tests -v`. Set `WORKBENCH_TEST_IMAGE` to a local image containing a POSIX shell and GNU timeout to include the Docker round trip. The test uses a simulated T3 reply, a real Git worktree, and the same Docker execution and writeback code used by the CLI.

## End-to-end frontend example

Run `./bin/frontend-demo <connection-profile> --output ./reading-room-run` on a Mac. It opens a T3 Code conversation, runs a cloud Claude against the Mac project, tests the initial app and a follow-up change in Chrome, and sends the screenshots to the same conversation for a visual check. The detached Mac client stays available for follow-up turns. Use `./bin/workspace-session status ./reading-room-run` to check the binding and `./bin/workspace-file` to exchange individual binary files. See the [demo setup and artifacts](experiments/frontend-demo/README.md).
