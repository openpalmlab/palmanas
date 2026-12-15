<!-- PR 标题说明改了什么（squash 提交用 PR 标题作标题）。描述不要写本机路径、主机名或个人信息。 / The PR title says what changed (the squash commit uses it as its subject). No local paths, hostnames or personal info in the description. -->

## 变更说明 / Summary

## Windows 手动测试 / Manual Windows test

CI 不再跑 Windows，部分测试只在 Windows 上执行（`test/log-process.test.ts` 的 `it.runIf(process.platform === "win32")`，`test/acceptance-harness.test.ts` 中按 `process.platform === "win32"` 分支的断言）。
CI no longer runs Windows, and some tests only run there (`it.runIf(process.platform === "win32")` in `test/log-process.test.ts`; a `process.platform === "win32"` branch in `test/acceptance-harness.test.ts`).

- [ ] 本变更涉及文件句柄、重命名、锁、路径、进程或时序 / This change touches file handles, renames, locks, paths, processes or timing
  - [ ] 已在 Windows 上手动运行 `npm test`，结果填在下面 / Ran `npm test` on Windows by hand; fill in below
  - 测试的提交 / Commit tested:
  - 日期 / Date:
  - Windows 版本 / Node 版本 / Windows version / Node version:
  - 结果 / Result（通过 pass / 失败 failures，列出失败用例 list failing tests）:
- [ ] 不涉及上述范围，无需手动测试 / Not in scope; no manual run needed
