#!/usr/bin/env node
/**
 * Initializes a target project repository to use ag-claude-bridge without polluting Git history.
 *
 * Usage:
 *   node src/init-project.mjs <target-project-dir> [--gate "npm test"] [--max-rounds 3] [--cooldown 20]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_SERVER_ABS = path.resolve(__dirname, "bridge-server.mjs").replace(/\\/g, "/");

const CLAUDE_MD_START = "<!-- ag-claude-bridge:start -->";
const CLAUDE_MD_END = "<!-- ag-claude-bridge:end -->";
const CLAUDE_MD_BLOCK = `${CLAUDE_MD_START}
## Antigravity Channel Worker SOP

When a task arrives inside \`<channel source="antigravity-bridge" ...>\`:
1. Read the referenced \`spec_path\` file first and strictly follow its scope, constraints, and non-goals.
2. Edit only the files relevant to the spec; run the verification commands specified in the spec.
3. Always conclude by calling \`report_task_result\` with the exact \`task_id\`, honest test results, changed files, and concise summary.
4. If blocked by ambiguous requirements, missing credentials, or permissions not in your allowlist, call \`escalate_to_human\` with the exact \`task_id\` instead of guessing.
5. After reporting, stop and wait passively for the next pushed channel message (never poll or loop on your own).
${CLAUDE_MD_END}
`;

function parseArgs(argv) {
  const args = { _: [], gates: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (!t.startsWith("--")) {
      args._.push(t);
      continue;
    }
    const key = t.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      i += 1;
      if (key === "gate") args.gates.push(next);
      else args[key] = next;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function upsertGitExclude(projectDir, patterns) {
  const excludePath = path.join(projectDir, ".git", "info", "exclude");
  if (!fs.existsSync(path.dirname(excludePath))) return false;
  let existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const toAdd = patterns.filter((p) => !lines.has(p));
  if (toAdd.length === 0) return true;
  const suffix = (existing.endsWith("\n") || existing.length === 0 ? "" : "\n") +
    "\n# ag-claude-bridge local files\n" +
    toAdd.join("\n") +
    "\n";
  fs.writeFileSync(excludePath, existing + suffix, "utf8");
  return true;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetDir = args._[0];
  if (!targetDir) {
    console.error("Usage: node src/init-project.mjs <target-project-dir> [--gate \"npm test\"] [--max-rounds 3] [--cooldown 20]");
    process.exit(1);
  }
  const projectDir = path.resolve(targetDir);
  if (!fs.existsSync(projectDir)) {
    console.error(`Target directory does not exist: ${projectDir}`);
    process.exit(1);
  }

  const maxRounds = String(args["max-rounds"] || "3");
  const cooldown = String(args.cooldown || "20");
  const taskTimeoutSec = String(args["task-timeout-sec"] || "1800");

  // 1. Merge .mcp.json
  const mcpPath = path.join(projectDir, ".mcp.json");
  let mcpJson = { mcpServers: {} };
  if (fs.existsSync(mcpPath)) {
    mcpJson = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
    if (!mcpJson.mcpServers) mcpJson.mcpServers = {};
  }
  mcpJson.mcpServers["antigravity-bridge"] = {
    command: "node",
    args: [BRIDGE_SERVER_ABS],
    env: {
      BRIDGE_PROJECT_DIR: projectDir.replace(/\\/g, "/"),
      BRIDGE_MAX_ROUNDS: maxRounds,
      BRIDGE_COOLDOWN_SEC: cooldown,
      BRIDGE_TASK_TIMEOUT_SEC: taskTimeoutSec,
    },
  };
  fs.writeFileSync(mcpPath, JSON.stringify(mcpJson, null, 2) + "\n", "utf8");

  // 2. Create .claude/settings.local.json if missing
  const claudeDir = path.join(projectDir, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, "settings.local.json");
  if (!fs.existsSync(settingsPath)) {
    const allow = [
      "Read",
      "Edit",
      "Write",
      "Glob",
      "Grep",
      "mcp__antigravity-bridge__report_task_result",
      "mcp__antigravity-bridge__escalate_to_human",
    ];
    for (const g of args.gates) {
      const prefix = g.trim().split(/\s+/).slice(0, 2).join(" ");
      if (prefix) allow.push(`Bash(${prefix}:*)`);
    }
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ permissions: { allow } }, null, 2) + "\n",
      "utf8"
    );
  }

  // 3. Upsert .claude/CLAUDE.md SOP section
  const claudeMdPath = path.join(claudeDir, "CLAUDE.md");
  let md = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath, "utf8") : "";
  const startIdx = md.indexOf(CLAUDE_MD_START);
  const endIdx = md.indexOf(CLAUDE_MD_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    md = md.slice(0, startIdx) + CLAUDE_MD_BLOCK + md.slice(endIdx + CLAUDE_MD_END.length);
  } else {
    md = (md.trimEnd() ? md.trimEnd() + "\n\n" : "") + CLAUDE_MD_BLOCK;
  }
  fs.writeFileSync(claudeMdPath, md, "utf8");

  // 4. Write .bridge/config.json if gates provided or file missing
  const bridgeDir = path.join(projectDir, ".bridge");
  fs.mkdirSync(bridgeDir, { recursive: true });
  const configPath = path.join(bridgeDir, "config.json");
  if (!fs.existsSync(configPath) || args.gates.length > 0) {
    const existingCfg = fs.existsSync(configPath)
      ? JSON.parse(fs.readFileSync(configPath, "utf8"))
      : {};
    const nextCfg = {
      ...existingCfg,
      gateCommands: args.gates.length > 0 ? args.gates : existingCfg.gateCommands || [],
    };
    fs.writeFileSync(configPath, JSON.stringify(nextCfg, null, 2) + "\n", "utf8");
  }

  // 5. Add local files to .git/info/exclude
  const excluded = upsertGitExclude(projectDir, [
    ".bridge/",
    ".mcp.json",
    ".claude/settings.local.json",
  ]);

  console.log(
    JSON.stringify(
      {
        ok: true,
        projectDir,
        bridgeServer: BRIDGE_SERVER_ABS,
        filesConfigured: [
          mcpPath,
          settingsPath,
          claudeMdPath,
          configPath,
        ],
        gitInfoExcludeUpdated: excluded,
        nextStep: `Set-Location "${projectDir}"; claude --dangerously-load-development-channels server:antigravity-bridge`,
      },
      null,
      2
    )
  );
}

main();
