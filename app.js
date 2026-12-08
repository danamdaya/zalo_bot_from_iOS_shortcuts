import crypto from "node:crypto";
import http from "node:http";
import { ThreadType, Zalo } from "zca-js";

const BODY_LIMIT = 16 * 1024; // byte
const MESSAGE_LIMIT = 2000; // ký tự
const DUPLICATE_WINDOW = 5 * 60_000;
const HOUR = 60 * 60_000;

const sha256 = (value) => crypto.createHash("sha256").update(value).digest();

/** Đọc và kiểm tra biến môi trường. Ném lỗi nếu cấu hình sai. */
export function loadConfig(env) {
  const read = (name) => {
    const value = (env[name] ?? "").trim();
    // Lỡ dán cả cặp nháy từ file .env thì bỏ đi
    return /^(['"]).*\1$/s.test(value) ? value.slice(1, -1) : value;
  };
  const need = (name) => {
    const value = read(name);
    if (!value) throw new Error(`Thiếu biến môi trường ${name}`);
    return value;
  };

  const apiKey = need("ZALO_API_KEY");
  if (apiKey.length < 32) throw new Error("API_KEY phải dài ít nhất 32 ký tự");

  const cookieJson = need("ZALO_COOKIE");
  let cookies;
  try {
    const parsed = JSON.parse(cookieJson);
    cookies = Array.isArray(parsed) ? parsed : parsed?.cookies;
  } catch {
    // Không kèm lỗi gốc: thông báo của JSON.parse chứa một đoạn cookie
    throw new Error("ZALO_COOKIE không phải JSON hợp lệ");
  }
  const isCookie = (c) => typeof (c?.key || c?.name) === "string" && typeof c.value === "string";
  if (!Array.isArray(cookies) || cookies.length === 0 || !cookies.every(isCookie)) {
    throw new Error("ZALO_COOKIE phải là mảng cookie, mỗi mục có name (hoặc key) và value");
  }

  const imei = need("ZALO_IMEI");
  const userAgent = need("ZALO_USER_AGENT");

  const entries = need("ZALO_ALLOWED_THREADS")
    .split(/[,\n]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  entries.forEach((item, index) => {
    if (!/^(user|group):\d{1,25}$/.test(item)) {
      throw new Error(`ALLOWED_THREADS: mục thứ ${index + 1} sai, đúng dạng là user:123 hoặc group:456`);
    }
  });
  if (entries.length === 0) throw new Error("ALLOWED_THREADS không có mục nào");

  const maxPerHour = Number(read("ZALO_MAX_SENDS_PER_HOUR") || 10);
  if (!Number.isInteger(maxPerHour) || maxPerHour < 1) {
    throw new Error("MAX_SENDS_PER_HOUR phải là số nguyên dương");
  }

  // /typing có hạn mức riêng để không ăn vào hạn mức gửi tin
  const maxTypingPerHour = Number(read("ZALO_MAX_TYPING_PER_HOUR") || 60);
  if (!Number.isInteger(maxTypingPerHour) || maxTypingPerHour < 1) {
    throw new Error("MAX_TYPING_PER_HOUR phải là số nguyên dương");
  }

  const names = cookies.map((c) => c.key || c.name);
  const missing = ["zpsid", "zpw_sek"].filter((name) => !names.includes(name));

  return {
    apiKey,
    cookieJson,
    imei,
    userAgent,
    allowed: new Set(entries),
    maxPerHour,
    maxTypingPerHour,
    // Các chuỗi phải che nếu lọt vào thông báo lỗi
    secrets: [apiKey, imei, ...cookies.map((c) => c.value)].filter((s) => s.length >= 6),
    warnings: missing.length ? [`ZALO_COOKIE thiếu ${missing.join(", ")}: có thể đăng nhập thất bại`] : [],
  };
}

/** Đọc body JSON và lấy type + threadId, dùng chung cho /send và /typing. */
function parseTarget(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { error: "Body không phải JSON. Trong Phím tắt, chọn Nội dung yêu cầu (Request Body) là JSON." };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { error: "Body phải là một đối tượng JSON." };
  }
  // iPhone hay tự viết hoa chữ đầu nên tên trường không phân biệt hoa thường
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const type = typeof fields.type === "string" ? fields.type.trim().toLowerCase() : "";
  const threadId = typeof fields.threadid === "string" ? fields.threadid.trim() : "";

  if (type !== "user" && type !== "group") return { error: 'type phải là "user" hoặc "group".' };
  if (!/^\d{1,25}$/.test(threadId)) {
    return { error: "threadId phải là dãy chữ số, nhập với kiểu Văn bản (không dùng kiểu Số)." };
  }
  return { fields, type, threadId };
}

/** Kiểm tra body của POST /send. */
export function parseSendBody(raw) {
  const target = parseTarget(raw);
  if (target.error) return target;
  const { type, threadId, fields: { message } } = target;

  if (typeof message !== "string" || !message.trim()) {
    return { error: "message đang trống hoặc không phải kiểu Văn bản." };
  }
  if (message.length > MESSAGE_LIMIT) return { error: `message dài quá ${MESSAGE_LIMIT} ký tự.` };
  return { type, threadId, message };
}

/** Kiểm tra body của POST /typing: chỉ cần type và threadId, các trường khác bỏ qua. */
export function parseTypingBody(raw) {
  const { type, threadId, error } = parseTarget(raw);
  return error ? { error } : { type, threadId };
}

export function createApp(config, { fetchImpl = fetch, now = Date.now, log = console.log, zaloTimeout = 20_000 } = {}) {
  const keyHash = sha256(config.apiKey);
  const attempts = []; // thời điểm các lần gửi trong 1 giờ qua
  const typingAttempts = []; // như trên nhưng cho /typing, tính riêng
  const recent = new Map(); // mã băm của tin -> thời điểm gửi xong (null = đang gửi)
  let session = null; // Promise<API> của zca-js

  const zalo = new Zalo({
    logging: false, // thư viện mặc định tự in log
    checkUpdate: false,
    polyfill: (url, options) => fetchImpl(url, { ...options, signal: AbortSignal.timeout(zaloTimeout) }),
  });

  // Đăng nhập khi cần, không đăng nhập lúc khởi động: người lạ gõ vào URL không kích hoạt được
  function getSession() {
    session ??= zalo
      .login({ cookie: JSON.parse(config.cookieJson), imei: config.imei, userAgent: config.userAgent })
      .catch((error) => {
        session = null;
        throw error;
      });
    return session;
  }

  function describe(error) {
    let text = String(error?.message ?? error).split("\n")[0];
    for (const secret of config.secrets) text = text.replaceAll(secret, "***");
    return `${error?.name ?? "Error"} ${error?.code ?? error?.cause?.code ?? ""} ${text.slice(0, 200)}`;
  }

  async function send({ type, threadId, message }) {
    if (!config.allowed.has(`${type}:${threadId}`)) {
      return [403, {code: 403, message: `❌ ${type}:${threadId} không có trong ALLOWED_THREADS.`}];
    }

    for (const [key, sentAt] of recent) {
      if (sentAt !== null && now() - sentAt >= DUPLICATE_WINDOW) recent.delete(key);
    }
    const key = sha256(`${type}\n${threadId}\n${message}`).toString("hex");
    if (recent.has(key)) {
      return recent.get(key) === null
        ? [409, {code: 409, message: "⏳ Tin này đang được gửi. Đợi một chút rồi kiểm tra Zalo."}]
        : [208, {code: 208, message: "⚠️ Tin y hệt đã gửi trong 5 phút qua nên không gửi lại."}];
    }

    while (attempts.length && now() - attempts[0] >= HOUR) attempts.shift();
    if (attempts.length >= config.maxPerHour) {
      return [429, {code: 429, message: `❌ Đã đạt giới hạn ${config.maxPerHour} lần gửi mỗi giờ.`}];
    }
    attempts.push(now());
    recent.set(key, null);

    const current = getSession();
    let api;
    try {
      api = await current;
    } catch (error) {
      recent.delete(key);
      log(`Đăng nhập lỗi: ${describe(error)}`);
      return [
        503,
        {code: 503, message: "❌ Chưa gửi: không đăng nhập được Zalo. Nếu vẫn lỗi, cập nhật ZALO_COOKIE, ZALO_IMEI, ZALO_USER_AGENT trên Render."},
      ];
    }

    try {
      await api.sendMessage({ msg: message }, threadId, type === "group" ? ThreadType.Group : ThreadType.User);
    } catch (error) {
      recent.delete(key);
      if (session === current) session = null; // lần sau đăng nhập lại
      log(`Gửi lỗi: ${describe(error)}`);
      // Chỉ khi chính Zalo trả mã lỗi mới chắc chắn là chưa gửi
      return error?.name === "ZcaApiError" && typeof error.code === "number"
        ? [502, {code: 502, message: `❌ Zalo từ chối, tin chưa được gửi (mã ${error.code}).`}]
        : [504, {code: 504, message: "⚠️ Không rõ tin đã gửi hay chưa. Mở Zalo kiểm tra trước khi chạy lại."}];
    }

    recent.set(key, now());
    log(`Đã gửi: ${type} …${threadId.slice(-4)}`);
    return [200, {code: 200, message: "✅ Đã gửi."}];
  }

  // Báo "đang nhập". Không cần chống gửi trùng như tin nhắn (gọi lại chỉ làm chỉ báo hiện lại),
  // nên chỉ có allowlist và hạn mức riêng.
  async function typing({ type, threadId }) {
    if (!config.allowed.has(`${type}:${threadId}`)) {
      return [403, {code: 403, message: `❌ ${type}:${threadId} không có trong ALLOWED_THREADS.`}];
    }

    while (typingAttempts.length && now() - typingAttempts[0] >= HOUR) typingAttempts.shift();
    if (typingAttempts.length >= config.maxTypingPerHour) {
      return [429, {code: 429, message: `❌ Đã đạt giới hạn ${config.maxTypingPerHour} lần báo đang nhập mỗi giờ.`}];
    }
    typingAttempts.push(now());

    const current = getSession();
    let api;
    try {
      api = await current;
    } catch (error) {
      log(`Đăng nhập lỗi: ${describe(error)}`);
      return [
        503,
        {code: 503, message: "❌ Không đăng nhập được Zalo. Nếu vẫn lỗi, cập nhật ZALO_COOKIE, ZALO_IMEI, ZALO_USER_AGENT trên Render."},
      ];
    }

    try {
      await api.sendTypingEvent(threadId, type === "group" ? ThreadType.Group : ThreadType.User);
    } catch (error) {
      if (session === current) session = null; // lần sau đăng nhập lại
      log(`Báo đang nhập lỗi: ${describe(error)}`);
      return error?.name === "ZcaApiError" && typeof error.code === "number"
        ? [502, {code: 502, message: `❌ Zalo từ chối (mã ${error.code}).`}]
        : [504, {code: 504, message: "⚠️ Không báo được đang nhập, có thể do mạng hoặc Zalo không phản hồi. Thử lại sau."}];
    }

    log(`Đã báo đang nhập: ${type} …${threadId.slice(-4)}`);
    return [200, {code: 200, message: "✅ Đã báo đang nhập."}];
  }

  // đường dẫn -> [hàm kiểm tra body, hàm xử lý]
  const endpoints = new Map([
    ["/send", [parseSendBody, send]],
    ["/typing", [parseTypingBody, typing]],
  ]);

  async function handle(req) {
    const route = req.url.split("?")[0];
    if (route === "/health" && (req.method === "GET" || req.method === "HEAD")) return [200, {code: 200, message: "READY"}];
    const endpoint = endpoints.get(route);
    if (!endpoint) return [404, {code: 404, message: "Không tìm thấy."}];
    if (req.method !== "POST") return [405, {code: 405, message: "Dùng phương thức POST."}];

    // Xác thực trước khi đọc body
    const token = /^bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1].trim() ?? "";
    if (!crypto.timingSafeEqual(sha256(token), keyHash)) return [401, {code: 401, message: "❌ Sai hoặc thiếu API key."}];

    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size <= BODY_LIMIT) chunks.push(chunk);
    }
    if (size > BODY_LIMIT) return [413, {code: 413, message: "❌ Nội dung quá lớn."}];

    const [parse, run] = endpoint;
    const body = parse(Buffer.concat(chunks).toString("utf8"));
    return body.error ? [400, {code: 400, message: `❌ ${body.error}`}] : run(body);
  }

  const server = http.createServer(async (req, res) => {
    let status;
    let text;
    try {
      [status, text] = await handle(req);
    } catch (error) {
      log(`Lỗi server: ${describe(error)}`);
      [status, text] = [500, {code: 500, message: "❌ Lỗi server."}];
    }
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify(text));
  });
  server.keepAliveTimeout = 120_000; // giữ kết nối lâu hơn proxy phía trước
  return server;
}
