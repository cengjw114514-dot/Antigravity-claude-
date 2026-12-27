---
name: claude-channel-orchestrator
description: >-
  Orchestrate an active local Claude Code session via the zero-polling ag-claude-bridge
  Channel MCP server. Use when the user asks Antigravity to plan, spec, dispatch coding
  tasks to Claude Code, wait asynchronously, run Git/test gates, review diffs, and iterate
  up to 3 rounds with hard safety guardrails.
---

# Claude Code Channel Orchestrator (Plan A)

Use this skill when delegating coding work to the user's running local Claude Code session
connected via `antigravity-bridge` (Claude Code Channels).

## Paths

- Bridge project root: `C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge`
- Dispatcher CLI: `node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/dispatch.mjs`
- Project initializer: `node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/init-project.mjs`

## Operating Discipline (Strict)

1. **Zero LLM Polling**: NEVER poll in a loop. Always run `dispatch.mjs send ...` as a single command (let it run in the background with `WaitMsBeforeAsync: 5000` and `NotificationTimeoutSeconds: 1800` so long-thinking tasks have up to 30 minutes; wait passively for task completion notification).
2. **File-First Specs**: Before every dispatch, write a crisp markdown spec file inside `<project>/.bridge/tasks/<workflow_id>_r<n>_spec.md` containing:
   - Goal & exact acceptance criteria
   - Files in scope (and explicit non-goals)
   - Verification commands Claude should run
   - (For round 2+) Exact failing tests, diff defects, and concrete fixes required
3. **Branch Safety**: Never work on `main`/`master`. If `dispatch.mjs` rejects with `PROTECTED_BRANCH`, ask the user or switch to a feature branch first.
4. **Hard 3-Round Cap**: Respect `ESCALATE_TO_HUMAN` (exit code 3) immediately. Never invent a new `workflow_id` to bypass the 3-round guardrail without explicit user approval.
5. **Objective Review**: Base your review on the actual `review_bundle.json` (gate command results + `diff.patch`), not solely on Claude's self-reported summary. For UI/web tasks, verify in the browser when applicable.
6. **Clean Rollback on Bad Rounds**: If a round went in the wrong direction and broke prior working code, roll back to `git.baseSha` via `dispatch.mjs rollback --project <dir> --sha <baseSha>` before dispatching a cleaner spec.

## Step-by-Step Procedure

### Step 1: Health Check
Verify the target project's bridge is online before planning a dispatch:
```powershell
node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/dispatch.mjs health --project "<project_dir>"
```
- If `BRIDGE_NOT_RUNNING` or `BRIDGE_UNREACHABLE`:
  - If the project is not initialized yet, run:
    ```powershell
    node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/init-project.mjs "<project_dir>" --gate "<test command>"
    ```
  - Ask the user to start Claude Code in that directory:
    ```powershell
    Set-Location "<project_dir>"; claude --dangerously-load-development-channels server:antigravity-bridge
    ```
  - Stop and wait for the user to confirm Claude Code is running.

### Step 2: Write Spec & Dispatch
1. Pick a descriptive `workflow_id` matching `^[a-zA-Z0-9_-]{1,64}$` (e.g., `fix-auth-refresh`).
2. Write `<project_dir>/.bridge/tasks/<workflow_id>_r1_spec.md`.
3. Launch the dispatcher (it dispatches, blocks until Claude reports, makes a Git WIP commit, and runs gate commands):
   ```powershell
   node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/dispatch.mjs send `
     --project "<project_dir>" `
     --workflow "<workflow_id>" `
     --title "<short title>" `
     --spec ".bridge/tasks/<workflow_id>_r1_spec.md" `
     --summary "<1-2 sentence summary>"
   ```
   *(Pass `--gate "<cmd>"` if `.bridge/config.json` does not already configure gate commands.)*

### Step 3: Inspect Objective Output & Decide
When `dispatch.mjs` finishes:
- **Exit code 3 (`ESCALATE_TO_HUMAN`)**: Stop immediately. Present the blockers/questions and current diff state to the user.
- **Exit code 4 (`WAIT_TIMEOUT`)**: Tell the user Claude Code may still be thinking or waiting on a terminal permission prompt. If Claude is still actively working on the task, re-attach without spending a new round via:
  ```powershell
  node C:/Users/Admin/.gemini/antigravity/scratch/ag-claude-bridge/src/dispatch.mjs wait --project "<project_dir>" --task "<task_id>"
  ```
- **Exit code 0 (`REVIEW`)**:
  1. Check `gates.allPassed`.
  2. Read `git.diffPatchPath` (and any relevant modified files) to verify correctness against `spec.md`.
  3. **If accepted**: Report the final summary, WIP commit SHAs, test results, and remind the user to squash/review before `git push` (and `/clear` in Claude Code when starting an unrelated module).
  4. **If changes needed & `rounds_remaining > 0`**: Write `<workflow_id>_r<next>_spec.md` with exact failure logs and targeted fix instructions, then dispatch the next round.
  5. **If changes needed & `rounds_remaining == 0`**: Stop and hand off the remaining issues to the user.
