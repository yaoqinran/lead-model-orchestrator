"""Versioned public contracts and model output validation."""

import json
from datetime import UTC, datetime
from typing import Annotated, Literal

from pydantic import AwareDatetime, Field, ValidationError, model_validator

from lmo.config import Capability, ConfigModel, Name

Status = Literal["queued", "running", "succeeded", "failed", "cancelled", "expired"]
TERMINAL = frozenset({"succeeded", "failed", "cancelled", "expired"})
ArtifactRef = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Text = Annotated[str, Field(min_length=1, max_length=12000)]


class TaskSpec(ConfigModel):
    schema_version: Literal[1] = 1
    run_id: Name
    task_id: Name
    idempotency_key: Name
    required_capabilities: list[Capability] = Field(min_length=1, max_length=2)
    fallback_capabilities: list[Capability] = Field(default_factory=list, max_length=2)
    objective: str = Field(min_length=1, max_length=2000)
    boundary: str = Field(min_length=1, max_length=2000)
    input_refs: list[ArtifactRef] = Field(min_length=1, max_length=20)
    depends_on: list[Name] = Field(default_factory=list, max_length=32)
    output_contract: Capability
    acceptance: list[Annotated[str, Field(max_length=512)]] = Field(default_factory=list, max_length=12)
    priority: int = Field(default=0, ge=0, le=10)
    deadline: AwareDatetime
    max_output_tokens: int | None = Field(default=None, ge=64)
    token_budget: int | None = Field(default=None, ge=64)
    budget_usd: float | None = Field(default=None, ge=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def normalize(self):
        self.deadline = self.deadline.astimezone(UTC)
        if self.task_id in self.depends_on:
            raise ValueError("a task cannot depend on itself")
        if self.output_contract not in self.required_capabilities:
            raise ValueError("output_contract must be a required capability")
        return self

    def canonical(self) -> str:
        return json.dumps(self.model_dump(mode="json"), sort_keys=True, ensure_ascii=False)


class Usage(ConfigModel):
    input_tokens: int | None = Field(default=None, ge=0)
    output_tokens: int | None = Field(default=None, ge=0)
    cached_input_tokens: int | None = Field(default=None, ge=0)
    cost_usd: float | None = Field(default=None, ge=0)
    provider_queue_ms: float | None = Field(default=None, ge=0)
    estimated: bool = False


class TaskResult(ConfigModel):
    schema_version: Literal[1] = 1
    run_id: Name
    task_id: Name
    attempt: int = Field(ge=0, le=3)
    version: int = Field(ge=1)
    status: Status
    model: str | None = None
    instance: str | None = None
    summary: str | None = None
    artifact_refs: list[ArtifactRef] = Field(default_factory=list)
    validation: list[str] = Field(default_factory=list)
    error_code: str | None = None
    elapsed_ms: float | None = None
    queue_ms: float | None = None
    usage: Usage | None = None


class Extract(ConfigModel):
    quotes: list[Text] = Field(max_length=40)


class Summary(ConfigModel):
    summary: Text
    key_points: list[Text] = Field(min_length=1, max_length=20)


CONTRACTS = {"extract": Extract, "summary": Summary}


class LMOError(Exception):
    def __init__(self, code: str, detail: str):
        super().__init__(f"{code}: {detail}")
        self.code = code


def json_object(text: str) -> dict:
    value = text.strip()
    if value.startswith("```") and value.endswith("```") and "\n" in value:
        value = value.split("\n", 1)[1][:-3].strip()
    try:
        data = json.loads(value)
    except (ValueError, RecursionError):
        raise LMOError("BAD_OUTPUT", "expected a JSON object") from None
    if not isinstance(data, dict):
        raise LMOError("BAD_OUTPUT", "expected a JSON object")
    return data


def validate_output(kind: Capability, content: str, sources: list[str]) -> dict:
    try:
        output = CONTRACTS[kind].model_validate(json_object(content))
    except ValidationError:
        raise LMOError("BAD_OUTPUT", f"output does not match {kind} schema") from None
    if isinstance(output, Extract) and any(
        not any(quote in source for source in sources) for quote in output.quotes
    ):
        raise LMOError("BAD_OUTPUT", "each quote must occur verbatim in an authorized input")
    return output.model_dump()


def utcnow() -> datetime:
    return datetime.now(UTC)
