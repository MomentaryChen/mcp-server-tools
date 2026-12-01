import { z } from "zod";
import mqtt from "mqtt";
import fs from "fs";
import {
  RingBuffer,
  errorResult,
  fitNewest,
  jsonResult,
  lazy,
  parseBooleanFlag,
  positiveInt,
  textResult,
  truncateField,
  withTimeout,
  writeTimeoutMessage
} from "../lib/common.js";

const maxMessages = 10000;
// mqtt_get_messages caps: messages per call, and characters per message payload. Payloads are
// cut when buffered (not when read), so large messages can't pile up in memory.
const MAX_GET_LIMIT = 500;
const MAX_PAYLOAD_CHARS = 4000;
const DEFAULT_MAX_RESPONSE_CHARS = 100000;
const DEFAULT_MAX_PUBLISH_CHARS = 1000000;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_TOPICS = 200;
const DEFAULT_MAX_BATCH_TOPICS = 100;

const splitTopics = (value) => value.split(",").map((t) => t.trim()).filter(Boolean);

// Command-line flags. Anything not given stays null so env / defaults can fill it in.
function parseArgs(args) {
  const config = {
    host: null,
    port: null,
    topics: [],
    username: null,
    password: null,
    clientId: null,
    useTls: null,
    rejectUnauthorized: null,
    caCert: null,
    clientCert: null,
    clientKey: null
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--host":
        config.host = args[++i];
        break;
      case "--port":
        config.port = parseInt(args[++i], 10);
        break;
      case "--topics":
        config.topics.push(...splitTopics(args[++i]));
        break;
      case "--username":
        config.username = args[++i];
        break;
      case "--password":
        config.password = args[++i];
        break;
      case "--client-id":
        config.clientId = args[++i];
        break;
      case "--tls":
        config.useTls = true;
        break;
      case "--no-tls":
        config.useTls = false;
        break;
      case "--reject-unauthorized":
        config.rejectUnauthorized = true;
        break;
      case "--ca-cert":
        config.caCert = args[++i];
        break;
      case "--client-cert":
        config.clientCert = args[++i];
        break;
      case "--client-key":
        config.clientKey = args[++i];
        break;
    }
  }
  return config;
}

// Precedence: command-line flag > MQTT_* env > built-in default. Topics are merged
// (argv topics first, then MQTT_TOPICS, duplicates dropped), like KAFKA_TOPICS.
export function resolveConfig(argConfig, env = {}) {
  const str = (value) => (value?.trim() ? value.trim() : null);
  const config = { ...argConfig };

  config.host ??= str(env.MQTT_HOST);
  config.username ??= str(env.MQTT_USERNAME);
  config.password ??= env.MQTT_PASSWORD || null;
  config.clientId ??= str(env.MQTT_CLIENT_ID) ?? `mcp-mqtt-${Math.random().toString(16).slice(2, 10)}`;
  config.caCert ??= str(env.MQTT_CA_CERT);
  config.clientCert ??= str(env.MQTT_CLIENT_CERT);
  config.clientKey ??= str(env.MQTT_CLIENT_KEY);
  config.useTls ??= parseBooleanFlag(env.MQTT_TLS, true);
  // Default false: certificate verification has always been off for this module.
  config.rejectUnauthorized ??= parseBooleanFlag(env.MQTT_REJECT_UNAUTHORIZED, false);

  if (config.port === null || Number.isNaN(config.port)) {
    const envPort = str(env.MQTT_PORT) ? parseInt(env.MQTT_PORT, 10) : NaN;
    config.port = Number.isNaN(envPort) ? (config.useTls ? 8883 : 1883) : envPort;
  }

  const envTopics = str(env.MQTT_TOPICS) ? splitTopics(env.MQTT_TOPICS) : [];
  config.topics = [...new Set([...argConfig.topics, ...envTopics])];
  return config;
}

function readOptionalFile(filePath, label) {
  if (!filePath) return undefined;
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    console.error(`警告: 無法讀取${label} ${filePath}: ${err.message}`);
    return undefined;
  }
}

function buildMqttOptions(config) {
  const options = {
    clientId: config.clientId,
    reconnectPeriod: 1000,
    connectTimeout: 30 * 1000,
    keepalive: 60
  };
  if (config.username) options.username = config.username;
  if (config.password) options.password = config.password;

  if (config.useTls) {
    // Off by default (like Python cert_reqs=ssl.CERT_NONE); enable with MQTT_REJECT_UNAUTHORIZED=true.
    options.rejectUnauthorized = config.rejectUnauthorized;
    options.ca = readOptionalFile(config.caCert, " CA 憑證檔案");
    options.cert = readOptionalFile(config.clientCert, "用戶端憑證檔案");
    options.key = readOptionalFile(config.clientKey, "用戶端金鑰檔案");
  }
  return options;
}

// Compile an MQTT topic filter once: `+` = one level, trailing `#` = this level and below.
export function compileTopicFilter(pattern) {
  const levels = pattern.split("/");
  const multi = levels.at(-1) === "#";
  if (multi) levels.pop();
  const body = levels
    .map((level) => (level === "+" ? "[^/]*" : level.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  const regex = new RegExp(`^${body}${multi ? (levels.length ? "(?:/.*)?" : ".*") : ""}$`);
  return (topic) => regex.test(topic);
}

// Note: in the gateway one MQTT connection, its subscriptions and the message
// buffer are shared by every session connected to this instance.
export default function create({ env = {}, argv = [] }) {
  const config = resolveConfig(parseArgs(argv), env);
  const maxResponseChars = positiveInt(env.MQTT_MAX_RESPONSE_CHARS, DEFAULT_MAX_RESPONSE_CHARS);
  const maxPublishChars = positiveInt(env.MQTT_MAX_PUBLISH_CHARS, DEFAULT_MAX_PUBLISH_CHARS);
  // Waiting for the first connection, and for the broker to acknowledge a publish / subscribe /
  // unsubscribe (QoS 1/2 acks never arrive while the broker is unreachable).
  const timeoutMs = positiveInt(env.MQTT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const maxTopics = positiveInt(env.MQTT_MAX_TOPICS, DEFAULT_MAX_TOPICS);
  const maxBatchTopics = positiveInt(env.MQTT_MAX_BATCH_TOPICS, DEFAULT_MAX_BATCH_TOPICS);
  const messageStore = new RingBuffer(maxMessages);
  let isConnected = false;

  const getClient = lazy(
    () =>
      new Promise((resolve, reject) => {
        if (!config.host) {
          reject(new Error("必須提供 --host 參數或 MQTT_HOST"));
          return;
        }

        const brokerUrl = `${config.useTls ? "mqtts" : "mqtt"}://${config.host}:${config.port}`;
        console.error(`正在連線到 MQTT Broker: ${brokerUrl} (${config.useTls ? "TLS" : "Unencrypted"})`);

        const client = mqtt.connect(brokerUrl, buildMqttOptions(config));
        let settled = false;

        client.on("connect", () => {
          isConnected = true;
          console.error(`✅ 已連線到 MQTT Broker: ${brokerUrl}`);
          // (Re)subscribe to every known topic, also after a reconnect.
          if (config.topics.length > 0) {
            client.subscribe(config.topics, { qos: 1 }, (err) => {
              if (err) console.error(`訂閱主題失敗 ${config.topics.join(",")}:`, err.message);
            });
          }
          if (!settled) {
            settled = true;
            resolve(client);
          }
        });

        client.on("error", (err) => {
          console.error("MQTT 連線錯誤:", err.message);
          isConnected = false;
          if (!settled) {
            settled = true;
            client.end(true);
            reject(err);
          }
        });

        client.on("message", (topic, message, packet) => {
          const record = {
            topic,
            message: message.toString(),
            timestamp: new Date().toISOString(),
            qos: packet.qos,
            retain: packet.retain
          };
          messageStore.push(truncateField(record, "message", MAX_PAYLOAD_CHARS));
        });

        client.on("reconnect", () => console.error("正在重新連線 MQTT Broker..."));
        client.on("close", () => {
          isConnected = false;
        });
        client.on("offline", () => {
          isConnected = false;
          console.error("MQTT 用戶端已離線");
        });
      })
  );

  const notConnected = () => errorResult("MQTT 用戶端未連線");
  const fail = (prefix, err) => errorResult(err.timedOut ? err.message : `${prefix}: ${err.message}`);
  const connect = () => withTimeout(getClient(), timeoutMs, `MQTT 連線逾時（${timeoutMs} ms）`);

  // Connect on first use; returns null when the broker is unreachable.
  async function connectedClient() {
    const client = await connect();
    return isConnected ? client : null;
  }

  function subscribe(client, topic, qos) {
    return withTimeout(
      new Promise((resolve, reject) => {
        client.subscribe(topic, { qos }, (err) => (err ? reject(err) : resolve()));
      }),
      timeoutMs,
      `訂閱 ${topic} 逾時（${timeoutMs} ms）：broker 未回應，訂閱可能稍後才生效`
    );
  }

  return {
    info: { name: "mqtt-tools", version: "1.0.0" },
    warmup: getClient,

    async close() {
      getClient.current()?.end(true);
    },

    register(server) {
      server.tool(
        "mqtt_status",
        "Show MQTT connection state, broker, subscribed topics and the number of buffered messages.",
        {},
        async () => {
          // Trigger the first connection so status reflects reality, but don't fail on it.
          await connect().catch(() => {});
          return jsonResult({
            connected: isConnected,
            host: config.host,
            port: config.port,
            useTls: config.useTls,
            subscribedTopics: config.topics,
            messageCount: messageStore.length
          });
        }
      );

      server.tool(
        "mqtt_get_messages",
        `Return the newest buffered messages (oldest first), optionally filtered by a topic filter (+ / # wildcards allowed). Payloads longer than ${MAX_PAYLOAD_CHARS} chars are cut and flagged messageTruncated: true. ` +
          `When the messages pass ${maxResponseChars} chars of JSON, returns { messages, truncated: true, returnedCount } with the newest that fit.`,
        {
          limit: z.number().int().min(1).max(MAX_GET_LIMIT).optional().describe(`Messages to return (default 10, max ${MAX_GET_LIMIT})`),
          topic: z.string().optional()
        },
        async ({ limit = 10, topic }) => {
          const matches = topic ? compileTopicFilter(topic) : null;
          const messages = messageStore.latest(limit, matches && ((msg) => matches(msg.topic)));
          const fitted = fitNewest(messages, maxResponseChars);
          if (!fitted.truncated) return jsonResult(messages);
          return jsonResult({
            messages: fitted.entries,
            truncated: true,
            returnedCount: fitted.entries.length,
            hint: "Messages exceeded the size limit: use a smaller limit or a narrower topic filter."
          });
        }
      );

      server.tool(
        "mqtt_publish",
        `Publish a string message (up to ${maxPublishChars} chars) to an MQTT topic (qos 0-2, default 0; retain default false). ` +
          `A publish not acknowledged within ${timeoutMs} ms returns an error whose outcome is unknown.`,
        {
          topic: z.string(),
          message: z.string().max(maxPublishChars),
          qos: z.number().min(0).max(2).optional(),
          retain: z.boolean().optional()
        },
        async ({ topic, message, qos = 0, retain = false }) => {
          try {
            const client = await connectedClient();
            if (!client) return notConnected();
            await withTimeout(
              new Promise((resolve, reject) =>
                client.publish(topic, message, { qos, retain }, (err) => (err ? reject(err) : resolve()))
              ),
              timeoutMs,
              writeTimeoutMessage("MQTT 發佈", timeoutMs)
            );
            return { content: [{ type: "text", text: `訊息已發佈到主題: ${topic}` }] };
          } catch (err) {
            return fail("發佈失敗", err);
          }
        }
      );

      server.tool(
        "mqtt_subscribe",
        `Subscribe to an MQTT topic filter (qos default 1; at most ${maxTopics} subscriptions); received messages are buffered for mqtt_get_messages.`,
        {
          topic: z.string(),
          qos: z.number().min(0).max(2).optional()
        },
        async ({ topic, qos = 1 }) => {
          try {
            const client = await connectedClient();
            if (!client) return notConnected();
            if (config.topics.includes(topic)) {
              return { content: [{ type: "text", text: `主題 ${topic} 已經訂閱` }] };
            }
            if (config.topics.length >= maxTopics) {
              return errorResult(`訂閱失敗: 已訂閱 ${config.topics.length} 個主題，達上限 ${maxTopics}（MQTT_MAX_TOPICS）`);
            }
            await subscribe(client, topic, qos);
            config.topics.push(topic);
            console.error(`✅ 動態訂閱主題: ${topic} (QoS: ${qos})`);
            return { content: [{ type: "text", text: `已成功訂閱主題: ${topic} (QoS: ${qos})` }] };
          } catch (err) {
            return fail("訂閱失敗", err);
          }
        }
      );

      server.tool(
        "mqtt_unsubscribe",
        "Unsubscribe from a previously subscribed MQTT topic filter.",
        {
          topic: z.string()
        },
        async ({ topic }) => {
          try {
            const client = await connectedClient();
            if (!client) return notConnected();
            if (!config.topics.includes(topic)) {
              return { content: [{ type: "text", text: `主題 ${topic} 未訂閱，無需取消` }] };
            }
            await withTimeout(
              new Promise((resolve, reject) => client.unsubscribe(topic, (err) => (err ? reject(err) : resolve()))),
              timeoutMs,
              `取消訂閱 ${topic} 逾時（${timeoutMs} ms）：broker 未回應，結果未知`
            );
            config.topics.splice(config.topics.indexOf(topic), 1);
            console.error(`✅ 已取消訂閱主題: ${topic}`);
            return { content: [{ type: "text", text: `已成功取消訂閱主題: ${topic}` }] };
          } catch (err) {
            return fail("取消訂閱失敗", err);
          }
        }
      );

      server.tool(
        "mqtt_clear_messages",
        "Clear the in-memory buffer of received MQTT messages.",
        {},
        async () => {
          return textResult(`已清空 ${messageStore.clear()} 條訊息`);
        }
      );

      server.tool(
        "mqtt_subscribe_batch",
        `Subscribe to several MQTT topic filters at once (at most ${maxBatchTopics} per call, ${maxTopics} subscriptions in all; qos default 1); returns per-topic success.`,
        {
          topics: z.array(z.string()).min(1).max(maxBatchTopics),
          qos: z.number().min(0).max(2).optional()
        },
        async ({ topics, qos = 1 }) => {
          try {
            const client = await connectedClient();
            if (!client) return notConnected();

            // Slots are handed out before the concurrent subscribes start, so the total stays within maxTopics.
            let slots = maxTopics - config.topics.length;
            const results = await Promise.all(
              [...new Set(topics)].map(async (topic) => {
                if (config.topics.includes(topic)) {
                  return { topic, success: false, message: "已訂閱" };
                }
                if (slots <= 0) {
                  return { topic, success: false, message: `已達訂閱上限 ${maxTopics}（MQTT_MAX_TOPICS）` };
                }
                slots--;
                try {
                  await subscribe(client, topic, qos);
                  config.topics.push(topic);
                  return { topic, success: true, message: "訂閱成功" };
                } catch (err) {
                  return { topic, success: false, message: err.message };
                }
              })
            );
            const successCount = results.filter((r) => r.success).length;

            return jsonResult({ total: results.length, success: successCount, failed: results.length - successCount, results });
          } catch (err) {
            return fail("批次訂閱失敗", err);
          }
        }
      );
    }
  };
}
