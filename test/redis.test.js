import test from "node:test";
import assert from "node:assert/strict";
import { checkReplySize, classifyCommand, fitEntries, parseCommandInfo, rangeCount } from "../modules/redis.js";

// Shapes of Redis 7 COMMAND INFO replies (as ioredis returns them).
const GET = ["get", 2, ["readonly", "fast"], 1, 1, 1, ["@read", "@string", "@fast"], [], [], []];
const SET = ["set", -3, ["write", "denyoom"], 1, 1, 1, ["@write", "@string", "@slow"], [], [], []];
const PING = ["ping", -1, ["fast"], 0, 0, 0, ["@fast", "@connection"], [], [], []];
const BLPOP = ["blpop", -3, ["write", "blocking"], 1, -2, 1, ["@write", "@list", "@slow", "@blocking"], [], [], []];
const OBJECT = [
  "object", -2, [], 0, 0, 0, ["@slow"], [], [],
  [["object|encoding", 3, ["readonly"], 2, 2, 1, ["@keyspace", "@read", "@slow"], [], [], []]]
];

test("parseCommandInfo: lower-cases flags and categories and indexes subcommands", () => {
  const info = parseCommandInfo(OBJECT);
  assert.equal(info.name, "object");
  assert.deepEqual(info.categories, ["@slow"]);
  assert.deepEqual(info.subcommands.get("object|encoding").flags, ["readonly"]);
  assert.equal(parseCommandInfo(null), null);
});

test("classifyCommand: read and write commands", () => {
  assert.equal(classifyCommand("get", parseCommandInfo(GET)), "read");
  assert.equal(classifyCommand("set", parseCommandInfo(SET)), "write");
  assert.equal(classifyCommand("ping", parseCommandInfo(PING)), "read");
  assert.equal(classifyCommand("object|encoding", parseCommandInfo(OBJECT).subcommands.get("object|encoding")), "read");
});

test("classifyCommand: blocks by category, by name, and unknown commands", () => {
  assert.match(classifyCommand("blpop", parseCommandInfo(BLPOP)).blocked, /@blocking/);
  // Blocked by name even if the server reported harmless categories.
  for (const name of ["keys", "FLUSHALL", "select", "config|get", "eval", "multi", "client|list"]) {
    assert.ok(classifyCommand(name, parseCommandInfo(GET)).blocked, name);
  }
  assert.match(classifyCommand("nope", null).blocked, /未知的指令/);
});

test("fitEntries: keeps the leading entries that fit", () => {
  const entries = ["aaaa", "bbbb", "cccc"]; // each '"xxxx"' = 6 chars
  assert.deepEqual(fitEntries(entries, 100), { entries, truncated: false });
  // [] (2) + 6 + 1 + 6 = 15 fits two entries, a third needs 22.
  assert.deepEqual(fitEntries(entries, 15), { entries: ["aaaa", "bbbb"], truncated: true });
  assert.deepEqual(fitEntries(entries, 3), { entries: [], truncated: true });
});

test("rangeCount: LRANGE / ZRANGE index ranges", () => {
  assert.equal(rangeCount(0, -1, 10), 10);
  assert.equal(rangeCount(0, 4, 10), 5);
  assert.equal(rangeCount(-3, -1, 10), 3);
  assert.equal(rangeCount(5, 100, 10), 5);
  assert.equal(rangeCount(-100, 2, 10), 3);
  assert.equal(rangeCount(8, 2, 10), 0);
  assert.equal(rangeCount(0, -1, 0), 0);
  assert.equal(rangeCount("x", 2, 10), 0);
});

test("checkReplySize: refuses reads that would return too much", async () => {
  const sizes = { big: 5000, small: 10 };
  const opts = { maxEntries: 1000, maxChars: 100, size: async (_cmd, key) => sizes[key] ?? 0 };
  const check = (name, args) => checkReplySize(name, args, opts);

  assert.equal(await check("hgetall", ["small"]), null);
  assert.match(await check("hgetall", ["big"]), /5000/);
  assert.match(await check("smembers", ["big"]), /上限 1000/);
  assert.equal(await check("lrange", ["big", 0, 99]), null);
  assert.ok(await check("lrange", ["big", 0, -1]));
  assert.ok(await check("zrange", ["big", "0", "-1", "WITHSCORES"]));
  assert.equal(await check("zrange", ["big", "-10", "-1"]), null);
  assert.ok(await check("zrange", ["big", "0", "+inf", "BYSCORE"]));
  assert.equal(await check("zrange", ["big", "0", "+inf", "byscore", "limit", "0", "50"]), null);
  assert.ok(await check("zrangebyscore", ["big", "0", "+inf", "LIMIT", "0", "-1"]));
  assert.ok(await check("xrange", ["s", "-", "+"]));
  assert.equal(await check("xrange", ["s", "-", "+", "COUNT", "10"]), null);
  assert.ok(await check("sunion", ["small", "big"]));
  assert.equal(await check("sinter", ["small", "big"]), null);
  assert.ok(await check("srandmember", ["big", "-2000"]));
  assert.ok(await check("hscan", ["big", "0", "COUNT", "100000"]));
  assert.equal(await check("hscan", ["big", "0"]), null);
  assert.match(await check("get", ["big"]), /字串長度/);
  assert.equal(await check("get", ["small"]), null);
  assert.equal(await check("hget", ["big", "f"]), null);
});
