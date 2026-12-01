# MCP Demo Server

A collection of Model Context Protocol (MCP) server implementations for databases, files, HTTP APIs, message middleware, and the local Outlook mailbox.

> [中文文档](README_zh.md) | [English Documentation](README.md)

## Overview

This repository provides MCP servers you can plug into Cursor or any MCP-compatible client:

- `servers/hello.js` - Basic hello-world MCP server
- `servers/mysql.js` - MySQL query and CRUD-like operations
- `servers/tdengine.js` - TDengine SQL query and data operations via REST
- `servers/mongodb.js` - MongoDB query/insert/update/delete/list collections
- `servers/redis.js` - Redis key scan/read, INFO, and guarded single commands
- `servers/files.js` - File reading tool
- `servers/axios.js` - HTTP GET/POST/PUT/DELETE tools
- `servers/mqtt.js` - MQTT subscribe/publish with runtime topic management
- `servers/kafka.js` - Kafka consume/publish with runtime subscriptions
- `servers/outlook.js` - Read-only access to the local classic Outlook mailbox (Windows)

## Requirements

- Node.js `20+`
- npm
- `servers/outlook.js` only: Windows with classic Outlook (Microsoft 365 / Office 16) and the mailbox account configured

## Installation

```bash
npm install
cp .env.example .env
```

Use a different env file when needed:

```bash
set ENV_FILE=.env.beta && node servers/mysql.js
```

## Environment Configuration

All database servers load config via `dotenv`:

- Default: load `.env` in the project root
- Override: set `ENV_FILE` to another file path
- Template: see `.env.example`

The project supports optional SSH jump tunnels for MySQL, MongoDB, TDengine, and Kafka using:

- `SSH_JUMPS` (global jumps)
- `MYSQL_SSH_JUMPS`, `MONGO_SSH_JUMPS`, `TDENGINE_SSH_JUMPS`, `KAFKA_SSH_JUMPS` (service-specific jumps)

SSH tunnels send a keepalive every 30 s. When a tunnel drops (e.g. a NAT idle timeout), its pool / client is discarded and the next tool call reconnects; no gateway restart is needed.

Tools disabled with `MYSQL_*_OPERATION`, `MONGO_*_OPERATION` or `TDENGINE_*_OPERATION=false` are not registered, so clients never see them (a read-only instance only exposes its query tools).

Tool results are compact JSON. `query_mysql` returns `{ columns, rows, rowCount, truncated }` (rows as arrays, at most `maxRows`, default `MYSQL_MAX_ROWS` = 500). `query_mongo` accepts `projection`, `sort` and `limit` (default 50, max 500); when the documents' JSON would pass `MONGO_MAX_RESPONSE_CHARS` (default 100000) it stops reading and returns `{ documents, truncated: true, returnedCount, hint }`. `query_mysql` stops reading after `maxRows`, so `rowCount` is the number of rows returned. Queries are time-limited: `query_mysql` is cancelled (`KILL QUERY`) after `MYSQL_QUERY_TIMEOUT_MS` (default 60000), and Mongo find / listCollections use `maxTimeMS` = `MONGO_TIMEOUT_MS` (default 60000). `query_tdengine` returns the same shape (default `TDENGINE_MAX_ROWS` = 500; `rowCount` is the full result count). `kafka_get_messages` / `mqtt_get_messages` take `limit` up to 500 and cut values over 4000 chars when they are buffered, so large messages don't pile up in memory (`valueTruncated` / `messageTruncated`, original length in `valueLength` / `messageLength`); HTTP response bodies are cut at `HTTP_MAX_RESPONSE_CHARS` (default 100000, `dataTruncated`); `readFile` reads at most `maxBytes` (default 200000, capped at `FILES_MAX_BYTES` = 2000000). Set `FILES_ROOTS` (directories separated by `;` on Windows, `:` elsewhere) to restrict `readFile` to those directories; without it any local file can be read.

### Limits

Every tool has a time limit and a size limit. All of them can be changed in the env file (see `.env.example`).

| Module | Time | Size / count |
|---|---|---|
| All tools | `TOOL_TIMEOUT_MS` (300000) backstop: the call returns an error, the operation is not cancelled | `TOOL_MAX_RESPONSE_CHARS` (3000000) |
| MySQL | every statement, reads and writes, `KILL QUERY` after `MYSQL_QUERY_TIMEOUT_MS` (60000) | `maxRows` ≤ `MYSQL_MAX_ROWS_LIMIT` (5000); rows cut at `MYSQL_MAX_RESPONSE_CHARS` (100000, `truncatedBySize`); batch insert, `delete_mysql.limit` and rows an `update_mysql` may match ≤ `MYSQL_MAX_WRITE_ROWS` (1000) |
| MongoDB | reads `maxTimeMS` = `MONGO_TIMEOUT_MS` (60000) | `limit` ≤ 500; `MONGO_MAX_RESPONSE_CHARS` (100000); batch insert and documents an update / delete may match ≤ `MONGO_MAX_WRITE_DOCS` (1000), checked before the write runs |
| TDengine | whole request `TDENGINE_TIMEOUT_MS` (120000) | `maxRows` ≤ `TDENGINE_MAX_ROWS_LIMIT` (5000); rows cut at `TDENGINE_MAX_RESPONSE_CHARS` (100000); reply over `TDENGINE_MAX_RESPONSE_BYTES` (20000000) is refused; update / delete matching more than `TDENGINE_MAX_WRITE_ROWS` (1000) rows is refused |
| Redis | `REDIS_CALL_TIMEOUT_MS` (30000) per call, `REDIS_TIMEOUT_MS` (15000) per command | see the Redis section |
| Kafka | publish ack `KAFKA_SEND_TIMEOUT_MS` (30000) | publish ≤ `KAFKA_MAX_PUBLISH_CHARS` (1000000); `kafka_get_messages` ≤ `KAFKA_MAX_RESPONSE_CHARS` (100000); ≤ `KAFKA_MAX_TOPICS` (100) topics; key / headers cut when buffered |
| MQTT | connect / publish / subscribe ack `MQTT_TIMEOUT_MS` (30000) | publish ≤ `MQTT_MAX_PUBLISH_CHARS` (1000000); `mqtt_get_messages` ≤ `MQTT_MAX_RESPONSE_CHARS` (100000); ≤ `MQTT_MAX_TOPICS` (200) subscriptions, ≤ `MQTT_MAX_BATCH_TOPICS` (100) per batch |
| HTTP | whole request `HTTP_TIMEOUT_MS` (30000) | body download / upload ≤ `HTTP_MAX_CONTENT_BYTES` (10000000); returned body cut at `HTTP_MAX_RESPONSE_CHARS` |
| Outlook | `OUTLOOK_TIMEOUT_MS` (120000) | `limit` ≤ 200; `maxBodyChars` ≤ `OUTLOOK_MAX_BODY_CHARS_LIMIT` (100000); `OUTLOOK_MAX_RESPONSE_CHARS` (150000) |
| Files | backstop only | `FILES_MAX_BYTES` (2000000) |

A write that runs out of time (MySQL, TDengine, Redis, Kafka / MQTT publish, HTTP POST / PUT / DELETE) is reported as **outcome unknown**, not as failed: it may already have been applied, so check before retrying. Mongo writes are bounded by count, not cut by time, so a multi-document update / delete is never left half applied.

## Tool Matrix

### `servers/hello.js`
- `say_hello`

### `servers/mysql.js` (`mysql-tools`)
- `query_mysql`
- `insert_mysql` — `data` is one row object, or an array of up to 1000 rows with the same columns (one multi-row INSERT)
- `update_mysql`
- `delete_mysql`

### `servers/tdengine.js` (`tdengine-tools`)
- `query_tdengine`
- `insert_tdengine`
- `update_tdengine`
- `delete_tdengine`

### `servers/mongodb.js` (`mongo_db-tools`)
- `query_mongo`
- `mongo_insert` — `document` for one, or `documents` (array, up to 1000, `insertMany` ordered)
- `mongo_update` — a plain field document is wrapped in `$set`; an operator document (`$set`/`$unset`/`$inc`...) or a pipeline array (e.g. `$toDate`) is used as-is
- `mongo_delete`
- `list_mongo_collections`

All Mongo tools accept Extended JSON in `query`/`filter`/`document(s)`/`update`, e.g. `{ "$date": "2026-01-01T00:00:00Z" }` is stored as a BSON Date and `{ "$oid": "..." }` as an ObjectId. Every Mongo tool takes an optional `database` (default `MONGO_DATABASE`).

### `servers/redis.js` (`redis-tools`)
- `redis_scan` — SCAN with a glob `pattern` and optional `type` (never `KEYS`); returns `{ keys, cursor, done }`, pass `cursor` back to continue
- `redis_get` — read one key of any type with its TTL; collections return at most `limit` entries plus the total length, long strings are cut to `REDIS_MAX_RESPONSE_CHARS`
- `redis_info` — `INFO` (optionally one section) plus `DBSIZE`
- `redis_command` — one command, e.g. `{ command: "HGET", args: ["k", "f"] }`. Each command is classified by the server's `COMMAND INFO`: read commands need `REDIS_QUERY_OPERATION`, write commands `REDIS_WRITE_OPERATION`. Admin / dangerous / blocking / pub-sub / scripting / transaction commands, `KEYS`, `SELECT`, `CONFIG` and `FLUSH*` are always refused

Limits: each call, connecting included, is limited to `REDIS_CALL_TIMEOUT_MS` (default 30000), each command to `REDIS_TIMEOUT_MS`; `redis_scan` and `redis_get` stop between SCAN rounds a little before that and return what they have (`timedOut` / `stoppedEarly`). `limit` is capped at `REDIS_MAX_ENTRIES` (default 1000). `redis_command` takes at most `REDIS_MAX_COMMAND_ARGS` args (default 1000, `REDIS_MAX_COMMAND_ARG_CHARS` 1000000 chars in all), which caps batch commands such as `MGET` / `MSET` / `DEL`; reads that return a whole collection (`HGETALL`, `SMEMBERS`, `LRANGE`, `ZRANGE`, `SUNION`...) or a string longer than `REDIS_MAX_RESPONSE_CHARS` are refused before they run, and `BYSCORE` / `BYLEX` ranges need `LIMIT`, `XRANGE` needs `COUNT`.

Settings: `REDIS_HOST`, `REDIS_PORT`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_DB`, `REDIS_TIMEOUT_MS`, `REDIS_CALL_TIMEOUT_MS`, `REDIS_MAX_RESPONSE_CHARS`, `REDIS_MAX_ENTRIES`, `REDIS_MAX_COMMAND_ARGS`, `REDIS_MAX_COMMAND_ARG_CHARS`, and `REDIS_SSH_JUMPS` (falls back to `SSH_JUMPS`). See `.env.example`.

### `servers/files.js` (`file-tools`)
- `readFile`

### `servers/axios.js` (`axios-tools`)
- `call_api_get`
- `call_api_post`
- `call_api_put`
- `call_api_delete`

`headers` (all tools) and `body` (post/put) are optional and accept either an object or a JSON string.

### `servers/mqtt.js` (`mqtt-tools`)
- `mqtt_status`
- `mqtt_get_messages`
- `mqtt_publish`
- `mqtt_subscribe`
- `mqtt_subscribe_batch`
- `mqtt_unsubscribe`
- `mqtt_clear_messages`

Configured by command-line flags (`--host`, `--port`, `--topics`, `--username`, `--password`, `--client-id`, `--tls` / `--no-tls`, `--reject-unauthorized`, `--ca-cert`, `--client-cert`, `--client-key`) or the matching `MQTT_*` env vars (see `.env.example`). A flag wins over its env var; `--topics` and `MQTT_TOPICS` are merged. TLS is on by default and certificate verification is off unless `MQTT_REJECT_UNAUTHORIZED=true`.

### `servers/kafka.js` (`kafka-tools`)
- `kafka_status`
- `kafka_publish`
- `kafka_subscribe`
- `kafka_get_messages`
- `kafka_clear_messages`

### `servers/outlook.js` (`outlook-tools`)
- `outlook_status`
- `outlook_list_folders`
- `outlook_list_messages`
- `outlook_search_messages`
- `outlook_get_message`

Read-only. Talks to the local **classic** Outlook through COM (`scripts/outlook.ps1`, run via PowerShell), so it needs Windows and classic Outlook with the mailbox configured. The new Outlook for Windows has no COM API and cannot be used. Folder paths use `/` (e.g. `Projects/Optim 6`); `inbox`, `sent`, `drafts`, `deleted`, `junk` map to the default folders. Message ids are Outlook EntryIDs returned by list/search.

One PowerShell process is kept running per instance (`outlook.ps1 serve`), so calls skip the PowerShell start-up and the COM attach, and the mailbox folder list is cached between searches. The process starts on the first call, restarts after a timeout or crash, and exits after `OUTLOOK_IDLE_MS` without calls.

Search: plain ASCII queries (letters, digits, spaces) use the Windows Search index (`ci_startswith`, about 10x faster than `LIKE` on a whole mailbox). It matches word prefixes, so a substring inside a word (e.g. `optim` in `suboptimal`) is not found. Queries with CJK characters or punctuation (`-`, `.`, `@`) always use the exact substring `LIKE` match, because the index misses most CJK text. Set `OUTLOOK_SEARCH_MODE=like` to always use `LIKE`.

| Variable | Description |
|----------|-------------|
| `OUTLOOK_POWERSHELL` | PowerShell executable (default `powershell.exe`; `pwsh` also works) |
| `OUTLOOK_TIMEOUT_MS` | Per-call timeout; a timed-out call restarts the PowerShell process (default `120000`) |
| `OUTLOOK_IDLE_MS` | Stop the PowerShell process after this long without calls (default `600000`) |
| `OUTLOOK_SEARCH_MODE` | `auto` (indexed search for plain ASCII queries) or `like` (always substring match) (default `auto`) |
| `OUTLOOK_FOLDER_CACHE_SECONDS` | How long the mailbox folder list is cached for whole-mailbox search (default `300`) |
| `OUTLOOK_MAX_BODY_CHARS` | Default body length returned by `outlook_get_message` (default `20000`) |

#### Outlook tool parameters

| Tool | Parameters | Returns |
|------|------------|---------|
| `outlook_status` | — | Exchange connection mode, offline flag, accounts, store |
| `outlook_list_folders` | `folder?` (start folder, default whole mailbox), `maxDepth?` (default 10) | `[{ path, itemCount, unreadCount }]` (mail folders only) |
| `outlook_list_messages` | `folder?` (default `Inbox`), `since?`, `until?`, `unreadOnly?`, `limit?` (1–200, default 20) | Message summaries, newest first |
| `outlook_search_messages` | `query?`, `field?` (`all` / `subject` / `from` / `body`), `folder?`, `includeSubfolders?`, `since?`, `until?`, `unreadOnly?`, `limit?` | Message summaries, newest first |
| `outlook_get_message` | `id` (EntryID), `maxBodyChars?` | Summary + `to`, `cc`, `sentOn`, `conversationTopic`, `attachments` (name, size), `body`, `bodyTruncated` |

A message summary contains `id`, `folder`, `receivedTime`, `from`, `fromAddress` (SMTP, also for internal Exchange senders), `subject`, `unread`, `hasAttachments`, `categories`, `messageClass`.

- `since` / `until` accept ISO dates in local time, e.g. `2026-10-01` or `2026-10-01T09:00`.
- `query` is a case-insensitive substring match (Outlook DASL `LIKE`).
- Without `folder`, `outlook_search_messages` searches the whole mailbox except Deleted Items and Junk Email. Searching a single folder is much faster than the whole mailbox.
- Folder names that contain `/` are returned as `%2F` (e.g. `Projects/PON%2FWAN`) and can be passed back in that form.

Example calls:

```json
{ "tool": "outlook_list_messages", "arguments": { "folder": "inbox", "unreadOnly": true, "limit": 10 } }
{ "tool": "outlook_search_messages", "arguments": { "query": "Health Score", "field": "subject", "since": "2026-10-01" } }
{ "tool": "outlook_search_messages", "arguments": { "query": "ORC", "folder": "Projects/Optim 6", "includeSubfolders": true } }
{ "tool": "outlook_get_message", "arguments": { "id": "<EntryID from a list/search result>", "maxBodyChars": 5000 } }
```

#### Outlook troubleshooting

- **`connectionMode` is `400` / `offline` is `true`**: classic Outlook is disconnected from Exchange or in *Work Offline* mode. Reads still work from the local cache (OST) but may be stale; turn off *Send / Receive → Work Offline*.
- **First call is slow**: Outlook is started in the background if it is not already running.
- **Only recent mail is found**: cached mode only downloads a time window (e.g. 1 year). Change it in *File → Account Settings → (account) → Download email for the past*.
- **Using the new Outlook only**: install / open classic Outlook and add the account once; both apps can run side by side.

#### Kafka environment variables

| Variable | Description |
|----------|-------------|
| `KAFKA_BROKERS` | Comma-separated broker list (preferred). Port defaults to `9092`. |
| `KAFKA_HOST` / `KAFKA_PORT` | Single bootstrap broker alternative to `KAFKA_BROKERS`. |
| `KAFKA_TOPICS` | Comma-separated topics to subscribe on startup (e.g. `OC_EVENTS,OC_METRICS,OC_UPDATE`). |
| `KAFKA_GROUP_ID` | Consumer group id (optional). |
| `KAFKA_CLIENT_ID` | Kafka client id (optional). |
| `KAFKA_FROM_BEGINNING` | `true` / `false` — read from earliest offset when subscribing. |
| `KAFKA_SSL` | Enable TLS (`true` / `false`). |
| `KAFKA_USERNAME` / `KAFKA_PASSWORD` | SASL/PLAIN credentials (optional). |
| `KAFKA_SSH_JUMPS` | SSH jump chain for broker access (JSON array, outer-to-inner). |
| `KAFKA_BROKER_DNS_SUFFIX` | K8s headless service DNS suffix for broker address remapping. |
| `KAFKA_BROKER_NAME_PREFIX` | StatefulSet broker name prefix (default: `kafka`). |

#### Kafka + Kubernetes + SSH notes

When Kafka runs inside Kubernetes and MCP runs on your local machine:

1. Use Pod IPs or reachable broker addresses in `KAFKA_BROKERS`.
2. List **all brokers in StatefulSet order** (`kafka-0` … `kafka-N`) when using SSH tunnels.
3. Set `KAFKA_BROKER_DNS_SUFFIX` so advertised listeners like `kafka-3.kafka-headless-service.default.svc.cluster.local` are remapped through local SSH tunnels.
4. `kafka_get_messages` returns messages received **after subscription** (in-memory buffer). Use `kafka_subscribe` with `fromBeginning: true` to read historical messages.

Example `.env.alpha` fragment:

```env
KAFKA_BROKERS=10.10.112.155,10.10.112.158,10.10.193.132,10.10.25.210,10.10.52.138
KAFKA_TOPICS=OC_EVENTS,OC_METRICS,OC_UPDATE
KAFKA_BROKER_DNS_SUFFIX=kafka-headless-service.default.svc.cluster.local
KAFKA_SSH_JUMPS=[{"host":"jump-1.example.com","port":22,"user":"ubuntu","privateKeyPath":"D:/keys/jump1"},{"host":"10.2.2.6","port":22,"user":"ubuntu","privateKeyPath":"D:/keys/jump2"}]
```

## Run Servers

```bash
node servers/hello.js
node servers/mysql.js
node servers/tdengine.js
node servers/mongodb.js
node servers/redis.js
node servers/files.js
node servers/axios.js
node servers/mqtt.js --host alpha --topics "/events/#"
node servers/kafka.js --brokers localhost:9092 --topics OC_EVENTS,OC_METRICS
node servers/outlook.js
```

With environment file:

```bash
set ENV_FILE=.env.alpha && node servers/kafka.js
```

## Cursor MCP Config Example

```json
{
  "mcpServers": {
    "mysql-tools": {
      "command": "node",
      "args": ["D:/projects/mcp-demo-server/servers/mysql.js"],
      "env": { "ENV_FILE": "D:/projects/mcp-demo-server/.env" }
    },
    "tdengine-tools": {
      "command": "node",
      "args": ["D:/projects/mcp-demo-server/servers/tdengine.js"],
      "env": { "ENV_FILE": "D:/projects/mcp-demo-server/.env" }
    },
    "mongo-db-tools": {
      "command": "node",
      "args": ["D:/projects/mcp-demo-server/servers/mongodb.js"],
      "env": { "ENV_FILE": "D:/projects/mcp-demo-server/.env" }
    },
    "outlook-tools": {
      "command": "node",
      "args": ["D:/projects/mcp-demo-server/serversoutlook.js"]
    },
    "kafka-alpha-tools": {
      "command": "node",
      "args": ["D:/projects/mcp-demo-server/servers/kafka.js"],
      "env": { "ENV_FILE": "D:/projects/mcp-demo-server/.env.alpha" }
    },
    "kafka-beta-tools": {
      "command": "node",
      "args": ["D:/projects/mcp-demo-server/servers/kafka.js"],
      "env": { "ENV_FILE": "D:/projects/mcp-demo-server/.env.beta" }
    }
  }
}
```

## Claude Code Registration Example

```bash
claude mcp add outlook-tools --scope user -- node "D:\projects\mcp-demo-server\servers\outlook.js"
claude mcp add mysql-alpha-tools --scope user -e ENV_FILE=D:/projects/mcp-demo-server/.env.alpha -- node "D:\projects\mcp-demo-server\servers\mysql.js"
claude mcp list
```

## Shared HTTP Gateway (recommended for Claude Code)

With stdio, every client spawns its own copy of every server: 23 servers x N Claude CLI windows = 23N node processes.
`gateway.js` runs **one** long-lived process that serves every configured server over MCP Streamable HTTP:

```
Claude CLI #1 ─HTTP─┐
Claude CLI #2 ─HTTP─┼─> gateway.js (1 node process) ── http://127.0.0.1:3800/<instance>/mcp
Claude CLI #3 ─HTTP─┘
```

- Each client gets its own MCP session; DB pools, SSH tunnels and broker connections are created once per instance, on its first tool call, and shared.
- A session stays alive while its client holds an open stream; once the client disconnects and stays idle for `sessionIdleMinutes` (default 30) it is removed. A returning client gets 404 and re-initializes automatically.
- Binds to `127.0.0.1` only and rejects non-local `Host` headers.
- MQTT / Kafka instances share one connection, subscription list and message buffer across all sessions.
- Logs: `logs/gateway.log`. Status: `http://127.0.0.1:3800/health`.

Setup:

```bash
cp gateway.config.example.json gateway.config.json   # one entry per instance: module, envFile, args
node gateway.js                                       # foreground test
node scripts/gateway-smoke-test.js                    # list tools of every instance
```

Run at logon (Windows scheduled task, hidden, auto-restart):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\gateway-task.ps1 install   # also: start | stop | restart | status | uninstall
```

Register in Claude Code (the tool names stay the same as with stdio):

```bash
claude mcp add --transport http --scope user mysql-alpha-tools http://127.0.0.1:3800/mysql-alpha-tools/mcp
```

After changing `gateway.config.json` or `.env.*`, run `gateway-task.ps1 restart`.

## Main Dependencies

- `@modelcontextprotocol/sdk`
- `axios`
- `dotenv`
- `ioredis`
- `kafkajs`
- `mongodb`
- `mqtt`
- `mysql2`
- `tunnel-ssh`
- `zod`

## Security Notes

Before production use:

1. Replace default credentials and rotate secrets.
2. Restrict database privileges for MCP accounts.
3. Limit operation flags in `.env` (for example disable delete).
4. Restrict filesystem access scope.
5. Enable stronger TLS/certificate verification where applicable.
6. `outlook-tools` exposes your mailbox content to the MCP client; only register it with clients you trust. It is read-only and has no send / move / delete tools.

## License

Provided as-is for demonstration and learning purposes.
