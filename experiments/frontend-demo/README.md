# Reading Room with a remote Claude and a Mac workspace

One Mac command opens a T3 Code conversation, initializes a small frontend, requests a second feature, and tests both revisions in Chrome. The cloud Claude uses its ordinary file and shell tools. The conversation includes the development prompts, tool calls and screenshot review.

## Run

```sh
./bin/frontend-demo <connection-profile> --output ./reading-room-run
```

Choose a new output directory and a writable command-provider profile from `~/.config/remote-agent/permissions.toml`. The profile supplies a trusted HTTPS Linux T3 backend and short-lived pairing credentials. The example uses the T3 `claudeAgent` provider and `claude-opus-5-5`. The Mac needs Python 3.11+, Node 22+, npm, Git, Google Chrome and a local Docker engine. The launcher installs the locked Playwright dependency, starts Colima if selected and builds its sandbox image if needed.

The launcher links the backend and prints the conversation link. If the profile enables desktop pairing, T3 offers to add each new backend to the desktop app. Use `--pair-desktop` to reopen that prompt. The default creates a new scratch thread. To target an existing idle Claude scratch thread, pass its ID with `--thread`; the probe starts a fresh model context in that thread. Use a scratch thread dedicated to this demo.

## Development and verification

1. The Mac starts a detached client and installs persistent tool hooks in the selected Linux scratch workspace. A probe asks Claude to read a random value with Bash and checks that the output came from the Mac sandbox.
2. Claude initializes Reading Room and checks its JavaScript. File hooks synchronize the demo source files with the Mac. A content hash protects writeback against conflicting edits. Foreground Bash commands run in a network-disabled local Docker container with only the generated project mounted and bounded resources.
3. Independent Mac Playwright tests verify the initial app at 1440 × 960 and 390 × 844 before the same T3 conversation receives the change request. The second stage tests adding a title, marking it read, switching all three filters and reloading. The runner also checks browser errors and horizontal overflow. A failed browser assertion goes back to Claude for repair.
4. After both revisions pass, the runner attaches the verified Mac Git worktree and keeps the connection available for follow-up turns. It renders a separate screenshot containing a randomly generated book title. It sends that PNG and the desktop and mobile screenshots into the thread's own Linux workspace, downloads one PNG again and compares the bytes. Claude opens all three files with native Read. The runner compares its transcription to the Mac-only expected title.

## Connection lifetime

```sh
./bin/workspace-session status ./reading-room-run
./bin/workspace-session stop ./reading-room-run
./bin/workspace-session start ./reading-room-run
```

Closing the launcher or the T3 desktop window leaves the Mac client running. Each connection binds one Linux environment, one scratch thread, and one Mac project. A transport failure triggers a retry against the saved identity. After restarting the Mac, run the same `start` command while the original environment is available. A changed Linux identity leaves the binding offline.

Linux renews a 15-second tool authorization only after a round trip to the bound Mac. With the client stopped or its heartbeat expired, the persistent Claude hook denies project tools. Plain chat can still report the disconnection. The Mac also requires a fresh Linux pulse for each file operation and for a running sandbox command. A linked command has a 30-second execution limit and a four-second in-container watchdog after its input pulses stop. Writes completed before disconnection remain in the worktree. An interrupted operation is never automatically replayed.

The demo routes native Bash, Read, Edit and Write. Native text access covers the five named demo files; native image reads require a matching Mac screenshot digest. Bash uses a network-disabled project container. The exact diagnostics `docker --version`, `docker version` and `docker info` use the selected local Docker endpoint. Docker installation and control remain with the Mac operator.

A command provider may implement `keepalive` to extend an idle lease. The Mac requests renewal every 30 seconds while the connection is healthy. The provider chooses the grace period and may revoke a lease. Keep the remote T3 home and scratch workspace on persistent storage if the conversation must survive container replacement. Private connection state and provider acknowledgments are in `.session/` outside the mounted project.

To exercise an existing idle demo thread, run `python3 tests/check-live-session.py ./reading-room-run`. The test sends a connected probe, briefly stops the client, checks native tool denials, interrupts a running foreground command after its first write, verifies the delayed write never happened, and reads the original project again after automatic reconnection. It leaves the client online and records the tool results in `artifacts/collaboration.json`. For a renewable provider, `--observe 3600` samples the live connection and renewal acknowledgments for an hour, then verifies a native Bash result in the same thread. Its receipt is `artifacts/connection-lifetime.json`.

## Artifacts

- `t3-thread.json` contains the conversation link and workspace binding.
- `project/` is the finished Git worktree on branch `reading-room`. `git -C reading-room-run/project diff HEAD^ HEAD` shows the feature change. Git metadata lives outside the project mount in `history.git/`.
- `artifacts/` contains the initial and modified desktop and mobile PNGs, `change.patch`, the development receipt, the visual challenge PNG, its returned copy, and `t3-vision.json` with the transfer checksums and Claude's answer.

## File exchange

```sh
./bin/workspace-file <profile> push <thread-folder>/screens ./screenshot.png
mkdir -p ./returned
./bin/workspace-file <profile> pull <thread-folder>/screens ./returned/screenshot.png
```

Use the final folder name from the thread's `worktreePath` in `t3-thread.json`. Transferred files are stored under `remote-workbench/screens/` in that thread. The bound demo authorizes native image reads of its three verified review files. A group name on its own targets the shared T3 scratch exchange directory. The command supports ordinary binary files up to 8 MiB per file and up to 32 named files per call. Each file is transferred in bounded chunks, checked by byte count and SHA-256, and published atomically. Repeating an identical transfer succeeds; an existing destination with different bytes produces an error. Use a new group or filename for a changed artifact.
