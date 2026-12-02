# AIP Python Runtime

This package is the replaceable Python process boundary managed by the Rust desktop core.
It uses versioned NDJSON over managed stdin/stdout and does not open a network port or access
SQLite. Rust owns durable workflow plans, checkpoints, identity, permissions, approvals, and tools.

The supervised workflow adapter is pinned to LangGraph 1.2.24 at commit
58a6e1cc5b7dfc3619fc6e7e7573b040d554649b. It uses an in-memory checkpointer per run; only
Rust-owned workflow tables provide durable restart recovery. No LangGraph source is vendored.
The upstream project declares MIT, and uv.lock records the pinned package and its transitives.
Temporary-chat checkpoints remain in process memory and tool steps are rejected.

From the repository root:

```powershell
$env:PYTHONPATH = "services/runtime/src"
python -m aip_runtime --health
python -m aip_runtime --stdio
```

`--stdio` reserves stdout for protocol envelopes. Diagnostics are fixed, bounded messages
written to stderr.
