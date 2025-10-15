/**
 * ProBot Template (Termux friendly) — connector-agnostic
 * - Natural AI mode (auto replies)
 * - Commands: !help, !info, !stopbot, !startbot
 * - Conversation context per chat (short memory)
 * - Deleted-message logger, status-view logger
 * - Hooks to plug in WhatsApp connector (Baileys/etc.)
 *
 * USAGE:
 * 1) Put your OpenAI key in ~/whatsapp-bot/.env as OPENAI_API_KEY=sk-...
 * 2) npm init -y && npm i axios dotenv node-cron fs-extra pino
 * 3) Paste this file as index.js
 * 4) Run: node index.js   (or use pm2 start index.js --name probot)
 *
 * IMPORTANT: Replace the placeholder connector functions (sendMessage, onIncomingMessage, markStatusViewed)
 * with your chosen WhatsApp connector implementation later.
 */

require('dotenv').config();
const axios = require('axios');
const fs = require('fs-extra');
const path = require('path');
const cron = require('node-cron');
const pino = require('pino');

const log = pino({ level: 'info' });

// Config
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
if (!OPENAI_API_KEY) {
  log.error('OPENAI_API_KEY not found in .env. Create .env with OPENAI_API_KEY=sk-xxx');
  process.exit(1);
}

const DATA_DIR = path.join(__dirname, 'data');
fs.ensureDirSync(DATA_DIR);
const DELETED_FILE = path.join(DATA_DIR, 'deleted_messages.jsonl');
const STATUS_LOG = path.join(DATA_DIR, 'status_views.jsonl');
const CHAT_LOG = path.join(DATA_DIR, 'chat_logs.jsonl');

// Bot state
let isRunning = true;
const conversationMemory = new Map(); // chatId -> [{role, content}, ...] (short lived)
const MEMORY_MAX_MESSAGES = 8; // keep last 8 messages per chat to provide context
const AI_REQUEST_INTERVAL_MS = 1000; // throttle if needed

// ---------- Placeholder connector functions (REPLACE these) ----------
/**
 * sendMessage(to, messageObj)
 * - to: string (chat id / jid)
 * - messageObj: { text: '...', quoted?: originalMessageObject }
 * Implement this with your WhatsApp connector to actually send messages.
 */
async function sendMessage(to, messageObj) {
  // TODO: Replace with actual connector send function.
  // Example for testing without WhatsApp: log to console and write to file.
  const out = { time: new Date().toISOString(), to, message: messageObj };
  log.info({ msg: 'sendMessage (placeholder)', out });
  await fs.appendFile(CHAT_LOG, JSON.stringify({ direction: 'out', ...out }) + '\n');
}

/**
 * onIncomingMessage(handler)
 * - handler: async function(msg) called whenever a message arrives
 * In production, wire this to your WhatsApp connector's message event.
 */
function onIncomingMessage(handler) {
  // This placeholder demonstrates a test harness.
  // In real use replace by: connector.on('message', handler)
  log.info('onIncomingMessage placeholder active. Replace with connector event.');
  // For testing convenience, we expose a method to simulate messages:
  module.exports._simulateIncoming = async (msg) => {
    await handler(msg);
  };
}

/**
 * markStatusViewed(statusId, by, contact)
 * - Implement to instruct connector to mark status/story as viewed.
 */
async function markStatusViewed(statusId, by, contact) {
  // TODO: integrate with connector's "view status" API if available.
  const entry = { time: new Date().toISOString(), statusId, by, contact };
  await fs.appendFile(STATUS_LOG, JSON.stringify(entry) + '\n');
  log.info({ msg: 'markStatusViewed (placeholder)', entry });
}
// --------------------------------------------------------------------

// ---------- Utility helpers ----------
function appendLog(file, obj) {
  return fs.appendFile(file, JSON.stringify(obj) + '\n');
}
function pushMemory(chatId, role, content) {
  const arr = conversationMemory.get(chatId) || [];
  arr.push({ role, content });
  while (arr.length > MEMORY_MAX_MESSAGES) arr.shift();
  conversationMemory.set(chatId, arr);
}
async function callOpenAI(chatId, userText) {
  // Build messages from memory + current user message
  const history = conversationMemory.get(chatId) || [];
  const messages = [...history, { role: 'user', content: userText }];

  // Save user message into memory immediately
  pushMemory(chatId, 'user', userText);

  try {
    // throttle / spacing could be applied here
    const resp = await axios.post('https://api.openai.com/v1/chat/completions', {
      model: 'gpt-3.5-turbo',
      messages,
      max_tokens: 600,
      temperature: 0.8
    }, {
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 25000
    });

    const assistantMsg = resp.data?.choices?.[0]?.message?.content?.trim() || 'Sorry, I could not generate a reply.';
    // Save assistant reply in memory
    pushMemory(chatId, 'assistant', assistantMsg);

    // Log chat to file
    await appendLog(CHAT_LOG, { time: new Date().toISOString(), chatId, user: userText, reply: assistantMsg });

    return assistantMsg;
  } catch (err) {
    log.error({ err: err?.response?.data || err.message }, 'OpenAI call failed');
    return '⚠️ Sorry — AI service unavailable right now.';
  }
}
// --------------------------------------------------------------------

// ---------- Message processing ----------
async function processIncomingMessage(msg) {
  // msg should contain at least: { chatId, from, text, isGroup, raw }
  if (!isRunning) return;
  const chatId = msg.chatId || msg.from;
  const text = (msg.text || '').toString().trim();
  if (!text) return;

  // Save incoming to log
  await appendLog(CHAT_LOG, { time: new Date().toISOString(), direction: 'in', chatId, from: msg.from, text });

  // Command handling (prefix "!")
  if (text.startsWith('!')) {
    const parts = text.split(/\s+/);
    const cmd = parts[0].slice(1).toLowerCase();
    switch (cmd) {
      case 'help':
        await sendMessage(chatId, { text: '📜 Commands:\n!help\n!info\n!stopbot\n!startbot\n\nYou can also chat normally — I reply naturally.' });
        return;
      case 'info':
        await sendMessage(chatId, { text: '🤖 ProBot — Natural AI mode. 24/7-ready. Contact owner to configure features.' });
        return;
      case 'stopbot':
        // owner-only check should be added when connector provides sender id
        isRunning = false;
        await sendMessage(chatId, { text: '🛑 Bot paused. Use !startbot to resume.' });
        return;
      case 'startbot':
        isRunning = true;
        await sendMessage(chatId, { text: '▶️ Bot resumed.' });
        return;
      default:
        await sendMessage(chatId, { text: `❓ Unknown command "${cmd}". Use !help` });
        return;
    }
  }

  // Natural AI mode: decide if we should respond
  // Basic heuristic: respond to direct mentions (in groups) or to DMs; you can refine later.
  const shouldRespond = (!msg.isGroup) || (msg.isGroup && (msg.mentioned || Math.random() < 0.25));
  if (!shouldRespond) return;

  // Call OpenAI and send reply
  const reply = await callOpenAI(chatId, text);
  await sendMessage(chatId, { text: reply, quoted: msg.raw || undefined });
}
// --------------------------------------------------------------------

// ---------- Anti-delete logger (exposed to connector) ----------
async function handleDeletedMessage(deleteEvent) {
  const entry = { time: new Date().toISOString(), deleted: deleteEvent };
  await appendLog(DELETED_FILE, entry);
  log.info({ msg: 'Deleted message saved', entry });
}
// --------------------------------------------------------------------

// ---------- Status viewing helper (exposed to connector) ----------
async function handleNewStatuses(statusList, viewerId) {
  // statusList: [{ id, sender, type, length, ... }]
  for (const s of statusList) {
    // mark as viewed via connector hook
    await markStatusViewed(s.id, viewerId, s.sender);
    // log for research
    await appendLog(STATUS_LOG, { time: new Date().toISOString(), viewer: viewerId, status: s });
  }
}
// --------------------------------------------------------------------

// ---------- Scheduler example (sends a daily message to a chat id) ----------
cron.schedule('0 8 * * *', async () => {
  // runs every day at 08:00 (server time)
  try {
    const targetChat = process.env.DAILY_CHAT || null; // set in .env if you want a daily broadcast
    if (targetChat) {
      await sendMessage(targetChat, { text: 'Good morning! This is your daily reminder 🟢' });
    }
  } catch (err) {
    log.error({ err }, 'Scheduled message failed');
  }
});
// --------------------------------------------------------------------

// ---------- Startup / connector wiring ----------
async function start() {
  log.info('ProBot starting (connector-agnostic)...');

  // Wire connector events to our handlers. Replace or extend this
  onIncomingMessage(async (msg) => {
    try { await processIncomingMessage(msg); } catch (e) { log.error(e); }
  });

  // Expose handlers for connector to call:
  module.exports.handleDeletedMessage = handleDeletedMessage;
  module.exports.handleNewStatuses = handleNewStatuses;
  module.exports.sendMessage = sendMessage;
  module.exports.markStatusViewed = markStatusViewed;

  // Graceful shutdown
  process.on('SIGINT', async () => {
    log.info('SIGINT — shutting down gracefully');
    isRunning = false;
    // let connector save credentials / close sockets here (connector should hook into process events)
    await fs.appendFile(path.join(DATA_DIR, 'last_shutdown.log'), new Date().toISOString() + '\n');
    process.exit(0);
  });

  // Ready
  log.info('ProBot ready. Replace connector placeholders to integrate WhatsApp (Baileys, etc.)');
}

start();
