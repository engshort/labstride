# W04/W06 managed session recovery

The release regression runs with the bundled Node binary and loads coordinator and bridge modules from the release built by `scripts/package_local.py`. The fixture uses a real SQLite coordinator database, bridge journal and Git checkout with controlled GitHub and Codex peers.

- A blocked report survives exhausted retries and a coordinator restart. An idle session with paginated history releases both scheduling slots with its original operation claim intact. A ready report for the new completed turn allows the original run to reacquire the slots.
- A registered session missing from both native read endpoints releases both slots with its original initial-turn intent and crossed effect fence intact. Repeated reconciliation leaves the intent unresolved and sends no second turn.
- A native start acknowledgement committed in the bridge journal survives a lost bridge reply and a restart of both processes. The coordinator restores the exact acknowledgement using the original request digest. The native peer receives one initial turn.

The fixture checks the read-only RPC boundary and covers the local managed-session recovery path for LS-CORE-002, LS-CORE-005, LS-OPS-004 and LS-EXT-005. Installed-service qualification requires an independent deployment check.
