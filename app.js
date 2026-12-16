import crypto from "node:crypto";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { ThreadType, Zalo } from "zca-js";
import { createContacts } from "./contacts.js";

const BODY_LIMIT = 16 * 1024; // byte
const MESSAGE_LIMIT = 2000; // ký tự
const DUPLICATE_WINDOW = 5 * 60_000;
const HOUR = 60 * 60_000;
const TYPING_INTERVAL = 1000; // Zalo gửi một sự kiện "đang nhập" mỗi giây khi đang gõ
const DEFAULT_MAX_TYPING_SECONDS = 30;
const MAX_CHECK_IDS = 100;
const MAX_SEARCH_TERMS = 10; // số từ khoá tối đa trong một lần /search
const MAX_SEARCH_TERM_LENGTH = 100; // ký tự mỗi từ khoá

const sha256 = (value) => crypto.createHash("sha256").update(value).digest();

// Chờ `ms` mili giây; nếu `signal` bị huỷ thì dậy sớm, không báo lỗi
const defaultSleep = (ms, signal) => delay(ms, undefined, { signal }).catch(() => {});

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
  // Mỗi lần gọi /typing được báo tối đa bao nhiêu giây (request bị giữ mở suốt thời gian đó)
  const maxTypingSeconds = Number(read("ZALO_MAX_TYPING_SECONDS") || DEFAULT_MAX_TYPING_SECONDS);
  if (!Number.isInteger(maxTypingSeconds) || maxTypingSeconds < 1) {
    throw new Error("MAX_TYPING_SECONDS phải là số nguyên dương");
  }

  // Hạn mức tra người lạ theo số điện thoại / username trong /search
  const maxLookupsPerHour = Number(read("ZALO_MAX_LOOKUPS_PER_HOUR") || 20);
  if (!Number.isInteger(maxLookupsPerHour) || maxLookupsPerHour < 1) {
    throw new Error("MAX_LOOKUPS_PER_HOUR phải là số nguyên dương");
  }

  // Phần danh bạ (bạn bè, nhóm, tìm kiếm) mặc định tắt để lộ API key không kéo theo lộ danh bạ
  const directoryFlag = read("ZALO_ENABLE_DIRECTORY").toLowerCase();
  if (!/^(|true|false|1|0|yes|no|on|off)$/.test(directoryFlag)) {
    throw new Error("ENABLE_DIRECTORY phải là true hoặc false");
  }
  const enableDirectory = /^(true|1|yes|on)$/.test(directoryFlag);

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
    maxTypingSeconds,
    maxLookupsPerHour,
    enableDirectory,
    // Các chuỗi phải che nếu lọt vào thông báo lỗi
    secrets: [apiKey, imei, ...cookies.map((c) => c.value)].filter((s) => s.length >= 6),
    warnings: missing.length ? [`ZALO_COOKIE thiếu ${missing.join(", ")}: có thể đăng nhập thất bại`] : [],
  };
}

/** Đọc body JSON thành các trường, tên trường đổi về chữ thường. */
function parseFields(raw) {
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
  return { fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k.trim().toLowerCase(), v])) };
}

/** Lấy type + threadId trong body, dùng chung cho /send và /typing. */
function parseTarget(raw) {
  const { fields, error } = parseFields(raw);
  if (error) return { error };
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

/** Kiểm tra body của POST /typing: cần type, threadId và duration (số giây), các trường khác bỏ qua. */
export function parseTypingBody(raw, maxSeconds = DEFAULT_MAX_TYPING_SECONDS) {
  const target = parseTarget(raw);
  if (target.error) return target;
  const { type, threadId, fields: { duration } } = target;

  // Phím tắt có thể gửi duration dạng số hoặc văn bản ("5", hoặc "2,5" trên máy đặt tiếng Việt)
  const text = typeof duration === "string" ? duration.trim().replace(",", ".") : "";
  const seconds = typeof duration === "number" ? duration : /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
  if (!(seconds >= 1 && seconds <= maxSeconds)) {
    return { error: `duration phải là số giây từ 1 đến ${maxSeconds}, ví dụ 5.` };
  }
  return { type, threadId, seconds };
}

// Số trang dạng văn bản (query, JSON) hoặc dạng số (JSON), bỏ trống là trang 1
function checkPage(value) {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() || "1" : "";
  if (!/^[1-9]\d{0,5}$/.test(text)) return { error: "page phải là số nguyên từ 1 trở lên." };
  return { page: Number(text) };
}

/** Kiểm tra ?page= của GET /get-all-friends và /get-all-groups, bỏ trống là trang 1. */
export function parsePage(query) {
  return checkPage(query.get("page") ?? "");
}

/**
 * Kiểm tra body của POST /search: q và page (không bắt buộc). q gồm một hay nhiều từ khoá cách nhau bằng dấu phẩy
 * (chấm phẩy hoặc xuống dòng cũng được), ví dụ {"q": "nam,long,nhóm lớp 12a4"}. Trả về `terms`: các từ khoá đã
 * cắt khoảng trắng.
 */
export function parseSearchBody(raw) {
  const { fields, error } = parseFields(raw);
  if (error) return { error };
  const q = fields.q ?? "";
  // Kiểu Số làm mất số 0 đầu của số điện thoại
  if (typeof q !== "string") return { error: "q phải là kiểu Văn bản (không dùng kiểu Số)." };
  const terms = q
    .split(/[,;\n]/)
    .map((term) => term.trim())
    .filter(Boolean);
  if (!terms.length) return { error: 'Thiếu từ khoá q, ví dụ {"q": "Lan"}.' };
  if (terms.length > MAX_SEARCH_TERMS) {
    return { error: `q tối đa ${MAX_SEARCH_TERMS} từ khoá, cách nhau bằng dấu phẩy.` };
  }
  if (terms.some((term) => term.length > MAX_SEARCH_TERM_LENGTH)) {
    return { error: `Mỗi từ khoá trong q dài quá ${MAX_SEARCH_TERM_LENGTH} ký tự.` };
  }
  const { page, error: pageError } = checkPage(fields.page ?? "");
  return pageError ? { error: pageError } : { terms, page };
}

/** Kiểm tra body của POST /check-allowed-threads. Mỗi id có dạng 123, user:123 hoặc group:456. */
export function parseCheckBody(raw) {
  const { fields, error } = parseFields(raw);
  if (error) return { error };
  const value = fields.threadids ?? fields.threadid ?? [];
  const list = Array.isArray(value) ? value : [value];
  // ID Zalo quá dài nên kiểu Số làm sai các chữ số cuối
  if (!list.every((item) => typeof item === "string")) {
    return { error: "threadIds phải là Văn bản hoặc Mảng các Văn bản (không dùng kiểu Số)." };
  }
  // Một chuỗi có thể chứa nhiều id, cách nhau bằng dấu phẩy, xuống dòng hoặc khoảng trắng
  const tokens = [...new Set(list.join(",").toLowerCase().split(/[\s,;]+/).filter(Boolean))];
  if (!tokens.length) return { error: "threadIds đang trống." };
  if (tokens.length > MAX_CHECK_IDS) return { error: `threadIds tối đa ${MAX_CHECK_IDS} mục.` };

  const threads = [];
  for (const token of tokens) {
    const match = /^(?:(user|group):)?(\d{1,25})$/.exec(token);
    if (!match) return { error: `"${token.slice(0, 40)}" sai, đúng dạng là 123, user:123 hoặc group:456.` };
    threads.push({ type: match[1] ?? null, id: match[2] });
  }
  return { threads };
}

export function createApp(
  config,
  { fetchImpl = fetch, now = Date.now, log = console.log, zaloTimeout = 20_000, sleep = defaultSleep } = {},
) {
  const keyHash = sha256(config.apiKey);
  const attempts = []; // thời điểm các lần gửi trong 1 giờ qua
  const typingAttempts = []; // như trên nhưng cho /typing (đếm số lần gọi, không đếm từng sự kiện), tính riêng
  const typingNow = new Set(); // "type:threadId" đang chạy vòng báo "đang nhập"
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

  // Báo "đang nhập" như Zalo: mỗi giây một sự kiện, kéo dài `seconds` giây. Request được giữ mở tới khi xong
  // (Phím tắt có thể gọi /send ngay sau đó), và huỷ request giữa chừng thì dừng ngay.
  async function typing({ type, threadId, seconds }, signal) {
    const target = `${type}:${threadId}`;
    if (!config.allowed.has(target)) {
      return [403, {code: 403, message: `❌ ${target} không có trong ALLOWED_THREADS.`}];
    }
    // Mỗi cuộc trò chuyện chỉ chạy một vòng, nếu không sự kiện bị gửi dồn gấp đôi mỗi giây
    if (typingNow.has(target)) {
      return [409, {code: 409, message: "⏳ Đang báo đang nhập cho cuộc trò chuyện này. Đợi xong rồi gọi lại."}];
    }

    while (typingAttempts.length && now() - typingAttempts[0] >= HOUR) typingAttempts.shift();
    if (typingAttempts.length >= config.maxTypingPerHour) {
      return [429, {code: 429, message: `❌ Đã đạt giới hạn ${config.maxTypingPerHour} lần báo đang nhập mỗi giờ.`}];
    }
    typingAttempts.push(now());

    typingNow.add(target);
    try {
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

      const count = Math.ceil(seconds);
      const end = now() + seconds * 1000;
      const threadType = type === "group" ? ThreadType.Group : ThreadType.User;
      let sent = 0;
      try {
        // `now() < end` chặn trường hợp Zalo phản hồi chậm làm vòng lặp kéo dài quá `seconds`
        while (sent < count && now() < end && !signal.aborted) {
          const tick = now();
          await api.sendTypingEvent(threadId, threadType);
          sent++;
          // Trừ thời gian gọi Zalo để giữ nhịp đúng 1 giây/lần; lần cuối chờ cho tròn `seconds`
          const wait = Math.min(TYPING_INTERVAL - (now() - tick), end - now());
          if (wait > 0) await sleep(wait, signal);
        }
      } catch (error) {
        if (session === current) session = null; // lần sau đăng nhập lại
        log(`Báo đang nhập lỗi sau ${sent}/${count} lần: ${describe(error)}`);
        return error?.name === "ZcaApiError" && typeof error.code === "number"
          ? [502, {code: 502, message: `❌ Zalo từ chối (mã ${error.code}), mới báo được ${sent}/${count} lần.`}]
          : [504, {code: 504, message: `⚠️ Không báo được đang nhập (mới ${sent}/${count} lần), có thể do mạng hoặc Zalo không phản hồi. Thử lại sau.`}];
      }

      if (signal.aborted) {
        log(`Dừng báo đang nhập vì client ngắt kết nối: ${type} …${threadId.slice(-4)}, ${sent}/${count} lần`);
        return [499, {code: 499, message: "Client đã ngắt kết nối nên dừng báo đang nhập."}];
      }
      log(`Đã báo đang nhập: ${type} …${threadId.slice(-4)}, ${sent} lần trong ${seconds} giây`);
      return [200, {code: 200, message: `✅ Đã báo đang nhập ${seconds} giây.`}];
    } finally {
      typingNow.delete(target);
    }
  }

  // Đăng nhập rồi chạy `run(api)`; lỗi Zalo đổi thành mã HTTP như /send. Dùng cho các endpoint danh bạ
  async function withZalo(run) {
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
      return await run(api);
    } catch (error) {
      if (session === current) session = null; // lần sau đăng nhập lại
      log(`Lấy dữ liệu lỗi: ${describe(error)}`);
      return error?.name === "ZcaApiError" && typeof error.code === "number"
        ? [502, {code: 502, message: `❌ Zalo từ chối (mã ${error.code}).`}]
        : [504, {code: 504, message: "⚠️ Không lấy được dữ liệu, có thể do mạng hoặc Zalo không phản hồi. Thử lại sau."}];
    }
  }

  const contacts = createContacts({ config, withZalo, fetchImpl, now, log, describe });

  // So các id gửi lên với ZALO_ALLOWED_THREADS, không đăng nhập và không hỏi Zalo. ID ghi rõ user:/group:
  // thì so đúng khoá đó như /send; ID trần được coi là đã cho phép nếu có user:ID hoặc group:ID
  function checkAllowed({ threads }) {
    const results = threads
      .filter(({ type, id }) =>
        type
          ? !config.allowed.has(`${type}:${id}`)
          : !config.allowed.has(`user:${id}`) && !config.allowed.has(`group:${id}`),
      )
      .map(({ type, id }) =>
        type === "user" ? { type, userId: id } : type === "group" ? { type, groupId: id } : { type: "unknown", threadId: id },
      );
    const message = results.length
      ? `⚠️ ${results.length} mục không nằm trong ALLOWED_THREADS.`
      : "✅ Tất cả đều nằm trong ALLOWED_THREADS.";
    return [200, {code: 200, message, results}];
  }

  // đường dẫn -> [phương thức, hàm kiểm tra đầu vào (query với GET, body với POST), hàm xử lý]
  // Các đường dẫn danh bạ chỉ chạy khi bật ZALO_ENABLE_DIRECTORY
  const directory = new Map([
    ["/get-all-friends", ["GET", parsePage, contacts.friends]],
    ["/get-all-groups", ["GET", parsePage, contacts.groups]],
    ["/search", ["POST", parseSearchBody, contacts.search]],
  ]);
  const endpoints = new Map([
    ["/send", ["POST", parseSendBody, send]],
    ["/typing", ["POST", (raw) => parseTypingBody(raw, config.maxTypingSeconds), typing]],
    ["/check-allowed-threads", ["POST", parseCheckBody, checkAllowed]],
    ...directory,
  ]);

  async function handle(req, signal) {
    const route = req.url.split("?")[0];
    if (route === "/health" && (req.method === "GET" || req.method === "HEAD")) return [200, {code: 200, message: "READY"}];
    const endpoint = endpoints.get(route);
    if (!endpoint) return [404, {code: 404, message: "Không tìm thấy."}];
    const [method, parse, run] = endpoint;
    if (req.method !== method) return [405, {code: 405, message: `Dùng phương thức ${method}.`}];

    // Xác thực trước khi đọc body
    const token = /^bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1].trim() ?? "";
    if (!crypto.timingSafeEqual(sha256(token), keyHash)) return [401, {code: 401, message: "❌ Sai hoặc thiếu API key."}];
    if (directory.has(route) && !config.enableDirectory) {
      return [403, {code: 403, message: "❌ Phần danh bạ đang tắt. Đặt ZALO_ENABLE_DIRECTORY=true trên Render để bật."}];
    }

    let input;
    if (method === "GET") {
      input = new URLSearchParams(req.url.slice(route.length));
    } else {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size <= BODY_LIMIT) chunks.push(chunk);
      }
      if (size > BODY_LIMIT) return [413, {code: 413, message: "❌ Nội dung quá lớn."}];
      input = Buffer.concat(chunks).toString("utf8");
    }

    const parsed = parse(input);
    return parsed.error ? [400, {code: 400, message: `❌ ${parsed.error}`}] : run(parsed, signal);
  }

  const server = http.createServer(async (req, res) => {
    // Client ngắt kết nối giữa chừng (huỷ Phím tắt, mất mạng) thì dừng việc chạy dài như /typing
    const aborted = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) aborted.abort();
    });
    let status;
    let text;
    try {
      [status, text] = await handle(req, aborted.signal);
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
