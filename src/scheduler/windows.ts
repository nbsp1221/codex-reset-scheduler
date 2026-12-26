import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResetPlan } from "../domain/types.js";
import type { CommandRunner } from "../platform/command-runner.js";
import type {
  ExecSpec,
  SchedulerAdapter,
  SchedulerInspection,
  SchedulerPreview,
} from "./types.js";
import { windowsQuoteArgument, xmlEscape } from "./escaping.js";
import { atomicWriteBytes } from "./write.js";

export class WindowsScheduler implements SchedulerAdapter {
  readonly #run: CommandRunner;
  readonly #userId: string;

  constructor(run: CommandRunner, userId: string) {
    this.#run = run;
    this.#userId = userId;
  }

  preview(plan: ResetPlan, action: ExecSpec): SchedulerPreview {
    const name = taskName(plan.planId);
    const path = join(tmpdir(), `resetrail-${plan.planId}.xml`);
    return {
      platform: "task-scheduler",
      artifactId: name,
      files: [{ path, content: renderTask(name, plan, action, this.#userId) }],
      registration: {
        executable: "schtasks.exe",
        arguments: ["/Create", "/XML", path, "/TN", name, "/F"],
      },
    };
  }

  async install(plan: ResetPlan, action: ExecSpec): Promise<void> {
    const preview = this.preview(plan, action);
    const file = preview.files[0];
    if (file === undefined) throw new Error("Task Scheduler preview is empty");
    await this.#ensureFolder();
    await mkdir(tmpdir(), { recursive: true });
    await atomicWriteBytes(
      file.path,
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(file.content, "utf16le"),
      ]),
      0o600,
    );
    try {
      await this.#run(
        preview.registration.executable,
        preview.registration.arguments,
      );
      const inspection = await this.inspect(plan);
      if (!inspection.installed || (!inspection.unknown && !inspection.enabled))
        throw new Error("Task Scheduler read-back failed");
    } finally {
      await rm(file.path, { force: true });
    }
  }

  async inspect(plan: ResetPlan): Promise<SchedulerInspection> {
    const name = taskName(plan.planId);
    const result = await this.#run(
      "schtasks.exe",
      ["/Query", "/TN", name, "/XML"],
      {
        allowFailure: true,
      },
    );
    const xml = result.stdout.replaceAll("\0", "");
    const node = /<Command>([^<]+)<\/Command>/u
      .exec(xml)?.[1]
      ?.replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">");
    const settings = /<Settings>([\s\S]*?)<\/Settings>/u.exec(xml)?.[1];
    return {
      node,
      unknown:
        result.exitCode !== 0
          ? !/cannot find the file specified/iu.test(result.stderr)
          : !settings,
      installed: result.exitCode === 0,
      enabled:
        result.exitCode === 0 &&
        settings !== undefined &&
        !settings.includes("<Enabled>false</Enabled>"),
      detail:
        result.exitCode === 0
          ? "registered current-user task"
          : "current-user task not registered",
    };
  }

  async remove(plan: ResetPlan): Promise<void> {
    const removal = await this.#run(
      "schtasks.exe",
      ["/Delete", "/TN", taskName(plan.planId), "/F"],
      {
        allowFailure: true,
      },
    );
    if (removal.exitCode !== 0) {
      const inspection = await this.inspect(plan);
      if (inspection.installed || inspection.unknown)
        throw new Error("Task removal unverified");
    }
    await this.#removeFolderIfEmpty();
  }

  async #ensureFolder(): Promise<void> {
    await this.#run("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop';$s=New-Object -ComObject 'Schedule.Service';$s.Connect();$r=$s.GetFolder('\\');try{$null=$r.GetFolder('Resetrail')}catch{$null=$r.CreateFolder('Resetrail')}",
    ]);
  }

  async #removeFolderIfEmpty(): Promise<void> {
    await this.#run(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop';$s=New-Object -ComObject 'Schedule.Service';$s.Connect();$r=$s.GetFolder('\\');$r.DeleteFolder('Resetrail',0)",
      ],
      { allowFailure: true },
    );
  }
}

function taskName(planId: string): string {
  return `\\Resetrail\\${planId.replaceAll(/[^a-zA-Z0-9_-]/gu, "")}`;
}

function renderTask(
  name: string,
  plan: ResetPlan,
  action: ExecSpec,
  userId: string,
): string {
  const end = new Date(plan.expiresAt * 1_000).toISOString();
  const triggers = plan.scheduler.triggerTimesUtc
    .map(
      (start, index) => `    <TimeTrigger id="resetrail-${index}">
      <StartBoundary>${xmlEscape(start)}</StartBoundary>
      <EndBoundary>${xmlEscape(end)}</EndBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>`,
    )
    .join("\n");
  const arguments_ = action.arguments.map(windowsQuoteArgument).join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>codex-reset-scheduler exact reset ${xmlEscape(plan.creditSelector)}</Description>
    <URI>${xmlEscape(name)}</URI>
  </RegistrationInfo>
  <Triggers>
${triggers}
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT45S</ExecutionTimeLimit>
    <DeleteExpiredTaskAfter>PT1M</DeleteExpiredTaskAfter>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(action.command)}</Command>
      <Arguments>${xmlEscape(arguments_)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}
