import { z } from "zod";
import { createSshForwardTunnel, getSshConfigFromEnv, useSshTunnel } from "../lib/ssh-tunnel.js";
import { closeTunnel, errorResult, jsonResult, lazy, parseBooleanFlag, positiveInt, writeTimeoutMessage } from "../lib/common.js";
import { requireEntries, sqlRecordSchema, toSafeIdentifier } from "../lib/sql.js";

const DEFAULT_MAX_ROWS = 500;
const DEFAULT_MAX_ROWS_LIMIT = 5000;
const DEFAULT_MAX_RESPONSE_CHARS = 100000;
const DEFAULT_MAX_RESPONSE_BYTES = 20000000;
const DEFAULT_MAX_WRITE_ROWS = 1000;

export function toSqlLiteral(value) {
  if (value === null) {
    return "NULL";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid number literal: ${value}`);
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  const escaped = String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `'${escaped}'`;
}

const READ_ONLY_PREFIX = /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i;

export function assertReadOnlyQuery(sql) {
  const trimmedSql = String(sql || "").trim();
  if (!trimmedSql) {
    throw new Error("SQL 不可為空");
  }

  // Allow only read-only SQL to prevent bypassing write-operation controls via query_tdengine.
  if (!READ_ONLY_PREFIX.test(trimmedSql)) {
    throw new Error("Operation not allowed: query_tdengine only allows read-only SQL");
  }

  // Refuse multiple statements: a ";" outside string literals is only allowed at the very end.
  const withoutLiterals = trimmedSql.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`/g, "");
  if (/;\s*\S/.test(withoutLiterals)) {
    throw new Error("Operation not allowed: query_tdengine 只能執行單一 SQL 語句");
  }
}

// Compact a TDengine REST result ({ code, column_meta, data, rows }) to the query_mysql shape:
// one column-name list plus row arrays, capped at maxRows rows and maxChars of row JSON
// (truncatedBySize: true). rowCount is the full row count. Anything without a data array is
// returned unchanged.
export function compactQueryResult(result, maxRows, maxChars = Infinity) {
  if (!result || !Array.isArray(result.data)) {
    return result;
  }
  const columns = Array.isArray(result.column_meta)
    ? result.column_meta.map((meta) => (Array.isArray(meta) ? meta[0] : meta?.name))
    : result.head;
  const rowCount = typeof result.rows === "number" ? result.rows : result.data.length;
  const rows = [];
  let size = 2; // "[]"
  for (const row of result.data.slice(0, maxRows)) {
    size += JSON.stringify(row).length + (rows.length > 0 ? 1 : 0);
    if (size > maxChars) {
      return {
        columns,
        rows,
        rowCount,
        truncated: true,
        truncatedBySize: true,
        hint: "Result exceeded the size limit: select fewer columns or add a smaller LIMIT."
      };
    }
    rows.push(row);
  }
  return { columns, rows, rowCount, truncated: result.data.length > maxRows };
}

// Read a fetch Response body as text, giving up once it passes maxBytes: TDengine REST sends the
// whole result set in one reply, so an unbounded SELECT would otherwise be buffered in full.
export async function readBodyLimited(response, maxBytes) {
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`TDengine 回應超過 ${maxBytes} bytes（TDENGINE_MAX_RESPONSE_BYTES），已停止讀取：請在 SQL 加上 LIMIT 或縮小時間範圍`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function buildWhereClause(where) {
  return requireEntries(where, "where")
    .map(([column, value]) => {
      const safeColumn = toSafeIdentifier(column);
      if (value === null) {
        return `${safeColumn} IS NULL`;
      }
      return `${safeColumn} = ${toSqlLiteral(value)}`;
    })
    .join(" AND ");
}

export default function create({ env }) {
  const {
    TDENGINE_HOST = "127.0.0.1",
    TDENGINE_PORT = "6041",
    TDENGINE_USER = "root",
    TDENGINE_PASSWORD = "taosdata",
    TDENGINE_TIMEOUT_MS,
    TDENGINE_MAX_ROWS,
    TDENGINE_MAX_ROWS_LIMIT,
    TDENGINE_MAX_RESPONSE_CHARS,
    TDENGINE_MAX_RESPONSE_BYTES,
    TDENGINE_MAX_WRITE_ROWS,
    TDENGINE_QUERY_OPERATION = "true",
    TDENGINE_INSERT_OPERATION = "true",
    TDENGINE_UPDATE_OPERATION = "true",
    TDENGINE_DELETE_OPERATION = "true"
  } = env;

  const operationAccess = {
    query: parseBooleanFlag(TDENGINE_QUERY_OPERATION, true),
    insert: parseBooleanFlag(TDENGINE_INSERT_OPERATION, true),
    update: parseBooleanFlag(TDENGINE_UPDATE_OPERATION, true),
    delete: parseBooleanFlag(TDENGINE_DELETE_OPERATION, true)
  };

  // Whole request, body download included. Writes that time out are reported as "outcome unknown".
  const timeoutMs = positiveInt(TDENGINE_TIMEOUT_MS, 120000);
  const maxRowsLimit = positiveInt(TDENGINE_MAX_ROWS_LIMIT, DEFAULT_MAX_ROWS_LIMIT);
  const defaultMaxRows = Math.min(positiveInt(TDENGINE_MAX_ROWS, DEFAULT_MAX_ROWS), maxRowsLimit);
  const maxResponseChars = positiveInt(TDENGINE_MAX_RESPONSE_CHARS, DEFAULT_MAX_RESPONSE_CHARS);
  const maxResponseBytes = positiveInt(TDENGINE_MAX_RESPONSE_BYTES, DEFAULT_MAX_RESPONSE_BYTES);
  // update / delete are refused when more rows than this match.
  const maxWriteRows = positiveInt(TDENGINE_MAX_WRITE_ROWS, DEFAULT_MAX_WRITE_ROWS);
  const headers = {
    Authorization: `Basic ${Buffer.from(`${TDENGINE_USER}:${TDENGINE_PASSWORD}`).toString("base64")}`,
    // TDengine REST API expects a raw SQL string with text/plain content type.
    "Content-Type": "text/plain"
  };

  // REST endpoint (through an SSH tunnel when configured), resolved on first use.
  const getEndpoint = lazy(async () => {
    const tdenginePort = parseInt(TDENGINE_PORT, 10);
    const sshConfig = getSshConfigFromEnv(env, "TDENGINE");
    let target = { host: TDENGINE_HOST, port: tdenginePort };

    if (useSshTunnel(sshConfig)) {
      target = await createSshForwardTunnel({
        sshConfig,
        dstAddr: TDENGINE_HOST,
        dstPort: tdenginePort,
        // Tunnel died: forget the endpoint so the next query builds a new tunnel.
        onClose: () => {
          getEndpoint.reset();
          closeTunnel(target);
        }
      });
      console.error(`✅ TDengine 已就緒（經 SSH 通道，jump hops: ${sshConfig.jumps.length}）`);
    } else {
      console.error(`✅ TDengine 已就緒（直連 ${TDENGINE_HOST}:${tdenginePort}）`);
    }
    return { ...target, url: `http://${target.host}:${target.port}/rest/sql` };
  });

  async function queryTDengine(sql, { write = false } = {}) {
    const { url } = await getEndpoint();
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: sql,
        signal: AbortSignal.timeout(timeoutMs)
      });

      const text = await readBodyLimited(response, maxResponseBytes);
      if (!response.ok) {
        throw new Error(`TDengine query failed: ${response.status} ${response.statusText}\n${text.slice(0, 2000)}`);
      }
      return JSON.parse(text);
    } catch (err) {
      if (err.name === "TimeoutError") {
        throw new Error(write ? writeTimeoutMessage("TDengine 寫入", timeoutMs) : `TDengine 查詢逾時（${timeoutMs} ms）：請加上 LIMIT 或縮小時間範圍`);
      }
      throw err;
    }
  }

  // Refuse an update / delete whose WHERE matches more than maxWriteRows rows.
  async function assertWriteRows(safeTable, whereClause) {
    const result = await queryTDengine(`SELECT COUNT(*) FROM ${safeTable} WHERE ${whereClause}`);
    const count = Number(result?.data?.[0]?.[0] ?? 0);
    if (count > maxWriteRows) {
      throw new Error(`符合條件的資料有 ${count} 筆，超過單次寫入上限 ${maxWriteRows}（TDENGINE_MAX_WRITE_ROWS），未執行：請縮小 WHERE 條件`);
    }
  }

  // Wrap a handler: JSON result on success, isError text on failure.
  const handle = (fn) => async (params) => {
    try {
      return jsonResult(await fn(params));
    } catch (error) {
      return errorResult(`Error: ${error.message}`);
    }
  };

  return {
    info: { name: "tdengine-tools", version: "1.0.0" },
    warmup: getEndpoint,

    async close() {
      closeTunnel(getEndpoint.current());
    },

    register(server) {
      // Tools turned off with TDENGINE_*_OPERATION=false are not registered at all, so they
      // cost no context and the model never tries them.
      if (operationAccess.query) {
        server.tool(
          "query_tdengine",
          "Run a read-only SQL statement (SELECT / SHOW / DESCRIBE / EXPLAIN, single statement) through the TDengine REST API. Returns { columns, rows, rowCount, truncated }: each row is an array in column order, at most maxRows rows are returned and rowCount is the total row count of the result. " +
            `Rows are also cut at ${maxResponseChars} chars of JSON (truncatedBySize: true). TDengine sends the whole result at once: a reply over ${maxResponseBytes} bytes or a query over ${timeoutMs} ms fails, so always add LIMIT.`,
          {
            sql: z.string(),
            maxRows: z
              .number()
              .int()
              .positive()
              .max(maxRowsLimit)
              .optional()
              .describe(`Rows to return (default ${defaultMaxRows}, max ${maxRowsLimit}); use LIMIT in the SQL to avoid fetching more`)
          },
          handle(async ({ sql, maxRows = defaultMaxRows }) => {
            assertReadOnlyQuery(sql);
            return compactQueryResult(await queryTDengine(sql), maxRows, maxResponseChars);
          })
        );
      }

      if (operationAccess.insert) {
        server.tool(
          "insert_tdengine",
          "Insert one row (data: column -> value) into a TDengine table. Returns the raw TDengine REST response.",
          {
            table: z.string(),
            data: sqlRecordSchema
          },
          handle(async ({ table, data }) => {
            const entries = requireEntries(data, "data");
            const columns = entries.map(([column]) => toSafeIdentifier(column)).join(", ");
            const values = entries.map(([, value]) => toSqlLiteral(value)).join(", ");
            return queryTDengine(`INSERT INTO ${toSafeIdentifier(table)} (${columns}) VALUES (${values})`, { write: true });
          })
        );
      }

      if (operationAccess.update) {
        server.tool(
          "update_tdengine",
          `Run UPDATE table SET data WHERE where (all where columns ANDed with =, null means IS NULL; where must be non-empty). Refused when more than ${maxWriteRows} rows match. Returns the raw TDengine REST response.`,
          {
            table: z.string(),
            data: sqlRecordSchema,
            where: sqlRecordSchema
          },
          handle(async ({ table, data, where }) => {
            const setClause = requireEntries(data, "data")
              .map(([column, value]) => `${toSafeIdentifier(column)} = ${toSqlLiteral(value)}`)
              .join(", ");
            const safeTable = toSafeIdentifier(table);
            const whereClause = buildWhereClause(where);
            await assertWriteRows(safeTable, whereClause);
            return queryTDengine(`UPDATE ${safeTable} SET ${setClause} WHERE ${whereClause}`, { write: true });
          })
        );
      }

      if (operationAccess.delete) {
        server.tool(
          "delete_tdengine",
          `Delete every row matching where (all columns ANDed with =, null means IS NULL; where must be non-empty) from a TDengine table. Refused when more than ${maxWriteRows} rows match. Returns the raw TDengine REST response.`,
          {
            table: z.string(),
            where: sqlRecordSchema
          },
          handle(async ({ table, where }) => {
            const safeTable = toSafeIdentifier(table);
            const whereClause = buildWhereClause(where);
            await assertWriteRows(safeTable, whereClause);
            return queryTDengine(`DELETE FROM ${safeTable} WHERE ${whereClause}`, { write: true });
          })
        );
      }
    }
  };
}
