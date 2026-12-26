import { AppServerClient } from "./app-server-client.js";
import {
  executableVersion,
  resolveExecutable,
  scheduledExecutable,
} from "../platform/executables.js";

export type LiveCodex = Readonly<{
  executable: string;
  target: string;
  version: string;
  client: AppServerClient;
}>;

export async function connectLiveCodex(): Promise<LiveCodex> {
  const executable = await resolveExecutable("codex");
  const target = await scheduledExecutable(executable);
  const version = await executableVersion(target);
  const client = await AppServerClient.connect({
    executable: target,
    arguments: ["app-server", "--stdio"],
    environment: process.env,
  });
  return { executable, target, version, client };
}
