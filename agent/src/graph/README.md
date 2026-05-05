# W2 LangGraph Supervisor

This module wraps the W1 loop runner in a `@langchain/langgraph` `StateGraph`
exposing the spec-required "supervisor + 2 workers" framing while keeping
the underlying tool layer, verifier, and FHIR client unchanged.

## Pinned versions

| Package | Version | Purpose |
|---|---|---|
| `@langchain/langgraph` | `^1.3.0` | StateGraph, conditional edges, checkpointing |
| `@langchain/anthropic` | `^1.3.28` | ChatAnthropic wrapper used by graph nodes that drive LLM calls |
| `@langchain/core` | `^1.1.44` | Messages, Runnable, AsyncCallbacks |
| `langfuse-langchain` | `^3.38.20` | `CallbackHandler` that emits node + LLM spans into the existing Langfuse trace |

## Trace shape (dual tracer)

The W1 custom Langfuse tracer (`agent/src/observability/tracer.ts`) keeps
wrapping the HTTP envelope. The graph callback handler nests its spans
under that envelope by sharing the same trace_id:

```
chat.request                              <- custom tracer (HTTP layer)
└── graph.invoke                          <- @langfuse/langchain callback
    ├── node.supervisor                       (decides routing)
    │   └── llm.haiku-supervisor              (small JSON output)
    ├── node.intake_extractor                 (when supervisor routes here)
    │   └── tool.attach_and_extract           (3-tier cache; tier in span attrs)
    ├── node.evidence_retriever               (when routed)
    │   └── tool.retrieve_evidence            (BM25+dense+rerank)
    ├── node.answerer                         (delegates to W1 loop runner)
    │   └── tool.* (get_recent_labs, ...)     (W1 read-only tools)
    │       └── llm.haiku-answerer
    ├── node.critic                           (Wave 3)
    │   └── llm.haiku-critic
    └── node.verifier
        └── llm.haiku-verifier-judge
```

The `langfuseTraceId` is passed into `graph.invoke({ callbacks, metadata })`
so the callback handler attaches its observations to the right trace.

## Why keep the loop runner?

The W1 loop runner is in production, has 540+ unit tests covering its
verifier loop / loop-guard / hard ceiling / batched judge behaviors, and
its mutable-state model doesn't translate cleanly to LangGraph's
immutable-reducer state. Wrapping it as a single graph node preserves
that investment without compromising the supervisor/worker framing —
the graph still sees a clean handoff into and out of the answerer.

## Anthropic SDK migration scope

Graph nodes that drive LLM calls (`supervisor`, `critic`, future utility
nodes) use `@langchain/anthropic`'s `ChatAnthropic`. The W1 loop runner
inside `answerer` continues using raw `@anthropic-ai/sdk` — wrapping, not
rewriting. SDK migration scope ≈ 50 lines of new code.
