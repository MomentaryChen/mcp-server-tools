import axios from "axios";

// Shared client: keep-alive connection reuse across tool calls.
const client = axios.create({ maxRedirects: 5 });

export const DEFAULT_MAX_RESPONSE_CHARS = 100000;
export const DEFAULT_TIMEOUT_MS = 30000;
export const DEFAULT_MAX_CONTENT_BYTES = 10000000;

// Cap the response body of an apiRequest() result at maxChars characters. A body over the
// limit is serialized (JSON for objects) and cut: data becomes that string prefix, with
// dataTruncated: true and dataLength (serialized length). Smaller bodies are left untouched.
export function capResponseData(result, maxChars = DEFAULT_MAX_RESPONSE_CHARS) {
  const { data } = result;
  if (data === undefined || data === null) {
    return result;
  }
  const serialized = typeof data === "string" ? data : JSON.stringify(data);
  if (serialized === undefined || serialized.length <= maxChars) {
    return result;
  }
  return { ...result, data: serialized.slice(0, maxChars), dataTruncated: true, dataLength: serialized.length };
}

// timeoutMs bounds the whole request (axios' own `timeout` is a socket idle timer, so a server
// trickling bytes could otherwise hold it open forever). maxContentBytes caps the response body
// downloaded and the request body sent, so a huge reply is refused instead of buffered.
// A write (non-GET) that times out is flagged outcomeUnknown: the server may have applied it.
export async function apiRequest(
  method,
  url,
  data = null,
  headers = {},
  { timeoutMs = DEFAULT_TIMEOUT_MS, maxContentBytes = DEFAULT_MAX_CONTENT_BYTES } = {}
) {
  try {
    // Default Content-Type to application/json when sending a body without one.
    const requestHeaders = { ...headers };
    if (data && !requestHeaders["Content-Type"] && !requestHeaders["content-type"]) {
      requestHeaders["Content-Type"] = "application/json";
    }

    const response = await client.request({
      method,
      url,
      data,
      headers: requestHeaders,
      timeout: timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
      maxContentLength: maxContentBytes,
      maxBodyLength: maxContentBytes
    });
    return { success: true, status: response.status, data: response.data };
  } catch (err) {
    const timedOut = err.code === "ECONNABORTED" || err.code === "ETIMEDOUT" || err.name === "CanceledError" || err.name === "AbortError";
    const result = {
      success: false,
      error: timedOut ? `請求逾時（${timeoutMs} ms）` : err.message,
      status: err.response?.status,
      data: err.response?.data || err.message
    };
    if (timedOut && method !== "get") {
      result.outcomeUnknown = true;
      result.hint = "寫入請求逾時：伺服器可能已經處理，請先查詢確認，不要直接重試";
    }
    return result;
  }
}
