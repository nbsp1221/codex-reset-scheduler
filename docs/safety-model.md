# Safety model

## Authorization

One plan authorizes one exact currently detailed reset credit. `arm --all`
creates several such plans; it does not create a count-based or future-credit
authorization.

Interactive arming keeps the reviewed exact credit IDs in memory until
confirmation. It then reconnects and checks the account, Codex executable and
version, credit details, and remaining scheduler time before writing state. New
credits are excluded; changed or missing approved credits require a new review.
This applies to `--all`, an explicit selector, and the default earliest expiry
selection. A separate `--dry-run` invocation does not grant approval to a later
command; `--yes` authorizes the selection visible to that invocation.

## State machine

```text
armed -> attempting -> settling -> succeeded
   |         |             |
   |         |             +-- wait for authoritative target retirement
   |         +-- ambiguous failure: remain attempting with same UUID
   |         +-- nothingToReset: armed, next attempt gets new UUID
   +-- expired / unavailable / disarmed / paused
```

`paused` means an operator must inspect a fail-closed condition such as an
account, runtime, target, or protocol mismatch. Pausing does not resolve a
persisted attempt. A paused plan with an attempt cannot be disarmed unless its
reason records the confirmed `noCredit` contradiction. The state format does not
distinguish whether older paused plans came from `attempting` or `settling`, so
these records are retained conservatively; restoring a safety gate does not
automatically resume a paused plan. There is currently no supported recovery
command for these paused attempts. Do not delete or edit their state to re-arm.

An exact credit ID with any retained attempt cannot be armed in another plan,
even after cancellation, success, expiry, or an unavailable result. This also
protects attempts already disarmed by older versions. Resolved `settling` and
terminal plans can still be disarmed and cleaned up, but cancellation never
authorizes a new UUID for that credit. Only a confirmed `nothingToReset` clears
the attempt, permitting a subsequent logical attempt or cancellation/re-arming.

## Outcome handling

| Outcome             | Handling                                                         |
| ------------------- | ---------------------------------------------------------------- |
| `reset`             | settle, then confirm target retirement with a fresh snapshot     |
| `alreadyRedeemed`   | idempotent success, then the same reconciliation                 |
| `nothingToReset`    | target remains armed; the next logical attempt uses a fresh UUID |
| `noCredit`          | reconcile; a contradictory visible target pauses the plan        |
| timeout, EOF, crash | retain `attempting` and the same UUID                            |
| unknown outcome     | fail as ambiguous; do not select another credit                  |

## Failure evidence

New workers write plan-scoped events to `events.jsonl.v2` so earlier readers can
keep using their original log format. `logs` reads both streams and their
rotated backups. Ambiguous historical rows appear under `unattributed` when the
same credit has multiple plans. `skipped` counts malformed lines.

The worker saves the response transition before logging `consume-result` and
performing the follow-up read. A `reset` or `alreadyRedeemed` response therefore
records `settling` first. A subsequent `settled` event records authoritative
retirement. A missing log entry alone cannot establish whether delivery took
place. The persisted attempt remains authoritative even if logging fails.

## Detail truncation

The backend may report an `availableCount` larger than the returned detail list.
codex-reset-scheduler never arms a count-only credit. If an already armed target
is absent from an incomplete snapshot, the worker waits rather than inferring
retirement.

## Time

UTC epoch seconds in the private plan are authoritative. Native scheduler events
are only delivery attempts. The worker refuses to consume before `notBefore` or
at and after expiry.

An idle `armed` plan expires when its UTC deadline is reached, independently of
native timer delivery. Read-only state snapshots apply this domain transition
without writing files; a writer persists it under the ordinary state lock. A
retained attempt is never cleared or classified by this transition. After its
deadline, an `attempting` worker returns without another consume or an inference
from a now-missing credit; `settling` continues its existing confirmed-outcome
reconciliation. No extra timer or background process is required.
