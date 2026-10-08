---
status: accepted
---

# A Decision Message is consumed once per Mission Store

ADR 0022 makes Decision Authority single-use, but ADR 0097 left consumption scoped to one Mission: the Kernel rejected only a message ID already present in the same Ledger. Three admission constraints already prevent one message from answering two Missions: Mission Authority is scoped to the calling Session's repository, a repository has at most one non-terminal Mission, and an answer must arrive in the Inbox strictly after the current Frontier. This slice is therefore defence in depth rather than the fix for a reachable bypass. It must be in place before Principal Resolution (ADR 0050) or Session binding lets one Session reach more than one blocked Mission.

The Mission Store records each consumed Decision Message in the same transaction as the Ledger update that consumes it. The key is the Harness message ID alone. Harness gives user messages random UUIDs, so the same ID in another Session can only be copied history, and it is refused. The record binds the Mission, Session, message digest, Frontier Digest, the Mission revision the answer was bound to, and the resolution time. Records are append-only.

The Kernel declares the consumption explicitly. A Store `update` callback may return `{ snapshot, consumes }` instead of a snapshot; only `decide` does. After the revision check and the callback, the Store verifies that `consumes` names the updated Mission and its expected revision, inserts the record, and then writes the Mission. Any failure rolls back both. A message ID that already has a record returns `decision_message_consumed` with the target Mission's unchanged snapshot. The Kernel reports it as `decision_authority_denied` with "Decision Message was already used", and never names or reveals another Mission. The in-Ledger check remains the first rejection for reuse within one Mission. The in-memory Store keeps the same semantics.

SQLite schema 3 adds a STRICT `decision_messages` table keyed by `message_id`, with a foreign key to `missions`. Opening a schema 1 or 2 Store backs it up once. Then, in one transaction, it applies the existing schema 1 rewrite where needed, creates the table, and backfills it from every Ledger with the derivation the doctor uses. Two kinds of conflict count as corruption: a message ID resolved by two Missions, and resolutions of one message that disagree on Session, digest, Frontier, or revision. On corruption the migration rolls back, keeps the backup, and leaves the schema version unchanged, so the plugin stays in Safe Mode (ADR 0042). Nothing is repaired or attributed by guess. Schema validation compares an older Store with the schema of its own version. The upgrade is one-way: 0.2.2 refuses a schema 3 Store, and only the backup restores the earlier format.

The read-only doctor reads the table and compares it in both directions with the records derived from every Ledger. Three cases are integrity issues and make the doctor exit with 1:

- `decision_message_consumption_missing`: a resolution has no record.
- `decision_message_consumption_mismatch`: a record's Mission or bindings disagree with the Ledger.
- `orphan_decision_message_consumption`: no resolution in the record's Mission explains the record.

The doctor also reports how many messages were consumed. The comparison catches any future write path that records resolutions without declaring their consumption.

Still not implemented: the host Principal Resolver and Mission Access Policy (ADR 0050), and a host-owned record of which Mission and Frontier were presented to which human. Session-derived provenance is not verified multi-user identity.
