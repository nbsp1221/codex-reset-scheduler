import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  writeFile,
  readFile,
  symlink,
  rename,
  access,
} from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { appendFileSync, existsSync } from "node:fs";

// Serialized into independent executables under a temporary standalone root.
function fake(release, marker) {
  if (process.argv[2] === "--version") {
    console.log("synthetic-" + release);
    return;
  }
  assert.deepEqual(process.argv.slice(2), ["app-server", "--stdio"]);
  const credit = {
    id: "synthetic-upgrade",
    status: "available",
    resetType: "codexRateLimits",
    grantedAt: 1,
    expiresAt: Number(process.env.EXPIRY),
  };
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    let result;
    switch (method) {
      case "initialize":
        result = {};
        break;
      case "account/read":
        result = {
          account: {
            type: "chatgpt",
            email: "qa@example.invalid",
            planType: "pro",
          },
        };
        break;
      case "account/rateLimits/read": {
        // Let one read fail after the server has already committed the reset.
        if (existsSync(marker) && !existsSync(marker + ".read")) {
          appendFileSync(marker + ".read", "1");
          process.exit(1);
        }
        const credits = existsSync(marker) ? [] : [credit];
        result = {
          rateLimits: { primary: null, secondary: null },
          rateLimitResetCredits: { credits, availableCount: credits.length },
        };
        break;
      }
      case "account/rateLimitResetCredit/consume":
        assert.equal(params.creditId, credit.id);
        appendFileSync(marker, release);
        result = { outcome: "reset" };
        break;
      default:
        throw new Error("unexpected method");
    }
    console.log(JSON.stringify({ id, result }));
  });
}

export async function smokeUpgrade(root, environment) {
  const bin = join(root, "bin");
  const standalone = join(root, "standalone");
  const current = join(standalone, "current");
  const marker = join(root, "sent");
  await mkdir(bin);
  await mkdir(environment.CODEX_HOME);
  const executable = async (file, body) =>
    writeFile(file, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  await symlink(join(current, "bin", "codex"), join(bin, "codex"));
  await executable(join(bin, "systemd-analyze"), "");
  await executable(
    join(bin, "systemctl"),
    `console.log("LoadState=loaded\\nUnitFileState=enabled\\nActiveState=active\\nExecStart={ path="+process.execPath+" ; }")`,
  );
  async function select(release) {
    const directory = join(standalone, "releases", release);
    await mkdir(join(directory, "bin"), { recursive: true });
    await executable(
      join(directory, "bin", "codex"),
      `
     const assert=require("node:assert/strict");
     const {appendFileSync,existsSync}=require("node:fs");
     const {createInterface}=require("node:readline");
     (${fake.toString()})(${JSON.stringify(release)},${JSON.stringify(marker)});`,
    );
    await symlink(directory, join(standalone, "next"));
    await rename(join(standalone, "next"), current);
  }
  const env = {
    ...environment,
    PATH: bin,
    EXPIRY: String(Math.floor(Date.now() / 1000) + 300),
  };
  function run(command, args, ok = true) {
    const result = spawnSync(command, args, {
      cwd: root,
      env,
      timeout: 10000,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, ok ? 0 : 1, result.stderr);
    return result.stdout;
  }
  const cli = (...args) =>
    JSON.parse(
      run(process.execPath, [
        join(root, "node_modules", "codex-reset-scheduler", "dist", "cli.js"),
        ...args,
        "--json",
      ]),
    ).data;
  await select("A");
  const [plan] = cli("arm", "--yes").plans;
  assert.equal(plan.binding, "standalone");
  const unit = await readFile(
    join(
      env.XDG_CONFIG_HOME,
      "systemd",
      "user",
      `resetrail-${plan.planId}.service`,
    ),
    "utf8",
  );
  const line = unit.split("\n").find((line) => line.startsWith("ExecStart=:"));
  const [node, ...args] = Array.from(line.matchAll(/"([^"]+)"/gu), (m) => m[1]);
  assert.equal(node, process.execPath);
  assert.deepEqual(args.slice(1), ["__worker", "--plan", plan.planId]);
  await rename(join(standalone, "releases", "A"), join(root, "retired"));
  for (let i = 0; i < 5; i++) run(node, args, false);
  const [broken] = cli("status", "--plan", plan.planId).plans;
  assert.ok(broken.issues.includes("codex_missing"));
  assert.equal(broken.latestFailure.reason, "codex_missing");
  assert.equal(
    cli("logs", "--plan", plan.planId).events.filter(
      (e) => e.event === "worker-failed",
    ).length,
    5,
  );
  await symlink(join(root, "retired"), join(standalone, "next"));
  await rename(join(standalone, "next"), current);
  run(node, args, false);
  await assert.rejects(access(marker), { code: "ENOENT" });
  await select("B");
  await select("C");
  run(node, args, false);
  const state = join(env.XDG_STATE_HOME, "resetrail", "state.json");
  const before = await readFile(state, "utf8");
  const [checked] = cli("status", "--plan", plan.planId, "--refresh").plans;
  assert.equal(checked.status, "settling");
  assert.equal(checked.confirmation, "target_retired");
  assert.equal(checked.latestFailure.reason, "followup_failed");
  assert.equal(await readFile(state, "utf8"), before);
  run(node, args);
  run(node, args);
  assert.equal(await readFile(marker, "utf8"), "C");
  assert.equal(
    cli("status", "--plan", plan.planId).plans[0].status,
    "succeeded",
  );
  console.log("Standalone upgrade and missing-path recovery passed");
}
