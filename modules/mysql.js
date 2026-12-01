import { z } from "zod";
import mysql from "mysql2/promise";
import { createSshForwardTunnel, getSshConfigFromEnv, useSshTunnel } from "../lib/ssh-tunnel.js";
import { capJson, closeTunnel, errorResult, jsonResult, lazy, parseBooleanFlag, positiveInt, writeTimeoutMessage } from "../lib/common.js";
import { requireEntries, sqlRecordSchema, toSafeIdentifier } from "../lib/sql.js";

const READ_ONLY_PREFIX = /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i;
const DEFAULT_MAX_ROWS = 500;
const DEFAULT_MAX_ROWS_LIMIT = 5000;
const DEFAULT_MAX_RESPONSE_CHARS = 100000;
const DEFAULT_MAX_WRITE_ROWS = 1000;

export function buildWhereClause(where) {
  const clauses = [];
  const params = [];

  for (const [column, value] of requireEntries(where, "where")) {
    const safeColumn = toSafeIdentifier(column);
    if (value === null) {
      clauses.push(`${safeColumn} IS NULL`);
    } else {
      clauses.push(`${safeColumn} = ?`);
      params.push(value);
    }
  }

  return { clause: clauses.join(" AND "), params };
}

export function assertReadOnlyQuery(sql) {
  const trimmedSql = String(sql || "").trim();
  if (!trimmedSql) {
    throw new Error("SQL 不可為空");
  }

  // Allow only read-only SQL to prevent bypassing write-operation controls via query_mysql.
  if (!READ_ONLY_PREFIX.test(trimmedSql)) {
    throw new Error("Operation not allowed: query_mysql only allows read-only SQL");
  }
}

// Run a statement on a pooled connection and stop reading once maxRows + 1 rows have arrived or
// the rows' JSON would pass maxChars, instead of buffering the whole result set like pool.query()
// does. Resolves to { fields, rows, truncated } for a result set, or { okPacket } for a
// non-result-set reply (INSERT / UPDATE / DELETE).
// mysql2 cannot cancel a running query, so a truncated read destroys the connection (the
// pool replaces it); otherwise the connection is released back to the pool.
// A statement still running after timeoutMs is rejected with timeoutMessage; its connection is
// destroyed and the statement is stopped on the server with KILL QUERY (closing the socket alone
// leaves it running).
function runQuery(corePool, { sql, values, maxRows = Infinity, maxChars = Infinity, timeoutMs, timeoutMessage }) {
  return new Promise((resolve, reject) => {
    corePool.getConnection((connErr, conn) => {
      if (connErr) {
        reject(connErr);
        return;
      }

      let settled = false;
      let fields;
      let okPacket;
      const rows = [];
      let chars = 2; // "[]"

      const onConnError = (err) => finish(reject, err, true);
      const finish = (settle, value, destroy = false) => {
        if (settled) return;
        settled = true;
        conn.removeListener("error", onConnError);
        if (destroy) {
          clearTimeout(query?.queryTimeout); // Destroyed mid-query: its timeout timer stays armed otherwise.
          conn.destroy();
          conn.stream?.destroy(); // Hard-close the socket so the server stops sending rows.
        } else {
          conn.release();
        }
        settle(value);
      };

      // A fatal connection error is reported on the connection, not on a callback-less query.
      conn.once("error", onConnError);

      let query;
      try {
        query = conn.query({ sql, rowsAsArray: true, timeout: timeoutMs }, values);
      } catch (err) {
        finish(reject, err);
        return;
      }

      query.on("fields", (f) => {
        fields = f;
      });
      query.on("result", (row) => {
        if (settled) return;
        if (!fields) {
          okPacket = row; // Not a result set (e.g. OK packet).
          return;
        }
        chars += JSON.stringify(row).length + (rows.length > 0 ? 1 : 0);
        if (chars > maxChars) {
          finish(resolve, { fields, rows, truncated: true, truncatedBySize: true }, true);
          return;
        }
        rows.push(row);
        if (rows.length > maxRows) {
          finish(resolve, { fields, rows: rows.slice(0, maxRows), truncated: true }, true);
        }
      });
      query.on("error", (err) => {
        // A query cut short by finish(..., true) never completes, so its timer can still fire
        // later: ignore that instead of killing a thread id that is gone or reused.
        if (settled) return;
        if (err.code !== "PROTOCOL_SEQUENCE_TIMEOUT") {
          finish(reject, err);
          return;
        }
        const threadId = conn.threadId;
        finish(reject, new Error(timeoutMessage), true);
        if (threadId != null) {
          corePool.query(`KILL QUERY ${Number(threadId)}`, (killErr) => {
            if (killErr) console.error(`❌ KILL QUERY ${threadId} failed: ${killErr.message}`);
          });
        }
      });
      query.on("end", () =>
        finish(resolve, fields ? { fields, rows, truncated: false } : { okPacket })
      );
    });
  });
}

export default function create({ env }) {
  const {
    MYSQL_HOST = "127.0.0.1",
    MYSQL_PORT = "3306",
    MYSQL_USER,
    MYSQL_PASSWORD,
    MYSQL_DATABASE,
    MYSQL_MAX_ROWS,
    MYSQL_MAX_ROWS_LIMIT,
    MYSQL_MAX_RESPONSE_CHARS,
    MYSQL_MAX_WRITE_ROWS,
    MYSQL_QUERY_TIMEOUT_MS = "60000",
    MYSQL_QUERY_OPERATION = "true",
    MYSQL_INSERT_OPERATION = "true",
    MYSQL_UPDATE_OPERATION = "true",
    MYSQL_DELETE_OPERATION = "true"
  } = env;

  const operationAccess = {
    query: parseBooleanFlag(MYSQL_QUERY_OPERATION, true),
    insert: parseBooleanFlag(MYSQL_INSERT_OPERATION, true),
    update: parseBooleanFlag(MYSQL_UPDATE_OPERATION, true),
    delete: parseBooleanFlag(MYSQL_DELETE_OPERATION, true)
  };

  const maxRowsLimit = positiveInt(MYSQL_MAX_ROWS_LIMIT, DEFAULT_MAX_ROWS_LIMIT);
  const defaultMaxRows = Math.min(positiveInt(MYSQL_MAX_ROWS, DEFAULT_MAX_ROWS), maxRowsLimit);
  const maxResponseChars = positiveInt(MYSQL_MAX_RESPONSE_CHARS, DEFAULT_MAX_RESPONSE_CHARS);
  // Upper bound on rows one insert / update / delete call may touch (batch insert size included).
  const maxWriteRows = positiveInt(MYSQL_MAX_WRITE_ROWS, DEFAULT_MAX_WRITE_ROWS);
  // Every statement, reads and writes, is stopped with KILL QUERY after this long. A single
  // statement is atomic (InnoDB rolls a killed one back), but the kill can race the commit, so a
  // timed-out write is reported as "outcome unknown".
  const queryTimeoutMs = positiveInt(MYSQL_QUERY_TIMEOUT_MS, 60000);

  const corePool = async () => (await getDb()).pool.pool;
  const write = async (sql, values) =>
    (
      await runQuery(await corePool(), {
        sql,
        values,
        timeoutMs: queryTimeoutMs,
        timeoutMessage: writeTimeoutMessage("MySQL 寫入", queryTimeoutMs)
      })
    ).okPacket;

  // Number of rows matching WHERE, refused when over maxWriteRows (so update_mysql never
  // rewrites a whole table by mistake).
  async function assertWriteRows(safeTable, whereClause, params) {
    const { rows } = await runQuery(await corePool(), {
      sql: `SELECT COUNT(*) FROM ${safeTable} WHERE ${whereClause}`,
      values: params,
      timeoutMs: queryTimeoutMs,
      timeoutMessage: `計算符合筆數逾時（${queryTimeoutMs} ms），未執行寫入：請縮小 WHERE 條件`
    });
    const count = Number(rows[0]?.[0] ?? 0);
    if (count > maxWriteRows) {
      throw new Error(`符合條件的資料有 ${count} 筆，超過單次寫入上限 ${maxWriteRows}（MYSQL_MAX_WRITE_ROWS），未執行：請縮小 WHERE 條件`);
    }
    return count;
  }

  // Drop a pool whose SSH tunnel died; the next tool call builds a new tunnel and pool.
  function discard(ctx) {
    getDb.reset();
    ctx.pool?.end().catch(() => {});
    closeTunnel(ctx.target);
  }

  // Connection pool (and SSH tunnel) are created on first use and shared by all sessions.
  const getDb = lazy(async () => {
    if (!MYSQL_USER || !MYSQL_DATABASE) {
      throw new Error("請在 .env 或環境變數中設定 MYSQL_USER、MYSQL_DATABASE（MYSQL_PASSWORD 可為空）");
    }

    const mysqlPort = parseInt(MYSQL_PORT, 10);
    const sshConfig = getSshConfigFromEnv(env, "MYSQL");
    const ctx = { target: { host: MYSQL_HOST, port: mysqlPort } };

    if (useSshTunnel(sshConfig)) {
      ctx.target = await createSshForwardTunnel({
        sshConfig,
        dstAddr: MYSQL_HOST,
        dstPort: mysqlPort,
        onClose: () => discard(ctx)
      });
      console.error(`✅ MySQL 已就緒（經 SSH 通道，jump hops: ${sshConfig.jumps.length}）`);
    } else {
      console.error(`✅ MySQL 已就緒（直連 ${MYSQL_HOST}:${mysqlPort}）`);
    }

    ctx.pool = mysql.createPool({
      host: ctx.target.host,
      port: ctx.target.port,
      user: MYSQL_USER,
      password: MYSQL_PASSWORD,
      database: MYSQL_DATABASE,
      connectionLimit: 5,
      // TCP keepalive, and drop idle connections before a server / NAT timeout kills them,
      // so a query after a quiet period doesn't land on a dead socket.
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      maxIdle: 2,
      idleTimeout: 60000
    });
    return ctx;
  });

  // Batch insert as one multi-row INSERT, so the batch is all-or-nothing. Every row must have
  // the same columns as the first. Uses query() with "VALUES ?" (client-side escaping) instead
  // of execute(), which caps a prepared statement at 65535 placeholders.
  async function insertRows(table, rows) {
    const columns = requireEntries(rows[0], "data[0]").map(([column]) => column);
    const columnKey = [...columns].sort().join(",");
    const values = rows.map((row, i) => {
      if (Object.keys(row).sort().join(",") !== columnKey) {
        throw new Error(`data[${i}] 的欄位與 data[0] 不同，batch insert 每筆欄位必須相同（${columns.join(", ")}）`);
      }
      return columns.map((column) => row[column]);
    });

    const sql = `INSERT INTO ${toSafeIdentifier(table)} (${columns.map(toSafeIdentifier).join(", ")}) VALUES ?`;
    const result = await write(sql, [values]);

    return {
      message: "batch insert success",
      affectedRows: result.affectedRows,
      // For a multi-row INSERT MySQL reports the AUTO_INCREMENT id of the first row.
      firstInsertId: result.insertId
    };
  }

  return {
    info: { name: "mysql-tools", version: "2.0.0" },
    warmup: getDb,

    async close() {
      const ctx = getDb.current();
      if (ctx) {
        await ctx.pool.end().catch(() => {});
        closeTunnel(ctx.target);
      }
    },

    register(server) {
      // Tools turned off with MYSQL_*_OPERATION=false are not registered at all, so they
      // cost no context and the model never tries them.
      if (operationAccess.query) {
        server.tool(
          "query_mysql",
          "Run a read-only SQL statement (SELECT / SHOW / DESCRIBE / EXPLAIN). Returns { columns, rows, rowCount, truncated }: each row is an array in column order. " +
            `Reading stops after maxRows rows or once the rows pass ${maxResponseChars} chars of JSON (truncatedBySize: true); rowCount is the number of rows returned and truncated: true means more rows exist. ` +
            `A query running longer than ${queryTimeoutMs} ms is cancelled.`,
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
          async ({ sql, maxRows = defaultMaxRows }) => {
            assertReadOnlyQuery(sql);
            // Arrays + one column list instead of one object per row: column names are
            // not repeated on every row (roughly half the size for wide results).
            // Streams rows and stops after maxRows + 1 or the size limit, so a huge result is never buffered.
            const result = await runQuery(await corePool(), {
              sql,
              maxRows,
              maxChars: maxResponseChars,
              timeoutMs: queryTimeoutMs,
              timeoutMessage: `Query timed out after ${queryTimeoutMs} ms (MYSQL_QUERY_TIMEOUT_MS); add a LIMIT or narrow the WHERE`
            });
            if (!result.fields) {
              return jsonResult(capJson(result.okPacket, maxResponseChars)); // Not a result set (e.g. EXPLAIN variants returning OK packets).
            }
            const out = {
              columns: result.fields.map((f) => f.name),
              rows: result.rows,
              rowCount: result.rows.length,
              truncated: result.truncated
            };
            if (result.truncatedBySize) {
              out.truncatedBySize = true;
              out.hint = "Result exceeded the size limit: select fewer columns or add a smaller LIMIT.";
            }
            return jsonResult(out);
          }
        );
      }

      if (operationAccess.insert) {
        server.tool(
          "insert_mysql",
          `Insert one row (data: object) or a batch of up to ${maxWriteRows} rows (data: array of objects with the same columns) in one INSERT statement.`,
          {
            table: z.string(),
            data: z.union([sqlRecordSchema, z.array(sqlRecordSchema).min(1).max(maxWriteRows)])
          },
          async ({ table, data }) => {
            if (Array.isArray(data)) {
              return jsonResult(await insertRows(table, data));
            }

            const entries = requireEntries(data, "data");
            const columns = entries.map(([column]) => toSafeIdentifier(column)).join(", ");
            const placeholders = entries.map(() => "?").join(", ");

            const sql = `INSERT INTO ${toSafeIdentifier(table)} (${columns}) VALUES (${placeholders})`;
            const result = await write(sql, entries.map(([, value]) => value));

            return jsonResult({
              message: "insert success",
              affectedRows: result.affectedRows,
              insertId: result.insertId
            });
          }
        );
      }

      if (operationAccess.update) {
        server.tool(
          "update_mysql",
          "Run UPDATE table SET data WHERE where (all where columns ANDed with =, null means IS NULL; where must be non-empty). " +
            `Refused when more than ${maxWriteRows} rows match. Returns affectedRows and changedRows.`,
          {
            table: z.string(),
            data: sqlRecordSchema,
            where: sqlRecordSchema
          },
          async ({ table, data, where }) => {
            const dataEntries = requireEntries(data, "data");
            // A null placeholder value is sent as SQL NULL, so SET needs no special case.
            const setClause = dataEntries.map(([column]) => `${toSafeIdentifier(column)} = ?`).join(", ");
            const { clause: whereClause, params: whereParams } = buildWhereClause(where);

            const safeTable = toSafeIdentifier(table);
            try {
              await assertWriteRows(safeTable, whereClause, whereParams);
            } catch (err) {
              return errorResult(err.message);
            }
            // LIMIT keeps the bound even if rows were added between the count and the update.
            const sql = `UPDATE ${safeTable} SET ${setClause} WHERE ${whereClause} LIMIT ${maxWriteRows}`;
            const result = await write(sql, [...dataEntries.map(([, value]) => value), ...whereParams]);

            return jsonResult({
              message: "update success",
              affectedRows: result.affectedRows,
              changedRows: result.changedRows
            });
          }
        );
      }

      if (operationAccess.delete) {
        server.tool(
          "delete_mysql",
          `Run DELETE FROM table WHERE where LIMIT limit (where columns ANDed with =, null means IS NULL; where must be non-empty; limit defaults to 1 row, max ${maxWriteRows}).`,
          {
            table: z.string(),
            where: sqlRecordSchema,
            limit: z.number().int().positive().max(maxWriteRows).optional()
          },
          async ({ table, where, limit }) => {
            const safeTable = toSafeIdentifier(table);
            const { clause: whereClause, params } = buildWhereClause(where);
            const safeLimit = limit ?? 1;
            const sql = `DELETE FROM ${safeTable} WHERE ${whereClause} LIMIT ${safeLimit}`;
            const result = await write(sql, params);

            return jsonResult({
              message: "delete success",
              affectedRows: result.affectedRows
            });
          }
        );
      }
    }
  };
}
