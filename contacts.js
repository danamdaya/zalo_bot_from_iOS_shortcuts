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
// Mã lỗi Zalo được coi là "không có tài khoản". 216 là mã đã biết khi tra số điện thoại; mã cho username
// chưa xác minh được, nếu gặp mã khác thì thêm vào đây
const NOT_FOUND_CODES = new Set([216]);
const ALL_ALLOWED = "✅ Tất cả đều nằm trong ALLOWED_THREADS.";

const collator = new Intl.Collator("vi");

// Bỏ dấu và hoa/thường để gõ "ha noi" vẫn tìm được "Hà Nội"
const fold = (text) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").replace(/\s+/g, " ").trim().toLowerCase();

// 0: trùng khít (hoặc đúng username), 1: khớp đầu một từ, 2: khớp giữa chừng, Infinity: không khớp.
// Username chỉ so đúng nguyên chuỗi: nhiều username do Zalo tự sinh nên khớp một phần sẽ ra kết quả vô nghĩa
function rank(needle, names, username = "") {
  if (username && fold(username) === needle) return 0;
  return Math.min(
    ...names.map((name) => {
      const text = fold(name);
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

// getAllFriends và getUserInfo trả kiểu User
const toUser = (user) => ({
  userId: String(user.userId),
  userName: user.zaloName || user.username || "",
  displayName: user.displayName || user.zaloName || "",
  username: user.username || "", // chỉ để tìm kiếm
  phone: toPhone(String(user.phoneNumber || "")), // chỉ để tìm kiếm, thường để trống
  avatarUrl: user.avatar,
});

// findUser và findUserByUsername trả kiểu khác (uid, zalo_name, display_name)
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
  const lookups = []; // thời điểm các lần hỏi Zalo tra số điện thoại / username trong 1 giờ qua
  const lookupCache = new Map(); // "phone:84…" | "username:abc" -> { at, user } (user = null là không có)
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

  async function fetchUsers(api, ids) {
    const users = [];
    for (const batch of toBatches(ids)) {
      const { changed_profiles: profiles } = await api.getUserInfo(batch);
      users.push(...Object.values(profiles ?? {}).map(toUser));
    }
    return users;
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

  // Hỏi Zalo tra người lạ theo số điện thoại hoặc username. Kết quả (kể cả "không có") được nhớ vài phút,
  // lần hỏi thật mới tính vào hạn mức vì dò nhiều dễ bị Zalo để ý. Lỗi khác 216 được báo chứ không nuốt.
  async function lookUp(api, { phone, username }) {
    const key = phone ? `phone:${phone}` : `username:${username}`;
    const hit = lookupCache.get(key);
    if (hit && now() - hit.at < CACHE_TTL) return { user: hit.user };

    while (lookups.length && now() - lookups[0] >= HOUR) lookups.shift();
    if (lookups.length >= config.maxLookupsPerHour) {
      return { problem: [429, `Đã đạt giới hạn ${config.maxLookupsPerHour} lần tra trên Zalo mỗi giờ`] };
    }
    lookups.push(now());
    try {
      const found = await (phone ? api.findUser(phone) : api.findUserByUsername(username));
      const user = found?.uid ? toFoundUser(found) : null;
      remember(lookupCache, key, { at: now(), user }, LOOKUP_CACHE_SIZE);
      return { user };
    } catch (error) {
      const code = error?.name === "ZcaApiError" ? error.code : null;
      if (NOT_FOUND_CODES.has(code)) {
        remember(lookupCache, key, { at: now(), user: null }, LOOKUP_CACHE_SIZE);
        return { user: null };
      }
      log(`Tra người dùng lỗi: ${describe(error)}`);
      const what = phone ? "số điện thoại" : "username";
      return { problem: code ? [502, `Zalo từ chối tra ${what} (mã ${code})`] : [504, "Không tra được trên Zalo, thử lại sau"] };
    }
  }

  async function runSearch(api, { q, page, byUsername }) {
    const [allFriends, allGroups] = await Promise.all([loadFriends(api), loadGroups(api)]);

    // Theo số điện thoại hoặc username ("@abc"): bạn bè đã có thì dùng luôn, chưa có mới hỏi Zalo
    const phone = byUsername ? null : toPhone(q);
    let found = [];
    let warning; // [mã HTTP, lý do] nếu không tra được trên Zalo
    if (phone || byUsername) {
      found = allFriends.filter((friend) =>
        phone ? friend.phone === phone : friend.username.toLowerCase() === q.toLowerCase(),
      );
      if (!found.length) {
        const { user, problem } = await lookUp(api, phone ? { phone } : { username: q });
        warning = problem;
        if (user) found = [allFriends.find((friend) => friend.userId === user.userId) ?? user];
      }
    }

    // Theo tên (không áp dụng khi đã chỉ định username)
    const needle = fold(q);
    const byName = byUsername
      ? []
      : [
          ...allFriends.map((entry) => ({
            type: "user",
            entry,
            name: entry.displayName,
            score: rank(needle, [entry.displayName, entry.userName], entry.username),
          })),
          ...allGroups.map((entry) => ({ type: "group", entry, name: entry.groupName, score: rank(needle, [entry.groupName]) })),
        ]
          .filter((match) => match.score < Infinity)
          .sort((a, b) => a.score - b.score || collator.compare(a.name, b.name));

    const matches = [
      ...found.map((entry) => ({ type: "user", entry })),
      ...byName.filter((match) => !found.some((user) => user.userId === match.entry.userId)),
    ];

    if (!matches.length && warning) {
      return [warning[0], { code: warning[0], message: `❌ ${warning[1]}.` }];
    }
    const { info, items } = paginate(matches, page);
    const results = await Promise.all(
      items.map(async ({ type, entry }) => ({ type, ...(await present[type](entry)) })),
    );
    let message = matches.length ? `✅ Tìm thấy ${matches.length} kết quả.` : "Không tìm thấy kết quả nào.";
    if (warning) message += ` ⚠️ ${warning[1]}.`;
    return [200, { code: 200, message, ...info, results }];
  }

  const search = (input) => withZalo((api) => runSearch(api, input));

  // Mục nào đã nằm trong ALLOWED_THREADS thì khỏi hỏi Zalo. ID trần (không ghi user:/group:) được coi là
  // đã cho phép nếu có user:ID hoặc group:ID; muốn so chặt cả loại thì ghi rõ user:/group:
  const isBlocked = ({ type, id }) =>
    type
      ? !config.allowed.has(`${type}:${id}`)
      : !config.allowed.has(`user:${id}`) && !config.allowed.has(`group:${id}`);

  /** Trong các id được hỏi, trả về thông tin những cái không nằm trong ALLOWED_THREADS. */
  async function checkAllowed({ threads }) {
    const blocked = threads.filter(isBlocked);
    if (!blocked.length) return [200, { code: 200, message: ALL_ALLOWED, results: [] }];

    return withZalo(async (api) => {
      const [allFriends, allGroups] = await Promise.all([loadFriends(api), loadGroups(api)]);
      const userById = new Map(allFriends.map((user) => [user.userId, user]));
      const groupById = new Map(allGroups.map((group) => [group.groupId, group]));

      // id không ghi loại thì tự nhận diện qua danh sách nhóm và danh bạ
      const items = blocked.map(({ type, id }) => ({
        id,
        type: type ?? (groupById.has(id) ? "group" : userById.has(id) ? "user" : null),
      }));

      // Người chưa kết bạn và nhóm mình không còn tham gia: hỏi thêm Zalo để lấy tên
      const strangers = items.filter(({ type, id }) => type !== "group" && !userById.has(id));
      for (const user of await fetchUsers(api, strangers.map(({ id }) => id))) userById.set(user.userId, user);
      const otherGroups = items.filter(({ type, id }) => type === "group" && !groupById.has(id));
      for (const group of await fetchGroups(api, otherGroups.map(({ id }) => id))) groupById.set(group.groupId, group);

      const results = items.map(({ type, id }) => {
        if (type === "group") return { type, groupId: id, groupName: groupById.get(id)?.groupName ?? "" };
        const user = userById.get(id);
        if (!type && !user) return { type: "unknown", threadId: id };
        return { type: "user", userId: id, userName: user?.userName ?? "", displayName: user?.displayName ?? "" };
      });
      return [200, { code: 200, message: `⚠️ ${results.length} mục không nằm trong ALLOWED_THREADS.`, results }];
    });
  }

  return { friends, groups, search, checkAllowed };
}
