# Installation

The public npm package and installed executable are both named
`codex-reset-scheduler`. Version 0.1.0 was the first public release.

The project was previously named Resetrail.

The current repository and default checkout directory are
`nbsp1221/codex-reset-scheduler` and `codex-reset-scheduler`. Existing private
state and schedules keep their original names; see
[compatibility notes](name-change.md).

## From npm

Use Node.js 22.14 or newer; pnpm is not needed for npm installation:

```sh
npm install --global codex-reset-scheduler
codex-reset-scheduler version
codex-reset-scheduler --help
```

Use `codex-reset-scheduler` both for package-manager operations and to run the
installed CLI.

An approved version-tag push starts the OIDC publishing workflow and GitHub
Release creation. See the [release guide](releasing.md). Registry processing may
delay public availability after the publishing command succeeds.

## From source

Use Node.js 22.14 or newer and pnpm 10.33.4:

```sh
git clone https://github.com/nbsp1221/codex-reset-scheduler.git
cd codex-reset-scheduler
corepack enable
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js version
node dist/cli.js doctor
```

Continue with `node dist/cli.js` for the
[inspect, schedule, cancel, and result-check flow](../README.md#inspect-and-preview).
Building a checkout does not put `codex-reset-scheduler` on PATH.

## From a locally built tarball

A maintainer builds and validates the tarball with pnpm:

```sh
pnpm check
pnpm pack
```

The resulting `codex-reset-scheduler-0.1.1.tgz` can be installed by a consumer
with Node.js 22.14+ and npm. The package has no production dependencies and
installation does not require pnpm. This example uses a separate prefix rather
than changing an existing global installation:

```sh
npm install --global --prefix ./codex-reset-scheduler-local --ignore-scripts ./codex-reset-scheduler-0.1.1.tgz
```

On Linux/macOS, check the installed command:

```sh
./codex-reset-scheduler-local/bin/codex-reset-scheduler version
./codex-reset-scheduler-local/bin/codex-reset-scheduler --help
./codex-reset-scheduler-local/bin/codex-reset-scheduler doctor
```

On Windows PowerShell, npm places the command directly in the prefix:

```powershell
.\codex-reset-scheduler-local\codex-reset-scheduler.cmd version
.\codex-reset-scheduler-local\codex-reset-scheduler.cmd --help
.\codex-reset-scheduler-local\codex-reset-scheduler.cmd doctor
```

Use that same executable path for subsequent `resets`, `plan`, `arm`, `status`,
`disarm`, and `logs` commands. Linux prefix installation was directly tested;
these Windows command locations describe npm's layout, not a new Windows QA run.

`version`, `--help`, and `status` with no existing state do not require an
authenticated Codex account. `doctor`, `resets`, `plan`, and `arm --dry-run` use
read-only account access through the locally authenticated app-server. Arming a
real plan needs explicit confirmation and can cause irreversible redemption
later.

## Upgrading an existing installation

Before using a new build with existing schedules, follow the
[state lock migration and recovery guide](state-lock.md). Existing schedules
keep their immutable previous runtimes; installing the CLI alone does not
upgrade them.

### Replacing a schedule

On an installation using the current lock protocol, use `status` after a Codex
or Node upgrade. Check the plan's `binding`, `issues` and `latestFailure`. A
missing executable in an old plan can coexist with a healthy shell. An unknown
scheduler or Node status means the CLI could not verify it. `doctor` includes
affected active plans in its report.

For an idle `armed` plan without an attempt, review and approve the replacement
using the exact plan ID from `status`.

```sh
codex-reset-scheduler arm --replace <plan-id> --dry-run
codex-reset-scheduler arm --replace <plan-id>
codex-reset-scheduler status
```

Replacement preserves the account, Codex home, credit, grant time, expiry and
activation window. It uses a new plan ID and the current worker, Node and Codex.
It cannot be combined with `--before`, `--credit` or `--all`. It requires
complete credit details. During installation the new plan remains paused. The
switch rechecks both plans under the state lock and changes them together. If
the old plan starts an attempt or is cancelled, the switch is refused. Check
both IDs after an interruption. A leftover `replacement_pending` plan can be
disarmed by ID after confirming the installer has stopped. Run `gc` to retry
cleanup of a replaced plan if its scheduler removal failed.

Supported standalone entries end in `standalone/current/bin/codex` (or
`codex.exe`) and must resolve to the corresponding binary beneath the same
`standalone/releases/<release>`. A broken or redirected entry stops the worker.
It never searches the scheduler's PATH for a substitute. Other layouts retain
the resolved executable path. Keep the recorded Node executable installed until
the plan completes or is explicitly replaced.

## Runtime and device requirements

codex-reset-scheduler needs a current Codex CLI and detailed banked reset rows
for a ChatGPT Codex account. The scheduler needs a working systemd user manager
on Linux or a logged-in session on macOS/Windows. Keep the device powered on and
connected to the network during the plan window.

The worker uses a private snapshot and recorded absolute Node and Codex paths.
Review `doctor` before arming and `status` afterward. Codex updates are
experimental-protocol changes; see
[compatibility evidence](protocol-compatibility.md) and
[platform validation limits](platform-support.md).
