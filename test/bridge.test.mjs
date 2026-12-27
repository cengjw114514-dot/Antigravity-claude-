import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "../src/bridge-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH_CLI = path.resolve(__dirname, "../src/dispatch.mjs");
const INIT_CLI = path.resolve(__dirname, "../src/init-project.mjs");

function makeTempGitRepo(branch = "feat/test-branch") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-bridge-test-"));
  const run = (args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  };
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(dir, "app.txt"), "initial\n", "utf8");
  run(["add", "-A"]);
  run(["commit", "-m", "initial commit"]);
  run(["checkout", "-B", branch]);
  return dir;
}

function createMockMcpClient(input, output) {
  const received = [];
  const waiters = [];
  let buf = "";

  output.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      received.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(msg);
        }
      }
    }
  });

  function send(msg) {
    input.write(JSON.stringify(msg) + "\n");
  }

  function waitFor(predicate, timeoutMs = 5000) {
    const existing = received.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for MCP message"));
      }, timeoutMs);
      waiters.push({
        predicate,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  return { send, waitFor, received };
}

function runNodeAsync(scriptPath, cliArgs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...cliArgs], {
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("MCP handshake advertises experimental claude/channel capability and tools", async () => {
  const repoDir = makeTempGitRepo();
  const input = new PassThrough();
  const output = new PassThrough();
  const client = createMockMcpClient(input, output);
  const bridge = createBridgeServer({
    projectDir: repoDir,
    port: 0,
    input,
    output,
    guardrailOptions: { cooldownSec: 0 },
  });

  try {
    const { port, token } = await bridge.start();

    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", clientInfo: { name: "mock-claude" } },
    });
    const initResp = await client.waitFor((m) => m.id === 1);
    assert.deepEqual(initResp.result.capabilities.experimental["claude/channel"], {});
    assert.ok(initResp.result.instructions.includes("report_task_result"));

    client.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolsResp = await client.waitFor((m) => m.id === 2);
    const names = toolsResp.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["report_task_result", "escalate_to_human"]);

    // Unauthorized HTTP call must fail with 401
    const unauth = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(unauth.status, 401);

    // Authorized health call succeeds
    const auth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(auth.status, 200);
    const healthJson = await auth.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.mcpInitialized, true);
  } finally {
    await bridge.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("End-to-end dispatch -> channel push -> report -> Git WIP commit -> gate check -> 3-round cap", async () => {
  const repoDir = makeTempGitRepo("feat/e2e");
  const input = new PassThrough();
  const output = new PassThrough();
  const client = createMockMcpClient(input, output);
  const bridge = createBridgeServer({
    projectDir: repoDir,
    port: 0,
    input,
    output,
    guardrailOptions: { maxRounds: 2, cooldownSec: 0 },
  });

  try {
    await bridge.start();
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    await client.waitFor((m) => m.id === 1);

    const specFile = path.join(repoDir, ".bridge", "tasks", "wf1_r1_spec.md");
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, "# Spec\nUpdate app.txt with hello.\n", "utf8");

    // Round 1 via dispatch CLI
    const r1Promise = runNodeAsync(DISPATCH_CLI, [
      "send",
      "--project",
      repoDir,
      "--workflow",
      "wf1",
      "--title",
      "Add hello line",
      "--spec",
      ".bridge/tasks/wf1_r1_spec.md",
      "--gate",
      "node -e \"process.exit(0)\"",
    ]);

    const push1 = await client.waitFor(
      (m) => m.method === "notifications/claude/channel" && m.params?.meta?.round === "1_of_2"
    );
    const taskId1 = push1.params.meta.task_id;
    assert.ok(taskId1.startsWith("T_wf1_r1_"));

    // Verify single-flight lock rejects concurrent dispatch
    const concurrent = await runNodeAsync(DISPATCH_CLI, [
      "send",
      "--project",
      repoDir,
      "--workflow",
      "wf_other",
      "--title",
      "Concurrent should fail",
      "--spec",
      ".bridge/tasks/wf1_r1_spec.md",
    ]);
    assert.equal(concurrent.code, 2);
    assert.equal(JSON.parse(concurrent.stdout).code, "SINGLE_FLIGHT_BUSY");

    // Simulate Claude editing code & reporting result
    fs.appendFileSync(path.join(repoDir, "app.txt"), "hello from claude\n", "utf8");
    client.send({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "report_task_result",
        arguments: {
          task_id: taskId1,
          status: "completed",
          summary: "Added hello line to app.txt",
          files_changed: ["app.txt"],
          tests_passed: true,
        },
      },
    });
    await client.waitFor((m) => m.id === 10);

    const r1 = await r1Promise;
    assert.equal(r1.code, 0, r1.stderr);
    const bundle1 = JSON.parse(r1.stdout);
    assert.equal(bundle1.action, "REVIEW");
    assert.equal(bundle1.round, 1);
    assert.equal(bundle1.rounds_remaining, 1);
    assert.equal(bundle1.git.checkpointCreated, true);
    assert.equal(bundle1.gates.allPassed, true);
    assert.ok(fs.existsSync(path.join(repoDir, bundle1.git.diffPatchPath)));

    // Test rollback helper back to baseSha
    const rb = await runNodeAsync(DISPATCH_CLI, [
      "rollback",
      "--project",
      repoDir,
      "--sha",
      bundle1.git.baseSha,
    ]);
    assert.equal(rb.code, 0, rb.stderr);
    assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8").trim(), "initial");

    // Round 2 -> simulate Claude escalating to human
    const r2Promise = runNodeAsync(DISPATCH_CLI, [
      "send",
      "--project",
      repoDir,
      "--workflow",
      "wf1",
      "--title",
      "Round 2 fix",
      "--spec",
      ".bridge/tasks/wf1_r1_spec.md",
    ]);
    const push2 = await client.waitFor(
      (m) => m.method === "notifications/claude/channel" && m.params?.meta?.round === "2_of_2"
    );
    client.send({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "escalate_to_human",
        arguments: {
          task_id: push2.params.meta.task_id,
          reason: "Need product decision on format",
          questions: ["JSON or YAML?"],
        },
      },
    });
    await client.waitFor((m) => m.id === 11);

    const r2 = await r2Promise;
    assert.equal(r2.code, 3);
    assert.equal(JSON.parse(r2.stdout).action, "ESCALATE_TO_HUMAN");

    // Round 3 -> hard cap blocks dispatch with exit code 3
    const r3 = await runNodeAsync(DISPATCH_CLI, [
      "send",
      "--project",
      repoDir,
      "--workflow",
      "wf1",
      "--title",
      "Round 3 should be blocked",
      "--spec",
      ".bridge/tasks/wf1_r1_spec.md",
    ]);
    assert.equal(r3.code, 3);
    assert.equal(JSON.parse(r3.stdout).code, "ESCALATE_TO_HUMAN");
  } finally {
    await bridge.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Protected main branch is refused and init-project configures repo cleanly", async () => {
  const repoDir = makeTempGitRepo("main");
  const input = new PassThrough();
  const output = new PassThrough();
  const client = createMockMcpClient(input, output);
  const bridge = createBridgeServer({
    projectDir: repoDir,
    port: 0,
    input,
    output,
    guardrailOptions: { cooldownSec: 0 },
  });

  try {
    // Run init-project on this repo
    const initRes = await runNodeAsync(INIT_CLI, [repoDir, "--gate", "npm test"]);
    assert.equal(initRes.code, 0, initRes.stderr);
    assert.ok(fs.existsSync(path.join(repoDir, ".mcp.json")));
    assert.ok(fs.existsSync(path.join(repoDir, ".claude", "settings.local.json")));
    assert.ok(fs.existsSync(path.join(repoDir, ".claude", "CLAUDE.md")));
    const exclude = fs.readFileSync(path.join(repoDir, ".git", "info", "exclude"), "utf8");
    assert.ok(exclude.includes(".bridge/"));

    await bridge.start();
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    await client.waitFor((m) => m.id === 1);

    const specFile = path.join(repoDir, ".bridge", "tasks", "s.md");
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, "# Spec\n", "utf8");

    const blocked = await runNodeAsync(DISPATCH_CLI, [
      "send",
      "--project",
      repoDir,
      "--workflow",
      "wf_main",
      "--spec",
      ".bridge/tasks/s.md",
    ]);
    assert.equal(blocked.code, 1);
    assert.equal(JSON.parse(blocked.stdout).code, "PROTECTED_BRANCH");
  } finally {
    await bridge.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Real child-process stdio spawn works cleanly on Windows with zero stdout pollution", async () => {
  const repoDir = makeTempGitRepo("feat/stdio-spawn");
  const serverScript = path.resolve(__dirname, "../src/bridge-server.mjs");
  const child = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      BRIDGE_PROJECT_DIR: repoDir,
      BRIDGE_COOLDOWN_SEC: "0",
    },
    windowsHide: true,
  });

  const client = createMockMcpClient(child.stdin, child.stdout);
  try {
    client.send({
      jsonrpc: "2.0",
      id: 42,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    const resp = await client.waitFor((m) => m.id === 42, 5000);
    assert.equal(resp.result.serverInfo.name, "antigravity-bridge");
    assert.deepEqual(resp.result.capabilities.experimental["claude/channel"], {});

    // Wait briefly for runtime.json and verify `dispatch.mjs health` succeeds
    const runtimePath = path.join(repoDir, ".bridge", "runtime.json");
    assert.ok(fs.existsSync(runtimePath), "runtime.json should exist");

    const healthRes = await runNodeAsync(DISPATCH_CLI, ["health", "--project", repoDir]);
    assert.equal(healthRes.code, 0, healthRes.stderr);
    const healthJson = JSON.parse(healthRes.stdout);
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.mcpInitialized, true);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once("close", resolve));
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Wait timeout marks TIMED_OUT, accepts late report_task_result, and dispatch wait re-attaches cleanly", async () => {
  const repoDir = makeTempGitRepo("feat/late-report");
  const input = new PassThrough();
  const output = new PassThrough();
  const client = createMockMcpClient(input, output);
  const bridge = createBridgeServer({
    projectDir: repoDir,
    port: 0,
    input,
    output,
    guardrailOptions: { cooldownSec: 0, taskTimeoutSec: 60 },
  });

  try {
    await bridge.start();
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    await client.waitFor((m) => m.id === 1);

    const specFile = path.join(repoDir, ".bridge", "tasks", "late_spec.md");
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, "# Late test\n", "utf8");

    // 1. Dispatch with 1-second timeout so it hits WAIT_TIMEOUT
    const timedOutRes = await runNodeAsync(DISPATCH_CLI, [
      "send",
      "--project",
      repoDir,
      "--workflow",
      "wf_late",
      "--title",
      "Long thinking task",
      "--spec",
      ".bridge/tasks/late_spec.md",
      "--timeout-sec",
      "1",
    ]);
    assert.equal(timedOutRes.code, 4, timedOutRes.stderr);
    const timedOutJson = JSON.parse(timedOutRes.stdout);
    assert.equal(timedOutJson.code, "WAIT_TIMEOUT");
    const taskId = timedOutJson.task_id;
    assert.equal(timedOutJson.task.status, "TIMED_OUT");

    // 2. Re-attach using `dispatch.mjs wait --task <taskId>`
    const reattachPromise = runNodeAsync(DISPATCH_CLI, [
      "wait",
      "--project",
      repoDir,
      "--task",
      taskId,
      "--timeout-sec",
      "10",
    ]);

    // 3. Simulate Claude finishing late and calling report_task_result
    await new Promise((r) => setTimeout(r, 250));
    fs.appendFileSync(path.join(repoDir, "app.txt"), "late masterpiece\n", "utf8");
    client.send({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        name: "report_task_result",
        arguments: {
          task_id: taskId,
          status: "completed",
          summary: "Finished after long deep thinking",
          files_changed: ["app.txt"],
          tests_passed: true,
        },
      },
    });
    const mcpReply = await client.waitFor((m) => m.id === 99);
    assert.equal(mcpReply.result.isError, false);
    assert.ok(mcpReply.result.content[0].text.includes("Late result recorded"));

    const waitRes = await reattachPromise;
    assert.equal(waitRes.code, 0, waitRes.stderr);
    const bundle = JSON.parse(waitRes.stdout);
    assert.equal(bundle.action, "REVIEW");
    assert.equal(bundle.reattached, true);
    assert.equal(bundle.claude_result.lateReport, true);
    assert.equal(bundle.git.checkpointCreated, true);
  } finally {
    await bridge.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
