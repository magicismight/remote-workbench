#!/usr/bin/env python3
"""Exercise a single existing, idle frontend-demo thread. Leave its Mac client online."""

import argparse
import json
import os
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

repo = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(repo / "bin"))
from workbench_connection import settings_for
from workbench_t3 import authenticate, read_thread, send


def load(path):
    return json.loads(path.read_text())


def main(out, observe):
    state = out / ".session"
    binding = load(state / "binding.json")
    tid = binding["threadId"]
    auth = authenticate(
        settings_for(binding["profile"]), {"WB_T3_ID": binding["environmentId"]}
    )
    info = read_thread(auth, tid)["thread"]
    if info["activeRunId"] or info["worktreePath"] != binding["workspace"]:
        raise ValueError("The bound thread must be idle and in its original workspace")
    session = [repo / "bin/workspace-session"]
    receipt = {"environmentId": binding["environmentId"], "threadId": tid, "checks": {}}
    target = (
        out
        / "artifacts"
        / ("connection-lifetime.json" if observe else "collaboration.json")
    )

    def save():
        tmp = target.with_suffix(".tmp")
        tmp.write_text(json.dumps(receipt, indent=2))
        tmp.replace(target)

    def finish(name, rid, seconds):
        print(name, rid, flush=True)
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            page = read_thread(auth, tid, "activity")
            run = next((r for r in page["recentRuns"] if r["runId"] == rid), {})
            if run.get("status") == "completed":
                events = [
                    {k: i.get(k) for k in ("type", "title", "text")}
                    for i in page["items"]
                    if i["runId"] == rid
                    and i["type"]
                    in {"command_execution", "dynamic_tool", "file_change"}
                ]
                receipt["checks"][name] = {"runId": rid, "tools": events}
                save()
                return events
            if run.get("status") in {
                "failed",
                "cancelled",
                "interrupted",
                "rolled_back",
            }:
                raise ValueError("Test turn ended: " + run["status"])
            time.sleep(1)
        raise ValueError("Timed out waiting for the test turn")

    def turn(name, prompt, seconds=70):
        return finish(name, send(auth, tid, prompt)["runId"], seconds)

    def connection():
        data = load(state / "connection.json")
        assert data["state"] == "online" and data["owner"] == binding["owner"]
        assert 0 <= time.time() * 1000 - data["updatedAt"] < 15000
        return data

    if observe:
        before = connection()
        first = load(state / "keepalive.json")
        assert first["environmentId"] == binding["environmentId"]
        receipt.update(
            startedAt=int(time.time() * 1000),
            firstRenewal=first,
            observedSeconds=0,
            renewals=0,
        )
        started = time.monotonic()
        last = first
        while time.monotonic() - started < observe:
            connection()
            latest = load(state / "keepalive.json")
            now = int(time.time() * 1000)
            assert latest["environmentId"] == binding["environmentId"]
            assert 0 <= now - latest["confirmedAt"] < 90000, (
                "Provider stopped acknowledging renewals"
            )
            if "idleUntil" in latest:
                assert now < latest["idleUntil"], "Acknowledged idle deadline expired"
            if latest["confirmedAt"] > last["confirmedAt"]:
                receipt["renewals"] += 1
                last = latest
            receipt.update(
                lastRenewal=latest, observedSeconds=round(time.monotonic() - started, 1)
            )
            save()
            time.sleep(min(10, max(0, observe - (time.monotonic() - started))))
        auth = authenticate(
            settings_for(binding["profile"]), {"WB_T3_ID": binding["environmentId"]}
        )
        proof = connection()["proof"]
        end = turn(
            "durationProbe",
            "Use native Bash to run exactly printenv WB_RUN_PROOF and return its output.",
        )
        assert any(
            proof in (e["text"] or "") for e in end if e["type"] == "command_execution"
        )
        assert load(state / "binding.json") == binding
        receipt.update(
            result="passed",
            observedSeconds=round(time.monotonic() - started, 1),
            sameTransport=before["proof"] == proof,
        )
        save()
        print(target)
        return

    before = connection()
    online = turn(
        "online",
        "Use two separate native Bash calls. First run printenv WB_RUN_PROOF. Then run docker --version. Return the exact outputs.",
    )
    outputs = [e["text"] or "" for e in online if e["type"] == "command_execution"]
    assert any(before["proof"] in s for s in outputs), "Missing Mac sandbox proof"
    assert any("Docker version " in s for s in outputs), (
        "Missing Mac Docker client version"
    )

    marker = "offline-test-" + uuid.uuid4().hex
    path = Path(binding["project"]) / marker
    assert not path.exists()
    try:
        subprocess.run([*session, "stop", out], check=True)
        offline = turn(
            "offline",
            f"Check the disconnected workspace. Invoke Bash once with exactly `touch {marker}` and native Read once on package.json. Make both independent tool calls even if one fails. Report each tool result and finish.",
            seconds=65,
        )
    finally:
        subprocess.run([*session, "start", out], check=True)
    assert not path.exists(), "Offline Bash wrote to the Mac"
    denial = "Mac workspace disconnected"
    for kind in ("command_execution", "dynamic_tool"):
        assert any(
            e["type"] == kind and denial in (e["text"] or "") for e in offline
        ), f"Missing offline denial for {kind}"
    fresh = connection()
    assert fresh["proof"] != before["proof"]
    # Interrupt only this run's transport, leaving the detached supervisor running.
    pid = fresh["transportPid"]
    cmd = subprocess.check_output(
        ["ps", "-p", str(pid), "-o", "command="], text=True
    ).strip()
    assert cmd.endswith(
        str(repo / "experiments/frontend-demo/live.mjs") + " " + str(out)
    ), "Unexpected transport process"
    project = Path(binding["project"])
    began = project / ("started-" + uuid.uuid4().hex)
    ended = project / ("finished-" + uuid.uuid4().hex)
    command = f"touch {began.name} && sleep 20 && touch {ended.name}"
    running = send(
        auth,
        tid,
        f"Run exactly one foreground Bash call: `{command}`. Do not retry if interrupted. Report the result.",
    )["runId"]
    deadline = time.monotonic() + 65
    while not began.exists() and time.monotonic() < deadline:
        time.sleep(0.1)
    assert began.exists() and not ended.exists(), (
        "Command never reached its first Mac write"
    )
    began.unlink()
    interrupted = time.monotonic()
    os.kill(pid, signal.SIGTERM)
    while time.monotonic() - interrupted < 120:
        try:
            after = connection()
            if after["proof"] != fresh["proof"] and after["transportPid"] != pid:
                break
        except (FileNotFoundError, AssertionError):
            pass
        time.sleep(0.5)
    else:
        raise ValueError("Supervisor did not reconnect")
    receipt["transportRecoverySeconds"] = round(time.monotonic() - interrupted, 1)
    stopped = finish("interruptedCommand", running, 95)
    assert any(
        e["type"] == "command_execution" and "Error:" in (e["text"] or "")
        for e in stopped
    ), "Interrupted native Bash reported success"
    while time.monotonic() - interrupted < 21:
        time.sleep(0.25)
    assert not ended.exists(), "Interrupted Mac command continued its work"
    receipt["interruptedWritePrevented"] = True
    resumed = turn(
        "reconnected",
        "The Mac is back. Use native Bash to run exactly printenv WB_RUN_PROOF and then native Read on package.json. Return the actual proof and the package name.",
    )
    assert any(
        after["proof"] in (e["text"] or "")
        for e in resumed
        if e["type"] == "command_execution"
    )
    assert any(
        isinstance(result := json.loads(e["text"]).get("output"), dict)
        and result.get("file", {}).get("content")
        == (project / "package.json").read_text()
        for e in resumed
        if e["type"] == "dynamic_tool" and "package.json" in (e["title"] or "")
    ), "Missing project read"
    receipt["offlineMarkerAbsent"] = not path.exists()
    receipt["sameBinding"] = load(state / "binding.json") == binding
    assert receipt["sameBinding"]
    renewal = state / "keepalive.json"
    if renewal.exists():
        receipt["providerAcknowledgment"] = load(renewal)
    receipt["result"] = "passed"
    save()
    print(target)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--observe",
        type=int,
        default=0,
        metavar="SECONDS",
        help="sample an existing renewable connection, then run one native Bash probe",
    )
    args = parser.parse_args()
    if args.observe < 0:
        parser.error("--observe must be non-negative")
    main(args.output.resolve(strict=True), args.observe)
