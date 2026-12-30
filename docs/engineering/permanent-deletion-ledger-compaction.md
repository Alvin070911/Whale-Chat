# Permanent deletion ledger: safe compaction design

## Current invariants

The host keeps two related records:

- `deleted_messages`: delivery tombstones. A row remains until every currently paired device has acknowledged it.
- `deleted_message_ids`: idempotency guard. It prevents a delayed/retried message with an already-deleted ID from being inserted again, even after delivery tombstones have been acknowledged and collected.

A TTL or age-based cleanup of `deleted_message_ids` is unsafe. An offline device can reconnect after an arbitrary period and replay a message whose tombstone has long since been delivered to other devices. The host must still reject that ID.

## Safe compaction cannot be inferred from time

A deleted ID is safe to forget only if the system can prove that no accepted peer can ever replay it. The current protocol does not provide that proof: message IDs are opaque, peers may be offline indefinitely, and a newly paired device receives the full historical deleted-ID set.

Therefore this change deliberately does **not** delete rows from `deleted_message_ids`.

## Recommended bounded representation: generation + sequence fence

Introduce a protocol/storage migration before enabling compaction:

1. Assign every deletion a monotonically increasing host deletion sequence, independent of message sequence.
2. Persist a host ledger generation (random 128-bit identifier) and a compacted-through deletion sequence.
3. Each paired device stores the generation and the highest contiguous deletion sequence it has durably applied. ACKs must be sent only after its local SQLite deletion transaction commits.
4. A device that presents an unknown generation, a cursor older than the retained fence, or an invalid/non-contiguous cursor must receive a full resynchronization snapshot before it is allowed to send messages.
5. A compaction checkpoint is safe only up to the minimum durable cursor of **all still-authorized paired devices**. Offline devices hold the fence back; they are never silently expired by age.
6. Explicitly unpairing a device revokes its authority to reconnect under the old identity. Re-pairing creates a new device epoch and requires a full snapshot before message submission.
7. After the host has committed a snapshot/fence and all active devices have acknowledged it, the host may remove individual old IDs and retain only the compacted fence plus a bounded recent delta.

## Required protocol protections

- The host must reject ordinary message frames until a device has completed the current-generation sync barrier.
- A stale device must not be allowed to claim a newer cursor.
- Snapshot creation and fence advancement must be atomic from the host's perspective.
- Device identity reuse must not inherit the previous device's cursor unless the pairing flow proves continuity.
- Undo-delete must issue a new message sequence and must be represented after the fence so it cannot be hidden by compaction.
- Backups and database restore must preserve generation/fence consistency. Restoring a DB older than a device cursor must force a new generation and full resync.

## Rollout plan

1. Add schema and protocol fields behind a disabled feature flag.
2. Add host tests for offline devices, unpair/re-pair, stale generation, cursor forgery, DB restore, and concurrent delete/ACK.
3. Add Android persistent cursor/generation tests, including crash between local deletion and ACK.
4. Enable full-snapshot barrier while retaining the existing permanent ID ledger.
5. Collect telemetry on device cursors and compaction eligibility.
6. Enable bounded compaction only after all supported clients implement the barrier.

Until those steps ship, the current permanent ID ledger is intentionally unbounded. This trades disk growth for deletion correctness and is safer than a TTL-based cleanup.
