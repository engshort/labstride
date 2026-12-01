# W04/W06 managed merge recovery

The packaged regression runs with the bundled Node binary and imports the coordinator, REST client and store from the release built by `scripts/package_local.py`. The fixture uses a real Git checkout and SQLite database with controlled GitHub and Codex peers.

The coordinator reopens a persisted run whose observation retries are exhausted and whose unattended limit has elapsed. A divergent base, an active Codex session and an unloaded session with a nonterminal turn each retain the reservation. When the expected PR and base ancestry agree and the unloaded paginated session reports a stable terminal turn, the coordinator records one terminal receipt and releases both the run reservation and development claim. A failed progress update leaves the completed receipt recoverable across the next poll. The fixture checks that the observation uses only GitHub and Codex reads and that the ordinary REST path validation remains in force.

This covers the local managed issue-to-review recovery path under LS-GH-006 and LS-OPS-004. Broader live CI, automatic merge and release qualification retain their separate acceptance gates.
