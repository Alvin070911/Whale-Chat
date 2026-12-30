# Permanent deletion ledger: safe compaction design

## Current invariants

The host keeps two related records:

- `deleted_messages`: delivery tombstones. A row remains until every currently paired device has acknowledged it.
- `deleted_message_ids`: idempotency guard. It prevents a delayed/retried message with an already-deleted ID from being inserted again, even after delivery tombstones have been acknowledged and collected.

A TTL or age-based cleanup of `deleted_message_ids` is unsafe. An offline device can reconnect after an arbitrary period and replay a message whose tombstone has long since been delivered to other devices. The host must still reject that ID.

## Safe compaction cannot be inferred from time

A deleted ID is safe to forget only if the system can prove that no accepted peer can ever replay it. The current protocol does not provide that proof: message IDs are opaque, peers may be offline indefinitely, and a newly paired device receives the full historical deleted-ID set.

The host now persists a deletion generation, ordered delete/restore event sequence, per-device delivered and acknowledged cursors, and a compacted-through fence. Android 0.4.0+ sends its generation/cursor on reconnect, applies generation-bound paged snapshots, stores the cursor in the same SQLite transaction as the final page, and ACKs only after commit. The host rejects mutating frames until the snapshot barrier is acknowledged. Legacy clients remain on the existing per-ID tombstone protocol.

This release deliberately does **not** delete rows from `deleted_message_ids` or advance the compaction fence.

## Recommended bounded representation: generation + sequence fence

Introduce a protocol/storage migration before enabling compaction:

1. Assign every deletion a monotonically increasing host deletion sequence, independent of message sequence.
2. Persist a host ledger generation (random 128-bit identifier) and a compacted-through deletion sequence.
3. Each paired device stores the generation and the highest contiguous deletion sequence it has durably applied. ACKs must be sent only after its local SQLite deletion transaction commits.
4. A device that presents an unknown generation, a cursor older than the retained fence, or an invalid/non-contiguous cursor must receive both a deletion snapshot and a full message-history resync before it is allowed to send messages.
5. A compaction checkpoint is safe only up to the minimum durable cursor of **all still-authorized paired devices**. Offline devices hold the fence back; they are never silently expired by age.
6. Explicitly unpairing a device revokes its authority to reconnect under the old identity. Re-pairing creates a new device epoch and requires a full snapshot before message submission.
7. After the host has committed a snapshot/fence and all active devices have acknowledged it, the host may remove individual old IDs and retain only the compacted fence plus a bounded recent delta.

## Required protocol protections

- The host must reject ordinary message frames until both barriers complete: the deletion snapshot ACK and a separate full-history completion ACK.
- The client persists a full-sync-pending marker before rebuilding history and clears it only after the host confirms the final history page. If the process dies after the deletion snapshot ACK but before the history ACK, reconnect must repeat the full history reset.
- Full-history pagination must follow each server response cursor contiguously; the host rejects skipped, negative, or invalid page cursors and does not accept a completion ACK until the final page was served.
- A stale device must not be allowed to claim a newer cursor.
- Snapshot creation and fence advancement must be atomic from the host's perspective.
- Device identity reuse must not inherit the previous device's cursor unless the pairing flow proves continuity.
- Undo-delete must issue a new message sequence and must be represented after the fence so it cannot be hidden by compaction.
- Backups and database restore must preserve generation/fence consistency. Restoring a DB older than a device cursor must force a new generation and full resync.

## Current rollout status

- [x] Host schema migration for generation, monotonic event sequence, per-device delivered/ACK cursors, and compaction candidate.
- [x] Android 0.4.0+ generation/cursor handshake and paged full-snapshot barrier.
- [x] Final Android snapshot page and local deletion mutations are committed atomically before ACK.
- [x] Host gates new message/edit/delete operations until both deletion-snapshot and full-history ACKs complete.
- [x] Android persists full-sync-pending across process/database reopen and repeats full history after an interrupted completion handshake.
- [x] Host validates contiguous history-page cursors and rejects a completion ACK after a skipped page.
- [x] New device epochs start at cursor zero; unpair removes the old epoch and its cursor.
- [x] Host regression tests cover offline reconnect, re-pair, stale generation, cursor forgery, concurrent delete/ACK/undo, and backup restore.
- [x] Android Robolectric and emulator instrumentation tests cover WAL reopen and close/reopen simulation of the commit-before-ACK crash boundary.
- [ ] OS-level force-stop/crash injection on an emulator and physical Android handset.
- [ ] Real-device process-kill testing on a physical Android handset.
- [ ] Operational telemetry and long-duration soak testing.
- [ ] Bounded deletion-ID compaction. This remains intentionally disabled.

A backup restore that presents a client cursor beyond the host's durably delivered cursor triggers a full authoritative message resync and a fresh deletion snapshot. The restored host database remains authoritative; backups cannot reconstruct mutations that were never included in the restored image.

Until every supported client has the barrier and long-offline behavior is operationally verified, the permanent ID ledger is intentionally unbounded. This trades disk growth for deletion correctness and is safer than a TTL-based cleanup.
