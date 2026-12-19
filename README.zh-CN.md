[English](README.md) | 简体中文

# Palmanas（掌识）

以唯识八识为骨架的智能体记忆架构（研究项目）。

> 状态：第 2b 阶段，研究原型。库（事件日志、种子投影、recall、带路线 A / B 晋升的 dream、manas、others、habit、指标）、`palmanas` CLI（[`src/cli`](src/cli/README.md)）和 MCP 服务器（stdio 与本地 HTTP）已按 [`spec/`](spec/README.md) v1 实现。尚未发布，格式仍可能变动。

## 研究目标
今天的 LLM 智能体大多只有"前六识"：感知输入，加上一个在上下文里推理的循环。Palmanas 想补上另外两层。第八识（阿赖耶识）是种子库，存放会在合适条件下重新起作用的潜能。第七识（末那识）是自我模型，同时也是偏差的来源，所以它对判断的影响要能单独度量。

**事件溯源。** 唯一的事实来源是一条只追加的事件日志。种子库和自我模型都是这条日志的投影，删掉投影可以从日志重放重建。这对应唯识里"现行熏种子、种子生现行"的闭环：种子由转识的活动熏成，第八识不自己写自己。

**种子带激活条件。** 种子不是被动的事实行，而是"遇缘才起作用"的潜能：每个种子带一组可判定的激活条件，检索命中但条件不满足时不起作用。种子的每次变更都追加新版本，每次激活都留下可校验的记录。

**来源分三类境。** 每条内容标明它是原样记录（`observed`，对应性境）、内部生成（`imagined`，独影境），还是有真实来源但经过解读（`interpreted`，带质境）。境说明内容怎么来的，不决定可信度；可信度由来源通道单独管理。

**可度量的"我执"。** 第七识把自我信念（身份、偏好、能力）单独建模，并为我痴、我见、我慢、我爱四项根本烦恼给出可操作的候选指标，用来度量自我模型对判断的偏置。偏置必须显式、可关闭；在有证据之前默认关闭。这些指标在做完效度检验之前只是候选定义。

## 立场
唯识在这里是设计词汇和结构参照，不是要证明的命题。本项目不声称"科学证实了唯识"，也不把阿赖耶识等同于模型权重或数据库。每一处对应关系与教义的接近程度都记在 [`docs/fidelity-table.md`](docs/fidelity-table.md)，分为结构类比、隐喻、偏离、不采用四级，没有任何一条标为严格对应。教义以《成唯识论》为主要参照，引文给 CBETA 行首链接。

## 开发
需要 Node >= 22。

```sh
npm ci
npm run lint && npm run typecheck && npm test
```

命令行：`node src/cli/palmanas.mjs --help`（宿主与用户用，见 [`src/cli/README.md`](src/cli/README.md)）；智能体只经 MCP 服务器 `palmanas mcp` 接入，只有 `recall` 与 `perfume` 两个工具（见 [`src/mcp/README.md`](src/mcp/README.md)）；`palmanas mcp --read-only` 只提供 `recall`，不写任何东西；可写的服务器启动时先 verify 日志，不通过就拒绝所有工具调用。

日志里有 purge 之后，启动时的 verify 耗时曾随日志长度的三次方、后来随平方增长；在下面实测的合成日志上，现在大致与日志长度成正比。在一台 x86-64 Windows 台式机上，对合成日志实测：1 万条记录（约 210 次 purge、210 条 dream 记录、1100 颗种子）约 0.5 秒；5 万条（约 1060 次 purge、1060 条 dream、5400 颗种子）约 2.4 秒；10 万条（约 2120 次 purge、2120 条 dream、1.08 万颗种子）约 4.7 秒。级联检查对所有 purge 只重放一遍日志（以前每次 purge 各重放一遍：5 万条约 8 分钟，10 万条约 64 分钟），perfume 与撤回通过索引只看相关的种子，不再逐颗比对全部种子（数据与构造方法见 [`src/mcp/README.md`](src/mcp/README.md)）。

MCP 服务器走 stdio，或用 `--http 127.0.0.1:<端口> --token-env <变量名>` 走本地 HTTP：只监听回环地址，每个请求都要带该环境变量里的 Bearer token，并检查 `Host` 与 `Origin`，防 DNS rebinding 和浏览器跨站调用。从别的机器使用时，用 SSH 端口转发（`ssh -L 8765:127.0.0.1:8765 <host>`）；不做 TLS，不支持多用户，一个服务器只服务一个智能体会话。本机任何能读到该环境变量或服务器进程内存的进程，都能用这个命名空间。

dream 和它的校验器会把日志内容（包括第三方的名字）发给模型端点。端点不在本机（`localhost`、`127.0.0.1`、`[::1]` 以外）时须显式同意：后端配置写 `allowExternal: true`，或者运行 `palmanas dream --allow-external-llm`；否则一个请求也不发。此前用远程端点的配置要补上这个字段或开关（见 [`src/dream/README.md`](src/dream/README.md)）。

付费验收（对接你自选的 OpenAI 兼容端点，带硬性花费上限，只能手动运行，CI 不跑）：见 [`eval/acceptance/README.md`](eval/acceptance/README.md)。

LongMemEval 召回评测（免费，只用本机 CPU，不调 LLM；只能手动运行，CI 不跑）：在固定的 50 / 450 调参集 / 留出集切分上，比较 palmanas `recall` 原文栏（BM25 与 BM25 + 本地向量）和 MemPalace v3.3.0 raw 模式的会话级 R@5 / R@10。只测召回率，未测问答准确率：见 [`eval/longmemeval/README.md`](eval/longmemeval/README.md)。留出集结果、数据版本和复现方法见其中的 [Results](eval/longmemeval/README.md#results) 一节。

约定见 [`CLAUDE.md`](CLAUDE.md)。CI 不跑 Windows：改动涉及文件句柄、重命名、锁、路径、进程或时序时，合并前须在 Windows 上手动运行 `npm test`，并记入 PR 描述（见 [`.github/pull_request_template.md`](.github/pull_request_template.md)）。

## 安全
漏洞请私下报告，不要发公开 issue：见 [`SECURITY.md`](SECURITY.md)。

## 许可证
[Apache License 2.0](LICENSE)，版权归 palmanas contributors。
