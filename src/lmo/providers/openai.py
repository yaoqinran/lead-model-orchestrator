"""OpenAI-compatible Chat Completions with explicit transport and usage handling."""

import asyncio
import json
from dataclasses import dataclass
from time import perf_counter

import httpx
from pydantic import ValidationError

from lmo.config import Model, model_credential
from lmo.orchestrator.contracts import LMOError, Usage


class ProviderError(LMOError):
    def __init__(self, code, detail, *, transient=False, uncertain=False):
        super().__init__(code, detail)
        self.transient = transient
        self.uncertain = uncertain


@dataclass(frozen=True)
class Reply:
    text: str
    usage: Usage
    message: dict
    elapsed_ms: float
    first_token_ms: float | None = None


def estimate_tokens(messages, tools=None):
    # A deliberately conservative bound for byte-based tokenizers plus message framing.
    serialized = json.dumps([messages, tools], ensure_ascii=False, separators=(",", ":"))
    return len(serialized.encode("utf-8")) + 64


def price(model: Model, input_tokens: int, output_tokens: int) -> float | None:
    if model.input_price_per_million is None or model.output_price_per_million is None:
        return None
    return (
        input_tokens * model.input_price_per_million + output_tokens * model.output_price_per_million
    ) / 1e6


def _usage(model, usage, response):
    usage = usage if isinstance(usage, dict) else {}
    cached = usage.get("prompt_tokens_details") or {}
    prompt, completion = usage.get("prompt_tokens"), usage.get("completion_tokens")
    valid_counts = type(prompt) is int and type(completion) is int and prompt >= 0 and completion >= 0
    try:
        return Usage(
            input_tokens=prompt,
            output_tokens=completion,
            cached_input_tokens=cached.get("cached_tokens") if isinstance(cached, dict) else None,
            cost_usd=price(model, prompt, completion) if valid_counts else None,
            provider_queue_ms=response.get("queue_time_ms"),
        )
    except ValidationError:
        return Usage()


class Gateway:
    def __init__(self):
        self.client = httpx.AsyncClient(trust_env=False, follow_redirects=False)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.client.aclose()

    @staticmethod
    def _headers(model):
        try:
            token = model_credential(model)
        except ValueError:
            raise ProviderError("AUTH", f"missing configured credential for {model.name}") from None
        return {"Authorization": f"Bearer {token}"} if token else {}

    @staticmethod
    def _status(response):
        status = response.status_code
        if 200 <= status < 300:
            return
        if status in (401, 403):
            raise ProviderError("AUTH", f"model gateway HTTP {status}")
        if status == 429:
            raise ProviderError("RATE_LIMIT", "model gateway HTTP 429", transient=True)
        if status == 408 or status >= 500:
            raise ProviderError("UPSTREAM", f"model gateway HTTP {status}", transient=True, uncertain=True)
        raise ProviderError("BAD_REQUEST", f"model gateway HTTP {status}")

    async def models(self, model):
        try:
            response = await self.client.get(
                str(model.base_url).rstrip("/") + "/models",
                headers=self._headers(model),
                timeout=min(10, model.timeout_seconds),
            )
            self._status(response)
            data = response.json()["data"]
            return [item["id"] for item in data if isinstance(item, dict) and isinstance(item.get("id"), str)]
        except httpx.RequestError:
            raise ProviderError("TRANSPORT", "could not reach model list", transient=True) from None
        except (KeyError, TypeError, ValueError):
            raise ProviderError("BAD_OUTPUT", "provider model list has an unexpected format") from None

    async def chat(self, model, messages, output_tokens, *, tools=None, stream=False, timeout=None):
        limit = min(model.timeout_seconds, timeout) if timeout is not None else model.timeout_seconds
        if limit <= 0:
            raise ProviderError("DEADLINE", "no time remains for model request")
        payload = {"model": model.model, "messages": messages, "max_tokens": output_tokens}
        if model.enable_thinking is not None:
            payload["chat_template_kwargs"] = {"enable_thinking": model.enable_thinking}
        if tools:
            payload.update(tools=tools, tool_choice="auto")
        elif model.json_mode and not stream:
            payload["response_format"] = {"type": "json_object"}
        if stream:
            payload["stream"] = True
        start = perf_counter()
        headers = self._headers(model)
        url = str(model.base_url).rstrip("/") + "/chat/completions"
        try:
            async with asyncio.timeout(limit):
                if stream:
                    body = await self._stream(url, headers, payload, limit, start)
                else:
                    response = await self.client.post(url, headers=headers, json=payload, timeout=limit)
                    self._status(response)
                    body = response.json()
            message = body["choices"][0]["message"]
            text = message.get("content") or ""
            if not isinstance(text, str):
                raise TypeError("nontext content")
            usage = _usage(model, body.get("usage"), body)
            return Reply(text, usage, message, (perf_counter() - start) * 1000, body.get("first_token_ms"))
        except (TimeoutError, httpx.TimeoutException):
            raise ProviderError(
                "TIMEOUT", "model request timed out", transient=True, uncertain=True
            ) from None
        except httpx.ConnectError:
            raise ProviderError("TRANSPORT", "could not connect to model gateway", transient=True) from None
        except httpx.RequestError:
            raise ProviderError(
                "TRANSPORT", "model transport interrupted", transient=True, uncertain=True
            ) from None
        except (KeyError, IndexError, TypeError, ValueError, AttributeError, RecursionError):
            raise ProviderError("BAD_OUTPUT", "model gateway response has an unexpected format") from None

    async def _stream(self, url, headers, payload, timeout, started):
        parts, usage = [], None
        finished = False
        first_token, queue_time = None, None
        async with self.client.stream(
            "POST", url, headers=headers, json=payload, timeout=timeout
        ) as response:
            self._status(response)
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    finished = True
                    break
                event = json.loads(data)
                usage = event.get("usage") or usage
                queue_time = event.get("queue_time_ms", queue_time)
                for choice in event.get("choices", []):
                    finished = finished or bool(choice.get("finish_reason"))
                    text = choice.get("delta", {}).get("content")
                    if isinstance(text, str) and text:
                        if first_token is None:
                            first_token = (perf_counter() - started) * 1000
                        parts.append(text)
        if not finished:
            raise ProviderError(
                "TRANSPORT", "model stream ended before completion", transient=True, uncertain=True
            )
        return {
            "choices": [{"message": {"role": "assistant", "content": "".join(parts)}}],
            "usage": usage,
            "first_token_ms": first_token,
            "queue_time_ms": queue_time,
        }
