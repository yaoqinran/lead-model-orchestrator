"""Configuration for the local service and its model gateways."""

import os
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

import yaml
from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_validator

Name = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")]
Capability = Literal["extract", "summary"]


class ConfigModel(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class Principal(ConfigModel):
    tenant: Name
    project: Name
    actor: Name
    token_env: Name


class Model(ConfigModel):
    name: Name
    model: str = Field(min_length=1, max_length=200)
    base_url: HttpUrl
    token_env: Name | None = None
    credential_file: Path | None = None
    json_mode: bool = False
    enable_thinking: bool | None = None
    capabilities: set[Capability] = Field(default_factory=set)
    context_tokens: int = Field(default=64000, ge=1024)
    output_tokens: int = Field(default=2048, ge=64)
    concurrency: int = Field(default=2, ge=1, le=32)
    timeout_seconds: float = Field(default=60, gt=0, le=900)
    input_price_per_million: float | None = Field(default=None, ge=0)
    output_price_per_million: float | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def validate_model(self):
        url = urlsplit(str(self.base_url))
        if url.username or url.password or url.query or url.fragment:
            raise ValueError("model base_url must have no credentials, query or fragment")
        if self.output_tokens >= self.context_tokens:
            raise ValueError("output_tokens must be smaller than context_tokens")
        if self.credential_file and not self.token_env:
            raise ValueError("credential_file requires an explicit token_env lookup key")
        return self


class Scheduler(ConfigModel):
    queue_limit: int = Field(default=64, ge=1, le=10000)
    project_queue_limit: int = Field(default=32, ge=1)
    batch_limit: int = Field(default=16, ge=1, le=100)
    artifact_bytes: int = Field(default=131072, ge=1024, le=1048576)
    max_document_bytes: int = Field(default=1048576, ge=1024, le=16777216)
    uncertain_seconds: float = Field(default=90, ge=1, le=3600)
    lease_grace_seconds: float = Field(default=5, ge=1, le=60)
    circuit_failures: int = Field(default=3, ge=1)
    circuit_cooldown_seconds: float = Field(default=30, ge=1)
    primary_takeovers: int = Field(default=2, ge=0, le=32)


class Controller(ConfigModel):
    mode: Literal["primary", "fixed", "shadow", "dynamic"] = "fixed"
    queue_target_ms: float = Field(default=1000, gt=0)
    window_seconds: float = Field(default=30, gt=0)
    refresh_seconds: float = Field(default=10, gt=0)
    minimum_samples: int = Field(default=5, ge=1)
    alpha: float = Field(default=0.25, gt=0, le=1)


class Settings(ConfigModel):
    database: Path
    port: int = Field(default=8765, ge=1024, le=65535)
    principals: list[Principal] = Field(min_length=1)
    primary: Model
    workers: list[Model] = Field(min_length=1, max_length=16)
    scheduler: Scheduler = Field(default_factory=Scheduler)
    controller: Controller = Field(default_factory=Controller)

    @model_validator(mode="after")
    def validate_settings(self):
        names = [model.name for model in [self.primary, *self.workers]]
        if len(names) != len(set(names)):
            raise ValueError("model instance names must be unique")
        if any(not worker.capabilities for worker in self.workers):
            raise ValueError("every worker must declare a capability")
        if self.scheduler.project_queue_limit > self.scheduler.queue_limit:
            raise ValueError("project_queue_limit cannot exceed queue_limit")
        if self.controller.refresh_seconds > self.controller.window_seconds:
            raise ValueError("controller refresh_seconds cannot exceed window_seconds")
        if len({principal.token_env for principal in self.principals}) != len(self.principals):
            raise ValueError("principal token references must be unique")
        return self


def load_settings(path: Path) -> Settings:
    try:
        with path.open(encoding="utf-8-sig") as source:
            settings = Settings.model_validate(yaml.safe_load(source))
    except yaml.YAMLError:
        raise ValueError("invalid gateway YAML") from None
    if not settings.database.is_absolute():
        settings.database = (path.resolve().parent / settings.database).resolve()
    for model in [settings.primary, *settings.workers]:
        if model.credential_file:
            credential_file = model.credential_file.expanduser()
            if not credential_file.is_absolute():
                credential_file = path.resolve().parent / credential_file
            model.credential_file = credential_file
    return settings


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise ValueError(f"environment variable {name} is required")
    return value


def model_credential(model: Model) -> str | None:
    if model.token_env is None:
        return None
    value = os.environ.get(model.token_env, "").strip()
    if value:
        return value
    if model.credential_file:
        try:
            with model.credential_file.open(encoding="utf-8-sig") as source:
                matches = _credential_matches(yaml.safe_load(source), model.token_env)
        except (yaml.YAMLError, OSError, RecursionError):
            matches = set()
        if len(matches) == 1:
            return matches.pop()
    return required_env(model.token_env)


def _credential_matches(root, name):
    seen, matches, pending = set(), set(), [root]
    while pending:
        entry = pending.pop()
        if id(entry) in seen:
            continue
        seen.add(id(entry))
        if isinstance(entry, dict):
            value = entry.get(name)
            if isinstance(value, str) and value.strip():
                matches.add(value.strip())
            pending.extend(entry.values())
        elif isinstance(entry, list):
            pending.extend(entry)
    return matches
