"""Run low-volume model compatibility probes."""

from lmo.config import model_credential
from lmo.orchestrator.contracts import LMOError, json_object

PROBE = [{"role": "user", "content": 'Return {"lmo":"ok"} as JSON.'}]
ECHO = {
    "type": "function",
    "function": {
        "name": "lmo_probe",
        "description": "Return a connectivity probe.",
        "parameters": {"type": "object", "properties": {"value": {"type": "string"}}, "required": ["value"]},
    },
}


async def check_models(settings, gateway):
    report = {}
    for model in [settings.primary, *settings.workers]:
        try:
            model_credential(model)
            configured = True
        except ValueError:
            configured = False
        report[model.name] = record = {"model": model.model, "credential_configured": configured}
        try:
            record["listed"] = model.model in await gateway.models(model)
        except LMOError as error:
            record["list_error"] = error.code
        try:
            reply = await gateway.chat(model, PROBE, min(512, model.output_tokens))
            record["chat"] = bool(reply.text.strip())
            record["usage"] = reply.usage.model_dump()
        except LMOError as error:
            record.update(chat=False, chat_error=error.code)
        if not record["chat"] or model.name != settings.primary.name:
            continue
        try:
            stream = await gateway.chat(model, PROBE, min(512, model.output_tokens), stream=True)
            record["stream"] = bool(stream.text.strip())
        except LMOError as error:
            record.update(stream=False, stream_error=error.code)
        try:
            record["tool_roundtrip"] = await tool_roundtrip(gateway, model)
        except LMOError as error:
            record.update(tool_roundtrip=False, tool_error=error.code)
        except (IndexError, KeyError, TypeError, AttributeError):
            record.update(tool_roundtrip=False, tool_error="BAD_OUTPUT")
    return {
        "models": report,
        "gpu_co_location": None,
        "note": "Verify GPU placement with the inference operator.",
    }


async def tool_roundtrip(gateway, model):
    prompt = [
        {
            "role": "user",
            "content": "Call lmo_probe with value probe. After the tool result, "
            'return exactly {"probe_result":"lmo-connectivity-confirmed"}. Call the tool now.',
        }
    ]
    reply = await gateway.chat(model, prompt, min(1024, model.output_tokens), tools=[ECHO])
    call = (reply.message.get("tool_calls") or [])[0]
    if (
        call["function"]["name"] != "lmo_probe"
        or json_object(call["function"]["arguments"])["value"] != "probe"
    ):
        return False
    exchange = [
        *prompt,
        reply.message,
        {"role": "tool", "tool_call_id": call["id"], "content": "lmo-connectivity-confirmed"},
    ]
    final = await gateway.chat(model, exchange, min(1024, model.output_tokens), tools=[ECHO])
    return json_object(final.text).get("probe_result") == "lmo-connectivity-confirmed"
