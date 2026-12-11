import sharp from "sharp";

const PAGE_SIZE = 8;
const BATCH_SIZE = 50; // số id mỗi lần hỏi Zalo thông tin nhóm / người dùng
const CACHE_TTL = 5 * 60_000;
const HOUR = 60 * 60_000;
const AVATAR_PIXELS = 120;
const AVATAR_TIMEOUT = 8000;
const USER_NOT_FOUND = 216; // mã lỗi Zalo khi số điện thoại không có tài khoản

const collator = new Intl.Collator("vi");

// Bỏ dấu và hoa/thường để gõ "ha noi" vẫn tìm được "Hà Nội"
const fold = (text) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").replace(/\s+/g, " ").trim().toLowerCase();

// 0: trùng khít, 1: khớp từ đầu một từ, 2: khớp giữa chừng, Infinity: không khớp
function rank(needle, ...names) {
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

// Người chưa đặt ảnh được Zalo trả URL ảnh mặc định (…/default); nhóm không có ảnh có thể trả chuỗi rỗng
const hasOwnAvatar = (url) => Boolean(url) && !/\/default(\.\w+)?($|\?)/i.test(url);

// getAllFriends và getUserInfo trả kiểu User
const toUser = (user) => ({
  userId: String(user.userId),
  userName: user.zaloName || user.username || "",
  displayName: user.displayName || user.zaloName || "",
  username: user.username || "", // chỉ dùng để tìm kiếm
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

/** Các endpoint đọc danh bạ. Mỗi hàm nhận (api của zca-js, dữ liệu đã kiểm tra) và trả [mã HTTP, body]. */
export function createContacts({ config, fetchImpl, now, log, describe }) {
  const lookups = []; // thời điểm các lần tra số điện thoại / username trong 1 giờ qua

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

  // Tải ảnh, thu nhỏ, nén sang JPEG rồi mã hoá base64.
  // Không có ảnh riêng hoặc tải lỗi thì trả undefined (JSON.stringify sẽ bỏ luôn trường này).
  async function avatarBase64(url) {
    if (!hasOwnAvatar(url)) return undefined;
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(AVATAR_TIMEOUT) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const original = Buffer.from(await response.arrayBuffer());
      const small = await sharp(original)
        .resize(AVATAR_PIXELS, AVATAR_PIXELS, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#ffffff" }) // JPEG không có nền trong suốt
        .jpeg({ quality: 75, mozjpeg: true })
        .toBuffer()
        .catch(() => original); // không nén được thì dùng ảnh gốc
      return small.toString("base64");
    } catch (error) {
      log(`Không tải được ảnh đại diện: ${describe(error)}`);
      return undefined;
    }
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

  const friends = async (api, { page }) => listPage(await loadFriends(api), "user", page);
  const groups = async (api, { page }) => listPage(await loadGroups(api), "group", page);

  // Tra người dùng trên Zalo, có hạn mức riêng vì dò số điện thoại nhiều dễ bị Zalo để ý
  async function lookUp(api, phone, username) {
    while (lookups.length && now() - lookups[0] >= HOUR) lookups.shift();
    if (lookups.length >= config.maxLookupsPerHour) {
      return { problem: [429, `Đã đạt giới hạn ${config.maxLookupsPerHour} lần tra trên Zalo mỗi giờ`] };
    }
    lookups.push(now());
    try {
      const found = await (phone ? api.findUser(phone) : api.findUserByUsername(username));
      return { user: found?.uid ? toFoundUser(found) : null };
    } catch (error) {
      const code = error?.name === "ZcaApiError" ? error.code : null;
      // Không có tài khoản thì Zalo cũng báo lỗi (216 với số điện thoại, còn username thì không rõ mã)
      if (code === USER_NOT_FOUND || (username && code)) return {};
      log(`Tra người dùng lỗi: ${describe(error)}`);
      return {
        problem: code
          ? [502, `Zalo từ chối tra số điện thoại (mã ${code})`]
          : [504, "Không tra được trên Zalo, thử lại sau"],
      };
    }
  }

  async function search(api, { q, page }) {
    const [allFriends, allGroups] = await Promise.all([loadFriends(api), loadGroups(api)]);
    const needle = fold(q);
    let matches = [
      ...allFriends.map((entry) => ({
        type: "user",
        entry,
        name: entry.displayName,
        score: rank(needle, entry.displayName, entry.userName, entry.username),
      })),
      ...allGroups.map((entry) => ({
        type: "group",
        entry,
        name: entry.groupName,
        score: rank(needle, entry.groupName),
      })),
    ]
      .filter((match) => match.score < Infinity)
      .sort((a, b) => a.score - b.score || collator.compare(a.name, b.name));

    // Người chưa kết bạn không có trong danh bạ nên phải hỏi Zalo: theo số điện thoại,
    // hoặc theo username (chỉ khi chưa tìm thấy gì, để đỡ tốn hạn mức)
    const phone = toPhone(q);
    const username = !phone && !matches.length && /^[a-z0-9._]{6,20}$/i.test(q) ? q : null;
    let warning; // [mã HTTP, lý do] nếu không tra được trên Zalo
    if (phone || username) {
      const { user, problem } = await lookUp(api, phone, username);
      warning = problem;
      if (user) {
        // Đã là bạn thì lấy bản trong danh bạ (có tên gợi nhớ). Kết quả này đưa lên đầu
        const entry = allFriends.find((friend) => friend.userId === user.userId) ?? user;
        matches = [{ type: "user", entry }, ...matches.filter((match) => match.entry.userId !== user.userId)];
      }
    }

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

  /** Trong các id được hỏi, trả về thông tin những cái không nằm trong ALLOWED_THREADS. */
  async function checkAllowed(api, { threads }) {
    const [allFriends, allGroups] = await Promise.all([loadFriends(api), loadGroups(api)]);
    const userById = new Map(allFriends.map((user) => [user.userId, user]));
    const groupById = new Map(allGroups.map((group) => [group.groupId, group]));

    const isAllowed = ({ type, id }) =>
      type
        ? config.allowed.has(`${type}:${id}`)
        : config.allowed.has(`user:${id}`) || config.allowed.has(`group:${id}`);

    const blocked = threads
      // id không ghi loại thì tự nhận diện qua danh sách nhóm và danh bạ
      .map(({ type, id }) => ({ id, type: type ?? (groupById.has(id) ? "group" : userById.has(id) ? "user" : null) }))
      .filter((thread) => !isAllowed(thread));

    // Người chưa kết bạn và nhóm mình không còn tham gia: hỏi thêm Zalo để lấy tên
    const strangers = blocked.filter(({ type, id }) => type !== "group" && !userById.has(id));
    for (const user of await fetchUsers(api, strangers.map(({ id }) => id))) userById.set(user.userId, user);
    const otherGroups = blocked.filter(({ type, id }) => type === "group" && !groupById.has(id));
    for (const group of await fetchGroups(api, otherGroups.map(({ id }) => id))) groupById.set(group.groupId, group);

    const results = blocked.map(({ type, id }) => {
      if (type === "group") return { type, groupId: id, groupName: groupById.get(id)?.groupName ?? "" };
      const user = userById.get(id);
      if (!type && !user) return { type: "unknown", threadId: id };
      return { type: "user", userId: id, userName: user?.userName ?? "", displayName: user?.displayName ?? "" };
    });

    const message = results.length
      ? `⚠️ ${results.length} mục không nằm trong ALLOWED_THREADS.`
      : "✅ Tất cả đều nằm trong ALLOWED_THREADS.";
    return [200, { code: 200, message, results }];
  }

  return { friends, groups, search, checkAllowed };
}
