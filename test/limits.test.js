import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { capJson, capResultText, fitNewest, guardServer, withTimeout } from "../lib/common.js";
import { compactQueryResult } from "../modules/tdengine.js";
import { boundedHeaders } from "../modules/kafka.js";
import createAxios from "../modules/axios.js";
import createTdengine from "../modules/tdengine.js";

// Register a module against a fake server and return its handlers by tool name.
function handlersOf(mod, env = {}) {
  const tools = {};
  mod.register(guardServer({ tool: (name, ...rest) => (tools[name] = rest.at(-1)) }, env));
  return tools;
}

// Local HTTP server; `handle(req, res, body)` answers each request. Returns { url, requests, close }.
async function serve(handle) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push(body);
      handle(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

const textOf = (result) => result.content.map((c) => c.text).join("");

test("withTimeout: resolves in time, rejects with timedOut after", async () => {
  assert.equal(await withTimeout(Promise.resolve(1), 50), 1);
  await assert.rejects(withTimeout(new Promise(() => {}), 20, "late"), (err) => err.timedOut && err.message === "late");
});

test("capJson: arrays keep leading entries, other values become a preview", () => {
  assert.deepEqual(capJson([1, 2], 100), [1, 2]);
  const cut = capJson(["aaaa", "bbbb", "cccc"], 15);
  assert.deepEqual(cut.items, ["aaaa", "bbbb"]);
  assert.equal(cut.totalCount, 3);
  const preview = capJson({ text: "x".repeat(100) }, 20);
  assert.equal(preview.truncated, true);
  assert.equal(preview.preview.length, 20);
});

test("fitNewest: keeps the newest entries that fit, oldest first", () => {
  assert.deepEqual(fitNewest(["aaaa", "bbbb", "cccc"], 100), { entries: ["aaaa", "bbbb", "cccc"], truncated: false });
  assert.deepEqual(fitNewest(["aaaa", "bbbb", "cccc"], 15), { entries: ["bbbb", "cccc"], truncated: true });
  assert.deepEqual(fitNewest(["aaaa"], 3), { entries: [], truncated: true });
});

test("capResultText: cuts text parts to the total and adds a note", () => {
  const result = { content: [{ type: "text", text: "abcdef" }, { type: "text", text: "ghij" }] };
  assert.equal(capResultText(result, 100), result);
  const cut = capResultText(result, 8);
  assert.equal(cut.content[0].text, "abcdef");
  assert.equal(cut.content[1].text, "gh");
  assert.match(cut.content[2].text, /TOOL_MAX_RESPONSE_CHARS=8/);
});

test("guardServer: times out a hung handler, caps a large result, keeps errors as results", async () => {
  const tools = {};
  const guarded = guardServer({ tool: (name, ...rest) => (tools[name] = rest.at(-1)) }, {
    TOOL_TIMEOUT_MS: "30",
    TOOL_MAX_RESPONSE_CHARS: "10"
  });
  guarded.tool("hang", "d", {}, () => new Promise(() => {}));
  guarded.tool("big", "d", {}, async () => ({ content: [{ type: "text", text: "x".repeat(50) }] }));
  guarded.tool("throws", "d", {}, async () => {
    throw new Error("boom");
  });

  const hung = await tools.hang({});
  assert.equal(hung.isError, true);
  assert.match(textOf(hung), /TOOL_TIMEOUT_MS=30.*結果未知/);
  assert.equal((await tools.big({})).content[0].text.length, 10);
  assert.deepEqual(await tools.throws({}), { content: [{ type: "text", text: "boom" }], isError: true });
});

test("boundedHeaders: caps header count and value length", () => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`h${i}`, Buffer.from("v")]));
  const bounded = boundedHeaders(many);
  assert.equal(Object.keys(bounded.headers).length, 50);
  assert.equal(bounded.truncated, true);
  const long = boundedHeaders({ a: "x".repeat(2000) });
  assert.equal(long.headers.a.length, 1000);
  assert.equal(long.truncated, true);
  assert.deepEqual(boundedHeaders(undefined), { headers: {}, truncated: false });
});

test("compactQueryResult: also cuts rows at maxChars", () => {
  const result = { column_meta: [["v"]], data: [["aaaa"], ["bbbb"], ["cccc"]], rows: 3 };
  const cut = compactQueryResult(result, 10, 20);
  assert.deepEqual(cut.rows, [["aaaa"], ["bbbb"]]);
  assert.equal(cut.truncatedBySize, true);
  assert.equal(cut.rowCount, 3);
  assert.equal(compactQueryResult(result, 10).truncated, false);
});

test("call_api_*: whole-request timeout, size cap, write timeout flagged outcomeUnknown", async () => {
  const srv = await serve((req, res) => {
    if (req.url === "/big") {
      res.end("x".repeat(5000));
    } else if (req.url === "/trickle") {
      // A byte every 20 ms: never idle long enough for a socket idle timer.
      res.writeHead(200);
      const timer = setInterval(() => res.write("x"), 20);
      res.on("close", () => clearInterval(timer));
    } else {
      res.end('{"ok":true}');
    }
  });
  try {
    const tools = handlersOf(createAxios({ env: { HTTP_TIMEOUT_MS: "200", HTTP_MAX_CONTENT_BYTES: "1000" } }));
    const ok = JSON.parse(textOf(await tools.call_api_get({ url: `${srv.url}/ok` })));
    assert.deepEqual(ok, { success: true, status: 200, data: { ok: true } });

    const big = JSON.parse(textOf(await tools.call_api_get({ url: `${srv.url}/big` })));
    assert.equal(big.success, false);
    assert.match(big.error, /maxContentLength/);

    const started = Date.now();
    const slow = JSON.parse(textOf(await tools.call_api_get({ url: `${srv.url}/trickle` })));
    assert.equal(slow.success, false);
    assert.match(slow.error, /逾時/);
    assert.ok(Date.now() - started < 2000);
    assert.equal(slow.outcomeUnknown, undefined);

    const post = JSON.parse(textOf(await tools.call_api_post({ url: `${srv.url}/trickle`, body: { a: 1 } })));
    assert.equal(post.outcomeUnknown, true);

    const tooLargeBody = JSON.parse(textOf(await tools.call_api_post({ url: `${srv.url}/ok`, body: { a: "x".repeat(2000) } })));
    assert.equal(tooLargeBody.success, false);
  } finally {
    await srv.close();
  }
});

test("TDengine tools: body size cap, timeout, write row guard", async () => {
  const srv = await serve((req, res, sql) => {
    if (/^SELECT COUNT/.test(sql)) {
      res.end(JSON.stringify({ code: 0, column_meta: [["count(*)"]], data: [[sql.includes("'many'") ? 5000 : 3]], rows: 1 }));
    } else if (/^DELETE/.test(sql)) {
      res.end(JSON.stringify({ code: 0, rows: 3 }));
    } else if (sql.includes("slow")) {
      // never answers
    } else {
      res.end(JSON.stringify({ code: 0, column_meta: [["v"]], data: Array.from({ length: 1000 }, (_, i) => [`row-${i}`]), rows: 1000 }));
    }
  });
  try {
    const tools = handlersOf(
      createTdengine({
        env: {
          TDENGINE_HOST: "127.0.0.1",
          TDENGINE_PORT: String(srv.port),
          TDENGINE_TIMEOUT_MS: "200",
          TDENGINE_MAX_RESPONSE_BYTES: "5000",
          TDENGINE_MAX_WRITE_ROWS: "100"
        }
      })
    );

    const big = await tools.query_tdengine({ sql: "SELECT v FROM t" });
    assert.equal(big.isError, true);
    assert.match(textOf(big), /TDENGINE_MAX_RESPONSE_BYTES/);

    const slow = await tools.query_tdengine({ sql: "SELECT v FROM slow" });
    assert.equal(slow.isError, true);
    assert.match(textOf(slow), /逾時/);

    const refused = await tools.delete_tdengine({ table: "t", where: { tag: "many" } });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /5000 筆/);
    assert.ok(!srv.requests.some((sql) => sql.startsWith("DELETE") && sql.includes("'many'")));

    const deleted = await tools.delete_tdengine({ table: "t", where: { tag: "few" } });
    assert.equal(deleted.isError, undefined);
    assert.ok(srv.requests.some((sql) => sql.startsWith("DELETE") && sql.includes("'few'")));
  } finally {
    await srv.close();
  }
});
