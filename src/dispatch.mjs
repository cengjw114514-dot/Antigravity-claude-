#!/usr/bin/env node
/**
 * Antigravity Dispatcher CLI (Zero Dependencies, Node 18+)
 *
 * Designed to be executed by Antigravity as an async background command:
 *   - Sends a task to the running Claude Code Bridge MCP Server
 *   - Blocks on a loopback HTTP long-poll (0 LLM tokens consumed while waiting)
 *   - On Claude's report_task_result: creates a Git WIP checkpoint, runs deterministic
 *     gate commands (lint/typecheck/test), writes review_bundle.json, and exits so
 *     Antigravity is automatically woken up with objective facts.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const PROTECTED_BRANCHES = new Set(["main", "master"]);

function parseArgs(argv) {
  const args = { _: [], gates: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === "no-git-checkpoint" || key === "allow-main" || key === "no-wait-cooldown") {
      args[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
      continue;
    }
    i += 1;
    if (key === "gate") {
      args.gates.push(next);
    } else {
      args[key] = next;
    }
  }
  return args;
}

function httpJsonRequest({ host, port, token, method, reqPath, body, timeoutMs = 0 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (payload !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        host,
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = { ok: false, raw };
          }
          resolve({ statusCode: res.statusCode, data: json });
        });
      }
    );

    // Explicitly avoid Node's default timeout for long-running wait requests
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function loadRuntime(projectDir) {
  const runtimePath = path.join(projectDir, ".bridge", "runtime.json");
  if (!fs.existsSync(runtimePath)) {
    return {
      ok: false,
      code: "BRIDGE_NOT_RUNNING",
      message: `No active bridge found at ${runtimePath}. Start Claude Code in ${projectDir} with: claude --dangerously-load-development-channels server:antigravity-bridge`,
    };
  }
  try {
    const info = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    if (!info.port || !info.token) {
      throw new Error("runtime.json missing port or token");
    }
    return { ok: true, runtime: info };
  } catch (err) {
    return {
      ok: false,
      code: "INVALID_RUNTIME_FILE",
      message: `Failed to parse ${runtimePath}: ${err.message}`,
    };
  }
}

function loadBridgeConfig(projectDir) {
  const configPath = path.join(projectDir, ".bridge", "config.json");
  if (!fs.existsSync(configPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return {};
  }
}

function runGit(projectDir, gitArgs) {
  const res = spawnSync("git", gitArgs, {
    cwd: projectDir,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

function inspectGit(projectDir) {
  const inside = runGit(projectDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    return { isRepo: false };
  }
  const branchRes = runGit(projectDir, ["branch", "--show-current"]);
  const headRes = runGit(projectDir, ["rev-parse", "HEAD"]);
  const statusRes = runGit(projectDir, ["status", "--porcelain"]);
  return {
    isRepo: true,
    branch: branchRes.ok ? branchRes.stdout : "",
    headSha: headRes.ok ? headRes.stdout : null,
    isDirty: Boolean(statusRes.stdout),
    dirtyFiles: statusRes.stdout
      ? statusRes.stdout.split(/\r?\n/).filter(Boolean)
      : [],
  };
}

function tailLines(text, maxLines = 80) {
  if (!text) return "";
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return text;
  return `... (${lines.length - maxLines} earlier lines omitted)\n` + lines.slice(-maxLines).join("\n");
}

function runGateCommands(projectDir, commands) {
  const results = [];
  let allPassed = true;
  for (const cmd of commands) {
    const started = Date.now();
    const res = spawnSync(cmd, {
      cwd: projectDir,
      shell: true,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    const passed = res.status === 0;
    if (!passed) allPassed = false;
    results.push({
      command: cmd,
      passed,
      exitCode: res.status,
      durationMs: Date.now() - started,
      stdoutTail: tailLines(res.stdout || "", 60),
      stderrTail: tailLines(res.stderr || "", 60),
    });
  }
  return { executed: results.length > 0, allPassed, results };
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

async function cmdHealth(projectDir) {
  const rt = loadRuntime(projectDir);
  if (!rt.ok) {
    printJson(rt);
    process.exit(1);
  }
  try {
    const resp = await httpJsonRequest({
      host: rt.runtime.host || "127.0.0.1",
      port: rt.runtime.port,
      token: rt.runtime.token,
      method: "GET",
      reqPath: "/health",
      timeoutMs: 5000,
    });
    printJson(resp.data);
    process.exit(resp.statusCode === 200 && resp.data.ok ? 0 : 1);
  } catch (err) {
    printJson({
      ok: false,
      code: "BRIDGE_UNREACHABLE",
      message: `Could not reach bridge on port ${rt.runtime.port}: ${err.message}. Claude Code may have exited.`,
    });
    process.exit(1);
  }
}

function cmdRollback(projectDir, sha, allowMain) {
  const gitInfo = inspectGit(projectDir);
  if (!gitInfo.isRepo) {
    printJson({ ok: false, code: "NOT_A_GIT_REPO", message: `${projectDir} is not a git repo.` });
    process.exit(1);
  }
  if (!allowMain && PROTECTED_BRANCHES.has(gitInfo.branch)) {
    printJson({
      ok: false,
      code: "PROTECTED_BRANCH",
      message: `Refusing to reset on protected branch '${gitInfo.branch}'.`,
    });
    process.exit(1);
  }
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha)) {
    printJson({ ok: false, code: "INVALID_SHA", message: "Provide a valid commit SHA via --sha." });
    process.exit(1);
  }
  const res = runGit(projectDir, ["reset", "--hard", sha]);
  if (!res.ok) {
    printJson({ ok: false, code: "ROLLBACK_FAILED", message: res.stderr || res.stdout });
    process.exit(1);
  }
  printJson({ ok: true, branch: gitInfo.branch, resetTo: sha });
  process.exit(0);
}

async function cmdSend(args, projectDir) {
  const workflowId = args.workflow;
  const title = args.title || `Task for ${workflowId}`;
  const specArg = args.spec;
  const summary = args.summary || "";
  const timeoutSec = Number.parseInt(args["timeout-sec"] || "1800", 10);

  if (!workflowId) {
    printJson({ ok: false, code: "MISSING_ARG", message: "--workflow <id> is required" });
    process.exit(1);
  }
  if (!specArg) {
    printJson({ ok: false, code: "MISSING_ARG", message: "--spec <path-to-spec.md> is required" });
    process.exit(1);
  }

  const resolvedSpecPath = path.isAbsolute(specArg)
    ? specArg
    : path.resolve(projectDir, specArg);
  if (!fs.existsSync(resolvedSpecPath)) {
    printJson({
      ok: false,
      code: "SPEC_NOT_FOUND",
      message: `Spec file does not exist: ${resolvedSpecPath}`,
    });
    process.exit(1);
  }
  const relSpecPath = path.relative(projectDir, resolvedSpecPath).replace(/\\/g, "/");

  // 1. Verify bridge is alive
  const rt = loadRuntime(projectDir);
  if (!rt.ok) {
    printJson(rt);
    process.exit(1);
  }
  const { host = "127.0.0.1", port, token } = rt.runtime;

  let health;
  try {
    const hResp = await httpJsonRequest({
      host,
      port,
      token,
      method: "GET",
      reqPath: "/health",
      timeoutMs: 5000,
    });
    if (hResp.statusCode !== 200 || !hResp.data.ok) {
      printJson({ ok: false, code: "BRIDGE_UNHEALTHY", details: hResp.data });
      process.exit(1);
    }
    health = hResp.data;
  } catch (err) {
    printJson({
      ok: false,
      code: "BRIDGE_UNREACHABLE",
      message: `Bridge unreachable on 127.0.0.1:${port}: ${err.message}`,
    });
    process.exit(1);
  }

  // 2. Git safety check
  const gitBefore = inspectGit(projectDir);
  if (gitBefore.isRepo && !args["allow-main"] && PROTECTED_BRANCHES.has(gitBefore.branch)) {
    printJson({
      ok: false,
      code: "PROTECTED_BRANCH",
      message: `Current branch is '${gitBefore.branch}'. Switch to a feature branch before dispatching Claude Code (or pass --allow-main to override).`,
    });
    process.exit(1);
  }

  // 3. Dispatch task to Claude Code via channel
  const dispatchResp = await httpJsonRequest({
    host,
    port,
    token,
    method: "POST",
    reqPath: "/dispatch",
    body: {
      workflow_id: workflowId,
      title,
      spec_path: relSpecPath,
      summary,
      wait_for_cooldown: !args["no-wait-cooldown"],
    },
    timeoutMs: 0,
  });

  if (dispatchResp.statusCode !== 200 || !dispatchResp.data.ok) {
    printJson({
      ok: false,
      stage: "dispatch",
      ...dispatchResp.data,
    });
    process.exit(dispatchResp.data.code === "ESCALATE_TO_HUMAN" ? 3 : 2);
  }

  const { task_id, round, max_rounds, warning } = dispatchResp.data;
  const taskDir = path.join(projectDir, ".bridge", "tasks", task_id);
  fs.mkdirSync(taskDir, { recursive: true });

  // Cancel cleanly if interrupted
  let cancelling = false;
  const onSignal = async () => {
    if (cancelling) return;
    cancelling = true;
    try {
      await httpJsonRequest({
        host,
        port,
        token,
        method: "POST",
        reqPath: `/tasks/${encodeURIComponent(task_id)}/cancel`,
        body: { reason: "Dispatcher process interrupted" },
        timeoutMs: 3000,
      });
    } catch {
      // ignore
    }
    process.exit(130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // 4. Block on HTTP long-poll until Claude calls report_task_result / escalate_to_human
  const waitMs = Math.max(1, timeoutSec) * 1000;
  const waitResp = await httpJsonRequest({
    host,
    port,
    token,
    method: "GET",
    reqPath: `/tasks/${encodeURIComponent(task_id)}/wait?timeout_ms=${waitMs}`,
    timeoutMs: waitMs + 15000,
  });

  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);

  if (waitResp.statusCode !== 200 || !waitResp.data.ok) {
    const bundle = {
      ok: false,
      stage: "wait",
      task_id,
      workflow_id: workflowId,
      round,
      max_rounds,
      base_sha: gitBefore.headSha ?? null,
      ...waitResp.data,
    };
    fs.writeFileSync(
      path.join(taskDir, "review_bundle.json"),
      JSON.stringify(bundle, null, 2),
      "utf8"
    );
    printJson(bundle);
    process.exit(4);
  }

  const completedTask = waitResp.data.task;

  // 5. Handle human escalation immediately
  if (completedTask.status === "ESCALATED") {
    const bundle = {
      ok: true,
      action: "ESCALATE_TO_HUMAN",
      task_id,
      workflow_id: workflowId,
      round,
      max_rounds,
      base_sha: gitBefore.headSha ?? null,
      claude_result: completedTask.result,
      warning,
    };
    fs.writeFileSync(
      path.join(taskDir, "review_bundle.json"),
      JSON.stringify(bundle, null, 2),
      "utf8"
    );
    printJson(bundle);
    process.exit(3);
  }

  // 6. Git WIP checkpoint + diff capture
  const gitSummary = {
    isRepo: gitBefore.isRepo,
    branch: gitBefore.branch || null,
    baseSha: gitBefore.headSha ?? null,
    checkpointSha: null,
    checkpointCreated: false,
    diffStat: "",
    diffPatchPath: null,
  };

  if (gitBefore.isRepo) {
    const statusAfter = runGit(projectDir, ["status", "--porcelain", "--", ".", ":!.bridge"]);
    const hasChanges = Boolean(statusAfter.stdout);

    if (hasChanges && !args["no-git-checkpoint"]) {
      runGit(projectDir, ["add", "-A", "--", ".", ":!.bridge"]);
      const commitRes = runGit(projectDir, [
        "commit",
        "-m",
        `wip(claude): ${task_id} (round ${round}/${max_rounds})`,
        "--no-verify",
      ]);
      if (commitRes.ok) {
        gitSummary.checkpointCreated = true;
        gitSummary.checkpointSha = runGit(projectDir, ["rev-parse", "HEAD"]).stdout;
      }
    }

    const diffRange = gitBefore.headSha ? [gitBefore.headSha, "HEAD"] : [];
    const statRes = gitSummary.checkpointCreated && diffRange.length === 2
      ? runGit(projectDir, ["diff", "--stat", `${gitBefore.headSha}..HEAD`])
      : runGit(projectDir, ["diff", "--stat"]);
    const patchRes = gitSummary.checkpointCreated && diffRange.length === 2
      ? runGit(projectDir, ["diff", `${gitBefore.headSha}..HEAD`])
      : runGit(projectDir, ["diff"]);

    gitSummary.diffStat = statRes.stdout;
    const patchPath = path.join(taskDir, "diff.patch");
    fs.writeFileSync(patchPath, patchRes.stdout || "", "utf8");
    gitSummary.diffPatchPath = path.relative(projectDir, patchPath).replace(/\\/g, "/");
  }

  // 7. Deterministic gate checks (CLI --gate overrides or extends .bridge/config.json gateCommands)
  const cfg = loadBridgeConfig(projectDir);
  const gateCommands =
    args.gates.length > 0
      ? args.gates
      : Array.isArray(cfg.gateCommands)
      ? cfg.gateCommands
      : [];
  const gates = runGateCommands(projectDir, gateCommands);

  const bundlePath = path.join(taskDir, "review_bundle.json");
  const reviewBundle = {
    ok: true,
    action: "REVIEW",
    task_id,
    workflow_id: workflowId,
    round,
    max_rounds,
    rounds_remaining: Math.max(0, max_rounds - round),
    warning,
    session_tasks_used: (health.session?.taskCount ?? 0) + 1,
    claude_result: completedTask.result,
    git: gitSummary,
    gates,
    bundle_path: path.relative(projectDir, bundlePath).replace(/\\/g, "/"),
  };

  fs.writeFileSync(bundlePath, JSON.stringify(reviewBundle, null, 2), "utf8");
  printJson(reviewBundle);
  process.exit(0);
}

async function cmdWait(args, projectDir) {
  const taskId = args.task;
  const timeoutSec = Number.parseInt(args["timeout-sec"] || "1800", 10);
  if (!taskId) {
    printJson({ ok: false, code: "MISSING_ARG", message: "--task <task_id> is required" });
    process.exit(1);
  }

  const rt = loadRuntime(projectDir);
  if (!rt.ok) {
    printJson(rt);
    process.exit(1);
  }
  const { host = "127.0.0.1", port, token } = rt.runtime;
  const gitBefore = inspectGit(projectDir);

  const waitMs = Math.max(1, timeoutSec) * 1000;
  const waitResp = await httpJsonRequest({
    host,
    port,
    token,
    method: "GET",
    reqPath: `/tasks/${encodeURIComponent(taskId)}/wait?reattach=1&timeout_ms=${waitMs}`,
    timeoutMs: waitMs + 15000,
  });

  const taskDir = path.join(projectDir, ".bridge", "tasks", taskId);
  fs.mkdirSync(taskDir, { recursive: true });

  if (waitResp.statusCode !== 200 || !waitResp.data.ok) {
    const bundle = {
      ok: false,
      stage: "wait",
      task_id: taskId,
      ...waitResp.data,
    };
    fs.writeFileSync(
      path.join(taskDir, "review_bundle.json"),
      JSON.stringify(bundle, null, 2),
      "utf8"
    );
    printJson(bundle);
    process.exit(4);
  }

  const completedTask = waitResp.data.task;
  if (completedTask.status === "ESCALATED") {
    const bundle = {
      ok: true,
      action: "ESCALATE_TO_HUMAN",
      task_id: taskId,
      workflow_id: completedTask.workflow_id,
      round: completedTask.round,
      max_rounds: completedTask.max_rounds,
      claude_result: completedTask.result,
    };
    fs.writeFileSync(
      path.join(taskDir, "review_bundle.json"),
      JSON.stringify(bundle, null, 2),
      "utf8"
    );
    printJson(bundle);
    process.exit(3);
  }

  const gitSummary = {
    isRepo: gitBefore.isRepo,
    branch: gitBefore.branch || null,
    baseSha: gitBefore.headSha ?? null,
    checkpointSha: null,
    checkpointCreated: false,
    diffStat: "",
    diffPatchPath: null,
  };

  if (gitBefore.isRepo) {
    const statusAfter = runGit(projectDir, ["status", "--porcelain", "--", ".", ":!.bridge"]);
    if (Boolean(statusAfter.stdout) && !args["no-git-checkpoint"]) {
      runGit(projectDir, ["add", "-A", "--", ".", ":!.bridge"]);
      const commitRes = runGit(projectDir, [
        "commit",
        "-m",
        `wip(claude): ${taskId} (round ${completedTask.round}/${completedTask.max_rounds})`,
        "--no-verify",
      ]);
      if (commitRes.ok) {
        gitSummary.checkpointCreated = true;
        gitSummary.checkpointSha = runGit(projectDir, ["rev-parse", "HEAD"]).stdout;
      }
    }
    const statRes = runGit(projectDir, ["diff", "--stat", "HEAD~1..HEAD"]);
    const patchRes = runGit(projectDir, ["diff", "HEAD~1..HEAD"]);
    gitSummary.diffStat = statRes.ok ? statRes.stdout : runGit(projectDir, ["diff", "--stat"]).stdout;
    const patchPath = path.join(taskDir, "diff.patch");
    fs.writeFileSync(
      patchPath,
      patchRes.ok ? patchRes.stdout : runGit(projectDir, ["diff"]).stdout || "",
      "utf8"
    );
    gitSummary.diffPatchPath = path.relative(projectDir, patchPath).replace(/\\/g, "/");
  }

  const cfg = loadBridgeConfig(projectDir);
  const gateCommands =
    args.gates.length > 0
      ? args.gates
      : Array.isArray(cfg.gateCommands)
      ? cfg.gateCommands
      : [];
  const gates = runGateCommands(projectDir, gateCommands);

  const bundlePath = path.join(taskDir, "review_bundle.json");
  const reviewBundle = {
    ok: true,
    action: "REVIEW",
    reattached: true,
    task_id: taskId,
    workflow_id: completedTask.workflow_id,
    round: completedTask.round,
    max_rounds: completedTask.max_rounds,
    rounds_remaining: Math.max(0, completedTask.max_rounds - completedTask.round),
    claude_result: completedTask.result,
    git: gitSummary,
    gates,
    bundle_path: path.relative(projectDir, bundlePath).replace(/\\/g, "/"),
  };

  fs.writeFileSync(bundlePath, JSON.stringify(reviewBundle, null, 2), "utf8");
  printJson(reviewBundle);
  process.exit(0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const projectDir = path.resolve(args.project || process.cwd());

  if (command === "health") {
    await cmdHealth(projectDir);
    return;
  }
  if (command === "send") {
    await cmdSend(args, projectDir);
    return;
  }
  if (command === "wait") {
    await cmdWait(args, projectDir);
    return;
  }
  if (command === "rollback") {
    cmdRollback(projectDir, args.sha, Boolean(args["allow-main"]));
    return;
  }

  process.stderr.write(
    [
      "Usage:",
      "  node dispatch.mjs health --project <dir>",
      "  node dispatch.mjs send --project <dir> --workflow <id> --title <text> --spec <file> [--summary <text>] [--gate <cmd>] [--timeout-sec 1800] [--no-git-checkpoint] [--allow-main]",
      "  node dispatch.mjs wait --project <dir> --task <task_id> [--gate <cmd>] [--timeout-sec 1800] [--no-git-checkpoint]",
      "  node dispatch.mjs rollback --project <dir> --sha <commit-sha>",
    ].join("\n") + "\n"
  );
  process.exit(1);
}

main().catch((err) => {
  printJson({ ok: false, code: "UNHANDLED_ERROR", message: err.message });
  process.exit(1);
});
