import json
import os
import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
client = runpy.run_path(str(ROOT / "bin/workspace-client"))
launcher = runpy.run_path(str(ROOT / "bin/remote-agent"))


class PolicyTests(unittest.TestCase):
    def test_remote_origin_requires_https(self):
        for validate in (launcher["checked_origin"], client["origin"]):
            self.assertEqual(
                validate("http://127.0.0.1:3773/"), "http://127.0.0.1:3773"
            )
            for value in (
                "http://example.com",
                "https://user:pw@example.com",
                "https://example.com/?query",
            ):
                with self.subTest(value=value), self.assertRaises(ValueError):
                    validate(value)

    def test_checkout_rejects_remote_docker_socket(self):
        with (
            patch.dict(
                os.environ, {"DOCKER_CONTEXT": "", "DOCKER_HOST": "ssh://dev-host"}
            ),
            self.assertRaisesRegex(ValueError, "local Docker"),
        ):
            client["local_docker"]()

    def test_git_metadata_is_never_an_allowed_path(self):
        for name in ("../notes", "/absolute/file", ".Git/config", "src/.git/config"):
            self.assertFalse(client["allowed"](name, ["**"], []))


class WorktreeTests(unittest.TestCase):
    def setUp(self):
        # Docker Desktop and Colima share the Mac home directory by default.
        temp = tempfile.TemporaryDirectory(dir=Path.home(), prefix=".workbench-test-")
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        repo = root / "source"
        self.worktree = root / "worktree"
        self.run = root / "run"
        self.run.mkdir()
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        client["git"](repo, "commit", "-q", "--allow-empty", "-m", "Initial commit")
        client["git"](repo, "worktree", "add", "-q", "--detach", str(self.worktree))
        (self.worktree / "note.txt").write_text("initial\n")
        (self.worktree / "private.txt").write_text("excluded\n")
        self.cfg = {
            "defaults": {"exclude": []},
            "project": {
                "root": str(self.worktree),
                "snapshot": {"include": ["note.txt"]},
                "apply": {"paths": ["note.txt"]},
            },
        }
        self.record = {"base": client["prepare_checkout"](self.run, self.cfg)}
        self.checkout = self.run / "checkout"

    def test_writeback_requires_allowed_paths(self):
        self.assertFalse((self.checkout / "private.txt").exists())
        (self.checkout / "note.txt").write_text("changed\n")
        (self.checkout / "other.txt").write_text("new\n")
        with self.assertRaisesRegex(ValueError, "outside policy"):
            client["changes"](self.run, self.cfg, self.record, True)
        self.assertEqual((self.worktree / "note.txt").read_text(), "initial\n")

    def test_conflicting_local_edit_survives(self):
        (self.checkout / "note.txt").write_text("agent edit\n")
        (self.worktree / "note.txt").write_text("local edit\n")
        with self.assertRaises(subprocess.CalledProcessError):
            client["changes"](self.run, self.cfg, self.record, True)
        self.assertEqual((self.worktree / "note.txt").read_text(), "local edit\n")

    @unittest.skipUnless(
        os.environ.get("WORKBENCH_TEST_IMAGE"), "set WORKBENCH_TEST_IMAGE for Docker"
    )
    def test_offline_command_result_and_reviewed_writeback(self):
        self.record.update(threadId="test-thread", runId="test-turn")
        rule = {
            "agent": "example",
            "model": "example-model",
            "return_tool_output": True,
            "checkout_network": False,
            "checkout_image": os.environ["WORKBENCH_TEST_IMAGE"],
        }

        def read_turn(tool, args):
            self.assertEqual(
                (tool, args["threadId"]), ("t3_thread_read", "test-thread")
            )
            return {
                "thread": {
                    "threadId": "test-thread",
                    "latestRunId": "test-turn",
                    "providerInstanceId": "example",
                    "model": "example-model",
                    "runtimeMode": "approval-required",
                },
                "recentRuns": [{"runId": "test-turn", "status": "completed"}],
                "items": [
                    {
                        "runId": "test-turn",
                        "type": "assistant_message",
                        "sourceThreadId": "test-thread",
                        "itemId": "test-item",
                        "textTruncated": False,
                        "text": json.dumps(
                            {
                                "remote_agent_shell": "test ! -e private.txt && echo updated >> note.txt && cat note.txt"
                            }
                        ),
                    }
                ],
            }

        for _ in range(2):
            client["bridge"](
                self.run, self.record, rule, "approval-required", read_turn
            )
            method, payload = self.record["pending"]
            self.assertEqual(method, "t3_thread_send")
            result = json.loads(payload["message"].split("\n", 1)[1])
            self.assertEqual(result["exitCode"], 0, result["output"])
            self.assertEqual(result["output"], "initial\nupdated\n")
        self.assertEqual((self.worktree / "note.txt").read_text(), "initial\n")
        self.assertEqual(
            client["changes"](self.run, self.cfg, self.record, False)["files"],
            ["note.txt"],
        )
        client["changes"](self.run, self.cfg, self.record, True)
        self.assertEqual((self.worktree / "note.txt").read_text(), "initial\nupdated\n")


if __name__ == "__main__":
    unittest.main()
