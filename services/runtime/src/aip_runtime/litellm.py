"""Optional LiteLLM SDK adapter for explicitly enabled remote chat models."""

from __future__ import annotations

import importlib
import importlib.util
import logging
import os
import threading
from collections.abc import Callable, Iterator, Mapping
from contextlib import suppress
from typing import cast

from .ollama import (
    MAX_PROVIDER_PAYLOAD_BYTES,
    CancelledError,
    ConnectionLike,
    ProviderError,
    ResponseLike,
)
from .protocol import (
    MAX_ASSISTANT_OUTPUT_BYTES,
    MAX_DISCOVERED_MODELS,
    MAX_STREAM_CHUNK_BYTES,
)

MAX_LITELLM_MODEL_ID_LENGTH = 192
LITELLM_ENABLED_ENV = "AIP_LITELLM_ENABLED"
LITELLM_MODELS_ENV = "AIP_LITELLM_MODELS"
Completion = Callable[..., object]


def litellm_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """Only the exact value 1 enables any LiteLLM route."""

    values = os.environ if environ is None else environ
    return values.get(LITELLM_ENABLED_ENV, "").strip() == "1"


def litellm_sdk_available() -> bool:
    try:
        return importlib.util.find_spec("litellm") is not None
    except (ImportError, ModuleNotFoundError, ValueError):
        return False


def valid_litellm_model_id(value: str) -> bool:
    return (
        bool(value)
        and len(value) <= MAX_LITELLM_MODEL_ID_LENGTH
        and "/" in value
        and all(
            character.isascii() and (character.isalnum() or character in "._:/-")
            for character in value
        )
        and not value.startswith("/")
        and not value.endswith("/")
    )


def configured_litellm_models(environ: dict[str, str] | None = None) -> list[dict[str, object]]:
    """Return bounded, static model metadata; discovery never calls a provider."""

    values = os.environ if environ is None else environ
    if not litellm_enabled(values):
        return []
    model_ids = values.get(LITELLM_MODELS_ENV, "").split(";")
    models: list[dict[str, object]] = []
    seen: set[str] = set()
    for model_id in model_ids:
        model_id = model_id.strip()
        if not valid_litellm_model_id(model_id) or model_id in seen:
            continue
        seen.add(model_id)
        models.append(
            {
                "ref": f"litellm:{model_id}",
                "providerModelId": model_id,
                "displayName": model_id,
                "size": 0,
                "family": None,
                "parameterSize": None,
                "quantization": None,
                "capabilities": ["completion", "remote"],
            }
        )
        if len(models) >= MAX_DISCOVERED_MODELS:
            break
    return models


def litellm_model_details(model_id: str) -> dict[str, object]:
    if not valid_litellm_model_id(model_id):
        raise ProviderError("provider_model_invalid")
    return {"providerModelId": model_id, "capabilities": ["completion", "remote"]}


class _StreamConnection:
    """Expose a LiteLLM stream's close operation to the runtime cancel path."""

    def __init__(self, stream: object) -> None:
        self._stream = stream

    def request(
        self,
        method: str,
        url: str,
        body: str | bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        del method, url, body, headers

    def getresponse(self) -> ResponseLike:
        return cast(ResponseLike, self._stream)

    def close(self) -> None:
        close = getattr(self._stream, "close", None)
        if callable(close):
            close()


class LiteLLMClient:
    """Stream chat through LiteLLM without exposing provider exception text."""

    def __init__(self, completion: Completion | None = None) -> None:
        self._completion = completion

    def stream_chat(
        self,
        *,
        model_id: str,
        messages: list[dict[str, str]],
        keep_alive_minutes: int,
        cancel_event: threading.Event,
        observe_connection: Callable[[ConnectionLike | None], None],
        emit_chunk: Callable[[int, str], None],
    ) -> None:
        del keep_alive_minutes
        if cancel_event.is_set():
            raise CancelledError()
        if not valid_litellm_model_id(model_id):
            raise ProviderError("provider_model_invalid")
        completion = self._completion
        if completion is None:
            completion = self._load_completion()
            self._completion = completion
        try:
            stream = completion(
                model=model_id,
                messages=messages,
                stream=True,
                timeout=30,
            )
        except Exception:
            raise ProviderError("provider_route_failed") from None

        connection = _StreamConnection(stream)
        observe_connection(connection)
        sequence = 0
        total_bytes = 0
        try:
            for item in cast(Iterator[object], stream):
                if cancel_event.is_set():
                    raise CancelledError()
                content = _chunk_content(item)
                if not content:
                    continue
                encoded_size = len(content.encode("utf-8"))
                if encoded_size > MAX_PROVIDER_PAYLOAD_BYTES:
                    raise ProviderError("provider_chunk_too_large")
                total_bytes += encoded_size
                if total_bytes > MAX_ASSISTANT_OUTPUT_BYTES:
                    raise ProviderError("provider_output_too_large")
                for part in _bounded_text_chunks(content):
                    if cancel_event.is_set():
                        raise CancelledError()
                    sequence += 1
                    emit_chunk(sequence, part)
        except ProviderError:
            raise
        except Exception:
            if cancel_event.is_set():
                raise CancelledError() from None
            raise ProviderError("provider_route_failed") from None
        finally:
            observe_connection(None)
            with suppress(Exception):
                connection.close()

    @staticmethod
    def _load_completion() -> Completion:
        try:
            module = importlib.import_module("litellm")
        except ImportError:
            raise ProviderError("provider_unavailable") from None
        for setting, value in (
            ("set_verbose", False),
            ("suppress_debug_info", True),
            ("turn_off_message_logging", True),
            ("callbacks", []),
        ):
            with suppress(Exception):
                setattr(module, setting, value)
        for logger_name in ("litellm", "LiteLLM"):
            logging.getLogger(logger_name).disabled = True
        completion = getattr(module, "completion", None)
        if not callable(completion):
            raise ProviderError("provider_unavailable")
        return cast(Completion, completion)


def _chunk_content(value: object) -> str:
    choices = _member(value, "choices")
    if not isinstance(choices, (list, tuple)) or not choices:
        return ""
    delta = _member(choices[0], "delta")
    content = _member(delta, "content")
    return content if isinstance(content, str) else ""


def _member(value: object, name: str) -> object:
    if isinstance(value, dict):
        return value.get(name)
    return getattr(value, name, None)


def _bounded_text_chunks(value: str) -> Iterator[str]:
    chunk: list[str] = []
    chunk_bytes = 0
    for character in value:
        character_bytes = len(character.encode("utf-8"))
        if chunk and chunk_bytes + character_bytes > MAX_STREAM_CHUNK_BYTES:
            yield "".join(chunk)
            chunk = []
            chunk_bytes = 0
        chunk.append(character)
        chunk_bytes += character_bytes
    if chunk:
        yield "".join(chunk)
