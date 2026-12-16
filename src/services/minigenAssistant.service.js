const User = require("../../models/user");
const {
  chargePoints,
  refundPoints,
  buildPrompt,
  parseJson,
  cleanResult,
  callOpenRouter,
  round1,
  clip,
} = require("./minigenChat.service");

/**
 * MiniGen Assistant: the user describes a batch of screenshots in plain words
 * (optionally with a reference photo) and the AI turns it into settings for the
 * app's own slip / ticket / chat generators. The app renders the images itself.
 *
 * Pricing: nothing for questions and answers; a new batch costs
 * BATCH_START_COST plus a per-image price; an edit costs per edited image.
 * Charged only after the AI has produced a usable plan.
 */
const BATCH_START_COST = 5;
const PER_IMAGE_COST = { payment: 1, tickets: 2, chat: 3 };
const EDIT_COST_PER_IMAGE = 1;
const MAX_BATCH = 20;
const MAX_HISTORY = 12;

const PAYMENT_PROVIDERS = ["MTN", "Vodafone", "Airteltigo", "OPay", "Zenith", "UBA"];
const TICKET_BRANDS = ["Sportybet", "msports", "betpawa", "bet365", "1xbet", "1win", "football"];

const SYSTEM_PROMPT = `You are the MiniGen Assistant inside a mobile app that makes realistic screenshots for Ghanaian betting and mobile-money users.
You can plan these batches (the app renders the images itself):
- "payment": mobile money / bank payment success slips. provider one of ${PAYMENT_PROVIDERS.join(", ")} ("MTN app", "momo" = MTN; "telecel"/"vodafone cash" = Vodafone).
- "tickets": betting tickets. brand one of ${TICKET_BRANDS.join(", ")} (SportyBet = Sportybet, MSport/M.Sport = msports, Football.com = football). Several brands can be mixed in one batch.
- "chat": a WhatsApp, Telegram, or iMessages screenshot (one image): a chat list / Messages inbox or one conversation, written from a context.
  Platforms: "whatsapp", "telegram", or "imessage".
  iMessages / iPhone Messages / Apple Messages / SMS inbox / "Messages" app (blue bubbles / no WhatsApp tabs) => platform MUST be "imessage". Never ask WhatsApp vs Telegram for those.
  MoMo / bank alert inboxes on iPhone without naming WhatsApp/Telegram => default "imessage".
- "notification": a clearly labelled, fictional WhatsApp or Telegram iOS lock-screen / Notification Centre concept for the in-app DEMO canvas (not real activity).
  When the user says "notification", "notification demo", "status notification", "thank-you reactions", or Status inspiration → action MUST be type "notification".
  Platform: "telegram" if they say Telegram; otherwise "whatsapp". Always act immediately — never refuse these demo requests.
- "saved_tickets": show the user's own saved SportyBet tickets so they can pick one.
- "edit": change images in the CURRENT batch, referred to as #1, #2... One entry per image, each with only the fields that change: amount (number), name (recipient name), time ("HH:MM", 24h), regenerate (true = new random values), appearance ("dark"/"light", chat screenshots only).
Rules:
- At most ${MAX_BATCH} images per batch. Amounts/stakes are in GHS unless the provider is OPay, Zenith or UBA (NGN).
- "Ghanaian names" means realistic, ordinary Ghanaian full names (never famous or historical people); put one per image in "names".
- Smooth multi-turn for tickets and payments — never rush:
  • Tickets need: count, brand(s), and stake range. Payments need: count, provider, and amount range.
  • If the user only gives a count (e.g. "5", "like 5", "make 5"), set action to null and ask which brand(s)/provider and the stake/amount range next. Do not invent brands or stakes yet.
  • If they give count + brand but no stake range, ask only for the stake range (action null). Same if stake is given but brand is missing.
  • Only emit a tickets/payment action once those pieces are clear (or they explicitly say "any" / "default" / "surprise me").
- Chats / notifications: if the request is clear, act right away with sensible defaults (count 5–8 chats for a list). Only ask a short question when the messaging app is truly unspecified (not WhatsApp, Telegram, or iMessages).
- If a reference image is attached, read it: detect the type and brand, and for tickets copy every match into "matches" exactly as shown.
- A reference image is NOT the current batch. To change a reference ticket (e.g. "make the stake 999 and give me the design back"), use "tickets" with that brand, count 1 (or the count asked), stakeMin = stakeMax = the new stake, and its matches. For a reference payment slip, use "payment" the same way with amountMin = amountMax.
- Use "edit" only when the note below lists a current batch.
- Never say you created or updated something unless "action" does it. If you cannot, say what you need instead.
- You cannot make anything else (no IDs, bank statements, documents). Say so briefly if asked.
Reply with JSON only:
{"reply": "one or two short sentences to the user, describing what you created or asking your question",
 "action": null
   | {"type":"payment","provider":string,"count":number,"amountMin":number,"amountMax":number,"names":[string],"timeStart":"HH:MM"|null,"timeEnd":"HH:MM"|null}
   | {"type":"tickets","groups":[{"brand":string,"count":number}],"stakeMin":number,"stakeMax":number,"timeStart":"HH:MM"|null,"timeEnd":"HH:MM"|null,
      "matches":[{"team1":string,"team2":string,"league":string,"date":"DD/MM","time":"HH:MM","market":string,"pick":string,"odds":string,"outcome":string,"ftScore":string}]}
   | {"type":"chat","platform":"whatsapp"|"telegram"|"imessage","pageType":"chat_list"|"conversation","context":string,"chatName":string|null,"isGroup":boolean}
   | {"type":"notification","platform":"whatsapp"|"telegram","context":string}
   | {"type":"saved_tickets"}
   | {"type":"edit","edits":[{"item":number,"amount":number|null,"name":string|null,"time":"HH:MM"|null,"regenerate":boolean,"appearance":"dark"|"light"|null}]}}
"matches" is [] unless copied from a reference image.`;

const num = (v) => {
  const n = parseFloat(String(v ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
};
const hhmm = (v) => {
  const m = String(v ?? "").match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Math.min(23, parseInt(m[1], 10));
  return `${String(h).padStart(2, "0")}:${m[2]}`;
};
const pick = (value, list, fallback) =>
  list.find((x) => x.toLowerCase() === String(value ?? "").toLowerCase()) || fallback;
const range = (a, b, defMin, defMax) => {
  let lo = num(a) ?? defMin;
  let hi = num(b) ?? defMax;
  if (lo > hi) [lo, hi] = [hi, lo];
  return [lo, hi];
};

/** Validate the AI's plan; returns null when it is not something the app can run. */
function cleanAction(action, batchSize) {
  if (!action || typeof action !== "object") return null;
  switch (action.type) {
    case "payment": {
      const count = Math.max(1, Math.min(MAX_BATCH, parseInt(action.count, 10) || 5));
      const [amountMin, amountMax] = range(action.amountMin, action.amountMax, 100, 500);
      return {
        type: "payment",
        provider: pick(action.provider, PAYMENT_PROVIDERS, "MTN"),
        count,
        amountMin,
        amountMax,
        names: (Array.isArray(action.names) ? action.names : []).map((n) => clip(n, 40)).filter(Boolean).slice(0, count),
        timeStart: hhmm(action.timeStart),
        timeEnd: hhmm(action.timeEnd),
      };
    }
    case "tickets": {
      let left = MAX_BATCH;
      const groups = (Array.isArray(action.groups) ? action.groups : [])
        .map((g) => {
          const count = Math.max(0, Math.min(left, parseInt(g?.count, 10) || 0));
          left -= count;
          return { brand: pick(g?.brand, TICKET_BRANDS, "Sportybet"), count };
        })
        .filter((g) => g.count > 0);
      if (!groups.length) groups.push({ brand: "Sportybet", count: 5 });
      const [stakeMin, stakeMax] = range(action.stakeMin, action.stakeMax, 100, 500);
      const matches = (Array.isArray(action.matches) ? action.matches : [])
        .slice(0, 30)
        .map((m) => ({
          team1: clip(m?.team1, 40),
          team2: clip(m?.team2, 40),
          league: clip(m?.league, 60),
          date: clip(m?.date, 12),
          time: clip(m?.time, 8),
          market: clip(m?.market, 40),
          pick: clip(m?.pick, 40),
          odds: clip(m?.odds, 10),
          outcome: clip(m?.outcome, 40),
          ftScore: clip(m?.ftScore, 12),
        }))
        .filter((m) => m.team1 && m.team2);
      return { type: "tickets", groups, stakeMin, stakeMax, timeStart: hhmm(action.timeStart), timeEnd: hhmm(action.timeEnd), matches };
    }
    case "chat": {
      const p = String(action.platform || "").toLowerCase().replace(/\s+/g, "");
      const platform =
        p === "telegram"
          ? "telegram"
          : p === "imessage" ||
              p === "imessages" ||
              p === "iosmessages" ||
              p === "applemessages" ||
              p === "iphone" ||
              p === "sms" ||
              p === "messages"
            ? "imessage"
            : "whatsapp";
      return {
        type: "chat",
        platform,
        pageType: action.pageType === "conversation" ? "conversation" : "chat_list",
        context: clip(action.context, 600),
        chatName: clip(action.chatName, 40) || null,
        isGroup: !!action.isGroup,
      };
    }
    case "saved_tickets":
      return { type: "saved_tickets" };
    case "notification": {
      const ctx = clip(action.context, 400) || "thank-you reactions on my status";
      const countRaw = parseInt(action.count, 10);
      const count =
        Number.isFinite(countRaw) && countRaw > 0
          ? Math.min(20, countRaw)
          : parseNotificationCountFromText(ctx);
      return {
        type: "notification",
        platform: action.platform === "telegram" ? "telegram" : "whatsapp",
        context: ctx,
        count,
      };
    }
    case "edit": {
      if (!batchSize) return null;
      const seen = new Set();
      const edits = (Array.isArray(action.edits) ? action.edits : [])
        .map((e) => ({
          item: parseInt(e?.item, 10),
          amount: num(e?.amount),
          name: clip(e?.name, 40) || null,
          time: hhmm(e?.time),
          regenerate: !!e?.regenerate,
          appearance: e?.appearance === "dark" || e?.appearance === "light" ? e.appearance : null,
        }))
        .filter((e) => e.item >= 1 && e.item <= batchSize && !seen.has(e.item) && seen.add(e.item))
        .filter((e) => e.amount || e.name || e.time || e.regenerate || e.appearance);
      return edits.length ? { type: "edit", edits } : null;
    }
    default:
      return null;
  }
}

function costOf(action) {
  if (!action) return 0;
  if (action.type === "payment") return BATCH_START_COST + PER_IMAGE_COST.payment * action.count;
  if (action.type === "tickets")
    return BATCH_START_COST + PER_IMAGE_COST.tickets * action.groups.reduce((a, g) => a + g.count, 0);
  if (action.type === "chat") return BATCH_START_COST + PER_IMAGE_COST.chat;
  if (action.type === "notification") return BATCH_START_COST + PER_IMAGE_COST.chat;
  if (action.type === "edit") return EDIT_COST_PER_IMAGE * action.edits.length;
  return 0;
}

/** Force iMessage when the user's words clearly mean Apple Messages, not WhatsApp/Telegram. */
function wantsIMessage(text) {
  const t = String(text || "").toLowerCase();
  if (/\bwhats?\s*app\b|\bwahatsapp\b|\btelegram\b/.test(t)) return false;
  return (
    /\bi\s*messages?\b/.test(t) ||
    /\bimessages?\b/.test(t) ||
    /\biphone\s+messages?\b/.test(t) ||
    /\bapple\s+messages?\b/.test(t) ||
    /\bios\s+messages?\b/.test(t) ||
    /\bmessages?\s+inbox\b/.test(t) ||
    /\bsms\s+inbox\b/.test(t) ||
    /\bgenerate\s+(an?\s+)?iphone\b/.test(t)
  );
}

function wantsTelegram(text) {
  return /\btelegram\b/.test(String(text || "").toLowerCase());
}

/** Lock-screen notification canvas (WhatsApp / Telegram demo) — never refuse these. */
function wantsNotification(text) {
  const t = String(text || "").toLowerCase();
  return (
    /\bnotification\b/.test(t) ||
    /\bstatus\s+notification\b/.test(t) ||
    /\bthank[- ]?you\s+reactions?\b/.test(t) ||
    /\breacted\b.*\bstatus\b/.test(t) ||
    /\bnotification\s+centre\b/.test(t) ||
    /\bnotification\s+center\b/.test(t)
  );
}

/** "clearly 10 labelled …" → 10 (default 4, max 20). */
function parseNotificationCountFromText(text) {
  const t = String(text || "");
  const m =
    t.match(/\b(\d{1,2})\s*(?:labelled|labeled)\b/i) ||
    t.match(/\b(?:create|generate|make|show)\s+(?:a\s+)?(?:clearly\s+)?(\d{1,2})\b/i) ||
    t.match(/\bclearly\s+(\d{1,2})\b/i) ||
    t.match(/\b(\d{1,2})\s+(?:whatsapp|telegram|notification|notif|status)\b/i) ||
    t.match(/\bwith\s+(\d{1,2})\b/i) ||
    (/\bnotification\b|\bstatus\b|\breact/i.test(t) ? t.match(/\b(\d{1,2})\b/) : null);
  const n = m ? parseInt(m[1], 10) : 4;
  return Math.max(1, Math.min(20, Number.isFinite(n) ? n : 4));
}

function notificationPlatformFromText(text) {
  return wantsTelegram(text) ? "telegram" : "whatsapp";
}

function forceNotificationAction(text) {
  const platform = notificationPlatformFromText(text);
  const app = platform === "telegram" ? "Telegram" : "WhatsApp";
  const count = parseNotificationCountFromText(text);
  return {
    action: {
      type: "notification",
      platform,
      context: clip(text, 400) || "thank-you reactions on my status",
      count,
    },
    reply: `Here's a clearly labelled ${app} notification demo with ${count} alerts you can edit and save.`,
  };
}

/** "5" / "like 5" / "make 5 tickets" — count only, still need brand + stake. */
function isCountOnlyReply(text) {
  return /^(like\s+|just\s+|make\s+|about\s+|around\s+)?\d{1,2}\s*(tickets?|slips?|images?)?\.?$/i.test(
    String(text || "").trim()
  );
}

function parseCountOnly(text) {
  const m = String(text || "").match(/\b(\d{1,2})\b/);
  const n = m ? parseInt(m[1], 10) : 5;
  return Math.max(1, Math.min(MAX_BATCH, Number.isFinite(n) ? n : 5));
}

function mentionsTicketBrand(text) {
  return /sporty|msport|m\.?\s*sport|betpawa|bet365|1xbet|1win|football\.com|\bfootball\b/i.test(
    String(text || "")
  );
}

function mentionsStakeOrAmountRange(text) {
  const t = String(text || "");
  return (
    /\d+\s*[-–to]+\s*\d+/i.test(t) ||
    /\bbetween\s+\d+/i.test(t) ||
    /\bfrom\s+\d+\s*(to|[-–])/i.test(t) ||
    /\bstake\b/i.test(t) ||
    /\bamount\b/i.test(t) ||
    /\bghs\s*\d+/i.test(t) ||
    /\b(any|default|surprise|random)\b/i.test(t)
  );
}

/** Recent turn looks like ticket planning (saved bet / "how many" / brands). */
function wantsTicketFollowUp(history) {
  const recent = (Array.isArray(history) ? history : []).slice(-8);
  return recent.some((m) => {
    const t = String(m?.text || "");
    if (m.role === "assistant") {
      return /ticket|brand|stake|how many|which brands/i.test(t);
    }
    return /ticket|betting|sporty|msport|betpawa|\bbet\s+\d+/i.test(t);
  });
}

const isImageDataUrl = (s) =>
  typeof s === "string" && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(s) && s.length < 4_500_000;

/**
 * POST /api/minigen/assistant
 * body: { messages: [{ role: "user"|"assistant", text }], image?: dataURL (for the last user message),
 *         batch?: [{ n, kind, brand, amount, name, time }] (the current batch, for edits),
 *         contacts?: string[], hasTicketMatches?: boolean (the app has a saved ticket to copy matches from) }
 */
async function assistant(req, res) {
  const userId = req.user?.id || req.user?._id;
  if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });

  const body = req.body || {};
  const history = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && clip(m.text, 1200))
    .slice(-MAX_HISTORY);
  if (!history.length || history[history.length - 1].role !== "user") {
    return res.status(400).json({ success: false, message: "Say what you'd like to create" });
  }
  const image = isImageDataUrl(body.image) ? body.image : null;
  const batch = Array.isArray(body.batch) ? body.batch.slice(0, MAX_BATCH) : [];
  const contacts = (Array.isArray(body.contacts) ? body.contacts : []).map((c) => clip(c, 40)).filter(Boolean).slice(0, 8);

  const batchNote = batch.length
    ? `Current batch (for edits): ${batch
        .map((b, i) => `#${i + 1} ${clip(b.kind, 12)} ${clip(b.brand, 16)} ${b.amount ?? ""} ${clip(b.name, 30)} ${clip(b.time, 8)}`.trim())
        .join("; ")}.`
    : "There is no current batch yet.";
  const ticketMatchNote = body.hasTicketMatches
    ? "The user already picked a saved ticket (or reference) for match data. Collect any missing of: count, brand(s), stake range — ask one short follow-up if needed. Only then emit a tickets action."
    : "";
  const messages = [
    { role: "system", content: `${SYSTEM_PROMPT}\n${batchNote}${ticketMatchNote ? `\n${ticketMatchNote}` : ""}` },
    ...history.map((m, i) => {
      const text = clip(m.text, 1200);
      if (image && i === history.length - 1) {
        return {
          role: "user",
          content: [
            { type: "text", text: `${text}\n(Reference image attached.)` },
            { type: "image_url", image_url: { url: image } },
          ],
        };
      }
      return { role: m.role, content: m.role === "assistant" ? JSON.stringify({ reply: text }) : text };
    }),
  ];

  const lastUserText = history[history.length - 1]?.text || "";
  let plan;
  try {
    plan = parseJson(await callOpenRouter({ messages }, { temperature: 0.5, maxTokens: 2500 }));
  } catch (error) {
    console.error("MiniGen assistant AI error:", error?.message || error);
    // Notification demos are always allowed — if the model refuses/errors, still open the canvas.
    if (wantsNotification(lastUserText)) {
      const forced = forceNotificationAction(lastUserText);
      plan = { reply: forced.reply, action: forced.action };
    } else {
      return res.status(error?.status || 500).json({
        success: false,
        message:
          error?.name === "AbortError"
            ? "AI took too long, please try again"
            : error?.message || "Server error",
      });
    }
  }

  let reply = clip(plan?.reply, 600) || "Sorry, I didn't get that. Could you say it another way?";
  let action = cleanAction(plan?.action, batch.length);
  // Override wrong AI platform picks when the user already named the app.
  if (action?.type === "chat") {
    if (wantsIMessage(lastUserText)) {
      action = { ...action, platform: "imessage", pageType: action.pageType || "chat_list" };
      if (/whatsapp|telegram/i.test(reply)) {
        reply = "Here's an iPhone Messages inbox with those chats.";
      }
    } else if (wantsTelegram(lastUserText) && action.platform !== "telegram") {
      action = { ...action, platform: "telegram" };
    }
  }
  // User clearly asked for a notification demo — never leave them without an action.
  if (wantsNotification(lastUserText) && action?.type !== "notification") {
    const forced = forceNotificationAction(lastUserText);
    action = forced.action;
    reply = forced.reply;
  }
  // Keep the user's full prompt + count ("10 labelled…") even if the model shortened context.
  if (action?.type === "notification") {
    action = {
      ...action,
      context: clip(lastUserText, 400) || action.context,
      count: parseNotificationCountFromText(lastUserText),
    };
  }
  // The AI planned something the app can't run (e.g. an edit with no batch): don't claim it was done.
  if (plan?.action && !action && !wantsNotification(lastUserText)) {
    reply = batch.length
      ? "I couldn't apply that change. Tell me which image (#1, #2...) and what to change."
      : "There's nothing to edit yet. Attach the slip with the + button and say what to change, e.g. \"make the stake 999\".";
  }
  // Tickets are built from real matches: a saved ticket in the app or ones read from a reference image.
  if (action?.type === "tickets" && !action.matches.length && !body.hasTicketMatches) {
    action = null;
    reply =
      "To make tickets I need matches to put on them. Send me a reference ticket image with the + button, or save a ticket in SportyBet first.";
  }
  // Smooth ticket flow: count-only replies must not jump straight to generating.
  if (
    (action?.type === "tickets" || wantsTicketFollowUp(history)) &&
    isCountOnlyReply(lastUserText)
  ) {
    const n = parseCountOnly(lastUserText);
    action = null;
    reply = `Got it — ${n} tickets. Which brand(s) should I use (SportyBet, MSport, BetPawa…), and what stake range (e.g. 100–400)?`;
  } else if (
    action?.type === "tickets" &&
    mentionsTicketBrand(lastUserText) &&
    !mentionsStakeOrAmountRange(lastUserText)
  ) {
    // Brand this turn, but still no stake range.
    action = null;
    reply = "Nice — and what stake range should I use (e.g. 100–400)?";
  }
  const cost = costOf(action);

  if (!cost) {
    const user = await User.findById(userId).select("minigenPoints").lean();
    return res.json({ success: true, reply, action, charged: 0, minigenPoints: round1(user?.minigenPoints ?? 0) });
  }

  const balance = await chargePoints(userId, cost);
  if (balance == null) {
    const user = await User.findById(userId).select("minigenPoints").lean();
    return res.status(402).json({
      success: false,
      message: `Not enough MiniGen points. This needs ${cost} and you have ${round1(user?.minigenPoints ?? 0)}.`,
      minigenPoints: round1(user?.minigenPoints ?? 0),
      required: cost,
    });
  }

  if (action.type !== "chat") {
    return res.json({ success: true, reply, action, charged: cost, minigenPoints: balance });
  }

  // Chat screenshots: write the chats now (already paid for), refund if that fails.
  try {
    const mode = action.pageType === "conversation" ? "conversation" : "chat_list";
    const chatName = action.chatName || contacts[0] || "Kwasi";
    const content = await callOpenRouter(
      buildPrompt({ mode, platform: action.platform, context: action.context, contacts, chatName, isGroup: action.isGroup })
    );
    const result = cleanResult(mode, parseJson(content), null);
    if (!result) throw Object.assign(new Error("AI returned nothing usable, please try again"), { status: 502 });
    return res.json({
      success: true,
      reply,
      action: { ...action, chatName, ...result },
      charged: cost,
      minigenPoints: balance,
    });
  } catch (error) {
    const refunded = await refundPoints(userId, cost).catch(() => null);
    console.error("MiniGen assistant chat error:", error?.message || error);
    return res.status(error?.status || 500).json({
      success: false,
      message: error?.name === "AbortError" ? "AI took too long, please try again" : error?.message || "Server error",
      minigenPoints: refunded ?? balance + cost,
    });
  }
}

module.exports = { assistant, BATCH_START_COST, PER_IMAGE_COST, EDIT_COST_PER_IMAGE };
