import json

import httpx
import pytest

from lmo.config import Settings
from lmo.providers.openai import Gateway


@pytest.fixture
def settings(tmp_path):
    return Settings.model_validate(
        {
            "database": tmp_path / "state.sqlite3",
            "principals": [
                {"tenant": "test", "project": "pilot", "actor": "me", "token_env": "TEST_LMO_TOKEN"},
                {"tenant": "test", "project": "other", "actor": "other", "token_env": "TEST_LMO_OTHER_TOKEN"},
            ],
            "primary": {
                "name": "deepseek",
                "model": "test-deepseek",
                "base_url": "https://gateway.example.invalid/v1",
            },
            "workers": [
                {
                    "name": "qwen",
                    "model": "test-qwen",
                    "base_url": "https://gateway.example.invalid/v1",
                    "capabilities": ["extract", "summary"],
                    "concurrency": 2,
                },
            ],
            "scheduler": {"uncertain_seconds": 1, "lease_grace_seconds": 1},
        }
    )


def json_reply(data):
    return httpx.Response(
        200,
        json={
            "choices": [{"message": {"role": "assistant", "content": json.dumps(data, ensure_ascii=False)}}],
            "usage": {"prompt_tokens": 18, "completion_tokens": 8},
        },
    )


async def mocked_gateway(handler):
    gateway = Gateway()
    await gateway.client.aclose()
    gateway.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return gateway
