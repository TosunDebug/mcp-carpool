# mcp-carpool

[![npm](https://img.shields.io/npm/v/mcp-carpool)](https://www.npmjs.com/package/mcp-carpool)

[![CI](https://github.com/TosunDebug/mcp-carpool/actions/workflows/ci.yml/badge.svg)](https://github.com/TosunDebug/mcp-carpool/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Every session of Claude Code, Codex or Cursor starts its own copy of every local MCP server. Six open sessions with ten servers means sixty servers running. mcp-carpool shows you the copies, and lets the sessions share one.

English | [Türkçe](README.tr.md)

See what is running now:

```sh
npx mcp-carpool
```

Part of the output on a real computer:

```text
SERVER                            COPIES  MEMORY   OLDEST  STATUS
serena                            15      1.4 GB   1d 14h  keeps state
@playwright/mcp                   7       711 MB   1d 14h  keeps state
@modelcontextprotocol/server-pdf  3       522 MB   1d 16h  not known to keep state
@upstash/context7-mcp             2       118 MB   9h 13m  not known to keep state
```

This only reads the process list and your agent config files. It changes nothing and stops nothing. Requires Node 20 or newer. Works on Windows, macOS and Linux.

## Share a server

Use the name the server has in your config:

```sh
npx mcp-carpool on context7
```

Sessions you start from now on share one `context7`. Sessions that are already open keep their own copy until you close them.

To undo it:

```sh
npx mcp-carpool off context7
```

`off` puts your original command back. If nothing else edited that entry in between, the file is byte for byte what it was.

```mermaid
flowchart LR
  subgraph Before
    A1[session 1] --> S1[server]
    A2[session 2] --> S2[server]
    A3[session 3] --> S3[server]
  end
  subgraph After
    B1[session 1] --> C1[shim] --> H[hub]
    B2[session 2] --> C2[shim] --> H
    B3[session 3] --> C3[shim] --> H
    H --> S[server]
  end
```

## What it saves

Five clients on one server, against the same five started directly. Total memory of every process involved, shims and hub included:

| Server | Directly | Shared | Next client ready in |
| --- | --- | --- | --- |
| `@upstash/context7-mcp` | 1199 MB, 25 processes | 386 MB, 16 processes | 3.7 s directly, 0.1 s shared |
| `@modelcontextprotocol/server-everything` | 883 MB, 25 processes | 321 MB, 16 processes | 2.7 s directly, 0.1 s shared |

With one client, sharing **costs** about 50 MB (247 to 294 MB, and 180 to 230 MB). It pays off from the second session on, if the server is not a very small one.

Medians of 6 rounds (5 with one client) on Windows 11 with Node 24, private memory, both servers started with `npx`. The first client is not faster. Measure your own server with `node bench/memory.mjs -- <command>` in a clone of this repository.

## Which servers to share

Share servers that answer questions and forget: documentation, search, read-only APIs.

Do not share servers that remember what the last caller did, such as an open browser page, an active project or a running shell. Two sessions would steer the same browser. `on` refuses the ones it recognizes by name: browser automation, file system servers, shells and REPLs, Serena, Blender, Desktop Commander, Sequential Thinking. It cannot catch every one. If you do not know whether a server keeps state, leave it alone.

If your server can already run over HTTP, connecting every client to that one address does the same job without mcp-carpool.

## What stays separate

Two sessions share a process only if all of these are the same:

- the command and its arguments
- the folder the session runs in
- the values of the variables listed under `env` for that server
- the protocol version and client capabilities the agent sends when it connects (from MCP 2026-07-28 on, these come with every request, so they no longer matter here)

So one project does not get another project's server. If a server does not care about the folder, share it across folders too:

```sh
npx mcp-carpool on context7 --any-folder
```

If the server is already shared, run `off` first.

The server then runs in the folder of the session that started it, and it is not told about any session's workspace folders.

For example, `mcp-carpool on docs --env REGION --env PROFILE` keeps sessions apart if either inherited value differs, even if the config lists neither variable. Pass names only. Never put values on the command line. If sharing is already on, run `off` first and enable it again with all desired options. Other unlisted variables come from the first session.

## Commands

Run `mcp-carpool status [--client claude|codex|cursor] [--json]` to inspect local entries without starting servers or writing files. It checks the shim, manifest and CLI entry file, but does not test server health. Exit 1 means a configuration error or missing or inaccessible files. Exit 2 means invalid arguments. Review server names before sharing output.

| Command | Effect |
| --- | --- |
| `mcp-carpool` | List MCP server copies, their memory and age. `--json` for scripts |
| `mcp-carpool on <server>` | Share a server |
| `mcp-carpool off <server>` | Restore the original entry |
| `mcp-carpool run -- <command> [args]` | What a shared entry runs. Use it by hand for a client that is not supported |

| Option | Effect |
| --- | --- |
| `--dry-run` | `on`, `off`: show what would change, write nothing |
| `--refresh` | `on`: update an existing shared entry. For the same version, reinstall the local copy without rewriting the config. |
| `--client <claude\|cursor\|codex>` | `on`, `off`: only this client's config |
| `--file <path>` | `on`, `off`: only this config file. `on` needs it for project files |
| `--any-folder` | `on`, `run`: share across folders |
| `--force` | `on`: share a server that is known to keep state |
| `--env <NAME>` | `on`, `run`: keep sessions with different values of this variable apart |

Config files it knows: `~/.claude.json` (user and per project), `.mcp.json`, `~/.cursor/mcp.json`, `.cursor/mcp.json` and `~/.codex/config.toml`. The project files are looked for in the current folder. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are honored. Servers that come from a Claude Code plugin are listed, but `on` cannot change them.

`.mcp.json` and `.cursor/mcp.json` are usually committed, and a shared entry contains a path on your computer. `on` therefore leaves them alone unless you name the file with `--file`. Do not commit the result.

## How it works

`on` changes only the `command` and `args` of that one entry, and copies mcp-carpool to `~/.mcp-carpool/<version>/` so that the entry does not depend on the npx cache. The agent then starts a small shim instead of the server. The first shim starts a hub in the background, the hub starts the real server, and later shims connect to the same hub.

The hub gives every request a new id and returns the answer to the session that asked. Progress, cancellation, resource subscriptions and requests from the server are routed the same way. If the server asks something and the hub cannot tell which session it is about, the server gets an error.

The hub stops the server 60 seconds after the last session leaves. There is no service to install and nothing starts with your computer.

It handles MCP versions with the `initialize` handshake and version 2026-07-28, which no longer has one.

## Security

- No network port. Shims and hub talk over a named pipe on Windows and a Unix socket in a private folder elsewhere.
- Both sides must prove they know a random key in `~/.mcp-carpool/key` before any message is sent.
- mcp-carpool sends nothing anywhere: no telemetry, no update check.
- The scan prints package names. It does not print command lines or variable values, because they often hold tokens.
- Any program running as your user can read your files, so it can read that key too. mcp-carpool protects against other users, not against software you run yourself.

## Limits

- Logging level is one setting per server process. If one session changes it, it changes for all of them.
- With older protocol versions, a log message that cannot be matched to one request goes to every connected session.
- If the server asks for the workspace folders, one of the sessions in that folder answers for all. Folders you add later in one session may not reach the server.
- If a server supports MCP tasks, sessions that share it can list each other's tasks.
- What the server writes to stderr goes to all connected sessions.
- A server that leaves its input unread for 60 seconds while messages are waiting is treated as stuck and ended.
- On Windows, a process that a server started on its own can stay behind if the process between it and the server command (for example under `npx`) has already exited.
- If a server's processes cannot all be ended, the reason is written to `~/.mcp-carpool/hub.log`.
- If the shared server crashes, every session using it loses it, and has to reconnect.
- A server that asks the client something (sampling, elicitation) gets an answer only while the hub can tell which session it is about. If the session that caused the question has just closed, the question can reach another session that is waiting for an answer.
- Entries that use Cursor's `envFile` are refused, and so are some less common TOML forms. You then see the lines to write yourself.
- `node` must be on the PATH your agent uses.
- Preview a version update with `npx mcp-carpool@latest on docs --refresh --dry-run`. Omit `--dry-run` to apply. Refresh keeps all flags and server arguments. Restart the client to use the new path. To change flags, use `off` then `on` with the desired options.

To remove everything, run `off` for each shared server, close your sessions and delete `~/.mcp-carpool`.

## Similar tools

- [mcp-mux](https://github.com/thebtf/mcp-mux) does the same job in Go, with one daemon for all servers.
- [mcp-daemon-diet](https://github.com/tonydzi/mcp-daemon-diet) is a recipe for moving servers to HTTP by hand.
- [docker mcp gateway](https://github.com/docker/mcp-gateway) runs servers in containers behind one gateway.

No code was taken from them.

## Paid companion

[MCP Diff](https://tools.webboss.com.tr/tools/mcp-diff) is a separate paid product. Compare two tools/list outputs or the MCP configs of 20 devices. Sales are not open yet. This repository stays free under the MIT license.

## License

[MIT](LICENSE)
