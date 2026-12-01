"""Resolve a trusted command-provider profile and verify its provisioned identity."""

import json
import os
import subprocess
import tomllib
from pathlib import Path
from uuid import UUID


def settings_for(name):
    config = Path.home() / ".config/remote-agent"
    index = tomllib.loads((config / "permissions.toml").read_text())
    profile = (config / index["connections"][name]).resolve(strict=True)
    if not profile.is_relative_to(config.resolve()):
        raise ValueError("Profile is outside the configuration directory")
    settings = tomllib.loads(profile.read_text())
    if settings["provider"]["type"] != "command" or settings.get(
        "max_link_access"
    ) not in {"approval-required", "auto-accept-edits", "auto", "full-access"}:
        raise ValueError("Choose a writable command-provider connection")
    return settings


def control(settings, action, value=None):
    argv = settings["provider"][action]
    if not isinstance(argv, list) or not argv or not Path(argv[0]).is_absolute():
        raise ValueError("Invalid provider command")
    return json.loads(
        subprocess.check_output(
            argv,
            text=True,
            input=value,
            timeout=15 if action in {"pair", "keepalive"} else None,
        )
    )


def environment(settings):
    identity = str(UUID(control(settings, "ensure")["environmentId"]))
    if (
        "allowed_environment_ids" in settings
        and identity not in settings["allowed_environment_ids"]
    ):
        raise ValueError("Environment identity is outside the configured allowlist")
    return {**os.environ, "WB_T3_ORIGIN": settings["origin"], "WB_T3_ID": identity}


def transfer(settings, env, mode, group, paths):
    script = (
        Path(__file__).resolve().parents[1] / "experiments/native-tools/transfer.mjs"
    )
    result = subprocess.run(
        ["node", script, mode, group, *paths],
        env=env,
        input=control(settings, "pair")["credential"],
        text=True,
        stdout=subprocess.PIPE,
        check=True,
    )
    return json.loads(result.stdout)
