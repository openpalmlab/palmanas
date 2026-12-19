English | [简体中文](README.zh-CN.md)

# Palmanas (掌识)

An event-sourced memory architecture for LLM agents, modeled on the Yogācāra eight consciousnesses (research project).

> Status: Phase 2b, research prototype. The library (event log, seed projection, recall, dream with route A and route B promotion, manas, others, habits, metrics), the `palmanas` CLI ([`src/cli`](src/cli/README.md)) and an MCP server (stdio and local HTTP) are implemented to [`spec/`](spec/README.md) v1. No release yet; formats may still change.

## Research goal
Most LLM agents today have only the "first six consciousnesses": sensory input plus a reasoning loop inside the context window. Palmanas adds the other two. The 8th consciousness (ālaya-vijñāna) becomes a seed store: potentials that become active again when the right conditions arise. The 7th consciousness (manas) becomes a self-model, which is also a source of bias, so its influence on judgment has to be measurable on its own.

**Event sourcing.** The only source of truth is an append-only event log. The seed store and the self-model are projections of that log and can be rebuilt by replaying it. This mirrors the doctrinal loop in which present activity perfumes seeds and seeds give rise to present activity: seeds are produced by the active consciousnesses, and the store never writes to itself.

**Seeds with activation conditions.** A seed is not a passive fact row but a potential that acts only when its conditions are met. Each seed carries decidable activation conditions; a retrieval hit whose conditions do not hold does not activate. Every change to a seed appends a new version, and every activation leaves a verifiable trace.

**Provenance realms.** Every item is labeled as recorded verbatim (`observed`), internally generated (`imagined`), or derived from a real source through interpretation (`interpreted`), after the three kinds of cognitive object in Yogācāra. The realm says how content came to be; it does not decide trust, which is tracked separately by source channel.

**Measurable self-bias.** The 7th consciousness models self-beliefs (identity, preferences, capabilities) separately and proposes operational candidate metrics for its four root afflictions (self-delusion, self-view, self-conceit, self-love) to measure how the self-model biases judgment. That bias must be explicit and switchable, and stays off by default until there is evidence for it. The metrics remain candidate definitions until their validity has been tested.

## Stance
Yogācāra serves here as design vocabulary and a structural reference, not as a thesis to prove. This project does not claim that science proves Yogācāra, nor does it equate the ālaya with model weights or a database. How closely each mapping follows the doctrine is recorded in [`docs/fidelity-table.md`](docs/fidelity-table.md), graded as structural analogy, metaphor, deviation or not adopted; no row is graded as strict correspondence. The main doctrinal reference is the *Cheng weishi lun* (成唯识论), cited by CBETA line URL.

## Development
Requires Node >= 22.

```sh
npm ci
npm run lint && npm run typecheck && npm test
```

Command line: `node src/cli/palmanas.mjs --help` (for the host and the user, see [`src/cli/README.md`](src/cli/README.md)); agents connect only through the MCP server `palmanas mcp`, which has exactly two tools, `recall` and `perfume` (see [`src/mcp/README.md`](src/mcp/README.md)); `palmanas mcp --read-only` offers `recall` alone and writes nothing, and a writing server verifies the log at startup and refuses every tool call if it fails.

That startup verify, once the log holds purges, used to grow with the cube of the log length and later with its square; on the synthetic logs measured here it now grows about in proportion to the log. On a synthetic log of 10 000 records with about 210 purge chains, 210 dream records and 1 100 seeds it takes about 0.5 s on a desktop x86-64 Windows machine; at 50 000 records (about 1 060 purges, 1 060 dreams, 5 400 seeds) about 2.4 s, and at 100 000 records (about 2 120 purges, 2 120 dreams, 10 800 seeds) about 4.7 s. The cascade check replays the log once for all purges (it used to replay it once per purge: 8 minutes at 50 000 records, 64 at 100 000), and perfumes and retracts reach the seeds they concern through indexes instead of comparing with every seed (figures and setup in [`src/mcp/README.md`](src/mcp/README.md)).

The MCP server speaks stdio, or local HTTP with `--http 127.0.0.1:<port> --token-env <NAME>`: it listens on loopback only, every request needs the bearer token from that environment variable, and `Host` and `Origin` are checked against DNS rebinding and browser calls. To use it from another machine, forward the port over SSH (`ssh -L 8765:127.0.0.1:8765 <host>`); there is no TLS, no multiple users, and one server serves one agent session. Any local process that can read the token variable or the server's memory can use the namespace.

Dream and its verifiers send log content (including the names of third parties) to a model endpoint. An endpoint not on this machine (anything but `localhost`, `127.0.0.1`, `[::1]`) needs explicit consent: `allowExternal: true` in the backend config, or `palmanas dream --allow-external-llm`; otherwise nothing is sent. Configs that used a remote endpoint before this check need that field or flag added (see [`src/dream/README.md`](src/dream/README.md)).

Paid acceptance run against an OpenAI-compatible endpoint of your choice, with a hard spending cap (run by hand, never by CI): see [`eval/acceptance/README.md`](eval/acceptance/README.md).

LongMemEval recall eval (free, local CPU, no LLM call; run by hand, never by CI): palmanas `recall` (observed column, BM25 and BM25 + local vectors) against MemPalace v3.3.0 raw mode, session-level R@5 / R@10 on a fixed 50 / 450 tune / holdout split. Recall only, question answering accuracy is not measured: see [`eval/longmemeval/README.md`](eval/longmemeval/README.md). Holdout results, data version and how to reproduce them: its [Results](eval/longmemeval/README.md#results) section.

Conventions: see [`CLAUDE.md`](CLAUDE.md). CI does not run Windows: when a change touches file handles, renames, locks, paths, processes or timing, run `npm test` on Windows by hand before merging and record it in the PR (see [`.github/pull_request_template.md`](.github/pull_request_template.md)).

## Security
Report vulnerabilities privately, not in public issues: see [`SECURITY.md`](SECURITY.md).

## License
[Apache License 2.0](LICENSE). Copyright palmanas contributors.
