import sharp from "sharp";

const PAGE_SIZE = 8;
const BATCH_SIZE = 50; // số id mỗi lần hỏi Zalo thông tin nhóm / người dùng
const CACHE_TTL = 5 * 60_000;
const HOUR = 60 * 60_000;
const AVATAR_PIXELS = 120; // cạnh dài nhất của ảnh trả về
const AVATAR_TIMEOUT = 8000;
const AVATAR_MAX_BYTES = 1024 * 1024; // ảnh tải về lớn hơn mức này thì bỏ
const AVATAR_MAX_INPUT_PIXELS = 1000 * 1000; // ảnh đại diện thật chỉ cỡ vài trăm pixel mỗi cạnh
const AVATAR_CACHE_SIZE = 500;
const LOOKUP_CACHE_SIZE = 100;
const USER_NOT_FOUND = 216; // mã lỗi mà zca-js coi là "không tìm thấy" trong findUser

const collator = new Intl.Collator("vi");

// Bỏ dấu và hoa/thường để gõ "ha noi" vẫn tìm được "Hà Nội"
const fold = (text) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").replace(/\s+/g, " ").trim().toLowerCase();

// Cả ba tham số đã qua fold() (để tìm nhiều từ khoá mà danh bạ chỉ phải bỏ dấu một lần).
// 0: trùng khít (hoặc đúng username), 1: khớp đầu một từ, 2: khớp giữa chừng, Infinity: không khớp.
// Username chỉ so đúng nguyên chuỗi: nhiều username do Zalo tự sinh nên khớp một phần sẽ ra kết quả vô nghĩa
function rank(needle, names, username = "") {
  if (username && username === needle) return 0;
  return Math.min(
    ...names.map((text) => {
      if (text === needle) return 0;
      if (` ${text}`.includes(` ${needle}`)) return 1;
      return text.includes(needle) ? 2 : Infinity;
    }),
  );
}

// "0912 345 678" hay "+84 912.345.678" -> "84912345678"; không giống số điện thoại thì trả null
function toPhone(text) {
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, "").replace(/^00/, "").replace(/^(840|0)/, "84");
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

// Người chưa đặt ảnh thì Zalo trả URL ảnh mặc định, ví dụ https://s160-ava-talk.zadn.vn/default (cũng thấy
// s120-…), nên chỉ xét phần đường dẫn. Nhóm không có ảnh có thể trả chuỗi rỗng.
function isDefaultAvatar(url) {
  if (!url) return true;
  try {
    return new URL(url).pathname === "/default";
  } catch {
    return false;
  }
}

// getAllFriends trả kiểu User
const toUser = (user) => ({
  userId: String(user.userId),
  userName: user.zaloName || user.username || "",
  displayName: user.displayName || user.zaloName || "",
  username: user.username || "", // chỉ để tìm kiếm
  phone: toPhone(String(user.phoneNumber || "")), // chỉ để tìm kiếm, thường để trống
  avatarUrl: user.avatar,
});

// findUser trả kiểu khác (uid, zalo_name, display_name)
const toFoundUser = (user) => ({
  userId: String(user.uid),
  userName: user.zalo_name || "",
  displayName: user.display_name || user.zalo_name || "",
  avatarUrl: user.avatar,
});

const toBatches = (list) =>
  Array.from({ length: Math.ceil(list.length / BATCH_SIZE) }, (_, i) =>
    list.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE),
  );

const paginate = (list, page) => ({
  info: { page, totalPages: Math.ceil(list.length / PAGE_SIZE), total: list.length },
  items: list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
});

// Bộ nhớ tạm giới hạn số mục: khi đầy thì bỏ mục cũ nhất (Map giữ thứ tự thêm vào)
function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

/**
 * Các endpoint đọc danh bạ. Mỗi hàm nhận dữ liệu đã kiểm tra và trả [mã HTTP, body].
 * `withZalo(run)` đăng nhập rồi chạy `run(api)`, đổi lỗi Zalo thành mã HTTP.
 */
export function createContacts({ config, withZalo, fetchImpl, now, log, describe }) {
  const lookups = []; // thời điểm các lần hỏi Zalo tra số điện thoại trong 1 giờ qua
  const lookupCache = new Map(); // số điện thoại (dạng 84…) -> { at, user } (user = null là không có)
  const avatars = new Map(); // URL ảnh -> Promise<base64 | undefined>. URL chứa mã băm của ảnh nên đổi ảnh là đổi URL

  // Nhớ tạm vài phút để lật trang và tìm kiếm không gọi Zalo liên tục
  function cached(load) {
    let entry = null;
    return (api) => {
      if (!entry || now() - entry.at >= CACHE_TTL) {
        const fresh = { at: now(), value: load(api) };
        fresh.value.catch(() => {
          if (entry === fresh) entry = null; // lỗi thì không nhớ
        });
        entry = fresh;
      }
      return entry.value;
    };
  }

  async function fetchGroups(api, ids) {
    const groups = [];
    for (const batch of toBatches(ids)) {
      const { gridInfoMap } = await api.getGroupInfo(batch);
      for (const [groupId, info] of Object.entries(gridInfoMap ?? {})) {
        groups.push({ groupId, groupName: info.name || "", avatarUrl: info.avt });
      }
    }
    return groups;
  }

  const loadFriends = cached(async (api) => {
    const friends = (await api.getAllFriends()).map(toUser);
    return friends.sort((a, b) => collator.compare(a.displayName, b.displayName));
  });

  const loadGroups = cached(async (api) => {
    const { gridVerMap } = await api.getAllGroups();
    const groups = await fetchGroups(api, Object.keys(gridVerMap ?? {}));
    return groups.sort((a, b) => collator.compare(a.groupName, b.groupName));
  });

  // Tải ảnh với đủ chốt chặn: chỉ https, không theo chuyển hướng, giới hạn thời gian và dung lượng.
  // Hạn chót dùng đồng hồ riêng chạy đua với từng lần đọc chứ không chỉ dựa vào AbortSignal: fetch của Node
  // có thể quên tín hiệu huỷ sau khi đã nhận header (gặp khi test, xảy ra sau một lần gom rác), lúc đó
  // ảnh treo giữa chừng sẽ không bao giờ bị cắt và cả request /get-all-... treo theo.
  async function download(url) {
    if (new URL(url).protocol !== "https:") throw new Error("URL ảnh không phải https");
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("quá hạn tải ảnh"));
      }, AVATAR_TIMEOUT);
    });
    deadline.catch(() => {}); // hết việc trước hạn thì lỗi này không còn ai chờ
    let reader;
    try {
      const request = fetchImpl(url, { redirect: "error", signal: controller.signal });
      const response = await Promise.race([request, deadline]);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (Number(response.headers.get("content-length")) > AVATAR_MAX_BYTES) throw new Error("ảnh quá lớn");
      if (!response.body) throw new Error("ảnh rỗng");
      reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), deadline]);
        if (done) break;
        size += value.length;
        if (size > AVATAR_MAX_BYTES) throw new Error("ảnh quá lớn");
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    } finally {
      clearTimeout(timer);
      reader?.cancel().catch(() => {}); // đóng kết nối nếu còn dở; đã đọc hết thì không có tác dụng
    }
  }

  // Thu nhỏ, nén sang JPEG rồi mã hoá base64. Bất cứ khâu nào lỗi (kể cả sharp không đọc được ảnh)
  // thì bỏ ảnh chứ không trả dữ liệu gốc.
  async function loadAvatar(url) {
    try {
      const small = await sharp(await download(url), { limitInputPixels: AVATAR_MAX_INPUT_PIXELS })
        .resize(AVATAR_PIXELS, AVATAR_PIXELS, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#ffffff" }) // JPEG không có nền trong suốt
        .jpeg({ quality: 75, mozjpeg: true })
        .toBuffer();
      return small.toString("base64");
    } catch (error) {
      log(`Bỏ ảnh đại diện: ${describe(error)}`);
      return undefined;
    }
  }

  // Ảnh mặc định hoặc lỗi thì trả undefined (JSON.stringify bỏ luôn trường này). Ảnh tải được thì nhớ lại,
  // ảnh lỗi thì không nhớ để lần sau thử lại.
  function avatarBase64(url) {
    if (isDefaultAvatar(url)) return undefined;
    const known = avatars.get(url);
    if (known) {
      remember(avatars, url, known, AVATAR_CACHE_SIZE); // đưa lên cuối: mới dùng gần đây
      return known;
    }
    const pending = loadAvatar(url).then((result) => {
      if (!result && avatars.get(url) === pending) avatars.delete(url);
      return result;
    });
    remember(avatars, url, pending, AVATAR_CACHE_SIZE);
    return pending;
  }

  const present = {
    user: async ({ userId, userName, displayName, avatarUrl }) => ({
      userId,
      userName,
      displayName,
      avatar: await avatarBase64(avatarUrl),
    }),
    group: async ({ groupId, groupName, avatarUrl }) => ({
      groupId,
      groupName,
      avatar: await avatarBase64(avatarUrl),
    }),
  };

  async function listPage(all, type, page) {
    const { info, items } = paginate(all, page);
    const results = await Promise.all(items.map(present[type]));
    const message = items.length ? `✅ Trang ${page}/${info.totalPages}.` : "Không có kết quả ở trang này.";
    return [200, { code: 200, message, ...info, results }];
  }

  const friends = ({ page }) => withZalo(async (api) => listPage(await loadFriends(api), "user", page));
  const groups = ({ page }) => withZalo(async (api) => listPage(await loadGroups(api), "group", page));

  // Hỏi Zalo tra người lạ theo số điện thoại. Kết quả (kể cả "không có") được nhớ vài phút, lần hỏi thật mới
  // tính vào hạn mức vì dò nhiều dễ bị Zalo để ý. Lỗi khác 216 được báo chứ không nuốt.
  async function lookUp(api, phone) {
    const hit = lookupCache.get(phone);
    if (hit && now() - hit.at < CACHE_TTL) return { user: hit.user };

    while (lookups.length && now() - lookups[0] >= HOUR) lookups.shift();
    if (lookups.length >= config.maxLookupsPerHour) {
      return { problem: [429, `Đã đạt giới hạn ${config.maxLookupsPerHour} lần tra trên Zalo mỗi giờ`] };
    }
    lookups.push(now());
    try {
      const found = await api.findUser(phone);
      const user = found?.uid ? toFoundUser(found) : null;
      remember(lookupCache, phone, { at: now(), user }, LOOKUP_CACHE_SIZE);
      return { user };
    } catch (error) {
      const code = error?.name === "ZcaApiError" ? error.code : null;
      if (code === USER_NOT_FOUND) {
        remember(lookupCache, phone, { at: now(), user: null }, LOOKUP_CACHE_SIZE);
        return { user: null };
      }
      log(`Tra số điện thoại lỗi: ${describe(error)}`);
      return { problem: code ? [502, `Zalo từ chối tra số điện thoại (mã ${code})`] : [504, "Không tra được trên Zalo, thử lại sau"] };
    }
  }

  // `terms` là các từ khoá đã tách sẵn (xem parseSearchQuery). Mỗi từ khoá được tìm như một lần /search riêng rồi
  // gộp thành một danh sách: ai khớp nhiều từ khoá thì chỉ hiện một lần, xếp theo lần khớp tốt nhất (số điện thoại,
  // rồi trùng khít, khớp đầu từ, khớp giữa chừng; bằng điểm thì theo thứ tự từ khoá, cuối cùng theo tên).
  // Từ 2 từ khoá trở lên thì mỗi kết quả có thêm `matched` (những từ khoá nó khớp) và phản hồi có thêm `notFound`
  // (những từ khoá không ra kết quả nào, tính trên mọi trang). Chỉ một từ khoá thì phản hồi y như trước.
  async function runSearch(api, { terms, page }) {
    const [allFriends, allGroups] = await Promise.all([loadFriends(api), loadGroups(api)]);

    // Bỏ dấu và hoa/thường một lần cho cả danh bạ, dùng chung cho mọi từ khoá
    const candidates = [
      ...allFriends.map((entry) => ({
        type: "user",
        entry,
        name: entry.displayName,
        names: [fold(entry.displayName), fold(entry.userName)],
        username: fold(entry.username),
      })),
      ...allGroups.map((entry) => ({
        type: "group",
        entry,
        name: entry.groupName,
        names: [fold(entry.groupName)],
        username: "",
      })),
    ];

    // Các từ khoá giống nhau sau khi bỏ dấu ("Nam", "nam", "nấm") chỉ tìm một lần
    const queries = [];
    for (const term of terms) {
      const needle = fold(term);
      if (!queries.some((query) => query.needle === needle)) queries.push({ term, needle });
    }
    const multi = queries.length > 1;

    const hits = new Map(); // "user:123" hoặc "group:456" -> kết quả tốt nhất của người/nhóm đó
    const warnings = []; // [mã HTTP, lý do] cho mỗi lần không tra được trên Zalo

    for (const [order, { term, needle }] of queries.entries()) {
      if (!needle) continue; // chỉ toàn dấu kết hợp thì khớp mọi thứ, bỏ qua

      // Khớp lại thì giữ điểm tốt hơn; bằng điểm thì giữ từ khoá đứng trước
      const add = (type, entry, name, score) => {
        const key = `${type}:${type === "user" ? entry.userId : entry.groupId}`;
        let hit = hits.get(key);
        if (!hit) {
          hit = { type, entry, name, score, order, matched: [] };
          hits.set(key, hit);
        } else if (score < hit.score) {
          Object.assign(hit, { score, order });
        }
        if (!hit.matched.includes(term)) hit.matched.push(term);
      };

      // Theo số điện thoại: bạn bè đã có thì dùng luôn, chưa có mới hỏi Zalo. Điểm -1: đứng trên mọi kết quả theo tên
      const phone = toPhone(term);
      if (phone) {
        let found = allFriends.filter((friend) => friend.phone === phone);
        if (!found.length) {
          const { user, problem } = await lookUp(api, phone);
          if (problem) warnings.push(problem);
          if (user) found = [allFriends.find((friend) => friend.userId === user.userId) ?? user];
        }
        for (const entry of found) add("user", entry, entry.displayName, -1);
      }

      // Theo tên
      for (const { type, entry, name, names, username } of candidates) {
        const score = rank(needle, names, username);
        if (score < Infinity) add(type, entry, name, score);
      }
    }

    const matches = [...hits.values()].sort(
      (a, b) => a.score - b.score || a.order - b.order || collator.compare(a.name, b.name),
    );
    const reasons = [...new Set(warnings.map(([, reason]) => reason))].join("; ");

    if (!matches.length && warnings.length) {
      const [status] = warnings[0];
      return [status, { code: status, message: `❌ ${reasons}.` }];
    }
    const { info, items } = paginate(matches, page);
    const results = await Promise.all(
      items.map(async ({ type, entry, matched }) => ({
        type,
        ...(await present[type](entry)),
        ...(multi ? { matched } : {}),
      })),
    );
    const matchedTerms = new Set(matches.flatMap((match) => match.matched));
    const notFound = queries.map((query) => query.term).filter((term) => !matchedTerms.has(term));

    let message = matches.length ? `✅ Tìm thấy ${matches.length} kết quả.` : "Không tìm thấy kết quả nào.";
    if (multi && matches.length && notFound.length) message += ` ⚠️ Không có kết quả cho: ${notFound.join(", ")}.`;
    if (warnings.length) message += ` ⚠️ ${reasons}.`;
    return [200, { code: 200, message, ...info, ...(multi ? { notFound } : {}), results }];
  }

  const search = (input) => withZalo((api) => runSearch(api, input));

  return { friends, groups, search };
}
