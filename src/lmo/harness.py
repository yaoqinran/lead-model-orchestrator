"""Preview, apply, and restore the project-local Codex configuration."""

import difflib
import json
import os
from importlib.resources import files
from pathlib import Path
from tempfile import NamedTemporaryFile

import tomlkit
from tomlkit.items import Table

from lmo.orchestrator.contracts import LMOError
from lmo.orchestrator.workflow import skill_text


def atomic_write(path: Path, content: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="", dir=path.parent, delete=False
        ) as handle:
            temp = Path(handle.name)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        if temp:
            temp.unlink(missing_ok=True)


def read_optional(path):
    return path.read_bytes().decode("utf-8") if path.is_file() else None


def write_optional(path, text):
    if text is None:
        path.unlink(missing_ok=True)
    else:
        atomic_write(path, text)


def parse_config(text):
    try:
        doc = tomlkit.parse(text or "")
    except (ValueError, tomlkit.exceptions.ParseError):
        raise LMOError("CONFIG_PARSE", "project Codex configuration is not valid TOML") from None
    servers = doc.get("mcp_servers")
    if servers is not None and not isinstance(servers, Table):
        raise LMOError("CONFIG_CONFLICT", "mcp_servers has an unexpected format")
    return doc


def codex_entry(settings, principal):
    template = files("lmo").joinpath("codex-template.toml")
    if not template.is_file():
        template = Path(__file__).resolve().parents[2] / "config/harnesses/codex.toml"
    entry = parse_config(template.read_text(encoding="utf-8"))["mcp_servers"]["lmo"].unwrap()
    entry["url"] = f"http://127.0.0.1:{settings.port}/mcp"
    entry["bearer_token_env_var"] = principal.token_env
    return entry


def sync_codex(root, settings, principal, action):
    target = root / ".codex/config.toml"
    skill = root / ".agents/skills/master-orchestrator/SKILL.md"
    backup = target.with_name("config.toml.lmo-backup.json")
    current, current_skill = read_optional(target), read_optional(skill)
    state = json.loads(backup.read_text(encoding="utf-8")) if backup.is_file() else None
    document = parse_config(current)
    servers = document.get("mcp_servers")
    existing = servers.get("lmo") if servers is not None else None
    if action == "restore":
        if state is None:
            raise LMOError("NO_BACKUP", "no LMO configuration backup exists")
        if current == state["before"] and current_skill == state["skill_before"]:
            backup.unlink()
            return "LMO backup cleared; the original configuration is already present."
        if current not in (state["after"], state["before"]) and existing != state["entry"]:
            raise LMOError("CONFIG_CONFLICT", "the managed LMO entry was changed after apply")
        if current_skill not in (state["skill_after"], state["skill_before"]):
            raise LMOError("CONFIG_CONFLICT", "the installed LMO skill was edited after apply")
        if current in (state["after"], state["before"]):
            restored = state["before"]
        else:
            del servers["lmo"]
            if not servers and not state["had_servers"]:
                del document["mcp_servers"]
            restored = tomlkit.dumps(document)
        write_optional(target, restored)
        try:
            write_optional(skill, state["skill_before"])
        except OSError:
            write_optional(target, current)
            raise
        backup.unlink()
        return "Restored the project Codex configuration and Skill."
    desired = codex_entry(settings, principal)
    new_skill = skill_text()
    if state:
        if existing == desired and current_skill == new_skill:
            return "The project Codex configuration and Skill already match."
        raise LMOError("CONFIG_CONFLICT", "restore the previous LMO configuration before changing it")
    if existing is not None:
        raise LMOError("CONFIG_CONFLICT", "the project already has an unmanaged mcp_servers.lmo entry")
    if current_skill is not None and current_skill != new_skill:
        raise LMOError("CONFIG_CONFLICT", "the project already has a different master-orchestrator Skill")
    had_servers = servers is not None
    if servers is None:
        document.add("mcp_servers", tomlkit.table(is_super_table=True))
        servers = document["mcp_servers"]
    servers.add("lmo", desired)
    updated = tomlkit.dumps(document)
    parse_config(updated)
    if action == "preview":
        diff = difflib.unified_diff(
            (current or "").splitlines(),
            updated.splitlines(),
            fromfile="current Codex config",
            tofile="proposed Codex config",
            lineterm="",
        )
        # Emit only additions. Existing user configuration may contain credentials.
        return "\n".join(line for line in diff if line.startswith("+")) + "\nSkill: " + str(skill)
    state = {
        "before": current,
        "after": updated,
        "entry": desired,
        "had_servers": had_servers,
        "skill_before": current_skill,
        "skill_after": new_skill,
    }
    atomic_write(backup, json.dumps(state, ensure_ascii=False))
    try:
        atomic_write(target, updated)
        atomic_write(skill, new_skill)
    except OSError:
        write_optional(target, current)
        write_optional(skill, current_skill)
        backup.unlink(missing_ok=True)
        raise
    return "Applied the project Codex configuration and Skill. A local restore snapshot is available."
