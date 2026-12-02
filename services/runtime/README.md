# AIP Python Runtime

This package is the replaceable Python process boundary managed by the Rust desktop core. It
communicates over versioned NDJSON stdin/stdout and does not open a network listener, access
SQLite, or retain user content.

From the repository root:

```powershell
$env:PYTHONPATH = "services/runtime/src"
python -m aip_runtime --health
python -m aip_runtime --stdio
```

`--stdio` reserves stdout for protocol envelopes. Diagnostics are fixed, bounded messages
written to stderr.

Ollama remains the default local model path. LiteLLM support is optional and disabled unless
the Owner explicitly starts AIP with `AIP_LITELLM_ENABLED=1` and a semicolon-separated
`AIP_LITELLM_MODELS` list such as `openai/example-model;anthropic/another-model`. Discovery
uses only this local configuration; it does not contact remote providers. A remote model is
eligible only after it is selected in AIP, and its picker label identifies the remote route.
Selecting it sends the current conversation context to the configured provider and may incur
provider charges.

Install the optional SDK distribution for development with
`python -m pip install "services/runtime[litellm]"`. Its provider credentials stay in the
Owner's operating-system environment using LiteLLM's standard provider variables (for
example, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`); AIP forwards only the fixed credential keys
that match configured provider prefixes, and only when LiteLLM is explicitly enabled. AIP
diagnostics never include credential values or provider exception text. The default
runtime/build does not install or bundle LiteLLM. To bundle the optional SDK, install the
extra and pass `-IncludeLiteLLM` to `scripts/build-runtime.ps1`.

Dependency evidence: `litellm-core==1.108.20` is the optional pinned package; the Windows
x64 wheel is 31.5 MB. PyPI declares the distribution MIT licensed, and the upstream release
license places files outside `enterprise/` under MIT. AIP does not copy LiteLLM source files;
the separate upstream enterprise license does not apply to this SDK integration. See
[PyPI release metadata](https://pypi.org/project/litellm-core/1.108.20/),
[upstream LICENSE](https://github.com/BerriAI/litellm/blob/v1.108.20/LICENSE), and
[upstream enterprise license](https://github.com/BerriAI/litellm/blob/v1.108.20/enterprise/LICENSE.md).
