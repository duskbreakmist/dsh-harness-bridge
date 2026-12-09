# Changelog

## 0.3.1

- First public release of separate child workspaces. Each run or create allocates a fresh directory instead of sharing the parent's files.
- Add paginated per-turn tool timing and status metadata, plus /bridge-update for clean linked Git installations.
- The initial 0.3.0 build was used for local desktop testing only.

## 0.2.0

- Add opt-in parent sessions and a scoped bridge_child tool for one-level delegation, follow-up, status, results and cancellation.
- Add CLI result lookup bound to the accepted request and its completed turn. Include a packaged agent guide.

## 0.1.2

- Distinguish pnpm internal package links from direct source checkout links when upgrading.

## 0.1.1

- Resolve the real test temporary directory on Windows runners without relaxing the runtime path checks.
- Add an update path that preserves a linked local installation.

## 0.1.0

- First standalone release of the DSH Desktop Host bridge and local Node.js client.
- Create, send, inspect and cancel sessions in a dedicated workspace using the native DSH services.
- Reject unowned sessions, unexpected request fields and changed directories. Keep a claim marker to prevent automatic replay.
- Publish versioned packages and SHA-256 checksums on GitHub Releases.
