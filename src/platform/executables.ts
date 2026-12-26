import { constants } from "node:fs";
import { access, readlink, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { runCommand } from "./command-runner.js";

import { SafetyError } from "../domain/errors.js";

export async function resolveExecutable(name: string): Promise<string> {
  if (name.includes("/") || name.includes("\\"))
    return validateExecutable(name);
  const path = process.env.PATH ?? "";
  const extensions =
    process.platform === "win32" ? executableExtensions() : [""];
  for (const directory of path.split(delimiter)) {
    if (directory.length === 0) continue;
    for (const extension of extensions) {
      const candidate = join(directory, `${name}${extension}`);
      let target: string;
      try {
        target = await validateExecutable(candidate);
      } catch {
        continue;
      }
      if (name !== "codex") return target;
      const link = await readlink(candidate).catch(() => null);
      const entry = resolve(dirname(candidate), link ?? basename(candidate));
      if (!isStandaloneEntry(entry)) return target;
      await scheduledExecutable(entry);
      return entry;
    }
  }
  throw new SafetyError(
    `${name} was not found on PATH.`,
    "executable_not_found",
  );
}

async function validateExecutable(path: string): Promise<string> {
  await access(
    path,
    process.platform === "win32" ? constants.F_OK : constants.X_OK,
  );
  if (!(await stat(path)).isFile())
    throw new SafetyError(
      "Expected an executable file.",
      "executable_not_found",
    );
  return realpath(path);
}

export function isStandaloneEntry(path: string): boolean {
  return /[/\\]standalone[/\\]current[/\\]bin[/\\]codex(?:\.exe)?$/u.test(path);
}

export async function scheduledExecutable(entry: string): Promise<string> {
  const target = await validateExecutable(entry);
  if (!isStandaloneEntry(entry)) {
    if (target === entry) return target;
  } else {
    const root = resolve(entry, "../../..");
    const release = dirname(dirname(target));
    if (
      dirname(release) === join(root, "releases") &&
      target === join(release, "bin", basename(entry))
    )
      return target;
  }
  throw new SafetyError(
    "Scheduled executable changed installation.",
    "installation_changed",
  );
}

function executableExtensions(): readonly string[] {
  const pathExt = process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM";
  return [
    "",
    ...pathExt
      .split(";")
      .map((extension) => extension.toLocaleLowerCase("en-US")),
  ];
}

export async function executableVersion(executable: string): Promise<string> {
  const result = await runCommand(executable, ["--version"], {
    timeoutMilliseconds: 10_000,
    allowFailure: true,
  });
  if (result.exitCode !== 0) {
    throw new SafetyError(
      "Executable version check failed.",
      "version_check_failed",
    );
  }
  return result.stdout.slice(-1_000).trim();
}
