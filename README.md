# codex-reset-scheduler

Your Codex resets. Scheduled before expiry.

Schedule automatic redemption of your existing Codex banked resets before they
expire.

A small local open-source CLI: inspect a currently visible reset, review its
schedule, approve that exact credit, and check or cancel the plan. The operating
system invokes the worker inside the final window; no resident daemon is needed.

## Quick look

Install the [npm package](#install-from-npm), then:

```sh
codex-reset-scheduler resets
codex-reset-scheduler plan --credit <selector> --before 10m
codex-reset-scheduler arm --credit <selector> --before 10m
codex-reset-scheduler status
codex-reset-scheduler disarm --plan <plan-id>
codex-reset-scheduler logs --plan <plan-id>
```

Copy the selector from `resets`, review the preview, and confirm
`ARM <selector>` when prompted. After arming, save the plan ID; use `status` to
check the schedule or result, and `disarm` to cancel it before execution. The
npm package and installed command are both **codex-reset-scheduler**.

## Safety boundary

- Only currently visible resets that you explicitly approve are scheduled.
  Future reset grants require a new explicit approval; there is no standing
  authorization for future credits.
- Immediately before redemption, the worker rechecks the account, exact credit,
  expiry and execution window, and recorded runtime. It never chooses a fallback
  credit.
- The attempt UUID is persisted before sending and reused after ambiguity. A
  complete fresh snapshot must confirm the exact target's retirement before the
  plan is marked successful.

The device must be powered on, online, and have the required user session or
systemd user manager available. Delivery before expiry is not guaranteed. macOS
real-device marker QA remains pending; see
[platform support](docs/platform-support.md).

> [!WARNING] Redeeming a banked reset is permanent. A full reset also changes
> the weekly reset date. Review that tradeoff before confirming a schedule.

codex-reset-scheduler is independent and is not affiliated with, endorsed by,
sponsored by, or supported by OpenAI.

The project was previously named Resetrail.

The command shares its original state and scheduler namespaces; existing plans
are not migrated or rescheduled. See
[name-change compatibility](docs/name-change.md).

## Release status

The package is publicly available on
[npm](https://www.npmjs.com/package/codex-reset-scheduler). Version 0.1.0 was
initially published manually. See the [installation guide](docs/installation.md)
for npm installation and upgrade precautions. Release owners can follow the
[release guide](docs/releasing.md) for version PRs, trusted-publisher setup and
tag-triggered publication. Codex `0.159.2` schema inspection and synthetic CLI
validation are recorded in
[the current validation report](docs/validation/2026-10-03-release-preparation.md).
They do not establish authenticated current-account compatibility. Linux and
Windows native marker QA are historical observations; macOS real-device marker
QA is still pending. See [platform support](docs/platform-support.md).

## Install from npm

With Node.js 22.14 or newer:

```sh
npm install --global codex-reset-scheduler
codex-reset-scheduler version
codex-reset-scheduler --help
```

Installing the CLI does not arm a plan or upgrade existing scheduled workers.
Before upgrading an existing installation, read the
[upgrade guidance](docs/installation.md#upgrading-an-existing-installation).

## Install from source

Requirements: Node.js 22.14 or newer, pnpm 10.33.4, an authenticated Codex CLI
with `codex app-server`, and detailed reset rows for your ChatGPT Codex account.
The native scheduler also needs a working systemd user manager on Linux, a
logged-in LaunchAgent session on macOS, or a logged-in Task Scheduler session on
Windows.

```sh
git clone https://github.com/nbsp1221/codex-reset-scheduler.git
cd codex-reset-scheduler
corepack enable
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js doctor
```

The examples below use the installed command. In a source checkout, replace
`codex-reset-scheduler` with `node dist/cli.js`. Building alone does not put the
command on PATH. See [installation details](docs/installation.md) for tarballs.

To try the full flow with fake data and no Codex account, see the
[synthetic CLI demo](docs/synthetic-demo.md).

## Inspect and preview

```sh
codex-reset-scheduler resets
codex-reset-scheduler plan --credit <selector> --before 10m
codex-reset-scheduler arm --credit <selector> --before 10m --dry-run
```

Copy the public selector from `resets`. Review the expiry and trigger times.
These commands do not redeem a reset. `plan` calculates times; `arm --dry-run`
renders scheduler artifacts without writing state or registering a task.

If `doctor` reports a required check failure, resolve it before arming.
Count-only reset information cannot identify a credit to schedule. A capped
detail list permits selection only from the rows actually visible.

## Confirm and check the schedule

```sh
codex-reset-scheduler arm --credit <selector> --before 10m
codex-reset-scheduler status
```

The interactive command shows a fresh preview and asks for `ARM <selector>`.
Confirmation creates a local plan and native schedule; it does not redeem the
reset immediately. Save the plan ID from the output and verify that `status`
shows `armed` with an installed, enabled scheduler. Check `issues` and
`nextTrigger` too. An idle reservation can still have a missing executable or no
future trigger. `preparedCount` counts persisted preparations, including ones
interrupted before sending.

For `arm --all`, selection and approval cover the whole batch. Once native
registration starts, successful schedules survive another registration's
failure. The CLI exits nonzero and reports `registered` and `failed` separately.
Review each plan before retrying. A failed idle registration is paused. Disarm
that plan before retrying just its credit. An audit warning alone leaves the
registration intact.

Every plan binds one current exact credit, account, expiry, and worker snapshot.
New promotional grants are not guaranteed and require separate explicit
authorization if they become visible later.

## Cancel or check the result

To cancel a reviewed plan:

```sh
codex-reset-scheduler disarm --plan <plan-id> --dry-run
codex-reset-scheduler disarm --plan <plan-id>
codex-reset-scheduler status --plan <plan-id>
```

Type `DISARM` when prompted, then verify `disarmed` in `status`. Cancellation
does not undo a redemption. An ambiguous in-flight attempt cannot be disarmed,
including after an account, runtime, or platform safety pause. A retained
attempt also prevents a new plan for the same exact credit ID. See the
[safety model](docs/safety-model.md#state-machine) for paused-attempt limits.

To check a scheduled run:

```sh
codex-reset-scheduler status --plan <plan-id>
codex-reset-scheduler logs --plan <plan-id>
```

| Status                    | Meaning                                                            |
| ------------------------- | ------------------------------------------------------------------ |
| `armed`                   | Waiting for an eligible worker invocation; no confirmed redemption |
| `attempting`              | A persisted attempt exists; its result may be ambiguous            |
| `settling`                | Waiting for an authoritative snapshot to retire the exact target   |
| `succeeded`               | A complete fresh snapshot confirmed retirement of the exact target |
| `expired` / `unavailable` | The deadline passed or the target is no longer eligible            |
| `paused`                  | A safety gate requires attention; inspect `terminalReason`         |
| `disarmed`                | The plan was cancelled                                             |

An `armed` plan with no retained attempt is reported as `expired` at its UTC
deadline, even when its last timer ran earlier. Reads do not write state or
change native schedules; the next state-writing operation persists that
transition under the state lock. Expiry never proves that a reset was consumed.
Unresolved attempts and `settling` plans retain their reconciliation state.

For a plan in `settling`, `status --plan <plan-id> --refresh` checks the
original account and reads current credit details. The command reports
`target_retired`, `target_present` or `incomplete` without changing the plan or
sending a redemption request. It cannot resolve an ambiguous `attempting` plan.

Logs record arming and worker events. Confirm cancellation with `status`; it
does not currently add a separate disarm audit event. Incomplete credit details
are never treated as proof of success.

## Safety and privacy

Banked resets are distinct from purchased usage credits. codex-reset-scheduler
does not buy usage, configure auto-reload, or change paid-credit settings.

- Exact credit/account/runtime binding; no backend-selected fallback
- UUID persisted before consume and reused after ambiguous failures
- Only confirmed `nothingToReset` starts a fresh logical attempt
- No standing authorization for future credits
- Read-after-consume reconciliation using complete credit details
- Private state and a content-addressed worker snapshot
- Sanitized logs without raw credit IDs, email addresses, or credentials
- Dry-run commands that create no state or scheduler entries

codex-reset-scheduler starts the local `codex app-server`. It does not read
`auth.json`, Keychain, Credential Manager, tokens, or cookies, and has no
telemetry. An armed scheduler uses the private worker snapshot and recorded
absolute Node and Codex paths, independently of package-manager caches. New
plans follow a supported standalone Codex `current` link within its own
installation. Other Codex executables and Node are pinned. See
[replacing a schedule](docs/installation.md#replacing-a-schedule) after an
update removes a pinned executable.

## Commands

The installed `codex-reset-scheduler` command accepts:

```text
codex-reset-scheduler doctor [--json]
codex-reset-scheduler resets [--timezone <IANA>] [--json]
codex-reset-scheduler plan [--credit <selector> | --all] [--before 10m] [--json]
codex-reset-scheduler arm [--credit <selector> | --all] [--before 10m] [--yes] [--dry-run] [--json]
codex-reset-scheduler arm --replace <plan-id> [--yes] [--dry-run] [--json]
codex-reset-scheduler status [--plan <id-or-selector>] [--refresh] [--json]
codex-reset-scheduler disarm [--plan <id> | --all] [--yes] [--dry-run] [--json]
codex-reset-scheduler logs [--plan <id-or-selector>] [--json]
codex-reset-scheduler gc [--dry-run] [--json]
codex-reset-scheduler version [--json]
```

For a reviewed non-interactive run, use `--yes` after reviewing
`arm --dry-run --json`. Interactive arming is rejected with `--json` to keep
machine output a single JSON document. `--all` selects only currently visible
eligible rows and does not authorize future grants.

Human output uses a short SHA-256 selector. Raw credit IDs exist only in private
state needed for exact consume requests. `doctor` checks read access and
scheduler availability. `gc --dry-run` previews cleanup; `gc` removes only
managed terminal scheduler artifacts and unreferenced runtime snapshots.

## Platform behavior

| Platform | Native scheduler             | Required session behavior                                                      |
| -------- | ---------------------------- | ------------------------------------------------------------------------------ |
| Linux    | systemd user service/timer   | User manager must remain available; linger is an explicit user choice          |
| macOS    | per-user launchd LaunchAgent | User must be logged in; powered-off deadlines cannot be recovered after expiry |
| Windows  | per-user Task Scheduler task | User must be logged in; no stored password or SYSTEM task                      |

The scheduler invokes several finite workers inside the final window. Early,
late, duplicate, or catch-up invocations no-op when ineligible. The worker's UTC
`notBefore` and expiry are authoritative. No resident daemon does not mean there
are no repeated invocations or account reads.

See [platform support](docs/platform-support.md),
[the safety model](docs/safety-model.md), and
[protocol compatibility](docs/protocol-compatibility.md).

## Development

```sh
pnpm check
```

Tests use synthetic app-server data and isolated state. Tests and CI must never
point the consume path at a real Codex installation or account. The
[release preparation record](docs/validation/2026-10-03-release-preparation.md)
distinguishes direct checks, historical evidence, and checks not performed.

## Acknowledgements

The design research reviewed these independent projects without copying code:

- [codex-auto-reset](https://github.com/RobertTLange/codex-auto-reset)
- [CodexResets](https://github.com/maximpri/CodexResets)
- [codex-quota-keeper](https://github.com/jimyag/codex-quota-keeper)
- [codex-limit-auto-reset](https://github.com/fa0311/codex-limit-auto-reset)
- [codex-reset](https://github.com/hcsolakoglu/codex-reset)

The protocol source of truth is the
[official Codex app-server documentation](https://developers.openai.com/codex/app-server).

## License

[MIT](LICENSE)
