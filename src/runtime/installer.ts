import { createHash } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  readdir,
  readFile,
  realpath,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { SafetyError } from "../domain/errors.js";
import type { ManagedPaths } from "../persistence/paths.js";
import { VERSION } from "../version.js";

export type RuntimeSnapshot = Readonly<{
  version: string;
  sha256: string;
  directory: string;
  entrypoint: string;
}>;

export async function installRuntimeSnapshot(
  paths: ManagedPaths,
  sourceDirectory = defaultSourceDirectory(),
): Promise<RuntimeSnapshot> {
  const source = await realpath(sourceDirectory);
  const sha256 = await hashDirectory(source);
  const directory = join(paths.runtimeDirectory, `${VERSION}-${sha256}`);
  const entrypoint = join(directory, "cli.js");
  await mkdir(paths.runtimeDirectory, { recursive: true, mode: 0o700 });
  const existing = await lstat(directory).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  });
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink())
      throw new SafetyError(
        "Invalid runtime directory.",
        "unsafe_runtime_destination",
      );
    await verifySnapshot(directory, sha256);
  } else {
    // Arm and GC serialize publication. No worker can observe a partial tree.
    const staging = await mkdtemp(join(paths.runtimeDirectory, ".prepare-"));
    try {
      await copyTree(source, staging);
      await verifySnapshot(staging, sha256);
      await rename(staging, directory);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }
  return { version: VERSION, sha256, directory, entrypoint };
}

async function verifySnapshot(
  directory: string,
  expected: string,
): Promise<void> {
  if (!(await lstat(join(directory, "cli.js"))).isFile())
    throw new SafetyError(
      "Runtime snapshot has no CLI entrypoint.",
      "runtime_incomplete",
    );
  if ((await hashDirectory(directory)) !== expected)
    throw new SafetyError(
      "Runtime snapshot hash mismatch.",
      "runtime_hash_mismatch",
    );
}

export async function hashDirectory(directory: string): Promise<string> {
  const files = await listFiles(directory);
  const hash = createHash("sha256");
  for (const file of files) {
    const path = relative(directory, file).split("\\").join("/");
    hash.update(path);
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function defaultSourceDirectory(): string {
  const current = dirname(fileURLToPath(import.meta.url));
  return dirname(current);
}

async function listFiles(directory: string): Promise<readonly string[]> {
  const output: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.toSorted((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new SafetyError(
        "Runtime source must not contain symlinks.",
        "unsafe_runtime_source",
      );
    }
    if (entry.isDirectory()) output.push(...(await listFiles(path)));
    else if (entry.isFile()) output.push(path);
  }
  return output;
}

async function copyTree(source: string, destination: string): Promise<void> {
  for (const file of await listFiles(source)) {
    const relativePath = relative(source, file);
    const target = join(destination, relativePath);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(file, target);
  }
}
