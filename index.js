/**
 * EvansProBot — Full-featured WhatsApp bot (Baileys v7+, Node 24)
 * - Prefix: @
 * - Owner: 254750156841
 * - Auto-view statuses 5s after upload (best-effort)
 * - AI via OPENAI_API_KEY in .env
 */

import makeWASocket, {
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";
import Pino from "pino";
import qrcode from "qrcode-terminal";
import axios from "axios";
import dotenv from "dotenv";
import fs from "fs-extra";
import cron from "node-cron";
import chalk from "chalk";
import moment from "moment";

dotenv.config();

/* -------- configuration -------- */
const PREFIX = "@";
const OWNER_NUMBER_RAW = process.env.BOT_OWNER || "254750156841"; // without @
const OWNER_JIDS = new Set([
  `${OWNER_NUMBER_RAW}@c.us`,
  `${OWNER_NUMBER_RAW}@s.whatsapp.net`,
  `${OWNER_NUMBER_RAW}@s.whatsapp.net`.replace('@s.','@c.') // fallback
]);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const DATA_DIR = "./data";
fs.ensureDirSync(DATA_DIR);

const FILES = {
  deleted: `${DATA_DIR}/deleted_messages.jsonl`,
  chat: `${DATA_DIR}/chat_logs.jsonl`,
  status: `${DATA_DIR}/status_views.jsonl`,
  banned: `${DATA_DIR}/banned.json`
};

/* ---------------- persistence ---------------- */
let banned = new Set();
try {
  if (fs.existsSync(FILES.banned)) {
    const arr = JSON.parse(fs.readFileSync(FILES.banned, "utf8"));
    if (Array.isArray(arr)) arr.forEach(x => banned.add(x));
  }
} catch (e) {
  console.warn("Could not load banned file:", e?.message || e);
}

async function appendLog(path, obj) {
  await fs.appendFile(path, JSON.stringify({ time: new Date().toISOString(), ...obj }) + "\n");
}
function saveBanned() {
  fs.writeFileSync(FILES.banned, JSON.stringify([...banned], null, 2));
}

/* ---------------- short-term memory ---------------- */
const conversationMemory = new Map(); // chatId -> [{role,content},...]
const MAX_MEMORY = 8;
function pushMemory(chatId, role, content) {
  const arr = conversationMemory.get(chatId) || [];
  arr.push({ role, content });
  while (arr.length > MAX_MEMORY) arr.shift();
  conversationMemory.set(chatId, arr);
}

/* ---------------- OpenAI wrapper ---------------- */
let lastAiCall = 0;
const MIN_AI_INTERVAL = 800; // ms

async function callOpenAI(chatId, userText) {
  if (!OPENAI_API_KEY) return "⚠️ AI not configured. Put OPENAI_API_KEY in .env";

  pushMemory(chatId, "user", userText);
  const messages = conversationMemory.get(chatId) || [];

  const wait = Math.max(0, MIN_AI_INTERVAL - (Date.now() - lastAiCall));
  if (wait) await new Promise(r => setTimeout(r, wait));
  lastAiCall = Date.now();

  try {
    const resp = await axios.post("https://api.openai.com/v1/chat/completions", {
      model: "gpt-3.5-turbo",
      messages,
      temperature: 0.75,
      max_tokens: 700
    }, {
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
      timeout: 30000
    });
    const assistant = resp.data?.choices?.[0]?.message?.content?.trim() || "⚠️ No reply from AI.";
    pushMemory(chatId, "assistant", assistant);
    await appendLog(FILES.chat, { chatId, direction: "ai_reply", text: assistant });
    return assistant;
  } catch (err) {
    console.error("OpenAI error:", err?.response?.data || err?.message || err);
    return "⚠️ AI service error — try again later.";
  }
}

/* ---------------- safe send wrapper ---------------- */
async function safeSend(sock, jid, message) {
  try {
    await sock.sendMessage(jid, message);
    await appendLog(FILES.chat, { chatId: jid, direction: "out", message });
  } catch (e) {
    console.error("sendMessage failed:", e?.message || e);
  }
}

/* ---------------- status auto-view queue ----------------
   We maintain a small set of pending status IDs and view them
   ~5 seconds after first seen (to match user request)
*/
const pendingStatusView = new Map(); // statusId -> timeoutId
function scheduleViewStatus(sock, status) {
  try {
    const sid = status.id || (status.key && status.key.id) || JSON.stringify(status);
    if (pendingStatusView.has(sid)) return;
    const timer = setTimeout(async () => {
      pendingStatusView.delete(sid);
      try {
        // best-effort: try typical methods
        if (sock.sendReadReceipt && status.key && status.key.participant) {
          await sock.sendReadReceipt("status@broadcast", status.key.participant, [status.key.id]);
        }
        if (sock.readStatus) {
          try { await sock.readStatus(status.key.id); } catch (e) {}
        }
        await appendLog(FILES.status, { viewed: status.key || status });
        console.log(`✅ Viewed status ${sid}`);
      } catch (err) {
        console.log("⚠️ view status failed:", err?.message || err);
      }
    }, 5000); // 5 seconds as requested
    pendingStatusView.set(sid, timer);
  } catch (e) {
    console.error("scheduleViewStatus error:", e?.message || e);
  }
}

/* ---------------- main bot ---------------- */
async function startBot() {
  try {
    const { state, saveCreds } = await useMultiFileAuthState("./auth_info");
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger: Pino({ level: "silent" }),
      printQRInTerminal: false,
      auth: state,
      browser: ["EvansProBot", "Chrome", "1.0"]
    });

    sock.ev.on("creds.update", saveCreds);

    // connection updates: show QR, handle open/close
    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        try { qrcode.generate(qr, { small: true }); } catch (e) {}
        console.log(chalk.blue("Scan QR (Linked Devices → Link a device)"));
      }
      if (connection === "open") {
        console.log(chalk.green("✅ EvansProBot connected (Pro Mode)"));
      }
      if (connection === "close") {
        const reason = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error || null;
        console.log(chalk.yellow("Connection closed. Reason:"), reason);
        const loggedOut = String(reason).toLowerCase().includes("loggedout") || reason === DisconnectReason.loggedOut;
        if (!loggedOut) {
          console.log(chalk.yellow("Attempting reconnect in 2s..."));
          setTimeout(startBot, 2000);
        } else {
          console.log(chalk.red("Session logged out. Delete ./auth_info and re-scan QR."));
        }
      }
    });

    // anti-delete logging (messages.delete may be emitted depending on version)
    sock.ev.on("messages.delete", async (del) => {
      try {
        await appendLog(FILES.deleted, { deleted: del });
      } catch (e) {
        console.error("Failed to log deleted message:", e?.message || e);
      }
    });

    // group participants updates
    sock.ev.on("group-participants.update", async (upd) => {
      try {
        const { id, participants, action } = upd;
        for (const p of participants) {
          const short = p.split("@")[0];
          if (action === "add") await safeSend(sock, id, { text: `👋 Welcome @${short}!`, mentions: [p] });
          if (action === "remove") await safeSend(sock, id, { text: `😢 Goodbye @${short}.`, mentions: [p] });
          if (action === "promote") await safeSend(sock, id, { text: `🛡️ @${short} promoted.`, mentions: [p] });
          if (action === "demote") await safeSend(sock, id, { text: `🔻 @${short} demoted.`, mentions: [p] });
        }
      } catch (e) {
        console.error("group update error:", e?.message || e);
      }
    });

    // messages.upsert: handles messages & status entries (status@broadcast)
    sock.ev.on("messages.upsert", async (m) => {
      try {
        if (!m.messages || m.messages.length === 0) return;
        const msg = m.messages[0];
        if (!msg || !msg.message) return;

        // handle status broadcast entries
        if (msg.key?.remoteJid === "status@broadcast") {
          // schedule view ~5s after first seen
          scheduleViewStatus(sock, msg);
          await appendLog(FILES.status, { seen: msg.key });
          return;
        }

        // ignore outgoing messages from bot itself
        if (msg.key.fromMe) return;

        const from = msg.key.remoteJid;
        const isGroup = Boolean(from?.endsWith?.("@g.us"));
        const sender = msg.key.participant || msg.key.remoteJid;
        // extract text robustly
        let text = "";
        const mType = Object.keys(msg.message)[0];
        if (msg.message.conversation) text = msg.message.conversation;
        else if (msg.message.extendedTextMessage?.text) text = msg.message.extendedTextMessage.text;
        else if (msg.message.imageMessage?.caption) text = msg.message.imageMessage.caption;
        else if (msg.message.videoMessage?.caption) text = msg.message.videoMessage.caption;
        text = (text || "").trim();
        if (!text) return;

        // log incoming
        await appendLog(FILES.chat, { direction: "in", chatId: from, from: sender, text });

        // ignore banned senders
        if (banned.has(sender)) return;

        const isOwner = OWNER_JIDS.has(sender) || OWNER_JIDS.has(from);

        // Commands: prefix is '@'
        if (text.startsWith(PREFIX)) {
          const parts = text.slice(PREFIX.length).trim().split(/\s+/);
          const cmd = (parts.shift() || "").toLowerCase();
          const rest = parts.join(" ").trim();

          switch (cmd) {
            case "help":
              return safeSend(sock, from, { text:
`📚 EvansProBot Commands
@help — show commands
@info — bot info
@ai <question> — ask AI
@quote — random quote
@viewstatus — force view recent statuses
@stopbot — pause bot (owner)
@startbot — resume bot (owner)
@ban <jid> — ban user (owner)
@unban <jid> — unban user (owner)`});

            case "info":
              return safeSend(sock, from, { text: `🤖 EvansProBot (Pro+)\nTime: ${moment().format("LLLL")}\nMemory chats: ${conversationMemory.size}` });

            case "quote": {
              const quotes = [
                "💡 Success is not final; failure is not fatal.",
                "🔥 Keep pushing. Great things take time.",
                "🌟 Dream big. Stay humble. Work hard.",
                "🚀 Every day is a new chance to rise."
              ];
              return safeSend(sock, from, { text: quotes[Math.floor(Math.random() * quotes.length)] });
            }

            case "ai":
              if (!rest) return safeSend(sock, from, { text: "❗ Usage: @ai <your question>" });
              {
                const reply = await callOpenAI(from, rest);
                return safeSend(sock, from, { text: reply });
              }

            case "viewstatus": {
              // manual trigger: fetch statuses and schedule immediate view
              try {
                const statusList = await sock.fetchStatus();
                if (statusList?.statuses) {
                  for (const s of statusList.statuses) {
                    // immediate view attempt
                    scheduleViewStatus(sock, s);
                  }
                  return safeSend(sock, from, { text: `✅ Scheduled view for ${statusList.statuses.length} statuses` });
                } else return safeSend(sock, from, { text: "No statuses available." });
              } catch (e) {
                return safeSend(sock, from, { text: "Failed to fetch statuses." });
              }
            }

            case "stopbot":
              if (!isOwner) return safeSend(sock, from, { text: "❌ Owner only command." });
              global.__EVANS_PROBOT_PAUSED = true;
              return safeSend(sock, from, { text: "🛑 Bot paused by owner." });

            case "startbot":
              if (!isOwner) return safeSend(sock, from, { text: "❌ Owner only command." });
              global.__EVANS_PROBOT_PAUSED = false;
              return safeSend(sock, from, { text: "▶️ Bot resumed by owner." });

            case "ban":
              if (!isOwner) return safeSend(sock, from, { text: "❌ Owner only command." });
              if (!rest) return safeSend(sock, from, { text: "Usage: @ban <jid>" });
              banned.add(rest);
              saveBanned();
              return safeSend(sock, from, { text: `🚫 Banned ${rest}` });

            case "unban":
              if (!isOwner) return safeSend(sock, from, { text: "❌ Owner only command." });
              if (!rest) return safeSend(sock, from, { text: "Usage: @unban <jid>" });
              banned.delete(rest);
              saveBanned();
              return safeSend(sock, from, { text: `✅ Unbanned ${rest}` });

            default:
              return safeSend(sock, from, { text: "❓ Unknown command. Use @help" });
          }
        } // end commands

        // If paused, ignore non-owner
        if (global.__EVANS_PROBOT_PAUSED && !isOwner) return;

        // Quick keyword replies (no prefix)
        const low = text.toLowerCase();
        if (low.includes("hello") || low.includes("hi")) {
          return safeSend(sock, from, { text: "👋 Hello! I'm EvansProBot — try @help for commands." });
        }
        if (low.includes("thanks") || low.includes("thank you")) {
          return safeSend(sock, from, { text: "🙏 You're welcome!" });
        }
        if (low.includes("time")) {
          return safeSend(sock, from, { text: `🕒 ${moment().format("LLLL")}` });
        }

        // Heuristic: reply in DMs; in groups reply when mentioned or occasionally
        const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.includes(sock.user.id) || false;
        const shouldRespond = (!isGroup) || (isGroup && mentioned) || (isGroup && Math.random() < 0.20);
        if (!shouldRespond) return;

        // Natural AI reply in private or when conditions met
        pushMemory(from, "user", text);
        const answer = await callOpenAI(from, text);
        await safeSend(sock, from, { text: answer });

      } catch (err) {
        console.error("messages.upsert error:", err?.message || err);
      }
    });

    // scheduler: daily message if DAILY_CHAT set in .env (optional)
    cron.schedule(process.env.DAILY_CRON || "0 8 * * *", async () => {
      const target = process.env.DAILY_CHAT || null;
      if (!target) return;
      try {
        await safeSend(sock, target, { text: process.env.DAILY_MESSAGE || "☀️ Good morning from EvansProBot!" });
      } catch (e) {
        console.error("Scheduled msg error:", e?.message || e);
      }
    });

    // graceful shutdown
    process.on("SIGINT", async () => {
      console.log(chalk.yellow("SIGINT received — saving credentials and exiting"));
      try { await sock.logout(); } catch (e) {}
      process.exit(0);
    });

  } catch (e) {
    console.error("startBot fatal error:", e?.message || e);
    setTimeout(startBot, 5000);
  }
}

/* start */
startBot();
