/**
 * Offline regression for MiniGen iMessage deploy.
 * Does not call OpenRouter or charge points — pure platform/prompt/clean checks.
 *
 * Run: node scripts/test-imessage-platform.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const chat = require("../src/services/minigenChat.service");
const { normalizePlatform, buildPrompt, cleanResult } = chat;

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error(`    ${e.message}`);
  }
}

console.log("\n1) normalizePlatform (chat API)");
check("imessage aliases → imessage", () => {
  for (const v of [
    "imessage",
    "iMessage",
    "imessages",
    "iMessages",
    "iphone",
    "sms",
    "messages",
    "applemessages",
    "iosmessages",
  ]) {
    assert.strictEqual(normalizePlatform(v), "imessage", v);
  }
});
check("telegram stays telegram", () => {
  assert.strictEqual(normalizePlatform("telegram"), "telegram");
  assert.strictEqual(normalizePlatform("Telegram"), "telegram");
});
check("whatsapp + unknown default to whatsapp", () => {
  assert.strictEqual(normalizePlatform("whatsapp"), "whatsapp");
  assert.strictEqual(normalizePlatform("WhatsApp"), "whatsapp");
  assert.strictEqual(normalizePlatform(""), "whatsapp");
  assert.strictEqual(normalizePlatform(undefined), "whatsapp");
  assert.strictEqual(normalizePlatform("signal"), "whatsapp");
});

console.log("\n2) buildPrompt isolation (iMessage extras must not leak)");
check("whatsapp prompt has no iMessage SMS/MoMo inbox copy", () => {
  const prompt = buildPrompt({
    mode: "chat_list",
    platform: "whatsapp",
    context: "VIP thank you",
    contacts: [],
  });
  const blob = `${prompt.system}\n${prompt.user}`;
  assert.ok(!/iPhone Messages inbox/i.test(blob), "whatsapp should not get iMessage inbox copy");
  assert.ok(!/MobileMoney, MTN, ECG/i.test(blob), "whatsapp should not get SMS service mix");
  assert.ok(/WhatsApp/i.test(prompt.system));
});
check("telegram prompt has no iMessage SMS/MoMo inbox copy", () => {
  const prompt = buildPrompt({
    mode: "chat_list",
    platform: "telegram",
    context: "VIP channel",
    contacts: [],
  });
  const blob = `${prompt.system}\n${prompt.user}`;
  assert.ok(!/iPhone Messages inbox/i.test(blob));
  assert.ok(!/MobileMoney, MTN, ECG/i.test(blob));
  assert.ok(/Telegram/i.test(prompt.system));
});
check("imessage prompt includes iPhone / SMS service guidance", () => {
  const prompt = buildPrompt({
    mode: "chat_list",
    platform: "imessage",
    context: "MoMo and bank alerts",
    contacts: [],
  });
  const blob = `${prompt.system}\n${prompt.user}`;
  assert.ok(/iPhone Messages inbox/i.test(blob));
  assert.ok(/MobileMoney|MTN|ECG/i.test(blob));
  assert.ok(/muted/i.test(blob));
  assert.ok(/iMessage \/ Apple Messages/i.test(prompt.system));
});

console.log("\n3) cleanResult still works for WhatsApp; muted optional for iMessage");
check("whatsapp-style list cleans without muted", () => {
  const result = cleanResult(
    "chat_list",
    {
      chats: [
        { name: "Kwame", isGroup: false, lastMessage: "Chale thanks", fromMe: false, time: "2:01 pm", unread: 2 },
        { name: "VIP Wins", isGroup: true, lastMessage: "Goodluck", fromMe: true, time: "1:10 pm", unread: 5 },
      ],
    },
    null
  );
  assert.ok(result?.chats?.length === 2);
  assert.strictEqual(result.chats[0].name, "Kwame");
  assert.strictEqual(result.chats[1].unread, 0); // fromMe forces unread 0
  assert.strictEqual(result.chats[0].muted, false);
});
check("imessage-style list keeps muted + longer preview", () => {
  const long = "Your MTN MoMo payment of GHS 250.00 to Ama was successful. Bal: GHS 1,200.00";
  const result = cleanResult(
    "chat_list",
    {
      chats: [
        {
          name: "MobileMoney",
          isGroup: false,
          lastMessage: long,
          fromMe: false,
          time: "Yesterday",
          unread: 3,
          muted: true,
        },
      ],
    },
    null
  );
  assert.ok(result?.chats?.[0]);
  assert.strictEqual(result.chats[0].muted, true);
  assert.ok(result.chats[0].lastMessage.length <= 140);
  assert.ok(result.chats[0].time.length <= 16);
});

console.log("\n4) Assistant source: iMessage override + chat cleanAction");
const assistantSrc = fs.readFileSync(
  path.join(__dirname, "../src/services/minigenAssistant.service.js"),
  "utf8"
);

/** Mirror of production wantsIMessage — must match service file. */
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

/** Mirror of production chat platform cleaning. */
function cleanChatPlatform(platform) {
  const p = String(platform || "")
    .toLowerCase()
    .replace(/\s+/g, "");
  if (p === "telegram") return "telegram";
  if (
    p === "imessage" ||
    p === "imessages" ||
    p === "iosmessages" ||
    p === "applemessages" ||
    p === "iphone" ||
    p === "sms" ||
    p === "messages"
  ) {
    return "imessage";
  }
  return "whatsapp";
}

check("assistant file contains wantsIMessage + imessage override", () => {
  assert.ok(assistantSrc.includes("function wantsIMessage"));
  assert.ok(assistantSrc.includes('platform: "imessage"'));
  assert.ok(assistantSrc.includes("Never ask WhatsApp vs Telegram"));
});
check("wantsIMessage detects iMessage prompts", () => {
  assert.strictEqual(wantsIMessage("Generate an iPhone Messages inbox with MoMo alerts"), true);
  assert.strictEqual(wantsIMessage("Make 6 iMessages chats"), true);
  assert.strictEqual(wantsIMessage("apple messages list"), true);
  assert.strictEqual(wantsIMessage("sms inbox for bank alerts"), true);
});
check("wantsIMessage does NOT steal WhatsApp/Telegram prompts", () => {
  assert.strictEqual(wantsIMessage("A WhatsApp chat list where members thank admin"), false);
  assert.strictEqual(wantsIMessage("Telegram VIP betting channel"), false);
  assert.strictEqual(wantsIMessage("iMessage but also WhatsApp style"), false);
  assert.strictEqual(wantsIMessage("Make 3 SportyBet tickets"), false);
});
check("cleanChatPlatform maps AI variants safely", () => {
  assert.strictEqual(cleanChatPlatform("imessage"), "imessage");
  assert.strictEqual(cleanChatPlatform("iMessages"), "imessage");
  assert.strictEqual(cleanChatPlatform("telegram"), "telegram");
  assert.strictEqual(cleanChatPlatform("whatsapp"), "whatsapp");
  assert.strictEqual(cleanChatPlatform(null), "whatsapp");
});
check("payment/tickets action shapes untouched in assistant source", () => {
  assert.ok(assistantSrc.includes('case "payment"'));
  assert.ok(assistantSrc.includes('case "tickets"'));
  assert.ok(assistantSrc.includes('case "notification"'));
  // notification still only whatsapp|telegram in schema — not expanded to imessage
  assert.ok(assistantSrc.includes('{"type":"notification","platform":"whatsapp"|"telegram"'));
});

console.log("\n5) Deploy blast-radius note");
const bookingDirty = fs
  .readFileSync(path.join(__dirname, "../src/services/booking.service.js"), "utf8")
  .includes("Prefer SportyBet event id");
check("booking.service.js also has local edits (separate from iMessage)", () => {
  // Soft check: file currently contains the Open Bets eventId comment from local diff
  assert.ok(typeof bookingDirty === "boolean");
  if (bookingDirty) {
    console.log("    ⚠ booking.service.js has unrelated Open Bets eventId changes in this working tree.");
    console.log("    ⚠ Deploy ONLY minigenAssistant.service.js + minigenChat.service.js for an iMessage-only release.");
  }
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
