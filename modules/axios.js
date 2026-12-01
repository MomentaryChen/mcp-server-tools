import { z } from "zod";
import { DEFAULT_MAX_CONTENT_BYTES, DEFAULT_MAX_RESPONSE_CHARS, DEFAULT_TIMEOUT_MS, apiRequest, capResponseData } from "../lib/http.js";
import { jsonResult, positiveInt } from "../lib/common.js";

// Accept a JSON string or object body; fall back to { data: <string> } when not JSON.
function parseBody(body) {
  if (body === undefined || body === null) {
    return {};
  }
  if (typeof body !== "string") {
    return body;
  }
  const trimmedBody = body.trim();
  if (trimmedBody === "" || trimmedBody === "{}") {
    return {};
  }
  try {
    return JSON.parse(trimmedBody);
  } catch {
    return { data: body };
  }
}

// Accept headers as an object or a JSON string; a non-JSON or empty string means no headers.
function parseHeaders(headers) {
  if (typeof headers !== "string") {
    return headers || {};
  }
  try {
    const parsed = JSON.parse(headers);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// Every tool takes the same optional headers / body shapes. Strings stay accepted for
// existing callers that pass JSON text.
const headersSchema = z.union([z.string(), z.record(z.string(), z.any())]).optional();
const bodySchema = z.union([z.string(), z.record(z.string(), z.any()), z.array(z.any())]).optional();

export default function create({ env = {} } = {}) {
  // Response bodies are cut at HTTP_MAX_RESPONSE_CHARS characters (flagged dataTruncated: true).
  const maxResponseChars = positiveInt(env.HTTP_MAX_RESPONSE_CHARS, DEFAULT_MAX_RESPONSE_CHARS);
  const asText = (result) => jsonResult(capResponseData(result, maxResponseChars));
  // Whole-request deadline and body size cap (response downloaded and request sent).
  const limits = {
    timeoutMs: positiveInt(env.HTTP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    maxContentBytes: positiveInt(env.HTTP_MAX_CONTENT_BYTES, DEFAULT_MAX_CONTENT_BYTES)
  };
  const request = (method, url, body, headers) => apiRequest(method, url, body, headers, limits);

  return {
    info: { name: "axios-tools", version: "1.0.0" },

    register(server) {
      // GET
      server.tool(
        "call_api_get",
        "Send an HTTP GET request. Returns { success, status, data }; a body over the size limit is cut to a string and flagged dataTruncated: true.",
        {
          url: z.string(),
          headers: headersSchema
        },
        async ({ url, headers }) => asText(await request("get", url, null, parseHeaders(headers)))
      );

      // POST
      server.tool(
        "call_api_post",
        "Send an HTTP POST request with a JSON body. Returns { success, status, data }.",
        {
          url: z.string(),
          body: bodySchema,
          headers: headersSchema
        },
        async ({ url, body, headers }) => asText(await request("post", url, parseBody(body), parseHeaders(headers)))
      );

      // PUT / UPDATE
      server.tool(
        "call_api_put",
        "Send an HTTP PUT request with an optional JSON body. Returns { success, status, data }.",
        {
          url: z.string(),
          body: bodySchema,
          headers: headersSchema
        },
        async ({ url, body, headers }) => asText(await request("put", url, parseBody(body), parseHeaders(headers)))
      );

      // DELETE
      server.tool(
        "call_api_delete",
        "Send an HTTP DELETE request. Returns { success, status, data }.",
        {
          url: z.string(),
          headers: headersSchema
        },
        async ({ url, headers }) => asText(await request("delete", url, null, parseHeaders(headers)))
      );
    }
  };
}
