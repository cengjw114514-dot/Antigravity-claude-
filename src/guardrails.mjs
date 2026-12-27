import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const HARD_MAX_ROUNDS_CAP = 5;

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export class GuardrailManager {
  constructor(projectDir, options = {}) {
    this.projectDir = path.resolve(projectDir);
    this.bridgeDir = path.join(this.projectDir, ".bridge");
    this.statePath = path.join(this.bridgeDir, "state.json");

    this.maxRoundsPerWorkflow = clampInt(
      options.maxRounds ?? process.env.BRIDGE_MAX_ROUNDS,
      3,
      1,
      HARD_MAX_ROUNDS_CAP
    );
    this.cooldownMs =
      clampInt(options.cooldownSec ?? process.env.BRIDGE_COOLDOWN_SEC, 20, 0, 300) * 1000;
    this.maxTasksPerSession = clampInt(
      options.maxSessionTasks ?? process.env.BRIDGE_MAX_SESSION_TASKS,
      12,
      1,
      50
    );
    this.maxSessionMs =
      clampInt(options.maxSessionHours ?? process.env.BRIDGE_MAX_SESSION_HOURS, 4, 1, 12) *
      3600 *
      1000;
    this.taskTimeoutMs =
      clampInt(options.taskTimeoutSec ?? process.env.BRIDGE_TASK_TIMEOUT_SEC, 1800, 30, 3600) *
      1000;

    this.sessionStartedAt = Date.now();
    this.sessionTaskCount = 0;
    this.lastDispatchAt = 0;
    this.state = this.#loadState();
    this.#expireStaleActiveTask();
  }

  #loadState() {
    try {
      if (fs.existsSync(this.statePath)) {
        const raw = fs.readFileSync(this.statePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return {
            activeTaskId: parsed.activeTaskId ?? null,
            workflows: parsed.workflows ?? {},
            tasks: parsed.tasks ?? {},
          };
        }
      }
    } catch {
      // Fall back to clean state if state file is unreadable
    }
    return {
      activeTaskId: null,
      workflows: {},
      tasks: {},
    };
  }

  #saveState() {
    atomicWriteJson(this.statePath, this.state);
  }

  #expireStaleActiveTask() {
    const activeId = this.state.activeTaskId;
    if (!activeId) return;
    const task = this.state.tasks[activeId];
    if (!task || task.status !== "RUNNING") {
      this.state.activeTaskId = null;
      this.#saveState();
      return;
    }
    const elapsed = Date.now() - task.dispatchedAt;
    if (elapsed > this.taskTimeoutMs) {
      task.status = "TIMED_OUT";
      task.completedAt = Date.now();
      task.result = {
        status: "timed_out",
        summary: `Task auto-expired after ${Math.round(elapsed / 1000)}s without report_task_result.`,
      };
      this.state.activeTaskId = null;
      this.#saveState();
    }
  }

  getHealthSummary() {
    this.#expireStaleActiveTask();
    const uptimeMs = Date.now() - this.sessionStartedAt;
    const activeTask = this.state.activeTaskId
      ? this.state.tasks[this.state.activeTaskId] ?? null
      : null;
    const remainingCooldownMs = Math.max(
      0,
      this.cooldownMs - (Date.now() - this.lastDispatchAt)
    );
    return {
      projectDir: this.projectDir,
      limits: {
        maxRoundsPerWorkflow: this.maxRoundsPerWorkflow,
        cooldownSec: Math.round(this.cooldownMs / 1000),
        maxTasksPerSession: this.maxTasksPerSession,
        maxSessionHours: Math.round(this.maxSessionMs / 3600000),
        taskTimeoutSec: Math.round(this.taskTimeoutMs / 1000),
      },
      session: {
        startedAt: this.sessionStartedAt,
        uptimeSec: Math.round(uptimeMs / 1000),
        taskCount: this.sessionTaskCount,
        remainingCooldownMs,
      },
      activeTask: activeTask
        ? {
            task_id: activeTask.task_id,
            workflow_id: activeTask.workflow_id,
            round: activeTask.round,
            status: activeTask.status,
            dispatchedAt: activeTask.dispatchedAt,
          }
        : null,
    };
  }

  getRemainingCooldownMs() {
    if (this.lastDispatchAt === 0 || this.cooldownMs === 0) return 0;
    return Math.max(0, this.cooldownMs - (Date.now() - this.lastDispatchAt));
  }

  /**
   * Validates guardrails and reserves a task slot.
   * Returns { ok: true, task, warning } or { ok: false, httpStatus, code, message, details }
   */
  reserveTask({ workflow_id, title, spec_path, summary }) {
    this.#expireStaleActiveTask();

    if (!workflow_id || typeof workflow_id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(workflow_id)) {
      return {
        ok: false,
        httpStatus: 400,
        code: "INVALID_WORKFLOW_ID",
        message: "workflow_id must match ^[a-zA-Z0-9_-]{1,64}$",
      };
    }

    if (this.state.activeTaskId) {
      const active = this.state.tasks[this.state.activeTaskId];
      return {
        ok: false,
        httpStatus: 409,
        code: "SINGLE_FLIGHT_BUSY",
        message: `Another task (${this.state.activeTaskId}) is currently RUNNING. Concurrent dispatch is blocked.`,
        details: { activeTask: active },
      };
    }

    const uptimeMs = Date.now() - this.sessionStartedAt;
    if (uptimeMs >= this.maxSessionMs) {
      return {
        ok: false,
        httpStatus: 429,
        code: "SESSION_DURATION_EXCEEDED",
        message: `Claude Code session has been active for ${Math.round(uptimeMs / 60000)} minutes (limit: ${Math.round(this.maxSessionMs / 60000)}m). Please close/restart Claude Code to avoid unattended-daemon patterns.`,
      };
    }

    if (this.sessionTaskCount >= this.maxTasksPerSession) {
      return {
        ok: false,
        httpStatus: 429,
        code: "SESSION_TASK_LIMIT_EXCEEDED",
        message: `Reached session task limit (${this.maxTasksPerSession}). Please run /clear or restart Claude Code before starting a new batch.`,
      };
    }

    const wf = this.state.workflows[workflow_id] ?? {
      workflow_id,
      rounds: [],
      status: "OPEN",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    if (wf.status === "ESCALATED") {
      return {
        ok: false,
        httpStatus: 409,
        code: "ESCALATE_TO_HUMAN",
        message: `Workflow '${workflow_id}' was already escalated to human. Resolve manually or start a new workflow_id after human review.`,
        details: { roundsUsed: wf.rounds.length, maxRounds: this.maxRoundsPerWorkflow },
      };
    }

    const nextRound = wf.rounds.length + 1;
    if (nextRound > this.maxRoundsPerWorkflow) {
      wf.status = "ESCALATED";
      wf.updatedAt = Date.now();
      this.state.workflows[workflow_id] = wf;
      this.#saveState();
      return {
        ok: false,
        httpStatus: 409,
        code: "ESCALATE_TO_HUMAN",
        message: `Workflow '${workflow_id}' reached hard limit (${this.maxRoundsPerWorkflow} rounds). Escalating to human for review.`,
        details: { roundsUsed: wf.rounds.length, maxRounds: this.maxRoundsPerWorkflow },
      };
    }

    const remainingCooldownMs = this.getRemainingCooldownMs();
    if (remainingCooldownMs > 0) {
      return {
        ok: false,
        httpStatus: 429,
        code: "COOLDOWN_ACTIVE",
        message: `Cooldown active. Wait ${Math.ceil(remainingCooldownMs / 1000)}s before next dispatch.`,
        details: { retryAfterMs: remainingCooldownMs },
      };
    }

    const shortHex = crypto.randomBytes(3).toString("hex");
    const taskId = `T_${workflow_id}_r${nextRound}_${shortHex}`;
    const now = Date.now();

    const task = {
      task_id: taskId,
      workflow_id,
      round: nextRound,
      max_rounds: this.maxRoundsPerWorkflow,
      title: title || `Round ${nextRound}`,
      spec_path: spec_path || "",
      summary: summary || "",
      status: "RUNNING",
      dispatchedAt: now,
      completedAt: null,
      result: null,
    };

    wf.rounds.push(taskId);
    wf.status = "RUNNING";
    wf.updatedAt = now;
    this.state.workflows[workflow_id] = wf;
    this.state.tasks[taskId] = task;
    this.state.activeTaskId = taskId;
    this.sessionTaskCount += 1;
    this.lastDispatchAt = now;
    this.#saveState();

    let warning = null;
    if (this.sessionTaskCount >= Math.max(1, this.maxTasksPerSession - 2)) {
      warning = `Approaching session task limit (${this.sessionTaskCount}/${this.maxTasksPerSession}). Consider /clear after this workflow.`;
    }

    return { ok: true, task, warning };
  }

  getTask(taskId) {
    this.#expireStaleActiveTask();
    return this.state.tasks[taskId] ?? null;
  }

  completeTask(taskId, report) {
    const task = this.state.tasks[taskId];
    if (!task) {
      return { ok: false, message: `Unknown task_id: ${taskId}` };
    }
    const isLateReport = task.status === "TIMED_OUT";
    if (task.status !== "RUNNING" && !isLateReport) {
      return {
        ok: false,
        message: `Task ${taskId} is already in terminal state '${task.status}'.`,
      };
    }

    const now = Date.now();
    task.status = report.status === "failed" ? "FAILED" : "COMPLETED";
    task.completedAt = now;
    task.lateReport = isLateReport;
    task.result = {
      type: "report",
      status: report.status,
      summary: report.summary,
      files_changed: Array.isArray(report.files_changed) ? report.files_changed : [],
      tests_run: report.tests_run ?? "",
      tests_passed: typeof report.tests_passed === "boolean" ? report.tests_passed : null,
      notes: report.notes ?? "",
      lateReport: isLateReport,
      reportedAt: now,
    };

    if (this.state.activeTaskId === taskId) {
      this.state.activeTaskId = null;
    }
    const wf = this.state.workflows[task.workflow_id];
    if (wf) {
      wf.status = "IDLE";
      wf.updatedAt = now;
    }
    this.#saveState();
    return { ok: true, task, lateReport: isLateReport };
  }

  markWaitTimedOut(taskId, timeoutMs) {
    const task = this.state.tasks[taskId];
    if (!task) {
      return { ok: false, message: `Unknown task_id: ${taskId}` };
    }
    if (task.status !== "RUNNING") {
      return { ok: true, task };
    }
    const now = Date.now();
    task.status = "TIMED_OUT";
    task.completedAt = now;
    task.result = {
      type: "timed_out",
      status: "timed_out",
      reason: `Wait timeout after ${Math.round(timeoutMs / 1000)}s. Late report_task_result calls will still be accepted.`,
      reportedAt: now,
    };
    if (this.state.activeTaskId === taskId) {
      this.state.activeTaskId = null;
    }
    const wf = this.state.workflows[task.workflow_id];
    if (wf) {
      wf.status = "IDLE";
      wf.updatedAt = now;
    }
    this.#saveState();
    return { ok: true, task };
  }

  escalateTask(taskId, reason, questions = []) {
    const task = this.state.tasks[taskId];
    if (!task) {
      return { ok: false, message: `Unknown task_id: ${taskId}` };
    }
    const now = Date.now();
    task.status = "ESCALATED";
    task.completedAt = now;
    task.result = {
      type: "escalate",
      status: "escalate_to_human",
      reason,
      questions: Array.isArray(questions) ? questions : [],
      reportedAt: now,
    };

    if (this.state.activeTaskId === taskId) {
      this.state.activeTaskId = null;
    }
    const wf = this.state.workflows[task.workflow_id];
    if (wf) {
      wf.status = "ESCALATED";
      wf.updatedAt = now;
    }
    this.#saveState();
    return { ok: true, task };
  }

  cancelTask(taskId, reason = "Cancelled by dispatcher") {
    const task = this.state.tasks[taskId];
    if (!task) {
      return { ok: false, message: `Unknown task_id: ${taskId}` };
    }
    if (task.status !== "RUNNING") {
      return { ok: true, task };
    }
    const now = Date.now();
    task.status = "CANCELLED";
    task.completedAt = now;
    task.result = {
      type: "cancelled",
      status: "cancelled",
      reason,
      reportedAt: now,
    };
    if (this.state.activeTaskId === taskId) {
      this.state.activeTaskId = null;
    }
    const wf = this.state.workflows[task.workflow_id];
    if (wf) {
      wf.status = "IDLE";
      wf.updatedAt = now;
    }
    this.#saveState();
    return { ok: true, task };
  }
}
