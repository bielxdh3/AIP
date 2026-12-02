"""Bounded LangGraph adapter; Rust remains the authority for persisted state and tools."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable
from copy import deepcopy
from typing import Any, TypedDict, cast

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph

from aip_runtime.protocol import ProtocolError, bounded_identifier

MAX_WORKFLOW_STEPS = 8
MAX_STEP_INPUT_BYTES = 8_192
MAX_CHECKPOINT_BYTES = 32_768
MAX_STEP_RESULT_BYTES = 8_192
MAX_WORKFLOW_DURATION_MS = 120_000


class WorkflowError(ValueError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class WorkflowState(TypedDict, total=False):
    runId: str
    agentId: str
    temporaryChat: bool
    expiresAtMs: int
    steps: list[dict[str, Any]]
    cursor: int
    results: list[dict[str, Any]]
    status: str
    pendingStep: dict[str, Any] | None
    resumeResult: dict[str, Any] | None
    errorCode: str | None


AgentRunner = Callable[[dict[str, Any], threading.Event], dict[str, Any]]
CheckpointCallback = Callable[[WorkflowState], None]


class WorkflowAdapter:
    def __init__(self, agent_runner: AgentRunner | None = None) -> None:
        self._agent_runner = agent_runner
        self._cancel_events: dict[str, threading.Event] = {}
        self._cancel_lock = threading.Lock()
        self._checkpointer = InMemorySaver()
        self._graph = self._build_graph()

    def start(self, params: dict[str, Any], checkpoint: CheckpointCallback) -> WorkflowState:
        state = self._state(params)
        if state["status"] in {"awaiting_rust", "awaiting_approval"}:
            checkpoint(state)
            return state
        return self._run(state, checkpoint, _cancel_event(params))

    def resume(self, params: dict[str, Any], checkpoint: CheckpointCallback) -> WorkflowState:
        state = self._state(params, require_checkpoint=True)
        if state["status"] not in {"awaiting_rust", "awaiting_approval"}:
            raise WorkflowError("workflow_not_resumable")
        result = params.get("result")
        if not isinstance(result, dict) or not _bounded_json(result, MAX_STEP_RESULT_BYTES):
            raise WorkflowError("workflow_result_invalid")
        state["resumeResult"] = result
        state["status"] = "running"
        return self._run(state, checkpoint, _cancel_event(params))

    def cancel(self, params: dict[str, Any], checkpoint: CheckpointCallback) -> WorkflowState:
        state = self._state(params, require_checkpoint=True)
        if state["status"] in {"completed", "denied", "cancelled", "failed"}:
            return state
        with self._cancel_lock:
            cancel_event = self._cancel_events.get(state["runId"])
            if cancel_event is not None:
                cancel_event.set()
        state["status"] = "cancelled"
        state["pendingStep"] = None
        state["resumeResult"] = None
        checkpoint(state)
        return state

    def signal_cancel(self, run_id: str) -> bool:
        with self._cancel_lock:
            cancel_event = self._cancel_events.get(run_id)
            if cancel_event is None:
                return False
            cancel_event.set()
            return True

    def _run(
        self,
        state: WorkflowState,
        checkpoint: CheckpointCallback,
        cancel_event: threading.Event | None = None,
    ) -> WorkflowState:
        run_id = state["runId"]
        cancel_event = cancel_event or threading.Event()
        with self._cancel_lock:
            self._cancel_events[run_id] = cancel_event
        config = {"configurable": {"thread_id": run_id}}
        last_checkpoint = ""
        try:
            if cancel_event.is_set():
                state["status"] = "cancelled"
                state["pendingStep"] = None
                checkpoint(state)
                return state
            for _ in self._graph.stream(state, config, stream_mode="updates"):
                values = self._graph.get_state(config).values
                snapshot = _validated_state(values)
                encoded = json.dumps(snapshot, separators=(",", ":"), sort_keys=True)
                if encoded != last_checkpoint:
                    checkpoint(snapshot)
                    last_checkpoint = encoded
            values = self._graph.get_state(config).values
            return _validated_state(values)
        finally:
            with self._cancel_lock:
                if self._cancel_events.get(run_id) is cancel_event:
                    self._cancel_events.pop(run_id, None)

    def _state(self, params: dict[str, Any], require_checkpoint: bool = False) -> WorkflowState:
        try:
            run_id = bounded_identifier(params.get("runId"), "invalid_workflow_id")
            agent_id = bounded_identifier(params.get("agentId"), "invalid_agent_id")
        except ProtocolError as error:
            raise WorkflowError(error.code) from error

        temporary = params.get("temporaryChat", False)
        if not isinstance(temporary, bool):
            raise WorkflowError("workflow_request_invalid")
        steps = _steps(params.get("steps"))
        if temporary and any(step["kind"] == "tool" for step in steps):
            raise WorkflowError("workflow_temporary_mutation_blocked")

        checkpoint = params.get("checkpoint")
        if checkpoint is None:
            if require_checkpoint:
                raise WorkflowError("workflow_checkpoint_required")
            expires_at = params.get(
                "expiresAtMs", int(time.time() * 1_000) + MAX_WORKFLOW_DURATION_MS
            )
            now = int(time.time() * 1_000)
            if (
                not isinstance(expires_at, int)
                or isinstance(expires_at, bool)
                or expires_at <= now
                or expires_at > now + MAX_WORKFLOW_DURATION_MS
            ):
                raise WorkflowError("workflow_deadline_invalid")
            return {
                "runId": run_id,
                "agentId": agent_id,
                "temporaryChat": temporary,
                "expiresAtMs": expires_at,
                "steps": steps,
                "cursor": 0,
                "results": [],
                "status": "running",
                "pendingStep": None,
                "resumeResult": None,
                "errorCode": None,
            }

        state = _validated_state(checkpoint)
        if (
            state.get("runId") != run_id
            or state.get("agentId") != agent_id
            or state.get("temporaryChat") != temporary
            or state.get("steps") != steps
        ):
            raise WorkflowError("workflow_checkpoint_conflict")
        if state.get("expiresAtMs", 0) <= int(time.time() * 1_000):
            state["status"] = "failed"
            state["errorCode"] = "workflow_timeout"
        return state

    def _build_graph(self) -> Any:
        builder = StateGraph(WorkflowState)
        builder.add_node("route", self._guard_route_state)
        builder.add_node("agent", self._agent_step)
        builder.add_node("retrieve", self._retrieval_step)
        builder.add_node("tool", self._tool_step)
        builder.add_node("record_result", self._record_result)
        builder.add_node("complete", lambda _state: {"status": "completed", "pendingStep": None})
        builder.add_node("cancel", lambda _state: {"status": "cancelled", "pendingStep": None})
        builder.add_node("timeout", cast(Any, self._timeout_step))
        builder.add_edge(START, "route")
        builder.add_conditional_edges(
            "route",
            self._route,
            {
                "agent": "agent",
                "retrieve": "retrieve",
                "tool": "tool",
                "record_result": "record_result",
                "complete": "complete",
                "cancel": "cancel",
                "timeout": "timeout",
                "end": END,
            },
        )
        builder.add_edge("agent", "route")
        builder.add_edge("record_result", "route")
        builder.add_edge("retrieve", END)
        builder.add_edge("tool", END)
        builder.add_edge("complete", END)
        builder.add_edge("cancel", END)
        builder.add_edge("timeout", END)
        return builder.compile(checkpointer=self._checkpointer)

    def _route(self, state: WorkflowState) -> str:
        with self._cancel_lock:
            cancel_event = self._cancel_events.get(state["runId"])
        if cancel_event is not None and cancel_event.is_set():
            return "cancel"
        if state.get("status") in {"completed", "denied", "cancelled", "failed"}:
            return "end"
        if state.get("expiresAtMs", 0) <= int(time.time() * 1_000):
            return "timeout"
        if state.get("resumeResult") is not None:
            return "record_result"
        if state.get("cursor", 0) >= len(state.get("steps", [])):
            return "complete"
        kind = state["steps"][state["cursor"]]["kind"]
        return {"agent": "agent", "retrieve": "retrieve", "tool": "tool"}[kind]

    def _guard_route_state(self, state: WorkflowState) -> dict[str, Any]:
        if state.get("status") not in {"completed", "denied", "cancelled", "failed"} and state.get(
            "expiresAtMs", 0
        ) <= int(time.time() * 1_000):
            return self._timeout_step(state)
        return {}

    @staticmethod
    def _timeout_step(_state: WorkflowState) -> dict[str, Any]:
        return {
            "status": "failed",
            "pendingStep": None,
            "resumeResult": None,
            "errorCode": "workflow_timeout",
        }

    def _agent_step(self, state: WorkflowState) -> dict[str, Any]:
        if state.get("expiresAtMs", 0) <= int(time.time() * 1_000):
            return {
                "status": "failed",
                "pendingStep": None,
                "resumeResult": None,
                "errorCode": "workflow_timeout",
            }
        run_id = state["runId"]
        with self._cancel_lock:
            cancel_event = self._cancel_events[run_id]
        if cancel_event.is_set():
            return {"status": "cancelled"}
        if self._agent_runner is None:
            return {"status": "failed", "errorCode": "workflow_agent_unavailable"}
        step = state["steps"][state["cursor"]]
        try:
            result = self._agent_runner(
                {**step, "runId": run_id, "agentId": state["agentId"]}, cancel_event
            )
        except WorkflowError as error:
            return {"status": "failed", "errorCode": error.code}
        except Exception:
            if cancel_event.is_set():
                return {"status": "cancelled"}
            return {"status": "failed", "errorCode": "workflow_agent_failed"}
        if cancel_event.is_set():
            return {"status": "cancelled"}
        if state.get("expiresAtMs", 0) <= int(time.time() * 1_000):
            return {
                "status": "failed",
                "pendingStep": None,
                "resumeResult": None,
                "errorCode": "workflow_timeout",
            }
        if not isinstance(result, dict) or not _bounded_json(result, MAX_STEP_RESULT_BYTES):
            return {"status": "failed", "errorCode": "workflow_result_invalid"}
        return self._append_result(state, step, result)

    def _retrieval_step(self, state: WorkflowState) -> dict[str, Any]:
        with self._cancel_lock:
            cancel_event = self._cancel_events.get(state["runId"])
        if cancel_event is not None and cancel_event.is_set():
            return {"status": "cancelled", "pendingStep": None}
        if state.get("expiresAtMs", 0) <= int(time.time() * 1_000):
            return self._timeout_step(state)
        return {"status": "awaiting_rust", "pendingStep": state["steps"][state["cursor"]]}

    def _tool_step(self, state: WorkflowState) -> dict[str, Any]:
        with self._cancel_lock:
            cancel_event = self._cancel_events.get(state["runId"])
        if cancel_event is not None and cancel_event.is_set():
            return {"status": "cancelled", "pendingStep": None}
        if state.get("expiresAtMs", 0) <= int(time.time() * 1_000):
            return self._timeout_step(state)
        if state.get("temporaryChat"):
            return {"status": "failed", "errorCode": "workflow_temporary_mutation_blocked"}
        return {"status": "awaiting_approval", "pendingStep": state["steps"][state["cursor"]]}

    def _record_result(self, state: WorkflowState) -> dict[str, Any]:
        if state.get("expiresAtMs", 0) <= int(time.time() * 1_000):
            return self._timeout_step(state)
        result = state.get("resumeResult")
        step = state.get("pendingStep")
        if not isinstance(result, dict) or not isinstance(step, dict):
            return {"status": "failed", "errorCode": "workflow_result_invalid"}
        if step["kind"] == "tool" and result.get("approved") is not True:
            return {
                "status": "denied",
                "pendingStep": None,
                "resumeResult": None,
                "errorCode": "workflow_action_denied",
            }
        if result.get("errorCode") is not None:
            return {
                "status": "failed",
                "pendingStep": None,
                "resumeResult": None,
                "errorCode": _safe_error_code(result.get("errorCode")),
            }
        return self._append_result(state, step, result)

    @staticmethod
    def _append_result(
        state: WorkflowState, step: dict[str, Any], result: dict[str, Any]
    ) -> dict[str, Any]:
        results = list(state.get("results", []))
        results.append({"stepId": step["id"], "value": result})
        return {
            "results": results,
            "cursor": state.get("cursor", 0) + 1,
            "status": "running",
            "pendingStep": None,
            "resumeResult": None,
            "errorCode": None,
        }


def _steps(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_WORKFLOW_STEPS:
        raise WorkflowError("workflow_step_limit")
    result: list[dict[str, Any]] = []
    seen: set[str] = set()
    for step in value:
        if not isinstance(step, dict) or set(step) != {"id", "kind", "input"}:
            raise WorkflowError("workflow_step_invalid")
        try:
            step_id = bounded_identifier(step.get("id"), "workflow_step_invalid")
        except ProtocolError as error:
            raise WorkflowError(error.code) from error
        kind = step.get("kind")
        payload = step.get("input")
        if (
            step_id in seen
            or not isinstance(kind, str)
            or kind not in {"agent", "retrieve", "tool"}
            or not isinstance(payload, dict)
            or not _bounded_json(payload, MAX_STEP_INPUT_BYTES)
        ):
            raise WorkflowError("workflow_step_invalid")
        if kind == "tool" and (
            not isinstance(payload.get("sessionId"), str)
            or not isinstance(payload.get("toolId"), str)
            or not isinstance(payload.get("input"), dict)
        ):
            raise WorkflowError("workflow_step_invalid")
        seen.add(step_id)
        result.append({"id": step_id, "kind": kind, "input": payload})
    return result


def _validated_state(value: Any) -> WorkflowState:
    if not isinstance(value, dict) or not _bounded_json(value, MAX_CHECKPOINT_BYTES):
        raise WorkflowError("workflow_checkpoint_invalid")
    run_id = value.get("runId")
    agent_id = value.get("agentId")
    if (
        not isinstance(run_id, str)
        or not isinstance(agent_id, str)
        or not run_id
        or len(run_id) > 200
        or not agent_id
        or len(agent_id) > 200
        or not isinstance(value.get("temporaryChat"), bool)
        or not isinstance(value.get("expiresAtMs"), int)
        or isinstance(value.get("expiresAtMs"), bool)
    ):
        raise WorkflowError("workflow_checkpoint_invalid")
    state = cast(WorkflowState, deepcopy(value))
    try:
        steps = _steps(state.get("steps"))
    except WorkflowError as error:
        raise WorkflowError("workflow_checkpoint_invalid") from error
    if state.get("steps") != steps or not isinstance(state.get("results"), list):
        raise WorkflowError("workflow_checkpoint_invalid")
    if state["temporaryChat"] and any(step["kind"] == "tool" for step in steps):
        raise WorkflowError("workflow_checkpoint_invalid")
    cursor = state.get("cursor")
    if (
        not isinstance(cursor, int)
        or isinstance(cursor, bool)
        or not 0 <= cursor <= len(state["steps"])
    ):
        raise WorkflowError("workflow_checkpoint_invalid")
    if state.get("status") not in {
        "running",
        "awaiting_rust",
        "awaiting_approval",
        "completed",
        "denied",
        "cancelled",
        "failed",
    }:
        raise WorkflowError("workflow_checkpoint_invalid")
    if len(state["results"]) > len(steps) or any(
        not isinstance(result, dict)
        or set(result) != {"stepId", "value"}
        or not isinstance(result.get("stepId"), str)
        or not isinstance(result.get("value"), dict)
        or not _bounded_json(result, MAX_STEP_RESULT_BYTES)
        for result in state["results"]
    ):
        raise WorkflowError("workflow_checkpoint_invalid")
    pending_step = state.get("pendingStep")
    resume_result = state.get("resumeResult")
    if resume_result is not None and (
        not isinstance(resume_result, dict)
        or not _bounded_json(resume_result, MAX_STEP_RESULT_BYTES)
    ):
        raise WorkflowError("workflow_checkpoint_invalid")
    if pending_step is not None and (
        not isinstance(pending_step, dict)
        or pending_step not in steps
        or state["status"] not in {"awaiting_rust", "awaiting_approval"}
        and not (state["status"] == "running" and resume_result is not None)
    ):
        raise WorkflowError("workflow_checkpoint_invalid")
    if state["status"] == "awaiting_approval" and (
        not isinstance(pending_step, dict) or pending_step.get("kind") != "tool"
    ):
        raise WorkflowError("workflow_checkpoint_invalid")
    if state["status"] == "awaiting_rust" and (
        not isinstance(pending_step, dict) or pending_step.get("kind") != "retrieve"
    ):
        raise WorkflowError("workflow_checkpoint_invalid")
    return state


def _bounded_json(value: Any, limit: int) -> bool:
    try:
        return (
            len(json.dumps(value, separators=(",", ":"), allow_nan=False).encode("utf-8")) <= limit
        )
    except (TypeError, ValueError, UnicodeEncodeError):
        return False


def _cancel_event(params: dict[str, Any]) -> threading.Event | None:
    value = params.get("_cancelEvent")
    return value if isinstance(value, threading.Event) else None


def _safe_error_code(value: Any) -> str:
    if (
        isinstance(value, str)
        and 0 < len(value) <= 64
        and all(
            character.isascii() and (character.islower() or character.isdigit() or character == "_")
            for character in value
        )
    ):
        return value
    return "workflow_step_failed"
