# AIP Python Runtime

This package is the replaceable Python process boundary managed by the Rust desktop core.
Phase 0 implements only a versioned health handshake over NDJSON stdin/stdout. It does not
open a network port, load a model, access SQLite, or retain user content.

From the repository root:

```powershell
$env:PYTHONPATH = "services/runtime/src"
python -m aip_runtime --health
python -m aip_runtime --stdio
```

`--stdio` reserves stdout for protocol envelopes. Diagnostics are fixed, bounded messages
written to stderr.

## Supervised MCP client

The runtime uses the official MCP Python SDK pinned at `mcp==2.3.0`; the resolved
dependencies and full package notices are in `requirements-mcp.lock` and
`THIRD_PARTY_NOTICES.md`. Rust owns the server registry, discovered catalog, per-agent
permissions, exact-argument approvals, safe-mode and temporary-chat gates, and audit.
Python performs only the requested SDK call and never grants authority from a server's
description, annotations, resource contents, or prompt text.

Every action starts denied for every agent. An Owner must explicitly enable each action.
Tools always need a one-use preview approval bound to the exact JSON arguments shown by the
UI; resource reads and prompt rendering need their own per-agent permission. Discovered
metadata and returned content remain untrusted. Safe mode and temporary chats block
discovery, permission changes, and invocation. Stdio starts an Owner-registered local
process without a shell. Streamable HTTP and HTTPS require an explicit Owner opt-in; the
runtime does not expose a listener.

Requests accept at most 16 argument fields and 8 KiB of arguments, at most 64 discovered
items in each catalog, 16 KiB of response JSON, a 15-second request deadline, and four
active calls. Timeout, runtime shutdown, and `mcp.cancel` interrupt the SDK operation where
the transport supports cancellation. Audit stores action identifiers, lifecycle codes, and
timestamps only; it omits arguments, results, endpoint URLs, and environment values.
