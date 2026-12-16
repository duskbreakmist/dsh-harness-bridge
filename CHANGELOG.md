# Changelog

## 0.8.2

- Rewrite the README overview and package description to clearly present core capabilities at a glance: creating, modifying, and reading DSH conversations and workspaces from inside DSH or any external program (CLI, scripts, stdio MCP).

## 0.8.1

- Declare `engines.dsh` as `>=0.2.1-rc.2` so DSH 0.3.0-rc.2 and future DSH releases can install and upgrade without blocking on exact host version pins.
- Update the Windows installer, updater, and `/bridge-update` compatibility checks to evaluate SemVer ranges instead of exact string lists.

## 0.8.0

- Add request-scoped background dispatch and completion notifications between ordinary sessions on the same Host. Pending notifications can be listed or dismissed by their originating conversation and are restored after Host restart.
- Report missing or unusable Linux experiment configuration at startup and in the Web UI. Document Web installation, agent-assisted Host configuration, and ordinary-session wake-ups.
- Preserve Windows Desktop, CLI, MCP, and the existing parent-child delegation entry points.

## 0.7.1

- Support DSH Web 0.2.1-rc.2, including session state, pending messages, and waits on hosts that predate `session/state`.
- Keep support for DSH 0.2.2-rc.5 and accept both tested host versions in the desktop installer and updater.

## 0.7.0

- Create ordinary Desktop sessions from the CLI or queue in a registered workspace or fresh trial directory, with an optional session-local model and reasoning effort.
- Give the local CLI and Desktop tools the same access to existing ordinary sessions by ID, including sends, history, model changes and renaming.
- Add a local stdio MCP entry point backed by the existing Desktop file queue. MCP, CLI and Desktop tools share workspace and session discovery, request-specific waiting, pending-message editing, forking, archiving and pinning.

## 0.6.1

- Fix reinstallation when the Desktop profile patch contains a blank line before the plugin settings.

## 0.6.0

- Control ordinary DSH conversations by session ID and read history directly. Includes queued sends, continuation, current-turn cancellation, text and tool timings.
- Select a model and reasoning effort before a child session's first prompt. Change an existing session's effort without saving a new deployment default.
- Allow ordinary sessions to inspect or change their own model selection, or target an existing session by ID.
- Reload linked desktop development code through DSH profile HMR.

## 0.5.0 (local preview)

- Add event-driven background run/send, persisted at-most-once parent notifications and dismiss.
- Includes the 0.4.0 local preview changes. The desktop wake-up flow still needs live validation.

## 0.4.0 (local preview)

- Opt in to natural-language delegation in a configured desktop workspace with allowWorkspaceParents. Add the bridge-delegate skill.
- Open a new chat in an existing registered trial workspace with existing=true. Preserve the fresh-directory default.
- Restore validated parent and child bindings after restart, list children, and return trace metadata together with completed replies.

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
