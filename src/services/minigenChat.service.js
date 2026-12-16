const User = require("../../models/user");

/** Points charged for one AI chat generation (screenshot saves are charged separately). */
const CHAT_GENERATION_COST = 8;
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_MODEL = "openai/gpt-4o-mini";
const MAX_CHATS = 12;
const MAX_MESSAGES = 14;

function platformAppName(platform) {
  if (platform === "telegram") return "Telegram";
  if (platform === "imessage") return "iMessage / Apple Messages";
  return "WhatsApp";
}

function normalizePlatform(value) {
  const p = String(value || "")
    .toLowerCase()
    .replace(/\s+/g, "");
  if (p === "telegram") return "telegram";
  if (
    p === "imessage" ||
    p === "imessages" ||
    p === "iosmessages" ||
    p === "applemessages" ||
    p === "iphone" ||
    p === "messages" ||
    p === "sms"
  ) {
    return "imessage";
  }
  return "whatsapp";
}

const round1 = (n) => Math.round(Number(n) * 10) / 10;
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Take points only if the balance covers it (one atomic update). */
async function chargePoints(userId, amount) {
  const user = await User.findOneAndUpdate(
    { _id: userId, minigenPoints: { $gte: amount } },
    { $inc: { minigenPoints: -amount } },
    { new: true, projection: { minigenPoints: 1 } }
  );
  return user ? round1(user.minigenPoints) : null;
}

async function refundPoints(userId, amount) {
  const user = await User.findByIdAndUpdate(
    userId,
    { $inc: { minigenPoints: amount } },
    { new: true, projection: { minigenPoints: 1 } }
  );
  return user ? round1(user.minigenPoints) : null;
}

function buildPrompt({ mode, platform, context, contacts, chats, chatName, isGroup }) {
  const app = platformAppName(platform);
  const isIMessage = platform === "imessage";
  const base =
    `You write realistic ${app} content for a screenshot generator used in Ghana. ` +
    `Use natural, casual Ghanaian English (light pidgin is fine), short phone-style messages, ` +
    `occasional emojis. Never use real public figures. Reply with JSON only, no prose.` +
    (isIMessage
      ? ` This is the iPhone Messages inbox (iMessage + SMS): mix personal contacts, phone numbers, and service senders like MobileMoney, MTN, ECG, ECOBANK, NALO. Message previews look like real SMS alerts (GHS amounts, balances, OTPs).`
      : "");
  const ctx = `Context from the user: "${clip(context, 600) || (isIMessage ? "everyday SMS and MoMo alerts on an iPhone Messages inbox" : "friendly everyday chats")}".`;

  if (mode === "conversation") {
    return {
      system: base,
      user:
        `${ctx}\nWrite one ${isGroup ? "group" : "one-to-one"} conversation named "${clip(chatName, 40) || "Chat"}"` +
        ` between "me" (the phone owner) and ${isGroup ? "several group members" : "that contact"}.` +
        ` Return {"messages":[{"fromMe":boolean,"sender":string,"text":string,"time":"h:mm am/pm"}]}` +
        ` with 8 to ${MAX_MESSAGES} messages in time order. For group messages not from me, set sender to a short first name.`,
    };
  }

  const fixedNames = Array.isArray(chats) && chats.length ? chats : null;
  const names = fixedNames
    ? fixedNames.map((c) => `"${clip(c.name, 40)}"${c.isGroup ? " (group)" : ""}`).join(", ")
    : (contacts || []).length
    ? `Use these contact names first: ${(contacts || []).map((c) => `"${clip(c, 40)}"`).join(", ")}. Fill the rest with Ghanaian names${isIMessage ? ", phone numbers, and SMS service names" : " or group names"}.`
    : isIMessage
    ? "Use a mix of Ghanaian contact names, local phone numbers (+233…), and SMS services (MobileMoney, MTN, ECG, ECOBANK, CediCards, NALO)."
    : "Use Ghanaian first names and a few group names.";

  return {
    system: base,
    user:
      `${ctx}\n` +
      (fixedNames
        ? `Write the latest message for each of these chats, in this order: ${names}.`
        : `Create up to ${MAX_CHATS} chats for a chat list screen. ${names}`) +
      ` Return {"chats":[{"name":string,"isGroup":boolean,"lastMessage":string,"fromMe":boolean,"time":string,"unread":number,"muted":boolean}]}` +
      ` newest first. lastMessage under 100 characters. unread is 0 when fromMe is true.` +
      ` time can be "h:mm AM/PM", "Yesterday", "Monday", etc.` +
      (isIMessage ? ` Set muted true on 0-2 noisy threads. Prefer isGroup false for SMS/iMessage rows.` : ""),
  };
}

function parseJson(text) {
  const raw = String(text || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    return JSON.parse(raw);
  } catch (_) {
    // Some providers append an explanation or a second JSON object after the
    // requested response. A greedy `{...}` match joins both objects and makes
    // JSON.parse fail with "Unexpected non-whitespace character". Read one
    // balanced JSON value instead, while respecting quoted strings and escapes.
    for (let start = 0; start < raw.length; start += 1) {
      if (raw[start] !== "{" && raw[start] !== "[") continue;

      const stack = [raw[start] === "{" ? "}" : "]"];
      let quoted = false;
      let escaped = false;

      for (let end = start + 1; end < raw.length; end += 1) {
        const char = raw[end];
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') quoted = false;
          continue;
        }
        if (char === '"') {
          quoted = true;
          continue;
        }
        if (char === "{") stack.push("}");
        else if (char === "[") stack.push("]");
        else if (char === stack[stack.length - 1]) {
          stack.pop();
          if (!stack.length) {
            try {
              return JSON.parse(raw.slice(start, end + 1));
            } catch (_) {
              break;
            }
          }
        }
      }
    }
    return null;
  }
}

function cleanResult(mode, data, chats) {
  if (mode === "conversation") {
    const messages = (Array.isArray(data?.messages) ? data.messages : [])
      .slice(0, MAX_MESSAGES)
      .map((m) => ({
        fromMe: !!m.fromMe,
        sender: clip(m.sender, 30),
        text: clip(m.text, 400),
        time: clip(m.time, 12),
      }))
      .filter((m) => m.text);
    return messages.length ? { messages } : null;
  }
  const list = (Array.isArray(data?.chats) ? data.chats : []).slice(0, MAX_CHATS).map((c, i) => ({
    name: clip(chats?.[i]?.name || c.name, 40),
    isGroup: chats?.[i] ? !!chats[i].isGroup : !!c.isGroup,
    lastMessage: clip(c.lastMessage, 140),
    fromMe: !!c.fromMe,
    time: clip(c.time, 16),
    unread: c.fromMe ? 0 : Math.max(0, Math.min(99, parseInt(c.unread, 10) || 0)),
    muted: !!c.muted,
  }));
  const ok = list.filter((c) => c.name && c.lastMessage);
  return ok.length ? { chats: ok } : null;
}

/** prompt: { system, user } or { messages } (OpenAI-style, may include image parts). */
async function callOpenRouter(prompt, { temperature = 0.9, maxTokens = 1800 } = {}) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    const err = new Error("AI service is not configured");
    err.status = 503;
    throw err;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://api.admingh.online",
        "X-Title": "MiniGen",
      },
      body: JSON.stringify({
        model: process.env.OPENROUTER_MODEL || DEFAULT_MODEL,
        messages: prompt.messages || [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        response_format: { type: "json_object" },
        temperature,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(json?.error?.message || `AI service error (${res.status})`);
      err.status = 502;
      throw err;
    }
    return json?.choices?.[0]?.message?.content || "";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /api/minigen/generate-chats
 * body: { mode: "chat_list" | "messages" | "conversation", platform, context,
 *         contacts?: string[], chats?: [{name,isGroup}], chatName?, isGroup? }
 * Charges CHAT_GENERATION_COST points up front and refunds them if generation fails.
 */
async function generateChats(req, res) {
  const userId = req.user?.id || req.user?._id;
  if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });

  const body = req.body || {};
  const mode = ["chat_list", "messages", "conversation"].includes(body.mode) ? body.mode : "chat_list";
  const platform = normalizePlatform(body.platform);
  const chats =
    mode === "messages" && Array.isArray(body.chats)
      ? body.chats.slice(0, MAX_CHATS).map((c) => ({ name: clip(c?.name, 40), isGroup: !!c?.isGroup }))
      : null;
  if (mode === "messages" && !chats?.length) {
    return res.status(400).json({ success: false, message: "No chats to write messages for" });
  }

  const balance = await chargePoints(userId, CHAT_GENERATION_COST);
  if (balance == null) {
    const user = await User.findById(userId).select("minigenPoints").lean();
    return res.status(402).json({
      success: false,
      message: `Not enough MiniGen points. Generating costs ${CHAT_GENERATION_COST}.`,
      minigenPoints: round1(user?.minigenPoints ?? 0),
      required: CHAT_GENERATION_COST,
    });
  }

  try {
    const prompt = buildPrompt({
      mode,
      platform,
      context: body.context,
      contacts: Array.isArray(body.contacts) ? body.contacts.slice(0, MAX_CHATS) : [],
      chats,
      chatName: body.chatName,
      isGroup: !!body.isGroup,
    });
    const content = await callOpenRouter(prompt);
    const result = cleanResult(mode, parseJson(content), chats);
    if (!result) throw Object.assign(new Error("AI returned nothing usable, please try again"), { status: 502 });
    return res.status(200).json({ success: true, mode, platform, ...result, minigenPoints: balance, charged: CHAT_GENERATION_COST });
  } catch (error) {
    const refunded = await refundPoints(userId, CHAT_GENERATION_COST).catch(() => null);
    console.error("MiniGen generate chats error:", error?.message || error);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.name === "AbortError" ? "AI took too long, please try again" : error?.message || "Server error",
      minigenPoints: refunded ?? balance + CHAT_GENERATION_COST,
    });
  }
}

module.exports = {
  CHAT_GENERATION_COST,
  generateChats,
  // shared with the MiniGen Assistant
  chargePoints,
  refundPoints,
  buildPrompt,
  parseJson,
  cleanResult,
  callOpenRouter,
  round1,
  clip,
  normalizePlatform,
};
