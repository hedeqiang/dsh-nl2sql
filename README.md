<div align="center">

# dsh-nl2sql

**Ask your databases in plain language — inside [DeepSeek Harness](https://github.com/deepseek-ai).**

The agent writes read-only SQL, runs it and charts the answer in the conversation.<br>
Pin results to dashboards, schedule reports and alerts, and push them to Lark / Feishu, Telegram, WeCom or DingTalk — or let teammates @-mention a bot in their group chat.

[![npm](https://img.shields.io/npm/v/@hedeqiang/dsh-nl2sql?color=3370ff)](https://www.npmjs.com/package/@hedeqiang/dsh-nl2sql)
[![check](https://github.com/hedeqiang/dsh-nl2sql/actions/workflows/check.yml/badge.svg)](https://github.com/hedeqiang/dsh-nl2sql/actions/workflows/check.yml)
[![license](https://img.shields.io/npm/l/@hedeqiang/dsh-nl2sql)](LICENSE)

English · [简体中文](README.zh-CN.md)

</div>

![Dashboard with charts from two data sources](docs/images/dashboard.png)

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [IM channels and bots](#im-channels-and-bots)
- [MCP server](#mcp-server)
- [Security model](#security-model)
- [Data and privacy](#data-and-privacy)
- [Limitations](#limitations)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Features

**Ask and analyze**
- Connect MySQL 5.7+, PostgreSQL or Elasticsearch with optional SSH tunneling, query Alibaba Cloud SLS over HTTPS, or upload CSV / Excel into local SQLite.
- Schema analysis: table roles, column semantics (time / measure / enum / sensitive), inferred relations and an ER graph.
- Natural-language questions in any Harness conversation through the `nl2sql_*` agent tools; results render as interactive ECharts charts or tables.
- Drill-down: split by a dimension, show the rows behind a point, and *why did it change* — rank dimensions by their contribution between two periods.
- Business knowledge: glossary, governed metrics (queried with `nl2sql_metric`), column notes and verified question → SQL examples, with import / export and suggestions mined from history and feedback.
- Accuracy evaluation: replay the verified examples, or let the agent answer them from scratch and compare results.

**Share and automate**
- Multiple dashboards with global filters, drag-to-reorder, three widths, snapshots and Excel export. A dashboard may mix data sources; every chart shows where it comes from.
- Scheduled reports, metric alerts (threshold / change / anomaly / missing data) and schema change detection.
- Push to Lark / Feishu, Telegram, WeCom and DingTalk; charts are sent as native card charts, images or tables depending on the platform, and large results come with the full data as an Excel attachment where the platform allows files.
- Chat bots that answer @-mentions in group chats without a public URL (Lark long connection, Telegram long polling, WeCom AI bot long connection, DingTalk Stream mode).

**Data finds people**
- Data freshness: the latest timestamp of every table, stale-data warnings in answers and alerts when a table stops updating; a daily data-quality patrol with a health score.
- Cross-source reconciliation: compare two queries on two data sources by key, list rows missing on either side and value differences; save as a daily job that pushes differences with an Excel attachment.
- Chat subscriptions: "@bot send this to the group every day at 9" or "tell me when withdrawals exceed 500k" creates a subscription or alert delivered to that chat.
- Daily digest with the notable changes and their main contributors, automatic attribution in alert messages, metric goals with progress and projection, and time-series forecasts.
- Milestones: a celebration card in the group when a metric sets a daily or monthly record, grows several days in a row, or its running total passes a round number; quiet days send nothing, and a 30-day replay shows what a rule would post.

**Present and connect**
- Export a dashboard or results to PowerPoint or one long image (also sendable to Lark / Telegram); presentation mode for wall screens with auto refresh and rotation.
- Sync query results to Lark Bitable on a schedule.
- MCP server: Claude Desktop, Cursor, VS Code and other MCP clients can use the same governed access (see [docs/mcp.md](docs/mcp.md)).

**Govern**
- Read-only by construction, table / column access policies with masking, and a full-scan guard.
- Members with roles (admin / analyst / viewer), data source scopes and row-level rules for people and group chats on every IM platform.
- Audit history attributed to people, and a setting for exactly what query data the model may see.

<table>
<tr>
<td width="50%"><img src="docs/images/schema.png" alt="Schema analysis with column roles"></td>
<td width="50%"><img src="docs/images/channels.png" alt="IM channels grouped by platform"></td>
</tr>
<tr>
<td align="center"><sub>Schema analysis</sub></td>
<td align="center"><sub>IM channels</sub></td>
</tr>
</table>

## Requirements

- [DeepSeek Harness](https://github.com/deepseek-ai) 0.2 or later — the desktop app or `dsh web`.
- Network access from the Harness machine to your databases (directly or through SSH).
- A **read-only database account** is strongly recommended (see [Security model](#security-model)).

## Installation

**From the Harness UI (recommended)**

1. Open **Plugins** in the sidebar and choose **Add plugin**.
2. Enter `@hedeqiang/dsh-nl2sql` (optionally pinned, e.g. `@hedeqiang/dsh-nl2sql@0.11.2`), then install and enable it.
3. **Data Q&A** appears in the sidebar, and a *Data Q&A* agent preset is available for new conversations.

You can also simply ask the Harness agent: *"install the plugin @hedeqiang/dsh-nl2sql"*.

**From the command line**

```bash
dsh plugin --profile desktop add @hedeqiang/dsh-nl2sql   # the desktop app uses the "desktop" profile; dsh web uses "web"
```

Then enable it on the **Plugins** page, or restart Harness.

**Upgrade and uninstall**

```bash
dsh plugin --profile desktop update @hedeqiang/dsh-nl2sql
dsh plugin --profile desktop remove @hedeqiang/dsh-nl2sql
```

Configuration and data live in `~/.dsh/nl2sql` and survive upgrades and uninstalls; older configuration is migrated automatically on first load. Delete the directory yourself if you no longer need it.

All dependencies ship prebuilt binaries, so no install scripts need to run.

## Quick start

1. Under **Data Q&A → Manage → Data sources**, add a connection or upload CSV / Excel. **Check all** shows connection status and latency per source. A write-access warning describes the account permissions. Queries remain read-only.
2. **Schema** — run the analysis (it reads metadata and a small sample of enum values, never full tables).
3. Under **Ask**, choose a source, enter “Daily orders and revenue over the last 30 days”, then choose **Open chat** to review and send. **Run SQL directly** executes a query on the page.
4. Expand the tool result in chat and select **SQL** to see the query and its duration. **More actions** includes feedback, dashboard pinning, exports and sharing. Schema, knowledge and intermediate query details start collapsed.
5. **Knowledge** — add glossary terms, metric definitions and verified examples to make answers consistent; run an evaluation to measure accuracy.

### Multiple resources on one connection

Browse resources beside a connection in **Manage → Data sources**, then select **Open in Ask**. You can also switch from Ask, Schema, Knowledge or the chat composer. Favorites and recent names are browser-local. Each conversation remembers its selection per connection. Reset restores the connection default. Existing connections and credentials remain separate.

| Connection | Resource | Example `queryScope` for one call |
|---|---|---|
| MySQL | Database | `{"database":"ledger"}` |
| PostgreSQL | Database and schema | `{"database":"finance","schema":"sales"}` |
| Elasticsearch | Indices, aliases or patterns with an optional time filter | `{"indices":["logs-a","logs-b"],"timeField":"@timestamp","lookbackMinutes":60}` |
| SQLite | Imported table | `{"table":"orders"}` |
| SLS | Project, Logstore and lookback | `{"project":"app-prod","logstore":"web-logs","lookbackMinutes":15}` |

MySQL and PostgreSQL may omit the default database. Select one before querying. PostgreSQL discovery then requires access to the `postgres` database. For multiple ES targets use `SELECT COUNT(*) FROM "logs-a,logs-b"`. Select a concrete authorized index when table, column or row restrictions apply. Type a resource name manually if enumeration is unavailable.

Ask to list databases, switch this conversation to `ledger`, or query `finance.sales` once. `nl2sql_scope` supports `current`, `list`, `use` and `reset`. Each side of a reconciliation accepts its own `queryScope`, even on the same connection. A single SQL statement stays inside its target.

Shared users, bots and MCP tokens retain the original access boundary. In **Access control**, grant additional exact database names, `database.schema` pairs or index names one per line. Database permissions, table and column policies, and row rules still apply. Results, history, widgets, alerts and subscriptions record the selected scope. Re-save older reports marked for synchronization to update their scheduler instructions.

### Alibaba Cloud SLS log analysis

1. Under **Data Q&A → Manage → Data sources**, add **Alibaba Cloud SLS**. Enter the regional endpoint, e.g. `cn-hongkong.log.aliyuncs.com`, without the Project prefix. Both the AccessKey ID and Secret go into the Harness credential store.
2. Save one connection per region and credential pair. The default Project and Logstore are optional. You can also save just a Project. Existing settings become the defaults. Grant [log:GetIndex](https://help.aliyun.com/zh/sls/developer-reference/api-sls-2020-12-30-getindex) and [log:GetLogStoreLogs](https://help.aliyun.com/zh/sls/developer-reference/api-sls-2020-12-30-getlogsv2) on permitted logstores.
3. Testing a selected logstore reads the index and counts the last minute of logs. With no logstore, testing lists resources and requires [log:ListProject](https://help.aliyun.com/zh/sls/developer-reference/api-sls-2020-12-30-listproject) or [log:ListLogStores](https://help.aliyun.com/zh/sls/developer-reference/api-sls-2020-12-30-listlogstores). Type both names manually when listing is unavailable.
4. Open **Query scope** in Ask or beside the chat composer. Search or type a Project and Logstore, pick a lookback and apply. Each session remembers its scope. Favorites and recent names are local to the browser. Ask “Count errors in prod-app / access-logs for the last 15 minutes” for one query, or “Switch to staging-app / access-logs” to change the session. `nl2sql_sls` lists resources and manages session scope. Reconciliation accepts independent targets per side.

Shared members and bots are limited to the default logstore unless you add explicit `project.logstore` allow patterns, such as `prod-app.access-logs` or `staging-app.*`. Column rules can include the project, e.g. `prod-app.access-logs.email`. Switching leaves saved defaults unchanged. Re-save pre-upgrade SLS reports before editing defaults so the scheduler receives the pinned scope.

**Log search** in Ask and the `nl2sql_logs` tool read original SLS records. They detect `content`, `message`, `log` and nested JSON even without a SQL field index. Space-separated keywords are combined with AND. Double quotes group words. ERROR includes ERRO and ERR. Choose All to inspect records without a recognized level.

Full-text counts and trends require a complete SLS histogram. Levels and templates cover only the latest sample of up to 500 records, subject to the data source row cap. Select a template to inspect matching redacted messages. Review the sample before sharing because pattern-based masking can miss sensitive values. Chat replies omit automatic log sample attachments. Native search is unavailable to viewers and when row rules, hidden columns or masked columns apply.

For an indexed HTTP code such as `httpCode`, the overview shows valid responses, the 2xx rate, 5xx count and status distribution. With an indexed numeric field such as `cons` or `request_time`, it also shows mean and P95 per status in the original units. Try “How did the 2xx rate change compared with the previous hour, and which codes contributed most?” Logs can include retries. Check final order status separately.

The default lookback is 60 minutes and can be changed per source. [Explicit SQL time predicates take precedence](https://help.aliyun.com/en/sls/quick-guide-to-query-and-analysis). Use both bounds with Unix seconds in `__time__`. Replace `app-logs` with your Logstore name.

```sql
SELECT date_format(from_unixtime(__time__), '%Y-%m-%d %H:%i') AS minute,
       count(*) AS n
FROM "app-logs"
WHERE __time__ >= to_unixtime(now()) - 900 AND __time__ < to_unixtime(now())
GROUP BY 1 ORDER BY 1
```

Use a single flat `SELECT` with a double-quoted Logstore name. Omit table aliases, comments and search pipelines. The driver adds `* |` and uses Standard SQL. Field aggregation requires analytics enabled on the field. Incomplete results fail after three attempts. Prefer aggregates and restrict access to free-text log bodies, which can contain sensitive data.

## IM channels and bots

Every platform is an adapter under [`channels/`](channels); the core only talks to the adapter interface described in [docs/channels.md](docs/channels.md).

| Platform | Push | Charts | Bot without public URL |
|---|---|---|---|
| Lark / Feishu — group webhook | ✓ | native card charts | – |
| Lark / Feishu — app bot | ✓ (+ Excel attachment) | native charts or images | ✓ long connection |
| Telegram | ✓ (+ Excel attachment) | images | ✓ long polling |
| WeCom — group webhook | ✓ | images | – |
| WeCom — AI bot | ✓ (chats that messaged the bot) | tables | ✓ long connection |
| DingTalk — custom robot | ✓ (optional signing) | tables | – |
| DingTalk — internal app robot | ✓ | tables | ✓ Stream mode |

Add a channel in **Manage → Channels**: pick the platform and connection type, and the form shows the console steps for that platform. People and groups are granted access in **Manage → Members & access**; anyone who has talked to a bot can be added with one click.

In a group chat, members @-mention the bot and ask. The bot knows which data sources the member may use and picks the matching one. Chat commands: `help`, `数据源` (list sources), `切换 <name>` (pin a source), `自动` (pick automatically again), `新对话` / `reset` (new conversation).

> The Telegram, WeCom and DingTalk adapters are tested against local fakes of their APIs and have not yet been verified with real accounts; Lark has been used with real workspaces. Reports from real deployments are welcome.

## MCP server

Other AI tools — Claude Desktop, Cursor, Cline, VS Code — can query your data sources through the [Model Context Protocol](https://modelcontextprotocol.io/), with the same read-only admission, access policies, member scopes, row-level rules, privacy setting and audit. Enable it under **Admin → MCP access** (off by default; listens on `127.0.0.1:47860` only), create a scoped token (shown once), and paste the generated snippet into your client. HTTP clients use `http://127.0.0.1:47860/mcp` with `Authorization: Bearer <token>`; stdio clients such as Claude Desktop use the bundled bridge:

```bash
NL2SQL_MCP_TOKEN=<token> npx -y -p @hedeqiang/dsh-nl2sql nl2sql-mcp
```

Tools: `list_datasources`, `get_schema`, `query`, `query_metric`, `search_knowledge`, `drill`, `explain_change` (plus `reconcile` / `forecast` when available); resources: the schema of every visible data source. See [docs/mcp.md](docs/mcp.md).

## Security model

- **Read-only queries.** Every statement passes a per-dialect lexer. MySQL and PostgreSQL use read-only transactions. PostgreSQL uses the extended protocol. Elasticsearch and SLS use query APIs. SLS admits a single `SELECT` on the configured Logstore with a row cap and a request timeout.
- **Access policies.** Allow or deny tables, hide or mask columns, and refuse full scans of large tables unless confirmed.
- **Members.** Data source scopes, a viewer role (metric library, verified examples and dashboards only) and row-level rules that are injected into queries — queries that cannot be rewritten safely are refused.
- **Bot replies.** IM replies carry conclusions and data only, no buttons; follow-up analysis (split, why, details, pin) happens in Harness conversations.

The lexer is a first line of defence, not a substitute for database permissions: **always connect with a read-only account.** See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Data and privacy

| What | Where |
|---|---|
| Configuration (data sources, dashboards, knowledge, alerts, members, channels, settings) | `~/.dsh/nl2sql/state.json` |
| Query results, cache, snapshots and logs (history, audit, feedback, deliveries, alerts) | `~/.dsh/nl2sql/results.sqlite` |
| Uploaded files | `~/.dsh/nl2sql/files/` |
| Database passwords, SSH keys, bot secrets | the Harness credential store |

**Settings → Data shown to the model** controls what query data reaches the LLM: nothing, per-column statistics (default; for time series also the first and last point and the change, and for every measure the label of its highest and lowest row) or the first *N* rows. The model is told which of these it sees, so it does not state figures it was not given. Sensitive columns are masked by default. Anything you push to an IM platform leaves your machine.

## Limitations

- Alerts and the daily schema check run inside the Harness process: nothing is checked while Harness is closed; one catch-up run happens after it starts.
- The local page has owner rights and no login; do not expose the Harness web port to untrusted networks.
- Row-level rules apply to IM members; queries with subqueries, CTEs or `UNION` are refused under row-level rules.
- Legacy `.xls` files are not supported (use `.xlsx` or CSV).

## Development

```bash
git clone https://github.com/hedeqiang/dsh-nl2sql.git
cd dsh-nl2sql
pnpm install --ignore-scripts
npm test                        # full suite; local MySQL / PostgreSQL are used when available
npm run test:fast               # unit + UI tests only
node scripts/build-client.mjs   # regenerate lib/client.js after editing client-src/
```

Install your checkout as a linked plugin with **Plugins → Add plugin** and the absolute directory path; re-enable the plugin to load changes. Project layout, conventions and test setup are in [docs/development.md](docs/development.md); an isolated accuracy benchmark lives in [eval/](eval/README.md).

## Contributing

Issues and pull requests are welcome — please read [CONTRIBUTING.md](CONTRIBUTING.md) and follow the [Code of Conduct](CODE_OF_CONDUCT.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE) © hedeqiang
