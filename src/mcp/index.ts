// MCP server (spec v1 section 11.12): the only surface open to agents. See ./README.md.
export { beforeDeadline, DeadlineError, InputRecords, inputRecordOf, lastDreamSeq, RecallGate, Serial } from "./gate.js";
export type { Admitted, RecallRefusal } from "./gate.js";
export { DEFAULT_CALL_TIMEOUT_MS, MAX_CALL_TIMEOUT_MS, McpNamespace, RECALL_LIMITS } from "./namespace.js";
export type { HostFunction, McpNamespaceOptions, ToolOutcome } from "./namespace.js";
export { McpReadOnlyNamespace } from "./readonly.js";
export type { McpReadOnlyOptions } from "./readonly.js";
export { createMcpServer, toolList, toolResult } from "./server.js";
export { SerialTransport, serveStdio, STDIO_MAX_MESSAGE_BYTES, STDIO_TOO_LARGE } from "./transport.js";
export { HTTP_LIMITS, HttpStartError, MCP_PATH, parseListen, readToken, serveHttp } from "./http.js";
export type { HttpHandle, HttpOptions, HttpTimeouts, LoopbackHost } from "./http.js";
