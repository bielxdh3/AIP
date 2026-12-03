"""Bounded MCP client calls delegated by the Rust-owned runtime boundary."""

from __future__ import annotations

import asyncio
import json
import threading
from typing import Any
from urllib.parse import urlsplit

from mcp import Client, StdioServerParameters
from mcp.client.streamable_http import streamable_http_client

from .protocol import MAX_MCP_CATALOG_ITEMS, MAX_MCP_RESULT_BYTES, ProtocolError

MAX_MCP_TIMEOUT_SECONDS = 15
MAX_MCP_ARGS = 16
MAX_MCP_TEXT_LENGTH = 2_048
MAX_MCP_INPUT_BYTES = 8_192


def _text(value: object, maximum: int, code: str = "mcp_request_invalid") -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value.encode("utf-8")) > maximum
        or any(ord(character) < 32 for character in value)
    ):
        raise ProtocolError(code)
    return value


def _arguments(value: object) -> dict[str, object]:
    if not isinstance(value, dict) or len(value) > MAX_MCP_ARGS:
        raise ProtocolError("mcp_request_invalid")
    try:
        encoded = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode()
    except (TypeError, ValueError) as error:
        raise ProtocolError("mcp_request_invalid") from error
    if len(encoded) > MAX_MCP_INPUT_BYTES:
        raise ProtocolError("mcp_request_invalid")
    return value


def _server_transport(params: dict[str, Any]) -> tuple[str, object]:
    transport = params.get("transport")
    if transport == "stdio":
        command = _text(params.get("command"), 512)
        args = params.get("args", [])
        env = params.get("env", {})
        if (
            not isinstance(args, list)
            or len(args) > MAX_MCP_ARGS
            or any(not isinstance(argument, str) or len(argument) > 1_024 for argument in args)
            or not isinstance(env, dict)
            or len(env) > MAX_MCP_ARGS
            or any(
                not isinstance(name, str)
                or not name.isascii()
                or not name.replace("_", "").isalnum()
                or not isinstance(value, str)
                or len(value) > 1_024
                for name, value in env.items()
            )
        ):
            raise ProtocolError("mcp_request_invalid")
        return transport, StdioServerParameters(command=command, args=args, env=env)

    if transport == "http":
        endpoint = _text(params.get("endpoint"), 2_048)
        if params.get("ownerHttpOptIn") is not True:
            raise ProtocolError("mcp_http_opt_in_required")
        parsed = urlsplit(endpoint)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username
            or parsed.fragment
        ):
            raise ProtocolError("mcp_request_invalid")
        try:
            if parsed.port == 0:
                raise ValueError("port must be nonzero")
        except ValueError as error:
            raise ProtocolError("mcp_request_invalid") from error
        return transport, endpoint

    raise ProtocolError("mcp_request_invalid")


def _json_model(item: object) -> dict[str, object]:
    model_dump = getattr(item, "model_dump", None)
    if not callable(model_dump):
        raise ProtocolError("mcp_response_invalid")
    dumped = model_dump(mode="json", by_alias=True)
    if not isinstance(dumped, dict):
        raise ProtocolError("mcp_response_invalid")
    return dumped


def _bounded_result(result: dict[str, object]) -> dict[str, object]:
    try:
        encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError) as error:
        raise ProtocolError("mcp_response_invalid") from error
    if len(encoded) > MAX_MCP_RESULT_BYTES:
        raise ProtocolError("mcp_response_oversized")
    return result


async def _with_client(
    transport: str,
    connection: object,
    operation: str,
    params: dict[str, Any],
) -> dict[str, object]:
    if transport == "stdio":
        async with Client(connection) as client:  # type: ignore[arg-type]
            return await _client_operation(client, operation, params)

    import httpx2

    timeout = httpx2.Timeout(10.0, read=10.0)
    async with httpx2.AsyncClient(timeout=timeout) as http_client:
        transport_client = streamable_http_client(str(connection), http_client=http_client)
        async with Client(transport_client) as client:
            return await _client_operation(client, operation, params)


async def _client_operation(
    client: Client, operation: str, params: dict[str, Any]
) -> dict[str, object]:
    if operation == "discover":
        tools = await client.list_tools()
        resources = await client.list_resources()
        prompts = await client.list_prompts()
        if any(
            len(items) > MAX_MCP_CATALOG_ITEMS
            for items in (tools.tools, resources.resources, prompts.prompts)
        ):
            raise ProtocolError("mcp_response_oversized")
        return _bounded_result(
            {
                "tools": [_json_model(item) for item in tools.tools],
                "resources": [_json_model(item) for item in resources.resources],
                "prompts": [_json_model(item) for item in prompts.prompts],
            }
        )

    action = params.get("action")
    name = _text(params.get("name"), MAX_MCP_TEXT_LENGTH)
    if action == "tool":
        result_payload = _json_model(
            await client.call_tool(name, _arguments(params.get("arguments", {})))
        )
    elif action == "resource":
        result_payload = _json_model(await client.read_resource(name))
    elif action == "prompt":
        arguments = params.get("arguments", {})
        if (
            not isinstance(arguments, dict)
            or len(arguments) > MAX_MCP_ARGS
            or any(
                not isinstance(key, str)
                or not isinstance(value, str)
                or len(key) > MAX_MCP_TEXT_LENGTH
                or len(value.encode("utf-8")) > MAX_MCP_INPUT_BYTES
                for key, value in arguments.items()
            )
        ):
            raise ProtocolError("mcp_request_invalid")
        result_payload = _json_model(await client.get_prompt(name, arguments))
    else:
        raise ProtocolError("mcp_request_invalid")
    return _bounded_result({"result": result_payload})


def handle_mcp_request(
    method: str,
    params: dict[str, Any],
    cancel_event: threading.Event,
) -> dict[str, object]:
    if method not in {"mcp.discover", "mcp.invoke"}:
        raise ProtocolError("mcp_request_invalid")
    transport, connection = _server_transport(params)
    timeout = params.get("timeoutSeconds", MAX_MCP_TIMEOUT_SECONDS)
    if (
        not isinstance(timeout, int)
        or isinstance(timeout, bool)
        or not 1 <= timeout <= MAX_MCP_TIMEOUT_SECONDS
    ):
        raise ProtocolError("mcp_request_invalid")
    operation = "discover" if method == "mcp.discover" else "invoke"

    async def run() -> dict[str, object]:
        task = asyncio.create_task(_with_client(transport, connection, operation, params))
        try:
            while not task.done():
                if cancel_event.is_set():
                    task.cancel()
                    raise ProtocolError("mcp_call_cancelled")
                await asyncio.wait({task}, timeout=0.05)
            return await task
        finally:
            if not task.done():
                task.cancel()

    try:
        return asyncio.run(asyncio.wait_for(run(), timeout=float(timeout)))
    except TimeoutError as error:
        raise ProtocolError("mcp_request_timeout") from error
    except asyncio.CancelledError as error:
        raise ProtocolError("mcp_call_cancelled") from error
    except ExceptionGroup as error:
        raise ProtocolError("mcp_server_unavailable") from error
