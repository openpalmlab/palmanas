# manas · 第七识 / the self-model in recall (phase 2b, slice S1)

Spec: `spec/README.md` section 11.6 (`manas@1`), 11.3 (v1 self beliefs), 11.1 (`config.ruleset`). Reference functions and vectors: `src/rules-v1.ts` (`manasOrder`, `auditedContradicting`, `v1TraceItems`) and `spec/vectors/v1.json`; this module calls them and does not restate them.

```ts
import { recall } from "palmanas";
const r = await recall(alaya, { text: "早上喝什么？" }, { ns: "demo", now }, { mode: "manas" });   // or "audited"; default "raw"
r.items[0].manas_adjusted;   // true when a self belief moved it
r.items[0].manas_refs;       // [{ seed: "b3.c1@2", evidence: ["demo:000001.jsonl#L5-L5@…", …] }]
```

- **Input**: `Alaya.selfBeliefs()`, the v1 self beliefs of the projection (`src/alaya/README.md`). Nothing else: no model call, no clock, no host argument. The same log and request reorder the same way on every replay.
- **`manasRank(alaya, results)`**: `manasOrder` over the activated results (retrieval ranking, before the cut to `limit`) and those beliefs. Each belief scores one point per label (`aspect`, `value`) that holds as a section 3 `keyword` atom on the result's content (matching forms; whole word for ASCII alphanumeric labels, substring otherwise). Only the first 8 beliefs with a hit, in seed-id order of the first 64 beliefs, score, and every one of them is cited, so each point of a score traces to a cited belief and its evidence.
- **Where it acts**: only `recall` in `manas` / `audited` mode (`src/recall/README.md`, "Modes"). Self seeds are never main results; naming seeds keep every field; the projection is not touched.
- **Labels have no minimum length** beyond the `self/0` label rule (1–32 UTF-8 bytes): a one-character label such as `茶` matches as a substring wherever it occurs. Spec v1 defines no minimum match length, so none is added here.
- **Not a validity claim**: literal overlap can amplify memories that merely resemble a self belief in wording (spec 11.13). The default stays `raw`; `audited` is the control; validity is measured in phase 3.
