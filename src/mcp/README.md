# src/mcp: the MCP server

The only surface open to agents (spec v1 section 11.12). `palmanas mcp --root <dir> --ns <ns> --session <id>` serves one namespace over **stdio** with the official SDK (`@modelcontextprotocol/sdk`); with `--http 127.0.0.1:<port> --token-env <NAME>` it serves the same namespace over **local HTTP** instead (MCP Streamable HTTP, see below).

## Tools

Exactly two: `recall` and `perfume` (with `--read-only`, `recall` alone; see below). Any other name is an error (`tool.unknown`); `observe`, `retract`, `dream`, `switch`, `purge`, `metrics`, `config` and the retraction interpreter are not reachable. An argument named `ns` is always refused (`tool.ns_refused`): the namespace is bound at startup.

- **`recall`** `{query, session_tags?, entities?, task_type?, limit?, mode?, observed?}`. `query` 1–8192 code points (never truncated), `session_tags` and `entities` at most 16 strings of 1–128 code points, `task_type` 1–128, `limit` 1–32; any other argument is refused (`recall.bad_arguments`). `mode` is accepted only as `"raw"` and only when the server runs in raw mode (`recall.mode_refused`). Mode (`--mode`), the `habits` column (`--habits`) and the `others` column (`--others`) are startup flags only. `observed` is `off` (the default), `also` or `only`: the observed column of live observation records, verbatim, labelled `observed` and never `fact` (`src/recall/README.md`); any other value is `recall.bad_arguments`. Returns `{items, habits?, others?, observed?}`.
- **`perfume`**: exactly `spec/perfume-input.schema.json` (`perfume.bad_input`); every `used_refs` citation must name the bound namespace; every cite must be a live observation (`perfume.cites_invalid`). The server fills `activity`: `kind: "tool_call"`, the startup `session`, `recalled` (every seed id its recall returned in this process, omitted beyond 256), no `sources`. `computed` comes from the host's `importance` function (the CLI uses a fixed value, `--importance`, id `mcp-fixed@1`) and, when the host gives one, its contradiction function. Returns `{seq, ref}`.

## Read-only mode (section 11.12, "Read-only mode")

`palmanas mcp --root <dir> --ns <ns> --read-only [--mode ...] [--habits] [--others] [--call-timeout-ms N] [--http ...]`, over stdio or local HTTP alike, for a host that lets an agent only read memory (a shadow user, read-only access). `McpReadOnlyNamespace` in `readonly.ts`.

- **`tools/list` is `recall` alone.** Tool by tool: `recall` reads (it writes a trace on a writing server; not here); `perfume` writes, so it is not listed, and calling it, like any other name, gets `tool.unknown`, the same answer as a name that never existed.
- **No lock, no write.** The server never opens a `LogWriter`: it reads the log with the reader, again whenever a segment file's name, size or modification time changes, and keeps its projection up to date (new records applied; a fresh replay after a purge or when the files no longer match). So the host, or a writing server, can write the namespace while it runs. A purge read in the middle of a recall fails it (`recall.failed`); a retract read then drops its record, as with the writing server.
- **No trace.** The recall goes through the library's untraced `runRecall`, with the same arguments, checks, deadline, fences and query sanitizing as the writing server, and the same `RecallGate`: 60 calls let through a minute (or 60 single traces in the log), 256 between dream records. No call ever leaves a trace, so every call let through counts toward the total until the host writes a dream record. These counts are this process's only: two read-only servers on one namespace have two sets of counts.
- `--session` and `--importance` are perfume flags; with `--read-only` they exit 2. A read-only server runs no startup verify (below).

## Startup verify (section 11.12, "Startup verify")

A writing server (no `--read-only`) runs one whole-log verify, the same as `palmanas verify` (log checks plus `projectionVerifyExtension`), right after `McpNamespace.open` takes the writer lock and before it serves; the result is `McpNamespace.verified`.

- **A log the reader refuses never gets that far.** `LogWriter.open` reads the whole log and refuses a line whose format, `seq`, `prev`, header hash or `payload_commit` is wrong: a hash that does not match, a broken chain, a payload that does not match. The server then exits 1 with `palmanas mcp: log.corrupt` (or `line.malformed`) and does not start; verify does not run.
- **Which findings trip the gate.** Every result but `cascade_unverifiable`, which spec section 2 calls informational, not an error: a lawful purge history can leave it (spec section 6, P2) and nothing repairs it. Notices and checks not evaluated do not count either.

With a finding that trips the gate, the server still starts, prints `palmanas mcp: log.unverified` on stderr (one line, no detail), and answers **every** tool call, `recall` included, with `{"error":"tool.log_unverified"}`, before any argument check, host function or write. `recall` is refused too because on this server it writes a trace onto that log, and what it reads may have been altered. Repair the log and restart, or run `--read-only` explicitly.

Checked once: tampering with the segment files while the server runs (by another process of the same user) is found at the next start or by `palmanas verify`, not by the running server.

**Startup cost, measured** (synthetic namespace of typed observations only, one segment, Node 24.20.0, Windows 10, the test machine):

| records | verify (log + projection) | `LogWriter.open` (reads the whole log already) |
|---|---|---|
| 10 000 | 269 ms | 204 ms |
| 100 000 | 2 259 ms | 2 040 ms |

About 23 µs a record, close to what opening the writer already costs, so startup takes about twice as long and no switch to skip the check is offered. That holds for a log without purges only; with purges and seeds the cost is not linear (below).

**With purges, dreams and seeds** (synthetic namespace in blocks of 38 typed observations, 2 tool observations, 5 perfumes, one purge chain with one target and an empty cascade, and one dream record; one dream in ten a real round with a create, the rest empty batches; same machine, measured while other jobs shared the CPU):

| records | purge chains | dream records | seeds | verify (log + projection) | before the cascade index | before the dream index | before the content index | before the shared replay | `LogWriter.open` |
|---|---|---|---|---|---|---|---|---|---|
| 10 034 | 213 | 213 | 1 087 | 0.5 s | 0.5 s | 0.5 s | 0.6 s | about 5 s | 0.4 to 1 s |
| 25 012 | 531 | 531 | 2 709 | 1.2 s | 1.3 s | 1.3 s | 1.8 s | about 60 s | not measured |
| 50 022 | 1 062 | 1 062 | 5 417 | 2.4 s | 2.9 s | 3.1 s | 4.7 s | about 470 s (8 min) | 2 s |
| 100 042 | 2 124 | 2 124 | 10 833 | 4.7 s | 6.1 s | 7.9 s | 16 s | about 3 850 s (64 min) | 4 s |

The cascade closure check (`cascadeCheck`, src/rules.ts) used to replay the whole log once per purge chain, and that replay also grows with the number of seeds, so startup time grew roughly with the cube of the log length. The replay reads only which records are tombstones, never which records a chain names, so verify now runs it once for all chains (`cascadeCheckChains`) and looks up each record's cause edges in an index of the chains' purged records; the results are the same record for record (`test/rules-cascade-shared.test.ts` compares them with the per-chain check on random logs). The projection replay used to compare every perfume with every seed, both to find the seed it reinforces and to audit its trust ceiling; it now looks the seed up in an index over seed content and reads the trust of the recalled seeds only, with the same results (`test/alaya-perfume-index.test.ts` replays random logs through both side by side). Each dream record used to read every seed too, to judge its verdicts and, without `base_seeds`, to audit its ceiling; its verdicts are now judged against the seeds its changes name only, and the ceiling audit reads counts of active seeds per trust kept as seeds change (`test/alaya-dream-index.test.ts` compares both with the full builds on random logs). The cascade replay used to compare every perfume with every seed as well (about 1.5 s at 100 000 records); it now looks at the seeds with the perfume's content and the opaque seeds whose state is unknown only, reading opacity at lookup time so that a switch applying a purged dream record still makes every older seed opaque, and it reaches the seeds a retract concerns through an index of their sources (`test/rules-cascade-shared.test.ts` and `test/rules-lineage-index.test.ts`; one chain's check at 100 000 records takes about 0.1 s). In this setup startup verify now grows about in proportion to the log. The numbers come from `test/verify-startup-bench.test.ts` (`PALMANAS_VERIFY_BENCH_RECORDS=10000,25000,50000,100000`).

A retract used to check every seed too, in the projection and in the cascade replay, so a log with many retractions grew with retracts times seeds: on a synthetic log of 100 000 records with 20 000 retracts and 40 000 seeds, a projection replay took about 43 s and the cascade check about 37 s. Both now look only at the seeds resting on the retracted record (the projection keeps, for every record, the seeds that rested on it, and re-checks those as they are now; `test/alaya-retract-index.test.ts` compares it with the full scan on random logs); the same log replays in about 0.3 s and checks in about 0.4 s (`test/retract-bench.test.ts`, `PALMANAS_RETRACT_BENCH_RECORDS`).

## Limits (section 11.12)

All of them are per namespace, and every refused call writes nothing.

| Limit | Error |
|---|---|
| perfume: 30 perfume records with `ts` after c − 60 s, plus the perfumes this process ran the host functions for that wrote nothing, after c − 60 s | `perfume.rate_limited` |
| perfume: 256 perfume records after the latest dream record plus those failed perfumes after it, or 128 KiB of dream-input bytes with this call's widest record | `perfume.quota_exceeded` |
| recall: 60 calls let through by this process, or 60 single traces in the log, after c − 60 s | `recall.rate_limited` |
| recall: trace records after the latest dream record plus untraced calls let through, 256; or 128 KiB of traces | `recall.quota_exceeded` |
| recall after a failed trace write, until restart | `recall.unavailable` |

- **One at a time.** Both tools on one namespace run through one queue (`Serial` in `gate.ts`): from the checks to the end of the write, the next call waits. This makes perfume's check and write atomic, and recall one at a time. stdio additionally hands the server one request at a time (`SerialTransport`).
- **Perfumes that failed after the host functions ran** (a host function threw, timed out or gave what the schema refuses, or the write failed) write nothing, so the log does not count them; the process does (`PerfumeGate`), toward the rate and, until the next dream record, the total. So the limits bound how often the host functions run, failures included. Like the recall count, this part is lost on restart.
- **Counting calls let through.** A recall that passes the checks is counted at once (`RecallGate`), whether its retrieval then fails or times out, or its trace write fails. The log part (`traceLimit`, `perfumeLimit` in `src/rules-v1.ts`) keeps counts across restarts; the in-process part is lost on restart (spec 11.12, residual risk), so do not restart the server automatically after errors.
- **One clock reading.** Each call reads the clock once (c); the trace and the perfume record get the later of c and the last record's `ts`, and the recall's conditions see the same instant (`TracedRecallOptions.now`).
- **Embeddings are off.** recall uses BM25 unless a host embedding the library passes an `embedder`; that embedder needs a call and cost limit of its own (at most 256 texts per recall let through).

## Per-call timeout

A host hook that never returns must not hold the namespace forever. Every call gets a deadline (`--call-timeout-ms`, default 30000, at most 600000) on the host hooks it runs: the retriever, the embedder, `importance` and `contradiction`. A retriever past the deadline fails the recall with `recall.timeout`; the call was let through, so it still counts toward the rate and the total, and it writes no trace. An embedder past the deadline counts as an embedding error and the recall falls back to BM25. A host function past the deadline fails the perfume with `perfume.timeout` and nothing is written. The hook's own promise is not cancelled; its late result is ignored, so a hook that may run long should stop itself at about the same deadline, or a late hook can still be running while the next call runs its own. A retriever that throws fails the recall with `recall.failed` (counted); only a failed trace write stops recalls.

## stdio message size

One stdio message (one line) is at most 64 KiB (`STDIO_MAX_MESSAGE_BYTES`, the same as an HTTP request body). A longer line is dropped as it arrives, so the server never holds more than that of it, and once its newline comes the server writes `{"jsonrpc":"2.0","error":{"code":-32600,"message":"stdio.too_large"}}` and reads on. Its id is never read, so the answer has none; the client's own request timeout ends that call. Nothing of it is handled, counted or written. Without this the SDK's stdio transport, which closes for good once its buffer passes 10 MiB, would leave the server running but answering nothing.

## Errors and output

A tool error is `{"error": "<code>"}`, sometimes with `"field"` naming one of the tool's own arguments. It never holds the request, record content, an exception message or a secret. Other codes: `recall.failed` (retrieval threw), `perfume.host_failed` (a host function threw or gave what the schema refuses), `perfume.write_failed`, `internal`. A call's failure, a host function's exception or a writer failure is answered as an error for that call; the process goes on serving. Over stdio the server reads no environment variable and writes nothing to stderr while serving; over HTTP it reads exactly one, the token variable `--token-env` names, and writes one diagnostic line per request (below). A startup failure prints `palmanas mcp: <code>` only.

## The host must not share the writer

`McpNamespace.open` takes the namespace's writer lock itself, so while the server runs no other process can write the namespace (`lock.held`). Inside the server process, a host must not make recalls of its own on the namespace or use `ns.writer`: its traces and write failures would bypass the server's counts, and the limits above would no longer hold (spec 11.13). Host work (observe, dream, switch, purge, retract) happens while the server is stopped, through the CLI or the library.

## Files and the transport seam

- `gate.ts`: `RecallGate` (calls let through, stop after a failed write), `Serial`, the deadline, dream-input records.
- `namespace.ts`: `McpNamespace`, the two tools and their checks, the startup verify; transport-free.
- `readonly.ts`: `McpReadOnlyNamespace`, `recall` alone, no lock, no trace.
- `server.ts`: `createMcpServer(ns, {version})`, the SDK server with the two tools (one when read-only); it holds no state.
- `transport.ts`: `SerialTransport`, `serveStdio` (with the stdio message limit).
- `http.ts`: `serveHttp`, `parseListen`, `readToken`, `HTTP_LIMITS`.

## Local HTTP (section 11.12, "Local HTTP")

```sh
export PALMANAS_MCP_TOKEN="<at least 32 bytes, e.g. from a password manager>"
node src/cli/palmanas.mjs mcp --root ./data --ns demo --session s1 --http 127.0.0.1:8765 --token-env PALMANAS_MCP_TOKEN
```

The client posts to `http://127.0.0.1:8765/mcp` with `Authorization: Bearer <token>`. The server prints `palmanas mcp: listening 127.0.0.1:<port>` on stderr (`:0` picks a free port) and serves until SIGINT or SIGTERM.

- **Loopback only.** `--http` takes `127.0.0.1:<port>` or `[::1]:<port>`. Anything else, `0.0.0.0`, `::` and every host name (`localhost` too, since a name can resolve elsewhere), exits 2 with `http.bind_refused`. There is no option to listen elsewhere.
- **Token.** Read once from the variable `--token-env` names; no other variable is read. Missing (`http.token_missing`), holding anything but visible ASCII (0x21–0x7E: no spaces, no non-ASCII; such a token could never arrive intact in a header, `http.token_invalid`) or under 32 bytes (`http.token_short`) exits 2. Each request's token is compared by the SHA-256 digests of both with `timingSafeEqual`.
- **Checks, in turn, on the request line and headers only**: `Host` exactly `127.0.0.1:<port>`, `[::1]:<port>` or `localhost:<port>`, else 403 (DNS rebinding); `Origin`, when present, byte-equal to one `--origin` value (repeatable, none by default), else 403; `OPTIONS` 403; a path other than `/mcp` 404; a method other than `POST` 405 (`GET` and `DELETE` too; a `CONNECT` is closed unanswered); `Authorization` 401; a `Content-Length` over 64 KiB 413. A repeated `Host`, `Origin` or `Authorization` header fails its check. A request that fails is answered without reading its body, with `Connection: close`; `Expect: 100-continue` gets its 100 only after the checks and a slot. No `Access-Control-*` header is ever sent.
- **Then a slot, then the body.** At most 4 requests are handled at a time (503 beyond). The body is read only after the checks: over 64 KiB, 413 as soon as it passes the limit (the rest is not read); not within 10 s, 408; JSON that does not parse, 400; a JSON-RPC batch (an array), 400 `http.batch_refused`, so one POST is exactly one message (MCP dropped batches in 2025-06-18).
- **Connections.** Headers within 10 s of the connection opening, else 408 and the connection is closed (a malformed request line or headers: 400, or 431 when too large). Behind a request still unanswered on the same connection (pipelined), none of these is answered and the connection is just closed: any answer would read as the answer to that earlier request. An idle keep-alive connection is closed after 5 s (exactly, on Node 22.19.0+ and 24.6.0+: the server sets Node's `keepAliveTimeoutBuffer` to 0, which would otherwise add 1 s and hold the connection's place among the 16 that long; on Node 22.13–22.18, which `engines` allows, the option does not exist, Node adds a fixed 1 s, and the connection closes after 6 s; the keep-alive test's upper bound holds only on the newer versions); at most 16 connections are open at a time (further ones are closed at once). A slow client holds no slot. The library option `timeouts` is for tests and can only shorten the 10 s, 10 s and 5 s (whole milliseconds from 1 up to those values, else `http.timeouts_invalid`); the CLI never sets it.
- **Stateless, JSON responses.** Each POST gets a fresh SDK transport (`WebStandardStreamableHTTPServerTransport`, no session id, JSON responses) and a fresh `createMcpServer` over the one `McpNamespace`. No SSE stream and no session outlives a request, so nothing long-lived holds a slot (a slot is freed once the answer is written, whether or not the client reads it); the SDK's own HTTP wrapper (which would need `@hono/node-server`) is not used, and only the status and the JSON body of the SDK's answer are sent back.
- **The same limits as stdio.** Every request goes through the namespace's one queue (`Serial`) and its counts (`RecallGate`, `PerfumeGate`): recall stays one at a time and counted by calls let through, perfume's check and write stay atomic, whatever the HTTP concurrency.
- **A client that goes away** releases nothing early: its call goes on in the queue until it finishes or times out (`--call-timeout-ms`), it counts as it would have, and its slot is held until then. A POST is one message, so it carries at most one tool call, and disconnecting cannot leave more than 4 calls in progress.
- **One server, one agent session.** `activity.session` is the startup `--session` and `recalled` collects the seed ids every recall of this process returned, as over stdio. Stateless HTTP cannot tell clients apart, so two agents on one server would see each other's recalls in their perfumes' `recalled`. Run one server (one port, one token) per agent session.
- **Diagnostics.** One line per request on stderr: time, method, path (`/mcp`, or `-` for any other path; never the query string), status, body bytes, and the transport's error code (`http.unauthorized`, `http.host`, `http.too_large`, ...). Never the token, the `Authorization` header, a body, query text, tool arguments or record content. A connection closed without an answer on a client error (pipelined behind a request in flight, not writable, or reset by the client) gets one line too, with `-` for the status and the code `http.header_timeout`, `http.headers_too_large`, `http.bad_request` or `http.client_reset` (an answered 431 has `http.headers_too_large` too). An exception in the handler is answered 500 `{"error":"internal"}` and the process goes on serving.

**From another machine** use an SSH port forward and nothing else: `ssh -L 8765:127.0.0.1:8765 <host>`, then point the client at `http://127.0.0.1:8765/mcp` on your side. The connection is encrypted by SSH only; HTTP itself has **no TLS**, **no multiple users** and **no multiple namespaces**.

**Residual risk.** Any local process that can read the token variable (the environment of the server or of whatever started it) or the server's memory can read and write the namespace through the token, within the limits above. This is a risk within the same user's privileges; keep the token out of shell history and files others can read.
