# 安全策略 / Security policy

中文在前，English below.

## 报告漏洞

请不要在公开 issue、讨论区或 PR 里描述漏洞。

请用 GitHub 的私密漏洞报告：在本仓库的 **Security** 页点 **Report a vulnerability**（GitHub 文档：[Privately reporting a security vulnerability](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)）。报告只对维护者可见，后续讨论和修复也在这份 security advisory 里进行。

报告里请尽量写明：

- 受影响的提交（`git rev-parse HEAD`）和运行环境（操作系统、Node 版本）；
- 涉及的部分，例如日志与 verify、recall、dream 与校验器、CLI、MCP 服务器（stdio 或本地 HTTP）；
- 复现步骤或最小示例，只用合成数据；
- 你判断的影响。

请不要在报告里附真实的个人数据、密钥或私有日志。

## 支持的版本

本项目是研究原型，还没有发布任何版本，格式仍可能变化。只有 `main` 分支的最新提交（v0 预览）接受安全修复，旧提交不单独修补。

| 版本 | 是否接受安全修复 |
| --- | --- |
| `main` 最新提交（v0 预览） | 是 |
| 更早的提交 | 否 |

## 处理方式

维护者收到报告后会确认、评估并决定是否修复和如何披露。这是业余时间维护的研究项目，不承诺具体的响应或修复时限。修复合并之前，请不要公开细节；修复后会在 advisory 里说明影响范围，并在你同意时致谢。

---

## Reporting a vulnerability

Please do not describe a vulnerability in a public issue, discussion or pull request.

Use GitHub's private vulnerability reporting instead: on this repository's **Security** tab, choose **Report a vulnerability** (GitHub docs: [Privately reporting a security vulnerability](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)). Only the maintainers see the report, and the follow-up discussion and fix happen in that security advisory.

Where you can, include:

- the affected commit (`git rev-parse HEAD`) and environment (OS, Node version);
- the part involved, e.g. the log and verify, recall, dream and its verifiers, the CLI, the MCP server (stdio or local HTTP);
- steps to reproduce or a minimal example, using synthetic data only;
- the impact as you see it.

Please do not attach real personal data, secrets or private logs to a report.

## Supported versions

This is a research prototype with no release yet; formats may still change. Only the latest commit on `main` (v0 preview) receives security fixes; older commits are not patched separately.

| Version | Security fixes |
| --- | --- |
| latest `main` (v0 preview) | yes |
| older commits | no |

## What happens next

The maintainers acknowledge and assess the report and decide whether and how to fix and disclose it. This is a research project maintained in spare time, so there is no promised response or fix time. Please keep the details private until a fix is merged; the advisory then describes the impact and, if you agree, credits you.
