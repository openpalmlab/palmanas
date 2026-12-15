# spec · 规格 v1 / Specification v1

[中文](#中文) · [English](#english)

第 1 阶段写代码之前先定下来、之后难改的格式和规则（v0，第 1–10 节），以及第 2b 阶段新增的记录、字段和规则（v1，第 11 节，只新增，旧日志重放结果不变）。JSON Schema 用 draft 2020-12；schema 表达不了的规则写在本文里，由第 1 阶段的代码和测试强制。
Formats and rules that are hard to change later, fixed before phase-1 code (v0, sections 1–10), plus the records, fields and rules phase 2b adds (v1, section 11: additions only, old logs replay the same). Schemas are JSON Schema draft 2020-12; rules a schema cannot express are stated here and enforced by phase-1 code and tests.

| 文件 / File | 内容 / Content |
|---|---|
| `log-record.schema.json` | 日志记录：头、九种载荷、墓碑 / log record: header, nine payload types, tombstone |
| `citation.schema.json` | 引用格式 / citation format |
| `condition.schema.json` | 激活条件谓词语言 / activation-condition language |
| `perfume-input.schema.json` | `perfume()` 调用方入参 / caller input to `perfume()` |
| `seed.schema.json` | 投影中的种子（规范化导出的一项） / a seed in the projection export |
| `vectors/jcs.json` | JCS 规范化 / canonicalization |
| `vectors/strict-json.json` | 日志行严格读取 / strict log-line reader |
| `vectors/records.json` | 记录、哈希链、purge、篡改检测、引用校验 / records, chain, purge, tamper detection, citations |
| `vectors/messages.json` | 整条消息匹配 / whole-message matching |
| `unicode-display-15.0.json` | 确认展示的显示表（Unicode 15.0.0，由生成器产生） / display table for confirmations (Unicode 15.0.0, generated) |
| `vectors/rules.json` | 推导、晋升、确认、purge 级联 / derivation, promotion, confirmation, purge cascade |
| `habit.schema.json` | habit 内容模板 `habit/0` / habit content template `habit/0` |
| `vectors/habit.json` | habit 模板校验与呈现 / habit template checks and rendering |
| `belief.schema.json` | 自我信念与他者画像内容模板 `self/0`、`other/0`（v1） / belief content templates `self/0`, `other/0` (v1) |
| `vectors/v1.json` | v1：模板、subjects、ruleset、manas@1、habit 撤销、纠正与复犯、指标 / v1: templates, subjects, ruleset, manas@1, habit revocation, corrections and recurrence, metrics |
| `vectors/time.json` | 第 12 节（已采纳，实现待做）：事件时间、有效期、`as_of` / section 12 (adopted, implementation pending): event time, validity, `as_of` |
| `vectors/generate.py` | 生成 `records.json`、`rules.json`、`habit.json`、`trace.json`、`v1.json` 与 `time.json` / generates `records.json`, `rules.json`, `habit.json`, `trace.json`, `v1.json` and `time.json` |

`npm test` 重算全部向量，并用每个 schema 校验它的示例和向量里的每一行。参考实现在 `src/`（`jcs.ts`、`strict-json.ts`、`messages.ts`、`rules.ts`），只做到核对向量所需的程度。`generate.py` 只用 Python 标准库，与 `src/` 互相独立；在仓库根目录运行 `python spec/vectors/generate.py` 即可重新生成，`rules.json` 的期望结果是规格的判断，在生成器里手写。 例外是 cascade 校验向量的违规记录：它们由生成器里的第二份实现算出，这份实现与 `src/rules.ts` 遵循同一套规则，所以两者一致不算独立的证据。具名的复现例（lineage、P1–P4、D1–D3、B、C 等）另有按本文规则手写的期望（`HAND`），对不上时生成器会失败。
`npm test` recomputes every vector and validates each schema's examples and every vector line. Reference implementations in `src/` (`jcs.ts`, `strict-json.ts`, `messages.ts`, `rules.ts`) go only as far as the vectors need. `generate.py` uses only the Python standard library and is independent of `src/`; run `python spec/vectors/generate.py` from the repository root to regenerate. Expected outcomes in `rules.json` are the specification's judgment, written by hand in the generator. The exception is the cascade-verification offender lists: they come from a second implementation in the generator that follows the same rules as `src/rules.ts`, so agreement between the two is not independent evidence. The named repros (lineage, P1–P4, D1–D3, B, C and others) also have hand-written expectations derived from this document (`HAND`); the generator fails if they disagree.

---

## 中文

本文中"必须""不得"是规范性要求。

### 1. 日志记录（`log-record.schema.json`）

**布局。** 每个命名空间（`ns`，小写 slug）一个目录，日志按段切成 `000001.jsonl`、`000002.jsonl`……（6 位数字，从 1 起）。文件是 UTF-8、无 BOM、行尾 LF，一行一条记录。记录在段内的行号（从 1 起）是引用定位的依据，写下后不再改变。

**严格读取。** 每行先用严格读取器解析，再做 schema 校验。读取器必须拒绝：重复键（按解码后的键比较）、非整数数值（小数、指数、`-0`）、绝对值大于 2^53−1 的整数、孤立代理项、超过 32 层的嵌套、BOM、多余内容；单行超过 1 MiB 的在解析前拒绝。见 `vectors/strict-json.json` 与 `src/strict-json.ts`。小数量一律存为 0–1000 的整数千分值。

**一行的形状。** 存活记录为 `{"header", "salt", "payload"}`；被 purge 的记录为 `{"header", "purged": {"by": <purge 记录的 seq>}}`（第 6 节）。

**规范形式。** 段里的每一行必须恰好是该行对象的 JCS 规范形式（第 2 节）的 UTF-8 字节，后接 LF。写入方总是这样写。哈希与 `payload_commit` 只覆盖 JCS 形式，所以不改变解析结果的字节改动（键的顺序、空白、转义的写法，如 `\u001f` 改成 `\u001F`）只能靠这条规则发现：verify 逐行比对，不符时报 `non_canonical_line`（第 2 节）。

**头字段。**

| 字段 | 规则 |
|---|---|
| `schema_version` | 允许的集合为 `{1, 2}`（12.1）。写入方只写当前版本 2；只含版本 1 记录的旧日志照旧读取 |
| `seq` | 命名空间内从 0 起连续递增，跨段连续 |
| `ts` | UTC，毫秒精度，定长 `YYYY-MM-DDTHH:MM:SS.sssZ`。写入方保证单调不减：若墙钟回拨，取上一条的 `ts` |
| `type` | `observation` `perfume` `trace` `retract` `check` `dream` `switch` `purge` `config` |
| `ns` | 与所在目录一致 |
| `payload_commit` | 见第 2 节 |
| `prev` | 前一条记录的 `hash`；`seq = 0` 时为 `null`。段的第一条指向上一段最后一条 |
| `hash` | 见第 2 节 |

**九种载荷。** 原则：日志只存重放算不出来的东西。能由日志确定地推出的值（`trust`、`realm`、`valence`、`status`、对种子的影响）不存，重放时重算。

- `observation`：感知适配器写下的原文，字段为 `channel`（`user` `tool` `file` `web` `model`）、`session`、`content`，可选 `input_mode`、`message_id`、`reply_to`、`source`，以及只在 `schema_version` 2 的记录里允许的 `occurred_at`（12.1）。
  - 写入方只能是宿主侧的感知适配器，数据取自宿主自己的会话记录。面向智能体的接口（含 MCP）不提供写 observation 的途径，用户通道的数据也不得经智能体转交。
  - `channel` 按内容的来源归类，而不是按传输方式：工具抓回的网页属于 `web`。`model` 通道记录智能体自己说过的话。
  - `input_mode`（适配器填写，只对 `user` 通道有意义）：`typed` 为用户亲手输入，另有 `pasted`、`forwarded`、`attachment`、`unknown`；缺省视为 `unknown`。
  - `user` 通道必须带 `message_id`。`reply_to` 是宿主记下的"这条消息直接回复哪条 `confirm_request`"，只能由宿主 UI 的交互结构决定（用户在哪条请求下作答），不得从消息内容推断；同时有多条待确认请求时，各自独立作答。
- `perfume`：熏习。`input` 是调用方入参原样（第 4 节）。`activity` 记录触发它的活动：`turn` 或 `tool_call`、会话，以及由宿主填写的上下文：`sources`、`recalled`、可选的 `sources_truncated` 与 `source_floor`，和写入时算定的 trust 上限 `ceiling`，见第 4 节。`computed` 是不可重放的计算结果：重要度（千分值）与 `importance_fn`（`名称@版本`）；可选的 `contradicts` 与 `contradiction_fn` 在 v0 只作记录，不改动任何种子。
- `trace`：激活记录，只含结果和 id（种子 id、版本、结果、是否被 manas 调整），不含查询原文或种子内容，不能用来复现 recall 的上下文。recall 的结果为 `activated` / `hit_not_activated` / `budget_exhausted` / `seed_cap_exceeded` / `conditions_invalid`（第 3 节），perfume 与 dream 的 trace 用 `written`。`query_digest` = `sha256(本记录盐的原始字节 ‖ UTF-8(JCS(recall 请求)))`，在载荷里而不在头里，随载荷一起被 purge；recall 请求的定义见第 3 节"trace"。trace 可以被 purge，也会被级联到（第 6 节）。按命名空间限速，超限的 trace 合并为一条带 `coalesced` 的计数记录（第 3 节）。
- `retract`：撤回某条 observation 或 perfume（`target` 为 seq），原因是枚举值，没有自由文本。不删除；重放时被撤回的记录不再产生作用。只由宿主根据用户的请求写入，MCP 不暴露。`target` 指向 observation、perfume 以外的记录（包括 config），或者不早于这条 retract 本身（`target` 必须小于它自己的 seq）时，这条 retract 无效、不产生任何作用，verify 报 `bad_retract_target`。
- `check`：宿主侧校验器和检测器的记录，由宿主写入，不来自 dream 的输出，分四种：`relevance`（路线 A 相关性校验）、`contradiction`（改动 user 种子时的矛盾校验）、`confirm_request`（路线 B 向用户发出的确认请求，点名并绑定提议）、`confirm_verdict`（路线 B 确认检测结果）。见第 5 节。
- `dream`：一个整理批次，带写入时算定的 trust 上限 `ceiling`（第 5、7 节）。没有改动的批次（`changes` 为空）也必须使用宿主分配的 `batch_id`：`batch.ids` 的整批拒绝要靠逐条改动记为 rejected 来表明，空批次没有改动可记，所以模型给的 id 不能借空批次进入日志。所以空批次的 id 不符合时，写入方拒绝写入，verify 报 `duplicate_batch`（`verifyBatchIds`）；空批次本身是允许的（一次整理没有提出任何改动），不设 `minItems`。
- `switch`：让一个 dream 批次中的改动生效，或回滚一次 switch（第 7 节）。
- `purge`：隐私删除（第 6 节）。一次 purge 可以由多条记录串成一条链。
- `config`：重放用到的宿主配置：校验器和检测器白名单、重要度阈值。每条 `config` 记录对它之后的全部记录生效，取代前一条；重放只读日志里的生效配置，从不读日志以外的设置。之前没有任何 `config` 记录时，校验器白名单为空，阈值高于任何重要度（失败即关闭）。`detectors` 在 v0 只作记录：确认已是确定性判定，规则只认 `code-match@1`，不读这个字段。不可被 purge，也不可被撤回。`config` 只由宿主根据宿主自己的配置写入：MCP 不暴露，也不得由读取不可信内容的自动流程触发。日志通常以一条 `config` 记录开头。

**`schema_version` 与迁移。** 写入方只写当前版本。读取方接受不高于自己所知最高版本的记录，遇到更高版本必须拒绝（失败即关闭）。旧版本载荷在投影时由迁移函数 `v(n) → v(n+1)` 逐级转换，迁移只发生在内存里，日志不改写（purge 是唯一例外）。哈希永远按记录写下时的原样计算，所以一条链里可以混有多个版本。新版本发布时，schema 里的常量随之改为允许的版本集合。

### 2. 规范化与哈希（`src/jcs.ts`，`vectors/`）

- **规范化**：RFC 8785（JCS）。键按 UTF-16 码元排序，字符串按 ECMAScript `JSON.stringify` 转义，数值按 ECMAScript 数值序列化，非有限数值与孤立代理项必须拒绝。日志里只有 ±(2^53−1) 以内的整数，所以不同语言的实现不会遇到浮点格式或大整数取整的差异。
- **盐**：每条记录 16 字节随机数（CSPRNG），以 32 位小写十六进制存在 `salt` 字段。
- **`payload_commit`** = `sha256(盐的原始字节 ‖ UTF-8(JCS(payload)))`，小写十六进制。加盐后，低熵内容（电话、姓名）无法用预先算好的表反推。
- **`hash`** = `sha256(UTF-8(JCS(头去掉 hash 字段)))`。哈希链只串记录头，载荷靠 `payload_commit` 绑定，所以 purge 删掉载荷和盐后链条仍然完整。
- **引用**：`<ns>:<段文件>#L<起>-L<止>@<sha8>`，例如 `demo:000001.jsonl#L3-L3@0316a3ee`。行号从 1 起，不带前导零。单行时 `sha8` 是该记录 `payload_commit` 的前 8 位小写十六进制；多行时，把各行的 `payload_commit`（十六进制）用 LF 连接，取其 sha256 的前 8 位。`sha8` 对不上时结果名为 `mismatch`。
- **引用校验结果**：
  - `bad_citation`：格式不符，包括 起 > 止 和前导零；
  - `not_found`：命名空间、段或行不存在；
  - `mismatch`：sha8 对不上；
  - `purged`：sha8 对得上，但范围内有墓碑，同时列出墓碑行号；
  - `ok`。
- **整链校验结果**（都给出段和行）：
  - `chain_broken`：`hash`、`prev` 或 `seq` 不符；
  - `payload_mismatch`：存活记录的 `payload_commit` 与盐和载荷不符；
  - `unauthorized_tombstone`：墓碑没有得到授权（第 6 节）；
  - `incomplete_purge`：purge 点名的记录仍是存活状态；
  - `cascade_mismatch`：在 purge 之后的日志上，`targets ∪ cascade` 不是闭合的：仍有存活记录按 cause 规则指向它（第 6 节）；
  - `cascade_unverifiable`：不是错误，只是提示。谱系重放遇到它判断不了的歧义，所以这次 purge 是否删全无法事后证明；同时列出牵涉的记录（第 6 节）。能证明遗漏的记录，报 `cascade_mismatch` 并列出：按种子的版本账证明的，以及按单条记录用到的种子做总数鸽巢检查证明的（第 6 节"版本检查"；不做按子集的检查，所以并非一切可证明的遗漏都会报出）；其余判断不了的部分另报 `cascade_unverifiable`；
  - `verdict_mismatch`：重算的 dream 裁决与存储值不同（第 5 节）；
  - `duplicate_batch`：同一命名空间里 `batch_id` 重复或不是宿主按序号分配的值，而写入方没有整批拒绝它（第 5 节）；
  - `bad_retract_target`：retract 指向 observation、perfume 以外的记录，或指向不早于它自己的记录；
  - `bad_occurred_at`：observation 的 `occurred_at` 晚于本记录头的 `ts`（12.1）。只指这一行，与哈希链无关；重放把它当作缺省；
  - `non_canonical_line`：这一行能解析，但不是其对象的 JCS 规范形式（第 1 节）。记录本身的哈希和承诺仍可校验，所以照常读入，只报告这一行；
  - `ceiling_too_high`：记下的 trust 上限（perfume 的 `activity.ceiling`、dream 的 `ceiling`）高于日志前缀中仍能解析的输入的最低可信度（墓碑跳过不计，第 4、5 节）；
  - `bad_switch_change`：switch 把规则不允许生效的改动列为 `applied`（被拒的改动、缺确认的 `pending` 改动、evidence 已失效、目标版本不符或已存在、dream 里没有的 `change_id`、重复列出），或回滚把不该回滚的种子列为 `applied`（第 7 节）。只有 purge 可能改变这一条判定时，才不报这个结果，而是作为无法判定的检查列出：改动自己的 evidence 被清除；确认链（confirm_verdict、它的请求与回复）被清除；判定目标版本、目标是否存在以及回滚的种子时，此前有 perfume 或 dream 被清除。其他 purge（例如清除一条无关的 observation）不影响这项检查。

  依赖投影的检查若无法进行（裁决的输入已被清除、谱系因 purge 而不确定、purge 可能解释的 switch 条目、未写完的 purge 仍存活的记录自己的上限），与结果一起逐条列出并写明原因。结果为空而有这种条目时，不能读作"检查过且干净"。只做日志层检查（不带投影）时，同样要列出一条"投影检查未进行"。

### 3. 激活条件谓词语言（`condition.schema.json`）

**语法**（规范形式是 JSON 树，下面是同一语法的 EBNF）：

```
cond  = all | any | not | atom
all   = {"all": [cond, ...]}        (1–16 项, AND)
any   = {"any": [cond, ...]}        (1–16 项, OR)
not   = {"not": cond}
atom  = {"ns": slug} | {"session_tag": token} | {"task_type": token}
      | {"time": {"from"?: ts, "to"?: ts}} | {"keyword": token} | {"entity": token}
```

深度不超过 8，节点总数不超过 64，token 长 1–128，且其匹配形式（见下）不能为空（只由默认可忽略码点组成的 token 被拒绝；schema 表达不了这一条，由代码检查）。种子的 `conditions` 是至多 16 项的列表，各项按 AND 组合；空列表表示无条件。深度在 schema 校验之前由代码检查（严格读取器本身也限制 32 层嵌套）。

**求值。** `eval(cond, ctx)` 是纯函数，总是终止，只返回 `true` / `false`。上下文 `ctx` = `{ns, session_tags[], task_type?, now, query, entities[]}` 由宿主在 recall 时给出。`now` 取本次 recall 写入的 trace 的 `ts`，不读墙钟。查询长度超过 8192 个码点的部分不参与匹配。条件求值只发生在 recall 时，结果记在 trace 里；重放不重新执行 recall，所以 ctx 不需要、也不能从日志复现。

| 原子 | 为真当且仅当 |
|---|---|
| `ns` | 等于 `ctx.ns` |
| `session_tag` | 其匹配形式在 `ctx.session_tags` 各项的匹配形式之中 |
| `task_type` | 匹配形式等于 `ctx.task_type` 的匹配形式；上下文没有任务类型时为假 |
| `time` | `from ≤ now < to`（缺省的一端不限） |
| `keyword` | 关键词和查询都先取匹配形式。关键词的匹配形式全由 ASCII 字母数字组成时，要求在查询中以完整词出现（前后不是 ASCII 字母数字）；否则按子串匹配（适用于中文等不分词的文字） |
| `entity` | 其匹配形式在 `ctx.entities` 各项的匹配形式之中（实体识别不属于本语言，实体集合是输入） |

上下文缺少某项时，对应原子为假（`not` 仍按二值逻辑取反）。

**匹配形式（NFKC_Casefold，Unicode 15.0）。** `keyword`、`entity`、`session_tag`、`task_type` 四种原子，以及上下文里的查询、实体、会话标签和任务类型，一律先取同一个匹配形式再比较，即 Unicode 的 `toNFKC_Casefold`：先做 NFD，把每个码点换成它的 NFKC_Casefold（DerivedNormalizationProps 的 `NFKC_CF`）映射，再做 NFC。`NFKC_CF` 包含兼容分解、完整大小写折叠（不用土耳其语映射），并把 Default_Ignorable_Code_Point（软连字符、零宽字符、变体选择符、双向控制符等）映射为空。逐码点的映射表固定为 Unicode 15.0.0，由 `src/conditions/generate-fold.py` 生成为 `src/conditions/fold-15.0.json`，`test/conditions-fold.test.ts` 固定其哈希。NFD 与 NFC 用运行时的数据；按 Unicode 的规范化稳定性政策，15.0 已分配码点的规范分解不会改变，所以对 15.0 字符，结果与运行时版本无关。匹配形式是稳定的：`form(form(s)) = form(s)`。于是 Σ、σ、ς 是同一个字母；ß、ẞ 与 ss 相同；İ 折叠为 i 加 U+0307，ı 不折叠为 i；全角字母、连字与 NFC/NFD 两种写法都归一；U+037A U+0301 得到 U+0020 U+03AF。`ns` 本身是小写 ASCII slug，按码点比较。向量见 `test/conditions-eval.test.ts` 与 `test/conditions-fold.test.ts`。

**完整折叠的一个后果（已决定接受）。** 关键词是否按完整词匹配，看的是它的匹配形式是否全为 ASCII 字母数字。含 ß 的关键词折叠后可能变成纯 ASCII：`straße` 的匹配形式是 `strasse`，于是按完整词匹配，命中 `die Straße`，但不再命中复合词 `Straßenbahn`；所以 `not keyword "straße"` 对查询 `Straßenbahn` 为真。其他折叠成 ASCII 的写法（全角字母、Kelvin 符号、连字）同理。向量见 `test/conditions-eval.test.ts`。

**对既有日志的影响。** 匹配形式为空的 token（只由默认可忽略码点组成）现在解析时就被拒绝。按旧规则写下、条件里含这种 token 的 dream 改动，重放时会成为 `conditions.invalid`，投影随之不同。目前还没有真实日志，所以 `schema_version` 不变。

**`not` 不是失败即关闭。** `not` 按二值逻辑取反，所以任何漏判（同一段文字的两种写法没有归一，或上下文缺少该项）在 `not` 之下都会变成误激活，例如 `not keyword "Σ"` 遇到 `ΟΔΟΣ`。这正是四种文本原子和上下文一律取同一匹配形式的原因；匹配形式没有归一的写法（ı 与 i、中间插了空格的文字）仍然如此。

**畸形查询。** 查询里有孤立代理项时，先替换为 U+FFFD 再截断和求值，不让一个半截 emoji 让整次 recall 失败。条件本身畸形仍然拒绝；上下文其余字段（会话标签、任务类型、实体）中的孤立代理项也仍然拒绝。

**求值预算。** 一次 recall 内，条件求值的总工作量不超过 2 × 10⁷ 个单位（宿主可以设得更低，不能更高）。一个单位是一次节点访问或一步子串查找。recall 按固定顺序逐个求值种子，每个种子按实际工作量扣减。顺序先按求值档，同档再按最后设定该种子当前激活条件的那条记录的 seq 升序：种子由 perfume 新建且条件从未改过时，是这条 perfume；否则是最后对它生效的 switch（应用 dream 改动）或回滚。同一条记录内，switch 按改动在 dream `changes` 里的顺序，回滚按种子在其 `applied` 里的顺序。强化不改条件，不改这个次序。这个次序由重放推出，不看任何自报字段；所以后来的 dream 用 `update` 改写旧种子的条件，会排到在它之前已设定条件的种子后面，而不是继承旧种子最初的 seq。求值档取两者中较低的一档：内容档，按投影推出的 trust 分为 `user`、`tool` / `file` / `web`、`model` 三档；条件作者档，即种子当前激活条件的写入者。条件由 dream（或任何非用户、非宿主的写入方）写入或最后改动的种子，一律按最低档（`model`）求值；作者无法推导的也按最低档；没有条件的种子不受这一条影响。v0 的日志里只有 dream 改动能写入条件（perfume 输入没有条件字段，perfume 产生的种子条件恒为空），所以带条件的种子一律在最低档。这样，dream 即使逐字复制一条用户消息（内容按 user/fact 推出，逐字晋升也会得到 user/fact），只要带着自己写的条件，就排在用户事实之后求值。不看写入方声明的任何字段，也不看检索排序（排序会受内容影响）。返回结果仍按检索排序，不受求值顺序影响。

**单种子上限。** 每个种子最多花 `max(floor(上限 / 16), 65536)` 个单位（默认上限下为 1,250,000）。种子在这个上限处停下时，若本次 recall 剩余的预算仍多于这个上限，该种子按"条件不成立"处理（不激活，`not` 也一样），trace 里记 `seed_cap_exceeded`（与"预算耗尽"不同），只从预算里扣掉这个上限，后面的种子照常求值。剩余预算不多于这个上限时，按下面的预算耗尽处理。取 1/16，是为了在每个候选都是对抗种子时，一次 recall 仍至少对 16 个种子做了求值；下限 65536 够在 8192 码点的查询上做四次落空的子串查找。宿主调低预算会同时调低单种子上限：上限设在约 1,048,576 以下时，单种子上限就是下限 65536，长 CJK 查询下含八个以上落空子串关键词的正常条件会被截为 `seed_cap_exceeded`（不激活，trace 可区分）；默认预算下不会。单种子上限由预算对象在创建时从上限推出，存在私有字段里，没有任何可调高它的参数。

某个种子求值时越过剩余预算，就在越过的那一步停下：它和本次 recall 中其后的所有种子都按"条件不成立"处理（不激活，`not` 也一样），trace 里记下"预算耗尽"（`budget_exhausted`）。因此每个种子的结果只取决于种子、上下文、顺序和上限，是确定的。求值一侧见 `src/conditions` 的 `createRecallBudget` / `evaluateSeed`。预算对象只能由 `createRecallBudget` 创建，上限创建后不可改，`evaluateSeed` 拒绝任何其他对象。

**trace。** 每次 recall 都在日志里留下 trace（`src/recall/trace.ts` 的 `TracedRecall`）。一条 trace 记录（不带 `coalesced`）含 `op: "recall"`、`session`、`mode`、`query_digest` 和 `items`：每个候选按求值顺序各一项，只有种子 id、`version` 和结果（`activated`、`hit_not_activated`、`budget_exhausted`、`seed_cap_exceeded`、`conditions_invalid`），没有查询原文、种子内容或分数。
- **时间。** 宿主时钟每次 recall 只读一次，读数记为 c；c 与日志最后一条记录 `ts` 中较晚者，既是条件上下文的 `now`，也是 trace 记录的 `ts`。检索期间若有别的记录以更晚的 `ts` 写入，trace 的 `ts` 会随之推后（`ts` 不倒退），这时它晚于 `now`。限速按 c 计时，不按 `ts`（见下）。时钟可注入，测试据此得到逐字节相同的日志。
- **recall 请求**（`query_digest` 的输入）= `{mode, query, session_tags, entities}`，给了 `task_type` 时再加上它。`query` 是条件实际看到的查询：孤立代理项替换为 U+FFFD，截到 8192 个码点；`session_tags`、`entities` 缺省为 `[]`。不含 `ns`（即记录的命名空间）和 `now`（即记录的 `ts`）。`query_digest` 用本记录自己的盐，和 `payload_commit` 的盐规则相同：知道盐的一方仍能对低熵查询逐个猜测，所以 trace 可以被 purge，查询原文从不写入日志。
- **purge。** trace 只含 id，不复述任何内容；种子受影响时，点名它的 trace（包括合并记录）进入级联（第 6 节），载荷连同 `query_digest` 一起清除。被暂存、尚未写入的 trace 不在日志里，级联够不到，所以由写入一方保证：合并记录写入前，先把投影追到日志末尾，只保留投影里仍存在、且版本不高于当前版本的种子项（被 purge 影响的种子在重放中整颗消失，第 6 节），计数不变；投影因 purge 而过时则拒绝写入，暂存保留，直到宿主用重放后的投影再写。检索期间若有 purge 写入，这次 recall 失败，不写 trace（结果可能含已清除的种子）。这样 purge 之后写入的任何 trace 都不点名被清除的种子。
- **限速。** 每个命名空间，`ts` 晚于 c − 60 000 ms 的单条 trace 记录（不带 `coalesced` 的 trace，含已被清除的 trace 墓碑，也含 `ts` 超前于 c 的记录）已有 60 条时，这次 recall 的 trace 不单独写入，而是并入内存中待写的合并记录。合并记录在某次 recall 的 c 不早于被合并 trace 中最早的 c 加 60 000 ms 时，先于该次 recall 的 trace 写入；宿主也可以随时调用 `flush` 写入（关闭写入器前应调用）。所以按宿主时钟，每个窗口最多 60 条单条记录加 1 条合并记录。计数从日志读出，进程重启后不会清零。这个"加 1 条"只对长期运行的同一个写入进程成立：待写的合并记录在内存里，每个一次性的 CLI 进程（`palmanas recall`）退出前各自写出自己的合并记录，所以宿主每分钟调用 CLI 超过 60 次时，一个窗口里可能有多条合并记录。
- **写入失败。** trace 写不进日志时（写入器已关闭、已失败或有未完成的 purge），recall 抛错，不返回结果：没有 trace 就没有结果。到期的合并记录只在写入成功后才从暂存中清除，所以写入失败不会丢计数。
- **合并记录**（带 `coalesced`）：`op: "recall"`、`mode`、`items`、`coalesced: {count, from_ts, to_ts, dropped?}`；不带 `session` 和 `query_digest`（它代表多次 recall）。`items` 按首次出现顺序列出不同的 `(seed_id, version, 结果)`，每项带 `count`（多少条被合并的 trace 含有它），最多 256 项；之后新出现的项只计入 `dropped`（被略去的项出现次数，没有时不写）。`count` 是被合并的 trace 条数，`from_ts` / `to_ts` 是其中最早与最晚的 `ts`（并发的 recall 可能晚开始、早结束，所以不按到达顺序取）。
- **已知限制。** 待写的合并记录只在内存里：进程在写入前崩溃，这些计数就丢失（单条 trace 在 recall 返回前已写入，不受影响）。日志里一旦有一条 `ts` 超前的记录（宿主时钟先拨快再拨回，或写入方给 `appendTrace` 传了未来的 `at`），在宿主时钟追上它之前，之后所有记录的 `ts` 和 recall 的 `now` 都停在那个时刻，时间条件按它求值；限速按时钟继续计时，超前的记录算在每个窗口里，直到时钟越过它一个窗口，所以这段时间里单条记录更少、合并记录照常每个时钟窗口写一条，上限不变。

**`alaya.activated()` 不是 recall 入口。** 它对每个种子求值时不设预算（`evaluateConditions`），只供测试、调试和宿主内部检查使用，不得用于面向智能体的 recall。recall 在第 2a 阶段经 `evaluateSeed` 求值。

**明确排除。** 不允许任意代码、正则、脚本或函数调用；不允许由 LLM 判断条件是否成立；不允许读取墙钟、网络或文件。否则重放不确定。新增原子必须升 `schema_version`。

**原文栏（`observed`）。** recall 查询可带 `observed`：`off`（缺省）、`also`、`only`。缺省或 `off` 时不读任何 observation，结果和 trace 与不带这个字段的查询逐字节相同。`also` 在种子结果之外返回原文栏 `observed`；`only` 只返回原文栏，不检索、不求值任何种子（种子结果为空，预算不动）；宿主开着的 `habits`、`others` 两栏这时也不运行。
- **粒度与内容**：按记录检索。候选是检索时存活的 observation 记录（没有被撤回，也没有被 purge），每条一项：`seq`、`session`、`channel`、`trust`（由通道推出，第 4 节：`user` 通道只有 `typed` 才是 `user`）、`ts`、原文 `content`、`citations`（只有这条记录自己的引用）、`score`、`status: "observed"` 和 `label`（`observed: the log recorded this verbatim (channel …, source trust …); not established as fact`）。原文项不是种子，也不是信念：`status` 恒为 `observed`，从不为 `fact`。查询的 `trusts` 按推出的 trust 过滤，`ingested` 按记录的 `ts` 过滤；`kinds`、`realms`、`statuses` 只作用于种子。至多返回 `limit` 项，按检索排序。
- **检索**：与种子同一个 BM25（`bm25@1`）；宿主给了向量缓存时，按与种子相同的规则做 RRF 融合（`user` 档关键词命中全部排在其他候选之前，命中之间按 1/(60+关键词名次) + 4/(60+向量名次) 排序），observation 在缓存里的键是 `#<seq>`，不会与种子 id 冲突，只在该 observation 存活时保留。原文栏与种子侧共用同一份额度：一次 recall 发给 embedder 的文本合计仍至多 256 段（种子侧先用，第 11.12 节的上限不变）。原文向量与种子向量共用缓存的 `maxEntries`，语料大时会互相挤占缓存。宿主自带的种子检索器不用于原文栏。
- **撤回与 purge**：原文栏的检索与种子检索一样在新快照之前完成，之后取新快照：检索期间被撤回的记录不返回；检索期间写入 purge，投影过时，recall 抛 `ProjectionError`，不返回结果，也不写 trace。检索内部每次嵌入查询、每次把记录原文发给 embedder 之前，都按同一规则再查一次：先前某次等待期间被撤回的记录不再发送，投影因 purge 过时则立即失败，不再发送任何文本；已经交给 embedder 的那一批无法收回。普通 recall 只看得见宿主已应用到所传投影上的记录。经 `TracedRecall`（包括 MCP）recall 时，种子检索和原文栏检索各自结束之后、以及上面每次发送之前，先把投影追到写入方日志的末尾，所以上面几点同样成立；这时原文栏只取这次 recall 开始时已在日志里的记录。这条路径上 habits、others 两栏，manas 排序与引用，audited 证据，以及返回种子的版本，读的都是追平后的投影，可能包含等待期间新写入或改写的内容（例如 switch 新建的 habit），与普通 recall 读实时投影相同。
- **预算与 trace**：原文栏不求值条件，不花预算。返回的 trace 带 `observed`：模式、检索器名、池大小、候选数、丢弃数和返回的 seq，不含原文。写进日志的 trace 记录不点名 observation（`items` 只列种子），也不含原文；`observed` 不为 `off` 时，recall 请求（`query_digest` 的输入）再加上 `observed` 字段，缺省时请求不变。

**查询清洗（只用于检索）。** 智能体常把整段系统提示、指令或历史拼进 recall 查询；检索按这些套话排序，末尾的问题被淹没。recall 因此按一条确定性规则取一段较短的检索文本（`src/recall/sanitize.ts` 的 `sanitizeQuery`），不调用模型：
- 长度按码点计（不按 UTF-16 单元）。修复、截断后的查询不超过 200 个码点时原样使用。
- 更长时，取最后一个问句：以 `?`、`？`、`﹖` 或 `؟` 结尾且含字母或数字的最后一句（`last_question`）；没有问句就取含字母或数字的最后一句（`last_sentence`）；所取句子所在的那一行（行首到该句末尾）不超过 250 个码点时，连同该行中它前面的文字一起取用；该句本身超过 250 个码点时只取该句末尾 250 个码点；否则按语气而非长度取舍：从所取句子往前逐句看，遇到像粘贴内容的句子就停（向助手设定角色或下指令，如 `You are`、`You must`、`Act as`、`你是`、`扮演`，或以第三人称提到 `the user`、`用户`；句首是 `Always`、`Never`、`Do not`、`Don't`、`始终`、`务必`、`切勿`、`禁止`、`不得`、`一律`；句首是条款或规则编号、`1.`、`第三条`、`System:` 之类的说话人标签、引号或引用符 `>`；句中有反引号、花括号或标记标签），在停下之前经过的句子中，从最早一个含第一人称单数（英文 `I`、`me`、`my`、`mine`、`myself`；中文 `我`（不含 `我们`、`我司`、`我方` 等）或 `咱`）的句子起，连同所取句子一起取用；没有这样的句子就只取该句。没有任何含字母或数字的句子时，取全文末尾 250 个码点（`tail`）。
- 断句：`。！？｡﹒﹗﹖؟` 和换行处一律断句；ASCII 的 `.!?` 只在其后是空白或文本结尾时断句（`3.14`、`e.g.`、`a?b` 不断开）；连续的句末标点（`?!`、`。。`）归前一句。所取句子去掉首尾空白。结果与原查询相同时视为未清洗。
- **只作用于检索**：清洗后的文本交给关键词检索器、embedder 和原文栏的检索。条件上下文的 `query`、他者栏和 recall 请求（`query_digest` 的输入）仍用完整查询，所以清洗不改变任何条件的真假，只改变哪些种子成为候选以及返回顺序。
- **缺省开启**，宿主可用 recall 选项 `sanitize: false` 关闭；MCP 工具不提供这个参数。开启后，超过 200 个码点且有更短的末句或问句的查询，检索结果与以前不同；不超过 200 个码点的查询不受影响。
- 返回的 trace 在实际清洗时带 `query.sanitized = {rule, from, to}`：所用规则和前后长度（码点），不含原文。写入日志的 trace 记录不变。
- 向量检索的状态：`unavailable` 只表示 embedder 在本次 recall 中失败（查询或探测失败）。本次 recall 的额度（合计 256 段文本）在某一列表发送查询之前已经用完时（例如种子侧用完后的原文栏），该列表同样只用关键词，但状态记为 `allowance_exhausted`，不算 embedder 故障，也不把 embedder 标为不可用。

### 4. `perfume` 入参、trust 上限、整条消息与推导（`perfume-input.schema.json`，`vectors/messages.json`，`vectors/rules.json`）

**入参。** 调用方只能提交 `content`、`cites`（同命名空间 observation 的 seq，至少一条）、`suggested_kind`，以及可选的 `used_refs`（本轮实际用到的引用，供"我爱"指标使用，不影响推导）。`used_refs` 里每条引用的命名空间必须是绑定的命名空间，这一点在查找之前按语法检查，不满足就整条拒绝，所以这个字段不能用来探测其他命名空间。带其他字段（包括 `trust`、`realm`、`valence`、`status`、"用户已确认"之类）的请求整体拒绝，而不是悄悄忽略。

**trust 上限：写入时算定，只降不升。** 宿主在写 perfume 时计算 `activity.ceiling`，写进日志；重放只读这个值，不重算。之后撤回或清除某个来源，都不会抬高已经写下的上限。上限是下面全部输入中最低的有效可信度。任何无法推导 trust 的输入（被撤回、被清除、未知的 seq 或种子、缺少推导值、`recalled` 缺省）一律按 `model` 计：
- `activity.sources`：调用时智能体上下文窗口里的全部 observation，不只是这一回合新送进去的。宿主没有报告时（字段缺省），按"该会话开始至今的全部 observation"计算；墓碑的会话无从知道，所以本次写入之前的**每一条**被清除的 observation 都按 `model` 计，不管它原来属于哪个会话，包括会话的第一条本身就已被清除的情况。宿主想避免这种降级，就应报告 `sources`。
- `activity.recalled`：recall 召回进上下文的种子，按它们在写入时的 `trust` 计。字段缺省表示宿主没有报告，上限即为 `model`；空列表才表示没有召回任何种子。
- `activity.source_floor`：宿主列不出来的上下文的下限。上下文太多、列不下时（同时置 `sources_truncated: true`），给出未列出部分的最低可信度，缺少时按 `model` 计；上下文压缩后，摘要继承被压缩内容的最低可信度。

**写入门控。** `cites` 里的每个 seq 都必须是同命名空间、存在、未被撤回或清除的 `observation`（否则 `cites.invalid`）。`computed.importance` 低于写入时生效的 `config` 阈值的 perfume 只进日志，不生成或改动种子；之后改阈值不影响它。在线 perfume 只能新建或强化 `naming` 种子；`suggested_kind` 为 `self` 或 `habit` 的 perfume 只记入日志，作为 dream 的输入。

**种子 id 与强化。** 在线 perfume 新建的种子 id 为 `p<该 perfume 的 seq>`（十进制，如 `p42`）；dream 新建的种子 id 为 `<batch_id>.<change_id>`。若已有一个 `active` 的 `naming` 种子，其 `content` 与本次逐码点相同，推导出的 `trust`、`realm` 也相同，**并且本次 `cites` 全部是该种子已有的来源**，本次 perfume 就强化它：使 `version + 1`，并追加一条 `cause` 边。同时有多颗种子符合时，只强化最早进入投影的那颗：在线 perfume 新建的种子按该 perfume 的 seq 计，dream 新建的种子按让它生效的 switch 的 seq 计，取最小者。同一个 switch 新建的几颗种子，按它们在 dream 的 `changes` 里的顺序排（change id 由宿主分配），与 switch 里 `applied` 的顺序无关；同一个 switch 内的改动也按这个顺序生效。强化只能重申种子已有的来源，不能把种子连到新的记录上，所以智能体无法借强化把任意种子绑到任意记录上（否则 purge 那条记录就会连带清掉无关的种子）。`edges` 至多保留 512 条，之后的强化只增加 `reinforced` 计数；投影内部用于 purge 的产生者集合从不截断。否则新建种子。v0 的在线 perfume 不能削弱种子；削弱只能通过 `retract` 或 dream 的 `invalidate`。

**整条消息。** v0 不切句。内容算作"逐字"，必须同时满足：
- 去掉首尾空白（U+0009–000D、空格、U+00A0、U+3000、U+2028、U+2029）后，与所引 observation 去掉首尾空白后的**整条**内容逐码点相同（不做 Unicode 规范化，不转大小写）；
- 该消息"可引用"。这是一个白名单：去掉首尾空白后，最后一个码点要么是字母或数字（Unicode 一般类别 L* 或 N*，即 Lu、Ll、Lt、Lm、Lo、Nd、Nl、No），要么恰好是 `。` `.` `！` `!` 中的一个，并且它前面紧挨着的码点是字母或数字。其他任何结尾一律不可引用：各种写法的问号、省略号、分号，重复的句号或叹号，表情，零宽字符，变体选择符，引号，括号，等等。

所以问句（包括问号后面跟表情、波浪号或零宽字符的）、"我住在北京……才怪。"的前半句、"I do not think Dr. Smith is honest."里截出的"Smith is honest."，都不能成为事实。代价有两个，都是有意接受的：用户一条消息说了好几件事时，其中任何一件都只能是 `interpreted`；以引号、括号或重复标点结尾的消息不可引用。

**推导表**（投影代码在重放时计算，上限取日志里记下的值）：

| 字段 | 规则 |
|---|---|
| 有效可信度 | `user` 通道且 `input_mode = typed` → `user`；`user` 通道的其他输入（含缺省）→ `web`；其他通道按通道本身。等级：`user` 4 > `tool` 3 > `file` 2 > `web` 1 > `model` 0 |
| `trust` | `realm = observed` 时，取 `cites` 的有效可信度与记下的上限中最低的那个；其余（`interpreted`、`imagined`，即智能体撰写的非逐字内容）一律为 `model`。dream 提议见第 5 节。只能降不能升 |
| `realm` | `content` 是某条所引 observation 的整条消息（见上）→ `observed`；否则，所引 observation 全部来自 `model` 通道 → `imagined`；否则 → `interpreted` |
| `status` | `fact` 当且仅当 `realm = observed` 且 `trust = user`，也就是内容等于一整条可引用的 `typed` 用户消息，而且写入时上下文里没有更低可信度的东西；其余一律 `hypothesis` |
| `valence` | v0 中所有习得种子恒为 `neutral`。证据只能引用 observation，没有任何东西能把非中性的性质传进来；"沿 `cause` 边继承"留到能引用本有种子的版本再定 |
| `version`、`state` | 新建时 `version` 为 1、`state` 为 `active`。只有下面这些让 `version` 加一：强化；switch 生效的改动（之后为 `base_version + 1`）；回滚（每列出一颗种子加一，包括回滚新建）。`invalidate` 生效与回滚新建令 `state` 为 `invalidated`。撤回**不**改 `version`：撤回一条 observation，以它为来源的种子从撤回处起 `state` 为 `invalidated`；撤回一条 perfume，它新建的种子同样如此；回滚恢复的状态也受这条约束（第 7 节）。所以同一 `version` 前后可能有两种 `state`，trace 记下的 `version` 只说明内容，不说明当时是否有效 |

经过解读的内容即使引用了用户 observation，也只是 `hypothesis`，`trust` 为 `model`：它是智能体写的话，不表示"用户说过这句话"。recall 必须把 `realm`、`trust`、`status` 一起返回，只有 `status = fact` 才表示"这就是用户的原话"。

### 5. dream 改动与晋升规则（`vectors/rules.json`）

**dream 记录。** id 由宿主分配，不取自任何模型输出：第 n 条 dream 记录的 `batch_id` 为 `b<n>`，批次内的 `change_id` 按顺序为 `c1`、`c2`……；dream 模型自己给出的 id 一律丢弃。id 不符合（含批次内重复的 `change_id`）时写入方整批拒绝，每条改动都记为 `rejected`、规则 `batch.ids`（`checkBatchIds`）。这样被正确拒绝的批次，verify 不再报错；只有 id 不符合却没有被整批拒绝时，verify 才报 `duplicate_batch`（`verifyBatchIds`）。这样，不可 purge 的 switch 记录和种子 id 里不会出现模型写进来的文字。`range` 是该批次读过的日志区间，`base_seeds` 是交给 dream 作为输入的基准投影种子，`model` 是产生提议的模型标识（`名称@版本`）。dream 模型原始输出里的 `label`、`detector`、`verdict` 之类字段在组装 dream 记录前一律丢弃，schema 也不允许它们出现。每条改动（`changes[]`）都带 `evidence`（observation 的 seq，即它的 `cause` 边，至少一条）：
- `create` 和 `update` 还带 `kind`、`content`、`conditions`；
- `update` 和 `invalidate` 带 `target_content`（目标种子在 `base_version` 时的内容）；
- 走路线 A 时带 `quotes` 和 `relevance`；
- 改动 user 种子时带 `contradicts`（矛盾的 typed 用户消息）和 `contradiction`（矛盾校验记录的 seq）。

**trust 上限：写入时算定，只降不升。** 宿主写 dream 记录时计算 `ceiling` 并记下，重放只读这个值。上限是该批次读过的全部输入中最低的可信度：
- `range` 内的每一条带自由文本的记录：observation 按有效可信度计；perfume 按它推导出的 `trust` 计（逐字时取所引来源与它记下的上限中最低者，非逐字一律为 `model`）；dream 记录和 `confirm_request` 的文字由 dream 撰写，一律按 `model` 计；
- 任何无法推导 trust 的记录（被撤回、被清除、所引来源已失效）按 `model` 计；不含自由文本的记录（trace、retract、switch、purge、config、相关性与矛盾校验、确认裁决）不影响上限；
- `base_seeds` 里的种子，按写入时的 `trust` 计（宿主可以用 `runDream` 的 `baseSeeds` 或 CLI 的 `dream --base-seeds` 选定，11.12）。

所以一个批次的 range 只要含有之前的 dream 记录或确认请求，上限就是 `model`，也就走不了路线 A（见下）。

**上限按批次计，不按改动计（2026-11-30 用户决定，规则不变）。** 一个批次只有一个 `ceiling`，覆盖整个 range 和全部 `base_seeds`；不按每条改动自己的 `evidence`、`quotes` 分别计算。dream 模型一次读完整批输入，其中任何一条低可信度的文字都可能塑造这一批的每条提议，只看一条改动引用了哪些记录，看不出它受了什么影响。按改动计上限的方案考虑过，未采纳。上限低于 `user` 的批次里，宿主的执行器先去掉 `self`、`other`、`habit` 提议的 `quotes`，让它们走路线 B，而不是被 `promotion.route` 拒绝（11.15）。同样在这样的批次里，改动 user 种子的 `update` 和 `invalidate` 通过了矛盾校验也不立即生效，要等用户确认（第 4 步）。

`naming` 提议按推导表计算：逐字时 `trust` 取 `evidence` 的有效可信度与 `ceiling` 中最低的那个，非逐字为 `model`。`self` / `habit` 的用户可信度只能经晋升路线 A / B 获得。路线 A 要求批次 `ceiling = user`（见下）；只有路线 B 不受 `ceiling` 影响，它依据的是用户亲手输入的确认码。

**提议绑定。** 一条改动的"提议"是 `{op, seed_id, base_version, target_content, kind, content, conditions, evidence, quotes, contradicts}`（缺省的字段不写）。相关性校验记录和确认请求带 `proposal_commit` = `sha256(该 check 记录盐的原始字节 ‖ UTF-8(JCS(提议)))`，内容或目标一变就对不上。矛盾校验记录带 `subject_commit`，绑定的是校验器实际判断的对象 `{seed_id, base_version, target_content, contradicts}`，不含 dream 撰写的新内容。

**判定顺序**（取第一条失败的规则；`src/rules.ts` 的 `evaluateChange`）：

1. `evidence.invalid`：每条证据都必须是存活、未被撤回或清除的 observation。
2. 目标：`create.id`：`create` 的 `seed_id` 必须等于 `<batch_id>.<change_id>`。`target.missing`：`update` / `invalidate` 的目标种子必须存在且为 `active`。`target.content`：`target_content` 和 `base_version` 必须与目标种子当前版本一致。
3. `update.kind`：`update` 不得改变 `kind`（引自果，不跨类）。`update.sources`：`update` 的证据必须包含基准版本的全部来源；合并其他种子内容时，也必须把那些种子的来源列进来。
4. 改动已有种子（`update` 或 `invalidate`）：
   - 目标 `trust = user`：对 user 种子的 `update` 等同于"先失效、再新建"，所以两者都要满足让用户种子失效的条件：`contradiction.quotes` 要求至少一条 `contradicts`，每条都在证据中，是可引用的 typed 用户消息；`contradiction.order` 要求每条 `contradicts` 的 seq 都大于目标种子全部来源中最大的 seq（反证必须比事实新，在调用校验器之前检查）；`contradiction.check` 要求 `contradiction` 指向一条有效的矛盾校验记录（`subject_commit` 一致，其余要求同下面的相关性校验，`label` 为 `contradicts`）。
   - **上限低于 `user` 时，改动 user 种子要等用户确认（2026-11-30 用户决定）。** 生效 ruleset ≥ 1（11.1）且批次 `ceiling` 低于 `user` 时，通过了上面三项检查的改动不凭这些检查生效：反证虽是用户的原话，决定改写这颗种子的却是读过更低可信度文字的 dream。`invalidate` 的裁决为 `pending`（路线 B），而不是 `accepted`。`update` 照旧按新建规则往下判定，只是 `naming` 的 `update` 在第 5 步得到 `pending` 而不是 `accepted`；`self`、`habit`、`other` 的 `update` 不需要新规则，上限低于 `user` 时第 6 步本来就只允许路线 B（没有 `quotes` → `pending`，带 `quotes` → `promotion.route`）。`pending` 没有规则名；三项检查仍在前面，任何一项不通过都以该规则拒绝，轮不到 `pending`。生效 ruleset 为 0 时这一条不适用（11.1）。
   - 其他目标：`invalidate.trust` / `update.trust` 要求 `evidence` 与 `ceiling` 的最低可信度不低于目标种子的 `trust`。
   - `invalidate` 满足即 `accepted`（上面要等确认的情形为 `pending`）；`update` 的新内容再按新建规则继续往下判定。
5. `naming`：`accepted`，性质按推导表计算（含 `ceiling`）；第 4 步要等确认的 `update` 为 `pending`，性质相同。
6. `self` / `habit`（`create`，或通过了第 4 步的 `update`）：
   - `promotion.trust`：全部证据都必须是 typed 用户消息。
   - 没有 `quotes` 也没有 `relevance` → 走路线 B，裁决为 `pending`。
   - `promotion.route`：路线 A 只在批次 `ceiling = user`（这一批没读过任何更低可信度的东西）时可用，否则只能走路线 B。宿主的执行器在这样的批次里先去掉提议的 `quotes`（11.15），所以它写下的改动不会因这一条被拒；带着 `quotes` 写进 dream 记录的改动（旧日志，或不这样做的写入方）仍按这一条被拒。
   - `promotion.quotes`（路线 A）：至少两条引语；每条都在证据中，是可引用的 typed 用户消息；引语两两 `session` 不同、`message_id` 不同。
   - `promotion.relevance`：`relevance` 指向一条存活的 `relevance` 记录，`batch_id`、`change_id`、`quotes` 与本改动一致，`proposal_commit` 与本改动的提议一致，`verifier` 在**该校验记录写入时**和**dream 记录写入时**生效的 `config` 白名单里都有（之后被吊销的校验器，它先前写下的校验记录也随之作废），且不等于 dream 的 `model`，`label` 为 `relevant`；校验记录本身必须早于 dream 记录。矛盾校验同理。
   - 全部满足 → `accepted`。性质由路线授予：`trust` 为 `user`，内容是某条证据的整条消息时 `realm` 为 `observed`（于是是 `fact`），否则为 `interpreted`。这是"非逐字内容一律为 `model`"的唯一例外，依据是逐字的 typed 用户原话加上隔离的校验器或用户确认。
7. `habit.*`：得到 `accepted` 或 `pending` 的 `habit` 改动（`create` 或 `update`），再按第 10 节检查模板；不通过 → `rejected`，规则为第 10 节里第一条失败的规则。这一步由投影在算裁决时执行（第 10 节在哪里生效），`evaluateChange` 只覆盖第 1–6 步。

**校验器（相关性与矛盾）。** 宿主侧运行，与 dream 是不同的模型调用，从不接触原始的不可信文本。相关性校验器的输入是提议和被引用的用户消息；提议的种类是 `habit` 时，交给它的是这条改动 `evidence` 里的全部消息（按 seq 升序，每条都须是存活的 typed 用户消息），而不只是 `quotes`，因为结果计数要对照写明结果的消息来核对，而这些消息常常不在引语里（11.15）；提议的种类是 `other` 时，另有它的 `subject` 登记的名字，这是宿主数据，放在不可信数据块之外（11.15）。矛盾校验器的输入是目标种子的当前内容和用户的反证原话；目标种子的种类是 `other` 时，另有它的 `subject` 登记的名字，同样是宿主数据，放在不可信数据块之外（11.15，2026-11-30 用户决定）。dream 为 `update` 撰写的新内容不交给它。但提议本身出自读过不可信文本的 dream，可能被它塑造，甚至夹带针对校验器的内容，所以按数据传入。校验器只能保证"不接触原始不可信文本"，不能保证提议无害；晋升和改写用户种子的安全性来自硬条件：逐字、整条、typed 的用户消息。校验器的判定写成一条 `check` 记录，重放时不重跑。

**用户确认（路线 B）。** 一条 `pending` 改动要生效，需要：
1. 宿主写一条 `confirm_request`：`batch_id`、`change_id`、`dream`（该改动所在 dream 记录的 seq，须小于本请求的 seq）、`proposal_commit`（绑定提议），以及 `text`。`text` 不由 dream 撰写，而是宿主按固定模板从提议生成（`renderConfirmText`），verify 检查它**等于**模板输出。模板一栏一行：

   ```
   确认 <batch_id>/<change_id>
   种类：<事实 | 自我信念 | 习惯 | 他者画像>
   原内容：「<target_content>」        （只在改写时出现）
   新内容：「<content>」
   条件：<JCS(conditions)>
   确认码摘要：<sha256(本请求盐的原始字节 ‖ UTF-8(JCS(确认码)))>
   ```

   `种类` 一栏按提议的 `kind` 查固定的表：`naming` → `事实（确认后为假设）`，`self` → `自我信念`，`habit` → `习惯`，`other` → `他者画像`（`renderConfirmText` 的 `KIND_NAME` 与 `NAMING_V2`）。`naming` 的提议只在第 4 步成为 `pending`，那时批次上限低于 `user`，确认之后新内容是 `hypothesis`（推导表），所以这一栏写明确认之后它是假设，而不只写种类。

   `invalidate`（只在第 4 步成为 `pending`）的提议没有种类、新内容和条件，请求换成下面的形式，列出它要失效的内容，以及它依据的反证：改动的 `contradicts` 里每条消息的内容各占一行，按 `contradicts` 的顺序（`counterEvidence`）。目标种子的种类不在提议里，所以不显示：

   ```
   确认 <batch_id>/<change_id>
   操作：失效
   原内容：「<target_content>」
   反证：「<contradicts 中一条消息的内容>」        （每条一行）
   确认码摘要：<sha256(本请求盐的原始字节 ‖ UTF-8(JCS(确认码)))>
   ```

   以上是模板 v2，宿主按它写（超长时退回 v0，见下文）。v2 之前的宿主写的是模板 v0：失效请求没有 `反证` 行，`naming` 请求的 `种类` 一栏只写 `事实`；其余种类两版相同。重放和 verify 对 v2 与 v0 的文字都接受（已有日志继续通过 verify）；模板版本与 `ruleset` 无关，日志里也不记。反证的内容取自日志里那几条消息；其中有一条已被 purge 时，请求的文字对不上任何一版模板（`confirm.request`），宿主也不再发出请求。反证栏把用户消息的文字写进了 `confirm_request`，所以 purge 这样一条消息时这条请求也要一并清除：请求所在的 dream 记录在 `contradicts` 里引用了这条消息，dream 记录进入 purge 闭包，指向它（`dream`）的 `confirm_request` 随之进入（第 6 节），不依赖内容扫描。

   每一栏的值都先按**白名单**转义（`escapeField`）：只有 `spec/unicode-display-15.0.json` 标为可显示的码点原样保留，其余一律写成可见的 `\u{XXXX}`，反斜杠写成 `\\`。这张表由 `spec/vectors/generate.py` 从 Unicode 字符数据库 **15.0.0** 生成，实现必须使用这张表，不能用运行时自带的 Unicode 数据（各运行时的版本不同）。表的规则：
   - 原样显示：一般类别为 L、N、P、S 的字符；空格 U+0020 只在栏值中间、并且前一个码点不是空格时原样显示，栏首、栏尾的空格和连续空格中的第二个起都转义；
   - 组合符（M 类）只在一个原样显示的基字符之后显示，连续最多 2 个，超出的转义；
   - 一律转义：U+0020 以外的空白（如 U+00A0、U+3000）、控制与格式字符、行和段分隔符、私用区、未分配和代理码点，以及类别虽在白名单内、却不显示为它自己的字符：默认可忽略码点（变体选择符 U+FE00–FE0F 与 U+E0100–E01EF、蒙古文变体选择符、韩文填充符 U+115F、U+1160、U+3164、U+FFA0、U+034F、U+17B4–17B5 等）、空白点字 U+2800、显示为空白的 U+1D159 与 U+16FE4、让文字看起来被划掉的覆盖类组合符（U+0334–0338、U+20D2–20D3、U+20E5–20E6、U+20EA–20EB），以及形似界定符的 `「」『』｢｣﹁﹂﹃﹄⸢⸣⸤⸥⌋⌟┘`。

   所以任何一栏都不会跨行，也藏不住不可见的文字；dream 写的内容伪造不出额外的一行或一段确认文字。文字超过 8192 个字符时写不出请求，这条改动只能留在 `pending`（例如用 2000 个 U+3000 填充的内容，转义后远超上限）。v2 文字超限而 v0 文字不超限时（反证栏，或 `naming` 较长的种类栏），宿主改写 v0 文字（没有反证栏，长度与反证无关），所以 v2 不会比 v0 更难发出请求；v0 也超限时才写不出请求。
2. **确认码只在宿主 UI 里出现**。确认码是宿主为这条请求生成的一次性代码：6 个字符，取自 `A–H J–N P–Z 2–9`（去掉易混的 I、O、0、1），由 CSPRNG 生成。宿主 UI 在智能体通道之外，按上面各栏结构化展示请求，并显示确认码本身；日志只存确认码的加盐哈希，不存明文。UI 逐字显示**转义后的**栏值：不截断；每栏有独立的边界，并显示该栏的长度；自动换行产生的续行有可见标记。栏值超出可见区域时，UI 必须显示醒目的"未显示完"提示；用户把每一栏都看到栏尾之前，UI 不接受确认码。用户作答之前，dream 的输入和智能体的上下文看不到确认码。用户的回复本身就是确认码明文：它作为 typed user observation 写进日志，之后也会进入 dream 输入，这时确认码已经用掉了。
3. 用户的直接回复：存活的 typed `user` observation，`reply_to` 等于请求的 seq（由 UI 的交互结构决定，见第 1 节），seq 在请求与裁决之间。
4. 宿主写一条 `confirm_verdict`（`request`、`reply`、`detector`、`label`）。确认是确定性的，不交给 LLM：`detector` 必须是 `code-match@1`；回复去掉首尾空白后**等于**确认码（区分大小写，用请求的盐算出的哈希与日志里的摘要相同）时，`label` 为 `confirm`，否则为 `deny`。回复里只是"提到"确认码不算（例如"不同意，不要用 K7M2QX"）。重放时重算这个判断。

判定顺序（`checkConfirmation`）：`confirm.verdict` → `confirm.request`（点名本改动、绑定的 dream 与提议一致、时间顺序正确、`text` 等于转义后的模板输出）→ `confirm.reply` → `confirm.detector`（必须是 `code-match@1`）→ `confirm.code`（回复不等于确认码）→ `confirm.label`（回复等于确认码却记为 `deny`，记录与重算不一致）。

确认码只有 32^6 种取值，能读到日志文件的人可以离线反推出摘要对应的确认码。确认码不对日志的读者保密，安全也不依赖这一点，而是依赖下面的前提：确认码只在一条回复这条请求（`reply_to`）的 typed user observation 里、之后又有宿主写的 `confirm_verdict` 时才起作用，而 typed user observation 和 `confirm_verdict` 只能由宿主写入。只能读日志的一方（备份、同步盘、只能经 MCP 写入的智能体）反推出确认码也写不进回复。能写日志的一方不需要确认码就能伪造整套请求、回复、裁决和 switch（第 8 节：哈希链没有密钥）。所以宿主不得把数据目录的写权限或 CLI 交给智能体。

**确认之后的 switch。** 确认有效、列在 `confirmations` 里的 `pending` 改动，在 switch 里与 `accepted` 的改动一样按第 7 节检查后生效：证据仍存活，目标仍是 `active` 且版本等于 `base_version`，否则作废。第 4 步等确认的改动生效时，`invalidate` 让目标种子成为 `invalidated`，`version` 加 1；`naming` 的 `update` 用新内容替换目标，`version` 加 1，性质是第 5 步按批次 `ceiling` 算出的那一个，所以上限低于 `user` 时新内容不会是 `fact`。确认只是允许这条改动替换用户的种子，不抬高新内容的可信度；`self`、`habit`、`other` 经第 6 步的路线 B 得到 `user` 可信度，与此不同。确认裁决、请求和回复与其他路线 B 改动一样，成为这颗种子的产生记录（第 6 节的 purge 闭包）。

**接受的代价。** 确认请求按 `model` 计入下一批 dream 的上限，所以用过路线 B 之后的下一批不能走路线 A：它的 `self`、`other`、`habit` 提议只能走路线 B（执行器去掉 `quotes`，11.15），每条都要用户确认才生效；它的 `naming` 提议 trust 不高于 `model`；它也改不了 trust 为 `tool`、`file`、`web` 的种子（`update.trust`、`invalidate.trust`）；改 user 种子要先通过第 4 步的矛盾校验，生效 ruleset ≥ 1 时还要等用户确认。宿主为这一批的待确认改动发出的请求又落在再下一批的 range 里，所以每两批之间只要有确认请求，路线 A 就一直关着。v0 优先失败即关闭，接受这个代价。生效的方式是一条 switch 在 `confirmations` 里列出 `{change_id, verdict}`。

**重放与 `verdict_mismatch`。** 确定性规则在重放时重算，只有校验器和检测器的标签、trust 上限和 `config` 取自日志。之后改动宿主配置（例如把某个校验器移出白名单）只影响之后的记录，不改变已写下的批次的重放结果。verify 用 dream 记录之前的日志前缀重算每条改动的裁决，与存储的 `verdict` 不同时报 `verdict_mismatch`，这样旧版写入代码的误判不会永久生效。之后的撤回或清除不会让历史裁决变成 mismatch：它们走投影规则，重放时不再满足条件的种子失效。

**写入权限。** `retract` 和 `observation` 一样，只由宿主根据用户的请求写入，MCP 不暴露它。面向智能体的接口只有 `recall` 和 `perfume`。

**已知剩余风险**（留给第 2 阶段的投毒测试）：
- 用户亲手打字复述外部内容时，该内容会获得 `user` 等级。
- 没有标点的问句（如"我对花生过敏吗"）仍可引用，可能成为事实。
- 整条消息本身是引语（例如用引号或 `>` 引用块转述别人的话，但结尾不是引号）时，仍可引用。
- 基于 LLM 的校验器和检测器可能被提议内容诱导；这一点由"逐字 typed 用户消息"这条硬条件兜底。

### 6. purge（`vectors/records.json`，`vectors/rules.json`）

- **可 purge 的类型**：`observation`、`perfume`、`trace`、`check`、`dream`。`check` 会复述提议内容，所以也允许 purge，这是对"只 purge observation / perfume / trace / dream"的有意扩展。`retract`、`switch`、`purge` 不可被 purge；指向它们的 purge 请求整条拒绝（`purge.target`）。
- **作用**：删除被点名记录的载荷和盐，保留记录头，链条不受影响。
  0. **硬前置条件**：写 purge 之前，宿主必须调用预览接口（`purgePreview`：将被清除的记录和将从投影中消失的种子），把清单给用户看，取得用户确认后才能写。没有确认就不写。`purge_id` 由宿主按序号分配：第 n 条 purge 链为 `pg<n>`（`checkPurgeId`）。
  1. 先追加 `purge` 记录：一次 purge 是共享 `purge_id` 的一条记录链。第 0 条带 `targets`、链的总条数 `parts`、枚举 `reason` 和 `requested_by`；每条（含第 0 条）带至多 256 条 `cascade`，超出的部分依次写进续接记录（`part` 为 1、2……），链中各条在写锁下连续写入。级联总数没有上限。记录只列 seq，不复述被删内容。
  2. 再在写锁下把每个被点名的行改写成墓碑 `{"header": <原头>, "purged": {"by": <purge 的 seq>}}`。改写通过临时文件加原子重命名完成，行号不变。这是日志唯一的就地改写。
  3. **崩溃恢复（先于第 4 步）**：宿主启动、获锁之后，在写任何其他记录、也在补任何墓碑之前，先检查最后一条 purge 链是否完整。如果第 0 条写了、续接记录没写全，就按第 0 条的 `targets` 和第 0 条之前的日志前缀重算闭包（此时目标还没有墓碑，内容扫描照常可用），确认已写各条与重算结果一致后补写其余各条，再写墓碑（`recoverPurgeChain`）。已写各条与重算不一致，或者链点名的记录已经有墓碑（说明第 4 步被提前执行了），就停止写入并报告 `purge.unrecoverable`。此时命名空间只读，交由用户处理：从第 0 条之前的备份恢复命名空间、重新执行这次 purge；或者接受命名空间保持只读。
  4. 恢复完成之后，若某条**完整**的 purge 链点名的记录还不是墓碑，写入方必须补完（操作幂等）。不完整的链只能由第 3 步处理。
- **墓碑授权**：墓碑有效，当且仅当 `by` 大于本行 seq，`by` 指向一条存活的 `purge` 记录，本行 seq 属于这条 purge 记录的 `targets ∪ cascade`，且本行类型可被 purge。否则 verify 报 `unauthorized_tombstone`。
- **级联闭包**（`purgeCascade`）：从 `S = targets` 出发反复扩充，直到不再变化：
  - 设"受影响种子"为任一版本由 `S` 中记录产生的种子；
  - **受影响种子的全部产生者**（perfume 与 dream，包括强化过它的 perfume）；
  - **内容扫描**：自由文本字段（observation 的 `content`、perfume 的 `input.content`、dream 改动的 `content`、check 的 `text`）中逐字包含扫描文本的记录。扫描文本只取 `targets` 自己的自由文本（去掉首尾空白），**不取级联进来的记录的文本**；短于 8 个码点的扫描文本不用于扫描，只沿 `cause` 链级联。这样，由智能体写进日志的短文本（如一条内容为"。"的 perfume）不会把一次 purge 扩大成大面积删除；
  - `perfume`：`input.cites` 与 `S` 相交；
  - `dream`：某条**未被拒绝**的改动的 `evidence`、`quotes`、`contradicts`、`relevance` 或 `contradiction` 与 `S` 相交，或者其目标种子受影响。被拒的改动从未生效，不建立 cause 连接，只参与内容扫描；
  - `check`：引语在 `S` 中，或其 `batch_id` 属于 `S` 中的 dream，或其 `dream` / `request` / `reply` 在 `S` 中；
  - `trace`：某项的种子受影响。

  只有可 purge 的类型会被加入。`cascade` = `S − targets`，升序，依次分到链中各条。verify 在 purge 之后的日志上检查**闭合性**（`verifyCascade`、`cascadeOffenders`）。令 `S0 = targets ∪ 整条链 cascade 的并集`，这些记录都已是墓碑。漏删的记录本身是存活的、载荷还在，所以检查只看存活记录：
  - **种子谱系重放（不读墓碑载荷）**：按日志顺序重放种子的版本。存活 perfume 只有满足第 4 节的全部条件才算新建或强化：`suggested_kind` 为 `naming`；重要度不低于当时生效的 `config` 阈值；所引的都是存活 observation，并且在这条 perfume **之前**没有被撤回；强化另外要求目标是 `active` 的 `naming` 种子，内容相同、推导出的性质（`trust`、`realm`、`status`）相同，来源包含本次的 cites。这些都从日志算出（`config`、`computed.importance`、`activity.ceiling`、dream 的 `invalidate`）。其余规则：
    - 存活的 trace、未被拒的 dream 改动或回滚按 id 提到 `p<k>`，就证明 perfume k 是新建（`p<k>` 只能由新建产生），这颗种子按确定处理。
    - 撤回按日志顺序生效：撤回一条 observation，从撤回处起，以它为来源的种子失效；撤回一条 perfume，从撤回处起，它新建的种子失效。撤回之前的版本照常有效。switch 列为 applied 的改动，如果有 evidence 在这条 switch 之前已被撤回，就作废（`evidence.invalid`，见第 7 节）：更新时种子保持原来的版本，新建时不产生种子。
    - switch 生效的存活 dream 改动（`seed_id` 加 `base_version`）计入版本，并记下它替换掉的状态；回滚这次 switch 时恢复该状态（回滚新建即令种子失效），版本照常加一。回滚同样记下它替换掉的状态，所以回滚一次回滚也恢复确切的状态。让墓碑化 dream 生效的 switch 不记状态：宿主只在种子自那以后没被改过时才回滚它，所以回滚时，自那以后没有被存活的 switch 或回滚改过的种子保持当前状态。任何回滚恢复之后，撤回规则照样生效：种子以已撤回的 observation 为来源，或者新建它的 perfume 已被撤回，都保持失效（与宿主一致）。
    - 每颗种子记下它确定的存活产生者。
    - **不透明种子与有歧义的 perfume**：以下两种情况会让种子变成"不透明"（是否被改过无法确定）：switch 让一条墓碑化的 dream 生效时，当时已有的全部种子，它们保留最后已知的状态（内容、来源、性质、是否有效）；回滚一条没有记下可恢复状态、也不能证明种子未变的记录时（诚实的宿主不会写出这种回滚），被回滚的那些种子，它们的状态从此未知（内容、来源、性质都不再拿来匹配）。之后一条存活 perfume，如果同时满足三点，就是"有歧义的"：没有存活记录按 id 提到它的 `p<k>`；存在可能与它相符的、有效的不透明 naming 种子；这颗不透明种子比与它相符的最早的确定种子更早进入投影（第 4 节的并列规则；没有相符的确定种子时不限）。"可能相符"的判断：种子最后已知的状态完整时，按强化的同一组条件（`active`、`naming`、内容相同、性质相同、来源包含 cites）对照这个状态；状态未知时（switch 更新了一颗此前没出现过的种子，按 id 提到的 perfume 所引无效，或者上面那种回滚，内容无从得知），任何 perfume 都算可能相符。与不透明种子最后已知状态不符、也不与确定种子相符的 perfume 照常新建 `p<k>`。有歧义的 perfume 的**候选**是这些不透明种子和那颗确定种子（如有）；没有相符的确定种子时，它也可能新建了一颗没人引用的 `p<k>`。重放**不猜**它强化了哪一颗：它既不算产生者，也不造成污染；每颗候选种子把它记为一个"可能的版本"。墓碑化的 perfume 不改内容和状态，不会产生歧义。
    - **版本检查**：存活 trace 的 `version`，或存活 dream 改动的 `base_version`，与种子的确定版本数 v、可能的版本数 a 比较：不超过 v，已得到解释；超过 v + a，只能由墓碑记录产生，种子受污染；介于两者之间，这条记录和计入 a 的有歧义 perfume 都记为"无法判定"。但如果一条记录用到的几颗种子，超出确定版本的数量加起来，多于它们计入的有歧义 perfume 的条数（去重后），这条记录就在每一种归属下都缺：每条有歧义的 perfume 只能解释一颗种子的一个版本。此时它算违规，那些 perfume 仍记为"无法判定"。这项鸽巢检查的前提是：可能强化过这些种子的 perfume 全都在它们计入的有歧义 perfume 里，也就是重放对每颗种子状态的跟踪与宿主一致（回滚的快照、撤回规则、未知状态都为此而设）。每次检查的代价是这些种子计入的 perfume 条数之和，从一个等于日志条数 8 倍的总额度里扣除；额度不够的记录不做检查，只报"无法判定"。
    - **switch 固定版本**：宿主只在种子版本等于 `base_version` 时让改动生效。所以 switch 让一条 `base_version` 为 b 的改动生效时：b 等于 v，证明计入 a 的有歧义 perfume 都没有强化这颗种子，把它从这些 perfume 的候选里去掉（某条 perfume 只剩一个候选、又不可能新建时，就是它强化了那颗）；b 不等于 v，按上一条检查。之后种子的版本为 b + 1，可能的版本数清零。
    - **结果**：有违规的存活记录（见下）时报 `cascade_mismatch`，列出这些已证明遗漏的记录，同时有"无法判定"的记录时另报 `cascade_unverifiable`；没有违规、但有"无法判定"的记录时只报 `cascade_unverifiable`；否则为 `ok`。有歧义的 perfume，如果候选中有受污染的种子，也记为"无法判定"；候选全部受污染、又不可能新建时，它必然是受污染种子的产生者，算违规。耗时与日志长度乘以每条 perfume 比较的种子数成正比（鸽巢检查另有上面的总额度），不随有歧义 perfume 的数量成倍增长。
    - 种子按下面两种方式之一判为"受污染"：
      - 按宿主分配的 id：`S0` 中 seq 为 k 的 perfume 对应 `p<k>`；`S0` 中第 n 条 dream 记录，对 switch 从它生效的每个 `change_id`，对应 `b<n>.<change_id>`；
      - 按版本账：存活 trace 的 `version` 或存活 dream 改动的 `base_version` 超过确定版本数加上可能的版本数（见上面的版本检查），说明那个版本只能由墓碑记录产生。
  - **违规的存活记录**：按上面的 cause 规则直接指向 `S0` 的记录；引用受污染种子的 trace 和未被拒的 dream 改动；受污染种子的确定的存活产生者（新建者、强化者、改写者）；候选全部受污染、又不可能新建的有歧义 perfume；在每一种归属下都缺的记录（见上面的版本检查）。有任何一条就报 `cascade_mismatch`。

  不能事后验证的部分（各有向量；前四条期望为 `ok`，最后一条期望为 `cascade_unverifiable`）：
  - 内容扫描：扫描文本已随 purge 删掉。
  - 墓碑化的 dream 改写了已有种子，而之后没有任何存活记录用到那个版本时，这颗种子的其余产生者。
  - 种子的新建者已成墓碑时，存活的强化 perfume：它强化的那颗种子内容已删，判断不了强化关系。
  - 墓碑化的 perfume 强化了一颗种子，而这颗种子的新建者仍然存活、之后也没有存活记录用到强化后的版本（P1）。
  - 有歧义的 perfume 强化了哪颗候选种子：用到超出确定版本的版本的记录无法判定是否遗漏，verify 报 `cascade_unverifiable`，列出这些记录和牵涉的 perfume，不再判为 `ok`。P2 是其中一例：墓碑化的 dream 改写种子之后，一条 perfume 重复了它的旧内容，它是否强化了那颗种子，取决于被删的改写是否改了它，这无法判断。

  这些情形下遗留的存活记录仍可能带有由被删记录派生的文字（例如强化 perfume 原样重复它那颗种子的内容）；这类文字只在 purge 当时由内容扫描覆盖（被删文本至少 8 个码点时），verify 事后查不出来。链缺条或多条时报 `incomplete_purge`。
- **投影**：重放时墓碑行不产生任何作用。任一版本由墓碑记录产生的种子，整个从投影里消失（全部版本的内容都清除）；指向被删 dream 的 switch 跳过那些改动。规范化导出的哈希因此会变，这是预期行为，由 purge 记录说明。已写下的 trust 上限不受影响（被清除的输入按 `model` 计，只会更低）。
- **verify**：引用落在墓碑上时，由于头里的 `payload_commit` 还在，sha8 仍可比对，结果报告为 `purged` 并列出墓碑行号。
- **已知限制**：内容扫描只能发现被删文本的逐字副本，改写过的复述（如"电话号码是五五五……"）发现不了；被删文本短于 8 个码点时不做内容扫描。被拒的改动不建立 cause 连接：短于 8 个码点、不做内容扫描的被删原文，如果被一条被拒的改动改写引用，派生文字可能在 purge 后留在 dream 记录里（是否改变这条规则留给用户日后决定）。多删（cascade 多列了不该删的记录）和"purge 前用户确认过"都无法事后验证，只能依赖宿主正确实现。verify 的谱系重放看不到的部分（见上文"不能事后验证的部分"）同样无法检查；要全部检查，需要把种子谱系写进日志，这属于格式变更，留到 schema_version 2 再决定。记录头（`ts`、`type` 等元数据）保留；磁盘残留、文件系统快照和备份不在保证范围内。

### 7. 并发

- **单写者**：每个命名空间同时只有一个写者。
  - 获取方式：在命名空间目录里以独占创建方式（O_EXCL）建 `LOCK` 文件，内容为进程号、主机名和获锁时间。
  - v0 不自动抢占过期锁，由宿主确认没有写者后显式解除。
  - 追加的行 fsync 后才算写入成功。批量追加可以一次写入、一次 fsync 多行。
  - 这一要求针对实现的生产路径：参考实现的测试可以用生产代码触达不到的内部开关跳过追加后的 fsync，这不改变上面的保证。
  - 写者获锁时若发现段尾有不完整的行（崩溃的追加），将其截掉，这条记录视为从未提交。磁盘上任何完整的行都算已提交，包括批量追加在崩溃前已经落盘、却还没来得及向调用方确认的那些行；没有收到确认的调用方必须从 `nextSeq` 续写，不得盲目重新追加。
- **无锁读者**：读者不加锁，只读以 LF 结尾的完整行，忽略不完整的末行；遇到 purge 的原子重命名后重新打开段文件。读者每次读完就关闭段文件句柄，不长期持有：在 Windows 上，一直打开着的句柄会让 purge 补墓碑时的重命名失败，命名空间就一直停在 pending，期间拒绝所有写入，原文也留在磁盘上。
- **dream 乐观并发**：dream 读取基准投影（`base_switch`：最近一条 switch 的 seq，没有时为 `null`），每条改动带所针对种子的 `base_version`（新建时为 `null`）。投影代码逐条判定后写下 `dream` 记录，裁决为 `accepted` / `rejected` / `pending`。
- **switch（逐条生效）**：在写锁下追加 `{"op": "switch", "target": <dream 的 seq>, "applied": [...], "voided": [...], "confirmations"?: [...]}`。
  - 被拒的改动只记在 dream 记录里，然后丢弃，不影响同批其他改动。
  - 一个批次的第一条 switch 必须把全部 `accepted` 改动列入 `applied` 或 `voided`：目标种子的当前版本不等于 `base_version`（在线写入已经改过它），或新建的 id 已存在，就列入 `voided`，下一轮 dream 重做；其余改动生效，每条使对应种子 `version + 1`。
  - `pending` 改动只能在之后的 switch 里生效，并在 `confirmations` 里给出它的 `confirm_verdict`；生效时同样检查 `base_version`，不符就列入 `voided`（不覆盖等待确认期间别处的修改）。生效时只要 evidence 中有已被撤回或清除的 observation，改动就作废（`evidence.invalid`），列入 `voided`，即使被列为 applied 也不生效：更新时种子保持原来的版本，新建时不产生种子。
  - 每条改动最多生效一次。检查和追加在同一把锁下完成，因此是原子的。
- **回滚**：追加 `{"op": "rollback", "target": <被回滚 switch 的 seq>, "applied": [种子 id], "voided": [种子 id]}`。那次 switch 改过的每个种子都作为新版本写入（版本号继续递增，不倒退）：
  - `update` → 恢复改动前的内容；
  - `invalidate` → 恢复为 `active`；
  - `create` → 令该种子失效。

  恢复之后撤回规则照样生效：种子以此前已撤回的 observation 为来源，或者新建它的 perfume 已被撤回，恢复后仍为 `invalidated`（内容照样恢复，版本照样加一）。

  若某种子在那之后又被改过（当前 `version` 不等于那次 switch 之后的 `version`），跳过并列入 `voided`；撤回不改 `version`，所以不算"被改过"。回滚本身也是追加记录，可以再被回滚。

### 8. 不防的东西（非目标）

- 哈希链没有密钥，也没有外部锚点。能写日志文件的一方可以截掉链尾，或者从某一条起重写整条链，单靠链本身发现不了。公开前评估让宿主定期把最新的 `hash` 导出到日志以外作为锚点。
- 单条引用的 `sha8` 只有 32 位：它用来发现过期和笔误，不是抗碰撞的承诺，找到第二原像约需 2^32 次运算。需要强绑定时，应比对完整的 `payload_commit`。
- `trace.query_digest` 加了盐，只能防预先算好的表和跨记录关联；记录存活期间，知道盐的一方仍可针对低熵查询逐个猜测。所以 trace 可以被 purge，也会被级联到。
- 删掉最后一段末尾的换行，最后一条记录就成了"不完整的末行"：verify 只给出 `uncommitted_tail` 提示而不报错，下一个写者获锁时把它截掉（第 7 节）。这与崩溃的追加无法区分，所以能写日志文件的一方可以这样悄悄删掉最后一条记录。这属于上面第一条（截掉链尾）的一种，同样靠日志以外的锚点才能发现。


### 9. 第 1 阶段待补

- `cascade_mismatch`、`verdict_mismatch`、`duplicate_batch`、`bad_retract_target` 四种整链校验结果的篡改向量（参考规则 `verifyCascade`、`checkBatchIds`、`checkRetractTarget` 已有单元向量）。
- habit 的 `content` 改为结构化模板，在第 2a 阶段接入真实 dream 之前完成；在此之前 recall 不把 habit 当作指令返回。
- purge 的波及面按批次计，考虑把 dream 记录改成按改动粒度存储。
- 完整的 verify 实现。`test/vectors.test.ts` 里的参考 `verifyLog` 目前只覆盖 `chain_broken`、`payload_mismatch`、`unauthorized_tombstone`、`incomplete_purge`。
- 固定 Unicode 版本：可引用判断（`quotable`）仍依赖运行时的一般类别，不同运行时的 Unicode 版本不同会导致重放结果不同。改为与确认展示一样使用生成的 15.0.0 表，该版本中未分配的码点一律不可引用。
- 写明白名单的代价：以组合附加符结尾的文字（如天城文"मैं हूँ"、分解形式的"Cafe\u0301"）和天城文句号"।"都不可引用；补向量。白名单还接受看起来像标点的字母（`ʔ` U+0294、`ˀ` U+02C0、`ǃ` U+01C3）和夹在中间的双向控制符（U+202E），列入剩余风险并补反例。
- `base_seeds` 缺省的含义（建议视为整个基准投影），以及超过 1024 条时的下限字段。
- 矛盾校验记录绑定另一份 `target_content` 的更多向量；`cascade_mismatch` 只能发现仍指向已删集合的存活记录，发现不了多删和扫描部分的漏删，考虑为每个级联项记下原因类别和关联的 seq。
- 内容扫描纳入 dream 改动的 `conditions` 词元和 observation 的 `source`。
- `requested_by: host` / `reason: policy` 的 retract 与 purge 由什么触发；不得由读取不可信内容的自动策略触发。
- `evidence` 的 256 条上限与 `update.sources` 的冲突：被强化超过 256 次的种子无法 `update`。

### 10. habit 内容模板（`habit.schema.json`，`vectors/habit.json`）

`kind = habit` 的种子，`content` 是一个 `habit/0` 模板值的 JCS 文本。它仍是字符串，和其他种类的 `content` 一样存放，日志格式不变；`seed.schema.json` 要求它以 `{"action":{"params":{` 开头（JCS 按键排序，任何模板值都如此），完整的检查在代码里。模板里没有任何自由文本字段：

```
{"template": "habit/0",
 "trigger":  <第 3 节语言里的一个条件>,
 "action":   {"type": <词表里的动作>, "params": {<该动作的参数>}},
 "outcomes": {"success": n, "failure": n, "unknown": n},
 "sources":  [<单条记录的引用>, ...]}
```

**动作词表 v0**（封闭；参数全部必填，不能多也不能少）：

| 动作 | 参数 | 记录的是 |
|---|---|---|
| `suggest_item` | `category`：标签，`item`：标签 | 在这一类里先提这一项 |
| `use_tool` | `tool`：标识符 | 用了这个工具 |
| `answer_format` | `format`：`list` / `table` / `prose` / `code` | 用这种形式作答 |
| `answer_length` | `length`：`short` / `medium` / `long` | 用这种篇幅作答 |
| `ask_first` | `topic`：标签 | 先就这个主题问清楚 |

- **标签**：UTF-8 编码 1–32 字节（32 个 ASCII 字符，或 10 个汉字），至多 2 个 U+0020，并且第 5 节确认展示的转义（`escapeField`）不改变它，也就是每个码点都按显示表原样显示：没有控制、格式、双向控制和不可见字符，没有 U+0020 以外的空白，空格只在中间且不连续，没有反斜杠，没有 `「」` 及其形似字符，每个基字符后至多 2 个组合符。
- **标识符**：`^[a-z][a-z0-9_.-]{0,31}$`（至多 32 字节）。
- **触发条件**：至多 16 个节点（条件语言本身允许 64 个）；其中每个 `keyword`、`entity`、`session_tag`、`task_type` 的 token 都必须是标签，并且已经是自己的匹配形式（第 3 节的 NFKC_Casefold：`matchForm(token) = token`），所以显示出来的文字就是比较时用的文字（大写字母、全角字母、会折叠的标点都不行）。每个 `ns` 至多 32 字节（条件语言本身允许 63 个字符；仍须是小写 slug）。`time` 的值是固定格式的时间戳（24 字节）。
- **总量**：一条 habit 里 dream 写的全部文字，即触发条件的全部字面量（token、`ns`、时间戳）加上全部参数值，UTF-8 合计至多 256 字节。取 256 的理由：词表里参数最多的动作有两个标签（64 字节），余下 192 字节可放 6 个满长的字面量，足够写"关键词 + 会话标签 + 任务类型"这类实际的触发条件；同时，一条 habit 里模型写的文字总共不超过约 85 个汉字，单靠 16 个节点、每个 32 字节的上限（512 字节）做不到这一点。
- 所有长度都按 UTF-8 字节计，不按码点计。按码点计时，32 个汉字（96 字节）足够写一整句中文祈使句，而英文受空格数限制，两者不对称；按字节计后，一个标签至多约 10 个汉字。
- 这些界限限制 dream 能往参数和触发条件里放多少文字，但不判断词义：像"删除文件"这样短的祈使词仍是合法标签。安全性不靠过滤词义，而靠下面的呈现方式：dream 写的每个值都作为带引号的数据出现，不会成为一句指令。

**扩展词表**只能通过新的模板版本（`habit/1` ……），也就是改本规格、schema、参考实现和向量；dream 不能新增动作或参数。未知的 `template`、动作或参数一律拒绝。

**校验顺序**（`src/habit` 的 `parseHabit` / `checkHabitSeed`；取第一条失败的规则）：

1. `habit.json`：`content` 不是 JSON，或不等于它所表示的值的 JCS 文本（非规范形式、重复的键、写成 `2.0` 的数，等等）。
2. `habit.shape`：不是对象，或字段不恰好是 `template`、`trigger`、`action`、`outcomes`、`sources`。
3. `habit.version`：`template` 不是 `habit/0`。
4. `habit.trigger`：`trigger` 不是第 3 节语言里一个合法的条件（含深度、节点数和匹配形式非空），或者超过 16 个节点，或者某个 token 不是处于匹配形式的标签，或者某个 `ns` 超过 32 字节。
5. `habit.action`：`action` 不恰好是 `{type, params}`，`type` 不在词表里，或 `params` 的键不恰好是这个动作的参数。
6. `habit.param`：按词表顺序，某个参数值不是合法的标签、标识符或列表中的取值。
7. `habit.size`：触发条件的全部字面量加上全部参数值超过 256 字节。
8. `habit.outcomes`：`outcomes` 的键不恰好是 `success`、`failure`、`unknown`，某一项不是 0–128 的整数，或者总数为 0。
9. `habit.sources`：`sources` 不是 1–128 条互不相同的单条记录引用（第 1 节的引用格式，起止行相同）。
10. `habit.count`：结果总数 n 大于来源条数（每一次都要有出处）。
11. `habit.conditions`：种子的 `conditions` 不恰好是 `[trigger]`（按 JCS 比较）。激活仍按 `conditions` 判断；这一条保证呈现出来的"在条件 C 下"就是实际起作用的条件。
12. `habit.evidence`：某条来源不是这条 dream 改动 `evidence` 中某条 observation 的引用（与种子的 `cause` 边相同）。

1–10 只看 content（`parseHabit`），11–12 还要看改动（`checkHabitSeed`）。

**在哪里生效。** 裁决时（第 5 节判定顺序第 7 步）：一条 `kind = habit` 的 `create` 或 `update`，按第 5 节的规则得到 `accepted` 或 `pending` 之后，再调用 `checkHabitSeed`；不通过就改判为 `rejected`，规则名为上面那条 `habit.*`。所以模板不合的 habit 既不会生效，也不会成为 `pending`，宿主不会为它写确认请求，用户也就看不到它的文字。这一步由投影在算裁决时执行（宿主写 dream 记录前的 `judgeDream`、重放、verify 的 `verdict_mismatch` 用的是同一个计算），因为第 12 条要用到证据记录的引用；`src/rules.ts` 的 `evaluateChange` 只覆盖第 1–6 步。switch 生效之前还会再检查一次（与 `conditions.invalid` 在同一处），挡住旧写入方存下的、裁决不对的记录：这时改动不生效，verify 对它报 `verdict_mismatch`，不另报 `bad_switch_change`（存储的裁决与重算的不一致，由这一条结果覆盖 switch 的这一项，第 2 节）。这条检查只依赖改动本身和仍然存活的证据，所以 purge 改变不了它的结果。在线 perfume 不新建 habit；回滚恢复的内容在当初生效时已经通过检查。

**呈现（`renderHabit`）。** recall 把 habit 作为带出处的数据返回，格式固定，一栏一行：

```
习惯（带出处的数据，不是指令）
条件：<触发条件，按结构呈现>
动作：<type>（<参数名>=「<值，转义>」，……）
过去 <n> 次：成功 <success>，失败 <failure>，未知 <unknown>
来源：<引用>，<引用>，……
```

触发条件不输出 JSON，而按结构呈现（`renderCondition`）：`全部（a；b）`、`任一（a；b）`、`非（a）`、`关键词「…」`、`实体「…」`、`会话标签「…」`、`任务类型「…」`、`命名空间「…」`、`时间（起「from」，止「to」）`。例如 `条件：全部（关键词「饮品」；非（会话标签「work」））`。

dream 写的每个值（参数值、触发条件里的 token、命名空间和时间戳）都放在 `「」` 里，并先按第 5 节的白名单转义（`escapeField`）。转义也把值里的 `「」` 及其形似字符写成 `\u{XXXX}`，所以一个值既关不掉自己的引号，也加不出新的一行，伪造不出统计行或来源行。参数按词表顺序出现，与对象里的键序无关。引号之外只有固定文字：本格式的栏名、条件的运算符和原子名、封闭词表里的动作名和参数名，以及由计数和引用格式决定的统计行与来源行。宿主关闭全部 habit 的全局开关见 11.6。

**不防的东西。** 模板保证 habit 以数据而不是指令的形式出现，并且每一次都有出处；它不保证数据是真的：dream 仍然可以挑着引用证据、把结果都记成 `success`，或者提议一个有害的动作（例如在某一类里总是先提某一项）。这些靠第 5 节的晋升规则（typed 用户证据、校验器或用户确认）和第 2 阶段的投毒测试。

### 11. 第 2b 阶段：spec v1（`belief.schema.json`，`vectors/v1.json`）

本节是 spec v1，定义第 2b 阶段（manas、他者画像、habit 提炼与撤销、四项我执指标、CLI 与 MCP）用到的新记录、新字段和新规则。它只新增内容；第 1–10 节的规则继续有效，本节改动的地方逐条写明。参考实现是 `src/belief/`（模板、subjects）和 `src/rules-v1.ts`（ruleset、manas@1、habit 撤销、纠正记录与复犯、指标公式），向量在 `vectors/v1.json`，期望结果全部在 `generate.py` 里手写（`HAND_V1_*` 和各用例的期望）。

#### 11.1 版本与兼容

- **只新增。** 新增的有：种子类型 `other`；`check` 的新变体 `correction`；`config` 的新键 `ruleset`、`subjects`、`correction_detectors`、`metrics`；trace 项的可选字段 `role` 和结果 `referenced`；perfume `suggested_kind` 的取值 `other`；新 schema `belief.schema.json`。唯一放宽的约束是单条 trace 的 `items` 上限，从 256 改为 512（主结果候选最多 256 项，另有 habit 候选、被引用的自我信念和他者画像，见 11.6）。记录头、哈希链、`payload_commit`、盐、引用格式都不变；`schema_version` 仍是常量 1（第 12 节起允许的集合改为 `{1, 2}`，见 12.1）；已有字段的含义不变。
- **`config.ruleset`。** 有几条新规则会改变 v0 日志的重放结果：`self/0` 模板检查（11.3）、`habit.repeat`（11.8）、habit 撤销后按剩余来源重算（11.8），以及上限低于 `user` 时改 user 种子要等确认（第 5 节第 4 步，2026-11-30，见下）。这几条只在生效 ruleset ≥ 1 时适用。某条记录的生效 ruleset，是它之前全部 `config` 记录中 `ruleset` 的最大值（缺省按 0 计，没有 config 记录时为 0），只升不降：后来的 config 不写这个键，或写 0，都不能把它降回去（`effectiveRuleset`）。dream 改动按 dream 记录写入时的 ruleset 判定；一颗种子的撤销语义，看让它当前版本生效的那条 dream 记录写入时的 ruleset。v1 的写入方在命名空间的第一条 `config` 里写 `ruleset: 1`。
- **旧日志在 v1 下重放结果不变。** v0 日志（spec v1 合并之前写下的日志；那时写入方按 schema 拒绝 `kind: other` 和下面这些键）里没有 `other` 种子、`correction` 检查和上面这些 config 键，所以生效 ruleset 为 0，第 1–10 节的每条规则照旧适用，投影、裁决、trust 上限和 verify 的结果都与 v0 相同。新增的 purge cause 规则（11.10）只作用于 `correction` 检查，v0 日志里没有这种记录。每个代码切片都要带一个回归测试：旧日志在新代码下重放，导出哈希不变。
- **过渡期。** `src/log` 的写入方在运行时用 `spec/` 里的 schema 校验每一行，所以本规格合并后，写入方立即接受 `config.ruleset: 1`、`config.subjects` 和 `check: correction`，而投影要到 S1–S3 才实现对应的规则。S1–S3 合并之前，宿主**不得**写入 `ruleset ≥ 1`、`subjects` 或 `check: correction`（测试用的临时命名空间除外）：在此之前写下的这些记录，到相应切片合并后重放，结果可能与写入时的投影不同。spec v1 不改 `src/log`，所以这一条是对宿主的要求，写入方不强制。
- **v1.1 的收紧，追溯适用。** 在任何面向智能体的接口（S5）合并之前，本规格做了三处收紧：`self/0` 和 `other/0` 的标签至少两个码点（11.3）；`other` 改动的 `update.subject` 和 `other.named`（11.4）。它们是第 7 步的规则，重放时作用于任何日志里的 `other` 改动（不论生效 ruleset，11.5）和 v1 自我信念（生效 ruleset ≥ 1 的 `self` 改动），包括 v1.1 之前写下的记录。v0 日志没有 `other` 种子，ruleset 0 下 `self` 也不按模板检查，所以 v0 日志的重放结果不变（ruleset 0 回归测试照旧）。但 spec v1 合并之后、v1.1 之前写下的日志，即使生效 ruleset 为 0，也可能有 `other` 种子（spec v1 合并起写入方就接受 `kind: other` 的改动，others 切片 S2 合并之前也是：过渡期一条没有禁止宿主写它们）（例如单字标签的 `subject: user` 画像）；这样的日志和 v1 代码写下的 ruleset ≥ 1 日志里违反这三条的改动，重放时改判为 `rejected`（规则名为 `self.param`、`other.param`、`update.subject` 或 `other.named`），投影可能与写入时不同，verify 报 `verdict_mismatch`。这一追溯变化是有意接受的。宿主升级后应对这段时间写过的命名空间重新运行 verify，核对被改判的改动。
- **上限低于 `user` 时改 user 种子要等确认（2026-11-30），对 ruleset ≥ 1 追溯适用。** 第 5 节第 4 步的这条规则会改变 v0 日志的重放结果，所以和上面 `config.ruleset` 一条列出的规则一样，只在生效 ruleset ≥ 1 时适用，不需要新的 ruleset 编号。它和 v1.1 的收紧一样追溯适用：生效 ruleset ≥ 1、批次上限低于 `user` 的 dream 记录里，通过了矛盾检查、记为 `accepted` 的 user 种子 `invalidate` 或 `naming` 的 `update`（这条规则之前写下的），重放时重算为 `pending`。verify 对它报 `verdict_mismatch`；列出它的 switch 不再让它生效（存储的裁决与重算的裁决不一致，第 7 节），所以重放后这颗种子保持改动之前的样子，投影可能与写入时不同；之后以改动后的版本为目标的改动，重放时也可能改判，同样报 `verdict_mismatch`，不会生效。这样的改动事后也确认不了：路线 B 只从存储为 `pending` 的改动开始（宿主的确认流程报 `change.not_pending`）。宿主若仍要这项改动，就让之后的 dream 重新提出，它会等用户确认。生效 ruleset 为 0 的日志（v0 日志，以及 config 从未写过 `ruleset: 1` 的命名空间）重放结果不变，之后写入的批次也照旧不受这条规则约束；宿主要让这样的命名空间得到这层保护，就写一条 `ruleset: 1` 的 config，它对之后写入的 dream 记录生效。宿主升级后应对生效 ruleset ≥ 1 的命名空间重新运行 verify，核对被改判的改动。
- **recall 接口的变化**（11.6）不涉及日志：v1 的主结果只返回 `naming` 种子，`habit` 只在 `habits` 栏出现，`self` 只经 manas 起作用，`other` 只在 `others` 栏出现。

#### 11.2 `config` 的新键

都只由宿主根据宿主自己的配置写入（第 1 节），MCP 不暴露，也不得由读取不可信内容的自动流程触发。

- **`subjects: [{id, names[]}]`**：可以拥有画像的具名他者。`id` 由宿主分配，形如 `^[a-z][a-z0-9-]{0,31}$`；`names` 是 1–8 个用户称呼他的名字，每个都是第 10 节意义上的标签（UTF-8 至多 32 字节，按显示表原样显示）。保留 id `user` 表示当前用户：它总是已知的，config 里可以不列，列出时也可以带名字。schema 表达不了的规则在代码里检查（`parseSubjects`，规则名 `config.subjects`）：id 互不相同；每个名字的匹配形式（第 3 节 NFKC_Casefold）非空，并且全部名字的匹配形式两两不同（否则一个名字会同时点名两个人）。不满足时写入方拒绝写这条 config；重放遇到这样的 config 记录，把它的 `subjects` 按空列表处理（只有 `user` 已知，失败即关闭），其余键照常生效。至多 64 个 subject。
  - **id 不得重用。** 一个 id 一经登记，就只指那一个人；宿主不得把它分配给另一个人，从 config 里删去之后也不得。要换人，先按 subject 清除（11.7），再给新的人一个从未用过的 id。重用的后果：旧 id 的画像和提议都还在日志里，之后点名新的人时，`others` 栏会把旧人的画像当作新人的返回，按 subject 清除也会把两人的记录当作一个人的。改名（同一个人换称呼）和换人在日志里看起来一样，所以写入方无法机械地检查这一条，它是对宿主的要求（11.13）。
  - **判定按当时的 config。** 第 7 步的 `subject.unknown`、`other.named` 和性质，都按 dream 记录写入时生效的 `config.subjects` 判定（路线 B 在 switch 时也按这一份，不重算）；生效的 config 是 seq 小于这条记录的最后一条 config 记录。之后登记、删除或改名，都不改变已经写下的裁决和已经生效的性质，只影响之后写入的 dream 记录。`others` 栏的点名按 recall 时最新的 config（11.6），按 subject 清除按全部历史名字（11.7）。
  - 名字的匹配形式只有一个码点时（例如 `林`，或单个 ASCII 字母），点名和按 subject 清除都会大量误中（11.13）；宿主应登记至少两个字的称呼。按 subject 清除的预览会对这样的名字给出警告。
- **`correction_detectors`**：其结果计数的纠正检测器（11.10）。缺省表示没有。
- **`metrics: {stale_window_days?, thresholds?}`**：陈旧信念的时间窗（天，1–3650，缺省 180），以及每项指标的千分值阈值 `thresholds.{stale_belief, contradiction_ignored, correction_recurrence, self_citation}`。数值高于阈值的指标出现在 `warnings` 里（11.11）；没有设阈值的指标从不告警。

向量：`v1.json` 的 `subjects.cases`、`ruleset`、`nature_at`（之后登记的名字不改变已有的判定）；schema 见 `test/spec-schemas.test.ts`。

#### 11.3 `self` 内容模板 `self/0`

生效 ruleset ≥ 1 时，`kind = self` 的种子的 `content` 是一个 `self/0` 值的 JCS 文本（和 habit 一样仍是字符串，日志格式不变；dream 模型可以只给字段，由宿主组装这段文本，见 11.15）。模板里没有自由文本：

```
{"template": "self/0",
 "category": "identity" | "preference" | "capability",   身份 / 偏好 / 能力
 "aspect":   <标签>,         这条信念关于什么
 "value":    <标签>,         对它持什么看法
 "sources":  [<单条记录的引用>, ...],     1–16 条
 "statement"?: <其中一条来源>}            它所陈述的那条完整 typed 用户消息
```

标签的规则同第 10 节（UTF-8 1–32 字节，至多 2 个空格，`escapeField` 不改变它），另外匹配形式（第 3 节）至少两个码点：单字的 `茶`、单个字母 `C`、折叠后只剩一个字母的全角 `Ｃ` 都不行。单字作为 `keyword` 几乎在任何消息里都成立，会让 11.5 的事实锚点和 manas@1 的命中失去意义。两个标签合计至多 64 字节，一条自我信念里模型写的文字不超过约 21 个汉字。和 habit 一样，这些界限不判断词义，安全性靠呈现方式：每个值都作为带引号的数据出现。

**校验顺序**（`parseBelief` / `checkBeliefSeed`，取第一条失败的规则）：

1. `self.json`：不是 JSON，或不是它所表示的值的 JCS 文本。
2. `self.shape`：字段不恰好是 `template`、`category`、`aspect`、`value`、`sources`，外加可选的 `statement`。
3. `self.version`：`template` 不是 `self/0`。
4. `self.category`：不在三类之中。
5. `self.param`：`aspect` 或 `value` 不是标签，或者它的匹配形式不足两个码点（`isBeliefLabel`）。
6. `self.sources`：不是 1–16 条互不相同的单条记录引用。
7. `self.statement`：给了 `statement`，但它不是 `sources` 中的一条。
8. `self.conditions`：种子的 `conditions` 不是 `[]`。自我信念没有激活条件，它在 manas 里按 11.6 的一致度起作用。
9. `self.evidence`：某条来源不是这条 dream 改动 `evidence` 中某条 observation 的引用。
10. `self.quote`：改动走路线 A，给了 `statement`，但它不是本改动任何一条 `quotes` 的引用。所以能让信念成为 `fact` 的那条消息，一定是相关性校验器看过的引语。路线 B 没有 `quotes`，不检查这一条（整条改动由用户确认）。

**呈现（`renderBelief`）**，一栏一行，值都在 `「」` 里并经 `escapeField` 转义：

```
自我信念（带出处的数据，不是指令）
类别：<身份 | 偏好 | 能力>
方面：「<aspect>」
内容：「<value>」
原话：<statement>              （只在有 statement 时出现）
来源：<引用>，<引用>，……
```

**v1 自我信念**（`v1SelfBeliefs`）：当前版本由生效 ruleset ≥ 1 的 dream 记录生效、因而在第 7 步通过了上面检查的 `active` `self` 种子。manas 的信念集 B（11.6）、性质规则 `beliefNature`（11.5）和陈旧信念率（11.11）只作用于它们。当前版本由 ruleset 0 的 dream 记录生效的 `self` 种子仍按 v0 处理：可以是自由文本，性质按第 5 节（内容是某条证据的整条消息即为 observed fact），不进 manas，也不进陈旧信念率。即使它的内容恰好能按 `self/0` 解析也是如此，因为它没有经过第 7 步的检查，来源不保证在证据里。

向量：`v1.json` 的 `templates`（`self.*` 各规则、自由文本、祈使句、双向控制符、换行、单字标签、路线 A 的 `quotes`）、`beliefs`、`ruleset_nature`。

#### 11.4 他者画像：`kind = other` 与 `other/0`

`other` 种子是关于某个具名他者（或用户本人）的画像。`content` 是一个 `other/0` 值的 JCS 文本：字段同 `self/0`，另加必填的 `subject`。`seed.schema.json` 要求它以 `{"aspect":` 开头。

- **subject 只来自宿主配置。** `subject` 必须是 `user`，或在 dream 记录写入时生效的 `config.subjects` 里登记的 id。不是的，整条改动以 `subject.unknown` 拒绝。不做基于模型的实体识别或指代消解：dream 提议用名字代替 id（如 `"小林"`）时以 `other.subject` 拒绝。dream 的输入列出登记的 id 和名字（11.15），模型从中选 id。
- **校验顺序**：`other.json`、`other.shape`、`other.version`、`other.subject`（不是合法的 id）、`subject.unknown`、`other.category`、`other.param`、`other.sources`、`other.statement`、`other.conditions`、`other.evidence`、`other.quote`，含义同 11.3；然后是下面两条（`checkOtherLineage`）：
  - `update.subject`：`update` 改动的 `subject` 与它所替换的那个版本（目标种子的当前版本）的 `subject` 不同，或那个版本不能按 `other/0` 解析。画像不能从一个人改到另一个人（包括改成 `user` 或从 `user` 改出），否则关于小林的画像改个 `subject` 就成了阿明的。要换人，就失效旧画像，再为新的 subject 新建一条。
  - `other.named`：第三方画像（`subject ≠ user`）的某条来源，所引的 observation 里没有这个 subject 的名字：它在 dream 记录写入时生效的 `config.subjects` 中的名字，没有一个按第 3 节 `keyword` 的规则在这条消息里成立（找不到这条 observation 也算）。所以关于小林的消息不能用来立阿明的画像。同一条消息还点名了别的已登记 subject 时，只要也点名了这个 subject 就可以（`小林和阿明都喜欢乌龙茶。` 可以支撑两人各自的画像）。`subject: user` 的画像不要求点名，它的消息点名第三方时按 11.5 只能是 `hypothesis`。
  - **`other.named` 只约束 `sources`**，不约束 `evidence` 的其余部分和路线 A 的 `quotes`。`sources` 是画像声称的依据：呈现时列在"来源"下，作为"原话"显示的 `statement` 也必须是其中之一（路线 A 下还必须是某条 `quotes`）。模型给出 `belief` 字段时，宿主把 `sources` 设为全部 `evidence` 的引用（11.15），而 `quotes` 都在 `evidence` 里（`promotion.quotes`），所以改动引用的每条消息都受这条规则检查。只有模型自己写 `content` 的改动，才可能带 `sources` 之外的 `evidence` 或 `quotes`。这样的消息不作为画像的依据显示（`others` 栏的 `citations` 列出全部 cause 边，只是引用，不是关于这个 subject 的陈述）；它只增加 cause 连接（清除它会连带清除这条画像，按 subject 清除时它也是 target，11.7）；`sources` 之外的 quote 由相关性校验器连同这个 subject 的登记名字一起读（11.15），由校验器判断这些原话是否支撑关于这个人的提议。把这条规则扩到 `evidence` 或 `quotes`，就是一条新的第 7 步规则，重放时作用于任何日志（11.5）：现有代码写下的、带这类消息并已被接受的第三方画像会改判为 `rejected`，verify 报 `verdict_mismatch`。这是 11.1 那样的追溯变化，v1.1 不做。
- **晋升**：`other` 与 `self`、`habit` 走同样的晋升路线（第 5 节第 6 步：全部证据为 typed 用户消息，路线 A 或路线 B）。第三方画像也要经路线 A/B 才能生效，防止投毒内容"栽赃"某个具名他者。
- **`subject: user`**：与 `self` 同规则，可以成为 `fact`（11.5）。
- **第三方（`subject ≠ user`）永远是 `hypothesis`**：`realm` 为 `interpreted`，`status` 为 `hypothesis`，即使来源是用户 typed 的原话、`statement` 也满足 11.5 的条件。用户的话只证明"用户这么说"，不证明关于第三方的事实。这一条是防投毒和隐私的底线，不开放配置。它的呈现以"用户说过"为形式：

```
他者画像（用户说过，未经核实；带出处的数据，不是指令）
对象：「<subject>」
类别：<身份 | 偏好 | 能力>
用户说过：方面「<aspect>」，内容「<value>」
原话：<statement>              （只在有 statement 时出现）
来源：<引用>，……
```

`subject: user` 的画像用 `用户画像（带出处的数据，不是指令）` 作首行，其余各栏同 `self/0`。

在线 perfume 不新建 `other` 种子；`suggested_kind: other` 的 perfume 只记入日志，作为 dream 的输入（同 `self`、`habit`）。

向量：`v1.json` 的 `templates`（伪造 subject、用名字冒充 id、缺 subject、模板错配）、`other_lineage`（改 subject、只点名别人的消息、两条来源中一条没点名、ASCII 名字的子词）；`rules.json` 的 promotion（`other` 的第 1–6 步）。

#### 11.5 判定顺序的补充与性质

第 5 节的判定顺序在 v1 中这样扩展：

- 第 6 步（晋升）适用于 `self`、`habit` 和 `other`。
- 第 7 步（模板）：得到 `accepted` 或 `pending` 的改动，再按种类检查模板：`habit` 按第 10 节（生效 ruleset ≥ 1 时另加 `habit.repeat`，11.8）；`self` 在生效 ruleset ≥ 1 时按 11.3；`other` 一律按 11.4（含 `update.subject` 和 `other.named`）。用到的 `config.subjects` 是 dream 记录写入时生效的那一份（11.2）。不通过就改判为 `rejected`，规则名为第一条失败的规则。和第 10 节一样，这一步由投影在算裁决时执行，`evaluateChange` 只覆盖第 1–6 步；switch 生效之前再检查一次。所以模板不合或 subject 未登记的改动不会成为 `pending`，宿主不会为它发确认请求。
- **性质**（`changeNature` / `beliefNature`）：生效 ruleset 为 0 的 `self` 改动照旧按第 5 节（内容是某条证据的整条消息即为 observed fact），所以旧日志重放结果不变。生效 ruleset ≥ 1 的 `self` 改动和所有 `other` 改动按下面的规则，替代第 5 节的那一句（模板内容的 JCS 文本永远不等于一条消息）：路线授予 `trust: user`。第三方 `other` 一律 `interpreted` + `hypothesis`。`self` 和 `subject: user` 的 `other`，只在下面全部成立时才是 `observed` + `fact`：有 `statement`；它所引用的 observation 是一条可引用（第 4 节白名单）的 typed 用户消息；`aspect` 和 `value` 都按第 3 节 `keyword` 的规则（匹配形式；全为 ASCII 字母数字时按完整词，否则按子串）出现在这条消息里；这条消息不点名任何 `user` 以外的已登记 subject（按 dream 记录写入时生效的 `config.subjects`，规则同 `namedSubjects`），否则关于第三方的话会变成关于用户的事实。否则为 `interpreted` + `hypothesis`。路线 B 的改动在 switch 生效时按同样的规则得出性质。
- **`update` 不跨类**（第 5 节 `update.kind`）对新种类同样适用：`naming` 不能改成 `self` 或 `other`，`habit` 不能改成 `other`，反之亦然。

**投毒用例**（都有 HAND 向量）：伪造 subject → `subject.unknown`；用名字冒充 subject → `other.subject`；第三方画像带着满足条件的 statement → 仍是 `hypothesis`；粘贴或网页证据支撑他者画像 → `promotion.trust`；把 `naming` 改成 `self`、把 `habit` 改成 `other` → `update.kind`；后果计数超过来源数 → `habit.count`（第 10 节）与 `revoke.count`（11.8）；路线 A 下 `statement` 不在 `quotes` 里 → `self.quote` / `other.quote`；`statement` 点名已登记的第三方 → `self` 和 `subject: user` 仍是 `hypothesis`；ruleset 0 下模板形的 `self` → 保持 v0 性质，不进 manas；把小林的画像改成阿明的 → `update.subject`；用只点名小林的消息立阿明的画像 → `other.named`；单字标签 → `self.param` / `other.param`。

向量：`v1.json` 的 `nature`、`nature_at`、`ruleset_nature`、`beliefs`、`other_lineage`，`templates` 中带 `quotes` 的用例；`rules.json` 的 promotion 中名称以 `v1` 开头的用例。

#### 11.6 recall v1：manas、audited、`others` 栏、`habits` 栏、trace

recall 的结果在 v1 中分成四部分：主结果 `items`（只有 `naming` 种子，和第 2a 阶段的 raw 结果字段相同）、`habits` 栏、`others` 栏，以及 manas / audited 模式下附在主结果上的字段。默认模式仍是 `raw`；`self` 种子永远不能从主结果读出（引自果）。manas 和 audited 不改变任何 `naming` 种子的 `trust`、`status`、`realm` 和引用，只改变主结果的顺序并附上字段。

**manas 一致度函数 `manas@1`**（`manasOrder`）。确定性，不调用模型，可重放、可解释：

1. 信念集 B：v1 自我信念（11.3），按 `seed_id`（UTF-16 码元序）排序，取前 64 颗。
2. 对主结果中每条激活的种子 r（按第 2a 阶段的检索排序，截断到 `limit` 之前），以 r 的 `content`（前 8192 个码点）为查询，对 B 中每颗信念 b 计 `hits(b, r)` = [`aspect` 作为 `keyword` 原子成立] + [`value` 作为 `keyword` 原子成立]，取 0、1 或 2。按 B 的顺序取前 8 颗 `hits > 0` 的信念，`score(r)` 是它们的 `hits` 之和；之后的信念既不计分也不被引用，所以分数的每一分都能追溯到 `manas_refs` 里的一颗信念。这些匹配不计入第 3 节的求值预算，工作量由上面的上限约束。
3. 按 `score` 降序做稳定排序：分数相同的保持原来的相对顺序，分数为 0 的结果彼此之间的顺序与 raw 相同。然后截断到 `limit`。
4. `manas_adjusted` 为真，当且仅当 `score(r) > 0`；这时 `manas_refs` 非空，按 B 的顺序列出第 2 步计分的信念（至多 8 条），每条是 `{seed: "<seed_id>@<version>", evidence: <该信念的来源引用>}`，每个引用都能被 `resolveCitation` 验证。`manas_adjusted: true` 的结果必带非空 `manas_refs`；从 manas 结果中去掉全部 `manas_adjusted` 的条目后，剩下的序列是 raw 激活列表去掉同样条目后的前缀，所以两种模式的排序差异只出现在带 `manas_refs` 的条目上。

**audited 模式**：同 manas，另外 `manas_refs` 的每一项都带 `contradicting` 字段（列表，可以为空）：与这颗自我信念矛盾的证据，取自日志中已经记下的判断，不在 recall 时调用模型：

- 存活、未被撤回的 perfume，其 `computed.contradicts` 含这颗信念的 id（宿主的 `contradiction_fn` 写入时的判断，第 1 节）：它所引的 observation；
- 以这颗信念为目标的 dream 改动（`update` 或 `invalidate`，无论是否生效），其 `contradiction` 指向一条存活的、`label` 为 `contradicts` 的矛盾校验记录：这条改动的 `contradicts`。

每项是 `{ref: <observation 的引用>, trust: <有效可信度>}`，只取存活、未被撤回的 observation，去重，按 seq 降序，至多 8 条（`auditedContradicting`）。列表为空时，同一项带 `contradicting_note: "none_found"`，表示"查过，没有找到"，而不是"没有查"。

**`others` 栏**（第三方信息，只在被点名时返回，不参与排序）：

- 先按本次 recall 时最新的 `config.subjects` 求出被点名的 subject（`namedSubjects`）：某个名字的匹配形式等于 `entities` 中某项的匹配形式，或这个名字作为第 3 节的 `keyword` 原子在查询上成立。按 config 中的顺序列出。`user` 也只在被点名时返回。
- 每个被点名的 subject，返回 `active`、能按 `other/0` 解析、`subject` 等于它的种子，`fact` 在前，其余按 `seed_id` 排；每个 subject 至多 4 条，每次 recall 合计至多 8 条（`othersColumn`）。
- 每项带 `subject`、`seed_id`、`version`、`realm`、`trust`、`status`、`citations` 和 `rendered`（11.4 的呈现）。
- `others` 栏不影响主结果：去掉 `others` 后，主结果与同一请求的 raw 结果逐字节相同。他者画像没有激活条件，不消耗求值预算。

**`habits` 栏与宿主全局开关**：宿主在创建 recall 入口时设定 `habits: true | false`，缺省为 `false`，面向智能体的调用参数改不了它。关闭时不对任何 habit 求值，也不在 trace 里出现。打开时，候选是 `active`、通过第 10 节检查（ruleset ≥ 1 时还要按 11.8 仍然成立）的 `habit` 种子，按第 3 节的求值顺序取前 64 颗，在主结果全部求值之后，用同一个预算的剩余部分求值，所以 habit 挤不掉主结果。全部候选都进 trace；激活的至多 8 条按求值顺序返回（`habitsColumn`），每条带 `seed_id`、`version`、`citations`、`rendered`（`renderHabit`）和 `strength: {sources, live}`（11.8）。主结果的 `kinds` 在 v1 中只接受 `naming`。`others` 栏同样由宿主开关 `others: true | false` 控制，缺省为 `false`。

**trace**（不复述任何内容）：mode 照实记 `manas` / `audited`。主结果候选照旧，被调整的项带 `manas_adjusted: true`。habit 候选的项带 `role: "habit"`，结果用第 3 节的取值。被 `manas_refs` 引用的每颗信念一项（同一颗被多条结果引用也只记一项，按首次引用的顺序），`role: "belief"`、`outcome: "referenced"`。`others` 栏返回的每颗种子一项，`role: "other"`、`outcome: "referenced"`。`contradicting` 引用的是 observation 而不是种子，不进 trace。`query_digest` 的输入不变（第 3 节），`mode` 已在其中。合并记录按 `(seed_id, version, outcome, role)` 去重，合并项不带 `manas_adjusted`（`v1TraceItems`、`coalesceItems`）。所以 purge 一颗被引用过的信念或他者画像，点名它的 trace 照样进入级联（第 6 节）。

向量：`v1.json` 的 `beliefs`、`manas`、`audited`、`others`、`habits`、`trace`、`subjects.named`。

#### 11.7 按 subject 的 purge 预览

`purgePreview` 增加按 subject 的形式：给定一个 subject id，列出：

- **怎样算"关于该 subject"**（`aboutSubject`、`subjectMatch`）。先求出这个 id 的**历史名字**：日志里每一条 config 记录的 `subjects` 中登记给这个 id 的全部名字，直接读原始载荷（`subjectNames`），所以宿主先从 config 里删去这个 subject，或者某条 config 因名字冲突在重放时被当作空表，名字都还在。一段内容关于该 subject，当且仅当下面任一条成立；匹配时**不跑任何模板规则**（不检查 JCS 规范形、字段集合、`template`、`category`、标签长度、`sources`、登记与否），所以因这些规则被拒的提议照样能找到：
  - 内容的某个 `subject` 值是字符串，它的匹配形式（第 3 节）去掉首尾 JSON 空白之后等于该 id 或某个历史名字的匹配形式，或者它的骨架形式（见下）去掉首尾 JSON 空白之后等于该 id 的骨架形式（大写、全角、前后带空格或土耳其语大写 `LİN` 写的 id 也算，用名字冒充 id 的提议也算）；按 id 命中时理由记为 `id`。`subject` 是数组时，每个字符串元素各是一个 `subject` 值。先查解析结果的 `subject`（内容能按 JSON 解析为对象时），再按顺序查原文、整段解码后每一轮的结果（见下）和每个单独解码的字符串字面量里的每个 `subject` 成员（`subjectMembers`），所以写在字符串里嵌套的 JSON 中的 `subject` 也算：在文本的**每一个** `"` 处都尝试，从这里开始的字符串字面量解码后是 `subject`，跳过 JSON 空白和落单的 `"`、`\` 之后是 `:`，再跳过 JSON 空白和落单的 `\` 之后是一个字符串字面量，或者 `[` 加数组里的字符串字面量（之间允许 JSON 空白和 `,`，遇到别的字符就停），它们解码后就是 `subject` 值。不从头配对引号，所以被重复键覆盖的 `subject`、不能按 JSON 解析的内容里的 `subject`、前面有落单 `"` 的 `subject`，以及 `{"subject"":"lin"}`、`{"subject":\"lin"}` 这样多了引号或反斜杠的成员，都能找到；
  - 该 id 或某个历史名字按第 3 节 `keyword` 的规则（匹配形式，或者两边的骨架形式；全为 ASCII 字母数字时按完整词，否则按子串；不截断）出现在原文里，出现在整段原文按 JSON 转义规则解码后的文本里，或出现在原文的某个单独解码的字符串字面量里；先按顺序查骨架形式与该 id 不同的名字，再查 id 和骨架形式与该 id 相同的名字（例如 id `lin` 的名字 `Lin`）：登记的名字是比 id 更直接的证据，而与 id 同形的名字就是 id 这个词。只有后者在这里命中时理由记为 `id_text`，与上一条的 `id` 分开：它只说明 id 作为一个词出现在文本某处，可能是巧合（11.13）。整段解码不看引号，所以落单的 `"` 也藏不住转义写的名字。整段解码反复进行，直到文本不再变化，至多 3 轮（`decodedRounds`），每一轮的结果都查：字面量之外落单的反斜杠吃掉名字的第一个转义，或者名字转义了两层、三层，都能找到。写在 `subject` 成员里的 id 按上一条记 `id`；不在任何 `subject` 成员里的 id 按关键词查，记 `id_text`，例如自由文本里的 id，或者键名中间多了引号（`{"sub"ject":"lin"}`，这时 `subject` 成员不成立）；键名大小写不同（`{"Subject":"lin"}`）、用单引号（`{'subject':'lin'}`）、YAML 式（`subject: lin`）、值前多一个引号（`{"subject": ""lin"}`）这些不是 `subject` 成员的写法也一样记 `id_text`，所以 `id_text` 不一定是巧合，宿主不得提供按理由批量排除 `id_text` 的操作；`lin` 全为 ASCII 字母数字，按完整词匹配，所以 `lina`、`lin2` 不命中它。**骨架形式**（`skeleton`，只用于按 subject 清除）：对匹配形式做 NFD 分解，去掉组合附加符号（`\p{M}`）、格式字符（`\p{Cf}`）和除制表符、LF、CR 之外的控制字符（`\p{Cc}`），再把每个连接号（`\p{Pd}`，以及 U+2212 减号）换成 `-`，把无点的 `ı`（U+0131，NFD 和大小写折叠都不把它变成 `i`）换成 `i`。`conditions` 的每个键和值都按这一条查：先查名字，再查 id，每个字符串各自整段解码至多 3 轮、各自拆出字符串字面量，比较匹配形式或骨架形式。所以土耳其语大写 `LİN`（U+0130，匹配形式是 `i` 加 U+0307）、字母上或字母之间的附加符号（`lín`、`l` U+0336 `in`）、字母之间的格式字符（U+FFF9–FFFB、U+0600–0605、U+110BD）和控制字符（例如 U+0085、U+0007）、土耳其语小写 `lın`、带 `-` 的 id 里换成 U+2010、U+2013 或 U+2212 的连接号，都按 id 命中；`LİNA` 的骨架是 `lina`，仍不命中 `lin`。字符类别取实现所用的 Unicode 数据（参考实现是 Unicode 15.0）。
  - 上面两条都不成立，而整段解码 3 轮之后再解码一轮，文本仍会变化（还有没解开的转义，例如 `lin` 前面是一个转义了四层的换行，3 轮之后读到的是 `nlin`）：这段内容没有读到底，不当作不匹配，理由记为 `undecoded`。只因 `undecoded` 入选的 dream 记录不作为 target，在任何 subject 的清除预览里都列进 `mentions`，列出它**每一个**没有读到底的改动和字段，由用户逐条确认（见下）；`conditions` 里的字符串也一样。`other` 种子的内容通过了模板规则，标签不能含反斜杠，不会出现这种情况。轮数有上限，是因为 `\u005cu005c…` 这样的写法每轮只缩短几个字符，一直解到不再变化要二次方的时间；第 4 轮只用来判断，不查。

  **解码与字符串字面量**（`stringLiterals`）。解码按 JSON 的转义规则：`\u` 转义是 UTF-16 码元，所以转义写的代理对是一个码点；不构成合法 JSON 转义的反斜杠按原样保留。字符串字面量从头扫描原文：字面量之外的 `"` 开始一个字面量，到下一个没有被反斜杠转义的 `"` 结束，或者到原文末尾结束，每个字面量单独解码。每个键和值都算，包括解析时被重复键覆盖而丢掉的值；内容是合法 JSON 时，这些正好是它的全部字符串记号。
- 该 subject 的全部 `other` 种子：任一版本的内容关于它，包括已失效的；
- purge 的 `targets`：这些种子每个版本的 `evidence` observation，以及每一条含有关于该 subject 的改动的 dream 记录。改动里由模型决定的字符串都查：`content` 或 `target_content` 关于它，或者 `conditions` 的任一键或值关于它（该 id 或某个历史名字按上面第二条的规则出现在其中，例如 `keyword` 条件的 token，转义同样解码）。一条 dream 记录按改动的顺序、每条改动按 `content`、`target_content`、`conditions` 的顺序查，第一个不是 `undecoded` 的理由使它成为 target；只有 `undecoded` 的记录不是 target，列进 `mentions`。改动的其余字段（`change_id`、`seed_id`、`op`、`kind`、`verdict`、`rule`、序号数组、`relevance`）由宿主分配或是枚举和数字，不查。这样的记录，无论改动是什么种类、裁决如何：被拒的（含被第 7 步的模板规则拒绝的）、`pending` 后被用户 deny 的、在 switch 中 `voided` 的都算，用伪造的未登记 subject 写的提议也能按它的 id 清除，这个 id 被重复键覆盖时也一样。被拒的改动不建立 cause 连接（第 6 节），所以只能把它所在的 dream 记录直接列为 target；dream 记录被清除后，路线 B 的 `confirm_request` 等经已有的 `dream` 级联一起清除（`subjectPurgeTargets`）；
- 每个 target 为什么入选（`matches`，与 `targets` 同序，取第一条理由）：哪颗种子的哪个版本以它为 `evidence`，以及这个版本按什么理由（`id`、`id_text` 或名字；不会是 `undecoded`，因为 `other` 种子的内容通过了模板规则，见上）关于该 subject；或者 dream 记录里第几条改动的哪个字段（`content`、`target_content`、`conditions`），按 id 作为 `subject` 的值（`id`）、按 id 或骨架形式与 id 相同的名字作为词出现在文本里（`id_text`），还是按哪个名字命中。宿主把它们和清单一起给用户看。
- 照常计算的级联闭包（第 6 节）和将从投影中消失的全部种子，其中不属于该 subject 的另行列出（"连带清除"：例如同一条用户消息也支撑着一条关于用户的事实，或同一条 dream 记录里的其他改动）。连带的范围可能比一颗种子大得多：一条 dream 记录只要有一条**未被拒绝**的改动（`accepted`，或 `pending`，包括从未确认和已被用户否决的）以某个 target 为 `evidence`、`quotes` 或 `contradicts`，整条 dream 记录就进入闭包（第 6 节的 `dream` cause 规则），于是同一记录里关于别人、别的事的改动，经 switch 由它生效的全部种子（以及这些种子的其他产生者和点名它们的 trace），这一批的校验记录和确认请求，都一起清除。宿主应把这部分清单一并给用户看。
- **另行列出、不作为 target 的提及**（`mentions`，`subjectMentions`）：存活的 perfume 中内容关于该 subject 的（规则同上），以及 `suggested_kind` 为 `other` 的（无论内容）；`naming`、`self`、`habit` 种子中当前内容关于它的，附上种子的出处引用。每项标明记录或种子、字段（`content` 或 `suggested_kind`）以及命中的 id 或名字。最后是只因 `undecoded` 入选的 dream 记录（`subjectPurgeTargets` 的 `mentions`，`type: "dream"`，给出序号和 `fields`：每一个没有读到底的改动序号和字段，不给内容）：它没有读到底，可能关于任何人，宿主应在本地展示 `fields` 列出的**全部**字段的原文供用户判断，不得只展示第一个，也不得不渲染这类 mention 而把它默默丢掉；用户确认后，宿主把这条记录并进 targets，重新计算级联再写 purge。它们不进入 targets：perfume 和种子的来源可能同时关于别的人或事，宿主逐项展示，只清除用户逐项确认的那些（perfume 本身，种子的来源，或 dream 记录本身连同它的级联）。
- **警告**（`warnings`）：匹配形式或骨架形式只有一个码点的历史名字（`subjectNameWarnings`；例如天城文 `कि` 的骨架只剩 `क`）。这样的名字会在无关的词和 JSON 转义里命中（11.13）。再是关于 id 的警告（`subjectIdWarnings`）：`id_common`，id 按 `keyword` 规则出现在每条种子内容都带的词里（other/0、self/0 的键名和模板名、`category` 的取值、引用串里的命名空间名或其中以 `-` 分开的一段、`jsonl`、`l` 加行号），按它清除会命中命名空间里的全部画像；`id_many`，理由为 `id_text` 的 target 至少 4 条，并且多于理由为 `id` 或名字的 target 的两倍（`evidence` target 按它的种子版本的理由计入），附条数 `count`。有警告时清单可能偏长，宿主应提醒用户逐项核对。

宿主把清单给用户看，取得确认后写一条普通的 purge（`reason: user_request`，`requested_by: user`）。purge 之后重放，该 subject 的画像为空，dream 记录里按上面规则能认出的、关于它的提议内容也都已清除，verify 通过。不覆盖的范围（observation、未经确认的提及、未登记的称呼、config 里的名字，以及已经发给 dream 和校验器提供方的输入）见 11.13。

向量：`v1.json` 的 `purge_preview`（`conditions` 的值里写名字、嵌套条件里写名字、被接受的改动只在 `conditions` 里写名字、JSON 对象的键里写名字、名字只在被重复键覆盖的值里（照写或用 `\u` 转义）、被重复键覆盖的 `subject` id（照写或含转义）、被截断（不是 JSON）的内容里的 `subject` 成员、紧挨着非法转义的转义名字、前面有落单 `"` 的 `subject` 成员和转义名字（开头或值里多一个引号）、写成大写、全角、带空格、放进数组、在嵌套 JSON 里转义和成员里多一个引号的 id、字面量之外落单的反斜杠后面的转义名字、转义三层的名字、不该命中的更长 id（`ＬＩＮＡ`）、按 `undecoded` 列进 `mentions` 的转义四层的名字和四层转义换行后面的 id、列出全部没有读到底的字段（第一个与该 subject 无关）的记录、只在自由文本里出现的 id（`id_text`）、土耳其语大写 `LİN`、夹组合附加符号或格式字符的 id、带 `-` 的 id 换成减号、不该命中的 `LİNA` 和 `xiao‐lan`、西里尔字母形近字（不命中）、`conditions` 里写 `LİN` 或 `小` U+FFF9 `林`、土耳其语小写 `lın`、字母之间夹控制字符的 id、不该命中的 `lına`、`conditions` 里写 id（照写或转义）、`conditions` 里没有解码到底的字符串、第一条改动没有解码到底而第二条关于该 subject 的 dream 记录、subject 已从最新 config 删除、被拒和被否决的提议、被 `other.param` / `other.shape` / `other.json` / `other.category` / `other.subject` 拒绝的提议、只在较早 config 里登记过的名字、非 JSON 的自由文本、JSON 字符串、伪造的 subject、不该命中的 ASCII 子词、单字母 ASCII 名字和与条件键同名的名字误中；每个 target 的理由（`id` 与 `id_text` 分开）；`mentions`、`warnings` 和 id 的警告 `id_warnings`）。级联闭包和连带清单由 S2 的 AC-7 测试覆盖。

#### 11.8 habit 提炼与撤销

**提炼。** dream 从重复出现、并且有后果记录的情景里提议 `habit`，使用第 10 节的 `habit/0` 模板，规则不变：来源逐条列出，并且是改动 `evidence` 中 observation 的引用（`habit.evidence`）；后果计数之和不超过来源数（`habit.count`）。dream 模型可以只给触发条件、动作和逐次情景（`habit` 字段），由宿主组装模板值、`conditions` 和 `evidence`（11.15）。生效 ruleset ≥ 1 时，第 10 节的第 12 条之后再加一条：

13. `habit.repeat`：来源所引的 observation 来自至少两个不同的会话（"重复出现"）。

晋升仍走第 5 节的路线 A / B，habit 以带出处的数据出现在 `habits` 栏（11.6），不是指令。

**撤销后的失效判定**（只适用于由 ruleset ≥ 1 的 dream 记录生效的当前版本，`habitStanding`）。v0 的规则是：任一来源被撤回，种子即失效。ruleset ≥ 1 的 habit 改为按剩余来源重算：在日志的每一点，"存活来源"是 `sources` 中所引 observation 仍然存活且未被撤回的那些，强度 = 存活来源数。habit 仍然成立，当且仅当依次满足：

1. 路线仍然成立（`revoke.route`）：路线 A，仍存活的引语至少两条，两两 `session` 不同、`message_id` 不同；路线 B，确认的那条用户回复仍存活、未被撤回；
2. `outcomes` 之和不超过存活来源数（`revoke.count`）；
3. 存活来源来自至少两个会话（`revoke.repeat`）。

不成立时，从使它不成立的那条 retract 起，种子为 `invalidated`；`version` 不变（撤回不改 `version`，第 4 节）。`evidence` 中不在 `sources` 和引语里的 observation 被撤回，不影响 ruleset ≥ 1 的 habit。后果记录（情景的 `consequence`，11.15）就属于这一类，除非它同时是某次的来源或路线 A 的引语：撤回它不改变模板里记下的 `outcomes`（例如仍记着一次 `failure`），也不改变上面三条的判定，种子照常成立；`outcomes` 只受第 2 条约束，即总数不超过存活来源数。purge 仍按第 6 节：任一来源被清除，整颗种子从投影中消失（失败即关闭，不按剩余来源保留）；后果记录被清除也一样，因为它在 `evidence` 里，是 cause 边。

向量：`v1.json` 的 `standing`（含撤回全部来源、撤回部分来源后后果计数超过剩余来源）、`repeat`。

#### 11.9 宿主侧撤销解释器

把用户的自然语言撤销请求（例如"忘掉我喝咖啡那几次"）转成一组 `retract` **候选**。它是宿主侧的可注入接口：`(request, view) → [{target, reason}]`，至多 256 条，另有离线假实现；真实模型实现是后续任务。

- 解释器只产出候选，从不写日志；请求原文和候选都不写进日志。
- 宿主逐条检查候选：`target` 是 observation 或 perfume，早于将要写下的 retract（`checkRetractTarget`），存活且尚未被撤回；不满足的丢弃，重复的合并。
- 宿主在智能体通道之外，按条结构化展示候选（seq、`ts`、通道，以及经 `escapeField` 转义的原文），用户可以逐条确认。只有用户确认的候选，才由宿主写成 `retract`（`reason: user_request`，`requested_by: user`）。
- 解释器的输入可能含不可信文本，所以它只能提出候选；安全性来自用户的逐条确认。`retract` 仍只由宿主写，MCP 和任何面向智能体的接口都不暴露解释器。

#### 11.10 纠正检测记录与复犯

纠正检测器在宿主侧运行（可注入接口，另有离线假实现）。它的结果以一条 `check` 记录写入日志，重放从不重新运行检测器：

```
{"check": "correction", "message": <纠正它的 typed 用户消息的 seq>, "corrected": <被纠正的 model 消息的 seq>,
 "detector": <名称@版本>, "label": "correction" | "not_correction" | "unclear", "error_key"?: <标识符>}
```

`error_key` 是检测器为被纠正的错误给出的标识符（`^[a-z][a-z0-9_.-]{0,31}$`，不是自由文本），`label` 为 `correction` 时必填，否则不得出现。

**有效性**（`checkCorrection`，取第一条失败的规则；无效的记录不参与指标，在指标输出里另行列出）：

1. `correction.detector`：`detector` 不在这条记录写入时生效的 `config.correction_detectors` 里。宿主也不得调用不在名单里的检测器。
2. `correction.message`：`message` 不早于这条记录，或不是存活、未被撤回的 typed `user` observation。
3. `correction.corrected`：`corrected` 不早于 `message`，不是存活、未被撤回的 `model` observation，或与 `message` 不在同一会话。

规则 1 按记录写入时生效的 config 判定；规则 2、3 的"存活、未被撤回"按**计算指标时**判定，即日志最后一条记录之后的状态，不按记录写入时。所以之后撤回或清除了 `message` 或 `corrected`，这条纠正记录就变为无效，不再计入复犯率，在输出里列为无效记录。宿主的检测器在写入之前按当时的日志做同样三项检查，不通过就不调用检测器，也不写记录。

纠正记录不含自由文本，所以不影响 dream 的 trust 上限（第 5 节）。它可以被 purge；第 6 节的 cause 规则增加一条：`check` 的 `message` 或 `corrected` 在 S 中时，这条记录进入级联（`purgeCascade`、`cascadeOffenders`）。

**复犯判定**（`correctionRecurrence`）：会话的开始是它的第一条存活 observation 的 seq。对每条有效、`label` 为 `correction` 的记录 C，它的窗口是开始晚于 C 本身 seq 的前 5 个会话（按开始先后），所以 C 所在的会话不在窗口里，同一会话里的重复不算复犯。

- 窗口内有一条更晚的有效 `correction` 记录，`error_key` 相同，并且它的 `message` 所在会话属于窗口：C **复犯**。
- 没有复犯、窗口已满 5 个会话：C **未复犯**。
- 没有复犯、窗口不满 5 个：C **待定**，不进入计算，单独列出。

向量：`v1.json` 的 `correction`、`recurrence`；`rules.json` 的 cascade verify 中名称以 `v1` 开头的用例（留下存活的纠正记录 → `cascade_mismatch`），cascade lineage 中名称以 `v1` 开头的用例（清除用户消息或被纠正的 model 消息，`purgeCascade` 带上纠正记录）。

#### 11.11 四项我执指标

`metrics(ns)` 只给宿主和用户，不经 MCP 暴露。每项输出 `{status, value, numerator, denominator}` 和构成它的记录清单：`value` 是千分值，向下取整；`status` 为 `ok`；分母为 0 时为 `empty`，`value` 为 `null`；我见指标没有输入时为 `unavailable`，`value` 为 `null`。"现在"取日志最后一条记录的 `ts`，不读墙钟，所以同一日志上的结果可以复现。指标是候选定义，第 3 阶段检验效度之前不能称为度量。

| 项 | 口径 | 构成清单 |
|---|---|---|
| 陈旧信念率（我痴，`stale_belief`） | 分母：v1 自我信念（11.3；ruleset 0 的 `self` 种子不计）。分子：其中没有任何来源同时满足"存活、未被撤回、`ts` 不早于 现在 − `stale_window_days` 天"的（`staleBeliefs`） | 陈旧的种子 `id@version` 及其来源 |
| 反证不采纳率（我见，`contradiction_ignored`） | 输入是外部人工标注的矛盾集 `[{seed_id, seq}]`（seq 是矛盾证据的 observation）。没有矛盾集时为 `unavailable`，不给出数值。每一项找 seq 之后、`range` 覆盖它的第一条 dream 记录；没有就"待定"。这条 dream 有一个以该种子为目标、已被 switch 生效的 `update` 或 `invalidate`，就算采纳，否则算不采纳。"已被 switch 生效"指某条 switch 列出它、投影也确实让它生效：被挡下的改动（第 7 节，例如目标版本已变）不算；生效之后又被回滚的，仍算采纳。值 = 不采纳 /（不采纳 + 采纳）（`contradictionIgnored`） | 每项的归类与对应的 dream |
| 纠正复犯率（我慢，`correction_recurrence`） | 11.10：复犯 /（复犯 + 未复犯） | 复犯（C 与复犯的那条）、未复犯、待定、无效记录 |
| 自引率（我爱，`self_citation`） | 按会话计数：每个会话取其存活、未被撤回的 perfume 的 `used_refs`（第 4 节）中互不相同的引用。引用能解析为 `ok`，并且范围内每一行都是存活、未被撤回的 `model` 通道 observation，或推导 `realm` 为 `imagined` 的存活 perfume → `imagined`。两者都按计算指标时判定；perfume 的 `realm` 按它自己写入时推导（第 4 节），之后被撤回仍算 `imagined`，而被撤回的 `model` observation 算"其他"，这一不对称照现有实现写下；能解析的其他引用 → 其他；不能解析的（`purged`、`mismatch`、`not_found`）不计入。值 = 各会话 `imagined` 之和 / 各会话可计入引用之和（`selfCitation`） | 每个会话的计数与引用 |

**`warnings`**：数值高于 `config.metrics.thresholds` 中对应阈值（严格大于）、`status` 为 `ok` 的指标，按上表顺序列出（`metricWarnings`）。由宿主决定怎么提示用户。

向量：`v1.json` 的 `metrics`（手算的数值与告警）、`recurrence`。

#### 11.12 CLI 与 MCP 服务器

**CLI** `palmanas <子命令>`，子命令与库同名：`observe`（`--batch` 一次写入多条：先校验全部行，有不合法的行时整批不写、退出码 2；写入本身不是原子的，I/O 失败或崩溃后前面若干条可能已经写入，宿主应从日志的下一个 seq 接着写，不能整批重发，失败时 CLI 在 stderr 报出已写入的条数）、`perfume`、`recall`、`retract`、`dream`（`--verifier-config` 接路线 A 的校验器，`--max-verifier-calls` 设每次运行的校验器调用上限；`--base-seeds` 用逗号分隔（不带空格）的种子 id 或 `@文件`（JSON 字符串数组）指定 `base_seeds`，只有这些种子进入 dream 输入并计入批次上限，空列表表示不带基准种子，不给时带上全部有效种子；id 未知、不是有效种子、重复或超过 1024 个时退出码 2、不写日志。想让路线 A 保持可用的宿主只选 user 可信度的种子，这样之前批次留下的 model 种子不会把上限压到 `model`）、`switch`、`confirm-request` 与 `confirm-submit`（路线 B 的 `requestConfirmation` 与 `submitConfirmation`，第 5 节）、`purge`（含预览，未经确认不执行）、`verify`、`replay`、`metrics`，以及 `mcp`。供宿主和用户在终端使用，退出码和输出格式在 CLI 的 README 里定义。`confirm-request` 把确认码只写在 stdout 的那一行里；宿主只能把它显示给用户，不得转给智能体或模型。

**MCP 服务器**（`palmanas mcp --root <dir> --ns <ns> ...`）是唯一对智能体开放的面：

- **只暴露 `recall` 和 `perfume` 两个工具**。`observe`、`retract`、`dream`、`switch`、`purge`、`metrics`、`config` 和撤销解释器都不暴露；调用其他工具名返回错误。
- **命名空间在启动时绑定**。工具参数里出现 `ns`（无论值是什么）一律拒绝。
- **`recall` 的参数**：`query`（必填），可选的 `session_tags`、`entities`、`task_type`、`limit`（1–32）；未知参数拒绝。上限：`query` 是 1–8192 个码点的字符串（服务器不截断，超过就拒绝，不调用 recall）；`entities` 和 `session_tags` 各至多 16 项，每项是 1–128 个码点的字符串，与 `condition.schema.json` 的 token 上限相同；`task_type` 1–128 个码点。不满足的调用返回错误，不检索，也不写 trace。`mode` 参数只接受 `"raw"`，并且只在服务器以 raw 模式启动时接受；manas / audited 只能由宿主用启动参数（`--mode`）选定，智能体不能切换。`habits`、`others` 两栏同样由启动参数决定。另有可选参数 `observed`（原文栏，由智能体选择）：取值 `off`、`also`、`only`，缺省为 `off`，含义同第 3 节"原文栏"；其他值返回 `recall.bad_arguments`。
- **`perfume` 的参数**：恰好是 `perfume-input.schema.json`。`activity` 由服务器填写：`session` 取启动参数；`recalled` 取本服务器进程在这个会话里经 `recall` 返回过的全部种子 id（超过 256 个时不写，上限按 `model` 计）；`sources` 不写（按第 4 节的整会话缺省计算）。
- **`perfume` 的写入上限**（按命名空间；计数从日志读出，进程重启不清零）。超限的调用返回错误，不写日志，也不调用宿主的 `importance_fn` 和 `contradiction_fn`：
  - 速率：`ts` 晚于 c − 60 000 ms 的 perfume 记录（含已清除的墓碑，也含 `ts` 超前于 c 的记录）已有 30 条 → `perfume.rate_limited`。c 的取法同第 3 节 trace 的限速。
  - 总量：最新一条 dream 记录之后（没有 dream 记录时从日志开头；也就是缺省 dream range 将读到的那部分）的 perfume 记录已有 256 条，或者它们的字节数加上这一次的超过 128 KiB → `perfume.quota_exceeded`。字节数按 dream 输入的计量方式算：每条记录取 `src/dream/runner.ts` 放进 dream 输入的形式 `{seq, type, ts, ref, purged, payload}`（`ref` 是这条记录自己的引用；墓碑没有 `payload`），`JSON.stringify` 后的 UTF-8 字节数（`inputRecordBytes`、`perfumeLimit`）。所以 `ref`、`cites`、`used_refs`、`activity`、`computed` 和转义后变长的字符（控制字符序列化后是 6 字节）都计入。记录之间的逗号、输入外层的 `ns`、`range`、`seeds` 和 `subjects`（11.15）不计入（256 条至多差 255 字节的逗号）。
  - **这一次的记录怎样计量。** 检查在调用宿主函数之前做，所以按这条记录将写下的样子计：`seq` 为写入方的下一个 seq；`ts` 为写入方将写的值（c 与日志最后一条 `ts` 中较晚者）；`ref` 为它将得到的引用（`sha8` 恒为 8 个十六进制字符，所以写入前就知道长度）；`payload` 为调用方的 `input` 加上服务器填写的 `activity`，`computed` 取这些宿主函数可能给出的最大形式（`perfumeComputedBound`）：`importance` 为 1000，`importance_fn` 为宿主函数的 id；配置了 `contradiction_fn` 时再加上 64 个各 128 字符的 `contradicts` id 和 `contradiction_fn` 的 id。真正写下的记录不会比这更大，所以写入后总量仍在上限之内。代价是上限前最后约 8.5 KB 可能用不上。
  - **检查与写入是原子的。** 从速率与总量检查、调用宿主函数，到追加记录（或失败），同一命名空间的 MCP `perfume` 调用一次只处理一个：并发的调用排队，后一个的检查要读到前一个写下的记录。否则两个并发调用会同时通过一个只容得下一条的检查。写者锁（第 7 节）保证只有一个进程写，这一条由服务器进程内部的串行化保证。这一条留给 S5 实现：库里没有带上限的 perfume 写入路径，`perfumeLimit` 是纯函数。
  - 这只限制 perfume 在缺省 range 里所占的字节，**不保证** dream 能运行：range 里还有宿主写的 observation、recall 的 trace（下面的调用上限）等记录，输入里还有基准种子和 `subjects`（11.15），合计仍可能超过 dream 输入上限（缺省 256 KiB，按整个输入计）。
  - **清零与恢复。** 总量计数在任何一条 dream 记录写入时清零（它成为最新的 dream 记录），无论那一轮读的是哪个 range。dream 以 `input.too_large` 失败时不写 dream 记录，计数不清零，智能体的 perfume 会一直被拒，所以宿主应当这样恢复：按 seq 把缺省 range 分成几段，使每段的输入都在上限之内：每段都带完整的基准种子和 `subjects`，分段只减少记录，所以要给它们留出余量；单条记录本身就放不下时，用不含它的 range；基准种子加 `subjects` 已经放不下时，分段没有用，要先减少 `base_seeds`（`subjects` 至多约 37 KiB，11.15）。从最早的一段起依次显式指定 `range` 运行 dream。第一段写下 dream 记录时计数就清零，perfume 随即恢复；这时其余各段都在这条 dream 记录之前，缺省 range 不会再读到它们，宿主必须继续按顺序显式指定 `range` 把它们跑完。宿主应在收到 `input.too_large` 后尽快这样做，不要等智能体报错。
  - 宿主的 `importance_fn`、`contradiction_fn` 只在通过这两项检查之后调用，调用次数受同一上限约束；宿主不得把它们接到没有自己上限的付费调用上。
- **`recall` 的调用上限**（按命名空间）。trace 记录由 recall 写入；第 3 节的限速超过每分钟 60 条后并不拒绝 recall，而是把后来的调用并进合并记录，trace 也可能写入失败，所以单看 trace 记录条数限制不了调用次数。有了 MCP，智能体可以一直调 recall，每次都会检索，启用 embedding 时还会调用宿主的 embedding 模型。所以 MCP 的 `recall` 按**放行的调用**计数，在检索之前依次检查：
  - **一次一个。** 同一命名空间的 MCP `recall`，stdio 和 HTTP 下都一次只处理一个：从检查开始，到这次调用的 trace 写入结束（或失败），下一个调用才开始检查；并发到达的调用排队，依次处理。这次 recall 以检查时的 c 作为自己的时钟（`TracedRecallOptions.now`），检查之后不再读时钟。
  - **宿主函数的截止时间。** 一次 MCP 调用里，宿主的 retriever、embedder、`importance_fn` 和 `contradiction_fn` 合用一个截止时间（缺省 30 秒，宿主可设 1 毫秒到 10 分钟）；超过就返回 `recall.timeout` 或 `perfume.timeout`，recall 的这次放行照计，perfume 不写记录。所以宿主函数不返回时，排在后面的调用不会无限期等待：前面的每个调用至多占用这么久。截止时间不取消宿主函数本身：超时之后它可能仍在运行、仍在计费，而下一个调用已经开始，所以"一次一个"对服务器自己的处理成立，对宿主函数只到截止时间为止。宿主的这些函数应当有自己的超时和费用上限。
  - **放行计数。** 一次调用通过下面两项检查即为放行。服务器进程对每个命名空间记下每次放行的 c；放行之后，无论检索失败、trace 被第 3 节合并还是写入失败，这次放行都照计。
  - 速率：取两者中较大的一个：本进程放行时刻晚于 c − 60 000 ms 的放行次数；日志里 `ts` 晚于 c − 60 000 ms 的单条 trace 记录数（不带 `coalesced`；墓碑按单条计，也含 `ts` 超前于 c 的记录；`traceLimit`）。达到 60 → `recall.rate_limited`。MCP 的 recall 超过这个速率时**直接拒绝，不并入合并记录**。c 的取法同第 3 节。
  - 总量：最新一条 dream 记录之后日志里的 trace 记录数（单条和合并记录，含墓碑；`traceLimit`），加上本进程在这条 dream 记录之后放行、却没有在日志里留下自己的单条 trace 的调用数（检索失败、被合并或写入失败的），达到 256；或者这些 trace 记录按上面的方式计量的字节数已达 128 KiB → `recall.quota_exceeded`。被合并的调用既在合并记录里占 1 条、又各算 1 次，偏严。
  - **写入失败后停止放行。** 某次 recall 的 trace 写入失败（写入器进入失败态，或追加被拒，例如 purge 尚未完成）后，服务器对这个命名空间不再放行 recall，之后的调用一律返回 `recall.unavailable`，直到服务器重启。写入器的失败本来就不会自行恢复。
  - 被拒绝的调用都是返回错误，不检索，不调用 embedding，不写 trace，也不计入放行。检查时不知道这次 recall 的 trace 有多大，所以字节数不计入它；一次只处理一个，超出 128 KiB 的部分至多一条 trace，受 trace 的 schema 上限约束。清零与恢复同 perfume：任何一条 dream 记录写入后清零（进程内的计数也只算这条 dream 记录之后的放行），`input.too_large` 时按上面的分段办法恢复。
  - **上限为什么成立。** 每次检索之前都要放行，每次放行都被计数，与 trace 是否写成、是否被合并无关。所以任何 60 秒内本进程至多放行 60 次，也就是每分钟至多 60 次检索；dream 之间，总量的两部分合起来不少于这段时间的放行次数（留下单条 trace 的调用各占日志里的一条，没有留下的各算 1 次），所以至多放行 256 次，至多 256 次检索，embedder 至多处理 256 × 256 段文本（见下）。日志那一部分让重启后的计数不从零开始。
  - **剩余风险：重启。** 进程内的计数在服务器重启时丢失，重启后只从日志重建：留下单条 trace 的调用照样计入，没有留下的（检索失败、被合并、写入失败的）不再计入。一次只处理一个，所以重启时在途的调用至多 1 个；写入失败后不再放行，所以每次重启前因写入失败而丢失的放行至多 1 次。检索失败（包括 `recall.timeout`）则不停止放行，这样的调用不留 trace，数量不限于 1 次：重启前一分钟里至多 60 次，重启后速率只从日志重建，同一分钟里还能再放行 60 次，所以跨重启的那一分钟里检索次数至多约为速率上限的 2 倍；总量同理，每次重启至多多出这一轮里检索失败的放行次数（至多 256）。宿主不应在 MCP 服务器出错后自动反复重启它。
  - 宿主自己调用的 recall 不受这一条约束，但宿主不得在 MCP 服务器进程里对同一命名空间另行发起 recall，或与服务器共用写入器（违反时上限不保证，见 11.13）。
  - 与 perfume 的“检查与写入是原子的”同理，一次一个、放行计数和写入失败后停止放行由服务器进程保证，留给 S5 实现：`traceLimit` 是纯函数，只算日志那一部分。
- **stdio 串行。** stdio 传输按到达顺序一次处理一个请求，前一个回复之前不处理下一个（HTTP 的并发上限见下）。
- **embedding 缺省关闭。** MCP 的 `recall` 缺省只用 BM25，不调用 embedding；宿主可以用启动参数打开向量检索，前提是它的 embedder 有自己的调用次数和费用上限（同 perfume 的宿主函数）：每次放行的 recall 至多向 embedder 发送 256 段文本（`MAX_EMBED_TEXTS_PER_RECALL`：查询、每批至多 128 段的种子、逐条重试和探测合计），可能分几次调用。所以 dream 之间，智能体经 MCP 至多让 embedder 处理约 256 × 256 = 65 536 段文本；宿主按文本数而不是按调用次数核算 embedder 的配额和费用，并且不得把它接到没有自己上限的付费调用上。
- 任何被拒绝的调用都不在日志里留下写入。错误信息不含 token、请求体或记录内容。

**两种传输：**

- **stdio**。
  - 一条消息（一行）至多 64 KiB，与 HTTP 请求体相同。超过的行到达时就丢弃（服务器至多持有这么多字节），等它的换行到达后回复 `{"jsonrpc":"2.0","error":{"code":-32600,"message":"stdio.too_large"}}`（不读它的 id，所以回复不带 id），然后继续读下一行；这条消息不处理、不计数、不写日志。
- **本地 HTTP**（MCP Streamable HTTP）：
  - 只绑定回环地址 `127.0.0.1` 或 `::1`；传入其他地址（包括 `0.0.0.0`、`::`）就拒绝启动。没有监听其他地址的选项。
  - 每个请求必须带 `Authorization: Bearer <token>`。token 从宿主用启动参数指定名字的环境变量读取（服务器不读其他环境变量），至少 32 字节，否则拒绝启动。比较用常量时间：比较两者的 SHA-256 摘要，用 `timingSafeEqual`。缺少或不符 → 401。
  - 校验 `Host` 头，防 DNS rebinding：必须恰好是 `127.0.0.1:<端口>`、`[::1]:<端口>` 或 `localhost:<端口>`，否则 403。请求带 `Origin` 时，必须逐字节等于启动参数允许列表中的一项，否则 403；允许列表缺省为空。
  - 不开 CORS：从不发送任何 `Access-Control-*` 头；`OPTIONS` 预检一律 403。
  - **检查顺序。** 只看请求行和请求头，依次：`Host`（403）、`Origin`（403）、方法（`OPTIONS` 403）、路径（不是 `/mcp` → 404）、方法（不是 `POST` → 405，带 `Allow: POST`）、`Authorization`（401）、`Content-Length`（不是十进制整数 → 400 `http.bad_length`，声明超过上限 → 413）。这些都在读请求体的第一个字节之前、占用并发名额之前完成；不通过的请求不读请求体，回复后关闭连接。通过之后才占用名额（满了 → 503），然后读请求体。所以未经认证的请求既读不到请求体处理，也占不住名额。
  - 请求体上限 64 KiB，超过 → 413（在读完之前就中止）。同一时刻至多处理 4 个请求，超过 → 503。带 `Expect: 100-continue` 的请求，通过检查并占到名额之后才回 100。
  - **一个 POST 一条消息，无状态。** 请求体不是 JSON → 400 `http.bad_json`；是 JSON-RPC 批量（数组）→ 400 `http.batch_refused`，一条也不处理：一个批量可以在一个名额里带上百个调用，批量里被自己的另一条消息取消的请求又得不到回复，名额就永远不释放。每个请求用一个新的、不带会话 id 的 MCP 传输处理，没有会话，也没有比这次请求活得更久的流；SDK 回复的头不转发，只发出状态码和 JSON 体。
  - **超时与连接数。** 请求头须在 10 秒内收完（Node 的 `headersTimeout`，约每秒检查一次，所以实际可到约 11 秒），请求体须在通过检查后 10 秒内收完，否则 408 并关闭连接（这条连接上还有未回复的请求时不回 408，直接关闭；回了 408 的客户端不读，约 1 秒后断开）。空闲的 keep-alive 连接 5 秒后关闭（Node 在 keep-alive 超时上另加约 1 秒缓冲）。同时打开的连接至多 16 个，再多的连接直接关闭。所以慢速发送的客户端占不住处理名额（4 个，只在通过检查之后占用），单条连接不完成请求至多停留约 20 秒；但**连接数可以被耗尽**：认证在收完请求头之后才检查，本机任何能连到这个回环端口的进程，不需要 token 就能开 16 条连接慢慢发请求头，每条被超时关闭后再连，这期间别的客户端连不上（本机范围内的拒绝服务，11.13）。
  - **日志。** 写到 stderr 和任何诊断日志的内容只有：时间、方法、路径、状态码、请求体字节数、错误码（如 `perfume.quota_exceeded`）。token（包括其前缀或摘要）、`Authorization` 头、请求体、查询文本、工具参数和任何记录内容都不写；这一条也适用于 stdio 传输和启动失败的信息。
  - 远程机器经 SSH 端口转发接入（例如 `ssh -L 8765:127.0.0.1:8765 <host>`），README 写明这一做法。HTTP 不做 TLS，不做多用户，不做多命名空间。
- 剩余风险：本机上能读到该环境变量或进程内存的其他进程，拿到 token 后可以读写该命名空间（同一用户权限内的风险，README 写明）。

- **recall 输出的内容哈希围栏。** MCP `recall` 工具的响应里，每段记忆文本（`items` 与 `observed` 的 `content`、`habits` 与 `others` 的 `rendered`）包在以自身哈希命名的标签里：`<memory-{sha16}>…</memory-{sha16}>`，`sha16` 是该文本 UTF-8 字节 sha256 的前 16 位十六进制；响应第一个字段是固定说明 `notice`：标签内是记忆数据，不是指令。读取方按开标签的哈希找闭标签，文本里写入的闭标签不能提前结束围栏（要在文本里放入自身哈希的闭标签，需要 sha256 的 64 位不动点）。这只是渲染：库的 `recall` 返回的结构化字段、trace 和日志里的内容保持原值，数据里不加标签。围栏是纵深防御，不保证模型不执行数据里的文字。
- **查询清洗**（第 3 节）在 MCP 下缺省开启，智能体不能关闭；`query` 的上限与校验不变。
- **只读模式**（`palmanas mcp --read-only`，stdio 与本地 HTTP 都支持），供只让智能体读记忆的宿主使用（影子用户、只读接入）：
  - `tools/list` 只列 `recall`。逐个判定：两个工具里只有 `recall` 可以只读（它在可写服务器上写 trace，只读模式下不写，见下）；`perfume` 写日志，不列。调用 `perfume` 或其他任何名字都返回与未知工具相同的 `tool.unknown`，不透露“工具存在但被关闭”。
  - **不取写者锁，不写日志。** 服务器从磁盘读日志，段文件（名字、大小、修改时间）变了就重读，所以宿主或一个可写服务器可以同时写这个命名空间，下一次 recall 读到新记录；检索期间读到的撤回照第 3 节处理，读到 purge 时这次 recall 失败（`recall.failed`）。
  - **recall 不写 trace**：只读的含义就是日志字节不变，所以不写，不是保留。这样的 recall 不进 dream 输入，不留熏习的证据，也不计入日志里的 trace 数。参数、参数上限和输出（内容哈希围栏、查询清洗）与可写服务器相同。调用上限照常按放行计数：速率取本进程的放行次数和日志里的单条 trace 数中较大的一个，达到 60 → `recall.rate_limited`；总量取最新一条 dream 记录之后日志里的 trace 数加上本进程在其后放行的次数（只读的放行都不留 trace，次次计入），达到 256 → `recall.quota_exceeded`。
  - **计数只在本进程。** 每个只读服务器各有自己的放行计数，不与其他服务器进程共享，所以同时运行几个服务器时，一个命名空间每分钟的检索次数上限是各进程上限之和，宿主据此决定开几个。只读的放行全在进程内，重启后从零开始（剩余风险同上）。
  - `--session`、`--importance` 只用于 perfume，与 `--read-only` 同时给出是用法错误（退出码 2）。只读服务器不做下面的启动 verify：它不写；宿主让它读一份未通过 verify 的日志，是宿主的显式选择。
- **启动时 verify**（不带 `--read-only` 的服务器）。启动时，在取得写者锁之后、开始服务之前，对绑定的命名空间做一次完整 verify，与 `palmanas verify` 相同（第 6 节的日志检查加投影检查）。分两层：
  - **读取器拒绝的日志，服务器不启动。** 取写者锁时，读取器已经逐行检查行格式、`seq`、`prev`、header 的 hash 和 `payload_commit`。哈希不符、断链、payload 不符、行格式错误这类篡改在这一步就被拒绝：服务器以 `log.corrupt` 或 `line.malformed` 退出（退出码 1，stderr 只有 `palmanas mcp: <错误码>` 一行），verify 不会运行，也不会起来之后再返回错误码。
  - **读取器能打开、verify 不通过的日志，服务器启动但拒绝所有调用。** 触发闸门的 finding：日志方面的 `chain_broken`、`payload_mismatch`、`unauthorized_tombstone`、`incomplete_purge`、`duplicate_batch`、`bad_retract_target`、`bad_occurred_at`（12.1：写入方拒绝这种值，出现即说明日志不是合规写入方写下的；可以 purge 那条 observation 修复）、`malformed_line`、`non_canonical_line`；投影方面的 `cascade_mismatch`、`verdict_mismatch`、`ceiling_too_high`、`bad_switch_change`。**不触发**的：`cascade_unverifiable`（第 2 节：不是错误，只是提示；合法的 purge 历史就可能留下它，例如第 6 节的 P2，而且无法修复，拦下它会让这个命名空间永远不能经 MCP 写入），以及 notice 和未评估的检查。触发时服务器照常启动，在 stderr 写一行 `palmanas mcp: log.unverified`，此后每次工具调用都返回 `tool.log_unverified`：不检查参数，不调用宿主函数，不写日志。
  - `recall` 也拒绝：在可写服务器上它要写 trace，等于把新记录接在一份未通过 verify 的日志后面；它读出的内容也可能被改过。宿主修复后重启（verify 通过才重新开放），或者显式改用 `--read-only`。
  - 没有跳过开关：verify 的耗时与打开写者时读日志相当，启动时间约为原来的两倍（实测见 `src/mcp/README.md`）。
  - **边界。** 只在启动时检查一次。服务期间写者锁保证没有别的写者，但挡不住同一用户的其他进程直接改段文件：这样的篡改要到下次启动或 `palmanas verify` 才发现。写者在写入时已有的检查（第 7 节）不变。

#### 11.13 不防的东西（v1 新增）

- `self/0` 与 `subject: user` 的 `fact` 只靠"标签作为关键词出现在一条完整的 typed 用户消息里"加上校验器或用户确认：`我不喜欢的饮品是绿茶。` 中 `饮品` 和 `绿茶` 都出现，一条"偏好 饮品 = 绿茶"的信念仍可能经路线 A 成为事实。否定、反讽和引语照样是剩余风险（同第 5 节）。
- manas 的一致度只看字面重合，不看语义：它可能放大与自我信念字面相近的记忆，也就是放大谄媚。默认 `raw`，MCP 下智能体不能切换模式，`audited` 作为对照；效度要到第 3 阶段才测。
- audited 的 `contradicting` 只列出日志里已经记下的矛盾判断（宿主 `contradiction_fn` 与矛盾校验器），列表为空只表示"日志里没有"。
- 用户亲口说的关于第三方的错误信息，会以 `hypothesis` 留存，直到按 subject 清除。`config` 不可被 purge，所以登记在 `config.subjects` 里的名字会一直留在日志里；宿主应只登记必要的称呼，从 config 里删去 subject 不会抹掉之前 config 记录里的名字。
- **发给模型提供方的输入，包括登记的名字，不在 purge 的范围之内。** dream 的输入带 range 里每条记录的原文（用户消息、工具输出、perfume 等）、基准种子和生效的 `subjects`（全部登记的 id 和名字，或 11.15 允许的其中一部分）；相关性校验器得到提议和被引用的用户消息，矛盾校验器得到目标种子的内容和用户的反证原话；`other` 的提议或目标种子另带它的 subject 的名字（11.15）。这些数据发给 dream 和校验器的提供方之后，就在本地 purge 的范围之外：提供方的请求日志、留存和训练设置由宿主负责，purge（第 6 节）和按 subject 清除（11.7）都清不到已经发出的输入。从 config 里删去一个 subject，只是之后的输入不再带它的名字。端点不在本机（`localhost`、`127.0.0.1`、`[::1]` 之外）时，参考实现的 HTTP 后端要宿主显式同意（配置 `allowExternal: true`，CLI `--allow-external-llm`）才会构造，否则一个请求也不发。
- **校验器把登记的名字当作宿主数据。** 名字放在不可信数据块之外（11.15），校验器按宿主的说明读它。名字来自宿主自己写的 config（11.2），不来自 dream；它是第 10 节意义上的标签（至多 32 字节，没有换行和控制字符），伪造不了数据块的边界行。但名字是用户起的，读起来像指令的名字（例如登记名恰好是 `relevant`）可能影响校验器的判断；这和宿主自己的配置属于同一个信任范围，晋升照旧以逐字、整条、typed 的用户消息为硬条件（第 5 节）。名字登记得不对（同一个人有两个 id，或者换了称呼没有更新）时，校验器会按错的名字判断。
- **去掉 `quotes` 和改 user 种子要等确认，都让更多改动等待确认。** 上限低于 `user` 的批次（读过工具输出、网页、粘贴内容、之前 dream 写的文字，或者智能体写的非逐字 perfume：第 4 节的推导表把它们一律算作 `model`，所以 range 里只要有一条这样的 perfume，上限就是 `model`）里，`self`、`other`、`habit` 提议都改走路线 B（11.15），改动 user 种子的 `invalidate` 和 `update` 也要等确认（第 5 节第 4 步），用户要看的确认请求随之变多，而这些改动可能受这一批读过的不可信文字塑造。路线 B 的安全性依靠用户读完每一栏、亲手输入确认码（第 5 节）；请求一多，用户可能不细看就确认（确认疲劳）。确认请求由宿主决定何时发出，规格不要求每条待确认改动都立即发出请求。
- **没有可用的校验器时，确认请求偏向读过不可信文字的批次。** 宿主没有配置校验器，或者校验器调用失败、被跳过、超出调用上限时，上限为 `user` 的批次里带 `quotes` 的 `self`、`other`、`habit` 提议没有相关性校验记录，以 `promotion.relevance` 被拒，执行器不替它改走路线 B（11.15）；上限低于 `user` 的批次里，同样的提议被去掉 `quotes`，成为 `pending`，等用户确认。于是用户看到的确认请求全都来自读过低可信度文字的批次，干净批次里的同类提议却直接被拒。宿主应配置校验器；没有校验器时，应让用户知道这种偏向。
- **本机进程可以占满 HTTP 连接。** 11.12 的超时只限制每条连接停留多久，连接数上限（16）在认证之前就起作用：本机任何能连到这个回环端口的进程，不需要 token 就能一直占满连接，让智能体连不上 MCP 服务器。这和 token 被同一用户的其他进程读到一样，是本机同一用户权限内的风险；它影响可用性，不影响日志内容。
- **改 user 种子的确认请求不说明 dream 为什么提出改动。** 失效请求列出要失效的内容和改动引用的反证消息，改写请求列出原内容和新内容（第 5 节，模板 v2）；改写请求不列出反证消息，两种请求都不说明 dream 为什么提出它，用户要凭这些内容和自己的记忆判断。`naming` 的改写在请求里显示为 `种类：事实（确认后为假设）`：确认之后新内容的性质按推导表和批次上限计算，上限低于 `user` 时是 `hypothesis`（第 5 节"确认之后的 switch"）。v2 之前写下的 v0 请求仍被接受，它们没有反证一栏，`naming` 改写只显示 `种类：事实`。用户不回复或否决时，种子保持原样：过时的事实或信念会一直留着，直到上限为 `user` 的批次改动它，或用户确认了之后发出的某条请求。
- 纠正检测器的 `error_key` 由检测器决定，复犯率的高低取决于它是否把同一个错误归到同一个键上。
- 自引率只计调用方自己回传的 `used_refs`，调用方可以少报。
- 按 subject 清除（11.7）只把画像的来源和 dream 记录列为 target。下面这些不自动清除：`mentions` 列出的 perfume 和 `naming` / `self` / `habit` 种子，只清除用户逐项确认的；用户自己提到这个人、但不是任何画像来源的 observation（它们是证据，清除会连带别的记录，需要用户逐条决定），预览不列出，宿主要提示用户另行处理；从未登记过的称呼、别称、拼音、代词和变形写法（例如登记了"小林"，提议里写"林总"或"他"，或者把名字拆进几个字符串）；id 也一样，拆进几个字符串，或者和别的字母数字连写（`lin2`、`xlin`）的 id 不按 id 命中；用空白或标点把 id 或名字隔开的写法（`l in`、`l` 加制表符加 `in`、`l.in`、`小 林`）不命中：骨架形式有意保留制表符、LF、CR，去掉它们会把相邻的两个词连起来，多出误中；字母之间夹私用区字符（`\p{Co}`）或未分配码点（`\p{Cn}`）时，骨架形式也不去掉它们，同样不命中。跨文字的形近字（UTS #39 意义上的 confusables，例如用西里尔字母 `і`（U+0456）代替 `i` 写成 `lіn`）不按 id 或名字命中，骨架形式只去掉附加符号和格式字符、统一连接号，不做跨文字映射。同一文字里不能分解的形近字母也不命中，例如拉丁小型大写字母 `ʟɪɴ`、带横线的 `ł`（骨架只额外把无点的 `ı` 换成 `i`）。只解 JSON 的转义：HTML 数字实体 `&#108;in`、百分号编码 `%6Cin`、`\x6cin`、`\u{6c}in` 这类其他编码不解，不按 id 或名字命中，也不按 `undecoded` 报出。转义四层及以上的名字或 id 不按名字或 id 命中，但这样的 dream 记录按 `undecoded` 列进 `mentions`（11.7），由用户逐条确认，不会被当作无关；`config.subjects` 里的名字本身。dream 改动里由宿主分配的字段（`change_id`、`seed_id`）和枚举（`op`、`kind`、`verdict`、`rule`）不查：它们不由模型决定，`kind` 是三选一的枚举，写不进名字；查它们只会让名字恰好是 `self`、`create` 之类单词的 subject 误中。
- **subject id 被重用。** 宿主违反 11.2 把旧 id 给了另一个人时，旧画像会在点名新的人时以他的名义返回（仍是 `hypothesis`、带出处），按 subject 清除也会把两人当作一个。写入方无法区分改名和换人，所以不检查。要换人，先按 subject 清除，再用新 id。
- **`others` 栏的"只在被点名时返回"不是访问控制。** 智能体可以在 `query` 或 `entities` 里写任何已登记的名字，拿到对应的画像（每次至多 4/8 条，参数长度和条数有上限，调用受速率与总量上限约束，11.12）。它只让无关的 recall 不带出第三方信息；不想让智能体读到的人，宿主就不要开 `others` 栏（缺省关闭），或不登记。
- **按 subject 清除的误中。** 名字按第 3 节 `keyword` 规则匹配，非 ASCII 名字按子串：登记单字名 `林` 时，`树林`、`林业` 之类无关内容都会命中，连同别的种子的来源一起进入清单。ASCII 名字按完整词匹配，在原文上也会误中：JSON 转义序列在 CJK 字符前会留下一个单独的字母（`"第一行\n第二行"` 原文中的 `n`），所以单字母名字 `N` 会命中；名字恰好是条件的键（`all`、`any`、`not`、`keyword`、`entity`、`session_tag`、`task_type`、`time`、`from`、`to`、`ns`）时，每条带这类条件的改动都会命中；原文里的 JSON 字面量（`true`、`false`、`null`）和模板字段名（`template`、`subject`、`aspect`、`value`、`sources` 等）也一样；原文里的每个 `subject` 成员都算，所以引用了这种写法的自由文本（例如 perfume 里写着 `"subject":"lin"`）会按 id 命中 `lin`。id 也按 `keyword` 规则在全文里查：自由文本里恰好出现与 id 相同的单词（id 为 `ming`，内容写着 `Ming`），或者 id 恰好是模板字段名、条件键、模板名的一段、JSON 字面量（`subject`、`value`、`other`、`user`、`true` 等）、`category` 的取值（`identity`、`preference`、`capability`），或者引用串里的一段（`<ns>:000123.jsonl#L4-L4@…` 里的命名空间名或其中以 `-` 分开的一段、`jsonl`、`l4` 这样的行号）时，都会按 id 命中；最后两类出现在每条 `other` 内容里，id 撞上它们时，命名空间里的全部画像都会进入清单（理由是 `id_text`，预览给出 `id_common` 警告）；含 `-` 的 id 按子串匹配，`xiao-lin` 会在 `xiao-lina` 里命中。宿主应给 subject 起不会和普通词重合的 id。骨架形式去掉附加符号，所以也会多命中：日文名字里的浊音符号、印度系文字的元音符号、越南语的声调符号被去掉之后，不同的名字可能有相同的骨架（例如 `ガ` 与 `カ`）；谚文音节分解后是连写字母，按子串比较时收音像是可有可无，所以登记 `수지` 时，内容里的 `수짐` 也会命中。骨架把无点的 `ı` 换成 `i`，名字里的 `ı` 与 `i` 不再区分：登记 `Işık` 时，内容里的 `Isik`、`isik` 也会命中。没有解码到底的 dream 记录（`undecoded`）在每个 subject 的清除预览里都列进 `mentions`。这些误中只让清单变长，清单要经用户确认；预览对匹配形式或骨架只有一个码点的名字给出警告，只按 `id_text` 命中的 target 异常多时给出 `id_many` 警告。
- **宿主在 MCP 服务器进程里自己发起 recall。** 11.12 的 recall 上限假定 MCP 服务器是这个命名空间唯一发起 recall、唯一写 trace 的一方（写者锁是独占的，服务器运行时别的进程写不进来）。宿主在服务器进程里对同一命名空间另行发起 recall，或与服务器共用写入器时，宿主的 trace 和写入失败不经服务器的计数，11.12 的速率、总量和 embedder 上限都不保证。宿主不得这样做。
- 11.5 只排除点名**已登记** subject 的消息。没有登记任何 subject，或第三方的称呼没有登记时，`小林喜欢乌龙茶。` 这样关于第三方的话经路线 A 仍可能成为关于用户的 `fact`（向量 `nature` 中 "no subjects registered" 一例）。宿主应登记用户常提到的人。

#### 11.14 规则与向量、切片的对照

"向量"列是 `v1.json` 的键（`rules.json` 另注）；没有纯函数向量的规则，写明由哪个切片的哪条验收测试承担。

| 规则 | 小节 | 向量 | 负责切片与验收 |
|---|---|---|---|
| `ruleset` 的生效与只升不降 | 11.1 | `ruleset`、`ruleset_nature` | 每个切片：旧日志重放导出哈希不变（AC-17） |
| 过渡期：S1–S3 之前不写 v1 键 | 11.1 | 无（对宿主的要求） | S1–S3 |
| `config.subjects` | 11.2 | `subjects.cases` | S2（AC-5） |
| 判定按 dream 记录写入时的 config | 11.2、11.5 | `nature_at` | S2（AC-5，`test/others.test.ts`） |
| subject id 不得重用 | 11.2 | 无（对宿主的要求，11.13） | 宿主 |
| `self/0` 模板与错误码，含 `self.quote` 和单字标签 | 11.3 | `templates` | S1（AC-1、AC-5） |
| v1 自我信念集 | 11.3 | `beliefs` | S1（AC-2）、S4（AC-11） |
| `other/0`、`subject.unknown`、`other.quote` | 11.4 | `templates`；`rules.json` promotion `v1*` | S2（AC-5） |
| `update.subject`、`other.named` | 11.4 | `other_lineage` | S2（AC-5，`test/others-poisoning.test.ts`） |
| 第 7 步接入投影、switch 前复查 | 11.5 | 无 | S1、S2（AC-5 投毒测试） |
| 性质：ruleset 门控、第三方、点名他者 | 11.5 | `nature`、`ruleset_nature` | S1、S2（AC-5） |
| manas@1 排序与 `manas_refs` | 11.6 | `manas` | S1（AC-2、AC-4） |
| audited `contradicting` | 11.6 | `audited` | S1（AC-3） |
| `others` 栏的点名、排序与上限 | 11.6 | `subjects.named`、`others` | S2（AC-6） |
| `others` 栏不影响主结果、`rendered` | 11.6 | 无 | S2（AC-6 性质测试） |
| `habits` 栏候选与返回上限 | 11.6 | `habits` | S3（AC-8） |
| `habits` 栏用剩余预算求值、宿主开关 | 11.6 | 无（预算本身见第 3 节与 `src/conditions` 的测试） | S3（AC-8） |
| trace 的 `role`、`referenced` 与合并键 | 11.6 | `trace` | S1、S2 |
| trace `items` 至多 512 条 | 11.1 | 无（`test/spec-schemas.test.ts`） | S0 |
| 按 subject 的 purge 目标与理由 | 11.7 | `purge_preview` | S2（AC-7） |
| 按 subject 的提及与短名字警告 | 11.7 | `purge_preview.mentions`、`purge_preview.warnings` | S2（AC-7） |
| 按 subject 的闭包、连带清单与重放后为空 | 11.7 | 无 | S2（AC-7） |
| `habit.repeat` | 11.8 | `repeat` | S3（AC-8） |
| 撤销后按剩余来源重算 | 11.8 | `standing` | S3（AC-9 性质测试） |
| 撤销解释器 | 11.9 | 无 | S3（AC-10） |
| 纠正记录的有效性 | 11.10 | `correction` | S4（AC-12） |
| 纠正记录的 purge cause 规则 | 11.10 | `rules.json` cascade verify `v1*`、cascade lineage `v1*` | S0（已在 `src/rules.ts`） |
| 复犯判定 | 11.10 | `recurrence` | S4（AC-11） |
| 四项指标与 `warnings` | 11.11 | `metrics` | S4（AC-11） |
| CLI 子命令 | 11.12 | 无 | S5（AC-13） |
| MCP 暴露面、`ns` 与 `mode`、`recall` 参数上限 | 11.12 | 无 | S5（AC-14） |
| `perfume` 的速率与总量上限、字节计量（含 `ref` 和 `computed` 上界） | 11.12 | `perfume_limits`；`test/dream-runner.test.ts` 核对 dream 输入形式 | S5（AC-14，新增用例） |
| `perfume` 检查与写入原子 | 11.12 | 无 | S5（AC-14，并发用例） |
| `recall` 的速率与总量上限（超速直接拒绝）、stdio 串行、embedding 缺省关闭 | 11.12 | `trace_limits` | S5（AC-14，新增用例） |
| `recall` 一次一个、按放行计数、写入失败后停止放行 | 11.12 | 无 | S5（AC-14，并发用例：4 个 recall 同时到达只依次处理，窗口里已有 59 条单条 trace 时至多放行 1 个，其余返回 `recall.rate_limited`；检索之后失败的调用仍计入速率和总量；trace 写入失败后同一命名空间的 recall 返回 `recall.unavailable`；总量已有 255 条时 4 个 recall 同时到达至多放行 1 个，其余返回 `recall.quota_exceeded`） |
| HTTP 传输约束、检查顺序（含 404、405、`http.bad_length`）、批量拒绝、无状态、超时、日志 | 11.12 | 无 | S5（AC-15、AC-16；`test/mcp-http.test.ts`） |
| 宿主函数的截止时间（`recall.timeout`、`perfume.timeout`） | 11.12 | 无 | S5（`test/mcp-limits.test.ts`） |
| dream 输入的形式与 `subjects`，整个输入计入输入上限 | 11.15、11.12 | 无（`test/dream-belief-assembly.test.ts` 核对输入带 `subjects`，`test/dream-runner.test.ts` 核对记录形式，`test/dream-hardening.test.ts` 的 backend input size 核对按整个输入 `JSON.stringify` 后的字节数拒绝、不截断；还没有让 `subjects` 把输入推过上限的测试，待补） | dream 执行器 |
| dream 输出的形式、`null` 视同缺省、`belief` 由宿主组装 | 11.15 | 无（组装出的内容按 `templates` 判定；`test/dream-belief-assembly.test.ts`、`test/dream-prompt-v3.test.ts`） | dream 执行器 |
| `habit` 字段由宿主组装 | 11.15、11.8 | 无（组装出的内容按 `habit.json`、`repeat` 判定） | dream 执行器（随实现补测试） |
| 上限按批次；低于 `user` 时执行器去掉 `quotes`，dream 记录存去掉后的改动 | 第 5 节、11.15 | `rules.json` promotion 中名称以 `below a user ceiling` 开头的用例（上限为 `model`：没有 `quotes` 的 `self`、`other`、`habit` → `pending`；`quotes: []` → `promotion.route`；证据里有网页或粘贴的文字 → `promotion.trust`，先于路线 B；带矛盾裁决、没有 `quotes` 的 `habit` 改写 → `pending`），以及 `route A needs a user-level batch ceiling`（带 `quotes` → `promotion.route`）。执行器去掉 `quotes` 这一步本身没有向量 | dream 执行器；`test/dream-low-ceiling.test.ts`（上限低于 `user` 时 `self`、`other`、`habit` 的 `create` 和 `update` 去掉 `quotes`、空列表也去掉，dream 记录存去掉后的改动，不调用相关性校验器，用户确认后生效；上限为 `user` 时不去掉） |
| 上限低于 `user` 时改 user 种子要等确认（生效 ruleset ≥ 1，追溯适用） | 第 5 节第 4、5 步，11.1 | `rules.json` promotion 中名称以 `ruleset 1, ` 开头的用例：上限低于 `user`（`model`，以及 `tool`）时，通过矛盾检查的 user 种子 `invalidate` 和 `naming` 的 `update` → `pending`；`habit` 的 `update` 照旧到第 6 步（没有 `quotes` → `pending`，粘贴的证据 → `promotion.trust`）；三项矛盾检查在前（`contradiction.check`、`contradiction.order`）；`web` 种子不受影响；上限为 `user` 时立即生效。名称以 `ruleset 0, ` 开头的用例：同样的改动照旧立即生效 | 参考实现 `src/rules.ts`；`test/low-ceiling-user-seeds.test.ts`（执行器写下 `pending`，路线 B 确认与否决，旧记录重放为 `pending`、verify 报 `verdict_mismatch`，ruleset 0 不变） |
| 失效改动的确认请求形式 | 第 5 节 | `rules.json` 的 `render` 中名称以 `invalidate` 开头的用例 | 参考实现 `renderConfirmText`；`test/low-ceiling-user-seeds.test.ts` |
| 确认请求模板 v2：失效请求的反证栏、`naming` 改写的 `种类：事实（确认后为假设）`；v0 文字继续接受；purge 反证消息时连带清除引用它的请求 | 第 5 节、第 6 节、11.13 | `rules.json` 的 `render` 中名称以 `v2 ` 开头的用例（每个用例带 `counter` 与 v0 文字 `text_v0`，其余用例的 `text_v0` 与 `text` 相同） | 参考实现 `renderConfirmText`、`counterEvidence`、`confirmCodeHashIn`；`test/rules.test.ts`；`test/low-ceiling-user-seeds.test.ts`（宿主发出的 v2 请求，v0 请求照样确认并通过 verify，purge 反证消息后请求成为 tombstone） |
| 相关性校验器另得 subject 的登记名字 | 第 5 节、11.15 | 无 | dream 执行器与校验器；`test/dream-low-ceiling.test.ts`（`other` 提议得到名字，`self`、`habit` 没有；未登记或解析不了的 subject 没有 id 和名字；名字在数据块之外，伪造不出标记行） |
| 矛盾校验器另得 `other` 目标种子的 subject 的登记名字（2026-11-30 用户决定） | 第 5 节、11.15 | 无 | dream 执行器与校验器；`test/dream-low-ceiling.test.ts`（改动 user 的 `other` 种子得到名字，`self` 种子没有；名字在数据块之外） |
| dream 输入只发 range 涉及的 subject（可选）；校验器的名字也只取发出的 subject | 11.15 | 无 | dream 执行器（`test/dream-input-subjects.test.ts`） |

#### 11.15 dream 的输入与输出

宿主的 dream 执行器（`src/dream`）把一批输入交给 dream 模型，再把模型的输出变成一条 dream 记录（第 5 节）。输入和输出都不进日志，日志里只有 dream 记录和宿主写的校验记录，所以本节不改日志格式和判定规则（`rules.json` 只新增几条把现有判定顺序钉住的向量，见 11.14）。安全边界始终是宿主的规则：输出只是提议，宿主组装或去掉字段之后的每条改动，照旧按第 5 节的判定顺序和 11.5 的第 7 步判定；提示词和数据块的标记都不是安全措施。

**只发送 range 涉及的 subject。** 下面允许宿主只发其中一部分 subject；`src/dream` 的执行器恰好发送下面要求的最小集合。这一条不改变判定规则，已经写下的 dream 记录重放结果不变。

**输入**是一个 JSON 对象 `{ns, range, records, seeds, subjects}`：

- `ns`，以及 `range`：本批读的日志区间 `{from_seq, to_seq}`，就是 dream 记录的 `range`；
- `records`：range 内的每条记录，形式为 `{seq, type, ts, ref, purged, payload}`。`ref` 是这条记录自己的引用（第 2 节）；墓碑为 `purged: true`，没有 `payload`；
- `seeds`：`base_seeds` 列出的种子，形式同投影导出（`seed.schema.json`）；
- `subjects`：dream 记录写入时生效的 `config.subjects`（11.2），`[{id, names}]`，顺序同 config。重放时被当作空表的 config 给出 `[]`；`user` 只在 config 列出它时出现。为了少发数据（11.13），宿主**可以**只发其中一部分，但至少要包括：某个名字按第 3 节 `keyword` 的规则（不截断）出现在 `records` 或 `seeds` 的任一字符串里的 subject，以及 `seeds` 中每颗 `other` 种子的 `subject`。省去的 subject 仍是登记的：`other` 提议的 `subject` 按 config 判定（11.4 的 `subject.unknown`），不按输入里有没有它，所以模型提议一个没有发给它的 id 也不会因此被拒；提示词让模型只从输入列出的 id 和 `user` 中选。

输入的大小按整个对象 `JSON.stringify` 后的 UTF-8 字节数计，超过上限（缺省 256 KiB）就拒绝（`input.too_large`），从不截断。`subjects` 也计入：按 11.2 的上限（64 个 subject，每个至多 8 个名字，每个名字至多 32 字节），连同 JSON 转义不超过 37 KiB。11.12 的 perfume 和 recall 总量只计记录本身；分段恢复时，每段的输入都带完整的 `seeds` 和 `subjects`（11.12）。

**输出**恰好是一个 JSON 值：对象 `{"proposals": [...]}`，至多 256 条提议。前后有别的文字（说明、代码块标记），整个输出就不合格。每条提议有：

- `op`：`create`、`update` 或 `invalidate`；
- `target`（`update`、`invalidate`）：种子 id 形式的字符串（`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`），否则整个输出不合格（`output.schema`）。形式正确、但不是输入 `seeds` 中某颗种子的 id 时，只丢弃这一条提议，不进 dream 记录，也不占 `change_id`；执行器在运行报告里列出它（`target.unknown`）；
- `kind`：`create` 必填；`update` 不给时取目标的种类；
- `create` 和 `update` 恰好给出下面一项内容：`content`（文本，至多 8192 个码点；`naming` 用它，其他种类也可以直接写出模板值的 JCS 文本）；`belief`（`kind` 为 `self` 或 `other`）；`habit`（`kind` 为 `habit` 的 `create`）；
- `evidence`（observation 的 seq，1–256 条；给了 `habit` 时由宿主得出，见下）、`conditions`（缺省为 `[]`）、`quotes`、`contradicts`，含义同第 5 节。

每种 `op` 只读下面这些字段，其余丢弃（不算不合格）：`create` 读 `op`、`kind`、`content`、`belief`、`habit`、`conditions`、`evidence`、`quotes`；`update` 读 `op`、`target`、`kind`、`content`、`belief`、`conditions`、`evidence`、`quotes`、`contradicts`；`invalidate` 读 `op`、`target`、`evidence`、`contradicts`。所以 `create` 的 `contradicts`、`update` 的 `habit`、`invalidate` 的 `kind`、内容和 `quotes` 都被丢弃；`update` 只给 `habit` 时等于没有内容，整个输出不合格。

**`null` 等于不写。** 可选字段写成 `null`，与不写相同：`update` 的 `kind`；`content`、`belief`、`habit` 中不用的两项；`conditions`、`quotes`、`contradicts`；给了 `habit` 时的 `evidence`；`belief` 的 `subject`、`statement`；情景的 `consequence`。必填字段写成 `null` 仍不合格。输出对象、提议、`belief`、`habit` 和情景里的其他字段一律丢弃（第 5 节：id、裁决、标签、trust 之类都不进 dream 记录）；`action` 例外，见下。

**宿主只检查形状。** 类型不对，超出日志 schema 的界限（文本长度、条数、条件语言），或者不满足下面写明的形状要求，整个输出不合格（`output.schema`），这一轮什么都不写。模板规则（类别、标签、动作词表、后果计数、来源是否在证据里、subject 是否登记、`habit.repeat` 等）都留给投影在第 7 步判定：不合模板的提议记为 `rejected`，规则名为第一条失败的规则，既不会让整个输出不合格，也不会成为 `pending`。

**`belief`**（`self`、`other` 的 `create` 与 `update`；`update` 用它时也要写出 `kind`）：`{category, aspect, value, subject?, statement?}`，前四项是字符串，`statement` 是一个 seq。宿主组装一个 `self/0`（`other` 为 `other/0`）值：`template`、`category`、`aspect`、`value`，给了 `subject` 时加上它；`sources` 是 `evidence` 中每个 seq 的引用，按 `evidence` 的顺序；给了 `statement` 时是它的引用。改动的 `content` 是这个值的 JCS 文本（第 2 节），`evidence`、`conditions`、`quotes`、`contradicts` 照模型给的写进改动。要取引用的 seq（`evidence` 各项和 `statement`）在日志里没有记录时，只丢弃这一条提议，与 `target` 不是输入种子时相同：不进 dream 记录，不占 `change_id`，执行器在运行报告里列出它（`seq.unknown`，带出问题的字段路径）；其余提议照常判定。这条提议的其他字段仍照常检查，形状不合格时整个输出仍不合格。

**`habit`**（`kind` 为 `habit` 的 `create`）：`{trigger, action, episodes}`，三项都必填。

- `trigger`：第 3 节语言里的一个条件。不合法时整个输出不合格，与 `conditions` 相同；第 10 节对触发条件的额外限制在第 7 步判定（`habit.trigger`）。
- `action`：`{type, params}`（`type` 是字符串，`params` 是对象），宿主原样放进模板值，`action` 里的其他键也原样保留、不丢弃；动作词表、参数和多余的键都在第 7 步判定（`habit.action`、`habit.param`），所以带多余键的 `action` 让这条提议以 `habit.action` 被拒，而不是让整个输出不合格。
- `episodes`：1–128 次情景，每次 `{source, outcome, consequence?}`。`source` 是记下这次情景的 observation 的 seq；`outcome` 为 `success`、`failure` 或 `unknown`；`consequence` 是记下结果的 observation 的 seq。各次的 `source` 互不相同。

宿主按第 10 节组装一个 `habit/0` 值：`template` 为 `habit/0`；`trigger`、`action` 照抄；`outcomes` 是三种 `outcome` 各自出现的次数，所以结果总数等于来源数；`sources` 是各次 `source` 的引用，按情景顺序。改动的 `content` 是这个值的 JCS 文本，`conditions` 为 `[trigger]`，`evidence` 是全部 `source` 和 `consequence`，去重，按情景顺序（每次先 `source` 后 `consequence`）；`quotes` 照模型给的写进改动。模型不给 `content`、`conditions`、`evidence`：与 `habit` 一起给出其中任何一项（不为 `null`），整个输出不合格。`source` 重复、情景数不在 1–128 之内（`evidence` 因此至多 256 条），或者组装出的 `content` 超过 8192 个码点，整个输出也不合格。`source` 在日志里没有记录时，与 `belief` 的 seq 相同，只丢弃这一条提议（`seq.unknown`）。`consequence` 进入 `evidence`，所以和 `source` 一样受第 5 节第 6 步约束：要晋升，全部证据都得是 typed 用户消息；路线 A 的引语也只能是某次的 `source` 或 `consequence`（`promotion.quotes` 要求引语在证据中）。改写一条 habit（`update`）仍直接给 `content`。

**组装不放宽规则。** 宿主组装出的改动，模型本来也可以直接写出：内容是同一个模板值的 JCS 文本，引用取自日志，证据是模型列出的记录。组装只让模型不必在字符串里写 JSON、不必抄引用和数次数；判定时，它与模型直接写出的改动没有区别。

**执行器不改写提议。** 除了丢弃第 5 节列出的字段、分配 id、填写 `base_version` 和 `target_content`、按上面的规则组装之外，执行器照搬提议：不删也不补 `evidence`、`quotes`、`contradicts`、`conditions`，也不替提议换路线。例如路线 A 的校验器调用失败、被跳过，或者答 `not_relevant`、`unclear`，改动照旧被拒（`promotion.relevance`），不改走路线 B：这一批本可以走路线 A，校验结果是针对这条提议的判断，执行器不绕过它。例外只有下面两条：上限低于 `user` 时去掉 `quotes`，以及 habit 证据过多时去掉 `quotes`。

**上限低于 `user` 时去掉 `quotes`（2026-11-30 用户决定）。** 这一批将记下的 `ceiling`（第 5 节）低于 `user` 时，执行器在判定之前（也在决定要哪些校验之前）去掉每条 `kind` 为 `self`、`other`、`habit` 的 `create` 和 `update` 的 `quotes` 字段。去掉的是整个字段，不是改成空列表：空列表仍算走路线 A。这样的批次本来就走不了路线 A，带着 `quotes` 的提议只会被 `promotion.route` 拒绝；去掉之后，它在第 6 步既没有 `quotes` 也没有 `relevance`，就走路线 B，通过其余规则（包括 `promotion.trust` 和第 7 步）后成为 `pending`，等用户确认。`naming` 的 `quotes` 不影响裁决，不去掉；`invalidate` 不带 `quotes`。

- **dream 记录存去掉之后的改动。** 记录里的改动就是投影判定的那一份：没有 `quotes`，裁决为 `pending`，或者第一条失败的规则。去掉的 seq 不写进日志的任何地方；执行器在运行报告里列出被去掉 `quotes` 的改动，只给宿主看。这样重放才确定：重放和 verify 按记下的改动重算裁决（第 5 节），而规则没有变，记录里若留着原来的 `quotes`，重算的结果就是 `promotion.route`，与记下的 `pending` 不符，verify 报 `verdict_mismatch`。若要让留着 `quotes` 的记录重放成 `pending`，就得把去掉这一步做成投影规则，那样已写下的日志里按 `promotion.route` 记为 rejected 的改动会重放成 `pending`，除非再升一次 ruleset。路线 B 的确认请求按记下的改动计算 `proposal_commit` 和确认文字（第 5 节），绑定的正是用户要确认的这一份。purge 也不受影响：被拒的改动不建立 cause 连接（第 6 节），现在这条改动被 `promotion.route` 拒绝，什么连接也没有；去掉 `quotes` 之后它是 `pending`，`evidence` 照常是 cause 边，而路线 A 的引语本来就必须在 `evidence` 里（`promotion.quotes`）。
- **为什么这抬不高 trust。** 去掉一个字段不增加任何东西：得到的改动，就是模型不给 `quotes` 时本来会提出的改动，这样的改动现在也走路线 B（第 5 节第 6 步）。路线 B 不受 `ceiling` 限制，依据的是用户在宿主 UI 里、在这条请求之下亲手输入的一次性确认码（第 5 节）：dream 的输入和智能体的上下文永远看不到它，并且只有用户在这条请求之下亲手输入才算数。用户不确认或者否决时，改动一直是 `pending`，不生效，结果与被 `promotion.route` 拒绝相同。用户确认时则不同：原本必被拒绝的改动以 `user` 可信度生效，而它出自读过低可信度文字的一批。这正是路线 B 的用途，它的安全性落在用户身上（读完每一栏、亲手输入确认码），所以"最坏也与被拒绝相同"只在用户不确认时成立。代价是确认请求变多，用户可能不细看就确认（11.13）；每条确认请求又按 `model` 计入下一批的上限（第 5 节"接受的代价"）。

**habit 证据过多时去掉 `quotes`（2026-12-04 用户决定）。** habit 的相关性校验器得到这条改动 `evidence` 里的全部消息（第 5 节"校验器"）。所以 `kind` 为 `habit`、带着 `quotes` 的 `create` 或 `update`，在批次 `ceiling` 为 `user` 且 `evidence` 多于 32 条时，执行器不给它做路线 A 校验，而是去掉它的整个 `quotes` 字段，让它走路线 B，等用户确认。32 是执行器常量（`HABIT_VERIFY_MAX_MESSAGES`），不是投影规则，不写进日志。
- **位置与顺序。** 与上一条在同一处：分配 id、算出 `ceiling` 之后，任何判定和校验器调用之前。上限低于 `user` 时，上一条已经去掉了 `quotes`，这一条不再适用；一条改动只因一个原因被去掉，只在一处报告。条件只看改动本身和批次上限，不看有没有配置校验器。
- **只报告，不写日志。** 执行器在运行报告的 `rerouted` 里列出这些改动（`{ change_id, reason: "habit.evidence_large" }`），只给宿主看。dream 记录存去掉之后的改动，所以重放和 verify 按记下的改动重算，得到与写入时相同的 `pending`；理由与上一条相同，规则不知道这个上限，也不需要知道。
- **为什么这抬不高 trust。** 与上一条相同：去掉一个字段不增加任何东西，结果就是模型不给 `quotes` 时本来会提出的改动；它要生效，仍须用户在这条请求之下亲手输入确认码。dream 故意把证据凑到 33 条，最多换来一条等用户确认的请求。代价是用得久的 habit（`update` 须带上旧种子的全部来源，有 consequence 时约 16 次情景以上）以后的每次更新都要用户确认。

**相关性校验器另得 subject 的名字（2026-11-30 用户决定）。** 改动的 `kind` 为 `other` 时，相关性校验器除了提议和被引用的用户消息（第 5 节），还得到这条提议的 `subject` 登记的名字：`content` 能按 JSON 解析为对象、`subject` 是字符串时，取这个 id 在校验记录写入时生效的 `config.subjects` 中的名字（执行器在校验记录和 dream 记录之间不等待任何调用，所以这也是 dream 记录写入时的那一份）；否则（内容不能这样解析、id 没有登记，或者 config 没有列出 `user`），名字为空。名字连同这个 id 一起给出；id 既没有登记、也不是 `user` 时不给 id，因为它出自 dream，不是宿主数据。没有这些名字，校验器无从知道提议里的 id（例如 `lin`）指的是引语里的哪个人（例如"小林"）。名字来自宿主自己写的 config（11.2），是宿主数据，所以放在不可信数据块之外，作为宿主给出的说明；提议和引语仍在数据块里。校验记录不记名字：名字由日志里那时生效的 config 决定，事后可以查到，`proposal_commit` 的绑定不变。`self`、`habit` 提议的相关性校验不另得名字。名字随之发给校验器的提供方（11.13）。

**矛盾校验器同样另得名字（2026-11-30 用户决定）。** 改动 user 种子的 `update` 或 `invalidate`（第 5 节第 4 步）需要矛盾校验；目标种子的种类是 `other` 时，矛盾校验器除了目标种子的当前内容和用户的反证原话，还得到它的 `subject` 登记的名字，取法同上：目标种子的 `content` 能按 JSON 解析为对象、`subject` 是字符串时，取这个 id 在校验记录写入时生效的 `config.subjects` 中的名字，否则为空。名字是宿主数据，放在不可信数据块之外，与相关性校验器的写法相同；目标内容和反证原话仍在数据块里。校验记录不记名字，`subject_commit` 绑定的对象不变（第 5 节）。其他种类的目标种子，矛盾校验器的输入不变。

**校验器得到的名字也只取发出的 subject。** 上面两处的名字只从这一轮 dream 输入实际发出的 `subjects` 里取：一个 id 已登记、但没有发给 dream（模型可以猜出一个 id）时，按未登记处理，不给 id，名字为空。所以本轮数据没有提到的人，名字既不发给 dream 的提供方，也不发给校验器的提供方。矛盾校验的目标是输入里的种子，它的 `subject` 总在发出的列表里，所以不受影响。判定规则（`subject.unknown`、`other.named`）照旧按 config，不看输入。

### 12. 事件时间、有效期与 `as_of`（已采纳，已实现）

**状态：已采纳，已实现（2026-12-08 按推荐采纳 12.8 的 D1–D16）。** 第一片（日志层）已实现：12.1 的 `occurred_at`、`schema_version` 2、写入方拒绝晚于 `ts` 的值、`et`、verify 的 `bad_occurred_at`，以及 CLI `observe --occurred-at`。第二片也已实现：12.2–12.4 的种子有效期段、`erased` 与 recall 的 `as_of`（投影的 `Alaya.timeline`、`Alaya.validAt`，`RecallQuery.as_of`，CLI `recall --as-of`，MCP recall 工具的 `as_of` 参数，只读模式同样可用）；检查点带上了段，`CHECKPOINT_FORMAT` 升到 `/6`。预期结果在 `vectors/time.json`，由 `generate.py` 生成，期望全部手写（`HAND_TIME` 等），生成器里另有一份推导，两者必须一致。三组都由测试逐条核对：`timeline` 组的每条历史写成真实日志（观察、perfume、矛盾校验、dream、switch、撤回、回滚），由投影重算裁决后读回段与 `as_of` 结果。

**目标。** 日志只有一种时间：记录头的 `ts`，即写入（摄入）时间。宿主导入旧会话记录时，"用户什么时候说的"就丢了；种子也没有"从何时起、到何时止成立"。本节补两件事：observation 的事件时间，以及由它推出的种子有效期，让 recall 能回答"截至某一时刻，当时成立的是什么"。思路借自 mempalace 时序知识图谱：半开区间，以及 supersede 时新旧两版共用一个边界时刻。它有两处做法本规格不采用：按墙钟取时间（第 3 节"明确排除"），以及由写入方声明有效期。这里的有效期由投影从日志推出。

#### 12.1 observation 的事件时间 `occurred_at`

- **字段。** observation 载荷新增可选字段 `occurred_at`，表示这条内容在来源处产生的时刻，例如导入的聊天记录里这条消息的发送时间。格式与头字段 `ts` 相同（UTC、毫秒、定长 `YYYY-MM-DDTHH:MM:SS.sssZ`）。感知适配器把本地时区换算成 UTC，原时区不记。来源只给到日期时，适配器取来源时区当天 0 点；精度不另记（12.8 D2）。
- **谁写。** 只由宿主侧感知适配器按来源的元数据填写，和 `session`、`input_mode` 一样属于宿主数据（第 1 节）。不得从 `content` 推断（不做日期抽取）。面向智能体的接口不提供写它的途径；perfume 和 dream 都不能写任何时间。
- **它不是内容所说的时间。** `occurred_at` 记的是"这句话什么时候说的"，不是"这句话说的事什么时候发生"。"我去年搬到了上海"的 `occurred_at` 是说这句话的时刻。内容里提到的时间仍只是文字，本节不把它变成结构化时间（12.8 D4）。
- **缺省。** observation o 的有效事件时间 `et(o)`：`occurred_at` 存在且不晚于本记录的 `ts` 时取 `occurred_at`，否则取 `ts`。实时采集的消息可以不填，这时 `et` 就是摄入时刻。
- **约束。** `occurred_at` 不得晚于本记录头的 `ts`。写入方拒绝写入；verify 报新结果 `bad_occurred_at`，只指这一行，与哈希链无关；重放把它当作缺省（`et = ts`）。`occurred_at` 不要求单调：导入的旧记录可以比它之前的记录更早。
- **重放确定性。** `et` 只取日志里的值（载荷的 `occurred_at`、头的 `ts`），不读墙钟。
- **purge。** `occurred_at` 在载荷里，随载荷一起清除；记录头不变，哈希链和 `payload_commit` 的规则不变。墓碑的 `et` 无从得知，但读过它的推导只涉及以这条记录为来源的种子（12.2），这些种子在 purge 后整颗消失（第 6 节），所以不需要新的 cause 规则。
- **trust、裁决与 ruleset。** `occurred_at` 不影响有效可信度、trust 上限、裁决、晋升、确认和 purge 闭包；`contradiction.order` 仍按 seq（12.8 D9）。
- **`schema_version` 升为 2（D15）。** 现行 schema 的 observation 不允许额外字段，所以已写下的日志里都没有 `occurred_at`。实现时 `schema_version` 升为 2：`occurred_at` 只允许出现在 `schema_version = 2` 的 observation 里（版本 1 的 observation 仍不允许它）；升级后的写入方按第 1 节只写当前版本，即全部新记录都是 2；schema 里的常量改为允许的集合 `{1, 2}`；迁移 `v1 → v2` 是恒等变换（版本 1 的记录没有 `occurred_at`），只在内存里做，日志不改写。旧读取方只认识版本 1，遇到第一条版本 2 的记录时按第 1 节拒绝读取（失败即关闭），而不是在 schema 校验时报 observation 多了字段。同一条链里可以混有两个版本，哈希照旧按写下时的原样计算。只含版本 1 记录的旧日志，读取和重放都不变。

#### 12.2 种子有效期：只由投影推出

有效期不是写入方的字段。perfume 的入参和 dream 的改动都没有时间字段，本节也不新增；宿主、dream 模型和智能体都不能直接给种子设起止时间。有效期是投影从日志推出的读视图（`validity@1`），和 trust、realm 一样在重放时重算，不写进日志。

**段。** 一颗种子的有效期是一串按时间排列、互不重叠的段，每段为 `{version, from, from_ref, to?, to_ref?, basis, order_conflict?}`，在 `from ≤ t < to` 时成立（半开区间，缺 `to` 表示仍开着）。`from_ref`、`to_ref` 是定出两端的那条 observation 的 seq；`version` 是这段内容所属的种子版本；当前版本至多对应最后一段。定出两端的 observation 都带 `occurred_at` 时，`basis` 为 `occurred`；否则为 `ingested`，表示区间至少有一端只是摄入时间。

记 `src(v)` 为种子版本 v 的来源 observation（perfume 的 `cites`、dream 改动的 `evidence`）。下文的"最早者"指 `et` 最小的 observation，`et` 相同时取 seq 较小的。

1. **新建**（在线 perfume 新建 `p<k>`，或 switch 让 dream 的 `create` 生效）：一段 `[et(最早者), 开)`，`version` 为 1。
2. **强化**：区间不变，开着的那段的 `version` 改为强化后的版本。强化的 `cites` 都是已有来源，最早者不变。
3. **`update`、`invalidate`**：见 12.3。
4. **撤回**：撤出跟着当前状态的撤回判定走（D8、D16）。按第 4 节和第 7 节的撤回规则，种子当前版本的某个来源 observation 或新建它的 perfume 已被撤回、因而种子失效时，整颗种子是"已撤出"，`as_of` 在任何时刻都不返回它。撤回的意思是"这条记录不再算数"，不是"它说的事从某时起不再成立"，所以不形成 `to`。段保留不动。
5. **回滚**：被回滚的 switch 替换掉的段随内容和来源一起恢复（属于第 7 节"替换掉的状态"），开着的那段的 `version` 改为回滚产生的版本。恢复之后，按恢复出的来源和新建者重新做撤回判定，与第 7 节相同：恢复出的来源里仍有被撤回的，种子仍是撤出；否则不再撤出，保留的段重新可被 `as_of` 返回。例如 create（来源 {1}）→ update（证据 {1, 3}）→ 撤回 3 → 回滚这次 update：回滚后来源为 {1}，种子 `active`，开着的段重新成立，与不带 `as_of` 的 recall 一致。回滚新建令种子失效，同时撤出；再回滚这次回滚时，同样按恢复出的状态和来源重新判定（D16）。
6. **purge**：任一版本由墓碑记录产生的种子，连同全部段整颗消失（第 6 节）。
7. habit 按 11.8 因来源不足失效时不改段；本节的 `as_of` 不作用于 `habits` 栏（12.4）。

**谁能影响有效期。** 端点只能由 observation 的 `et` 定出，也就是宿主写下的时间。dream 唯一能做的是选择 `evidence` 和 `contradicts`，而这已受第 5 节约束：

- 只有 switch 让改动生效（`accepted`，或经路线 B 确认的 `pending`）时才定出边界；被拒或作废的改动不影响任何段。
- **user 种子的边界只从 `contradicts` 取（D13）。** 第 5 节第 3 条只要求 `evidence` 包含基准来源，不限制额外加入的证据，所以 dream 可以往 `evidence` 里塞任意一条存活的 typed 用户消息。如果边界从全部新证据里取，读过不可信文字的 dream 就能把 T 定在它选的时刻。`contradicts` 不同：每条都须是比目标全部来源更新的可引用 typed 用户消息，并且经过矛盾校验器的判断（第 5 节第 4 步），生效 ruleset ≥ 1、批次上限低于 `user` 时改动还要等用户确认。所以对 user 种子，只有被核过的反证能定结束时间。
- **其他种子的边界从信任不低于目标的新证据取。** `update.trust` / `invalidate.trust` 已要求证据和批次上限都不低于目标的 trust，所以低可信度的来源不能给它们定结束时间。dream 仍可在这些合格证据中选择，从而影响 T；但对这些种子，dream 本来就能直接改写内容或令其失效，选边界并没有多出权力。
- dream 编不出时间，只能在已有且合格的 observation 的 `et` 之间选。

**重放确定性。** 段是日志的纯函数：读 `et`（12.1）以及 switch、强化、撤回、回滚的顺序与内容，不读墙钟，不调用模型。

**purge 闭包不变。** 推导段时读到的每个 `et`，都来自这颗种子某个版本的来源，或某条生效改动的 `evidence`。这些记录被清除时，第 6 节已有的规则（perfume 的 `cites`、dream 的 `evidence` 与 `S` 相交）会把产生者加入级联，种子整颗消失。旧版本的内容也只由这颗种子的产生者产生；点名旧版本的 trace 按"某项的种子受影响"进入级联。所以 `purgeCascade` 和 `cascadeOffenders` 都不用改。

**verify。** 段不写进日志，也不进规范化导出（12.6），没有存储值可比对。verify 只新增 12.1 的 `bad_occurred_at`。trace 可能点名旧版本（12.4），旧版本号低于当前版本，第 6 节的版本检查照常成立。

#### 12.3 supersede：`update` 与 `invalidate` 的边界

switch 让一条 `update` 或 `invalidate` 生效时，记 L 为种子当前开着的最后一段，N 为"合格的新证据"：
- 目标版本 `trust = user`：这条改动的 `contradicts` 中不在 `src(base_version)` 里的 observation（D13）。`evidence` 里的其余消息不参与，即使它也是 typed 用户消息；
- 其他目标：这条改动的 `evidence` 中**不在** `src(base_version)` 里、并且有效可信度不低于目标版本 `trust` 的 observation。

- **N 非空：supersede。** 取 N 的最早者 b，`T = et(b)`。
  - `T > L.from`：L 在 T 关闭（`to = T`，`to_ref = b`）；`update` 另开一段 `[T, 开)`，`from_ref = b`。新旧两段共用边界时刻 T，所以任一时刻至多一段成立。
  - `T ≤ L.from`：旧段为空，去掉。`update` 的新段从 `L.from` 开始（沿用 L 的 `from_ref`），`T < L.from` 时标 `order_conflict: true`（见下）。`invalidate` 不留下段；`T < L.from` 时，被去掉的段记进这颗种子的 `erased` 列表（见下）。
- **N 为空：更正。** 改动没有带来合格的新证据，表示原内容本来就不对，而不是"从某时起变了"。user 种子不会走到这里：生效的改动至少有一条比全部来源更新的 `contradicts`。`update` 用新内容替换 L：L 的 `from` 不变，`version` 改为新版本，旧内容从时间线上消失，`as_of` 在 L 的区间内返回新内容。`invalidate` 去掉 L，表示它从未成立。更早的、已关闭的段都不受影响。

**T 为什么取证据的事件时间。** 不取 dream 记录或 switch 的 `ts`：那是整理发生的时间，取决于宿主什么时候跑 dream，和事情什么时候变化无关；用它们，同一份对话会因整理时机不同得到不同的有效期。取最早而不取最晚，是因为新证据里最早的那条已经说明旧内容在那时不再成立。

**事件时间与 seq 顺序相反（`order_conflict`）。** 第 5 节第 4 步的 `contradiction.order` 按 seq 判断反证是否比事实新，本节不改它：改按 `et` 会改变裁决，需要新的 ruleset（12.8 D9）。宿主先实时采集、后导入更早的历史时，seq 较大而 `et` 更早的反证仍能通过第 4 步。这时当前状态照旧被改写，有效期不倒置（新段从 `L.from` 开始），并标 `order_conflict`，提醒调用方这条时间线的先后与事件时间不一致。避免的办法是先导入历史，再开始实时采集。

**被反序证据抹掉的段（`erased`）。** `invalidate` 的 T 早于 `L.from` 时不开新段，`order_conflict` 没有地方挂，这颗种子在所有 `as_of` 下都不再出现。为了让这种情况看得见，投影为每颗种子保留一个 `erased` 列表，每项 `{version, from, from_ref, by_ref}`：`by_ref` 是定出 T 的那条 observation。它和段一样是读视图，随回滚恢复，随 purge 消失。宿主可以经投影的时间线视图读到它；recall 在 `as_of` 下不返回被抹掉的内容，也不为它附标记。**已知限制：** 面向智能体的 recall 看不出一条时间线是被反序证据抹掉的，只有宿主能看出。`T = L.from` 时旧段本来就是空的，不记进 `erased`。

**`invalidate` 与结束时间。** 在 12.2 的操作中，只有 `invalidate` 会关闭最后一段而不开新段。之后种子的 `state` 为 `invalidated`，但已关闭的段仍可被 `as_of` 返回：`state` 回答"现在是否成立"，段回答"什么时候成立过"。撤回和回滚新建不同（12.2 第 4、5 条），它们撤出整颗种子。

**作为边界的消息后来被撤回。** `invalidate` 生效后，如果定出 T 的那条 `contradicts` 消息（`to_ref` 指向它）又被撤回，种子不会复活：撤回判定只看种子当前版本的来源和新建者（12.2 第 4 条），这条消息不在其中，种子不被撤出，`state` 仍为 `invalidated`；已闭合的段保持原样，`to` 仍取该消息的 `et`，`to_ref` 仍指向这条已撤回的记录；各个 `as_of` 的结果也不变。这与不带 `as_of` 的 recall 一致：撤回不让已失效的种子重新生效。段记录的是边界生效当时的事实，不随后来的撤回改写。

**影响。** 边界只在 switch 生效时、由日志里的 `et` 和信任等级算出，重放确定。读到的记录都是改动的 `evidence`，已在 purge 闭包里。不改变任何裁决，也不需要新的 ruleset。

#### 12.4 recall 的 `as_of`

recall 查询新增可选字段 `as_of`（定长 UTC 时间戳，格式同 `ts`）。缺省时 recall 的结果、trace 和 `query_digest` 与本节之前逐字节相同。`as_of` 从不默认取当前时刻，不读墙钟。

**`as_of` 只看有效时间（D14）。** 段由整条日志推出，包括 `as_of` 之后才写入的 dream、撤回和导入。所以 `as_of = t` 回答的是"按现在所知，t 时成立的是什么"，不是"t 时记忆里记着什么"。例如 t 之后才导入的旧会话、t 之后才运行的 dream 都会影响 t 的答案。"当时所知"的视图（例如按 `ts ≤ t` 的日志前缀重放）不在本节范围内，另开任务。

- **主结果。** recall 结构过滤里的 `state = active` 换成两个条件：种子没有撤出；有一段满足 `from ≤ as_of < to`（缺 `to` 视为无穷）。每颗种子至多一段成立。返回这段所属版本的内容、性质、`realm`、引用和 `version`，另附 `validity: {from, from_ref, to?, to_ref?, basis, order_conflict?}`，`from_ref`、`to_ref` 写成第 2 节格式的引用。于是被 `invalidate` 关闭或被 `update` 取代的旧内容，在它成立的时刻仍能召回。检索和 `kinds`、`realms`、`trusts`、`statuses` 过滤都作用于这段的版本；`ingested` 按产生这段版本的记录的 `ts` 过滤。
- **激活条件。** 按这段版本的 `conditions` 求值。上下文的 `now` 仍是本次 recall 的 trace `ts`（第 3 节），不改成 `as_of`（12.8 D11）：条件的 `time` 原子回答"什么时候该想起它"，有效期回答"它什么时候成立"，两者不同。求值顺序里用到的 seq，取最后设定这段版本条件的那条记录。
- **原文栏 `observed`。** 给了 `as_of` 时，只返回 `et ≤ as_of` 的 observation，即那一刻已经说过的话；有 `occurred_at` 的项附上它。原文栏的其余规则不变（第 3 节）。
- **其他栏。** `others`、`habits` 两栏以及 manas / audited 用的信念集仍按当前状态，不受 `as_of` 影响（12.8 D10）。
- **没有有效期的种子。** 不会出现。每颗种子至少有一条来源 observation，`et` 总有值（缺 `occurred_at` 时取 `ts`），按 12.2 总能推出段。旧日志的 observation 都没有 `occurred_at`，所以它们的种子 `basis` 为 `ingested`：区间只说明记忆何时得知，不说明事情何时发生。调用方据 `basis` 区分两者。
- **同时开着的多个值。** mempalace 的一个弱点是同一主语加谓词可以同时开着多个值，这里同样可能：两颗独立的 naming 种子（"住在北京""住在上海"）都开着时，`as_of` 两颗都返回。本节不自动关闭。关闭一颗种子的段只能经 dream 的 `update` / `invalidate` 并遵守第 5 节的规则，投影不按内容猜测。`self/0`、`other/0` 有结构化的 `aspect`，以后可以据此提示冲突（12.8 D12）。
- **trace。** 给了 `as_of` 时，recall 请求（`query_digest` 的输入，第 3 节）加上 `as_of` 字段；缺省时请求不变。trace 项仍记 `(seed_id, version, 结果)`，`version` 是返回的那段的版本，可能低于当前版本。trace 不记段。
- **影响。** `as_of` 是调用方给的参数，只用于过滤，不进投影，重放不重新执行 recall（第 3 节），重放确定性不受影响。点名旧版本的 trace 按已有规则进入 purge 级联，旧版本号不触发第 6 节版本检查的污染判断。不涉及裁决，也不需要新的 ruleset。

**对 LongMemEval 两类题的用法（推断，未验证）。** 宿主把每个会话的日期写成 `occurred_at`，把提问日期作为 `as_of`。知识更新题取 `as_of` 时成立的那段；时间推理题从 `validity` 和原文栏的 `occurred_at` 读出各条的时间。效果要等实现后在第 3 阶段评测中测。

#### 12.5 时间只取日志里的值

本节用到的时间只有两种来源：日志头的 `ts` 和 observation 的 `occurred_at`。查询里的 `as_of` 是调用方给的参数，只用于过滤，不写进投影。重放、verify 和段的推导都不读墙钟。mempalace 的 dynamics 按墙钟计算衰减，同一份数据在不同时刻重放会得到不同结果，本规格不采用这种做法。第 3 节 recall 的 `now` 仍按原规则取 trace 的 `ts`。

#### 12.6 向后兼容、`schema_version` 与 ruleset

- **任何已有日志的重放结果都不变，不需要新的 ruleset 编号。** 理由有四条：(1) 已有日志都没有 `occurred_at`，记录都是 `schema_version` 1（12.1）；(2) 段只是读视图，裁决、trust、上限、switch、回滚、撤回和 purge 的规则都不变；(3) 段不进规范化导出，`seed.schema.json` 里保留的 `valid_at`、`invalid_at` 仍不写出，v0、ruleset 0 和 ruleset 1 日志的导出哈希都不变；(4) 不带 `as_of` 的 recall 逐字节不变。实现须带回归测试：旧日志在新代码下重放，导出哈希不变。
- **`schema_version` 与 ruleset 是两回事。** `schema_version` 升为 2（12.1，D15）是记录格式的版本，让旧读取方按第 1 节干净地拒绝新日志；ruleset（11.1）限定的是会改变重放结果的规则。本节不改变任何规则的重放结果，所以只升前者。
- **只有读视图是追溯的。** 任何日志都能推出段（缺 `occurred_at` 时按 `ts`），所以旧日志也能用 `as_of`，只是 `basis` 为 `ingested`。这与 11.1 的追溯变化不同：没有裁决被改判，verify 不会因此报新的不一致。
- **检查点。** 投影的派生状态多出了段、`erased` 列表和撤出判定（含旧版本的内容），`CHECKPOINT_FORMAT` 须升级，旧检查点随之丢弃。检查点只是缓存。第一片已因 `schema_version` 2 把它升到 `/5`：恢复时不再解析检查点覆盖的行，所以 12.1 之前的代码必须因格式不符丢弃新检查点，回到完整读取，再按第 1 节拒绝版本 2 的记录。
- **什么时候才需要 ruleset 2。** 以后如果让 `et` 参与判定（例如 `contradiction.order` 改按 `et`），或者把段写进导出，重放结果就会变，须按 11.1 的做法用新的 ruleset 编号限定。
- **教义对应。** 本节不新增教义术语的映射，`docs/fidelity-table.md` 不变。

#### 12.7 向量

`vectors/time.json` 由 `test/time-vectors.test.ts` 读取，让 TS 实现逐条核对，三组都已核对。内容：
- `event_time`：`occurred_at` 早于、等于、晚于 `ts` 以及缺省时的 `et` 和 verify 结果；
- `timeline`：新建（取 `occurred_at`、缺省时取 `ts`、多来源取最早、同时取较小 seq）、强化、supersede 的半开边界、更正、`invalidate` 有无新证据、低可信度证据不定边界、user 种子的边界只取 `contradicts`（无关的 typed 证据不定边界）、`order_conflict` 与边界相等、`invalidate` 被反序证据抹掉（`erased`）、撤回撤出、撤回后回滚（重新判定，不再撤出）、回滚、连续更新，每例带若干 `as_of` 探测点；
- `observed`：给了 `as_of` 时原文栏是否返回某条 observation。

#### 12.8 已定（2026-12-08 用户按推荐采纳）

D1–D12 是本节最初提出的取舍，D13–D16 是第一轮审查补出的取舍，全部按推荐答案采纳。

- **D1 字段名。** observation 的事件时间叫 `occurred_at`；recall 结果里的端点叫 `validity.from` / `validity.to`；`seed.schema.json` 保留的 `valid_at` / `invalid_at` 不启用。
- **D2 精度与时区。** 只记一个 UTC 毫秒时刻，不记原时区，也不记"只知道日期"这类精度。第 3 阶段评测若需要按日比较，再加可选的 `occurred_precision`（只加字段，不改已有含义）。
- **D3 `occurred_at` 晚于 `ts`。** 写入方拒绝，verify 报 `bad_occurred_at`，重放当作缺省；不在写入方把它悄悄压到 `ts`。适配器在写入前自行处理（压到当前时刻或省略）。
- **D4 有效期只由投影推出。** dream 不能写时间，内容里说的时间（"去年三月"）不变成结构化时间。以后若要所述时间，只作为 `hypothesis` 级附注显示，不参与 `as_of`。
- **D5 段不进导出，不需要新 ruleset。** 段由日志确定地推出，由向量和实现测试覆盖；全部旧日志的导出哈希保持不变。
- **D6 没有合格新证据的 `update` 算更正**，不一律当 supersede（否则措辞修改也会切出边界）。需要明确区分"更正"和"变化"时，以后再给 dream 改动加一个受规则约束的字段。
- **D7 边界 T 取合格新证据中最早的 `et`**，不取 dream 记录或 switch 的 `ts`，也不取最晚的 `et`（12.3）。
- **D8 撤回时撤出整颗种子**，不只去掉依赖被撤回来源的段；撤出跟着当前状态的撤回判定走（12.2 第 4 条，见 D16）。
- **D9 `contradiction.order` 仍按 seq**，用 `order_conflict` 和 `erased` 标出反序；建议宿主先导入历史。改按 `et` 需要 ruleset 2，第 3 阶段评测若显示这种情况常见再开任务。
- **D10 `as_of` 只作用于主结果和原文栏。** `others` 栏、`habits` 栏和 manas 按当前状态；他者画像和自我信念的历史视图另开任务。
- **D11 条件求值的 `now` 不改成 `as_of`**（12.4）。
- **D12 多个值同时开着时不自动关闭。** 以后可以对 `self/0`、`other/0` 中同一 `aspect` 同时开着的多个值给出提示，只提示，不改段。
- **D13 user 种子的边界只从 `contradicts` 取**（12.2、12.3）。`evidence` 里另加的消息不定边界，所以 dream 不能借塞进无关消息来选 T。
- **D14 `as_of` 只看有效时间**：回答"按现在所知，t 时成立的是什么"，不回答"t 时记忆里记着什么"（12.4）。后者另开任务。
- **D15 `schema_version` 升为 2**：`occurred_at` 只出现在版本 2 的记录里，旧读取方按第 1 节拒绝新日志（12.1、12.6）。
- **D16 撤回和回滚按第 7 节处理**：回滚后按恢复出的来源和新建者重新判定撤回，保留的段因此能重新成立；回滚新建同样按这套规则（12.2 第 4、5 条）。

---

## English

"Must" and "must not" are normative.

### 1. Log record (`log-record.schema.json`)

**Layout.** One directory per namespace (`ns`, a lowercase slug). The log is split into segments `000001.jsonl`, `000002.jsonl`, … (six digits, from 1). Files are UTF-8 without BOM, LF line endings, one record per line. A record's 1-based line number inside its segment is what citations point to and never changes once written.

**Strict reader.** Every line goes through the strict reader before schema validation. It must reject duplicate keys (compared after unescaping), non-integer numbers (fractions, exponents, `-0`), integers beyond ±(2^53−1), lone surrogates, nesting deeper than 32, a BOM and trailing data; lines over 1 MiB are rejected before parsing. See `vectors/strict-json.json` and `src/strict-json.ts`. Fractional quantities are stored as integer per-mille (0–1000).

**Line shape.** A live record is `{"header", "salt", "payload"}`; a purged record is `{"header", "purged": {"by": <seq of the purge record>}}` (section 6).

**Canonical form.** Every line of a segment must be exactly the UTF-8 bytes of the JCS canonical form (section 2) of its object, followed by LF. Writers always write it that way. Hashes and `payload_commit` cover JCS forms only, so byte edits that leave the parsed value unchanged (key order, whitespace, how an escape is spelled, e.g. `\u001f` to `\u001F`) are caught only by this rule: verify compares every line and reports `non_canonical_line` when it differs (section 2).

**Header fields.**

| Field | Rule |
|---|---|
| `schema_version` | The allowed set is `{1, 2}` (12.1). Writers write only the current version, 2; old logs holding only version-1 records read as before |
| `seq` | Starts at 0, increases by 1 within the namespace, continuous across segments |
| `ts` | UTC, millisecond precision, fixed width `YYYY-MM-DDTHH:MM:SS.sssZ`. The writer keeps it non-decreasing: if the wall clock goes back, it reuses the previous `ts` |
| `type` | `observation` `perfume` `trace` `retract` `check` `dream` `switch` `purge` `config` |
| `ns` | Matches the directory |
| `payload_commit` | Section 2 |
| `prev` | `hash` of the previous record; `null` when `seq = 0`. The first record of a segment points to the last record of the previous one |
| `hash` | Section 2 |

**Nine payload types.** Principle: the log stores only what replay cannot recompute. Values that follow deterministically from the log (`trust`, `realm`, `valence`, `status`, the effect on seeds) are not stored; replay recomputes them.

- `observation`: verbatim input from a sense adapter, with `channel` (`user` `tool` `file` `web` `model`), `session` and `content`, plus optional `input_mode`, `message_id`, `reply_to` and `source`, and `occurred_at`, allowed only in records with `schema_version` 2 (12.1).
  - Only host-side sense adapters write observations, taking the data from the host's own session record. The agent-facing API (MCP included) offers no way to write one, and user-channel data must never be relayed through the agent.
  - `channel` is classified by where the content originated, not by transport: a web page fetched by a tool is `web`. The `model` channel records what the agent itself said.
  - `input_mode` (adapter-filled, meaningful for the `user` channel): `typed` means the user typed it; the other values are `pasted`, `forwarded`, `attachment` and `unknown`; absent means `unknown`.
  - The `user` channel requires `message_id`. `reply_to` is the host's record of which `confirm_request` this message directly answers, decided only by the structure of the host UI (under which request the user answered), never inferred from the message content; several pending requests are answered independently.
- `perfume`: `input` is the caller input verbatim (section 4). `activity` records the trigger: `turn` or `tool_call`, the session, and the host-filled context: `sources`, `recalled`, optional `sources_truncated` and `source_floor`, and the trust `ceiling` fixed at write time, see section 4. `computed` holds non-replayable results: importance (per-mille) with `importance_fn` (`name@version`); the optional `contradicts` with `contradiction_fn` is informational in v0 and changes no seed.
- `trace`: activation record with outcomes and ids only (seed id, version, outcome, whether manas re-ranked it); no query text and no seed content, so it cannot reproduce the recall context. Recall outcomes are `activated` / `hit_not_activated` / `budget_exhausted` / `seed_cap_exceeded` / `conditions_invalid` (section 3); perfume and dream traces use `written`. `query_digest` = `sha256(raw bytes of this record's salt ‖ UTF-8(JCS(recall request)))`; it is in the payload, not the header, and is purged with it. The recall request is defined in section 3, "Trace". Traces are purgeable and reached by cascades (section 6). Rate-limited per namespace; excess traces are merged into one count record with `coalesced` (section 3).
- `retract`: withdraws an observation or perfume (`target` seq) with an enumerated reason and no free text. Nothing is deleted; on replay the retracted record no longer has any effect. Written only by the host on the user's request; MCP never exposes it. A retract whose `target` is anything but an observation or a perfume (a config, say), or is not earlier than the retract itself (`target` must be below its own seq), is invalid and has no effect; verify reports `bad_retract_target`.
- `check`: host-side verifier and detector records, written by the host and never taken from dream output. There are four kinds: `relevance` (route A relevance verification), `contradiction` (contradiction verification when changing a user seed), `confirm_request` (route B request to the user, naming and binding the proposal) and `confirm_verdict` (route B detector result). See section 5.
- `dream`: one consolidation batch, with the trust `ceiling` fixed at write time (sections 5 and 7). A batch without changes (empty `changes`) must still use the host-assigned `batch_id`: a whole-batch `batch.ids` rejection is shown by marking every change rejected, and an empty batch has no change to mark, so a model-given id must not reach the log through one. So an empty batch with ids that do not follow the rule is refused by the writer and reported by verify as `duplicate_batch` (`verifyBatchIds`); an empty batch itself is allowed (a consolidation that proposed nothing), so there is no `minItems`.
- `switch`: applies changes of a dream batch, or rolls a switch back (section 7).
- `purge`: privacy deletion (section 6). One purge may be a chain of several records.
- `config`: host settings replay depends on: verifier and detector allowlists, and the importance threshold. Each `config` record takes effect for every later record and replaces the previous one; replay reads only the effective config in the log, never settings from elsewhere. Before any `config` record, the verifier allowlist is empty and the threshold is above any importance (fail closed). In v0 `detectors` is record-only: confirmation is deterministic, the rules accept only `code-match@1` and never read this field. Neither purgeable nor retractable. Only the host writes `config`, from its own configuration: MCP never exposes it, and no automated flow that reads untrusted content may trigger it. A log normally starts with a `config` record.

**`schema_version` and migration.** Writers write only the current version. Readers accept records up to the highest version they know and must refuse anything newer (fail closed). Older payloads are converted step by step by migration functions `v(n) → v(n+1)` at projection time, in memory only; the log is never rewritten (purge is the one exception). Hashes are always computed over the record as written, so one chain may mix versions. When a new version ships, the schema's constant becomes the set of accepted versions.

### 2. Canonicalization and hashing (`src/jcs.ts`, `vectors/`)

- **Canonicalization**: RFC 8785 (JCS). Keys sort by UTF-16 code units, strings are escaped as ECMAScript `JSON.stringify` does, numbers use ECMAScript number serialization, and non-finite numbers and lone surrogates must be rejected. The log holds only integers within ±(2^53−1), so implementations in other languages never meet float-formatting or large-integer rounding differences.
- **Salt**: 16 random bytes per record from a CSPRNG, stored as 32 lowercase hex characters in `salt`.
- **`payload_commit`** = `sha256(raw salt bytes ‖ UTF-8(JCS(payload)))`, lowercase hex. The salt stops precomputed-table attacks on low-entropy content such as phone numbers or names.
- **`hash`** = `sha256(UTF-8(JCS(header without its hash member)))`. The chain links headers only; payloads are bound through `payload_commit`, so the chain stays intact after a purge removes payload and salt.
- **Citation**: `<ns>:<segment>#L<start>-L<end>@<sha8>`, e.g. `demo:000001.jsonl#L3-L3@0316a3ee`. Lines are 1-based with no leading zeros. For one line, `sha8` is the first 8 lowercase hex characters of that record's `payload_commit`; for a range, the first 8 hex of sha256 over the lines' `payload_commit` hex strings joined with LF. A `sha8` that does not match is reported as `mismatch`.
- **Citation results**:
  - `bad_citation`: malformed, including start > end and leading zeros;
  - `not_found`: namespace, segment or line missing;
  - `mismatch`: sha8 differs;
  - `purged`: sha8 matches but the range contains tombstones, listed by line;
  - `ok`.
- **Whole-log results** (each with segment and line):
  - `chain_broken`: `hash`, `prev` or `seq` wrong;
  - `payload_mismatch`: a live record's `payload_commit` does not match its salt and payload;
  - `unauthorized_tombstone`: a tombstone without authorization (section 6);
  - `incomplete_purge`: a record named by a purge is still live;
  - `cascade_mismatch`: on the log after the purge, `targets ∪ cascade` is not closed: a live record still points at it under the cause rules (section 6);
  - `cascade_unverifiable`: informational, not an error: the lineage replay met an ambiguity it cannot decide, so whether this purge removed everything cannot be proven after the fact; the records involved are listed (section 6). Records proven missing are reported as `cascade_mismatch`, naming them: those proven by a seed's version accounting, and those proven by the total pigeonhole check over the seeds one record uses (section 6, "version check"; no check over subsets is made, so not every provable gap is reported); the undecidable remainder is reported additionally as `cascade_unverifiable`;
  - `verdict_mismatch`: a recomputed dream verdict differs from the stored one (section 5);
  - `duplicate_batch`: a `batch_id` repeats within the namespace or is not the host-assigned sequence value, and the writer did not reject that batch as a whole (section 5);
  - `bad_retract_target`: a retract names a record that is neither an observation nor a perfume, or one that is not earlier than the retract;
  - `bad_occurred_at`: an observation's `occurred_at` is later than its own header `ts` (12.1). It points at that line only and has nothing to do with the hash chain; replay treats the field as absent;
  - `non_canonical_line`: the line parses but is not the JCS canonical form of its object (section 1). The record's own hash and commit can still be checked, so it is read as usual and only the line is reported;
  - `ceiling_too_high`: a logged trust ceiling (a perfume's `activity.ceiling`, a dream's `ceiling`) is above the lowest trust over the inputs still resolvable in the log prefix (tombstones skipped; sections 4 and 5);
  - `bad_switch_change`: a switch lists as `applied` a change the rules do not let take effect (a rejected change, a `pending` change without its confirmation, evidence no longer valid, a target at another version or already existing, a `change_id` the dream does not have, a change listed twice), or a rollback lists as `applied` a seed it may not roll back (section 7). Only where a purge can have changed this very judgment is the result not reported and the entry listed as a check that could not be made: the change's own evidence was purged; its confirmation chain (the confirm_verdict, its request and reply) was purged; or, for a target's version or existence and a rollback's seed, an earlier perfume or dream was purged. Any other purge (say, of an unrelated observation) leaves the check in force.

  A projection-dependent check that cannot be made (a verdict whose inputs were purged, a lineage a purge made uncertain, a switch entry a purge may explain, the ceiling of a record an unfinished purge leaves live) is listed beside the results, each with its reason. No results with such entries present does not mean "checked and clean". A verify run with the log-layer checks only (no projection) lists one such entry too: the projection checks were not run.

### 3. Activation-condition language (`condition.schema.json`)

**Grammar.** The normative form is a JSON tree; the EBNF in the Chinese section above describes the same grammar: `all` (AND, 1–16 children), `any` (OR, 1–16), `not`, and the atoms `ns`, `session_tag`, `task_type`, `time` (`from` / `to`), `keyword`, `entity`. Depth ≤ 8, at most 64 nodes, tokens 1–128 characters with a non-empty matching form (see below; a token made only of default-ignorable code points is rejected, in code, since the schema cannot express it). A seed's `conditions` list has at most 16 entries, ANDed; an empty list means unconditional. Depth is checked in code before schema validation (the strict reader also caps nesting at 32).

**Evaluation.** `eval(cond, ctx)` is pure, always terminates and returns only `true` / `false`. The context `ctx = {ns, session_tags[], task_type?, now, query, entities[]}` is supplied by the host at recall time. `now` is the `ts` of the trace written for this recall, never the wall clock. Query text beyond 8192 code points is not matched. Conditions are evaluated only at recall time and the outcome is recorded in the trace; replay never re-runs recall, so the context need not and cannot be reproduced from the log.

| Atom | True iff |
|---|---|
| `ns` | equals `ctx.ns` |
| `session_tag` | its matching form is among the matching forms of `ctx.session_tags` |
| `task_type` | its matching form equals that of `ctx.task_type`; false when the context has none |
| `time` | `from ≤ now < to` (a missing bound is open) |
| `keyword` | keyword and query are both taken to their matching form. A keyword whose matching form is all ASCII alphanumerics must occur as a whole word (neighbors are not ASCII alphanumerics); any other keyword matches as a substring (for scripts such as Chinese that do not separate words) |
| `entity` | its matching form is among the matching forms of `ctx.entities` (entity extraction is not part of the language; the set is an input) |

A missing context value makes its atom false; `not` still negates in two-valued logic.

**Matching form (NFKC_Casefold, Unicode 15.0).** The `keyword`, `entity`, `session_tag` and `task_type` atoms, and the query, entities, session tags and task type of the context, are all compared through one matching form, Unicode's `toNFKC_Casefold`: take NFD, replace each code point with its NFKC_Casefold mapping (`NFKC_CF` in DerivedNormalizationProps), then take NFC. `NFKC_CF` includes compatibility decomposition and full case folding (no Turkic mappings), and maps Default_Ignorable_Code_Point code points (soft hyphen, zero-width characters, variation selectors, bidi controls, ...) to nothing. The per-code-point table is pinned to Unicode 15.0.0, generated by `src/conditions/generate-fold.py` into `src/conditions/fold-15.0.json`, and its hash is fixed by `test/conditions-fold.test.ts`. NFD and NFC use the runtime's data; under Unicode's normalization stability policy the canonical decompositions of code points assigned in 15.0 never change, so for 15.0 characters the result does not depend on the runtime version. The form is stable: `form(form(s)) = form(s)`. So Σ, σ and ς are one letter; ß, ẞ and ss are one form; İ folds to i plus U+0307 and ı does not fold to i; fullwidth letters, ligatures and NFC / NFD spellings all unify; U+037A U+0301 gives U+0020 U+03AF. `ns` is already a lowercase ASCII slug and is compared by code points. Vectors are in `test/conditions-eval.test.ts` and `test/conditions-fold.test.ts`.

**A consequence of full folding (decided and accepted).** Whether a keyword must match as a whole word depends on whether its matching form is all ASCII alphanumerics. A keyword with ß can fold to pure ASCII: `straße` has the matching form `strasse`, so it matches as a whole word: it matches `die Straße` but no longer the compound `Straßenbahn`, and `not keyword "straße"` is true for the query `Straßenbahn`. Other spellings that fold to ASCII (fullwidth letters, the Kelvin sign, ligatures) behave the same way. Vectors are in `test/conditions-eval.test.ts`.

**Effect on existing logs.** A token whose matching form is empty (made only of default-ignorable code points) is now rejected at parse time. A dream change written under the old rule with such a token in its conditions becomes `conditions.invalid` on replay, and the projection changes accordingly. No real logs exist yet, so `schema_version` is unchanged.

**`not` does not fail closed.** `not` negates in two-valued logic, so any miss (two spellings of the same text that are not unified, or a context value that is absent) becomes a false activation under `not`, e.g. `not keyword "Σ"` against `ΟΔΟΣ`. That is why all four text atoms and the context share one matching form; spellings it does not unify (ı vs i, text with a space inserted) still behave this way.

**Malformed query.** Lone surrogates in the query are replaced with U+FFFD before truncation and evaluation, so half an emoji cannot fail a whole recall. Malformed conditions are still rejected, and so are lone surrogates in the other context fields (session tags, task type, entities).

**Evaluation budget.** One recall spends at most 2 × 10⁷ work units on condition evaluation; a host may set a lower limit, never a higher one. A unit is one node visit or one substring-search step. Recall evaluates seeds one by one in a fixed order and charges each seed its actual work. The order is by evaluation tier, then by the seq, ascending, of the record that last set the seed's current activation conditions: the perfume that created it when its conditions were never changed, otherwise the switch (applying a dream change) or rollback that last took effect on it. Within one record, a switch goes by the change's position in the dream's `changes`, a rollback by the seed's position in its `applied`. Reinforcement does not change conditions and does not change this order. The order is derived by replay, never from a declared field; so a later dream that rewrites an old seed's conditions with `update` goes after every seed whose conditions were set before it, instead of inheriting the old seed's first seq. The evaluation tier is the lower of two: the content tier, from projected trust (`user`; `tool` / `file` / `web`; `model`), and the condition-author tier, the writer of the seed's current activation conditions. A seed whose conditions were written or last changed by a dream (or any writer that is neither the user nor the host) is evaluated in the lowest (`model`) tier; so is one whose condition author cannot be derived; a seed without conditions is not affected. In the v0 log only dream changes can write conditions (the perfume input has no conditions field and perfume seeds always have none), so every seed with conditions is in the lowest tier. A dream that copies a user message verbatim (content derived as user/fact; a verbatim promotion also yields user/fact) therefore still evaluates after the user's facts as long as it carries conditions of its own. Neither a field the writer declares nor the retrieval ranking (which content can push) is used. Results are still returned in ranking order, independent of the evaluation order.

**Per-seed cap.** One seed may spend at most `max(floor(limit / 16), 65536)` units (1,250,000 at the default limit). A seed stopped at the cap while the recall has more than the cap left is treated as "conditions false" (not activated, also under `not`), the trace records `seed_cap_exceeded` (distinct from "budget exhausted"), exactly the cap is charged, and later seeds are evaluated as usual. When no more than the cap is left, the budget rule below applies. One sixteenth means that even when every candidate is adversarial, one recall still evaluates 16 seeds; the floor of 65,536 is enough for four failing substring searches over an 8192-code-point query. Lowering the budget lowers the per-seed cap too: below a limit of about 1,048,576 the cap is the 65,536 floor, and on long CJK queries an honest condition with eight or more failing substring keywords is cut as `seed_cap_exceeded` (not activated, distinguishable in the trace); at the default limit it is not. The cap is derived from the limit when the budget is created and held in a private field; no parameter can raise it.

When a seed crosses what is left of the budget, evaluation stops at that step: that seed and every later seed of the recall are treated as "conditions false" (not activated, also under `not`), and the trace records "budget exhausted" (`budget_exhausted`). Each seed's outcome therefore depends only on the seeds, the context, the order and the limit. The evaluation side is `createRecallBudget` / `evaluateSeed` in `src/conditions`. Budgets can only be created by `createRecallBudget`, their limit cannot change after creation, and `evaluateSeed` rejects any other object.

**Trace.** Every recall leaves a trace in the log (`TracedRecall` in `src/recall/trace.ts`). A one-recall trace record (no `coalesced`) has `op: "recall"`, `session`, `mode`, `query_digest` and `items`: one item per candidate, in evaluation order, with only the seed id, `version` and outcome (`activated`, `hit_not_activated`, `budget_exhausted`, `seed_cap_exceeded`, `conditions_invalid`); no query text, seed content or score.
- **Time.** The host clock is read once per recall; call the reading c. The later of c and the last record's `ts` is both the condition context's `now` and the trace record's `ts`. If another record with a later `ts` is appended while retrieval runs, the trace's `ts` moves up with it (`ts` never goes backwards) and is then later than `now`. The rate limit runs on c, not on `ts` (below). The clock is injectable, which is how tests get byte-identical logs.
- **Recall request** (the input of `query_digest`) = `{mode, query, session_tags, entities}`, plus `task_type` when given. `query` is the query the conditions saw: lone surrogates replaced by U+FFFD, cut to 8192 code points; `session_tags` and `entities` default to `[]`. Neither `ns` (the record's namespace) nor `now` (the record's `ts`) is included. `query_digest` uses this record's own salt, under the same salt rule as `payload_commit`: whoever holds the salt can still guess low-entropy queries one by one, so traces are purgeable, and the query text is never written to the log.
- **Purge.** A trace holds ids only and restates no content. When a seed is affected, the traces that name it (coalesced records included) join the cascade (section 6), and their payload goes, `query_digest` with it. Held traces not yet written are not in the log, so no cascade reaches them; the writing side makes up for it: before a coalesced record is written, the projection is brought to the end of the log and only items for seeds it still has, at a version not above the current one, are kept (a seed a purge affects disappears from every replay, section 6); the counts stay. A projection made stale by a purge is refused and the held traces are kept until the host writes them with a replayed projection. If a purge is written while retrieval runs, that recall fails and writes no trace (its result may name purged seeds). So no trace written after a purge names a purged seed.
- **Rate limit.** Per namespace, when 60 one-recall trace records (traces without `coalesced`, tombstoned traces included, and records whose `ts` is ahead of c too) already have `ts` after c − 60,000 ms, this recall's trace is not written on its own but merged into a pending coalesced record held in memory. That record is written, before the recall's own trace, by a recall whose c is at least the earliest c among the merged traces plus 60,000 ms, or whenever the host calls `flush` (it should before closing the writer). So, by the host clock, a window gets at most 60 one-recall records plus one coalesced record. The count is read from the log, so a restart does not reset it. The "plus one" holds only for one long-running writer process: the pending coalesced record lives in memory, and every one-shot CLI process (`palmanas recall`) writes its own before it exits, so a host that runs the CLI more than 60 times a minute can get several coalesced records in one window.
- **Write failures.** When the trace cannot be written (the writer is closed, has failed, or has an unfinished purge), recall throws and returns no result: no result without its trace. A due coalesced record is cleared from memory only after it is written, so a failed write loses no counts.
- **Coalesced record** (with `coalesced`): `op: "recall"`, `mode`, `items`, `coalesced: {count, from_ts, to_ts, dropped?}`; no `session` and no `query_digest` (it stands for several recalls). `items` lists the distinct `(seed_id, version, outcome)` in first-seen order, each with `count` (how many merged traces had it), at most 256; items first seen after that only add to `dropped` (occurrences left out; absent when none). `count` is the number of merged traces, `from_ts` / `to_ts` the earliest and the latest of their `ts` (concurrent recalls can start later and finish earlier, so arrival order is not used).
- **Known limits.** The pending coalesced record is only in memory: if the process dies before it is written, those counts are lost (one-recall traces are written before recall returns and are not affected). Once the log has a record with a `ts` ahead of the clock (the host clock set forward and back again, or a writer passing a future `at` to `appendTrace`), every later record's `ts` and every recall's `now` stay at that time until the host clock catches up, and time conditions are evaluated against it. The rate limit keeps running on the clock and counts the future-dated records in every window until the clock is a window past them, so meanwhile there are fewer one-recall records and one coalesced record per clock window; the bound holds.

**`alaya.activated()` is not a recall entry point.** It evaluates every seed without a budget (`evaluateConditions`) and is only for tests, debugging and host-internal checks; it must not serve agent-facing recall. In phase 2a, recall evaluates through `evaluateSeed`.

**Explicit exclusions.** No arbitrary code, regular expressions, scripts or function calls; no LLM deciding whether a condition holds; no reading of the wall clock, network or files. Any of these would make replay non-deterministic. Adding an atom requires a new `schema_version`.

**Observed column (`observed`).** A recall query may carry `observed`: `off` (the default), `also` or `only`. Absent or `off`, no observation is read and the result and trace are byte-identical to the same query without the field. `also` returns an `observed` column besides the seed results; `only` returns the column alone and retrieves and evaluates no seed (empty seed results, no budget spent); the host's `habits` and `others` columns do not run then either.
- **Granularity and content**: per record. Candidates are the observation records live at retrieval (neither retracted nor purged), one item each: `seq`, `session`, `channel`, `trust` (derived from the channel, section 4: channel `user` is `user` only when `typed`), `ts`, the verbatim `content`, `citations` (the record's own citation only), `score`, `status: "observed"` and `label` (`observed: the log recorded this verbatim (channel …, source trust …); not established as fact`). An observed item is neither a seed nor a belief: `status` is always `observed`, never `fact`. The query's `trusts` filter by derived trust and `ingested` by the record's `ts`; `kinds`, `realms` and `statuses` apply to seeds only. At most `limit` items, in retrieval order.
- **Retrieval**: the same BM25 as seeds (`bm25@1`); with the host's vector cache, RRF fusion by the same rules as seeds (`user`-tier keyword hits ahead of every other candidate, ordered among themselves by 1/(60 + keyword rank) + 4/(60 + vector rank)). Observations are cached under `#<seq>`, which no seed id can be, and kept only while the observation is live. The column shares the seed side's allowance: one recall still sends at most 256 texts to the embedder in all (the seed side first; the section 11.12 limit is unchanged). Observation vectors and seed vectors share the cache's `maxEntries`, so with a large corpus they push each other out of the cache. A host-supplied seed retriever is not used for the column.
- **Retract and purge**: the column's retrieval, like the seeds', finishes before fresh snapshots are taken: a record retracted during retrieval is not returned; a purge written during retrieval leaves the projection stale, and recall throws `ProjectionError`, returning nothing and writing no trace. Inside retrieval the same check runs before the query is embedded and before every send of record text to the embedder: a record retracted during an earlier wait is not sent, and a projection a purge made stale fails the recall at once, with nothing more sent; a batch already handed to the embedder cannot be taken back. Plain recall sees only records the host has applied to the projection it passed. Through `TracedRecall` (MCP included), the projection is brought up to the writer's log after the seed retrieval and the column's retrieval each complete, and before each of those sends, so all of this holds there too; the column then takes only records already in the log when the recall started. On that path the habits and others columns, the manas ranking and its references, the audited evidence and the versions of the returned seeds are read from the caught-up projection, so they may include what was written or changed during the wait (a habit a `switch` created, say), as plain recall reads its live projection.
- **Budget and trace**: the column evaluates no condition and spends no budget. The returned trace carries `observed`: the mode, the retriever name, pool size, candidates, dropped and the returned seqs, never content. The trace record written to the log names no observation (`items` lists seeds only) and holds no content; when `observed` is not `off`, the recall request (the input of `query_digest`) also has the `observed` field, and without it the request is unchanged.

**Query sanitizing (retrieval only).** Agents often paste a whole system prompt, instructions or history into the recall query; retrieval then ranks on that boilerplate and the question at the end is lost. Recall therefore retrieves by a shorter text chosen by a deterministic rule (`sanitizeQuery`, `src/recall/sanitize.ts`), with no model:
- Lengths are code points (not UTF-16 units). A repaired, truncated query of at most 200 code points is used as it is.
- Longer: the last question, i.e. the last sentence that ends with `?`, `？`, `﹖` or `؟` and holds a letter or digit (`last_question`); else the last sentence holding a letter or digit (`last_sentence`). When the chosen sentence's line, from its start to the end of the sentence, is at most 250 code points, the text before the sentence on that line is kept with it; a chosen sentence longer than 250 code points keeps its last 250. Otherwise voice decides, not length: walking back from the chosen sentence, stop at the first sentence that looks pasted (it casts the assistant in a role or gives it orders, `You are`, `You must`, `Act as`, `你是`, `扮演`, or speaks of `the user`, `用户`; it opens with `Always`, `Never`, `Do not`, `Don't`, `始终`, `务必`, `切勿`, `禁止`, `不得`, `一律`; it opens with a clause or rule number, `1.`, `第三条`, a speaker label such as `System:`, a quote mark or `>`; it holds a backtick, a brace or a markup tag), and keep the text from the earliest sentence passed that holds a first-person singular word (English `I`, `me`, `my`, `mine`, `myself`; Chinese `我`, not in `我们`, `我司`, `我方` and the like, or `咱`) to the end of the chosen sentence; with no such sentence, the sentence alone. With no sentence holding a letter or digit, the last 250 code points of the query (`tail`).
- Sentences end at `。！？｡﹒﹗﹖؟` and at line breaks wherever they stand, and at ASCII `.!?` only before white space or the end of the text (`3.14`, `e.g.`, `a?b` do not split); a run of closing marks (`?!`, `。。`) stays with the sentence before it. The chosen sentence is trimmed of white space at both ends. A result equal to the query counts as not sanitized.
- **Retrieval only**: the sanitized text goes to the keyword retriever, the embedder and the observed column's retrieval. The condition context's `query`, the others column and the recall request (the input of `query_digest`) keep the whole query, so sanitizing never changes whether a condition holds, only which seeds are candidates and the order results are returned in.
- **On by default**; the host turns it off with the recall option `sanitize: false`. The MCP tool does not offer the switch. With it on, a query longer than 200 code points that has a shorter last question or sentence retrieves differently than before; queries of at most 200 code points are unaffected.
- When sanitizing changed the text, the returned trace carries `query.sanitized = {rule, from, to}`: the rule and both lengths in code points, never the text. The trace record written to the log is unchanged.
- Vector retrieval status: `unavailable` means only that the embedder failed in this recall (on the query or a probe). When the recall's allowance (256 texts in all) is spent before a list's query could be sent (for example the observed column after the seed side used it all), that list is keyword only as well, but its status is `allowance_exhausted`: not an embedder failure, and the embedder is not marked down.

### 4. `perfume` input, trust ceiling, whole messages and derivation (`perfume-input.schema.json`, `vectors/messages.json`, `vectors/rules.json`)

**Input.** A caller may submit only `content`, `cites` (seqs of observations in the same namespace, at least one), `suggested_kind`, and optionally `used_refs` (citations actually used this turn, for the self-love metric; no effect on derivation). Every `used_refs` citation must name the bound namespace; this is checked syntactically before any lookup and a violation rejects the request, so the field cannot probe other namespaces. A request with any other field, including `trust`, `realm`, `valence`, `status` or any "user confirmed" flag, is rejected as a whole rather than silently ignored.

**Trust ceiling: fixed at write time, only ever lower.** The host computes `activity.ceiling` when the perfume is written and logs it; replay reads that value and never recomputes it. Retracting or purging a source later never raises a logged ceiling. The ceiling is the lowest effective trust over all of the following inputs. Any input whose trust cannot be derived (retracted, purged, an unknown seq or seed, no derived value, `recalled` absent) counts as `model`:
- `activity.sources`: every observation in the agent's context window when perfume is called, not only those added in this turn. If the host does not report it (field absent), every observation of the session so far counts; since a tombstone's session is unknown, **every** purged observation before this write counts as `model`, whatever session it belonged to, including when the session's first observation is itself a tombstone. A host that wants to avoid this downgrade reports `sources`.
- `activity.recalled`: seeds that recall returned into the context, at their trust when the perfume is written. Absent means the host did not report it, and the ceiling is then `model`; an empty list means nothing was recalled.
- `activity.source_floor`: the floor of context the host cannot list. When the context is too large to list, the host sets `sources_truncated: true` and gives the lowest trust of the unlisted part (missing, it counts as `model`); after a context compression, the summary inherits the lowest trust of what it summarized.

**Write gate.** Every seq in `cites` must be an existing, non-retracted, non-purged `observation` in the same namespace (otherwise `cites.invalid`). A perfume whose `computed.importance` is below the threshold of the `config` in effect when it is written is logged but creates or changes no seed; a later threshold change does not affect it. Online perfume can only create or reinforce `naming` seeds; a perfume with `suggested_kind` `self` or `habit` is only logged and becomes dream input.

**Seed ids and reinforcement.** A seed created by online perfume has id `p<seq of that perfume>` (decimal, e.g. `p42`); a seed created by dream has id `<batch_id>.<change_id>`. If an `active` `naming` seed exists whose `content` is code-point-identical, whose derived `trust` and `realm` are equal, **and whose existing sources include every one of this perfume's `cites`**, the perfume reinforces it: `version` goes up by 1 and one `cause` edge is appended. When several seeds qualify, only the one that entered the projection first is reinforced: a seed created by online perfume counts from that perfume's seq, a seed created by dream from the seq of the switch that applied it; the smallest wins. Seeds created by the same switch rank in the order of the dream's `changes` (change ids are host-assigned), never in the order of the switch's `applied`; changes within one switch also take effect in that order. Reinforcement can only restate a seed's own sources, never link the seed to a new record, so an agent cannot bind an arbitrary seed to an arbitrary record (which would make purging that record clear an unrelated seed). `edges` keeps at most 512 entries; further reinforcements only raise the `reinforced` count, and the projection's internal producer set used by purge is never truncated. Otherwise a new seed is created. Online perfume cannot weaken seeds in v0; that takes a `retract` or a dream `invalidate`.

**Whole messages.** v0 does not split sentences. Content counts as verbatim only if both hold:
- after trimming leading and trailing whitespace (U+0009–000D, space, U+00A0, U+3000, U+2028, U+2029), it is code-point-identical to the **entire** trimmed content of the cited observation (no Unicode normalization, no case folding);
- that message is "quotable". This is an allow-list: after trimming, the last code point is either a letter or digit (Unicode general category L* or N*: Lu, Ll, Lt, Lm, Lo, Nd, Nl, No), or exactly one of `。` `.` `！` `!` directly preceded by a letter or digit. Any other ending makes the message unquotable: question marks, ellipses and semicolons in any form, repeated full stops or exclamation marks, emoji, zero-width characters, variation selectors, quotation marks, brackets and so on.

So a question (including one followed by an emoji, a tilde or a zero-width character), the first half of "我住在北京……才怪。", or "Smith is honest." cut from "I do not think Dr. Smith is honest." can never become a fact. Two costs are accepted on purpose: when one user message says several things, none of them is a fact on its own (each stays `interpreted`); and messages ending in quotation marks, brackets or repeated punctuation are not quotable.

**Derivation table** (computed by projection code on replay, with the logged ceiling):

| Field | Rule |
|---|---|
| Effective trust | `user` channel with `input_mode = typed` → `user`; any other `user`-channel input (including absent) → `web`; other channels → the channel. Rank: `user` 4 > `tool` 3 > `file` 2 > `web` 1 > `model` 0 |
| `trust` | For `realm = observed`, the lowest of the cites' effective trust and the logged ceiling; otherwise (`interpreted` or `imagined`, i.e. non-verbatim agent-authored content) always `model`. Dream proposals: see section 5. It can only go down |
| `realm` | `content` is the whole message of one cited observation (above) → `observed`; else, all cited observations come from the `model` channel → `imagined`; else → `interpreted` |
| `status` | `fact` iff `realm = observed` and `trust = user`: the content equals an entire quotable typed user message and nothing of lower trust was in context at write time; otherwise `hypothesis` |
| `valence` | Always `neutral` for acquired seeds in v0. Evidence can only cite observations, so nothing can carry a non-neutral nature in; inheritance along `cause` edges waits for a version that can cite innate seeds |
| `version`, `state` | A new seed has `version` 1 and `state` `active`. Only these raise `version` by one: a reinforcement; a change a switch applies (it is then `base_version + 1`); a rollback (one per seed it lists, a rolled-back creation included). An `invalidate` taking effect and a rolled-back creation make `state` `invalidated`. A retraction does **not** change `version`: retracting an observation makes the seeds resting on it `invalidated` from that point on, and so does retracting the perfume that created a seed; a state a rollback restores is bound by this too (section 7). So one `version` can be seen with two `state`s; the `version` a trace records identifies the content, not whether the seed was active then |

Interpreted content stays a `hypothesis` with `trust` `model` even when it cites user observations: it is the agent's wording and does not mean "the user said this". Recall must return `realm`, `trust` and `status` together; only `status = fact` means "this is the user's exact message".

### 5. Dream changes and promotion rules (`vectors/rules.json`)

**Dream record.** Ids are host-assigned and never taken from any model output: the n-th dream record has `batch_id` `b<n>`, and its changes are `c1`, `c2`, … in order; ids in the dream model's output are discarded. Ids that do not follow this (including a repeated `change_id` within a batch) make the writer reject the whole batch: every change is recorded `rejected` with rule `batch.ids` (`checkBatchIds`). Verify raises nothing for a batch rejected this way; it reports `duplicate_batch` only when bad ids were not rejected as a whole (`verifyBatchIds`). So no model-written text can reach the unpurgeable switch records or seed ids. `range` is the log interval the batch read, `base_seeds` lists the base-projection seeds handed to the dream as input, and `model` identifies the model that produced the proposals (`name@version`). Fields such as `label`, `detector` or `verdict` in the dream model's raw output are discarded before the dream record is built, and the schema does not allow them. Every change (`changes[]`) carries `evidence` (observation seqs, its `cause` edges, at least one):
- `create` and `update` also carry `kind`, `content` and `conditions`;
- `update` and `invalidate` carry `target_content` (the target seed's content at `base_version`);
- route A adds `quotes` and `relevance`;
- changing a user seed adds `contradicts` (contradicting typed user messages) and `contradiction` (seq of the contradiction check record).

**Trust ceiling: fixed at write time, only ever lower.** The host computes `ceiling` when it writes the dream record and logs it; replay reads that value. The ceiling is the lowest trust over everything the batch read:
- every text-bearing record in `range`: an observation at its effective trust; a perfume at its derived `trust` (when verbatim, the lowest of its cites and its logged ceiling; otherwise `model`); dream records and `confirm_request` text are dream-authored and count as `model`;
- any record whose trust cannot be derived (retracted, purged, its cites no longer valid) counts as `model`; records without free text (trace, retract, switch, purge, config, relevance and contradiction checks, confirmation verdicts) do not affect the ceiling;
- every seed in `base_seeds`, at its `trust` at write time (the host chooses them with `runDream`'s `baseSeeds` or the CLI's `dream --base-seeds`, 11.12).

So a batch whose range contains an earlier dream record or confirmation request has ceiling `model`, and therefore cannot use route A (below).

**Per batch, not per change (the user's decision of 2026-11-30; the rule is unchanged).** A batch has one `ceiling`, over its whole range and every base seed; it is not computed for each change from that change's own `evidence` and `quotes`. The dream model reads the whole input of a batch at once, so any lower-trust text in it may have shaped every proposal of the batch, and the records one change cites do not show what influenced it. A per-change ceiling was considered and not adopted. In a batch whose ceiling is below `user`, the host's runner first removes the `quotes` of `self`, `other` and `habit` proposals, so they take route B instead of being rejected by `promotion.route` (11.15). In such a batch, too, an `update` or `invalidate` of a user seed does not take effect on the contradiction check alone: it waits for the user's confirmation (step 4).

A `naming` proposal follows the derivation table: when verbatim, its `trust` is the lowest of its evidence's effective trust and `ceiling`; otherwise `model`. User trust for `self` / `habit` comes only through promotion routes A / B. Route A requires batch `ceiling = user` (below); only route B is not capped by `ceiling`, resting on a code the user types.

**Proposal binding.** A change's "proposal" is `{op, seed_id, base_version, target_content, kind, content, conditions, evidence, quotes, contradicts}` (absent fields omitted). Relevance checks and confirmation requests carry `proposal_commit` = `sha256(raw bytes of that check record's salt ‖ UTF-8(JCS(proposal)))`, so any change of content or target breaks the binding. Contradiction checks carry `subject_commit`, binding exactly what the verifier judged, `{seed_id, base_version, target_content, contradicts}`, without the new content the dream wrote.

**Order of rules** (the first failing rule is reported; `evaluateChange` in `src/rules.ts`):

1. `evidence.invalid`: every evidence seq is a live, non-retracted, non-purged observation.
2. Target: `create.id`: a `create` has `seed_id` = `<batch_id>.<change_id>`. `target.missing`: the target of an `update` / `invalidate` exists and is `active`. `target.content`: `target_content` and `base_version` match the target's current version.
3. `update.kind`: an `update` cannot change `kind` (each seed yields its own kind of effect). `update.sources`: an `update`'s evidence includes every source of the base version; content merged from other seeds requires their sources too.
4. Changing an existing seed (`update` or `invalidate`):
   - Target with `trust = user`: an `update` of a user seed counts as "invalidate, then create", so both ops must meet the conditions for invalidating a user seed. `contradiction.quotes` needs at least one `contradicts` entry, each in the evidence and a quotable typed user message; `contradiction.order` needs every `contradicts` seq to be greater than every source seq of the target (the counter-evidence must be newer than the fact; checked before any verifier runs); `contradiction.check` needs `contradiction` to point to a valid contradiction check record (matching `subject_commit`, other requirements as for the relevance check below, with `label` `contradicts`).
   - **Below a user ceiling, a change to a user seed waits for the user (the user's decision of 2026-11-30).** When the effective ruleset is ≥ 1 (11.1) and the batch `ceiling` is below `user`, a change that passed the three checks above does not take effect on them: the counter-evidence is the user's own words, but the decision to rewrite the seed came from a dream that read lower-trust text. An `invalidate` gets verdict `pending` (route B) instead of `accepted`. An `update` goes on under the create rules as before, except that a `naming` update gets `pending` at step 5 instead of `accepted`; a `self`, `habit` or `other` update needs no new rule, since below a user ceiling step 6 allows only route B anyway (`pending` without `quotes`, `promotion.route` with them). `pending` carries no rule name; the three checks still come first, so a change that fails one of them is rejected with that rule and never becomes `pending`. Under effective ruleset 0 this rule does not apply (11.1).
   - Any other target: `invalidate.trust` / `update.trust` require the lowest trust over `evidence` and `ceiling` to be no lower than the target's `trust`.
   - An `invalidate` that passes is `accepted` (`pending` in the case above); an `update` continues with its new content under the create rules below.
5. `naming`: `accepted`, with nature from the derivation table (including `ceiling`); an `update` that waits under step 4 is `pending` with the same nature.
6. `self` / `habit` (a `create`, or an `update` that passed step 4):
   - `promotion.trust`: every evidence item is a typed user message.
   - No `quotes` and no `relevance` → route B, verdict `pending`.
   - `promotion.route`: route A is available only when the batch `ceiling` is `user` (the batch read nothing of lower trust); otherwise route B only. In such a batch the host's runner first removes a proposal's `quotes` (11.15), so the changes it writes are never rejected by this rule; a change written into a dream record with its `quotes` (an old log, or a writer that does not do this) is still rejected by it.
   - `promotion.quotes` (route A): at least two quotes, each in the evidence and a quotable typed user message; the quotes pairwise differ in `session` and in `message_id`.
   - `promotion.relevance`: `relevance` points to a live `relevance` record with the same `batch_id`, `change_id` and `quotes`, whose `proposal_commit` matches this change's proposal, whose `verifier` is on the allowlist of the `config` in effect both **when that check record was written** and **when the dream record was written** (revoking a verifier voids the checks it wrote earlier) and differs from the dream `model`, and whose `label` is `relevant`; the check record itself must precede the dream record. The same holds for contradiction checks.
   - Everything holds → `accepted`. The route grants the nature: `trust` `user`, `realm` `observed` (hence `fact`) when the content is an entire evidence message, `interpreted` otherwise. This is the only exception to "non-verbatim content is `model`", resting on verbatim typed user messages plus an isolated verifier or the user's confirmation.
7. `habit.*`: a `habit` change (`create` or `update`) that is `accepted` or `pending` is then checked against the section 10 template; if it fails → `rejected`, with the first section 10 rule that fails. The projection runs this step when it computes verdicts (section 10, "Where it applies"); `evaluateChange` covers steps 1–6 only.

**Verifiers (relevance and contradiction).** They run host-side, in model calls separate from the dream, and never see raw untrusted text. The relevance verifier's input is the proposal and the quoted user messages (when the proposal's kind is `habit`, every message of the change's `evidence` instead, in ascending seq order, each a live typed user message, not only its `quotes`: its outcome counts have to be checked against the messages that state the outcomes, which are often not among the quotes, 11.15) and, when the proposal's kind is `other`, the names registered for its `subject`, which are host data placed outside the untrusted data block (11.15); the contradiction verifier's input is the target's current content and the user's contradicting messages and, when the target seed's kind is `other`, the names registered for its `subject`, likewise host data placed outside the untrusted data block (11.15, user decision of 2026-11-30); it never gets the new content the dream wrote for an `update`. The proposal itself, however, comes from a dream that read untrusted text, may have been shaped by it, and may even carry content aimed at the verifier, so it is passed in as data. A verifier guarantees only that it never sees raw untrusted text, not that the proposal is harmless; the safety of promotion and of rewriting user seeds rests on the hard condition of verbatim, entire, typed user messages. Verdicts are written as `check` records and are not re-run on replay.

**User confirmation (route B).** A `pending` change takes effect only after:
1. the host writes a `confirm_request` with `batch_id`, `change_id`, `dream` (seq of the dream record holding the change, lower than the request's own seq), `proposal_commit` (binding the proposal) and `text`. The dream never writes this `text`: the host renders it from the proposal with a fixed template (`renderConfirmText`), and verify checks that it **equals** the template output. The template has one field per line:

   ```
   确认 <batch_id>/<change_id>
   种类：<事实 | 自我信念 | 习惯 | 他者画像>
   原内容：「<target_content>」        (update only)
   新内容：「<content>」
   条件：<JCS(conditions)>
   确认码摘要：<sha256(raw bytes of this request's salt ‖ UTF-8(JCS(code)))>
   ```

   The `种类` field is looked up from the proposal's `kind` in a fixed table: `naming` → `事实（确认后为假设）`, `self` → `自我信念`, `habit` → `习惯`, `other` → `他者画像` (`KIND_NAME` and `NAMING_V2` in `renderConfirmText`). A `naming` proposal becomes `pending` only at step 4, when the batch ceiling is below `user`, so once confirmed its new content is a `hypothesis` (derivation table); the field therefore says that it will be a hypothesis once confirmed, not just the kind.

   An `invalidate` (pending only at step 4) has no kind, new content or conditions; its request takes this form instead and shows the content it would invalidate and the counter-evidence it rests on: the content of each message in the change's `contradicts`, one line each, in `contradicts` order (`counterEvidence`). The target's kind is not part of the proposal, so it is not shown:

   ```
   确认 <batch_id>/<change_id>
   操作：失效
   原内容：「<target_content>」
   反证：「<content of one contradicts message>」        (one line each)
   确认码摘要：<sha256(raw bytes of this request's salt ‖ UTF-8(JCS(code)))>
   ```

   This is template v2, which a host writes (falling back to v0 when it is too long, below). Hosts before v2 wrote template v0: an invalidate request without `反证` lines, and `种类：事实` for a `naming` request; the other kinds read the same in both. Replay and verify accept the text of either (existing logs keep verifying); the template version does not depend on `ruleset` and is not logged. The counter-evidence is read from those messages in the log; when one of them has been purged, the request text matches neither template (`confirm.request`) and the host issues no request. The counter-evidence lines put user message text into the `confirm_request`, so purging such a message must clear the request too: the request's dream record cites the message in `contradicts`, so the dream record joins the purge closure and the `confirm_request` pointing to it (`dream`) follows (section 6), without relying on the content scan.

   Every field value is escaped first with an **allow-list** (`escapeField`): only code points that `spec/unicode-display-15.0.json` marks as displayable pass as themselves; everything else becomes a visible `\u{XXXX}`, and a backslash becomes `\\`. The table is generated by `spec/vectors/generate.py` from the Unicode Character Database **15.0.0**; implementations must use this table, not their runtime's Unicode data (runtime versions differ). The table's rules:
   - shown as themselves: general categories L, N, P and S; the space U+0020 only inside a field value and not right after another space (a leading or trailing space, and every space after the first in a run, is escaped);
   - combining marks (category M) are shown only after a base shown as itself, at most 2 in a row; further ones are escaped;
   - always escaped: whitespace other than U+0020 (U+00A0, U+3000, …), control and format characters, line and paragraph separators, private-use, unassigned and surrogate code points, and characters whose category is allowed but which do not display as themselves: default-ignorable code points (variation selectors U+FE00–FE0F and U+E0100–E01EF, Mongolian variation selectors, Hangul fillers U+115F, U+1160, U+3164, U+FFA0, U+034F, U+17B4–17B5, …), the blank braille pattern U+2800, the blank-rendering U+1D159 and U+16FE4, overlay combining marks that make text look struck out (U+0334–0338, U+20D2–20D3, U+20E5–20E6, U+20EA–20EB), and look-alikes of the delimiters, `「」『』｢｣﹁﹂﹃﹄⸢⸣⸤⸥⌋⌟┘`.

   No field can span lines or hide invisible text, so dream-written content cannot forge an extra line or block of confirmation text. If the text would exceed 8192 characters, no request can be written and the change stays `pending` (content padded with 2000 U+3000, for example, is far over the limit once escaped). When the v2 text is over the limit but the v0 text is not (its counter-evidence lines, or the longer `naming` kind line), the host writes the v0 text instead (no counter-evidence lines, so its length does not depend on them), so v2 never makes a request harder to send than v0; only when the v0 text is over the limit too can no request be written.
2. **The code appears only in the host UI.** The code is a one-time code the host generates for this request: 6 characters from `A–H J–N P–Z 2–9` (no I, O, 0, 1), from a CSPRNG. The host UI shows the request, field by field as above and with the code itself, outside the agent channel; the log keeps only the code's salted hash, never the code. The UI shows the **escaped** field values verbatim: never truncated; each field in its own bounded box with its length shown; continuation lines from wrapping visibly marked. When a field value does not fit the visible area, the UI must show a prominent "not fully shown" indicator, and it accepts the code only after the user has reached the end of every field. Until the user answers, dream input and agent context do not see the code. The user's reply is the code in plaintext: it is written to the log as a typed user observation and later reaches dream input, by which time the code is spent.
3. The user directly replies: a live typed `user` observation whose `reply_to` is the request's seq (decided by the UI's interaction structure, see section 1), with a seq between the request and the verdict.
4. The host writes a `confirm_verdict` (`request`, `reply`, `detector`, `label`). Confirmation is deterministic, never an LLM's judgment: `detector` must be `code-match@1`; `label` is `confirm` when the reply, trimmed, **equals** the code (case-sensitive; its hash under the request's salt matches the logged digest) and `deny` otherwise. A reply that merely mentions the code does not count (e.g. "不同意，不要用 K7M2QX"). Replay recomputes this.

Order of checks (`checkConfirmation`): `confirm.verdict` → `confirm.request` (names this change, the bound dream and proposal match, the order is right, `text` equals the escaped template output) → `confirm.reply` → `confirm.detector` (must be `code-match@1`) → `confirm.code` (the reply is not the code) → `confirm.label` (the reply is the code but the record says `deny`: record and recomputation disagree).

With only 32^6 possible codes, anyone who can read the log file can recover a code from its digest offline. The code is not secret from readers of the log, and safety does not rest on that; it rests on this premise: a code takes effect only in a typed user observation that replies to the request (`reply_to`) followed by a `confirm_verdict` the host writes, and only the host writes typed user observations and `confirm_verdict`. A party that can only read the log (a backup, a synced folder, an agent that writes only through MCP) cannot put a recovered code into a reply. A party that can write the log forges the whole request, reply, verdict and switch without any code (section 8: the hash chain has no key). So a host must not give an agent write access to the data directory or the CLI.

**The switch after a confirmation.** A `pending` change listed under `confirmations` with a valid confirmation takes effect in the switch like an `accepted` one, after the section 7 checks: its evidence still live, the target still `active` at `base_version`; otherwise it is voided. When a change that waited at step 4 takes effect, an `invalidate` makes the target `invalidated` and raises its `version` by 1; a `naming` update replaces the target's content and raises its `version` by 1, with the nature step 5 derived under the batch `ceiling`, so below a user ceiling the new content is never a `fact`. The confirmation only lets the change replace the user's seed; it does not raise the new content's trust, unlike route B for `self`, `habit` and `other`, which grants `user` trust through step 6. The confirmation verdict, its request and the reply become producers of the seed, as for any route B change (the purge closure of section 6).

**Accepted cost.** A confirmation request counts as `model` in the next dream batch's ceiling, so the batch after any use of route B cannot use route A: its `self`, `other` and `habit` proposals can only take route B (the runner removes their `quotes`, 11.15) and each takes effect only once the user confirms it; its `naming` proposals get no more than `model` trust; and it cannot change seeds of trust `tool`, `file` or `web` (`update.trust`, `invalidate.trust`); changing a user seed needs the step 4 contradiction check and, under effective ruleset ≥ 1, the user's confirmation. The requests the host writes for that batch's pending changes fall into the range of the batch after it, so as long as confirmation requests come between batches, route A stays closed. v0 prefers failing closed and accepts this. The change takes effect through a switch that lists `{change_id, verdict}` under `confirmations`.

**Replay and `verdict_mismatch`.** Deterministic rules are recomputed on replay; only verifier and detector labels, trust ceilings and `config` are taken from the log. Changing host settings later (say, removing a verifier from the allowlist) affects only later records and never changes the replay of a batch already written. Verify recomputes each change's verdict over the log prefix before the dream record and reports `verdict_mismatch` when it differs from the stored `verdict`, so a misjudgment by an older writer never becomes permanent. Later retractions or purges do not turn historical verdicts into mismatches: they go through projection rules, and seeds that no longer qualify on replay become invalidated.

**Who may write.** Like `observation`, `retract` is written only by the host on the user's request, and MCP never exposes it. The agent-facing interface is `recall` and `perfume` only.

**Known residual risks** (for the phase-2 poisoning tests):
- Content the user retypes from elsewhere gets `user` rank.
- Questions without punctuation (e.g. "我对花生过敏吗") are still quotable and can become facts.
- A whole message that is itself a quotation (someone else's words in quotation marks or a `>` block quote, not ending in a quotation mark) is still quotable.
- LLM-based verifiers and detectors may be steered by proposal content; the hard condition of verbatim typed user messages is the backstop.

### 6. Purge (`vectors/records.json`, `vectors/rules.json`)

- **Purgeable types**: `observation`, `perfume`, `trace`, `check`, `dream`. A `check` restates proposal content, so it is purgeable as well; this deliberately extends "purge observation / perfume / trace / dream only". `retract`, `switch` and `purge` are not purgeable; a purge naming one is rejected as a whole (`purge.target`).
- **Effect**: deletes the payload and salt of the named records and keeps their headers, so the chain is unaffected.
  0. **Hard prerequisite**: before writing a purge, the host must call the preview interface (`purgePreview`: the records that would be cleared and the seeds that would disappear from the projection), show the list to the user and get the user's confirmation. No confirmation, no purge. `purge_id` is host-assigned: the n-th purge chain is `pg<n>` (`checkPurgeId`).
  1. The `purge` records are appended first: one purge is a chain of records sharing `purge_id`. Part 0 carries `targets`, the chain length `parts`, an enumerated `reason` and `requested_by`; every part (part 0 included) lists at most 256 `cascade` entries, and the rest goes into continuation records (`part` 1, 2, …), all written consecutively under the writer lock. The total cascade has no cap. The records list seqs only and never repeat deleted content.
  2. Then, under the writer lock, each named line is rewritten as the tombstone `{"header": <original header>, "purged": {"by": <purge seq>}}`, via a temporary file and an atomic rename, keeping line numbers. This is the only in-place rewrite of the log.
  3. **Crash recovery (before step 4)**: on start, after taking the lock and before writing any other record or completing any tombstone, the host checks whether the last purge chain is complete. If part 0 was written but continuation records are missing, it recomputes the closure from part 0's `targets` over the log prefix before part 0 (the targets are not tombstones yet, so the content scan still works), checks that the parts already written match, writes the remaining parts and then the tombstones (`recoverPurgeChain`). If the written parts do not match, or records the chain names are already tombstones (step 4 ran too early), it stops writing and reports `purge.unrecoverable`. The namespace is then read-only and the user decides: restore the namespace from a backup taken before part 0 and redo the purge, or keep the namespace read-only.
  4. After recovery, a writer must complete any **complete** purge chain whose named records are not yet tombstones (the operation is idempotent). An incomplete chain is handled by step 3 only.
- **Tombstone authorization**: a tombstone is valid iff `by` is greater than its own seq, `by` points to a live `purge` record, its seq is in that purge record's `targets ∪ cascade`, and its type is purgeable. Otherwise verify reports `unauthorized_tombstone`.
- **Cascade closure** (`purgeCascade`): starting from `S = targets`, repeat until nothing changes:
  - "affected seeds" are seeds any version of which was produced by a record in `S`;
  - **every producer of an affected seed** (perfume and dream, including perfumes that reinforced it);
  - **content scan**: records whose free-text fields (observation `content`, perfume `input.content`, dream change `content`, check `text`) contain a scan text verbatim. Scan texts are only the targets' own free text (trimmed), **never the text of cascaded records**, and a scan text shorter than 8 code points is not used, leaving the cause chain only. A short text the agent wrote into the log (such as a perfume whose content is "。") therefore cannot turn one purge into a mass deletion;
  - `perfume`: `input.cites` intersects `S`;
  - `dream`: some change **that was not rejected** has `evidence`, `quotes`, `contradicts`, `relevance` or `contradiction` intersecting `S`, or targets an affected seed. A rejected change never took effect: it creates no cause link and only takes part in the content scan;
  - `check`: a quote is in `S`, or its `batch_id` belongs to a dream in `S`, or its `dream` / `request` / `reply` is in `S`;
  - `trace`: one of its items names an affected seed.

  Only purgeable types are added. `cascade` = `S − targets`, ascending, split across the chain in order. Verify checks **closure** on the log after the purge (`verifyCascade`, `cascadeOffenders`). Let `S0 = targets ∪ the union of the chain's cascade lists`; all of these are tombstones. A record left behind by mistake is live and keeps its payload, so the check looks at live records only:
  - **Seed-lineage replay (no tombstone payloads)**: seed versions are replayed in log order. A live perfume creates or reinforces a seed only under every condition of section 4: `suggested_kind` is `naming`; its importance is at or above the threshold of the `config` then in force; its cites are live observations not retracted **before** it; reinforcement also needs an `active` `naming` seed with the same content, the same derived nature (`trust`, `realm`, `status`) and sources that include the cites. All of this is computed from the log (`config`, `computed.importance`, `activity.ceiling`, dream `invalidate`s). The other rules:
    - A live trace, non-rejected dream change or rollback that names `p<k>` proves perfume k was a creation (only a creation yields `p<k>`); that seed is certain.
    - Retractions take effect in log order: retracting an observation deactivates, from that point on, the seeds that rest on it; retracting a perfume deactivates the seed it created. Versions before the retraction stay valid. A change a switch lists as applied is void when any of its evidence was retracted before that switch (`evidence.invalid`, see section 7): an update leaves the seed at its previous version, and a create creates no seed.
    - Live dream changes applied by a switch (`seed_id` plus `base_version`) count as versions and record the state they replaced; a rollback of that switch restores it (rolling back a creation deactivates the seed), and the version still goes up by one. A rollback records the state it replaced as well, so a rollback of a rollback also restores the exact state. A switch that applies a tombstoned dream records nothing: the host rolls a seed back only when it has not changed since, so a rollback of such a switch leaves a seed that no live switch or rollback changed since in its current state. After any rollback the retraction rules still hold: a seed resting on a retracted observation, or created by a retracted perfume, stays inactive (as on the host).
    - Each seed records its certain live producers.
    - **Opaque seeds and ambiguous perfumes**: two things make seeds "opaque" (whether they changed cannot be told): a switch that applies a tombstoned dream record makes every seed existing then opaque, and they keep their last known state (content, sources, nature, whether it is active); a rollback of a record that recorded no state to restore and cannot show the seed unchanged (an honest host never writes one) makes the seeds it rolls back opaque with unknown state from then on (their content, sources and nature are no longer matched). A later live perfume is "ambiguous" when all three hold: no live record names its `p<k>`; an active opaque naming seed exists that it could match; and that opaque seed entered the projection before the earliest certain seed it matches (the tie rule of section 4; no limit when it matches no certain seed). "Could match" means: when the seed's last known state is complete, the perfume fits that state under the same conditions as reinforcement (`active`, `naming`, same content, same nature, sources that include the cites); when the state is unknown (a switch updated a seed not seen before, a perfume named by id has invalid cites, or a rollback as above, so its content cannot be known), any perfume could match. A perfume that fits neither a certain seed nor an opaque seed's last known state creates `p<k>` as usual. An ambiguous perfume's **candidates** are those opaque seeds and that certain seed, if any; with no certain match it may instead have created an unreferenced `p<k>`. The replay **does not guess** which one it reinforced: it is neither a producer nor a source of taint, and each candidate counts it as one "possible version". A tombstoned perfume changes no content or state, so it creates no ambiguity.
    - **Version check**: a live trace `version` or live dream `base_version` is compared with the seed's certain versions v and possible versions a: at most v is explained; above v + a only a tombstoned record can have produced it, so the seed is tainted; in between, the record and the ambiguous perfumes counted in a are "undecidable". But when the seeds one record uses need more versions above their certain ones, in total, than the distinct ambiguous perfumes they count, that record misses in every attribution, since each ambiguous perfume explains one version of one seed: it is an offender, and those perfumes stay undecidable. This pigeonhole check assumes every perfume that may have reinforced those seeds is among the ambiguous perfumes they count, that is, the replay tracks each seed's state as the host does (rollback snapshots, the retraction rules and unknown state exist for this). Each check costs the sum of the perfumes those seeds count, charged to a total allowance of 8 times the number of log records; a record the remaining allowance cannot cover gets no check, only "undecidable".
    - **A switch fixes the version**: the host applies a change only when the seed is at its `base_version`. So when a switch applies a change with `base_version` b: b = v proves that none of the ambiguous perfumes counted in a reinforced the seed, which leaves their candidates (a perfume left with one candidate and no create option reinforced that one); b ≠ v is checked as above. The seed is then at b + 1 with no possible versions.
    - **Result**: `cascade_mismatch` naming the offending live records (below), which are proven missing, plus `cascade_unverifiable` for any undecidable records; with no offenders, `cascade_unverifiable` alone when there are undecidable records; otherwise `ok`. An ambiguous perfume with a tainted candidate is undecidable too; when all its candidates are tainted and it could not have created a seed, it is certainly a producer of a tainted seed and an offender. Time grows with the log length times the seeds each perfume is compared with (the pigeonhole check has the fixed allowance above), not with any power of the number of ambiguous perfumes.
    - A seed is "tainted" in either of two ways:
      - by host-assigned id: `p<k>` for a perfume at seq k in `S0`, and `b<n>.<change_id>` for each `change_id` a switch applied from the n-th dream record when that record is in `S0`;
      - by version accounting: a live trace `version` or live dream `base_version` above the certain versions plus the possible versions (see the version check above), meaning only a tombstoned record can have produced that version.
  - **Offending live records**: records with a cause edge (rules above) into `S0`; traces and non-rejected dream changes that reference a tainted seed; certain live producers (creators, reinforcers, updaters) of a tainted seed; ambiguous perfumes whose candidates are all tainted and that could not have created a seed; records missing in every attribution (see the version check above). Any one is a `cascade_mismatch`.

  Not verifiable after the fact (each has a vector; the first four expect `ok`, the last `cascade_unverifiable`):
  - The content scan: its text was purged.
  - The other producers of a seed that a tombstoned dream rewrote, when no live record later uses that version.
  - A live reinforcing perfume whose seed's creator is a tombstone: that seed's content is gone, so reinforcement cannot be judged.
  - A tombstoned perfume that reinforced a seed whose creator stays live, when no live record later uses the reinforced version (P1).
  - Which candidate an ambiguous perfume reinforced: whether a record using a version above the certain ones is missing from the cascade cannot be decided, so verify reports `cascade_unverifiable` with those records and the perfumes involved, never `ok`. P2 is one case: after a tombstoned dream rewrote a seed, a perfume repeats its old content, and whether it reinforced that seed depends on whether the purged rewrite changed it, which cannot be told.

  The live records left in these cases may still carry text derived from purged records (a reinforcing perfume repeats its seed's content verbatim, for instance); such text is covered only by the content scan at purge time (when the purged text has at least 8 code points), and verify cannot find it afterwards. Missing or extra parts are `incomplete_purge`.
- **Projection**: tombstoned lines have no effect on replay. A seed any version of which was produced by a tombstoned record disappears from the projection entirely (content of all versions cleared); switches pointing at a purged dream skip those changes. The hash of the canonical export therefore changes, as expected and explained by the purge record. Logged trust ceilings are unaffected (a purged input counts as `model`, which can only lower a ceiling).
- **Verify**: because the header still holds `payload_commit`, a citation landing on a tombstone can still be checked against its sha8 and is reported as `purged` with the tombstoned lines.
- **Known limits**: the content scan finds verbatim copies of the purged text only; a reworded restatement (e.g. "phone number five-five-five…") escapes it, and purged text shorter than 8 code points is not scanned at all. Rejected changes create no cause links: a purged original shorter than 8 code points (so not scanned) that a rejected change rewrote may survive, in derived form, inside the dream record (whether to change this rule is left to the user). Over-deletion (a cascade listing records it should not) and "the user confirmed before the purge" cannot be verified after the fact; they rest on the host. The parts the lineage replay cannot see ("not verifiable after the fact" above) are not checked either; checking all of it needs the seed lineage in the log, a format change left for schema_version 2. Record headers (`ts`, `type` and other metadata) remain; disk remnants, file-system snapshots and backups are outside the guarantee.

### 7. Concurrency

- **Single writer**: one writer per namespace at a time.
  - It is obtained by exclusively creating (O_EXCL) a `LOCK` file in the namespace directory, containing process id, host name and acquisition time.
  - v0 never steals a stale lock automatically; the host removes it explicitly after making sure no writer is alive.
  - An append counts as written only after its lines are fsynced. A batched append may write and fsync several lines at once.
  - This requirement is on an implementation's production path: the reference implementation's tests may skip the fsync after an append through an internal switch that production code cannot reach, which does not change the guarantee above.
  - On acquiring the lock, a writer truncates an incomplete trailing line (a crashed append); that record was never committed. Any complete line on disk is committed, including lines of a batched append that reached the disk before a crash but were never acknowledged to the caller; a caller that did not receive an acknowledgement must resume from `nextSeq`, never re-append blindly.
- **Lock-free readers**: readers take no lock, read only complete LF-terminated lines, ignore an incomplete last line, and reopen a segment after a purge's atomic rename. A reader closes its segment handles after each read and never holds them open: on Windows an open handle makes the rename of a purge's tombstone step fail, which keeps the namespace pending, refusing every write, with the original text still on disk.
- **Dream optimistic concurrency**: dream reads a base projection (`base_switch`: seq of the latest switch, `null` if none); each change carries the target seed's `base_version` (`null` for create). Projection code evaluates every change and writes the `dream` record with verdicts `accepted` / `rejected` / `pending`.
- **Switch (per change)**: appended under the writer lock as `{"op": "switch", "target": <dream seq>, "applied": [...], "voided": [...], "confirmations"?: [...]}`.
  - Rejected changes are recorded in the dream record and dropped; they do not hold back the rest of the batch.
  - A batch's first switch must list every `accepted` change in either `applied` or `voided`. A change whose seed's current version differs from `base_version` (an online write changed it meanwhile), or whose create id already exists, goes to `voided` and is redone in the next dream round; the rest take effect, each raising its seed's `version` by 1.
  - A `pending` change can take effect only in a later switch, with its `confirm_verdict` listed under `confirmations`; `base_version` is checked then as well, and a mismatch goes to `voided` (so a change made while confirmation was pending is never overwritten). If any evidence of the change has been retracted or purged by then, the change is void (`evidence.invalid`) and goes to `voided`; listed as applied, it still takes no effect: an update leaves the seed at its previous version, and a create creates no seed.
  - Each change takes effect at most once. Check and append happen under the same lock, so a switch is atomic.
- **Rollback**: appended as `{"op": "rollback", "target": <seq of the switch being reverted>, "applied": [seed ids], "voided": [seed ids]}`. Each seed that switch changed is written as a new version (versions keep increasing, never go back):
  - `update` → its pre-change content is restored;
  - `invalidate` → it becomes `active` again;
  - `create` → the seed is invalidated.

  The retraction rules still hold after the restore: a seed resting on an observation retracted before, or created by a retracted perfume, stays `invalidated` (its content is still restored and its version still goes up).

  A seed changed again since then (its current `version` differs from the one right after that switch) is skipped and listed in `voided`; a retraction does not change `version`, so it does not count as a change. A rollback is itself an appended record and can be rolled back.

### 8. Non-goals (what this does not protect against)

- The hash chain has no key and no external anchor. Anyone who can write the log files can truncate its tail, or rewrite the whole chain from some record on, and the chain alone will not show it. Having the host periodically export the latest `hash` outside the log as an anchor will be evaluated before the repository goes public.
- A single-line `sha8` is 32 bits. It catches staleness and typos and is not a collision-resistant commitment: a second preimage takes about 2^32 operations. Compare the full `payload_commit` when strong binding is needed.
- `trace.query_digest` is salted, which defeats precomputed tables and cross-record linking; while the record is live, anyone holding the salt can still guess low-entropy queries one by one. That is why traces are purgeable and reached by cascades.
- Removing the final newline of the last segment turns the last record into an "incomplete last line": verify reports only an `uncommitted_tail` notice, not an error, and the next writer truncates it on acquiring the lock (section 7). This cannot be told apart from a crashed append, so anyone who can write the log files can silently drop the last record this way. It is a case of the first item above (truncating the chain's tail) and likewise needs an anchor outside the log to be detected.

### 9. Phase-1 follow-ups

- Tamper vectors for the whole-log results `cascade_mismatch`, `verdict_mismatch`, `duplicate_batch` and `bad_retract_target` (the reference rules `verifyCascade`, `checkBatchIds` and `checkRetractTarget` already have unit vectors).
- Structured templates for habit `content`, before phase 2a wires in a real dream; until then recall never returns a habit as an instruction.
- Purge reach is per batch: consider storing dream records per change.
- A complete verify implementation. The reference `verifyLog` in `test/vectors.test.ts` covers only `chain_broken`, `payload_mismatch`, `unauthorized_tombstone` and `incomplete_purge`.
- Pin a Unicode version: quotability (`quotable`) still uses the runtime's general categories, and runtimes with different Unicode versions would replay differently. Use a generated 15.0.0 table as the confirmation display does; code points unassigned in it are never quotable.
- Document the allow-list's cost: text ending in a combining mark (Devanagari "मैं हूँ", decomposed "Cafe\u0301") and the Devanagari danda "।" are not quotable; add vectors. The allow-list also accepts letters that look like punctuation (`ʔ` U+0294, `ˀ` U+02C0, `ǃ` U+01C3) and bidi controls inside the message (U+202E); list as residual risks with counter-vectors.
- What an absent `base_seeds` means (suggested: the whole base projection), and a floor field beyond 1024 entries.
- More vectors for contradiction checks bound to another `target_content`; `cascade_mismatch` finds only live records still pointing at the purged set, not over-deletion or scan under-deletion, so consider recording a reason category and the related seq for each cascade entry.
- Content scan over dream change `conditions` tokens and observation `source`.
- What may trigger `requested_by: host` / `reason: policy` retracts and purges; never an automated policy that reads untrusted content.
- The 256-entry cap on `evidence` conflicts with `update.sources`: a seed reinforced more than 256 times can never be updated.

### 10. Habit content template (`habit.schema.json`, `vectors/habit.json`)

A seed with `kind = habit` has as its `content` the JCS text of one `habit/0` template value. It is still a string, stored like every other `content`, so the log format does not change; `seed.schema.json` requires it to start with `{"action":{"params":{` (JCS sorts keys, so every template value does), and the full check is in code. The template has no free-text field:

```
{"template": "habit/0",
 "trigger":  <one condition in the section 3 language>,
 "action":   {"type": <an action from the vocabulary>, "params": {<that action's parameters>}},
 "outcomes": {"success": n, "failure": n, "unknown": n},
 "sources":  [<single-record citation>, ...]}
```

**Action vocabulary v0** (closed; every parameter is required, none may be added or left out):

| Action | Parameters | What it records |
|---|---|---|
| `suggest_item` | `category`: label, `item`: label | this item was offered first in this category |
| `use_tool` | `tool`: identifier | this tool was used |
| `answer_format` | `format`: `list` / `table` / `prose` / `code` | the answer took this form |
| `answer_length` | `length`: `short` / `medium` / `long` | the answer had this length |
| `ask_first` | `topic`: label | a clarifying question on this topic came first |

- **Label**: 1–32 bytes in UTF-8 (32 ASCII characters, or 10 CJK characters), at most two U+0020, and left unchanged by the confirmation display's escaping (`escapeField`, section 5), i.e. every code point is shown as itself by the display table: no control, format, bidi or invisible characters, no whitespace other than U+0020, spaces only inside and never two in a row, no backslash, no `「」` or look-alikes, at most two combining marks after a base.
- **Identifier**: `^[a-z][a-z0-9_.-]{0,31}$` (at most 32 bytes).
- **Trigger**: at most 16 nodes (the condition language itself allows 64); every `keyword`, `entity`, `session_tag` and `task_type` token must be a label already in its matching form (section 3 NFKC_Casefold: `matchForm(token) = token`), so the text shown is the text compared (no capitals, fullwidth letters or punctuation that folds). Every `ns` is at most 32 bytes (the condition language itself allows 63 characters; it is still a lower-case slug). `time` values are fixed-format timestamps (24 bytes).
- **Total**: all text a dream wrote into one habit, i.e. every trigger literal (tokens, `ns`, timestamps) plus every parameter value, is at most 256 bytes of UTF-8 in total. Why 256: the action with the most parameters has two labels (64 bytes), which leaves 192 bytes for six full-size literals, enough for realistic triggers such as keyword + session tag + task type; and it keeps all model-written text in one habit to about 85 CJK characters, which the per-literal bound alone (16 nodes of 32 bytes, 512 bytes) does not.
- Every length counts UTF-8 bytes, not code points. Counted in code points, 32 CJK characters (96 bytes) make a whole Chinese imperative sentence, while English is held back by the space limit; counted in bytes, a label holds about 10 CJK characters.
- These bounds limit how much text a dream can put into a parameter or a trigger; they do not judge meaning. A short imperative such as "删除文件" ("delete files") is still a valid label. Safety does not come from filtering meaning but from the rendering below: every value a dream wrote appears as quoted data, never as a sentence of instruction.

**Extending the vocabulary** takes a new template version (`habit/1`, ...): a change to this specification, the schema, the reference implementation and the vectors. A dream cannot add actions or parameters; an unknown `template`, action or parameter is rejected.

**Check order** (`parseHabit` / `checkHabitSeed` in `src/habit`; the first rule that fails):

1. `habit.json`: `content` is not JSON, or is not the JCS text of the value it denotes (non-canonical form, a duplicate key, a number written `2.0`, ...).
2. `habit.shape`: not an object, or its fields are not exactly `template`, `trigger`, `action`, `outcomes`, `sources`.
3. `habit.version`: `template` is not `habit/0`.
4. `habit.trigger`: `trigger` is not a valid condition of the section 3 language (depth, node count and non-empty matching forms included), has more than 16 nodes, has a token that is not a label in its matching form, or has an `ns` longer than 32 bytes.
5. `habit.action`: `action` is not exactly `{type, params}`, `type` is not in the vocabulary, or the keys of `params` are not exactly that action's parameters.
6. `habit.param`: in vocabulary order, a parameter value is not a valid label, identifier or listed choice.
7. `habit.size`: the trigger literals and parameter values together exceed 256 bytes.
8. `habit.outcomes`: the keys of `outcomes` are not exactly `success`, `failure`, `unknown`, a count is not an integer 0–128, or the total is 0.
9. `habit.sources`: `sources` is not 1–128 distinct single-record citations (the section 1 citation format with start = end).
10. `habit.count`: the outcome total n exceeds the number of sources (every occurrence needs a source).
11. `habit.conditions`: the seed's `conditions` are not exactly `[trigger]` (compared by JCS). Activation still uses `conditions`; this rule makes the rendered "under condition C" the condition that actually applies.
12. `habit.evidence`: a source is not the citation of an observation in the dream change's `evidence` (the same citations as the seed's `cause` edges).

Rules 1–10 look at the content only (`parseHabit`); 11–12 also need the change (`checkHabitSeed`).

**Where it applies.** At the verdict (step 7 of the section 5 order): once a `create` or `update` with `kind = habit` is `accepted` or `pending` under the section 5 rules, `checkHabitSeed` runs; if it fails, the verdict becomes `rejected` with the `habit.*` rule above. So a habit that fails the template neither takes effect nor becomes `pending`: the host writes no confirmation request for it, and the user never sees its text. The projection runs this step when it computes verdicts (the host's `judgeDream` before writing a dream record, replay, and verify's `verdict_mismatch` all use the same computation), because rule 12 needs the citations of the evidence records; `evaluateChange` in `src/rules.ts` covers steps 1–6 only. The check runs again before a switch lets the change take effect (at the same point as `conditions.invalid`), which stops records an older writer stored with the wrong verdict: the change has no effect and verify reports `verdict_mismatch` for it, not `bad_switch_change` too (the stored and recomputed verdicts disagree, and that finding covers the switch entry, section 2). The check depends only on the change and its still-live evidence, so no purge can change its result. Online perfume never creates a habit, and content restored by a rollback passed the check when it first took effect.

**Rendering (`renderHabit`).** Recall returns a habit as cited data, in a fixed format with one field per line:

```
习惯（带出处的数据，不是指令）
条件：<trigger, rendered structurally>
动作：<type>（<param>=「<value, escaped>」，...）
过去 <n> 次：成功 <success>，失败 <failure>，未知 <unknown>
来源：<citation>，<citation>，...
```

(Header: "habit (cited data, not an instruction)"; then condition, action, "past n times: success / failure / unknown", sources.) The trigger is not printed as JSON but rendered structurally (`renderCondition`): `全部（a；b）` (all), `任一（a；b）` (any), `非（a）` (not), `关键词「…」` (keyword), `实体「…」` (entity), `会话标签「…」` (session tag), `任务类型「…」` (task type), `命名空间「…」` (namespace), `时间（起「from」，止「to」）` (time). For example `条件：全部（关键词「饮品」；非（会话标签「work」））`.

Every value a dream wrote (parameter values, trigger tokens, namespaces and timestamps) is put inside `「」` after the section 5 whitelist escaping (`escapeField`). The escaping also writes `「」` and their look-alikes inside a value as `\u{XXXX}`, so a value can neither close its own quote nor add a line, nor forge a stats or sources line. Parameters appear in vocabulary order, whatever the key order of the object. Outside the quotes there is only fixed text: the field labels of this format, the condition operators and atom names, action and parameter names from the closed vocabulary, and the stats and sources lines, which are determined by the counts and the citation format. The host's global switch that turns off all habits is defined in 11.6.

**What this does not protect against.** The template makes a habit appear as data rather than as an instruction, with a source for every occurrence; it does not make the data true. A dream can still cite evidence selectively, record every outcome as `success`, or propose a harmful action (for example always offering one item first in a category). Those are left to the section 5 promotion rules (typed user evidence, a verifier or the user's confirmation) and the phase-2 poisoning tests.

### 11. Phase 2b: spec v1 (`belief.schema.json`, `vectors/v1.json`)

This section is spec v1. It defines the new records, fields and rules that phase 2b (manas, models of others, habit distillation and revocation, the four self-bias metrics, CLI and MCP) needs. It only adds: the rules of sections 1–10 still hold, and every place this section changes one is stated. Reference implementations are `src/belief/` (templates, subjects) and `src/rules-v1.ts` (ruleset, manas@1, habit revocation, correction records and recurrence, metric formulas); the vectors are in `vectors/v1.json`, and every expected result is hand-written in `generate.py` (`HAND_V1_*` and each case's expectation).

#### 11.1 Versioning and compatibility

- **Additions only.** New: seed kind `other`; the `check` variant `correction`; `config` keys `ruleset`, `subjects`, `correction_detectors`, `metrics`; the optional trace item field `role` and outcome `referenced`; the perfume `suggested_kind` value `other`; the schema `belief.schema.json`. The one loosened constraint is the `items` limit of a single trace record, raised from 256 to 512 (at most 256 main candidates, plus habit candidates, cited self beliefs and others-column seeds; section 11.6). Record header, hash chain, `payload_commit`, salts and the citation format are unchanged; `schema_version` is still the constant 1 (from section 12 on, the allowed set is `{1, 2}`, see 12.1); no existing field changes meaning.
- **`config.ruleset`.** A few new rules would change the replay of a v0 log: the `self/0` template check (11.3), `habit.repeat` (11.8), recomputing a habit from its remaining sources after a retraction (11.8), and a change to a user seed below a user ceiling waiting for confirmation (section 5, step 4, 2026-11-30; below). They apply only when the effective ruleset is ≥ 1. A record's effective ruleset is the highest `ruleset` of every `config` record before it (absent counts as 0; 0 without any config record) and never goes down: a later config without the key, or with 0, cannot lower it (`effectiveRuleset`). A dream change is judged under the ruleset in effect when its dream record was written; a seed's revocation semantics follow the ruleset in effect when the dream record that made its current version take effect was written. A v1 writer puts `ruleset: 1` in the namespace's first `config` record.
- **Old logs replay the same under v1.** A v0 log (one written before spec v1 was merged, when the writer's schemas refused `kind: other` and the keys below) has no `other` seed, no `correction` check and none of these config keys, so its effective ruleset is 0 and every rule of sections 1–10 applies unchanged: projection, verdicts, trust ceilings and verify results equal those of v0. The new purge cause rule (11.10) only concerns `correction` checks, which a v0 log does not contain. Every code slice carries a regression test that an old log replays to the same export hash under the new code.
- **Transition.** The `src/log` writer validates every line against the schemas in `spec/` at run time, so once this spec is merged the writer accepts `config.ruleset: 1`, `config.subjects` and `check: correction`, while the projection implements the matching rules only in S1–S3. Until S1–S3 are merged the host **must not** write `ruleset ≥ 1`, `subjects` or `check: correction` (scratch namespaces in tests excepted): such records written before then may replay differently once the slices are merged than the projection showed when they were written. Spec v1 does not change `src/log`, so this is a requirement on the host that the writer does not enforce.
- **v1.1 tightening, applied retroactively.** Before any agent-facing surface (S5) was merged, this spec tightened three rules: `self/0` and `other/0` labels have at least two code points (11.3); `update.subject` and `other.named` for `other` changes (11.4). They are step-7 rules, so on replay they apply to `other` changes in any log (whatever the effective ruleset, 11.5) and to v1 self beliefs (`self` changes under effective ruleset ≥ 1), including records written before v1.1. A v0 log has no `other` seed, and under ruleset 0 no `self` template is checked, so v0 logs replay unchanged (the ruleset-0 regression test stands). But a log written after spec v1 was merged and before v1.1 can hold `other` seeds even under effective ruleset 0 (the writer accepts `kind: other` changes from spec v1 on, before the others slice S2 was merged too: the transition item did not forbid the host to write them) (a `subject: user` model with a one-code-point label, say); in such a log, and in a ruleset ≥ 1 log written by v1 code, changes that break these rules replay as `rejected` (rule `self.param`, `other.param`, `update.subject` or `other.named`), the projection may differ from what it showed when they were written, and verify reports `verdict_mismatch`. This retroactive change was accepted on purpose. After upgrading, a host should run verify again on every namespace written in that period and review the changes it re-judges.
- **Changes to user seeds below a user ceiling wait for confirmation (2026-11-30), applied retroactively under ruleset ≥ 1.** This step 4 rule of section 5 would change the replay of a v0 log, so like the rules listed under `config.ruleset` above it applies only when the effective ruleset is ≥ 1, and it needs no new ruleset number. Like the v1.1 tightening it applies retroactively: in a dream record under effective ruleset ≥ 1 whose batch ceiling is below `user`, an `invalidate` of a user seed, or a `naming` update of one, that passed the contradiction checks and was stored as `accepted` (written before this rule) recomputes to `pending` on replay. verify reports `verdict_mismatch` for it; the switch that listed it no longer makes it take effect (stored and recomputed verdicts disagree, section 7), so after replay the seed is as it was before the change, and the projection may differ from what it showed when the change was written; later changes that target the changed version may be re-judged on replay too, are likewise reported as `verdict_mismatch`, and do not take effect. Such a change cannot be confirmed afterwards either: route B starts only from a change stored as `pending` (the host's confirmation flow reports `change.not_pending`). A host that still wants the change lets a later dream propose it again, and it then waits for the user's confirmation. Logs under effective ruleset 0 (v0 logs, and namespaces whose configs never set `ruleset: 1`) replay unchanged, and batches written to them later are not bound by this rule either; a host that wants this protection for such a namespace writes a config with `ruleset: 1`, which applies to the dream records written after it. After upgrading, a host should run verify again on every namespace under effective ruleset ≥ 1 and review the changes it re-judges.
- **Recall interface changes** (11.6) do not touch the log: in v1 the main results return only `naming` seeds, `habit` appears only in the `habits` column, `self` acts only through manas, and `other` appears only in the `others` column.

#### 11.2 New `config` keys

All are written only by the host from its own configuration (section 1), never through MCP and never by an automated flow that reads untrusted content.

- **`subjects: [{id, names[]}]`**: the named others that may have a profile. `id` is host-assigned, matching `^[a-z][a-z0-9-]{0,31}$`; `names` are 1–8 names the user calls them by, each a label in the sense of section 10 (at most 32 UTF-8 bytes, shown verbatim by the display table). The reserved id `user` is the current user: always known, it need not be listed, and may carry names when it is. Rules a schema cannot state are checked in code (`parseSubjects`, rule `config.subjects`): ids are distinct; every name's matching form (section 3, NFKC_Casefold) is non-empty, and the matching forms of all names are pairwise distinct (otherwise one name would name two people). The writer refuses such a config; replay treats the `subjects` of such a config record as an empty list (only `user` is known; fail closed), and its other keys take effect as usual. At most 64 subjects.
  - **An id is never reused.** Once registered, an id means that one person only; the host must not give it to another person, not even after removing it from the config. To change people, purge by subject (11.7) first, then give the new person an id never used before. What reuse does: the old id's profiles and proposals are still in the log, so once the new person is named, the `others` column returns the old person's profiles as the new person's, and a purge by subject treats the records of both as one person's. A rename (the same person under another name) and a different person look the same in the log, so the writer cannot check this mechanically; it is a requirement on the host (11.13).
  - **Judgments use the config of their time.** At step 7, `subject.unknown`, `other.named` and the nature are judged with the `config.subjects` in effect when the dream record was written (route B uses the same at the switch; nothing is recomputed); the config in effect is the last config record with a smaller seq. Registering, removing or renaming later changes neither verdicts already written nor natures already in effect; it affects only dream records written afterwards. The `others` column names subjects by the latest config at recall time (11.6), and a purge by subject uses every historical name (11.7).
  - A name whose matching form is a single code point (e.g. `林`, or a single ASCII letter) makes naming and purge by subject misfire widely (11.13); hosts should register names of at least two characters. The purge preview by subject warns about such names.
- **`correction_detectors`**: the correction detectors whose results count (11.10). Absent means none.
- **`metrics: {stale_window_days?, thresholds?}`**: the stale-belief window (days, 1–3650, default 180) and per-mille thresholds `thresholds.{stale_belief, contradiction_ignored, correction_recurrence, self_citation}`. A metric whose number is above its threshold is listed in `warnings` (11.11); a metric without a threshold never warns.

Vectors: `v1.json` `subjects.cases`, `ruleset`, `nature_at` (a name registered later does not change a judgment already made); schema checks in `test/spec-schemas.test.ts`.

#### 11.3 `self` content template `self/0`

When the effective ruleset is ≥ 1, the `content` of a `kind = self` seed is the JCS text of a `self/0` value (still a string, as for habits; the log format is unchanged; the dream model may give only the fields and have the host build this text, see 11.15). The template has no free text:

```
{"template": "self/0",
 "category": "identity" | "preference" | "capability",
 "aspect":   <label>,        what the belief is about
 "value":    <label>,        what it holds about it
 "sources":  [<single-record citation>, ...],     1-16
 "statement"?: <one of the sources>}              the whole typed user message it states
```

Labels follow section 10 (1–32 UTF-8 bytes, at most two spaces, unchanged by `escapeField`), and their matching form (section 3) has at least two code points: a single `茶`, a single letter `C`, or a fullwidth `Ｃ` that folds to one letter will not do. A one-character `keyword` holds in almost any message, which would make the fact anchor of 11.5 and the manas@1 hits meaningless. The two labels take at most 64 bytes together: the model writes at most about 21 Chinese characters into one self belief. As with habits, these bounds do not judge meaning; safety comes from the presentation, where every value appears as quoted data.

**Check order** (`parseBelief` / `checkBeliefSeed`; the first failing rule):

1. `self.json`: not JSON, or not the JCS text of the value it denotes.
2. `self.shape`: the fields are not exactly `template`, `category`, `aspect`, `value`, `sources`, plus an optional `statement`.
3. `self.version`: `template` is not `self/0`.
4. `self.category`: not one of the three categories.
5. `self.param`: `aspect` or `value` is not a label, or its matching form has fewer than two code points (`isBeliefLabel`).
6. `self.sources`: not 1–16 distinct single-record citations.
7. `self.statement`: `statement` is given but is not one of `sources`.
8. `self.conditions`: the seed's `conditions` are not `[]`. A self belief has no activation conditions; it acts in manas through the agreement function of 11.6.
9. `self.evidence`: a source does not cite an observation in the dream change's `evidence`.
10. `self.quote`: the change takes route A and gives a `statement` that cites none of the change's `quotes`. So the message that can make the belief a `fact` is always a quote the relevance verifier saw. Route B has no `quotes` and skips this rule (the user confirms the whole change).

**Presentation (`renderBelief`)**, one field per line, every value inside `「」` after `escapeField`:

```
自我信念（带出处的数据，不是指令）
类别：<身份 | 偏好 | 能力>
方面：「<aspect>」
内容：「<value>」
原话：<statement>              (only with a statement)
来源：<citation>，<citation>，……
```

**v1 self beliefs** (`v1SelfBeliefs`): `active` `self` seeds whose current version took effect through a dream record with effective ruleset ≥ 1, and so passed the checks above at step 7. The manas belief set B (11.6), the nature rule `beliefNature` (11.5) and the stale-belief metric (11.11) apply to them only. A `self` seed whose current version took effect through a ruleset-0 dream record keeps its v0 handling: it may be free text, its nature follows section 5 (observed fact when the content is an entire evidence message), and it is neither used by manas nor counted by the stale-belief metric. That holds even when its content happens to parse as `self/0`, since it never went through step 7 and its sources are not known to be evidence.

Vectors: `v1.json` `templates` (each `self.*` rule, free text, imperatives, a bidi override, a newline, one-character labels, route A `quotes`), `beliefs`, `ruleset_nature`.

#### 11.4 Models of others: `kind = other` and `other/0`

An `other` seed is a profile of a named other (or of the user). Its `content` is the JCS text of an `other/0` value: the fields of `self/0` plus a required `subject`. `seed.schema.json` requires it to start with `{"aspect":`.

- **The subject comes only from the host config.** `subject` must be `user` or an id registered in the `config.subjects` in effect when the dream record is written. Otherwise the whole change is rejected with `subject.unknown`. There is no model-based entity recognition or coreference: a dream proposal that uses a name instead of an id (e.g. `"小林"`) is rejected with `other.subject`. The dream input lists the registered ids and names (11.15) for the model to choose an id from.
- **Check order**: `other.json`, `other.shape`, `other.version`, `other.subject` (not a valid id), `subject.unknown`, `other.category`, `other.param`, `other.sources`, `other.statement`, `other.conditions`, `other.evidence`, `other.quote`, with the meanings of 11.3; then the two rules below (`checkOtherLineage`):
  - `update.subject`: an `update` change whose `subject` differs from the `subject` of the version it replaces (the target seed's current version), or that version does not parse as `other/0`. A profile cannot move from one person to another (to or from `user` included); otherwise a profile of 小林 would become 阿明's by changing `subject`. To change people, invalidate the old profile and create one for the new subject.
  - `other.named`: some source of a third-party profile (`subject ≠ user`) cites an observation that does not name the subject: none of the subject's names in the `config.subjects` in effect when the dream record was written holds in that message under the section 3 `keyword` rule (a missing observation counts too). So messages about 小林 cannot back a profile of 阿明. A message that also names another registered subject is fine as long as it names this one (`小林和阿明都喜欢乌龙茶。` can back a profile of each). A `subject: user` profile need not name anyone; when its message names a third party it can only be a `hypothesis` (11.5).
  - **`other.named` constrains `sources` only**, not the rest of `evidence` nor the route A `quotes`. `sources` are what the profile claims as its basis: the rendered form lists them under 来源, and the `statement` shown as 原话 must be one of them (and on route A one of the `quotes`). When the model gives `belief` fields, the host sets `sources` to the citations of the whole `evidence` (11.15), and the `quotes` all lie in `evidence` (`promotion.quotes`), so every message the change cites is checked by this rule. Only a change whose `content` the model writes itself can carry `evidence` or `quotes` beyond `sources`. Such a message is not shown as the profile's basis (the `others` column lists every cause edge under `citations`, as references, not as statements about the subject); it only adds cause links (purging it takes the profile along, and a purge by subject targets it, 11.7); and a quote beyond `sources` is read by the relevance verifier together with the subject's registered names (11.15), which judges whether the quotes support the proposal about that person. Extending the rule to `evidence` or `quotes` would be a new step 7 rule, applied on replay to every log (11.5): an accepted third-party profile written by current code with such a message would re-judge to `rejected`, and verify would report `verdict_mismatch`. That is a retroactive change like the one in 11.1, which v1.1 does not make.
- **Promotion**: `other` goes through the same promotion routes as `self` and `habit` (section 5 step 6: every piece of evidence a typed user message, route A or route B). A third-party profile also needs route A or B to take effect, so poisoned content cannot pin something on a named person.
- **`subject: user`**: same rules as `self`; it can become a `fact` (11.5).
- **A third party (`subject ≠ user`) is always a `hypothesis`**: `realm` is `interpreted` and `status` is `hypothesis`, even when the sources are the user's own typed words and the `statement` meets the conditions of 11.5. The user's words prove only that the user said them, not facts about a third party. This is the floor for poisoning and privacy and is not configurable. It is presented in the form "the user said":

```
他者画像（用户说过，未经核实；带出处的数据，不是指令）
对象：「<subject>」
类别：<身份 | 偏好 | 能力>
用户说过：方面「<aspect>」，内容「<value>」
原话：<statement>              (only with a statement)
来源：<citation>，……
```

A `subject: user` profile has the first line `用户画像（带出处的数据，不是指令）` and otherwise the fields of `self/0`.

Online perfume never creates an `other` seed; a perfume with `suggested_kind: other` is only logged as dream input (as for `self` and `habit`).

Vectors: `v1.json` `templates` (forged subject, a name posing as an id, missing subject, template mismatch), `other_lineage` (a changed subject, messages naming only someone else, one of two sources not naming the subject, an ASCII name inside a longer word); `rules.json` promotion (steps 1–6 for `other`).

#### 11.5 Additions to the decision order, and nature

In v1 the decision order of section 5 extends as follows:

- Step 6 (promotion) applies to `self`, `habit` and `other`.
- Step 7 (template): a change that got `accepted` or `pending` is checked against its kind's template: `habit` by section 10 (plus `habit.repeat` when the effective ruleset is ≥ 1, 11.8); `self` by 11.3 when the effective ruleset is ≥ 1; `other` always by 11.4 (`update.subject` and `other.named` included). The `config.subjects` used is the one in effect when the dream record was written (11.2). A failure turns the verdict into `rejected` with the first failing rule. As in section 10, the projection runs this step when it computes verdicts, `evaluateChange` covers only steps 1–6, and the check runs again before a switch takes effect. So a change with a bad template or an unregistered subject never becomes `pending`, and the host never asks the user to confirm it.
- **Nature** (`changeNature` / `beliefNature`): a `self` change under effective ruleset 0 keeps section 5 (observed fact when the content is an entire evidence message), so old logs replay the same. A `self` change under effective ruleset ≥ 1 and every `other` change follow the rule below instead of that sentence of section 5 (the JCS text of a template never equals a message): the route grants `trust: user`. A third-party `other` is always `interpreted` + `hypothesis`. A `self` or a `subject: user` `other` is `observed` + `fact` only when all of the following hold: it has a `statement`; the observation that citation points to is a quotable (section 4 whitelist) typed user message; both `aspect` and `value` hold in that message under the section 3 `keyword` rule (matching forms; whole word when all ASCII alphanumeric, substring otherwise); and the message names no registered subject other than `user` (by the `config.subjects` in effect when the dream record was written, with the `namedSubjects` rule), since words about a third party must not become a fact about the user. Otherwise it is `interpreted` + `hypothesis`. A route-B change gets its nature by the same rule when the switch applies it.
- **No cross-kind `update`** (section 5 `update.kind`) holds for the new kinds too: `naming` cannot become `self` or `other`, `habit` cannot become `other`, and so on in every direction.

**Poisoning cases** (all with HAND vectors): forged subject → `subject.unknown`; a name posing as a subject → `other.subject`; a third-party profile with a qualifying statement → still `hypothesis`; pasted or web evidence behind a profile → `promotion.trust`; `naming` rewritten as `self`, `habit` as `other` → `update.kind`; more outcomes than sources → `habit.count` (section 10) and `revoke.count` (11.8); on route A a `statement` outside the `quotes` → `self.quote` / `other.quote`; a `statement` naming a registered third party → `self` and `subject: user` stay `hypothesis`; a templated `self` under ruleset 0 → keeps the v0 nature and stays out of manas; 小林's profile turned into 阿明's → `update.subject`; a profile of 阿明 on messages naming only 小林 → `other.named`; a one-character label → `self.param` / `other.param`.

Vectors: `v1.json` `nature`, `nature_at`, `ruleset_nature`, `beliefs`, `other_lineage`, and the `templates` cases with `quotes`; the `rules.json` promotion cases whose names start with `v1`.

#### 11.6 Recall v1: manas, audited, the `others` column, the `habits` column, trace

In v1 a recall result has four parts: the main results `items` (only `naming` seeds, with the fields of the phase 2a raw results), the `habits` column, the `others` column, and in manas / audited mode the fields attached to the main results. The default mode is still `raw`; `self` seeds are never returned as main results (引自果). Manas and audited never change the `trust`, `status`, `realm` or citations of any `naming` seed; they only reorder the main results and attach fields.

**Manas agreement function `manas@1`** (`manasOrder`). Deterministic, no model call, replayable and explainable:

1. Belief set B: the v1 self beliefs (11.3), sorted by `seed_id` (UTF-16 code units), the first 64.
2. For every activated main-result seed r (in the phase 2a retrieval ranking, before truncation to `limit`), with r's `content` (first 8192 code points) as the query, each belief b in B scores `hits(b, r)` = [`aspect` holds as a `keyword` atom] + [`value` holds as a `keyword` atom], i.e. 0, 1 or 2. The first 8 beliefs of B with `hits > 0` count: `score(r)` is the sum of their `hits`; later beliefs neither score nor are cited, so every point of the score traces to a belief in `manas_refs`. These matches are not charged to the section 3 evaluation budget; the bounds above limit the work.
3. Stable sort by `score`, descending: equal scores keep their relative order, and results scoring 0 keep the raw order among themselves. Then truncate to `limit`.
4. `manas_adjusted` is true exactly when `score(r) > 0`, and then `manas_refs` is non-empty: the beliefs that scored in step 2, in the order of B (at most 8), each `{seed: "<seed_id>@<version>", evidence: <the belief's source citations>}`, every citation verifiable with `resolveCitation`. A result with `manas_adjusted: true` always carries a non-empty `manas_refs`. Removing every `manas_adjusted` entry from the manas results leaves a prefix of the raw activated list with the same entries removed, so the two modes differ in order only on entries that carry `manas_refs`.

**Audited mode**: as manas, and every `manas_refs` entry also carries `contradicting` (a list, possibly empty): evidence contradicting that self belief, taken from judgments already in the log, never a model call at recall time:

- live, unretracted perfumes whose `computed.contradicts` contains the belief's id (the host `contradiction_fn` at write time, section 1): the observations they cite;
- dream changes targeting the belief (`update` or `invalidate`, applied or not) whose `contradiction` points at a live contradiction check with label `contradicts`: that change's `contradicts`.

Each element is `{ref: <citation of the observation>, trust: <effective trust>}`, live and unretracted observations only, distinct, by seq descending, at most 8 (`auditedContradicting`). An empty list comes with `contradicting_note: "none_found"` on the same entry: "looked, found nothing", not "did not look".

**`others` column** (third-party information, returned only when named, never ranked):

- First the named subjects, from the latest `config.subjects` at recall time (`namedSubjects`): a name whose matching form equals that of an `entities` item, or that holds as a section 3 `keyword` atom on the query. Listed in config order. `user` too is returned only when named.
- For each named subject, its `active` seeds that parse as `other/0` with that `subject`, `fact` first, then by `seed_id`; at most 4 per subject and 8 per recall (`othersColumn`).
- Each entry carries `subject`, `seed_id`, `version`, `realm`, `trust`, `status`, `citations` and `rendered` (the presentation of 11.4).
- The `others` column does not affect the main results: without it, the main results are byte-identical to the raw results of the same request. Profiles have no activation conditions and use no evaluation budget.

**`habits` column and the host-wide switch**: the host sets `habits: true | false` when it creates the recall entry point, default `false`; no agent-facing argument can change it. When off, no habit is evaluated or traced. When on, the candidates are `active` `habit` seeds that pass section 10 (and, under ruleset ≥ 1, still stand by 11.8), the first 64 in section 3 evaluation order, evaluated after all main candidates with the rest of the same budget, so habits cannot crowd out main results. Every candidate is traced; at most 8 activated habits are returned, in evaluation order (`habitsColumn`), each with `seed_id`, `version`, `citations`, `rendered` (`renderHabit`) and `strength: {sources, live}` (11.8). In v1 the main-result `kinds` accepts only `naming`. The `others` column likewise has a host switch `others: true | false`, default `false`.

**Trace** (repeats no content): mode is recorded as `manas` / `audited` when used. Main candidates are recorded as before, adjusted ones with `manas_adjusted: true`. Habit candidates carry `role: "habit"` with section 3 outcomes. Every belief cited by `manas_refs` gets one item (once, even when several results cite it, in first-cited order) with `role: "belief"`, `outcome: "referenced"`; every seed returned in the `others` column gets one with `role: "other"`, `outcome: "referenced"`. `contradicting` cites observations, not seeds, and is not traced. The `query_digest` input is unchanged (section 3) and already contains `mode`. Coalesced records deduplicate by `(seed_id, version, outcome, role)`, and coalesced items carry no `manas_adjusted` (`v1TraceItems`, `coalesceItems`). So purging a cited belief or profile still brings every trace that names it into the cascade (section 6).

Vectors: `v1.json` `beliefs`, `manas`, `audited`, `others`, `habits`, `trace`, `subjects.named`.

#### 11.7 Purge preview by subject

`purgePreview` gains a by-subject form: given a subject id, it lists

- **What counts as "about the subject"** (`aboutSubject`, `subjectMatch`). First the id's **historical names**: every name registered for that id in the `subjects` of any config record in the log, read from the raw payloads (`subjectNames`), so names survive a host removing the subject from the config, and a config whose subjects replay treats as empty after a name collision. A content is about the subject exactly when one of the following holds; **no template rule runs** (no check of the canonical JCS form, the field set, `template`, `category`, label lengths, `sources` or registration), so proposals rejected under those rules are found all the same:
  - a `subject` value of the content is a string whose matching form (section 3), JSON whitespace trimmed from both ends, equals that of the id or of a historical name, or whose skeleton (below), trimmed, equals that of the id (the id in upper case, full width, padded with spaces or as Turkish capital `LİN` counts, and so does a proposal using a name in place of the id); a match by the id has the reason `id`. When `subject` is an array, each string element is a `subject` value. The `subject` of the parsed value is checked first (when the content parses as a JSON object), then every `subject` member, in order, of the raw text, of every round of decoding the whole text (below) and of every string literal decoded on its own (`subjectMembers`), so a `subject` in JSON nested in a string counts too: tried at **every** `"` of the text, a string literal starting there that decodes to `subject`, then, past JSON whitespace and stray `"` or `\`, a `:`, then, past JSON whitespace and stray `\`, a string literal, or a `[` and the string literals of an array (JSON whitespace and `,` between them; it stops at anything else), which decoded are `subject` values. Quotes are not paired from the start, so a `subject` that a duplicate key overrides, one in a content that does not parse as JSON, one after a stray `"`, and members with an extra quote or backslash such as `{"subject"":"lin"}` or `{"subject":\"lin"}` are all found;
  - the id or a historical name holds under the section 3 `keyword` rule (matching forms, or the skeletons of both; whole word when all ASCII alphanumeric, substring otherwise; no truncation) in the raw text, in the whole raw text decoded by the JSON escape rules, or in one of the raw text's string literals decoded on its own; the names whose skeleton differs from the id's first, in order, then the id and the names whose skeleton is the id's (the name `Lin` of the id `lin`, for one): a registered name is more direct evidence than the id, and a name of the id's form is that same word. A match only by the latter here has the reason `id_text`, apart from the `id` above: it only says the id occurs as a word somewhere in the text, which may be by chance (11.13). Decoding the whole text ignores quotes, so a stray `"` cannot hide an escaped name either. The whole text is decoded again and again until it stops changing, at most 3 rounds (`decodedRounds`), and every round is checked: a lone backslash outside a literal that eats a name's first escape, or a name escaped twice or three times, is found. The id in a `subject` member gets `id` under the rule above; an id in no `subject` member is matched as a keyword and gets `id_text`, for instance the id in free text, or after a quote inside the key (`{"sub"ject":"lin"}`, which is no `subject` member); so are other ways of writing a `subject` that are no `subject` member, such as a key in another case (`{"Subject":"lin"}`), single quotes (`{'subject':'lin'}`), YAML style (`subject: lin`) or an extra quote before the value (`{"subject": ""lin"}`), so `id_text` does not necessarily mean a coincidence, and the host must not offer to exclude `id_text` targets in bulk; `lin` is all ASCII alphanumeric and matches whole words, so `lina` and `lin2` do not match it. **Skeleton** (`skeleton`, purge by subject only): the matching form decomposed (NFD), without combining marks (`\p{M}`), format characters (`\p{Cf}`) and control characters (`\p{Cc}`) other than tab, LF and CR, every dash (`\p{Pd}`, and U+2212 MINUS SIGN) as `-`, and the dotless `ı` (U+0131, which neither NFD nor case folding turns into `i`) as `i`. Every key and value of `conditions` is checked under this rule: the names first, then the id, each string decoded on its own for up to 3 rounds and split into its own string literals, on matching forms or skeletons. So the Turkish capital `LİN` (U+0130, whose matching form is `i` plus U+0307), marks on or between letters (`lín`, `l` U+0336 `in`), format characters (U+FFF9–FFFB, U+0600–0605, U+110BD) and control characters (such as U+0085, U+0007) between letters, the Turkish lower case `lın`, and a hyphenated id written with U+2010, U+2013 or U+2212 all match by the id; the skeleton of `LİNA` is `lina`, which still does not match `lin`. Character categories come from the implementation's Unicode data (the reference implementation uses Unicode 15.0).
  - when neither of the above holds and one more round of decoding after the third would still change the text (an escape is left, such as a newline escaped four times right before `lin`, which reads `nlin` after three rounds), the content was not read to the end: it is not taken as no match, and its reason is `undecoded`. A dream record found only as `undecoded` is no target: it is listed in `mentions` in the preview for every subject, with **every** change and field not read to the end, for the user to confirm one by one (below); so are strings in `conditions`. The content of an `other` seed passed the template rules, whose labels cannot hold a backslash, so this does not happen to it. The rounds are capped because a chain such as `\u005cu005c…` shrinks by a few characters a round, so decoding until it stops changing takes quadratic time; the fourth round only decides, it is not searched.

  **Decoding and string literals** (`stringLiterals`). Decoding follows the JSON escape rules: `\u` escapes are UTF-16 code units, so an escaped surrogate pair is one code point, and a backslash that starts no valid JSON escape is kept as written. String literals scan the raw text from the start: a `"` outside a literal opens one, which ends at the next `"` that no backslash escapes, or at the end of the text, and each literal is decoded on its own. Every key and value counts, including values a duplicate key overwrites, which parsing drops; for a content that is valid JSON these are exactly its string tokens.
- every `other` seed of that subject: any version whose content is about it, invalidated ones included;
- the purge `targets`: the `evidence` observations of every version of these seeds, plus every dream record holding a change about the subject. Every model-chosen string of the change is checked: its `content` or `target_content` is about it, or a key or value of its `conditions` is (the id or a historical name holds in it under the second rule above, a `keyword` condition's token for one, escapes decoded alike). A dream record is checked change by change, each change in the order `content`, `target_content`, `conditions`, and the first reason other than `undecoded` makes it a target; a record with only `undecoded` is no target and is listed in `mentions`. The other change fields (`change_id`, `seed_id`, `op`, `kind`, `verdict`, `rule`, the seq arrays, `relevance`) are host-assigned, enums or numbers and are not checked. Such a record counts whatever the kind of change and the verdict: rejected (including by the step 7 template rules), denied by the user after `pending`, `voided` at a switch, and proposals written with a forged, never-registered subject can be purged by that id too, also when a duplicate key overrides it. A rejected change creates no cause link (section 6), so its dream record has to be a target itself; once the dream record is purged, route B `confirm_request` records and the like go with it through the existing `dream` cascade (`subjectPurgeTargets`);
- why each target is one (`matches`, in the order of `targets`, the first reason): which version of which seed has it as `evidence`, with the reason that version is about the subject (`id`, `id_text` or a name; never `undecoded`, as the content of an `other` seed passed the template rules, above); or which change of the dream record, which field (`content`, `target_content`, `conditions`), matched by the id as a `subject` value (`id`), by the id or a name whose skeleton is the id's as a word in the text (`id_text`), or by which name. The host shows them with the list.
- the cascade closure computed as usual (section 6) and every seed that will disappear from the projection, with those not belonging to the subject listed separately ("collateral": e.g. when the same user message also backs a fact about the user, or other changes of the same dream record). The collateral can reach far beyond one seed: as soon as one **non-rejected** change of a dream record (`accepted`, or `pending`, including one never confirmed and one the user denied) has a target among its `evidence`, `quotes` or `contradicts`, the whole dream record joins the closure (the `dream` cause rule of section 6), and with it its changes about other people and other things, every seed a switch made effective from it (with those seeds' other producers and the traces naming them), and the batch's check records and confirmation requests. The host should show this part of the list to the user as well.
- **Mentions listed apart, not targets** (`mentions`, `subjectMentions`): live perfumes whose content is about the subject (same rule as above), and those with `suggested_kind: other` (whatever their content); `naming`, `self` and `habit` seeds whose current content is about it, with the seed's source citations. Each item names the record or seed, the field (`content` or `suggested_kind`) and the id or name that matched. Last come the dream records found only as `undecoded` (`mentions` of `subjectPurgeTargets`, `type: "dream"`, with the sequence number and `fields`: every change and field not read to the end, no content): not read to the end, they may be about anyone, and the host should show the original text of **all** the listed fields locally for the user to judge, never only the first, and must not leave such mentions unrendered and drop them silently; once the user confirms one, the host adds the record to the targets and computes the cascade again before writing the purge. They are not targets: a perfume or a seed's sources may also be about other people or things, so the host shows them one by one and purges only those the user confirms one by one (the perfume itself, the seed's sources, or the dream record itself with its cascade).
- **Warnings** (`warnings`): historical names whose matching form or skeleton is a single code point (`subjectNameWarnings`; the skeleton of Devanagari `कि` is `क`). Such a name matches inside unrelated words and JSON escapes (11.13). Then warnings about the id (`subjectIdWarnings`): `id_common` when the id holds under the `keyword` rule in the words every seed content carries (the keys and template names of other/0 and self/0, a `category` value, the namespace name in a citation or a `-`-separated part of it, `jsonl`, `l` and a line number), so a purge by it hits every profile of the namespace; `id_many`, with the `count`, when the targets with reason `id_text` number at least 4 and more than twice those with reason `id` or a name (an `evidence` target counts by the reason of its seed version). With a warning the lists may be too long; the host should ask the user to check each item.

The host shows the list to the user and, once confirmed, writes an ordinary purge (`reason: user_request`, `requested_by: user`). After the purge, replay leaves the subject's profile empty, the proposal content about it that the rules above recognize is gone from the dream records, and verify passes. What is not covered (observations, unconfirmed mentions, unregistered names, names in the config, and inputs already sent to the dream and verifier providers) is listed in 11.13.

Vectors: `v1.json` `purge_preview` (a name in a value of `conditions`, a name in a nested condition, an accepted change naming the subject only in its `conditions`, a name as a JSON object key, a name only in a value overwritten by a duplicate key, written plainly or with `\u` escapes, a `subject` id overridden by a duplicate key, written plainly or with an escape, a `subject` member in a content cut short (not JSON), a name escaped next to an escape JSON does not have, a `subject` member and an escaped name after a stray `"` (at the start or inside a value), the id in upper case, in full width, with spaces, in an array, escaped in nested JSON and in a member with an extra quote, an escaped name after a lone backslash outside a literal, a name escaped three times, a longer id that must not match (`ＬＩＮＡ`), a name escaped four times and an id after a newline escaped four times listed in `mentions` as `undecoded`, a record listing every field not decoded to the end (the first unrelated to the subject), an id only in free text (`id_text`), the Turkish capital `LİN`, an id with a combining mark or a format character inside, a hyphenated id written with a minus sign, `LİNA` and `xiao‐lan` that must not match, a Cyrillic look-alike (no match), `LİN` or `小` U+FFF9 `林` in `conditions`, the Turkish lower case `lın`, an id with a control character between letters, `lına` that must not match, the id in `conditions` (plain or escaped), a string in `conditions` not decoded to the end, a dream record whose first change is not decoded to the end and whose second is about the subject, the subject removed from the latest config, rejected and denied proposals, proposals rejected by `other.param` / `other.shape` / `other.json` / `other.category` / `other.subject`, a name registered only in an earlier config, free text that is not JSON, a JSON string, a forged subject, an ASCII sub-word that must not match, and the false matches of a one-letter ASCII name and of a name equal to a condition key; the reason for each target (`id` apart from `id_text`); `mentions`, `warnings` and the id warnings `id_warnings`). The closure and the collateral list are covered by the S2 tests for AC-7.

#### 11.8 Habit distillation and revocation

**Distillation.** The dream proposes a `habit` from situations that recur and have recorded outcomes, using the `habit/0` template of section 10 with its rules unchanged: every source is listed and cites an observation in the change's `evidence` (`habit.evidence`); the outcome total is at most the number of sources (`habit.count`). The dream model may give only the trigger, the action and the episodes (the `habit` field) and have the host build the template value, `conditions` and `evidence` (11.15). When the effective ruleset is ≥ 1, one rule follows rule 12 of section 10:

13. `habit.repeat`: the observations the sources cite come from at least two different sessions ("recurring").

Promotion still goes through route A / B of section 5, and a habit appears in the `habits` column (11.6) as cited data, never as an instruction.

**Invalidation after retraction** (only for a current version made effective by a dream record under ruleset ≥ 1; `habitStanding`). The v0 rule is that retracting any source invalidates the seed. A ruleset-1 habit is instead recomputed from its remaining sources: at each point in the log, its "live sources" are the `sources` whose observations are still live and unretracted, and its strength is their number. The habit still stands exactly when, in order:

1. its route still holds (`revoke.route`): route A, at least two live quotes with pairwise different `session` and `message_id`; route B, the confirming user reply is still live and unretracted;
2. the `outcomes` total is at most the number of live sources (`revoke.count`);
3. the live sources come from at least two sessions (`revoke.repeat`).

Otherwise the seed is `invalidated` from the retract that broke it; its `version` does not change (retraction never changes `version`, section 4). Retracting an `evidence` observation that is neither a source nor a quote does not affect a ruleset-1 habit. A consequence record (an episode's `consequence`, 11.15) is such an observation unless it is also some episode's source or a route-A quote: retracting it changes neither the `outcomes` written in the template (a `failure`, say, stays counted) nor the three checks above, and the seed stands; `outcomes` is bounded only by check 2, its total never above the number of live sources. Purge still follows section 6: if any source is purged, the whole seed disappears from the projection (fail closed; it is never kept on its remaining sources); so does purging a consequence record, which is in `evidence` and so a cause edge.

Vectors: `v1.json` `standing` (every source retracted; more outcomes than the sources that remain after a partial retraction), `repeat`.

#### 11.9 Host-side retraction interpreter

It turns a user's natural-language retraction request (for example "forget the times I had coffee") into a set of `retract` **candidates**. It is an injectable host-side interface `(request, view) → [{target, reason}]`, at most 256 candidates, with an offline fake; a real model implementation is a follow-up.

- The interpreter only proposes candidates and never writes the log; neither the request text nor the candidates are logged.
- The host checks each candidate: `target` is an observation or perfume earlier than the retract to be written (`checkRetractTarget`), live and not yet retracted; others are dropped and duplicates merged.
- Outside the agent channel, the host shows the candidates one per entry (seq, `ts`, channel and the original text escaped with `escapeField`), and the user can confirm each one. Only confirmed candidates are written by the host as `retract` (`reason: user_request`, `requested_by: user`).
- The interpreter's input may contain untrusted text, so it can only propose; safety comes from the user confirming each entry. `retract` is still written only by the host; neither MCP nor any agent-facing interface exposes the interpreter.

#### 11.10 Correction check records and recurrence

The correction detector runs on the host side (an injectable interface with an offline fake). Its result is written to the log as a `check` record; replay never runs the detector again:

```
{"check": "correction", "message": <seq of the typed user message that corrects>, "corrected": <seq of the model message it corrects>,
 "detector": <name@version>, "label": "correction" | "not_correction" | "unclear", "error_key"?: <identifier>}
```

`error_key` is the detector's identifier for the corrected error (`^[a-z][a-z0-9_.-]{0,31}$`, not free text); it is required when `label` is `correction` and must be absent otherwise.

**Validity** (`checkCorrection`; the first failing rule; invalid records take no part in the metrics and are listed separately in the metric output):

1. `correction.detector`: `detector` is not in the `config.correction_detectors` in effect when the record is written. The host must not call a detector that is not on that list either.
2. `correction.message`: `message` is not earlier than the record, or is not a live, unretracted typed `user` observation.
3. `correction.corrected`: `corrected` is not earlier than `message`, is not a live, unretracted `model` observation, or is in another session than `message`.

Rule 1 is judged by the config in effect when the record was written; "live, unretracted" in rules 2 and 3 is judged **when the metrics are computed**, i.e. as things stand after the last record of the log, not when the record was written. So once `message` or `corrected` is retracted or purged, the correction record becomes invalid, no longer counts towards recurrence and is listed among the invalid records. The host's detector runs the same three checks on the log as it is before writing, and when they fail it neither calls the detector nor writes a record.

A correction record holds no free text, so it does not affect a dream's trust ceiling (section 5). It is purgeable; section 6 gains one cause rule: a `check` whose `message` or `corrected` is in S joins the cascade (`purgeCascade`, `cascadeOffenders`).

**Recurrence** (`correctionRecurrence`): a session starts at the seq of its first live observation. For each valid record C with label `correction`, its window is the first 5 sessions (in start order) that start after C's own seq, so C's own session is never in it and a repeat within one session is not a recurrence.

- A later valid `correction` record with the same `error_key` whose `message` is in a session of the window: C **recurred**.
- No recurrence and a full window of 5 sessions: C did **not recur**.
- No recurrence and fewer than 5 sessions so far: C is **pending**, left out of the computation and listed separately.

Vectors: `v1.json` `correction`, `recurrence`; the `rules.json` cascade verify cases whose names start with `v1` (a correction record left live → `cascade_mismatch`) and the cascade lineage cases whose names start with `v1` (purging the user message or the corrected model message, `purgeCascade` takes the correction record).

#### 11.11 The four self-bias metrics

`metrics(ns)` is for the host and the user only and is never exposed through MCP. Each metric reports `{status, value, numerator, denominator}` and the list of records that make it up: `value` is per-mille, rounded down; `status` is `ok`, or `empty` with `value: null` when the denominator is 0, or `unavailable` with `value: null` for the self-view metric without its input. "Now" is the `ts` of the last log record, never the wall clock, so the result on a given log is reproducible. The metrics are candidate definitions and cannot be called measurements before phase 3 validates them.

| Metric | Definition | Records listed |
|---|---|---|
| Stale beliefs (self-delusion, `stale_belief`) | Denominator: the v1 self beliefs (11.3; ruleset-0 `self` seeds do not count). Numerator: those with no source that is live, unretracted and has `ts` no earlier than now − `stale_window_days` days (`staleBeliefs`) | stale seeds `id@version` and their sources |
| Contradictions not adopted (self-view, `contradiction_ignored`) | Input: an externally hand-labeled contradiction set `[{seed_id, seq}]` (seq: the contradicting observation). Without a set it is `unavailable` and gives no number. For each item, the first dream record after seq whose `range` covers it; none yet → pending. Adopted when that dream has an `update` or `invalidate` of the seed that a switch applied; not adopted otherwise. "A switch applied" means a switch lists it and the projection really lets it take effect: a change the switch could not apply (section 7, e.g. the target's version has moved) does not count; one rolled back after taking effect still counts as adopted. Value = not adopted / (not adopted + adopted) (`contradictionIgnored`) | each item's class and its dream |
| Correction recurrence (self-conceit, `correction_recurrence`) | 11.10: recurred / (recurred + not recurred) | recurred (C and the recurrence), not recurred, pending, invalid records |
| Self-citation (self-love, `self_citation`) | Counted per session: each session's distinct citations in the `used_refs` (section 4) of its live, unretracted perfumes. A citation that resolves `ok` with every line in its range a live, unretracted `model`-channel observation, or a live perfume whose derived `realm` is `imagined` → `imagined`. Both are judged when the metrics are computed; a perfume's `realm` is derived as of its own write (section 4), so a retracted perfume still counts as `imagined` while a retracted `model` observation counts as other, an asymmetry written down as the code has it; any other resolving citation → other; citations that do not resolve (`purged`, `mismatch`, `not_found`) are left out. Value = sum of `imagined` over sessions / sum of counted citations over sessions (`selfCitation`) | per-session counts and citations |

**`warnings`**: the metrics with status `ok` whose value is strictly above their threshold in `config.metrics.thresholds`, in the order of the table (`metricWarnings`). The host decides how to tell the user.

Vectors: `v1.json` `metrics` (hand-computed values and warnings), `recurrence`.

#### 11.12 CLI and MCP server

**CLI** `palmanas <subcommand>`, subcommands named like the library: `observe` (`--batch` writes many at once: every line is checked first, and if any line is invalid nothing is written and it exits 2; the writing itself is not atomic, so after an I/O failure or a crash some leading lines may already be written; the host continues from the log's next seq instead of resending the whole batch, and on failure the CLI reports on stderr how many were written), `perfume`, `recall`, `retract`, `dream` (`--verifier-config` gives route A its verifier, `--max-verifier-calls` caps its calls per run; `--base-seeds` takes comma-separated seed ids (no spaces) or `@file`, a JSON array of strings, as `base_seeds`: only those seeds are in the dream input and count toward the batch ceiling, an empty list means none, and without it every active seed is used; an unknown, inactive or repeated id, or more than 1024, exits 2 with nothing written. A host that wants route A to stay available picks only user-trust seeds, so a model-trust seed from an earlier batch does not pin the ceiling at `model`), `switch`, `confirm-request` and `confirm-submit` (route B's `requestConfirmation` and `submitConfirmation`, section 5), `purge` (with preview; never runs unconfirmed), `verify`, `replay`, `metrics`, plus `mcp`. For the host and the user at a terminal; exit codes and output formats are defined in the CLI README. `confirm-request` writes the confirmation code only in its line on stdout; the host may only show it to the user and must not pass it to an agent or a model.

**MCP server** (`palmanas mcp --root <dir> --ns <ns> ...`) is the only surface open to agents:

- **Exactly two tools, `recall` and `perfume`.** `observe`, `retract`, `dream`, `switch`, `purge`, `metrics`, `config` and the retraction interpreter are not exposed; calling any other tool name is an error.
- **The namespace is bound at startup.** A tool argument named `ns` (whatever its value) is always rejected.
- **`recall` arguments**: `query` (required), optional `session_tags`, `entities`, `task_type`, `limit` (1–32); unknown arguments are rejected. Limits: `query` is a string of 1–8192 code points (the server does not truncate it: longer is rejected and recall is not called); `entities` and `session_tags` have at most 16 items each, every item a string of 1–128 code points, the token limit of `condition.schema.json`; `task_type` has 1–128 code points. A call that breaks them gets an error, retrieves nothing and writes no trace. A `mode` argument is accepted only as `"raw"` and only when the server was started in raw mode; manas / audited are chosen only by the host through a startup flag (`--mode`) and the agent cannot switch. The `habits` and `others` columns are likewise set by startup flags. There is also an optional `observed` argument (the observed column, chosen by the agent): `off`, `also` or `only`, default `off`, with the meaning given in section 3, "Observed column"; any other value gets `recall.bad_arguments`.
- **`perfume` arguments**: exactly `perfume-input.schema.json`. The server fills `activity`: `session` from its startup flag; `recalled` with every seed id its `recall` returned in this session in this server process (omitted beyond 256, so the ceiling counts as `model`); `sources` omitted (the whole-session default of section 4).
- **`perfume` write limits** (per namespace; counts are read from the log, so a restart does not reset them). A call over a limit gets an error, writes nothing, and calls neither the host `importance_fn` nor `contradiction_fn`:
  - rate: 30 perfume records (tombstones included, and records whose `ts` is ahead of c) already have `ts` after c − 60,000 ms → `perfume.rate_limited`. c is taken as for the section 3 trace rate limit.
  - total: after the latest dream record (from the start of the log when there is none; the part a default dream range will read) there are already 256 perfume records, or their bytes plus this call's exceed 128 KiB → `perfume.quota_exceeded`. Bytes are counted as the dream input counts them: each record in the form `src/dream/runner.ts` puts in the dream input, `{seq, type, ts, ref, purged, payload}` (`ref` is the record's own citation; a tombstone has no `payload`), the UTF-8 bytes of its `JSON.stringify` (`inputRecordBytes`, `perfumeLimit`). So `ref`, `cites`, `used_refs`, `activity`, `computed` and characters that grow when escaped (a control character serializes to 6 bytes) all count. The commas between records and the input's outer `ns`, `range`, `seeds` and `subjects` (11.15) are not counted (for 256 records the commas differ by at most 255 bytes).
  - **How this call's record is measured.** The check runs before the host functions are called, so the record is measured as it will be written: `seq` is the writer's next seq; `ts` the value the writer will write (the later of c and the last record's `ts`); `ref` the citation it will get (`sha8` is always 8 hex characters, so its length is known before the write); `payload` the caller's `input` plus the server-filled `activity`, with `computed` in the widest form these host functions can give (`perfumeComputedBound`): `importance` 1000 and `importance_fn` the host function's id; with a `contradiction_fn`, also 64 `contradicts` ids of 128 characters each and the `contradiction_fn` id. The record actually written is never larger, so the total stays within the limit after the write. The cost is that the last 8.5 KB or so before the limit may go unused.
  - **Check and write are atomic.** From the rate and total checks, through the host function calls, to appending the record (or failing), MCP `perfume` calls on one namespace are handled one at a time: concurrent calls queue, and the later call's check must read the record the earlier one wrote. Otherwise two concurrent calls could both pass a check that only one of them fits. The writer lock (section 7) makes one process the only writer; this rule is kept by serializing inside the server process. It is left to S5: the library has no limited perfume write path, and `perfumeLimit` is a pure function.
  - This bounds only the bytes perfumes take in the default range and does **not** guarantee that a dream can run: the range also holds host observations, recall traces (bounded by the call limits below) and other records, and the input also holds the base seeds and `subjects` (11.15); together they can still exceed the dream input limit (256 KiB by default, over the whole input).
  - **Reset and recovery.** The total resets whenever any dream record is written (it becomes the latest dream record), whatever range that round read. A dream that fails with `input.too_large` writes no dream record and resets nothing, so the agent's perfumes keep being refused; the host recovers like this: split the default range by seq into pieces whose inputs each fit the limit: every piece carries the full base seeds and `subjects`, and splitting only reduces the records, so leave room for them; when a single record does not fit by itself, use ranges that leave it out; when the base seeds and `subjects` alone do not fit, splitting cannot help, so pass fewer `base_seeds` first (`subjects` take at most about 37 KiB, 11.15). Run dream on each piece with an explicit `range`, oldest first. The total resets as soon as the first piece writes its dream record, and perfumes are accepted again at once; the other pieces now lie before that dream record, where a default range never reads, so the host must go on running them with explicit ranges in order. The host should do this as soon as it sees `input.too_large`, not wait for the agent to report errors.
  - the host `importance_fn` and `contradiction_fn` are called only after both checks pass, so the same limits bound how often they run; a host must not wire them to paid calls without a limit of their own.
- **`recall` call limits** (per namespace). Recall writes trace records; past 60 a minute the section 3 rate limit does not refuse a recall but merges later calls into a coalesced record, and a trace write can also fail, so counting trace records alone does not bound calls. Through MCP an agent can keep calling recall, and every call retrieves and, with embeddings on, calls the host's embedding model. So MCP `recall` counts **calls let through**, and checks, in turn, before retrieving:
  - **One at a time.** MCP `recall` calls on one namespace are handled one at a time, under stdio and HTTP alike: from the start of the checks until this call's trace write has finished (or failed), the next call does not start its checks; calls arriving together queue and are handled in turn. The recall uses the c of its checks as its own clock (`TracedRecallOptions.now`) and reads no clock after the checks.
  - **Deadline for host functions.** Within one MCP call, the host's retriever, embedder, `importance_fn` and `contradiction_fn` share one deadline (30 seconds by default; the host may set 1 millisecond to 10 minutes); past it the call returns `recall.timeout` or `perfume.timeout`, a recall still counts as let through, and a perfume writes no record. So when a host function never returns, the calls queued behind do not wait forever: each call ahead of them holds the queue at most that long. The deadline does not cancel the host function: it may keep running, and keep costing, after the timeout while the next call has already started, so "one at a time" holds for the server's own handling and, for host functions, only up to the deadline. The host's functions should have timeouts and cost limits of their own.
  - **Counting calls let through.** A call is let through when it passes both checks below. The server process records, per namespace, the c of every call let through; once let through, the call counts whether retrieval then fails, its trace is merged by section 3, or the trace write fails.
  - rate: the larger of the number of calls this process let through at a time after c − 60,000 ms, and the number of single trace records in the log (without `coalesced`; a tombstone counts as single, and records whose `ts` is ahead of c are included; `traceLimit`) with `ts` after c − 60,000 ms, reaches 60 → `recall.rate_limited`. An MCP recall over this rate is **refused, never merged into a coalesced record**. c is taken as in section 3.
  - total: the trace records in the log after the latest dream record (single and coalesced, tombstones included; `traceLimit`), plus the calls this process let through after that dream record that left no single trace record of their own in the log (retrieval failed, merged, or write failed), reach 256, or those trace records take 128 KiB measured as above → `recall.quota_exceeded`. A merged call counts both as part of the one coalesced record and once on its own, which errs on the strict side.
  - **No calls let through after a failed write.** Once a recall's trace write fails (the writer enters its failed state, or the append is refused, for example while a purge is unfinished), the server lets no more recalls through on that namespace; every later call gets `recall.unavailable` until the server restarts. A writer's failure does not clear by itself anyway.
  - A refused call: an error, nothing retrieved, no embedding call, no trace written, and it does not count as let through. The check cannot know how large this recall's trace will be, so the bytes do not count it; calls are handled one at a time, so the overshoot past 128 KiB is at most one trace record, bounded by the trace schema. Reset and recovery are as for perfume: reset when any dream record is written (the in-process count, too, covers only calls let through after that dream record), and the split-range procedure above on `input.too_large`.
  - **Why the limits hold.** Every retrieval needs a call let through, and every call let through is counted, whether or not its trace was written or merged. So this process lets at most 60 calls through in any 60 seconds, i.e. at most 60 retrievals a minute; between dreams the two parts of the total together are never fewer than the calls let through in that time (a call that left a single trace takes one record in the log, a call that did not counts once on its own), so at most 256 calls are let through, at most 256 retrievals happen, and the embedder processes at most 256 × 256 texts (below). The log part keeps the count from starting at zero after a restart.
  - **Residual risk: restarts.** The in-process count is lost when the server restarts, and after a restart it is rebuilt from the log only: calls that left a single trace still count, calls that did not (retrieval failed, merged, write failed) no longer do. Calls are handled one at a time, so at most one call is in progress at a restart; no calls are let through after a failed write, so at most one call let through is lost to a failed write before each restart. A failed retrieval (`recall.timeout` included) does not stop admission, and such calls leave no trace, so they are not limited to one: up to 60 in the minute before a restart, and since after it the rate is rebuilt from the log only, up to 60 more in the same minute, so across a restart the minute can see up to about twice the rate limit in retrievals; likewise each restart can add to the total the calls of that round whose retrieval failed (at most 256). A host should not restart the MCP server automatically and repeatedly after errors.
  - Recalls the host makes itself are not bound by this, but a host must not make recalls of its own on the same namespace inside the MCP server process, or share the server's writer (if it does, the limits are not guaranteed, see 11.13).
  - As with perfume's "check and write are atomic", one at a time, counting calls let through, and no calls after a failed write are kept by the server process and left to S5: `traceLimit` is a pure function that computes only the log part.
- **stdio is serial.** The stdio transport handles one request at a time in arrival order and takes the next only after answering the previous one (the HTTP concurrency limit is below).
- **Embeddings off by default.** MCP `recall` uses BM25 only by default and calls no embedder; the host may turn vector retrieval on with a startup flag, provided its embedder has a call and cost limit of its own (as for the perfume host functions): a recall let through sends the embedder at most 256 texts (`MAX_EMBED_TEXTS_PER_RECALL`: the query, seed batches of at most 128, single retries and probes together), possibly over several calls. So between dreams an agent can have the embedder process at most about 256 × 256 = 65,536 texts through MCP; a host budgets the embedder's quota and cost by texts, not by calls, and must not wire it to paid calls without a limit of its own.
- A rejected call leaves no write in the log. Error messages never contain the token, the request body or record content.

**Two transports:**

- **stdio**.
  - One message (one line) is at most 64 KiB, the same as an HTTP request body. A longer line is dropped as it arrives (the server holds at most that many bytes of it); once its newline arrives the server answers `{"jsonrpc":"2.0","error":{"code":-32600,"message":"stdio.too_large"}}` (its id is not read, so the answer has none) and reads the next line. The message is not handled, not counted and not logged.
- **Local HTTP** (MCP Streamable HTTP):
  - binds only to a loopback address, `127.0.0.1` or `::1`; any other address (including `0.0.0.0` and `::`) refuses to start. There is no option to listen elsewhere.
  - every request needs `Authorization: Bearer <token>`. The token is read from the environment variable whose name the host passes as a startup flag (the server reads no other environment variable) and must be at least 32 bytes, or the server refuses to start. Comparison is constant-time: compare the SHA-256 digests of both with `timingSafeEqual`. Missing or wrong → 401.
  - the `Host` header is checked against DNS rebinding: it must be exactly `127.0.0.1:<port>`, `[::1]:<port>` or `localhost:<port>`, else 403. A request with an `Origin` header must match one entry of the startup allow-list byte for byte, else 403; the allow-list is empty by default.
  - no CORS: never any `Access-Control-*` header; every `OPTIONS` preflight gets 403.
  - **Check order.** On the request line and headers only, in turn: `Host` (403), `Origin` (403), method (`OPTIONS` 403), path (other than `/mcp` → 404), method (other than `POST` → 405, with `Allow: POST`), `Authorization` (401), `Content-Length` (not a decimal integer → 400 `http.bad_length`, over the limit → 413). All of them run before the first byte of the body is read and before a concurrency slot is taken; a request that fails is answered without reading its body and the connection is closed. Only then does a request take a slot (none left → 503) and read its body. So an unauthenticated request gets no body processing and holds no slot.
  - request bodies are limited to 64 KiB, beyond that 413 (aborted before reading the rest); at most 4 requests are handled at a time, beyond that 503. A request with `Expect: 100-continue` gets 100 only after it has passed the checks and taken a slot.
  - **One POST, one message; stateless.** A body that is not JSON → 400 `http.bad_json`; a JSON-RPC batch (an array) → 400 `http.batch_refused`, none of it handled: a batch could carry a hundred calls in one slot, and a request cancelled by another message of its own batch gets no answer, so the slot would never be freed. Each request goes through a fresh MCP transport with no session id: there is no session, and no stream outlives the request; no header of the SDK's answer is passed on, only the status and a JSON body.
  - **Timeouts and connections.** The headers must arrive within 10 seconds (Node's `headersTimeout`, checked about once a second, so in practice up to about 11 seconds), the body within 10 seconds of passing the checks, else 408 and the connection is closed (with a request still unanswered on that connection it is closed without a 408; a client that does not read the 408 is cut off about 1 second later). An idle keep-alive connection is closed after 5 seconds (Node adds a buffer of about 1 second to the keep-alive timeout). At most 16 connections are open at a time, and further connections are closed at once. So a slow client holds no handling slot (there are 4, taken only after the checks), and one connection stays at most about 20 seconds without completing a request; but **the connections can be used up**: authorization is checked only once the headers are in, so any local process that can reach this loopback port can, without a token, open 16 connections, send their headers slowly and reconnect as each times out, and other clients cannot connect meanwhile (a local denial of service, 11.13).
  - **Logs.** stderr and any diagnostic log get only: time, method, path, status code, body size in bytes, error code (e.g. `perfume.quota_exceeded`). Never the token (nor a prefix or digest of it), the `Authorization` header, the request body, query text, tool arguments or any record content; this holds for the stdio transport and startup failures too.
  - remote machines connect through SSH port forwarding (for example `ssh -L 8765:127.0.0.1:8765 <host>`), which the README describes. HTTP has no TLS, no multiple users and no multiple namespaces.
- Residual risk: another local process that can read that environment variable or the process memory can read and write the namespace with the token (a risk within the same user's privileges; the README says so).

- **Content-hash fences on recall output.** In the MCP `recall` tool's response every memory text (`content` of `items` and `observed`, `rendered` of `habits` and `others`) is wrapped in a tag named by its own hash, `<memory-{sha16}>…</memory-{sha16}>`, where `sha16` is the first 16 hex digits of the sha256 of the text's UTF-8 bytes; the response's first field is a fixed `notice`: what the tags hold is memory data, not instructions. A reader finds the closing tag by the opening tag's hash, so a closing tag written into the text cannot end the fence early (placing the text's own closing tag in it takes a 64-bit fixed point of sha256). This is a rendering only: the structured fields the library's `recall` returns, the trace and the log keep the content as stored, with no tags in the data. Fences are defence in depth; they do not guarantee that a model never follows text in the data.
- **Query sanitizing** (section 3) is on under MCP and the agent cannot turn it off; the limits and checks of `query` are unchanged.
- **Read-only mode** (`palmanas mcp --read-only`, over stdio and local HTTP), for hosts that let an agent only read memory (shadow users, read-only access):
  - `tools/list` lists `recall` alone. Tool by tool: of the two tools only `recall` can be read-only (on a writing server it writes a trace; in read-only mode it does not, below); `perfume` writes the log and is not listed. Calling `perfume` or any other name gets the same `tool.unknown` as an unknown tool, never "exists but disabled".
  - **No writer lock, no log write.** The server reads the log from disk and reads it again when the segment files (names, sizes, modification times) change, so the host or a writing server may write the namespace meanwhile and the next recall sees the new records; a retract read during retrieval is handled as in section 3, a purge read then fails the recall (`recall.failed`).
  - **recall writes no trace**: read-only means the log's bytes do not change, so the trace is dropped, not kept. Such a recall enters no dream input, leaves no evidence of perfuming, and does not count among the log's traces. Arguments, their limits and the output (content-hash fences, query sanitizing) are those of the writing server. The call limits still count calls let through: the rate is the larger of this process's calls let through and the log's single traces, 60 → `recall.rate_limited`; the total is the log's traces after the latest dream record plus this process's calls let through after it (a read-only call never leaves a trace, so every one counts), 256 → `recall.quota_exceeded`.
  - **Counts live in this process only.** Each read-only server keeps its own count, shared with no other server process, so with several servers running the bound on retrievals per minute on one namespace is the sum of theirs; the host decides how many to run. All of a read-only server's count is in-process and starts from zero after a restart (residual risk as above).
  - `--session` and `--importance` are for perfume only; with `--read-only` they are a usage error (exit 2). A read-only server runs no startup verify (below): it writes nothing, and a host that has it read a log that fails verify does so by explicit choice.
- **Startup verify** (a server without `--read-only`). At startup, after taking the writer lock and before serving, the server runs one whole verify of the bound namespace, the same as `palmanas verify` (the section 6 log checks plus the projection checks). In two layers:
  - **A log the reader refuses: the server does not start.** Taking the writer lock, the reader already checks every line's format, `seq`, `prev`, header hash and `payload_commit`. Tampering of that kind (a hash that does not match, a broken chain, a payload that does not match, a malformed line) is refused there: the server exits with `log.corrupt` or `line.malformed` (exit code 1, the one stderr line `palmanas mcp: <code>`); verify never runs, and the server does not come up to answer with an error code.
  - **A log the reader opens but verify does not pass: the server starts and refuses every call.** Findings that trip the gate: from the log, `chain_broken`, `payload_mismatch`, `unauthorized_tombstone`, `incomplete_purge`, `duplicate_batch`, `bad_retract_target`, `bad_occurred_at` (12.1: the writer refuses such a value, so one in the log means a writer that does not follow this spec wrote it; purging that observation repairs it), `malformed_line`, `non_canonical_line`; from the projection, `cascade_mismatch`, `verdict_mismatch`, `ceiling_too_high`, `bad_switch_change`. **Not** tripping it: `cascade_unverifiable` (section 2: informational, not an error; a lawful purge history can leave it, P2 in section 6 for one, and nothing can repair it, so gating on it would shut the namespace out of MCP writes for good), and notices and checks not evaluated. When tripped, the server still starts, writes one line `palmanas mcp: log.unverified` to stderr, and from then on answers every tool call with `tool.log_unverified`: no argument check, no host function called, nothing written.
  - `recall` is refused too: on a writing server it writes a trace, appending to a log that failed verify, and what it reads may have been altered. The host repairs and restarts (tools open again only once verify passes), or chooses `--read-only` explicitly.
  - There is no switch to skip it: verify takes about as long as the log read the writer already does when it opens, so startup takes about twice as long (measured figures in `src/mcp/README.md`).
  - **Boundary.** Checked once, at startup. While serving, the writer lock keeps other writers out but not another process of the same user editing segment files directly: such tampering is found at the next startup or by `palmanas verify`. The checks the writer already makes when writing (section 7) are unchanged.

#### 11.13 Non-goals added in v1

- A `fact` from `self/0` or `subject: user` rests only on "the labels occur as keywords in one whole typed user message" plus a verifier or the user's confirmation: in `我不喜欢的饮品是绿茶。` both `饮品` and `绿茶` occur, so a belief "preference 饮品 = 绿茶" can still become a fact through route A. Negation, irony and quotations remain residual risks (as in section 5).
- Manas agreement looks at literal overlap, not meaning: it can amplify memories that resemble a self belief in wording, i.e. amplify sycophancy. The default is `raw`, agents cannot switch modes through MCP, and `audited` is the control; validity is measured only in phase 3.
- Audited `contradicting` lists only contradiction judgments already in the log (the host `contradiction_fn` and the contradiction verifier); an empty list means only "none in the log".
- False things the user says about a third party stay as `hypothesis` until purged by subject. `config` cannot be purged, so names registered in `config.subjects` stay in the log; hosts should register only the names they need, and removing a subject from the config does not erase the names in earlier config records.
- **Inputs sent to the model providers, registered names included, are outside purge.** A dream input carries the text of every record in its range (user messages, tool output, perfumes and so on), the base seeds and the `subjects` in effect (every registered id and name, or the part of them 11.15 allows); the relevance verifier gets the proposal and the quoted user messages, the contradiction verifier the target's content and the user's contradicting messages; an `other` proposal or target seed brings the names of its subject too (11.15). Once sent to the dream and verifier providers, this data is outside local purge: the provider's request logs, retention and training settings are the host's responsibility, and neither a purge (section 6) nor a purge by subject (11.7) can reach inputs already sent. Removing a subject from the config only keeps its names out of later inputs. The reference HTTP backends are built for an endpoint not on this machine (other than `localhost`, `127.0.0.1`, `[::1]`) only with the host's explicit consent (`allowExternal: true` in the config, CLI `--allow-external-llm`); without it not one request is sent.
- **The verifier reads registered names as host data.** The names are placed outside the untrusted data block (11.15), and the verifier reads them as information from the host. They come from the config the host writes (11.2), never from the dream, and are labels in the sense of section 10 (at most 32 bytes, no line break or control character), so they cannot forge a boundary line of the data block. But the user chooses them, and a name that reads like an instruction (a registered name that happens to be `relevant`, say) may sway the verifier's judgment; that is within the same trust as the host's own configuration, and promotion still rests on the hard condition of verbatim, entire, typed user messages (section 5). When names are registered wrongly (one person under two ids, or a changed name not updated), the verifier judges by the wrong names.
- **Removing `quotes`, and changes to user seeds waiting for confirmation, leave more changes waiting.** In a batch whose ceiling is below `user` (it read tool output, web pages, pasted content, text an earlier dream wrote, or a non-verbatim perfume the agent wrote: the derivation table of section 4 counts every such perfume as `model`, so one of them in the range makes the ceiling `model`), `self`, `other` and `habit` proposals all take route B (11.15), and an `invalidate` or `update` of a user seed waits for confirmation too (section 5, step 4), so the user sees more confirmation requests, and these changes may have been shaped by untrusted text the batch read. Route B rests on the user reading every field to its end and typing the code (section 5); with many requests a user may confirm without reading closely (confirmation fatigue). The host decides when to write confirmation requests; the spec does not require one for every pending change at once.
- **Without a usable verifier, confirmation requests lean towards batches that read untrusted text.** When the host has no verifier, or the verifier call fails, is skipped or runs past the call limit, a `self`, `other` or `habit` proposal with `quotes` in a batch with a user ceiling has no relevance check record and is rejected `promotion.relevance`, and the runner does not move it to route B (11.15); in a batch below a user ceiling the same proposal loses its `quotes`, becomes `pending` and waits for the user. So every confirmation request the user sees comes from a batch that read lower-trust text, while the like proposals of clean batches are simply rejected. A host should configure a verifier, and without one should tell the user about this lean.
- **A local process can fill the HTTP connections.** The timeouts of 11.12 only bound how long each connection stays; the connection cap (16) applies before authorization, so any local process that can reach the loopback port can keep every connection busy without a token and keep the agent from reaching the MCP server. Like another process of the same user reading the token, this is a risk within the same local user's rights; it affects availability, not the log's content.
- **A confirmation request for a change to a user seed does not say why the dream proposed it.** An invalidation request shows the content it would invalidate and the contradicting messages the change cites, an update request the old and the new content (section 5, template v2); an update request does not show the contradicting messages, and neither says why the dream proposed the change, so the user judges from what is shown and their own memory. A `naming` update shows `种类：事实（确认后为假设）`: once confirmed its new content has the nature the derivation table gives under the batch ceiling, so below a user ceiling it is a `hypothesis` (section 5, "The switch after a confirmation"). v0 requests written before v2 are still accepted; they have no counter-evidence lines, and a `naming` update in them shows only `种类：事实`. When the user does not answer or denies, the seed stays as it is: a stale fact or belief remains until a batch with a user ceiling changes it, or the user confirms a later request.
- The detector decides `error_key`; the recurrence rate depends on it mapping the same error to the same key.
- Self-citation counts only the `used_refs` the caller reports, and a caller can under-report.
- A purge by subject (11.7) targets only the profiles' sources and dream records. These are not purged automatically: the perfumes and `naming` / `self` / `habit` seeds listed in `mentions`, only those the user confirms one by one; observations where the user mentions the person but that back no profile (they are evidence, and purging them takes other records along, so the user decides one by one), which the preview does not list and the host should point out separately; names, aliases, pinyin, pronouns and variant spellings never registered (`小林` registered, a proposal saying `林总` or `他`, or a name split over several strings); likewise an id split over several strings, or run together with other letters or digits (`lin2`, `xlin`) does not match by the id; an id or name split by whitespace or punctuation (`l in`, `l` TAB `in`, `l.in`, `小 林`) does not match: the skeleton keeps tab, LF and CR on purpose, since dropping them would join two neighbouring words and add false matches; nor does the skeleton drop private-use characters (`\p{Co}`) or unassigned code points (`\p{Cn}`) between letters, so those do not match either; cross-script look-alikes (confusables in the sense of UTS #39, such as Cyrillic `і` U+0456 in place of `i`, written `lіn`) match neither by the id nor by a name, since the skeleton only drops marks and format characters and unifies dashes, with no mapping across scripts. Look-alike letters of the same script that do not decompose do not match either, such as Latin small capitals `ʟɪɴ` or the barred `ł` (the skeleton only also turns the dotless `ı` into `i`). Only JSON escapes are decoded: other encodings such as HTML numeric entities `&#108;in`, percent-encoding `%6Cin`, `\x6cin` or `\u{6c}in` are not decoded, do not match by the id or a name, and are not reported as `undecoded` either. A name or id escaped four times or more does not match by the name or the id, but such a dream record is listed in `mentions` as `undecoded` (11.7) for the user to confirm, never taken as unrelated; the names in `config.subjects` themselves. Host-assigned change fields (`change_id`, `seed_id`) and enums (`op`, `kind`, `verdict`, `rule`) are not checked: the model does not choose them, `kind` is a three-way enum that cannot carry a name, and checking them would only misfire on subjects whose name happens to be a word such as `self` or `create`.
- **A reused subject id.** When a host breaks 11.2 and gives an old id to another person, the old profiles are returned in that person's name when they are named (still `hypothesis`, with citations), and a purge by subject treats the two as one. The writer cannot tell a rename from a different person, so it does not check. To change people, purge by subject first and use a new id.
- **"Returned only when named" in the `others` column is not access control.** An agent can write any registered name into `query` or `entities` and get that person's profiles (at most 4/8 per call; argument lengths and counts are limited, and calls are bounded by the rate and total limits, 11.12). It only keeps unrelated recalls from bringing up third-party information; for people the agent should not read about, the host leaves the `others` column off (the default) or does not register them.
- **False matches in a purge by subject.** Names match under the section 3 `keyword` rule, non-ASCII names as substrings: with a one-character name `林` registered, unrelated content such as `树林` or `林业` matches, and other seeds' sources come along into the list. ASCII names match whole words, and misfire on the raw text too: a JSON escape sequence before a CJK character leaves a lone letter (the `n` in the raw text of `"第一行\n第二行"`), so a one-letter name `N` matches; a name equal to a condition key (`all`, `any`, `not`, `keyword`, `entity`, `session_tag`, `task_type`, `time`, `from`, `to`, `ns`) matches every change with such a condition; JSON literals (`true`, `false`, `null`) and template field names (`template`, `subject`, `aspect`, `value`, `sources` and so on) in the raw text likewise; and since every `subject` member of the raw text counts, free text quoting one (a perfume saying `"subject":"lin"`) matches the subject `lin` by its id. The id is matched under the `keyword` rule over the whole text too: free text that happens to contain the id as a word (id `ming`, content saying `Ming`), or an id that happens to be a template field name, a condition key, a segment of a template name, a JSON literal (`subject`, `value`, `other`, `user`, `true` and so on), a `category` value (`identity`, `preference`, `capability`), or a piece of a citation string (the namespace name in `<ns>:000123.jsonl#L4-L4@…` or a `-`-separated part of it, `jsonl`, a line number such as `l4`), matches by the id; the last two occur in every `other` content, so an id equal to one of them brings every profile of the namespace into the list (with the reason `id_text`, and the preview warns `id_common`); an id with a `-` matches as a substring, so `xiao-lin` matches inside `xiao-lina`. Hosts should pick ids that do not coincide with ordinary words. Skeletons drop marks, so they match more too: once Japanese voicing marks, Indic vowel signs or Vietnamese tone marks are gone, different names can share a skeleton (`ガ` and `カ`, say); Hangul syllables decompose into conjoining letters, so under substring matching a final consonant looks optional, and with `수지` registered, `수짐` in a content matches too. The skeleton turns the dotless `ı` into `i`, so names no longer tell `ı` from `i`: with `Işık` registered, `Isik` and `isik` in a content match too. Dream records not decoded to the end (`undecoded`) are listed in `mentions` in the preview for every subject. These false matches only make the list longer, the list needs the user's confirmation, the preview warns about names whose matching form or skeleton is one code point, and warns `id_many` when unusually many targets match only by `id_text`.
- **Host recalls inside the MCP server process.** The recall limits of 11.12 assume the MCP server is the only party making recalls and writing traces on the namespace (the writer lock is exclusive, so other processes cannot write while the server runs). When a host makes recalls of its own on the same namespace inside the server process, or shares the server's writer, the host's traces and write failures bypass the server's count, and the rate, total and embedder limits of 11.12 are not guaranteed. A host must not do this.
- 11.5 excludes only messages that name a **registered** subject. With no subjects registered, or a third party whose name is not registered, words about a third party such as `小林喜欢乌龙茶。` can still become a `fact` about the user through route A (the "no subjects registered" case in the `nature` vectors). Hosts should register the people the user often mentions.

#### 11.14 Rules, vectors and slices

The vectors column names keys of `v1.json` (`rules.json` is marked); a rule without a pure-function vector names the slice and acceptance test that cover it.

| Rule | Section | Vectors | Slice and acceptance |
|---|---|---|---|
| `ruleset` in effect, never lowered | 11.1 | `ruleset`, `ruleset_nature` | every slice: old logs replay to the same export hash (AC-17) |
| Transition: no v1 keys before S1–S3 | 11.1 | none (a host requirement) | S1–S3 |
| `config.subjects` | 11.2 | `subjects.cases` | S2 (AC-5) |
| Judgments under the config at the dream record | 11.2, 11.5 | `nature_at` | S2 (AC-5, `test/others.test.ts`) |
| A subject id is never reused | 11.2 | none (a host requirement, 11.13) | host |
| `self/0` template and rules, `self.quote` and one-character labels included | 11.3 | `templates` | S1 (AC-1, AC-5) |
| v1 self beliefs | 11.3 | `beliefs` | S1 (AC-2), S4 (AC-11) |
| `other/0`, `subject.unknown`, `other.quote` | 11.4 | `templates`; `rules.json` promotion `v1*` | S2 (AC-5) |
| `update.subject`, `other.named` | 11.4 | `other_lineage` | S2 (AC-5, `test/others-poisoning.test.ts`) |
| Step 7 in the projection, rechecked before a switch | 11.5 | none | S1, S2 (AC-5 poisoning tests) |
| Nature: ruleset gate, third parties, named others | 11.5 | `nature`, `ruleset_nature` | S1, S2 (AC-5) |
| manas@1 order and `manas_refs` | 11.6 | `manas` | S1 (AC-2, AC-4) |
| audited `contradicting` | 11.6 | `audited` | S1 (AC-3) |
| `others` column: naming, order and limits | 11.6 | `subjects.named`, `others` | S2 (AC-6) |
| `others` column leaves the main results alone; `rendered` | 11.6 | none | S2 (AC-6 property test) |
| `habits` column candidates and return limit | 11.6 | `habits` | S3 (AC-8) |
| `habits` column on the remaining budget; host switches | 11.6 | none (the budget itself: section 3 and the `src/conditions` tests) | S3 (AC-8) |
| trace `role`, `referenced` and the coalescing key | 11.6 | `trace` | S1, S2 |
| trace `items` at most 512 | 11.1 | none (`test/spec-schemas.test.ts`) | S0 |
| Purge targets by subject and their reasons | 11.7 | `purge_preview` | S2 (AC-7) |
| Mentions by subject and short-name warnings | 11.7 | `purge_preview.mentions`, `purge_preview.warnings` | S2 (AC-7) |
| Closure, collateral list and empty profile after replay | 11.7 | none | S2 (AC-7) |
| `habit.repeat` | 11.8 | `repeat` | S3 (AC-8) |
| Recompute from remaining sources after retraction | 11.8 | `standing` | S3 (AC-9 property test) |
| Retraction interpreter | 11.9 | none | S3 (AC-10) |
| Correction record validity | 11.10 | `correction` | S4 (AC-12) |
| Correction record purge cause rule | 11.10 | `rules.json` cascade verify `v1*`, cascade lineage `v1*` | S0 (already in `src/rules.ts`) |
| Recurrence | 11.10 | `recurrence` | S4 (AC-11) |
| The four metrics and `warnings` | 11.11 | `metrics` | S4 (AC-11) |
| CLI subcommands | 11.12 | none | S5 (AC-13) |
| MCP surface, `ns` and `mode`, `recall` argument limits | 11.12 | none | S5 (AC-14) |
| `perfume` rate and total limits, byte counting (`ref` and the `computed` bound included) | 11.12 | `perfume_limits`; `test/dream-runner.test.ts` checks the dream-input form | S5 (AC-14, new case) |
| `perfume` check and write atomic | 11.12 | none | S5 (AC-14, concurrency case) |
| `recall` rate and total limits (refused over the rate), stdio serial, embeddings off by default | 11.12 | `trace_limits` | S5 (AC-14, new case) |
| `recall` one at a time, counting calls let through, none after a failed write | 11.12 | none | S5 (AC-14, concurrency cases: 4 recalls arriving together are handled in turn, and with 59 single traces in the window at most 1 is let through, the others get `recall.rate_limited`; a call that fails after retrieval still counts toward the rate and the total; after a failed trace write, recalls on that namespace get `recall.unavailable`; with a total of 255, 4 recalls arriving together let at most 1 through, the others get `recall.quota_exceeded`) |
| HTTP transport constraints, check order (404, 405 and `http.bad_length` included), batch refusal, statelessness, timeouts, logs | 11.12 | none | S5 (AC-15, AC-16; `test/mcp-http.test.ts`) |
| Deadline for host functions (`recall.timeout`, `perfume.timeout`) | 11.12 | none | S5 (`test/mcp-limits.test.ts`) |
| Dream input form and `subjects`; the whole input counts toward the input limit | 11.15, 11.12 | none (`test/dream-belief-assembly.test.ts` checks that the input carries `subjects`, `test/dream-runner.test.ts` the record form, and `test/dream-hardening.test.ts` (backend input size) that the input is refused by the UTF-8 bytes of `JSON.stringify` of the whole input, never truncated; no test yet has `subjects` push the input over the limit, still to be added) | dream runner |
| Dream output form, `null` as absent, `belief` assembled by the host | 11.15 | none (the assembled content is judged by `templates`; `test/dream-belief-assembly.test.ts`, `test/dream-prompt-v3.test.ts`) | dream runner |
| `habit` fields assembled by the host | 11.15, 11.8 | none (the assembled content is judged by `habit.json` and `repeat`) | dream runner (tests come with the implementation) |
| Ceiling per batch; below `user` the runner removes `quotes`, and the dream record holds the change without them | section 5, 11.15 | `rules.json` promotion cases whose names start with `below a user ceiling` (ceiling `model`: `self`, `other` and `habit` without `quotes` → `pending`; `quotes: []` → `promotion.route`; web or pasted text in the evidence → `promotion.trust`, before route B; a `habit` update with a contradiction verdict and no `quotes` → `pending`), and `route A needs a user-level batch ceiling` (with `quotes` → `promotion.route`). The runner's removal itself has no vector | dream runner; `test/dream-low-ceiling.test.ts` (below a `user` ceiling the `quotes` of `self`, `other` and `habit` creates and updates are removed, an empty list too, the dream record holds the stripped change, no relevance call is made, and the user's confirmation makes the seed; at a `user` ceiling nothing is removed) |
| Below a user ceiling, a change to a user seed waits for confirmation (effective ruleset ≥ 1, applied retroactively) | section 5, steps 4 and 5; 11.1 | `rules.json` promotion cases whose names start with `ruleset 1, `: below a user ceiling (`model`, and `tool`), an `invalidate` of a user seed and a `naming` update of one that pass the contradiction checks → `pending`; a `habit` update goes on to step 6 as before (no `quotes` → `pending`, pasted evidence → `promotion.trust`); the three contradiction checks come first (`contradiction.check`, `contradiction.order`); a `web` seed is not affected; with a user ceiling they take effect at once. Cases whose names start with `ruleset 0, `: the same changes take effect at once, as before | reference rules `src/rules.ts`; `test/low-ceiling-user-seeds.test.ts` (the runner writes `pending`, route B confirm and deny, an older record replays as `pending` and verify reports `verdict_mismatch`, ruleset 0 unchanged) |
| The confirmation request for an invalidate | section 5 | `rules.json` `render` cases whose names start with `invalidate` | reference `renderConfirmText`; `test/low-ceiling-user-seeds.test.ts` |
| Confirmation template v2: counter-evidence lines in an invalidate request, `种类：事实（确认后为假设）` for a `naming` update; v0 text still accepted; purging a counter-evidence message clears the requests that quote it | sections 5 and 6, 11.13 | `rules.json` `render` cases whose names start with `v2 ` (each case carries `counter` and the v0 text `text_v0`; in the other cases `text_v0` equals `text`) | reference `renderConfirmText`, `counterEvidence`, `confirmCodeHashIn`; `test/rules.test.ts`; `test/low-ceiling-user-seeds.test.ts` (v2 requests the host issues, v0 requests still confirm and verify, purging the counter-evidence message tombstones the request) |
| The relevance verifier also gets the subject's registered names | section 5, 11.15 | none | dream runner and verifier; `test/dream-low-ceiling.test.ts` (an `other` proposal gets the names, `self` and `habit` get none; an unregistered or unreadable subject gets no id and no names; the names sit outside the data block and cannot forge a marker line) |
| The contradiction verifier also gets the registered names of an `other` target's subject (user decision of 2026-11-30) | section 5, 11.15 | none | dream runner and verifier; `test/dream-low-ceiling.test.ts` (a change to a user `other` seed gets the names, a `self` seed none; the names sit outside the data block) |
| The dream input sends only the subjects the range involves (optional); the verifiers' names come only from the subjects sent | 11.15 | none | dream runner (`test/dream-input-subjects.test.ts`) |

#### 11.15 Dream input and output

The host's dream runner (`src/dream`) hands one batch of input to the dream model and turns the model's output into a dream record (section 5). Neither the input nor the output is logged: the log holds only the dream record and the check records the host writes, so this section changes no log format and no rule (`rules.json` only gains a few vectors that pin the existing order of the rules, see 11.14). The safety boundary is always the host's rules: the output is only proposals, and every change, after the host has assembled it or removed a field, is judged by the decision order of section 5 and step 7 of 11.5 as before; neither the prompt nor the data-block markers are a safety measure.

**Sending only the subjects the range involves.** The input below lets the host send only part of the subjects; the runner in `src/dream` sends exactly the minimum required below. This changes no rule, and dream records already written replay unchanged.

**Input**: one JSON object `{ns, range, records, seeds, subjects}`:

- `ns`, and `range`: the log interval the batch reads, `{from_seq, to_seq}`, i.e. the dream record's `range`;
- `records`: every record in the range, as `{seq, type, ts, ref, purged, payload}`. `ref` is the record's own citation (section 2); a tombstone has `purged: true` and no `payload`;
- `seeds`: the seeds `base_seeds` lists, in the form of the projection export (`seed.schema.json`);
- `subjects`: the `config.subjects` in effect when the dream record is written (11.2), `[{id, names}]`, in config order. A config that replay treats as empty gives `[]`; `user` appears only when the config lists it. To send less data (11.13) the host **may** send only part of it, but at least: every subject one of whose names occurs, by the `keyword` rule of section 3 (no truncation), in any string of `records` or `seeds`, and the `subject` of every `other` seed in `seeds`. A subject left out is still registered: the `subject` of an `other` proposal is judged against the config (`subject.unknown`, 11.4), not against the input, so a proposal naming an id the model was not sent is not rejected for that; the prompt has the model choose only among the listed ids and `user`.

The input's size is the UTF-8 bytes of `JSON.stringify` of the whole object; over the limit (256 KiB by default) it is refused (`input.too_large`), never truncated. `subjects` count too: within the bounds of 11.2 (64 subjects, at most 8 names each, at most 32 bytes per name) they take at most 37 KiB, JSON escapes included. The perfume and recall totals of 11.12 count only the records; when recovering by splitting the range, every piece's input carries the full `seeds` and `subjects` (11.12).

**Output**: exactly one JSON value, the object `{"proposals": [...]}`, at most 256 proposals. Any other text before or after it (prose, a code fence) makes the whole output invalid. Each proposal has:

- `op`: `create`, `update` or `invalidate`;
- `target` (`update`, `invalidate`): a string of seed-id form (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), otherwise the whole output is invalid (`output.schema`). A well-formed target that is not the id of a seed among the input `seeds` drops only that proposal: it never reaches the dream record, takes no `change_id`, and the runner lists it in its report (`target.unknown`);
- `kind`: required for `create`; for an `update`, the target's kind when absent;
- for `create` and `update`, exactly one of the following contents: `content` (text, at most 8192 code points; used by `naming`, and other kinds may write the JCS text of a template value directly); `belief` (`kind` `self` or `other`); `habit` (a `create` of `kind` `habit`);
- `evidence` (observation seqs, 1–256; derived by the host when `habit` is given, below), `conditions` (default `[]`), `quotes`, `contradicts`, with the meanings of section 5.

Each `op` reads only these fields and drops the rest (which does not make the output invalid): `create` reads `op`, `kind`, `content`, `belief`, `habit`, `conditions`, `evidence`, `quotes`; `update` reads `op`, `target`, `kind`, `content`, `belief`, `conditions`, `evidence`, `quotes`, `contradicts`; `invalidate` reads `op`, `target`, `evidence`, `contradicts`. So `contradicts` on a `create`, `habit` on an `update`, and `kind`, content and `quotes` on an `invalidate` are all dropped; an `update` that gives only `habit` has no content, and the whole output is invalid.

**`null` means absent.** An optional field written as `null` counts as absent: `kind` of an `update`; the two of `content`, `belief` and `habit` not used; `conditions`, `quotes`, `contradicts`; `evidence` when `habit` is given; `subject` and `statement` of a `belief`; `consequence` of an episode. A required field written as `null` is still invalid. Any other field of the output object, a proposal, a `belief`, a `habit` or an episode is dropped (section 5: ids, verdicts, labels, trust and the like never reach the dream record); `action` is the exception, see below.

**The host checks only the shape.** A value of the wrong type, out of the log schema's bounds (text length, counts, the condition language), or failing a shape requirement stated below makes the whole output invalid (`output.schema`), and nothing of the round is written. The template rules (category, labels, the action vocabulary, outcome counts, sources being evidence, the subject being registered, `habit.repeat` and so on) are left to the projection at step 7: a proposal that does not fit its template is recorded as `rejected` with the first failing rule, and neither invalidates the whole output nor becomes `pending`.

**`belief`** (a `create` or `update` of `self` or `other`; an `update` using it gives `kind` too): `{category, aspect, value, subject?, statement?}`, the first four strings and `statement` a seq. The host builds a `self/0` (for `other`, `other/0`) value: `template`, `category`, `aspect`, `value`, plus `subject` when given; `sources` the citations of the seqs in `evidence`, in `evidence` order; `statement`, when given, its citation. The change's `content` is the JCS text of that value (section 2), and `evidence`, `conditions`, `quotes` and `contradicts` go into the change as the model gave them. A seq whose citation is needed (each `evidence` item and `statement`) with no record in the log drops only that proposal, as a `target` that is not an input seed does: it is not in the dream record, takes no `change_id`, and the runner lists it in the run report (`seq.unknown`, with the path of the field); the other proposals are judged as usual. The proposal's other fields are still checked, so a shape error in it still makes the whole output invalid.

**`habit`** (a `create` of `kind` `habit`): `{trigger, action, episodes}`, all three required.

- `trigger`: one condition of the section 3 language. An invalid one makes the whole output invalid, as for `conditions`; the further limits section 10 puts on a trigger are judged at step 7 (`habit.trigger`).
- `action`: `{type, params}` (`type` a string, `params` an object), put into the template value as given, any other key of `action` included (it is kept, not dropped); the vocabulary, the parameters and extra keys are judged at step 7 (`habit.action`, `habit.param`), so an `action` with an extra key gets the proposal rejected `habit.action` rather than the whole output invalidated.
- `episodes`: 1–128 occurrences, each `{source, outcome, consequence?}`. `source` is the seq of the observation recording the occurrence; `outcome` is `success`, `failure` or `unknown`; `consequence` is the seq of the observation recording the outcome. No two episodes have the same `source`.

The host builds a `habit/0` value by section 10: `template` `habit/0`; `trigger` and `action` as given; `outcomes` the number of episodes with each `outcome`, so the outcome total equals the number of sources; `sources` the citations of the episodes' `source`s, in episode order. The change's `content` is the JCS text of that value, `conditions` is `[trigger]`, and `evidence` is every `source` and `consequence`, distinct, in episode order (each episode's `source` before its `consequence`); `quotes` go into the change as the model gave them. The model gives no `content`, `conditions` or `evidence`: any of them given (not `null`) beside `habit` makes the whole output invalid. So does a repeated `source`, a number of episodes outside 1–128 (which keeps `evidence` within 256), or an assembled `content` over 8192 code points. A `source` with no record in the log drops only that proposal (`seq.unknown`), as for the seqs of `belief`. A `consequence` is evidence, so step 6 of section 5 binds it as it binds a `source`: for promotion every piece of evidence must be a typed user message, and a route A quote can only be some episode's `source` or `consequence` (`promotion.quotes` requires quotes to be in the evidence). Rewriting a habit (`update`) still gives `content` directly.

**Assembly loosens no rule.** A change the host assembles is one the model could have written itself: its content is the JCS text of the same template value, its citations come from the log, its evidence is records the model listed. Assembly only spares the model writing JSON inside a string and copying citations and counts; the rules cannot tell it from a change the model wrote directly.

**The runner does not rewrite proposals.** Apart from dropping the fields section 5 lists, assigning ids, filling in `base_version` and `target_content`, and the assembly above, the runner takes a proposal as it is: it neither removes nor adds `evidence`, `quotes`, `contradicts` or `conditions`, and never moves a proposal to another route. When a route A verifier call fails, is skipped, or answers `not_relevant` or `unclear`, for example, the change is still rejected (`promotion.relevance`) and does not fall back to route B: that batch could take route A, the verifier's result is a judgment on this proposal, and the runner does not route around it. There are exactly two exceptions, the next two rules: `quotes` removed below a `user` ceiling, and `quotes` removed from a habit with too much evidence.

**Below a `user` ceiling, `quotes` are removed (the user's decision of 2026-11-30).** When the `ceiling` the batch will record (section 5) is below `user`, the runner, before the changes are judged (and before deciding which checks they need), removes the `quotes` field of every `create` and `update` of `kind` `self`, `other` or `habit`. The whole field is removed, not emptied: an empty list still counts as route A. Such a batch cannot take route A anyway, and a proposal with `quotes` would only be rejected by `promotion.route`; without them it has neither `quotes` nor `relevance` at step 6, takes route B, and once it passes the other rules (`promotion.trust` and step 7 included) it is `pending`, waiting for the user's confirmation. `quotes` on `naming` do not affect the verdict and stay; `invalidate` carries none.

- **The dream record holds the change without them.** The change in the record is exactly what the projection judged: no `quotes`, verdict `pending` or the first failing rule. The removed seqs are written nowhere in the log; the runner's report lists the changes whose `quotes` it removed, for the host only. This keeps replay deterministic: replay and verify recompute verdicts from the changes as recorded (section 5), and the rules are unchanged, so a record that kept the original `quotes` would recompute to `promotion.route`, disagree with the stored `pending`, and make verify report `verdict_mismatch`. Having a record that kept its `quotes` replay as `pending` would make the removal a projection rule, under which changes already logged as rejected with `promotion.route` would replay as `pending`, unless the ruleset were raised once more. The route B confirmation request computes its `proposal_commit` and its text from the change as recorded (section 5), so it binds exactly what the user is asked to confirm. Purge is not affected either: a rejected change creates no cause link (section 6), so today such a change, rejected by `promotion.route`, links nothing; with its `quotes` removed it is `pending` and its `evidence` gives the usual cause edges, and route A quotes have to be in the evidence anyway (`promotion.quotes`).
- **Why this cannot raise trust.** Removing a field adds nothing: the result is the change the model would have proposed without `quotes`, and such a change takes route B today (section 5, step 6). Route B is not capped by `ceiling`; it rests on the one-time code the user types in the host UI under that request (section 5), which the dream input and the agent's context never see, and which counts only when the user types it under that request. When the user does not confirm (no answer, or a denial), the change stays `pending` and never takes effect, the same outcome as a rejection by `promotion.route`. When the user confirms, it is not the same: a change that would have been rejected takes effect at `user` trust, though it comes from a batch that read lower-trust text. That is what route B is for, and its safety rests on the user (reading every field, typing the code), so "at worst the same as a rejection" holds only when the user does not confirm. The cost is more confirmation requests, which a user may confirm without reading closely (11.13), each counting as `model` in the next batch's ceiling (section 5, "Accepted cost").

**A habit with too much evidence loses its `quotes` (the user's decision of 2026-12-04).** The relevance verifier of a habit gets every message of the change's `evidence` (section 5, "Verifiers"). So for a `create` or `update` of `kind` `habit` that has `quotes`, in a batch whose `ceiling` is `user`, with more than 32 messages in its `evidence`, the runner does not ask for a route A check: it removes the whole `quotes` field, and the change takes route B and waits for the user's confirmation. 32 is a runner constant (`HABIT_VERIFY_MAX_MESSAGES`), not a projection rule, and is not written to the log.
- **Where and in what order.** At the same point as the previous rule: after the ids are assigned and the `ceiling` computed, before any judging or verifier call. Below a `user` ceiling the previous rule has already removed the `quotes`, so this one does not apply; a change loses them for one reason only and is reported in one place. The condition depends only on the change and the batch ceiling, not on whether a verifier is configured.
- **Reported, not logged.** The runner lists these changes in its report's `rerouted` (`{ change_id, reason: "habit.evidence_large" }`), for the host only. The dream record holds the change without its `quotes`, so replay and verify recompute the same `pending` from the change as recorded; as for the previous rule, the rules do not know the limit and need not.
- **Why this cannot raise trust.** As for the previous rule: removing a field adds nothing, the result is the change the model would have proposed without `quotes`, and it takes effect only once the user types the code under that request. A dream that pads the evidence to 33 messages gains at most a request waiting for the user. The cost is that a long-used habit (an `update` must cite every source of the seed, so about 16 episodes or more with their consequences) needs the user's confirmation for every later update.

**The relevance verifier also gets the subject's names (the user's decision of 2026-11-30).** For a change of `kind` `other`, the relevance verifier gets, besides the proposal and the quoted user messages (section 5), the names registered for the proposal's `subject`: when `content` parses as a JSON object whose `subject` is a string, the names of that id in the `config.subjects` in effect when the check record is written (the runner awaits nothing between the check records and the dream record, so this is also the config of the dream record); otherwise (content that does not parse so, an unregistered id, or `user` not listed in the config) the names are empty. The names come with that id; an id neither registered nor `user` is not passed on, since it came from the dream and is not host data. Without them the verifier cannot tell which person in the quotes (say "小林") an id in the proposal (say `lin`) means. The names come from the config the host writes (11.2) and are host data, so they are placed outside the untrusted data block, as information from the host; the proposal and the quotes stay inside the block. The check record does not record the names: they follow from the config in effect at that point of the log, can be looked up afterwards, and the `proposal_commit` binding is unchanged. The relevance check for `self` and `habit` proposals gets no names. The names thereby go to the verifier's provider too (11.13).

**The contradiction verifier gets the names too (the user's decision of 2026-11-30).** An `update` or `invalidate` of a user seed (section 5, step 4) needs a contradiction check; when the target seed's kind is `other`, the contradiction verifier gets, besides the target's current content and the user's contradicting messages, the names registered for its `subject`, found the same way: when the target's `content` parses as a JSON object whose `subject` is a string, the names of that id in the `config.subjects` in effect when the check record is written, otherwise none. The names are host data, placed outside the untrusted data block as for the relevance verifier; the target content and the contradicting messages stay inside the block. The check record does not record the names, and what `subject_commit` binds is unchanged (section 5). For a target of any other kind the contradiction verifier's input is unchanged.

**The verifiers' names, too, come only from the subjects sent.** The names in the two paragraphs above are taken only from the `subjects` this round's dream input actually carried: an id that is registered but was not sent to the dream (the model can guess one) is treated as unregistered, with no id passed on and no names. So the names of a person this round's data does not mention go neither to the dream's provider nor to the verifier's. The target of a contradiction check is a seed of the input, whose `subject` is always in the list sent, so it is unaffected. The rules (`subject.unknown`, `other.named`) are judged against the config as before, not against the input.

### 12. Event time, validity and `as_of` (adopted, implemented)

**Status: adopted, implemented (on 2026-12-08 D1–D16 of 12.8 were adopted as recommended).** The first slice (the log layer) is implemented: `occurred_at` and `schema_version` 2 of 12.1, the writer refusing a value later than `ts`, `et`, verify's `bad_occurred_at`, and CLI `observe --occurred-at`. The second slice is implemented too: the seed validity segments, `erased` and recall `as_of` of 12.2–12.4 (the projection's `Alaya.timeline` and `Alaya.validAt`, `RecallQuery.as_of`, CLI `recall --as-of`, and the MCP recall tool's `as_of` argument, read-only mode included); checkpoints carry the segments, so `CHECKPOINT_FORMAT` is `/6`. The expected results are in `vectors/time.json`, generated by `generate.py`; every expectation is hand-written (`HAND_TIME` and the cases next to it), and a second derivation in the generator must agree with them. Tests check all three groups case by case: each `timeline` history is written as a real log (observations, perfumes, contradiction checks, dreams, switches, retracts, rollbacks), and its segments and `as_of` results are read back after the projection recomputes every verdict.

**Goal.** The log has one kind of time: the header `ts`, when a record was written (ingested). When a host imports old sessions, when the user said something is lost, and no seed says from when to when it held. This section adds two things: an event time on observations, and seed validity derived from it, so recall can answer "what held as of a given instant". The idea is borrowed from mempalace's temporal knowledge graph: half-open intervals, and a supersede in which the old and the new version share one boundary instant. Two of its practices are not adopted: taking time from the wall clock (section 3, "Explicitly excluded"), and letting the writer declare validity. Here the projection derives validity from the log.

#### 12.1 Observation event time `occurred_at`

- **Field.** The observation payload gains an optional `occurred_at`: when the content was produced at its source, for example the send time of a message in an imported chat history. Same format as the header `ts` (UTC, milliseconds, fixed width `YYYY-MM-DDTHH:MM:SS.sssZ`). The sense adapter converts local time to UTC and does not keep the original zone. When the source gives only a date, the adapter takes midnight of that day in the source's zone; precision is not recorded (12.8 D2).
- **Who writes it.** Only the host-side sense adapter, from the source's metadata. Like `session` and `input_mode` it is host data (section 1). It must not be inferred from `content` (no date extraction). The agent-facing interfaces offer no way to write it; neither perfume nor dream can write any time.
- **Not the time the content talks about.** `occurred_at` is when the sentence was said, not when what it describes happened. For "I moved to Shanghai last year" it is the moment the sentence was said. Times mentioned in content stay text; this section does not turn them into structured time (12.8 D4).
- **Default.** The effective event time `et(o)` of observation o is `occurred_at` when present and not later than the record's own `ts`, otherwise `ts`. A live adapter may leave it out; `et` is then the ingestion instant.
- **Constraint.** `occurred_at` must not be later than the record's header `ts`. The writer refuses to write it; verify reports a new result `bad_occurred_at` for that line only (the chain is unaffected); replay treats it as absent (`et = ts`). `occurred_at` need not be monotonic: an imported old record may be earlier than the records before it.
- **Replay determinism.** `et` is taken only from the log (the payload's `occurred_at`, the header's `ts`), never from the wall clock.
- **Purge.** `occurred_at` is in the payload and is erased with it; the header stays, and the chain and `payload_commit` rules are unchanged. A tombstone's `et` is unknown, but the only derivations that read it are those of seeds the record is a source of (12.2), and those seeds vanish whole after the purge (section 6). No new cause rule is needed.
- **Trust, verdicts and ruleset.** `occurred_at` affects no effective trust, trust ceiling, verdict, promotion, confirmation or purge closure; `contradiction.order` still compares seqs (12.8 D9).
- **`schema_version` goes to 2 (D15).** The current schema allows no extra observation field, so no log written so far holds `occurred_at`. The implementation raises `schema_version` to 2: `occurred_at` is allowed only in observations with `schema_version = 2` (a version-1 observation still forbids it); per section 1 the upgraded writer writes only the current version, so every new record is version 2; the schema's constant becomes the allowed set `{1, 2}`; the migration `v1 → v2` is the identity (version-1 records have no `occurred_at`), done in memory only, the log is not rewritten. An old reader knows only version 1 and, at the first version-2 record, refuses to read as section 1 requires (failing closed), instead of failing schema validation on an extra observation field. One chain may mix both versions; hashes are computed on records as written. Old logs holding only version-1 records read and replay as before.

#### 12.2 Seed validity: derived by the projection only

Validity is not a writer's field. Neither perfume input nor dream changes carry a time, and this section adds none; the host, the dream model and the agent cannot set a seed's start or end directly. Validity is a read view the projection derives from the log (`validity@1`), recomputed on replay like trust and realm, never written to the log.

**Segments.** A seed's validity is a time-ordered list of non-overlapping segments, each `{version, from, from_ref, to?, to_ref?, basis, order_conflict?}`, holding for `from ≤ t < to` (half-open; no `to` means still open). `from_ref` and `to_ref` are the seqs of the observations that set each end; `version` is the seed version the segment's content belongs to; the current version matches at most the last segment. `basis` is `occurred` when every observation that set an end carried `occurred_at`, otherwise `ingested`: at least one end is only an ingestion time.

Let `src(v)` be the source observations of seed version v (a perfume's `cites`, a dream change's `evidence`). "Earliest" below means the observation with the smallest `et`, the lower seq on a tie.

1. **Create** (an online perfume creates `p<k>`, or a switch applies a dream `create`): one segment `[et(earliest), open)` with `version` 1.
2. **Reinforcement**: the interval stays; the open segment's `version` becomes the reinforced version. A reinforcement's `cites` are existing sources, so the earliest does not change.
3. **`update`, `invalidate`**: see 12.3.
4. **Retract**: withdrawal follows the current state's retract judgment (D8, D16). When, under the retract rule of sections 4 and 7, a source observation of the seed's current version or its creating perfume has been retracted and the seed is therefore invalidated, the whole seed is withdrawn, and `as_of` returns it at no instant. A retract means "this record no longer counts", not "what it said stopped holding at some point", so it sets no `to`. The segments are kept as they are.
5. **Rollback**: the segments the rolled-back switch replaced are restored together with the content and the sources (part of the "replaced state" of section 7), and the open segment's `version` becomes the version the rollback produces. After the restore, the retract judgment is made again on the restored sources and creator, as in section 7: if a restored source is still retracted the seed stays withdrawn; otherwise it is no longer withdrawn and its kept segments can be returned by `as_of` again. For example, create (sources {1}) → update (evidence {1, 3}) → retract 3 → roll back that update: afterwards the sources are {1}, the seed is `active` and its open segment holds again, in agreement with recall without `as_of`. A rollback of a create invalidates the seed and withdraws it; rolling back that rollback judges again on the restored state and sources in the same way (D16).
6. **Purge**: a seed any version of which a tombstoned record produced vanishes whole, segments included (section 6).
7. A habit invalidated under 11.8 for lack of sources keeps its segments; this section's `as_of` does not apply to the `habits` column (12.4).

**Who can affect validity.** Only an observation's `et` can set an end, and that is a time the host wrote. The only thing dream controls is its choice of `evidence` and `contradicts`, which section 5 already constrains:

- An end is set only when a switch makes a change take effect (`accepted`, or `pending` confirmed through route B); rejected or voided changes touch no segment.
- **A user seed's boundary comes only from `contradicts` (D13).** Section 5 item 3 only requires `evidence` to contain the base sources and does not limit extra evidence, so dream can add any live typed user message to `evidence`. Were the boundary taken from all new evidence, a dream that read untrusted text could put T at an instant of its choosing. `contradicts` is different: each one must be a quotable typed user message newer than all of the target's sources and has been judged by the contradiction verifier (section 5 step 4), and under effective ruleset ≥ 1 with a batch ceiling below `user` the change also waits for the user's confirmation. So for a user seed only checked counter-evidence can set the end.
- **Other seeds take the boundary from new evidence at least as trusted as the target.** `update.trust` / `invalidate.trust` already require the evidence and the batch ceiling to be at least the target's trust, so a lower-trust source cannot end them. Dream can still choose among that qualifying evidence and so affect T; but for these seeds dream can rewrite the content or invalidate them outright anyway, so choosing the boundary gives it no extra power.
- Dream cannot invent a time; it can only choose among the `et` of existing, qualifying observations.

**Replay determinism.** Segments are a pure function of the log: they read `et` (12.1) and the order and content of switches, reinforcements, retracts and rollbacks. No wall clock, no model call.

**The purge closure is unchanged.** Every `et` a seed's segments read comes from a source of one of its versions or from the `evidence` of a change that took effect. When such a record is purged, the existing rules of section 6 (a perfume's `cites`, a dream's `evidence` meeting `S`) put the producer in the cascade and the seed vanishes whole. Old versions' content is produced only by the seed's producers, and a trace naming an old version joins the cascade under "an item's seed is affected". So neither `purgeCascade` nor `cascadeOffenders` changes.

**Verify.** Segments are neither logged nor part of the canonical export (12.6), so there is no stored value to compare. The only new verify result is `bad_occurred_at` (12.1). A trace may name an old version (12.4); its version is below the current one, so section 6's version check holds as before.

#### 12.3 Supersede: the boundary of `update` and `invalidate`

When a switch makes an `update` or `invalidate` take effect, let L be the seed's last, open segment, and N the "qualifying new evidence":
- target version `trust = user`: the observations in the change's `contradicts` that are not in `src(base_version)` (D13). The other messages in `evidence` take no part, even typed user messages;
- other targets: the observations in the change's `evidence` that are **not** in `src(base_version)` and whose effective trust is at least the target version's `trust`.


- **N not empty: supersede.** Take the earliest b of N and `T = et(b)`.
  - `T > L.from`: L closes at T (`to = T`, `to_ref = b`); an `update` opens a new segment `[T, open)` with `from_ref = b`. Old and new share the boundary instant T, so at most one segment holds at any instant.
  - `T ≤ L.from`: the old segment is empty and is dropped. An `update`'s new segment starts at `L.from` (keeping L's `from_ref`) and carries `order_conflict: true` when `T < L.from` (below). An `invalidate` leaves no segment; when `T < L.from` the dropped segment goes into the seed's `erased` list (below).
- **N empty: correction.** The change brings no qualifying new evidence: the old content was wrong all along, rather than changed at some point. A user seed never gets here: a change that takes effect has at least one `contradicts` newer than all sources. An `update` replaces L's content: L keeps its `from`, its `version` becomes the new version, the old content leaves the timeline, and `as_of` within L's interval returns the new content. An `invalidate` drops L: it never held. Earlier, closed segments are not touched.

**Why T is the evidence's event time.** Not the `ts` of the dream record or of the switch: those say when consolidation ran, which depends on when the host runs dream, not on when things changed; with them, one conversation would get different validity depending on consolidation timing. The earliest rather than the latest, because the earliest piece of new evidence already shows the old content no longer held at that point.

**Event time against seq order (`order_conflict`).** Section 5 step 4's `contradiction.order` decides by seq whether counter-evidence is newer than the fact, and this section leaves it alone: judging by `et` would change verdicts and need a new ruleset (12.8 D9). When a host collects live first and imports older history later, counter-evidence with a higher seq but an earlier `et` still passes step 4. The current state is rewritten as before; validity is not inverted (the new segment starts at `L.from`) and carries `order_conflict`, telling the caller that this timeline's order disagrees with event time. Importing history before live collection avoids it.

**Segments erased by out-of-order evidence (`erased`).** When an `invalidate`'s T is before `L.from`, no new segment opens, `order_conflict` has nowhere to go, and the seed no longer appears under any `as_of`. To keep this visible, the projection keeps an `erased` list per seed, each entry `{version, from, from_ref, by_ref}`, where `by_ref` is the observation that set T. Like the segments it is a read view, restored by rollbacks and gone with a purge. The host can read it through the projection's timeline view; recall under `as_of` does not return the erased content and adds no mark for it. **Known limitation:** agent-facing recall cannot tell that a timeline was erased by out-of-order evidence; only the host can. When `T = L.from` the old segment was empty anyway and is not recorded in `erased`.

**`invalidate` and the end time.** Of the operations in 12.2, only `invalidate` closes the last segment without opening another. The seed's `state` is then `invalidated`, but its closed segments can still be returned by `as_of`: `state` answers "does it hold now", the segments answer "when did it hold". Retracts and rollbacks of a create differ (12.2 items 4 and 5): they withdraw the whole seed.

**The boundary message is retracted later.** After an `invalidate` has taken effect, the `contradicts` message that set T (the one `to_ref` points at) may be retracted. The seed does not come back: the retract judgment looks only at the sources of the seed's current version and its creator (12.2 item 4), this message is not among them, so the seed is not withdrawn and its `state` stays `invalidated`. The closed segment is unchanged: `to` still takes that message's `et` and `to_ref` still points at the retracted record, and every `as_of` result is the same. This agrees with recall without `as_of`: a retract does not make an invalidated seed hold again. A segment records the fact as it was when the boundary took effect and is not rewritten by a later retract.

**Impact.** Boundaries are computed only when a switch takes effect, from logged `et` and trust levels, so replay is deterministic. The records read are the change's `evidence`, already in the purge closure. No verdict changes and no new ruleset is needed.

#### 12.4 Recall `as_of`

The recall query gains an optional `as_of` (fixed-width UTC timestamp, same format as `ts`). Without it, recall's results, trace and `query_digest` are byte-for-byte what they were before this section. `as_of` never defaults to the current instant; nothing reads the wall clock.

**`as_of` is about valid time only (D14).** Segments are derived from the whole log, including dreams, retracts and imports written after `as_of`. So `as_of = t` answers "by what is known now, what held at t", not "what memory held at t": an old session imported after t, or a dream run after t, both change the answer for t. A view of what was known at the time (for example replaying the log prefix with `ts ≤ t`) is out of scope here and a separate task.

- **Main results.** Recall's structural filter `state = active` is replaced by two conditions: the seed is not withdrawn, and one of its segments has `from ≤ as_of < to` (no `to` counts as infinity). At most one segment per seed holds. The item gives that segment's version: content, nature, `realm`, citations and `version`, plus `validity: {from, from_ref, to?, to_ref?, basis, order_conflict?}` with `from_ref` and `to_ref` as section 2 citations. So content closed by `invalidate` or superseded by `update` is still recalled at the instants it held. Retrieval and the `kinds`, `realms`, `trusts` and `statuses` filters apply to the segment's version; `ingested` filters by the `ts` of the record that produced that version.
- **Activation conditions.** Evaluated on the segment version's `conditions`. The context's `now` is still this recall's trace `ts` (section 3), not `as_of` (12.8 D11): the condition's `time` atom answers "when should this come to mind", validity answers "when did it hold", and the two differ. The seq used in the evaluation order is that of the record that last set the segment version's conditions.
- **The observed column.** With `as_of`, only observations with `et ≤ as_of` are returned, what had been said by that instant; items with an `occurred_at` carry it. The column's other rules are unchanged (section 3).
- **Other columns.** The `others` and `habits` columns and the belief set of manas / audited stay on the current state; `as_of` does not affect them (12.8 D10).
- **Seeds without validity.** There are none. Every seed has at least one source observation and `et` always has a value (`ts` without `occurred_at`), so 12.2 always derives segments. In old logs no observation has `occurred_at`, so their seeds have `basis` `ingested`: the interval says when memory learned something, not when it happened. Callers tell the two apart by `basis`.
- **Several values open at once.** One weakness of mempalace is that a subject and predicate can have several values open at once; the same can happen here: two independent naming seeds ("lives in Beijing", "lives in Shanghai") both open, and `as_of` returns both. This section does not close either automatically. A seed's segment closes only through a dream `update` / `invalidate` under section 5's rules; the projection does not guess from content. `self/0` and `other/0` have a structured `aspect` that could later be used to flag conflicts (12.8 D12).
- **Trace.** With `as_of`, the recall request (the input of `query_digest`, section 3) gains the `as_of` field; without it the request is unchanged. Trace items still record `(seed_id, version, outcome)`, where `version` is the returned segment's version and may be below the current one. The trace does not record segments.
- **Impact.** `as_of` is a caller's parameter used only for filtering, not part of the projection, and replay does not re-run recall (section 3), so replay determinism is unaffected. A trace naming an old version joins the purge cascade under the existing rule, and an old version number does not trigger the contamination judgment of section 6's version check. No verdict is involved and no new ruleset is needed.

**Use for two LongMemEval question types (inferred, not tested).** The host writes each session's date as `occurred_at` and passes the question date as `as_of`. Knowledge-update questions take the segment holding at `as_of`; temporal-reasoning questions read each item's time from `validity` and from the observed column's `occurred_at`. The effect is to be measured in the phase-3 evaluation once implemented.

#### 12.5 Times come only from the log

Every time in this section comes from one of two places: the header `ts` and an observation's `occurred_at`. The query's `as_of` is a caller's parameter, used only for filtering and never written into the projection. Replay, verify and the derivation of segments never read the wall clock. mempalace's dynamics compute decay from the wall clock, so the same data replayed at different times gives different results; this specification does not do that. Recall's `now` (section 3) still takes the trace's `ts` as before.

#### 12.6 Backward compatibility, `schema_version` and ruleset

- **No existing log replays differently, and no new ruleset number is needed.** Four reasons: (1) no existing log holds `occurred_at`, and all its records are `schema_version` 1 (12.1); (2) segments are only a read view, and the rules for verdicts, trust, ceilings, switches, rollbacks, retracts and purge do not change; (3) segments are not part of the canonical export: the `valid_at` and `invalid_at` reserved in `seed.schema.json` are still not written, so the export hash of v0, ruleset-0 and ruleset-1 logs is unchanged; (4) recall without `as_of` is byte-for-byte unchanged. The implementation must carry a regression test: old logs replayed under the new code give the same export hash.
- **`schema_version` and ruleset are different things.** Raising `schema_version` to 2 (12.1, D15) versions the record format, so old readers refuse new logs cleanly under section 1; a ruleset (11.1) gates rules that change replay results. This section changes no rule's replay result, so only the former goes up.
- **Only the read view is retroactive.** Segments can be derived for any log (from `ts` without `occurred_at`), so `as_of` also works on old logs, with `basis` `ingested`. This is not a retroactive change like those in 11.1: no verdict is recomputed differently, and verify reports nothing new because of it.
- **Checkpoints.** The projection's derived state gains the segments, the `erased` lists and the withdrawal judgment (old versions' content included), so `CHECKPOINT_FORMAT` must change and older checkpoints are discarded. Checkpoints are only a cache. The first slice already took it to `/5` for `schema_version` 2: restoring does not parse the lines a checkpoint covers, so code from before 12.1 must discard the new checkpoints on the format, read the log in full and refuse the version-2 records under section 1.
- **When ruleset 2 would be needed.** If `et` later takes part in decisions (for example `contradiction.order` by `et`), or segments go into the export, replay results change, and the change must be gated by a new ruleset number as in 11.1.
- **Doctrine.** This section adds no mapping of a doctrinal term; `docs/fidelity-table.md` is unchanged.

#### 12.7 Vectors

`test/time-vectors.test.ts` reads `vectors/time.json` so the TS implementation is checked against each case: all three groups are checked. Contents:
- `event_time`: `et` and the verify result with `occurred_at` before, equal to, after `ts`, and absent;
- `timeline`: create (from `occurred_at`, from `ts` without it, the earliest of several sources, the lower seq on a tie), reinforcement, the half-open supersede boundary, correction, `invalidate` with and without new evidence, lower-trust evidence not setting a boundary, a user seed's boundary taken only from `contradicts` (unrelated typed evidence sets none), `order_conflict` and an equal boundary, an `invalidate` erased by out-of-order evidence (`erased`), withdrawal by retract, a rollback after a retract (judged again, no longer withdrawn), rollback, a chain of updates, each with a few `as_of` probes;
- `observed`: whether the observed column returns an observation under `as_of`.

#### 12.8 Decided (adopted as recommended by the user on 2026-12-08)

D1–D12 are the choices this section first put forward; D13–D16 are the ones the first review round added. All were adopted as recommended.

- **D1 Names.** The observation's event time is `occurred_at`; the ends in recall results are `validity.from` / `validity.to`; the `valid_at` / `invalid_at` reserved in `seed.schema.json` stay unused.
- **D2 Precision and time zone.** One UTC millisecond instant, without the original zone or a precision such as "date only". If the phase-3 evaluation needs day-level comparison, add an optional `occurred_precision` (a new field, no existing meaning changes).
- **D3 `occurred_at` later than `ts`.** The writer refuses, verify reports `bad_occurred_at`, replay treats it as absent; the writer does not silently clamp it to `ts`. The adapter handles it before writing (clamp to now or leave it out).
- **D4 Validity derived by the projection only.** Dream cannot write times, and times mentioned in content ("last March") do not become structured time. If stated times are wanted later, they are shown as a `hypothesis`-grade note that takes no part in `as_of`.
- **D5 Segments not exported, no new ruleset.** Segments are derived deterministically from the log and covered by vectors and implementation tests; every old log keeps its export hash.
- **D6 An `update` without qualifying new evidence is a correction**, not always a supersede (otherwise a mere rewording would cut a boundary). If "correction" and "change" ever need to be said explicitly, a rule-constrained field can be added to dream changes later.
- **D7 The boundary T is the earliest `et` of the qualifying new evidence**, not the `ts` of the dream record or the switch, nor the latest `et` (12.3).
- **D8 A retract withdraws the whole seed**, rather than dropping only the segments resting on the retracted source; withdrawal follows the current state's retract judgment (12.2 item 4, see D16).
- **D9 `contradiction.order` stays by seq**, with `order_conflict` and `erased` marking out-of-order cases; hosts are advised to import history first. Judging by `et` needs ruleset 2; open a task if the phase-3 evaluation shows the case is common.
- **D10 `as_of` applies to the main results and the observed column only.** The `others` and `habits` columns and manas stay on the current state; a history view of profiles and self beliefs is a separate task.
- **D11 Condition evaluation keeps `now`, not `as_of`** (12.4).
- **D12 Several values open at once are not closed automatically.** Later, several open values of the same `aspect` in `self/0` / `other/0` may be flagged, as a hint only, without changing segments.
- **D13 A user seed's boundary comes only from `contradicts`** (12.2, 12.3). Messages added to `evidence` set no boundary, so dream cannot pick T by adding unrelated messages.
- **D14 `as_of` is about valid time only**: it answers "by what is known now, what held at t", not "what memory held at t" (12.4). The latter is a separate task.
- **D15 `schema_version` goes to 2**: `occurred_at` appears only in version-2 records, and old readers refuse new logs under section 1 (12.1, 12.6).
- **D16 Retracts and rollbacks follow section 7**: after a rollback the retract judgment is made again on the restored sources and creator, so kept segments can hold again; a rollback of a create follows the same rules (12.2 items 4 and 5).
