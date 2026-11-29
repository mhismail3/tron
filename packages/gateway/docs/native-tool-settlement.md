# Native tool settlement qualification

This is the settlement contract for a tool whose executor runs outside the
Gateway process.

## Keep the existing owner

The pinned Pi runtime awaits a registered tool's `execute` promise, and its
`AgentSession.abort()` waits for agent idle. Tron's `RuntimeSlot.abort` and
`GatewayWorkRegistry` then retain the foreground operation through terminal
settlement. A native adapter whose promise joins actual native cleanup can reuse
that ownership; do not add a second work registry simply because the executor is
outside the Gateway process.

A caller's AbortSignal must request cancellation at the exact native owner while
continuing to await its cleanup/quiescence receipt. Do not reject `execute` just
because the client socket or JS waiter was cancelled. Native dispatch or a local
abort acknowledgement is not a completed application effect, and uncertain
mutations must not be replayed. An uncertain effect and confirmed native
quiescence are distinct facts.

If a concrete integration admits work beyond the tool promise's lifetime, that
work needs an exact existing Gateway work handle until real retirement. An early
promise rejection cannot hide it behind a successful Stop or completed drain.
