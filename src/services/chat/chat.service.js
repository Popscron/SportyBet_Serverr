/**
 * WhatsApp-style chat API for the MiniGen chat app (replaces the old Vercel
 * "kilochat-server"). Mounted at /chat — the app calls /chat/api/...
 *
 * Sign-in uses the normal MiniGen login (SportyBet number + password, then the
 * code shown in the SportyBet app): /api/auth/minigen/login-request + verify-login.
 * The token it returns is what this API accepts.
 */
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../../../models/user");
const ChatProfile = require("../../../models/ChatProfile");
const ChatThread = require("../../../models/ChatThread");
const ChatMessage = require("../../../models/ChatMessage");
const ChatSession = require("../../../models/ChatSession");
const { jwtSecret } = require("../../config/auth.config");
const { emitToUsers } = require("./chat.socket");

/** Points one generator use costs (owners/admins are free). */
const GENERATOR_USE_COST = 1;
const MAX_MESSAGES_PER_CHAT = 200;

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const clip = (v, n) => String(v ?? "").trim().slice(0, n);
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const fail = (res, status, error) => res.status(status).json({ success: false, error });

const digitsTail = (phone) => String(phone || "").replace(/\D/g, "").slice(-9);

async function ensureProfile(user) {
  let profile = await ChatProfile.findOne({ userId: user._id });
  if (!profile) {
    profile = await ChatProfile.create({
      userId: user._id,
      name: user.name || user.username || user.mobileNumber || "User",
    });
  }
  return profile;
}

function toProfile(user, profile) {
  return {
    id: String(user._id),
    name: profile?.name || user.name || user.username || "User",
    phone: user.mobileNumber || "",
    avatar: profile?.avatar || "",
    about: profile?.about || "",
    note: profile?.note || "",
    points: round1(user.minigenPoints),
    status: profile?.status || "active",
    isOwner: user.role === "admin",
  };
}

function toContact(user, profile) {
  return {
    id: String(user._id),
    name: profile?.name || user.name || user.username || "User",
    phone: user.mobileNumber || "",
    avatar: profile?.avatar || "",
    about: profile?.about || "",
    lastSeen: profile?.lastSeen ? new Date(profile.lastSeen).toISOString() : undefined,
  };
}

function toChat(thread, me) {
  const mine = thread.members.find((m) => String(m.userId) === String(me)) || {};
  return {
    id: String(thread._id),
    type: thread.type,
    participantIds: thread.members.map((m) => String(m.userId)).filter((id) => id !== String(me)),
    name: thread.type === "group" ? thread.name : undefined,
    avatar: thread.type === "group" ? thread.avatar || undefined : undefined,
    pinned: !!mine.pinned,
    muted: !!mine.muted,
    favourite: !!mine.favourite,
    archived: !!mine.archived,
    unreadCount: mine.unreadCount || 0,
    clearedAt: mine.clearedAt ? new Date(mine.clearedAt).toISOString() : undefined,
    pinnedMessage: thread.pinnedMessage || undefined,
    community: !!thread.community,
  };
}

function toMessage(m) {
  return {
    id: String(m._id),
    chatId: String(m.chatId),
    senderId: String(m.senderId),
    type: m.type,
    text: m.text,
    createdAt: new Date(m.createdAt).toISOString(),
    status: m.status,
  };
}

/**
 * Auth for every chat route: a valid SportyBet/MiniGen token, a chat session that
 * was not logged out from "Linked devices", and a chat profile that is not suspended.
 */
async function chatAuth(req, res, next) {
  const token = req.header("Authorization")?.replace("Bearer ", "");
  if (!token) return fail(res, 401, "Please sign in.");
  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret);
  } catch {
    return fail(res, 401, "Session expired. Please sign in again.");
  }
  const user = await User.findById(decoded.id).lean();
  if (!user) return fail(res, 401, "Session expired. Please sign in again.");
  if (decoded.chatSid) {
    const session = await ChatSession.findById(decoded.chatSid).lean();
    if (!session || session.revoked) return fail(res, 401, "This device was logged out.");
    ChatSession.updateOne({ _id: session._id }, { $set: { lastActiveAt: new Date() } }).exec();
    req.chatSessionId = String(session._id);
  }
  const profile = await ensureProfile(user);
  if (profile.status === "suspended" && user.role !== "admin") {
    return fail(res, 403, "Your account is suspended. Contact the admin.");
  }
  ChatProfile.updateOne({ _id: profile._id }, { $set: { lastSeen: new Date() } }).exec();
  req.user = user;
  req.chatProfile = profile;
  next();
}

function ownerOnly(req, res, next) {
  if (req.user?.role !== "admin") return fail(res, 403, "Only the owner can do this.");
  next();
}

// ---------------------------------------------------------------- inbox

async function bootstrap(req, res) {
  const me = req.user._id;
  const threads = await ChatThread.find({ "members.userId": me }).sort({ lastMessageAt: -1 }).limit(300).lean();

  const otherIds = [...new Set(threads.flatMap((t) => t.members.map((m) => String(m.userId))))].filter(
    (id) => id !== String(me)
  );
  const [users, profiles] = await Promise.all([
    User.find({ _id: { $in: otherIds } }).select("name username mobileNumber").lean(),
    ChatProfile.find({ userId: { $in: otherIds } }).lean(),
  ]);
  const profileOf = new Map(profiles.map((p) => [String(p.userId), p]));

  const messageLists = await Promise.all(
    threads.map((t) => {
      const mine = t.members.find((m) => String(m.userId) === String(me));
      const filter = { chatId: t._id };
      if (mine?.clearedAt) filter.createdAt = { $gt: mine.clearedAt };
      return ChatMessage.find(filter).sort({ createdAt: -1 }).limit(MAX_MESSAGES_PER_CHAT).lean();
    })
  );

  return res.json({
    success: true,
    me: toProfile(req.user, req.chatProfile),
    contacts: users.map((u) => toContact(u, profileOf.get(String(u._id)))),
    chats: threads.map((t) => toChat(t, me)),
    messages: messageLists.flat().reverse().map(toMessage),
  });
}

/** POST /api/chats { phone } — start (or reopen) a direct chat with a SportyBet number. */
async function startChat(req, res) {
  const tail = digitsTail(req.body?.phone);
  if (tail.length < 9) return fail(res, 400, "Enter a valid phone number.");
  const other = await User.findOne({ mobileNumber: { $regex: `${tail}$` } }).lean();
  if (!other) return fail(res, 404, "That number is not on SportyBet.");
  if (String(other._id) === String(req.user._id)) return fail(res, 400, "That is your own number.");
  const otherProfile = await ensureProfile(other);

  const directKey = [String(req.user._id), String(other._id)].sort().join(":");
  let thread = await ChatThread.findOne({ directKey }).lean();
  if (!thread) {
    thread = (
      await ChatThread.create({
        type: "direct",
        directKey,
        createdBy: req.user._id,
        members: [{ userId: req.user._id }, { userId: other._id }],
      })
    ).toObject();
  }
  return res.json({ success: true, chat: toChat(thread, req.user._id), contact: toContact(other, otherProfile) });
}

async function sendMessage(req, res) {
  const { chatId } = req.params;
  const text = clip(req.body?.text, 4000);
  if (!isId(chatId)) return fail(res, 404, "Chat not found.");
  if (!text) return fail(res, 400, "Message is empty.");

  const thread = await ChatThread.findOne({ _id: chatId, "members.userId": req.user._id });
  if (!thread) return fail(res, 404, "Chat not found.");

  const message = await ChatMessage.create({ chatId: thread._id, senderId: req.user._id, type: "text", text });
  const others = thread.members.filter((m) => String(m.userId) !== String(req.user._id));
  await ChatThread.updateOne(
    { _id: thread._id },
    {
      $set: { lastMessageAt: message.createdAt },
      $inc: Object.fromEntries(
        thread.members.map((m, i) => [`members.${i}.unreadCount`, String(m.userId) === String(req.user._id) ? 0 : 1])
      ),
    }
  );

  const payload = toMessage(message);
  emitToUsers(others.map((m) => String(m.userId)), "message:new", payload);
  return res.json({ success: true, message: payload });
}

/** PATCH /api/chats/:chatId — my own state for that chat (unreadCount: 0, pinned, muted...). */
async function updateChat(req, res) {
  const { chatId } = req.params;
  if (!isId(chatId)) return fail(res, 404, "Chat not found.");
  const thread = await ChatThread.findOne({ _id: chatId, "members.userId": req.user._id }).lean();
  if (!thread) return fail(res, 404, "Chat not found.");
  const index = thread.members.findIndex((m) => String(m.userId) === String(req.user._id));

  const body = req.body || {};
  const set = {};
  if (body.unreadCount === 0) set[`members.${index}.unreadCount`] = 0;
  for (const key of ["pinned", "muted", "favourite", "archived"]) {
    if (typeof body[key] === "boolean") set[`members.${index}.${key}`] = body[key];
  }
  if (body.clearedAt) set[`members.${index}.clearedAt`] = new Date(body.clearedAt);
  if (Object.keys(set).length) await ChatThread.updateOne({ _id: thread._id }, { $set: set });

  if (body.unreadCount === 0) {
    await ChatMessage.updateMany(
      { chatId: thread._id, senderId: { $ne: req.user._id }, status: { $ne: "read" } },
      { $set: { status: "read" } }
    );
  }
  return res.json({ success: true });
}

async function updateMe(req, res) {
  const body = req.body || {};
  const set = {};
  if (body.name !== undefined) set.name = clip(body.name, 40) || req.chatProfile.name;
  if (body.about !== undefined) set.about = clip(body.about, 140);
  if (body.note !== undefined) set.note = clip(body.note, 60);
  // Avatars are small data URLs or https links; anything else is ignored.
  if (body.avatar !== undefined) {
    const a = String(body.avatar || "");
    if (!a || /^https?:\/\//.test(a) || (/^data:image\//.test(a) && a.length < 400_000)) set.avatar = a;
  }
  const profile = await ChatProfile.findOneAndUpdate({ userId: req.user._id }, { $set: set }, { new: true });
  return res.json({ success: true, user: toProfile(req.user, profile) });
}

// ---------------------------------------------------------------- points

async function useGenerator(req, res) {
  if (req.user.role === "admin") {
    return res.json({ success: true, points: round1(req.user.minigenPoints), isOwner: true });
  }
  const updated = await User.findOneAndUpdate(
    { _id: req.user._id, minigenPoints: { $gte: GENERATOR_USE_COST } },
    { $inc: { minigenPoints: -GENERATOR_USE_COST } },
    { new: true }
  ).lean();
  if (!updated) {
    return res.status(402).json({
      success: false,
      error: `Not enough points. This needs ${GENERATOR_USE_COST} and you have ${round1(req.user.minigenPoints)}.`,
      points: round1(req.user.minigenPoints),
    });
  }
  return res.json({ success: true, points: round1(updated.minigenPoints), isOwner: false });
}

// ---------------------------------------------------------------- devices

async function registerDevice(req, res) {
  const body = req.body || {};
  const kind = ["phone", "tablet", "desktop", "browser"].includes(body.kind) ? body.kind : "phone";
  let session = req.chatSessionId ? await ChatSession.findById(req.chatSessionId) : null;
  if (!session) {
    session = await ChatSession.create({
      userId: req.user._id,
      name: clip(body.name || body.deviceName, 60) || "Phone",
      kind,
      platform: clip(body.platform, 30),
      deviceId: clip(body.deviceId, 100),
    });
  }
  // A token tied to this session, so "Log out" in Linked devices really signs it out.
  const token = req.chatSessionId
    ? undefined
    : jwt.sign({ id: req.user._id, minigen: true, chatSid: String(session._id) }, jwtSecret, { expiresIn: "30d" });
  return res.json({ success: true, token, sessionId: String(session._id), device: toDevice(session, String(session._id)) });
}

function toDevice(s, currentId) {
  return {
    id: String(s._id),
    name: s.name,
    kind: s.kind,
    platform: s.platform,
    lastActiveAt: s.lastActiveAt ? new Date(s.lastActiveAt).toISOString() : undefined,
    current: String(s._id) === currentId,
  };
}

async function listDevices(req, res) {
  const sessions = await ChatSession.find({ userId: req.user._id, revoked: false }).sort({ lastActiveAt: -1 }).limit(20).lean();
  return res.json({
    success: true,
    devices: sessions.map((s) => toDevice(s, req.chatSessionId)),
    currentId: req.chatSessionId || null,
  });
}

async function logoutDevice(req, res) {
  const { id } = req.params;
  if (!isId(id)) return fail(res, 404, "Device not found.");
  const session = await ChatSession.findOneAndUpdate({ _id: id, userId: req.user._id }, { $set: { revoked: true } });
  if (!session) return fail(res, 404, "Device not found.");
  emitToUsers([String(req.user._id)], "session:revoked", { sessionId: String(session._id) });
  return res.json({ success: true });
}

// ---------------------------------------------------------------- owner / admin

function toAdminUser(user, profile) {
  return {
    id: String(user._id),
    name: profile?.name || user.name || user.username || "User",
    phone: user.mobileNumber || "",
    points: round1(user.minigenPoints),
    status: profile?.status || "active",
    isOwner: user.role === "admin",
  };
}

async function listUsers(req, res) {
  const profiles = await ChatProfile.find({}).sort({ createdAt: -1 }).limit(1000).lean();
  const users = await User.find({ _id: { $in: profiles.map((p) => p.userId) } })
    .select("name username mobileNumber minigenPoints role")
    .lean();
  const userOf = new Map(users.map((u) => [String(u._id), u]));
  return res.json({
    success: true,
    users: profiles.filter((p) => userOf.has(String(p.userId))).map((p) => toAdminUser(userOf.get(String(p.userId)), p)),
  });
}

/** POST /api/users { phone, name?, points? } — give an existing SportyBet number chat access. */
async function createUser(req, res) {
  const tail = digitsTail(req.body?.phone);
  if (tail.length < 9) return fail(res, 400, "Enter a valid phone number.");
  const user = await User.findOne({ mobileNumber: { $regex: `${tail}$` } }).lean();
  if (!user) return fail(res, 404, "That number has no SportyBet account. They must sign up on SportyBet first.");

  const profile = await ensureProfile(user);
  const set = { status: "active" };
  if (clip(req.body?.name, 40)) set.name = clip(req.body.name, 40);
  await ChatProfile.updateOne({ _id: profile._id }, { $set: set });

  const points = Number(req.body?.points);
  const fresh = Number.isFinite(points) && points > 0
    ? await User.findByIdAndUpdate(user._id, { $inc: { minigenPoints: points } }, { new: true }).lean()
    : user;
  return res.json({ success: true, user: toAdminUser(fresh, { ...profile.toObject(), ...set }) });
}

async function updateUser(req, res) {
  const { id } = req.params;
  if (!isId(id)) return fail(res, 404, "User not found.");
  const user = await User.findById(id).lean();
  if (!user) return fail(res, 404, "User not found.");
  const body = req.body || {};

  const profileSet = {};
  if (clip(body.name, 40)) profileSet.name = clip(body.name, 40);
  if (body.status === "active" || body.status === "suspended") profileSet.status = body.status;
  const profile = await ChatProfile.findOneAndUpdate(
    { userId: user._id },
    { $set: profileSet, $setOnInsert: { userId: user._id } },
    { new: true, upsert: true }
  );

  const userUpdate = {};
  const points = Number(body.points);
  const addPoints = Number(body.addPoints);
  if (Number.isFinite(points) && points >= 0) userUpdate.$set = { minigenPoints: round1(points) };
  else if (Number.isFinite(addPoints) && addPoints !== 0) userUpdate.$inc = { minigenPoints: addPoints };
  const fresh = Object.keys(userUpdate).length ? await User.findByIdAndUpdate(user._id, userUpdate, { new: true }).lean() : user;

  if (profileSet.status === "suspended") {
    await ChatSession.updateMany({ userId: user._id }, { $set: { revoked: true } });
  }
  return res.json({ success: true, user: toAdminUser(fresh, profile) });
}

/** DELETE /api/users/:id — removes chat access (the SportyBet account itself is untouched). */
async function deleteUser(req, res) {
  const { id } = req.params;
  if (!isId(id)) return fail(res, 404, "User not found.");
  await Promise.all([
    ChatProfile.deleteOne({ userId: id }),
    ChatSession.updateMany({ userId: id }, { $set: { revoked: true } }),
  ]);
  return res.json({ success: true });
}

/** The old number-only login is gone: anyone could sign in as any number. */
function phoneLoginRemoved(req, res) {
  return fail(
    res,
    410,
    "Sign in with your SportyBet number and password, then the code shown in the SportyBet app."
  );
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
  console.error("Chat API error:", err);
  if (!res.headersSent) fail(res, 500, "Server error");
});

module.exports = {
  chatAuth: wrap(chatAuth),
  ownerOnly,
  bootstrap: wrap(bootstrap),
  startChat: wrap(startChat),
  sendMessage: wrap(sendMessage),
  updateChat: wrap(updateChat),
  updateMe: wrap(updateMe),
  useGenerator: wrap(useGenerator),
  registerDevice: wrap(registerDevice),
  listDevices: wrap(listDevices),
  logoutDevice: wrap(logoutDevice),
  listUsers: wrap(listUsers),
  createUser: wrap(createUser),
  updateUser: wrap(updateUser),
  deleteUser: wrap(deleteUser),
  phoneLoginRemoved,
  GENERATOR_USE_COST,
};
