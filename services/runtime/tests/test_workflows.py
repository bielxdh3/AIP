from __future__ import annotations

import threading
import unittest
from unittest.mock import patch

from aip_runtime.workflows import WorkflowAdapter, WorkflowError, WorkflowState


class WorkflowAdapterTests(unittest.TestCase):
    def test_expired_workflow_emits_timeout_before_tool_approval(self) -> None:
        adapter = WorkflowAdapter()
        checkpoints: list[WorkflowState] = []
        state: WorkflowState = {
            "runId": "run-timeout",
            "agentId": "agent-astra",
            "temporaryChat": False,
            "expiresAtMs": 1,
            "steps": [
                {
                    "id": "tool-one",
                    "kind": "tool",
                    "input": {
                        "sessionId": "session-1",
                        "toolId": "calendar.create_event",
                        "input": {},
                    },
                }
            ],
            "cursor": 0,
            "results": [],
            "status": "running",
            "pendingStep": None,
            "resumeResult": None,
            "errorCode": None,
        }

        result = adapter._run(state, checkpoints.append)

        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["errorCode"], "workflow_timeout")
        self.assertIsNone(result["pendingStep"])
        self.assertEqual([item["status"] for item in checkpoints], ["failed"])

    def test_agent_step_that_finishes_after_deadline_does_not_record_result(self) -> None:
        clock = [1.0]

        def slow_agent(_step: dict[str, object], _cancel: threading.Event) -> dict[str, object]:
            clock[0] = 1.051
            return {"answer": "late"}

        adapter = WorkflowAdapter(agent_runner=slow_agent)
        state: WorkflowState = {
            "runId": "run-timeout",
            "agentId": "agent-astra",
            "temporaryChat": False,
            "expiresAtMs": 1_050,
            "steps": [{"id": "agent-one", "kind": "agent", "input": {}}],
            "cursor": 0,
            "results": [],
            "status": "running",
            "pendingStep": None,
            "resumeResult": None,
            "errorCode": None,
        }
        adapter._cancel_events[state["runId"]] = threading.Event()

        with patch("aip_runtime.workflows.time.time", side_effect=lambda: clock[0]):
            result = adapter._agent_step(state)

        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["errorCode"], "workflow_timeout")
        self.assertEqual(result.get("results"), None)
        self.assertEqual(result.get("cursor"), None)

    def test_resume_keeps_run_identity_and_pauses_for_tool_approval(self) -> None:
        adapter = WorkflowAdapter()
        checkpoints: list[WorkflowState] = []
        params = {
            "runId": "run-one",
            "agentId": "agent-astra",
            "temporaryChat": False,
            "steps": [
                {"id": "retrieve-one", "kind": "retrieve", "input": {"query": "notes"}},
                {
                    "id": "tool-one",
                    "kind": "tool",
                    "input": {
                        "sessionId": "session-1",
                        "toolId": "calendar.create_event",
                        "input": {
                            "kind": "calendarCreate",
                            "title": "A",
                            "date": "2026-12-01",
                            "start": "10:00",
                            "end": "10:30",
                        },
                    },
                },
            ],
        }

        paused = adapter.start(params, checkpoints.append)
        resumed = adapter.resume(
            {
                **params,
                "checkpoint": paused,
                "result": {"items": [{"id": "fixture-1"}]},
            },
            checkpoints.append,
        )

        self.assertEqual(resumed["runId"], "run-one")
        self.assertEqual(resumed["cursor"], 1)
        self.assertEqual(resumed["status"], "awaiting_approval")
        self.assertEqual(resumed["pendingStep"]["id"], "tool-one")  # type: ignore[index]
        self.assertGreaterEqual(len(checkpoints), 3)

    def test_denying_tool_approval_ends_without_running_later_steps(self) -> None:
        adapter = WorkflowAdapter()
        params = {
            "runId": "run-two",
            "agentId": "agent-astra",
            "steps": [
                {
                    "id": "tool-one",
                    "kind": "tool",
                    "input": {
                        "sessionId": "session-1",
                        "toolId": "calendar.create_event",
                        "input": {
                            "kind": "calendarCreate",
                            "title": "A",
                            "date": "2026-12-01",
                            "start": "10:00",
                            "end": "10:30",
                        },
                    },
                },
                {"id": "retrieve-two", "kind": "retrieve", "input": {"query": "later"}},
            ],
        }
        paused = adapter.start(params, lambda _state: None)
        denied = adapter.resume(
            {
                **params,
                "checkpoint": paused,
                "result": {"approved": False},
            },
            lambda _state: None,
        )

        self.assertEqual(denied["status"], "denied")
        self.assertEqual(denied["cursor"], 0)
        self.assertEqual(denied["results"], [])

    def test_temporary_chat_rejects_tool_steps_and_never_returns_checkpoint(self) -> None:
        adapter = WorkflowAdapter()
        with self.assertRaisesRegex(WorkflowError, "workflow_temporary_mutation_blocked"):
            adapter.start(
                {
                    "runId": "temp-run",
                    "agentId": "agent-astra",
                    "temporaryChat": True,
                    "steps": [
                        {
                            "id": "tool-one",
                            "kind": "tool",
                            "input": {
                                "sessionId": "session-1",
                                "toolId": "calendar.create_event",
                                "input": {
                                    "kind": "calendarCreate",
                                    "title": "A",
                                    "date": "2026-12-01",
                                    "start": "10:00",
                                    "end": "10:30",
                                },
                            },
                        }
                    ],
                },
                lambda _state: None,
            )


if __name__ == "__main__":
    unittest.main()
