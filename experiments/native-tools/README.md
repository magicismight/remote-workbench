# Native Claude tools on a Mac-backed fixture

This experiment tests one question: can an ordinary Claude Code task use Bash, Read and Edit while a Mac owns the source files and runs the test? The task prompt mentions the source files and the test command. It contains no transport instructions.

## Experiment

1. Start a disposable, authenticated Claude CLI on Linux. The Mac opens an outbound T3 terminal WebSocket. A session-specific hook is installed before Claude starts.
2. Ask Claude to reproduce a failing Node test, read the implementation and test, fix the implementation, and rerun the test. The fixture lives in a separate Git worktree on the Mac.
3. Resume the same Claude session. Keep its diagnostic stream observable, but drop all workspace requests and withhold acknowledgements. Ask it to run the same test. Verify that Bash returns an error and the test never runs in the Linux mirror.

### Tool behavior

| Native tool | Execution and return path |
| --- | --- |
| Bash | A PreToolUse hook rewrites the approved test command into a call to a relay executable. The executable waits for the Mac response, prints its output, and exits with the reported code. Claude receives a native Bash result. |
| Read | The hook fetches an approved file from the Mac into a Linux mirror. The native reader then reads that file. |
| Edit | The pre-hook checks that the mirror still matches the Mac copy. After the native edit, the post-hook sends the change back. The Mac compares the previous content before accepting it. A return-path failure invalidates the disposable session. |

The Mac accepts two file names, one editable file, and one fixed command. It runs the test in a local, network-disabled, read-only Docker container and injects a per-run nonce. The test reports the nonce, which the verifier checks in the native Bash result. A test executed on Linux without the nonce leaves a sentinel, checked at the end. Only the fixture is ever mounted into the test container.

## Run

Use Node.js 22 or newer and a running local Docker engine on the Mac. Build the repository's `remote-workbench:dev` image or set `WB_TEST_IMAGE` to an existing local image with Node's test runner. Use an authorized disposable Linux T3 host with Node.js and authenticated Claude Code. Its gateway must support environment discovery, OAuth token exchange, RPC WebSocket tickets, and terminal sessions. The experiment requests terminal read and operate scopes.

Set `WB_T3_ORIGIN` to the trusted HTTPS origin and `WB_T3_ID` to the expected environment UUID from the deployment control plane. Pipe a fresh one-time T3 pairing code on stdin to `node verify.mjs`. The proof directory is printed at startup. It contains the fixture worktree and a JSON receipt with the prompts, tool calls, tool results, and observed workspace operations.

## What a pass establishes

- The authenticated model emitted native Bash, Read and Edit tool calls.
- The test failed before the edit and passed afterward. Its output came from the Mac runner.
- The only tracked source change was the fixture implementation. Its patch is available in the worktree.
- The same session was resumed with the request/response channel unavailable. A native Bash tool error reported the timeout, and no Linux fallback marker appeared.

## Limits and next steps

This is a fixed-fixture feasibility test. The CLI can propose compound Bash commands that the fixture rejects. The Linux mirror is populated one file at a time. The two runs exercise reconnect/resume, not context compaction, concurrent edits, shell sessions, or integration with an ordinary T3 chat launcher. The fault injection drops the workspace data channel while the diagnostic channel stays up.

Before enabling this in normal development:

1. Make one session binding authoritative for Bash, Read, Edit, Write, Glob and Grep. Preserve working directory, stdout/stderr, exit status and cancellation for normal shell commands in a project-scoped sandbox. Treat the hook as routing glue; enforce isolation independently of hook availability.
2. Serialize conflicting operations and persist operation IDs and write receipts. Surface a failed edit as a failed operation, reconcile the mirror after a lost acknowledgement, and test missing/crashed hooks and actual network interruption.
3. Exercise a multi-file change, a failing and passing test, context compaction and resume, then run the same acceptance task through the T3 thread launcher.
