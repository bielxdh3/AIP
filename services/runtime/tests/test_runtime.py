from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

from aip_runtime import PROTOCOL_VERSION, handle_line, health_document
from aip_runtime.protocol import ProtocolError, encode_message, parse_request


class RuntimeProtocolTests(unittest.TestCase):
    def test_health_document_is_deterministic(self) -> None:
        expected = {
            "capabilities": [
                "ollama.discovery",
                "ollama.chat",
                "generation.cancel",
                "workflow.checkpoint",
                "workflow.resume",
            ],
            "name": "aip-runtime",
            "protocolVersion": PROTOCOL_VERSION,
            "status": "ready",
        }
        self.assertEqual(health_document(), expected)
        self.assertEqual(encode_message(health_document()), encode_message(expected))

    def test_health_request_round_trip(self) -> None:
        response, should_stop = handle_line(
            json.dumps(
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "id": "health-test",
                    "method": "runtime.health",
                    "params": {},
                }
            )
        )
        self.assertFalse(should_stop)
        self.assertEqual(response["id"], "health-test")
        self.assertEqual(response["result"]["status"], "ready")  # type: ignore[index]

    def test_supervised_workflow_start_is_accepted_by_the_versioned_protocol(self) -> None:
        line = json.dumps(
            {
                "protocolVersion": PROTOCOL_VERSION,
                "id": "workflow-start",
                "method": "workflow.start",
                "params": {
                    "runId": "run-a",
                    "agentId": "astra",
                    "steps": [{"id": "step-a", "kind": "retrieve", "input": {}}],
                    "temporaryChat": False,
                },
            }
        )
        try:
            request = parse_request(line)
        except ProtocolError as error:
            self.fail(f"versioned workflow.start must be accepted: {error.code}")
        self.assertEqual(request["method"], "workflow.start")

    def test_malformed_and_wrong_version_messages_are_rejected(self) -> None:
        malformed, _ = handle_line("not-json")
        wrong_version, _ = handle_line(
            '{"protocolVersion":99,"id":"x","method":"runtime.health","params":{}}'
        )
        unknown_field, _ = handle_line(
            '{"protocolVersion":1,"id":"x","method":"runtime.health","params":{},"extra":true}'
        )
        invalid_id, _ = handle_line(
            '{"protocolVersion":1,"id":"bad id","method":"runtime.health","params":{}}'
        )
        self.assertEqual(malformed["error"]["code"], "malformed_json")  # type: ignore[index]
        self.assertEqual(wrong_version["error"]["code"], "unsupported_protocol")  # type: ignore[index]
        self.assertEqual(unknown_field["error"]["code"], "invalid_envelope")  # type: ignore[index]
        self.assertEqual(invalid_id["error"]["code"], "invalid_request_id")  # type: ignore[index]

    def test_health_cli_is_deterministic(self) -> None:
        source_root = Path(__file__).resolve().parents[1] / "src"
        environment = {"PYTHONPATH": str(source_root)}
        completed = subprocess.run(
            [sys.executable, "-m", "aip_runtime", "--health"],
            check=True,
            capture_output=True,
            text=True,
            env=environment,
        )
        self.assertEqual(json.loads(completed.stdout), health_document())
        self.assertEqual(completed.stderr, "")


if __name__ == "__main__":
    unittest.main()
