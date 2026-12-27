#!/usr/bin/env node
/**
 * Antigravity <-> Claude Code Channels MCP Bridge Server (Zero Dependencies, Node 18+)
 *
 * CRITICAL STDIO RULE:
 *   stdout is EXCLUSIVELY reserved for newline-delimited JSON-RPC 2.0 MCP frames.
 *   Never call console.log() anywhere in this file. Use log() -> stderr + log file.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { GuardrailManager } from "./guardrails.mjs";

const SERVER_NAME = "antigravity-bridge";
const SERVER_VERSION = "1.0.0";

const CHANNEL_INSTRUCTIONS = [
  `You are connected to Antigravity through the '${SERVER_NAME}' channel.`,
  `Tasks arrive inside <channel source="${SERVER_NAME}" task_id="..." workflow_id="..." round="..." spec_path="..."> tags.`,
  `When a task arrives:`,
  `1. Read the referenced spec_path file carefully and follow its scope and constraints.`,
  `2. Make the required edits and run the verification/test commands specified in the spec.`,
  `3. ALWAYS finish by calling the 'report_task_result' tool with the exact task_id, concise summary, files_changed, and real test results.`,
  `4. If requirements are ambiguous, contradictory, or blocked by missing permissions/credentials, do NOT guess—call 'escalate_to_human' with the exact task_id and clear questions.`,
  `5. After calling 'report_task_result' or 'escalate_to_human', stop and wait passively for the next channel event (never poll).`,
].join("\n");

const TOOLS = [
  {
    name: "report_task_result",
    description:
      "Report completion (or failure) of an Antigravity-dispatched channel task so Antigravity can run gates and review your changes.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: "Exact task_id from the incoming <channel> tag attributes.",
        },
        status: {
          type: "string",
          enum: ["completed", "partial", "failed"],
          description: "Outcome of your work on this round.",
        },
        summary: {
          type: "string",
          description: "Concise technical summary of changes made and findings.",
        },
        files_changed: {
          type: "array",
          items: { type: "string" },
          description: "Relative paths of files created, modified, or deleted.",
        },
        tests_run: {
          type: "string",
          description: "Exact test/lint command(s) executed and brief output.",
        },
        tests_passed: {
          type: "boolean",
          description: "True only if all executed verification commands succeeded.",
        },
        notes: {
          type: "string",
          description: "Optional caveats, edge cases, or follow-up notes for Antigravity.",
        },
      },
      required: ["task_id", "status", "summary"],
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Pause the automated loop and ask the human user to decide when blocked by ambiguity, missing permissions, or conflicting requirements.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: "Exact task_id from the incoming <channel> tag attributes.",
        },
        reason: {
          type: "string",
          description: "Why the task cannot safely continue automatically.",
        },
        questions: {
          type: "array",
          items: { type: "string" },
          description: "Specific decision points for the human user.",
        },
      },
      required: ["task_id", "reason"],
    },
  },
];

function sanitizeMetaValue(val) {
  return String(val ?? "").replace(/[\r\n]/g, " ").slice(0, 500);
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function createBridgeServer({
  projectDir = process.env.BRIDGE_PROJECT_DIR || process.cwd(),
  port = Number(process.env.BRIDGE_PORT || 0),
  input = process.stdin,
  output = process.stdout,
  guardrailOptions = {},
  writeRuntimeFile = true,
} = {}) {
  const resolvedProjectDir = path.resolve(projectDir);
  const bridgeDir = path.join(resolvedProjectDir, ".bridge");
  const runtimePath = path.join(bridgeDir, "runtime.json");
  const logPath = path.join(bridgeDir, "bridge.log");

  fs.mkdirSync(bridgeDir, { recursive: true });

  const log = (level, msg, extra) => {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}${
      extra ? " " + JSON.stringify(extra) : ""
    }\n`;
    try {
      fs.appendFileSync(logPath, line, "utf8");
    } catch {
      // ignore log file failure
    }
    if (process.env.BRIDGE_DEBUG === "1") {
      process.stderr.write(line);
    }
  };

  const guardrails = new GuardrailManager(resolvedProjectDir, guardrailOptions);
  const authToken = crypto.randomBytes(32).toString("hex");
  let mcpInitialized = false;
  let boundPort = null;
  let closed = false;

  // Map<taskId, Set<(task) => void>>
  const waiters = new Map();

  function notifyWaiters(task) {
    const set = waiters.get(task.task_id);
    if (!set) return;
    for (const resolveFn of set) {
      try {
        resolveFn(task);
      } catch {
        // ignore individual waiter error
      }
    }
    waiters.delete(task.task_id);
  }

  function writeMcpFrame(message) {
    if (closed) return;
    const line = JSON.stringify(message) + "\n";
    output.write(line, "utf8");
  }

  function pushChannelEvent({ content, meta }) {
    const cleanMeta = {};
    for (const [k, v] of Object.entries(meta || {})) {
      if (/^[a-zA-Z0-9_]+$/.test(k)) {
        cleanMeta[k] = sanitizeMetaValue(v);
      }
    }
    writeMcpFrame({
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: {
        content: String(content),
        meta: cleanMeta,
      },
    });
  }

  function handleMcpMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;

    // Notifications (no id)
    if (id === undefined || id === null) {
      if (method === "notifications/initialized") {
        mcpInitialized = true;
        log("INFO", "MCP client initialized");
      }
      return;
    }

    try {
      if (method === "initialize") {
        const protocolVersion = params?.protocolVersion || "2024-11-05";
        mcpInitialized = true;
        log("INFO", "Received initialize", { protocolVersion, clientInfo: params?.clientInfo });
        writeMcpFrame({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: {},
              experimental: {
                "claude/channel": {},
              },
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
            instructions: CHANNEL_INSTRUCTIONS,
          },
        });
        return;
      }

      if (method === "ping") {
        writeMcpFrame({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "tools/list") {
        writeMcpFrame({
          jsonrpc: "2.0",
          id,
          result: { tools: TOOLS },
        });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const args = params?.arguments || {};

        if (toolName === "report_task_result") {
          if (!args.task_id || !args.status || !args.summary) {
            writeMcpFrame({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Missing required arguments: task_id, status, summary.",
                  },
                ],
              },
            });
            return;
          }
          const outcome = guardrails.completeTask(args.task_id, args);
          if (!outcome.ok) {
            writeMcpFrame({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: outcome.message }],
              },
            });
            return;
          }
          log("INFO", "Task reported by Claude", {
            task_id: args.task_id,
            status: args.status,
            tests_passed: args.tests_passed,
            lateReport: outcome.lateReport,
          });
          notifyWaiters(outcome.task);
          writeMcpFrame({
            jsonrpc: "2.0",
            id,
            result: {
              isError: false,
              content: [
                {
                  type: "text",
                  text: outcome.lateReport
                    ? `Late result recorded for ${args.task_id} (${args.status}). Antigravity can now review it via dispatch.mjs wait/status. Stand by passively for the next event.`
                    : `Result recorded for ${args.task_id} (${args.status}). Antigravity has been notified. Stand by passively for the next event.`,
                },
              ],
            },
          });
          return;
        }

        if (toolName === "escalate_to_human") {
          if (!args.task_id || !args.reason) {
            writeMcpFrame({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Missing required arguments: task_id, reason.",
                  },
                ],
              },
            });
            return;
          }
          const outcome = guardrails.escalateTask(
            args.task_id,
            args.reason,
            args.questions || []
          );
          if (!outcome.ok) {
            writeMcpFrame({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: outcome.message }],
              },
            });
            return;
          }
          log("WARN", "Task escalated to human by Claude", {
            task_id: args.task_id,
            reason: args.reason,
          });
          notifyWaiters(outcome.task);
          writeMcpFrame({
            jsonrpc: "2.0",
            id,
            result: {
              isError: false,
              content: [
                {
                  type: "text",
                  text: `Escalation recorded for ${args.task_id}. Antigravity will pause and hand control back to the human user.`,
                },
              ],
            },
          });
          return;
        }

        writeMcpFrame({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        });
        return;
      }

      writeMcpFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      log("ERROR", "Error handling MCP message", { method, error: err.message });
      writeMcpFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err.message },
      });
    }
  }

  function verifyAuth(req) {
    const header = req.headers["authorization"] || "";
    const expected = `Bearer ${authToken}`;
    const a = Buffer.from(header);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      if (!verifyAuth(req)) {
        sendJson(res, 401, { ok: false, code: "UNAUTHORIZED", message: "Invalid bearer token" });
        return;
      }

      const urlObj = new URL(req.url, `http://127.0.0.1:${boundPort || 80}`);
      const pathname = urlObj.pathname;

      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port: boundPort,
          mcpInitialized,
          ...guardrails.getHealthSummary(),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/dispatch") {
        if (!mcpInitialized) {
          sendJson(res, 503, {
            ok: false,
            code: "MCP_NOT_READY",
            message: "Claude Code has not finished MCP initialization yet.",
          });
          return;
        }

        const body = await readJsonBody(req);

        // Optional server-side cooldown wait so callers don't need retry loops
        if (body.wait_for_cooldown !== false) {
          const waitMs = guardrails.getRemainingCooldownMs();
          if (waitMs > 0) {
            log("INFO", "Waiting for cooldown before dispatch", { waitMs });
            await new Promise((r) => setTimeout(r, waitMs + 50));
          }
        }

        const reservation = guardrails.reserveTask({
          workflow_id: body.workflow_id,
          title: body.title,
          spec_path: body.spec_path,
          summary: body.summary,
        });

        if (!reservation.ok) {
          log("WARN", "Dispatch blocked by guardrail", {
            code: reservation.code,
            workflow_id: body.workflow_id,
          });
          sendJson(res, reservation.httpStatus, {
            ok: false,
            code: reservation.code,
            message: reservation.message,
            details: reservation.details ?? null,
          });
          return;
        }

        const { task, warning } = reservation;
        const contentLines = [
          `[Antigravity Task] ${task.title}`,
          `Workflow: ${task.workflow_id} | Round: ${task.round}/${task.max_rounds}`,
        ];
        if (task.spec_path) {
          contentLines.push(`Spec File: ${task.spec_path}`);
        }
        if (task.summary) {
          contentLines.push("", task.summary);
        }
        contentLines.push(
          "",
          `Instructions: Read the spec file, implement the requested changes, run the specified checks, then call report_task_result with task_id="${task.task_id}" (or call escalate_to_human if blocked).`
        );

        pushChannelEvent({
          content: contentLines.join("\n"),
          meta: {
            task_id: task.task_id,
            workflow_id: task.workflow_id,
            round: `${task.round}_of_${task.max_rounds}`,
            spec_path: task.spec_path || "",
          },
        });

        log("INFO", "Dispatched task via channel", {
          task_id: task.task_id,
          workflow_id: task.workflow_id,
          round: task.round,
        });

        sendJson(res, 200, {
          ok: true,
          task_id: task.task_id,
          workflow_id: task.workflow_id,
          round: task.round,
          max_rounds: task.max_rounds,
          warning,
        });
        return;
      }

      const getTaskMatch = pathname.match(/^\/tasks\/([^/]+)$/);
      if (req.method === "GET" && getTaskMatch) {
        const taskId = decodeURIComponent(getTaskMatch[1]);
        const task = guardrails.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { ok: false, code: "TASK_NOT_FOUND", message: `Unknown task ${taskId}` });
          return;
        }
        sendJson(res, 200, { ok: true, task });
        return;
      }

      const waitMatch = pathname.match(/^\/tasks\/([^/]+)\/wait$/);
      if (req.method === "GET" && waitMatch) {
        const taskId = decodeURIComponent(waitMatch[1]);
        const task = guardrails.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { ok: false, code: "TASK_NOT_FOUND", message: `Unknown task ${taskId}` });
          return;
        }
        const allowReattach = urlObj.searchParams.get("reattach") === "1";
        const canWait = task.status === "RUNNING" || (allowReattach && task.status === "TIMED_OUT");
        if (!canWait) {
          sendJson(res, 200, { ok: true, task });
          return;
        }

        const timeoutMs = Math.max(
          1000,
          Math.min(
            guardrails.taskTimeoutMs,
            Number.parseInt(urlObj.searchParams.get("timeout_ms") || "", 10) ||
              guardrails.taskTimeoutMs
          )
        );

        // Disable Node default socket/request timeouts for long-running coding tasks
        req.setTimeout(0);
        res.setTimeout(0);

        let settled = false;
        let timer = null;

        const finish = (statusCode, payload) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          const set = waiters.get(taskId);
          if (set) {
            set.delete(onDone);
            if (set.size === 0) waiters.delete(taskId);
          }
          sendJson(res, statusCode, payload);
        };

        const onDone = (completedTask) => {
          finish(200, { ok: true, task: completedTask });
        };

        if (!waiters.has(taskId)) waiters.set(taskId, new Set());
        waiters.get(taskId).add(onDone);

        timer = setTimeout(() => {
          log("WARN", "Wait timeout reached, marking TIMED_OUT and releasing single-flight lock", {
            taskId,
            timeoutMs,
          });
          const timedOut = guardrails.markWaitTimedOut(taskId, timeoutMs);
          finish(408, {
            ok: false,
            code: "WAIT_TIMEOUT",
            message: `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Claude Code. Single-flight lock released; late report_task_result is still accepted (re-attach via dispatch.mjs wait --task ${taskId}).`,
            task: timedOut.task ?? null,
          });
        }, timeoutMs);

        req.on("close", () => {
          if (!settled) {
            settled = true;
            if (timer) clearTimeout(timer);
            const set = waiters.get(taskId);
            if (set) {
              set.delete(onDone);
              if (set.size === 0) waiters.delete(taskId);
            }
          }
        });
        return;
      }

      const cancelMatch = pathname.match(/^\/tasks\/([^/]+)\/cancel$/);
      if (req.method === "POST" && cancelMatch) {
        const taskId = decodeURIComponent(cancelMatch[1]);
        const body = await readJsonBody(req);
        const outcome = guardrails.cancelTask(taskId, body.reason || "Cancelled via HTTP");
        if (!outcome.ok) {
          sendJson(res, 404, { ok: false, code: "TASK_NOT_FOUND", message: outcome.message });
          return;
        }
        notifyWaiters(outcome.task);
        sendJson(res, 200, { ok: true, task: outcome.task });
        return;
      }

      sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: "Route not found" });
    } catch (err) {
      log("ERROR", "HTTP handler error", { error: err.message });
      sendJson(res, 500, { ok: false, code: "INTERNAL_ERROR", message: err.message });
    }
  });

  // Prevent Node 18's default 300s requestTimeout from cutting off long waits
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60_000;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      handleMcpMessage(parsed);
    } catch (err) {
      log("ERROR", "Failed to parse JSON-RPC line from stdin", { error: err.message });
    }
  });

  function cleanupRuntimeFile() {
    if (!writeRuntimeFile) return;
    try {
      if (fs.existsSync(runtimePath)) {
        const current = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
        if (current.pid === process.pid && current.token === authToken) {
          fs.unlinkSync(runtimePath);
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    rl.close();
    cleanupRuntimeFile();
    for (const [taskId, set] of waiters.entries()) {
      const task = guardrails.getTask(taskId);
      for (const fn of set) {
        try {
          fn(task || { task_id: taskId, status: "CANCELLED" });
        } catch {
          // ignore
        }
      }
    }
    waiters.clear();
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
      if (typeof httpServer.closeAllConnections === "function") {
        httpServer.closeAllConnections();
      }
    });
    log("INFO", "Bridge server shut down");
  }

  async function start() {
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, "127.0.0.1", () => {
        const addr = httpServer.address();
        boundPort = addr.port;
        resolve();
      });
    });

    if (writeRuntimeFile) {
      const runtimeInfo = {
        pid: process.pid,
        host: "127.0.0.1",
        port: boundPort,
        token: authToken,
        projectDir: resolvedProjectDir,
        startedAt: new Date().toISOString(),
      };
      const tmp = `${runtimePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(runtimeInfo, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, runtimePath);
    }

    log("INFO", "Bridge HTTP server listening", { port: boundPort, projectDir: resolvedProjectDir });
    return { port: boundPort, token: authToken, runtimePath };
  }

  return { start, close, getPort: () => boundPort, getToken: () => authToken, guardrails };
}

// Direct CLI entrypoint when spawned by Claude Code
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const bridge = createBridgeServer();
  bridge.start().catch((err) => {
    process.stderr.write(`[antigravity-bridge] Fatal startup error: ${err.message}\n`);
    process.exit(1);
  });

  const shutdown = () => {
    bridge.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
}
