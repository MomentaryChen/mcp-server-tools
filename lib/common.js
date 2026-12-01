import fs from "fs";
import dotenv from "dotenv";

// Parse an env file into a plain object (does not touch process.env).
export function loadEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {};
  }
  return dotenv.parse(fs.readFileSync(filePath));
}

export function parseBooleanFlag(value, defaultValue = true) {
  if (value == null || String(value).trim() === "") {
    return defaultValue;
  }

  const normalized = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "n", "off"].includes(normalized)) {
    return false;
  }
  return defaultValue;
}

// Memoize an async factory. A failed attempt is forgotten so the next call retries.
// `get.current()` returns the resolved value, or undefined if not ready yet.
// `get.reset()` forgets the value (e.g. after its SSH tunnel dropped) so the next call rebuilds it.
export function lazy(factory) {
  let promise = null;
  let value;

  const get = () => {
    if (!promise) {
      const attempt = Promise.resolve()
        .then(factory)
        .then(
          (result) => {
            if (promise === attempt) value = result;
            return result;
          },
          (err) => {
            if (promise === attempt) promise = null;
            throw err;
          }
        );
      promise = attempt;
    }
    return promise;
  };

  get.current = () => value;
  get.reset = () => {
    promise = null;
    value = undefined;
  };
  return get;
}

// Close a tunnel from createSshForwardTunnel. The SSH connections are ended explicitly:
// server.close() alone waits for every forwarded socket (e.g. pooled DB connections) to close.
export function closeTunnel(tunnelTarget) {
  for (const tunnelServer of tunnelTarget?.tunnelServers ?? []) {
    try {
      tunnelServer.close();
    } catch {
      // Ignore close errors on shutdown.
    }
  }
  for (const connection of tunnelTarget?.sshConnections ?? []) {
    try {
      connection.end();
    } catch {
      // Ignore close errors on shutdown.
    }
  }
}

// MCP tool results. JSON is compact: indentation costs the model tokens and adds nothing
// (pretty-printing a 200-row TDengine result nearly doubles its size).
export const textResult = (text) => ({ content: [{ type: "text", text }] });
export const jsonResult = (value) => textResult(JSON.stringify(value));
export const errorResult = (text) => ({ ...textResult(text), isError: true });

// Fixed-capacity FIFO: O(1) push, oldest entries are overwritten when full.
// (Array#shift on a full 10k-entry buffer is O(n) per incoming message.)
export class RingBuffer {
  constructor(capacity) {
    this.capacity = capacity;
    this.clear();
  }

  get length() {
    return this.size;
  }

  push(item) {
    this.items[(this.start + this.size) % this.capacity] = item;
    if (this.size < this.capacity) {
      this.size++;
    } else {
      this.start = (this.start + 1) % this.capacity;
    }
  }

  // The newest `limit` items that pass `predicate`, oldest first. Scans from the
  // newest end and stops early, so it never copies the whole buffer.
  latest(limit, predicate) {
    const out = [];
    for (let i = this.size - 1; i >= 0 && out.length < limit; i--) {
      const item = this.items[(this.start + i) % this.capacity];
      if (!predicate || predicate(item)) out.push(item);
    }
    return out.reverse();
  }

  clear() {
    const removed = this.size ?? 0;
    this.items = new Array(this.capacity);
    this.start = 0;
    this.size = 0;
    return removed;
  }
}

// Copy of record with record[field] cut to maxChars; a cut value adds `${field}Truncated: true`
// and `${field}Length` (original length). Records within the limit are returned as-is.
export function truncateField(record, field, maxChars) {
  const value = record?.[field];
  if (typeof value !== "string" || value.length <= maxChars) {
    return record;
  }
  return {
    ...record,
    [field]: value.slice(0, maxChars),
    [`${field}Truncated`]: true,
    [`${field}Length`]: value.length
  };
}

// Positive integer from an env value, or the fallback when unset / invalid.
export function positiveInt(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Reject with `message` (an Error with timedOut: true) when `promise` has not settled within ms.
// Nothing is cancelled: the operation keeps running, so callers that write must say the outcome
// is unknown and must not label it a failure.
export function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(message ?? `逾時（${ms} ms）`), { timedOut: true })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Message for a write that ran out of time: it may still have been applied.
export const writeTimeoutMessage = (what, ms) =>
  `${what}逾時（${ms} ms）：結果未知，可能已經或仍會生效。請先查詢確認，不要直接重試`;

// JSON of value within maxChars. An array keeps its leading entries that fit and becomes
// { items, truncated: true, returnedCount, totalCount }; anything else becomes a cut preview.
export function capJson(value, maxChars) {
  const json = JSON.stringify(value ?? null);
  if (json.length <= maxChars) return value;
  if (Array.isArray(value)) {
    const items = [];
    let size = 2;
    for (const entry of value) {
      size += JSON.stringify(entry).length + (items.length > 0 ? 1 : 0);
      if (size > maxChars) break;
      items.push(entry);
    }
    return { items, truncated: true, returnedCount: items.length, totalCount: value.length, maxChars };
  }
  return { truncated: true, totalChars: json.length, preview: json.slice(0, maxChars) };
}

// The newest entries of an oldest-first list whose JSON fits in maxChars, still oldest first.
// Returns { entries, truncated }.
export function fitNewest(list, maxChars) {
  let size = 2;
  let start = list.length;
  while (start > 0) {
    const next = size + JSON.stringify(list[start - 1]).length + (start < list.length ? 1 : 0);
    if (next > maxChars) break;
    size = next;
    start--;
  }
  return { entries: list.slice(start), truncated: start > 0 };
}

export const DEFAULT_TOOL_TIMEOUT_MS = 300000;
export const DEFAULT_TOOL_MAX_RESPONSE_CHARS = 3000000;

// Cut the text content of a tool result to maxChars in all.
export function capResultText(result, maxChars) {
  if (!Array.isArray(result?.content)) return result;
  let left = maxChars;
  let cut = false;
  const content = result.content.map((part) => {
    if (part?.type !== "text" || typeof part.text !== "string") return part;
    if (part.text.length <= left) {
      left -= part.text.length;
      return part;
    }
    cut = true;
    const text = part.text.slice(0, Math.max(0, left));
    left = 0;
    return { ...part, text };
  });
  if (!cut) return result;
  content.push({ type: "text", text: `\n[已截斷：回應超過 TOOL_MAX_RESPONSE_CHARS=${maxChars} 字元]` });
  return { ...result, content };
}

// Backstop for every tool of a module: a call that runs past TOOL_TIMEOUT_MS returns an error
// (the operation itself is not cancelled, so its outcome is unknown), and a result over
// TOOL_MAX_RESPONSE_CHARS is cut. Modules keep their own, tighter limits; these sit above them.
// Returns an object with the same tool() as `server` that wraps each handler.
export function guardServer(server, env = {}) {
  const timeoutMs = positiveInt(env.TOOL_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS);
  const maxChars = positiveInt(env.TOOL_MAX_RESPONSE_CHARS, DEFAULT_TOOL_MAX_RESPONSE_CHARS);
  return {
    tool(...args) {
      const handler = args.at(-1);
      if (typeof handler === "function") {
        args[args.length - 1] = async (...callArgs) => {
          try {
            const result = await withTimeout(
              Promise.resolve().then(() => handler(...callArgs)),
              timeoutMs,
              `工具執行逾時（TOOL_TIMEOUT_MS=${timeoutMs} ms）：操作未被取消，結果未知；若為寫入，請先查詢確認再決定是否重試`
            );
            return capResultText(result, maxChars);
          } catch (err) {
            return errorResult(err.message);
          }
        };
      }
      return server.tool(...args);
    }
  };
}
