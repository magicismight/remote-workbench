"""T3 thread operations used by the Mac frontend runner."""

import json
import runpy
import sys
import time
import uuid
from pathlib import Path

from workbench_connection import control

client = runpy.run_path(str(Path(__file__).with_name("workspace-client")))
MODEL = "claude-opus-5-5"


def authenticate(settings, env):
    base = client["origin"](settings["origin"])
    info, _ = client["request"](base + "/.well-known/t3/environment")
    if info["environmentId"] != env["WB_T3_ID"]:
        raise ValueError("Unexpected T3 environment")
    auth = client["login"](
        base, settings["max_link_access"], control(settings, "pair")["credential"]
    )
    return {"base": base, "token": auth["token"]}


def invoke(auth, tool, args):
    with client["session"](auth["base"], auth["token"]) as call:
        return call(tool, args)


def read_thread(auth, tid, view="messages"):
    return invoke(
        auth,
        "t3_thread_read",
        {
            "threadId": tid,
            "view": view,
            "beforePosition": 2**53 - 1,
            "limit": 70,
            "runLimit": 8,
            "maxCharsPerItem": 2200,
        },
    )


def open_thread(auth):
    thread = invoke(
        auth,
        "t3_thread_launch",
        {
            "title": "Reading Room · Mac E2E",
            "scratch": True,
            "runtimeMode": "approval-required",
            "modelSelection": {"instanceId": "claudeAgent", "model": MODEL},
            "clientRequestId": str(uuid.uuid4()),
            "message": "This is a new Reading Room frontend development and browser verification session. Reply Ready and wait for the first task.",
        },
    )
    print(thread["link"], flush=True)
    wait_turn(auth, thread["threadId"], thread["runId"])
    info = read_thread(auth, thread["threadId"])["thread"]
    if (
        not info.get("worktreePath")
        or info["providerInstanceId"] != "claudeAgent"
        or info["model"] != MODEL
    ):
        raise ValueError("T3 did not bind the expected Claude scratch workspace")
    return {
        k: info[k] for k in ("threadId", "worktreePath", "link", "model", "projectId")
    }


def wait_turn(auth, tid, rid):
    deadline = time.monotonic() + 420
    while time.monotonic() < deadline:
        state = invoke(
            auth, "t3_thread_wait", {"threadId": tid, "runId": rid, "timeoutMs": 15000}
        )
        if state.get("status") in {"failed", "cancelled", "interrupted", "rolled_back"}:
            raise ValueError("T3 turn " + state["status"])
        if state.get("status") == "completed":
            return
        page = read_thread(auth, tid)
        if any(
            r["runId"] == rid and r["status"] == "completed" for r in page["recentRuns"]
        ):
            return
    raise ValueError("T3 turn timed out")


def send(auth, tid, message, fresh=False, request_id=None):
    return invoke(
        auth,
        "t3_thread_send",
        {
            "threadId": tid,
            "message": message,
            "freshContext": fresh,
            "mode": "queue",
            "clientRequestId": request_id or str(uuid.uuid4()),
        },
    )


def summarize(auth, tid, rid, view="activity"):
    page = read_thread(auth, tid, view)
    run = next(r for r in page["recentRuns"] if r["runId"] == rid)
    items = [i for i in page["items"] if i["runId"] == rid]
    return {
        "status": run["status"],
        "model": run.get("executedModel") or run["model"],
        "answer": "\n".join(
            i["text"] or "" for i in items if i["type"] == "assistant_message"
        ),
        "imageReads": [
            i["title"]
            for i in items
            if i["type"] == "dynamic_tool" and '"type": "image"' in (i["text"] or "")
        ],
        "tools": [
            {
                "type": i["type"],
                "summary": i["title"] or (i["text"] or "").split("\n", 1)[0][:350],
            }
            for i in items
            if i["type"] in {"dynamic_tool", "command_execution", "file_change"}
        ],
    }


if __name__ == "__main__":
    data = json.load(sys.stdin)
    if data["op"] == "turn":
        result = send(
            data["auth"],
            data["threadId"],
            data["prompt"],
            fresh=data.get("fresh", False),
            request_id=data["id"],
        )
    elif data["op"] == "state":
        result = summarize(data["auth"], data["threadId"], data["runId"])
    else:
        raise ValueError("Unknown thread operation")
    print(json.dumps(result))
