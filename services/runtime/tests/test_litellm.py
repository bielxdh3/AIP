from __future__ import annotations

import threading
import unittest
from unittest.mock import patch

from aip_runtime.litellm import (
    LiteLLMClient,
    configured_litellm_models,
    litellm_enabled,
)
from aip_runtime.ollama import ConnectionLike


class LiteLLMAdapterTests(unittest.TestCase):
    def test_disabled_mode_never_exposes_configured_remote_models(self) -> None:
        environment = {
            "AIP_LITELLM_ENABLED": "0",
            "AIP_LITELLM_MODELS": "openai/example-model",
        }
        self.assertFalse(litellm_enabled(environment))
        self.assertEqual(configured_litellm_models(environment), [])

    def test_enabled_discovery_is_static_bounded_and_deduplicated(self) -> None:
        environment = {
            "AIP_LITELLM_ENABLED": "1",
            "AIP_LITELLM_MODELS": (
                "openai/example-model;anthropic/another-model;openai/example-model;invalid;"
            ),
        }
        models = configured_litellm_models(environment)
        self.assertEqual(
            [model["ref"] for model in models],
            ["litellm:openai/example-model", "litellm:anthropic/another-model"],
        )
        self.assertEqual(models[0]["capabilities"], ["completion", "remote"])

    def test_streaming_uses_model_routing_and_emits_only_text(self) -> None:
        requests: list[dict[str, object]] = []

        def completion(**kwargs: object) -> object:
            requests.append(kwargs)
            return iter(
                [
                    {"choices": [{"delta": {"content": "Hello"}}]},
                    {"choices": [{"delta": {"content": " remote"}}]},
                ]
            )

        chunks: list[tuple[int, str]] = []
        observed: list[ConnectionLike | None] = []
        LiteLLMClient(completion).stream_chat(
            model_id="openai/example-model",
            messages=[{"role": "user", "content": "Hello"}],
            keep_alive_minutes=15,
            cancel_event=threading.Event(),
            observe_connection=observed.append,
            emit_chunk=lambda sequence, content: chunks.append((sequence, content)),
        )

        self.assertEqual(requests[0]["model"], "openai/example-model")
        self.assertTrue(requests[0]["stream"])
        self.assertEqual(chunks, [(1, "Hello"), (2, " remote")])
        self.assertIsNotNone(observed[0])
        self.assertIsNone(observed[-1])

    def test_imported_sdk_settings_disable_verbose_and_message_logging(self) -> None:
        class FakeSDK:
            set_verbose = True
            suppress_debug_info = False
            turn_off_message_logging = False
            callbacks: list[object] = ["fixture"]
            completion = staticmethod(lambda **_kwargs: iter(()))

        with patch("aip_runtime.litellm.importlib.import_module", return_value=FakeSDK):
            completion = LiteLLMClient._load_completion()
        self.assertTrue(callable(completion))
        self.assertFalse(FakeSDK.set_verbose)
        self.assertTrue(FakeSDK.suppress_debug_info)
        self.assertTrue(FakeSDK.turn_off_message_logging)
        self.assertEqual(FakeSDK.callbacks, [])


if __name__ == "__main__":
    unittest.main()
