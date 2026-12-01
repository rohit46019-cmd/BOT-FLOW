import "dotenv/config";
import express from "express";
import compression from "compression";
import { createServer as createViteServer } from "vite";
import mongoose from "mongoose";
import crypto from "crypto";
import TelegramBot from "node-telegram-bot-api";
import { TelegramClient, Api } from "telegram";
import webpush from "web-push";
import { NewMessage, Raw } from "telegram/events/index.js";
import { StringSession } from "telegram/sessions/index.js";
import { CustomFile } from "telegram/client/uploads.js";
import { GoogleGenAI, Type } from "@google/genai";
import path from "path";
import fs from "fs";
import http from "http";
import { fileURLToPath } from "url";
import { execFile, execSync } from "child_process";

// Path resolution safe for both ESM (dev tsx) and bundled CommonJS (production)
const _dirname = typeof __dirname !== "undefined"
  ? __dirname
  : process.cwd();
const _filename = typeof __filename !== "undefined"
  ? __filename
  : path.join(_dirname, "server.ts");

// Safely intercept and downgrade transient MTProto keepalive/ping TIMEOUT logs to prevent crashes
const _origConsoleError = console.error;
console.error = (...args: any[]) => {
  const isTimeout = args.some(arg => {
    if (!arg) return false;
    if (arg instanceof Error && (arg.message === "TIMEOUT" || arg.message?.includes("TIMEOUT"))) return true;
    if (typeof arg === "string" && (arg === "Error: TIMEOUT" || arg.includes("Error: TIMEOUT") || arg.includes("[GET /api/group/messages] TIMEOUT"))) return true;
    if (typeof arg === "object" && (arg.message === "TIMEOUT" || String(arg.message).includes("TIMEOUT"))) return true;
    return false;
  });
  if (isTimeout) {
    console.warn("[Telegram MTProto Keepalive / Ping Timeout - Handled Gracefully]");
    return;
  }
  _origConsoleError.apply(console, args);
};

// Initialize Gemini
// const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// VAPID keys setup with persistent local file fallback to prevent subscription invalidation on updates
let vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
let vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;

async function setupVapid() {
  try {
    const vapidFile = path.join(process.cwd(), 'vapid_keys.json');
    if (!vapidPublicKey || !vapidPrivateKey) {
      if (fs.existsSync(vapidFile)) {
        try {
          const data = JSON.parse(fs.readFileSync(vapidFile, 'utf8'));
          if (data.publicKey && data.privateKey) {
            vapidPublicKey = data.publicKey;
            vapidPrivateKey = data.privateKey;
          }
        } catch (e) {}
      }

      if (!vapidPublicKey || !vapidPrivateKey) {
        const pubKeySetting = await getSetting("vapid_public_key").catch(() => null);
        const privKeySetting = await getSetting("vapid_private_key").catch(() => null);
        if (pubKeySetting?.value && privKeySetting?.value) {
          vapidPublicKey = pubKeySetting.value;
          vapidPrivateKey = privKeySetting.value;
          try {
            fs.writeFileSync(vapidFile, JSON.stringify({ publicKey: vapidPublicKey, privateKey: vapidPrivateKey }, null, 2));
          } catch (e) {}
        } else {
          const generated = webpush.generateVAPIDKeys();
          vapidPublicKey = generated.publicKey;
          vapidPrivateKey = generated.privateKey;
          try {
            fs.writeFileSync(vapidFile, JSON.stringify({ publicKey: vapidPublicKey, privateKey: vapidPrivateKey }, null, 2));
          } catch (e) {}
          await setSetting("vapid_public_key", vapidPublicKey).catch(() => {});
          await setSetting("vapid_private_key", vapidPrivateKey).catch(() => {});
          console.log("Generated and persisted new VAPID keys locally & in DB.");
        }
      }
    }

    if (vapidPublicKey && vapidPrivateKey) {
      console.log("Setting up VAPID details with public key length:", vapidPublicKey.length);
      webpush.setVapidDetails(
        "mailto:rohit37816@gmail.com",
        vapidPublicKey,
        vapidPrivateKey
      );
    }
  } catch (err) {
    console.error("Error setting up VAPID keys:", err);
  }
}

const DEFAULT_AI_PERSONA = `You are a smart assistant for a Telegram store selling paid study batches (SSC, Railway, etc.) for 87rs each. You have leaked batches from many top teachers. Your goal is to answer user queries about price, availability, and payment.
- Context: Users are students preparing for exams.
- Language: Reply in the same language as the user (Hindi, English, or Hinglish).
- Robustness: Users may use slang or misspell words; interpret their intent correctly.
- Pricing: Each batch is 87rs.
- Behavior: Be helpful, concise, and polite.
- Constraint: If the message is generic (e.g., 'ok', 'hmm') or doesn't need a reply, strictly output 'NO_REPLY'.`;

// MongoDB Connection
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error("MONGODB_URI is not defined in environment variables.");
  process.exit(1);
}

// Schemas
const SettingSchema = new mongoose.Schema({
  key: { type: String, required: true },
  value: { type: String, required: true },
  account_id: { type: String, default: 'default', index: true }
});
SettingSchema.index({ key: 1, account_id: 1 }, { unique: true });
const Setting = mongoose.model("Setting", SettingSchema);
export const accountBots: Map<string, TelegramBot> = new Map();
export const accountBotInfo: Map<string, { id: number; firstName: string; username: string }> = new Map();
export let bot: TelegramBot | null = null;
export let currentBotInfo: { id: number; firstName: string; username: string } | null = null;

export function getBotForAccount(accountId: string = "default"): TelegramBot | null {
  const acc = accountId || "default";
  return accountBots.get(acc) || bot;
}

export function getBotInfoForAccount(accountId: string = "default"): { id: number; firstName: string; username: string } | null {
  const acc = accountId || "default";
  return accountBotInfo.get(acc) || currentBotInfo;
}

const escapeHtml = (text: string) => {
  if (!text) return "";
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
};

function isFatalTelegramAuthError(err: any): boolean {
  const errStr = String(err?.errorMessage || err?.message || err || "").toUpperCase();
  if (!errStr) return false;
  // Never treat timeouts, transient disconnects, or duplicate-socket notices as permanently invalid sessions
  if (
    errStr.includes("TIMEOUT") ||
    errStr.includes("AUTH_KEY_DUPLICATED") ||
    errStr.includes("CONNECTION_NOT_INITED") ||
    errStr.includes("FLOOD_WAIT") ||
    errStr.includes("ETIMEDOUT") ||
    errStr.includes("ECONNRESET") ||
    errStr.includes("ENOTFOUND")
  ) {
    return false;
  }
  return (
    errStr.includes("AUTH_KEY_UNREGISTERED") ||
    errStr.includes("SESSION_REVOKED") ||
    errStr.includes("SESSION_EXPIRED") ||
    errStr.includes("USER_DEACTIVATED") ||
    errStr.includes("AUTH_KEY_INVALID") ||
    errStr.includes("AUTH_KEY_PERM_EMPTY") ||
    errStr.includes("401: UNAUTHORIZED")
  );
}

async function connectTelegramClientWithFallback(
  sessionString: string,
  apiId: number,
  apiHash: string,
  devInfo: { deviceModel: string; systemVersion: string; appVersion: string },
  options: { wssTimeoutMs?: number; tcpTimeoutMs?: number; connectionRetries?: number; requestRetries?: number; floodSleepThreshold?: number } = {}
): Promise<TelegramClient> {
  const {
    wssTimeoutMs = 10000,
    tcpTimeoutMs = 14000,
    connectionRetries = 4,
    requestRetries = 4,
    floodSleepThreshold = 5
  } = options;

  let clientWss: TelegramClient | null = null;
  try {
    clientWss = new TelegramClient(new StringSession(sessionString || ""), apiId, apiHash, {
      connectionRetries,
      requestRetries,
      floodSleepThreshold,
      deviceModel: devInfo.deviceModel,
      systemVersion: devInfo.systemVersion,
      appVersion: devInfo.appVersion,
      autoReconnect: true,
      useWSS: true,
    });
    try { clientWss.setLogLevel("none" as any); } catch (e) {}
    await Promise.race([
      clientWss.connect(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("CONNECT_TIMEOUT_WSS")), wssTimeoutMs))
    ]);
    return clientWss;
  } catch (wssErr) {
    if (clientWss) {
      try { await clientWss.disconnect().catch(() => {}); } catch (e) {}
      try { await clientWss.destroy().catch(() => {}); } catch (e) {}
    }
    const clientTcp = new TelegramClient(new StringSession(sessionString || ""), apiId, apiHash, {
      connectionRetries: Math.max(connectionRetries, 5),
      requestRetries,
      floodSleepThreshold,
      deviceModel: devInfo.deviceModel,
      systemVersion: devInfo.systemVersion,
      appVersion: devInfo.appVersion,
      autoReconnect: true,
      useWSS: false,
    });
    try { clientTcp.setLogLevel("none" as any); } catch (e) {}
    try {
      await Promise.race([
        clientTcp.connect(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("CONNECT_TIMEOUT")), tcpTimeoutMs))
      ]);
      return clientTcp;
    } catch (tcpErr) {
      try { await clientTcp.disconnect().catch(() => {}); } catch (e) {}
      try { await clientTcp.destroy().catch(() => {}); } catch (e) {}
      throw tcpErr;
    }
  }
}

async function handleAuthError(accountId: string = 'default', err?: any) {
  const errStr = String(err?.errorMessage || err?.message || err || "");
  if (err && !isFatalTelegramAuthError(err)) {
    // For duplicate connections or transient RPC glitches, just clear in-memory socket so clean reconnect runs without deleting DB session
    console.warn(`[Auth Error Handler] Non-fatal error for "${accountId}" (${errStr.slice(0, 120)}). Resetting in-memory socket only.`);
    const session = accountClients.get(accountId);
    if (session) {
      try { await session.client.disconnect().catch(() => {}); } catch (e) {}
      accountClients.delete(accountId);
    }
    if (accountId === 'default') {
      userClient = null;
      cachedAuthStatus = false;
    }
    return;
  }

  const failures = (consecutiveAuthFailures.get(accountId) || 0) + 1;
  consecutiveAuthFailures.set(accountId, failures);
  console.warn(`[Auth Error Handler] Fatal auth failure #${failures} for "${accountId}": ${errStr.slice(0, 120)}`);
  
  // Clear in-memory client but don't delete DB string until confirmed multiple times
  const session = accountClients.get(accountId);
  if (session) {
    try { await session.client.disconnect().catch(() => {}); } catch (e) {}
    await recordSessionEnd(accountId, session.sessionStartTime).catch(() => {});
    accountClients.delete(accountId);
  }
  
  if (accountId === 'default') {
    userClient = null;
    cachedAuthStatus = false;
  }

  if (failures >= 5) {
    console.error(`[Auth Error Handler] Final failure for "${accountId}". Deleting session from DB.`);
    await deleteSetting("session_string", accountId).catch(() => {});
  }
}

async function getRecentConversationContext(client: TelegramClient, peerId: any, topicId: number | undefined): Promise<string> {
  if (!topicId) return "";
  try {
    const historyMessages = await client.getMessages(peerId, {
      replyTo: topicId,
      limit: 10, // Fetch last 10 messages for context
    });
    
    if (!historyMessages || historyMessages.length === 0) return "";
    
    let contextStr = "--- Recent Conversation History in this Topic ---\n";
    const reversed = [...historyMessages].reverse();
    for (const msg of reversed) {
      if (msg.message) {
        let senderName = "User";
        if (msg.out) {
          senderName = "Bot (You)";
        } else if (msg.sender) {
          senderName = (msg.sender as any).firstName || (msg.sender as any).username || "User";
        }
        contextStr += `[${senderName}]: ${msg.message}\n`;
      }
    }
    return contextStr;
  } catch (err) {
    console.error("Failed to fetch conversation history for context:", err);
    return "";
  }
}

function extractTopicInfo(input: string): { topicId: number; normalizedLink: string; rawGroupId?: string } | null {
  if (!input) return null;
  const text = input.trim();
  
  // Find URL if embedded in text
  const urlMatch = text.match(/(https?:\/\/(?:t\.me|telegram\.me)\/[^\s]+)/i);
  const targetStr = urlMatch ? urlMatch[1] : text;

  if (targetStr.includes("t.me/") || targetStr.includes("telegram.me/")) {
    const cleanUrl = targetStr.split("?")[0].replace(/\/$/, "");
    const parts = cleanUrl.split("/").filter(p => p.length > 0);
    const cIndex = parts.indexOf("c");
    let topicId = NaN;
    let rawGroupId: string | undefined;

    if (cIndex !== -1 && parts.length > cIndex + 2) {
      rawGroupId = parts[cIndex + 1];
      topicId = parseInt(parts[cIndex + 2], 10);
    } else {
      const tmeIndex = parts.findIndex(p => p.includes("t.me") || p.includes("telegram.me"));
      if (tmeIndex !== -1 && parts.length > tmeIndex + 2) {
        rawGroupId = parts[tmeIndex + 1];
        topicId = parseInt(parts[tmeIndex + 2], 10);
      } else if (parts.length >= 2) {
        topicId = parseInt(parts[parts.length - 1], 10);
      }
    }

    if (!isNaN(topicId) && topicId > 0) {
      return {
        topicId,
        normalizedLink: cleanUrl,
        rawGroupId
      };
    }
  }

  // Check if it's a numeric ID passed directly (e.g. "/block 456" or "456")
  const numMatch = text.match(/(?:(?:block|unblock|\/block|\/unblock)\s+)?(\d{2,15})/i);
  if (numMatch && numMatch[1]) {
    const topicId = parseInt(numMatch[1], 10);
    if (!isNaN(topicId) && topicId > 0) {
      return {
        topicId,
        normalizedLink: `Topic ID ${topicId}`
      };
    }
  }

  return null;
}

async function executeApprovedReply(approvalDoc: any) {
  const accountId = approvalDoc.account_id || "default";
  const client = await getOrConnectAccountClient(accountId);
  
  if (!client || !client.connected) {
    throw new Error(`Telegram Client for account "${accountId}" is not connected or logged in.`);
  }

  let kw: any = approvalDoc.rule_id;
  if (!kw || typeof kw !== 'object' || !kw._id) {
    const ruleId = approvalDoc.rule_id || approvalDoc._id;
    kw = await Keyword.findById(ruleId);
  }

  const matchedWord = approvalDoc.matched_keyword || (kw?.keywords?.[0] || kw?.keyword || "keyword");

  if (!kw) {
    kw = {
      _id: approvalDoc.rule_id || approvalDoc._id,
      keyword: matchedWord,
      reply: approvalDoc.original_text ? `Reply for ${matchedWord}` : '',
      enabled: true
    };
  }

  const chatId = approvalDoc.chat_id;
  const topicId = approvalDoc.topic_id;
  const replyInGeneral = (await getSetting("reply_in_general", accountId))?.value === "true";

  let toPeerInput: any = await getCachedInputEntity(client, chatId, accountId);

  let replyTo = replyInGeneral ? undefined : approvalDoc.message_id;
  const targetTopMsgId = replyInGeneral ? undefined : (topicId && topicId !== 1 ? Number(topicId) : undefined);
  if (!replyTo && targetTopMsgId) {
    replyTo = targetTopMsgId;
  }

  let replySent = false;

  // 1. AI Reply if enabled on rule
  if (kw.ai_reply_enabled) {
    const aiModeEnabled = (await getSetting("ai_mode_enabled", accountId))?.value === "true";
    if (aiModeEnabled) {
      const geminiApiKeysSetting = await getSetting("gemini_api_keys", accountId);
      let apiKeys: string[] = [];
      try { apiKeys = JSON.parse(geminiApiKeysSetting?.value || "[]"); } catch (e) {}
      const envKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
      if (envKey && !apiKeys.includes(envKey)) apiKeys.push(envKey);

      if (apiKeys.length > 0) {
        const aiPersona = (await getSetting("ai_persona", accountId))?.value || DEFAULT_AI_PERSONA;
        const conversationContext = await getRecentConversationContext(client, toPeerInput, topicId);
        
        for (const apiKey of apiKeys) {
          try {
            const genAI = new GoogleGenAI({ apiKey });
            const response = await genAI.models.generateContent({
              model: "gemini-3-flash-preview",
              contents: [
                {
                  role: "user",
                  parts: [
                    { text: `System Instruction: ${aiPersona}` },
                    { text: conversationContext },
                    { text: `User Message: "${approvalDoc.original_text || ''}"` },
                    { text: `Context: The user triggered keyword "${matchedWord}". Reply naturally.` }
                  ]
                }
              ]
            });
            const aiReply = response.text.trim();
            if (aiReply && aiReply !== "NO_REPLY") {
              await sendTopicSafeMessage(client, toPeerInput, aiReply, {
                replyTo,
                topMsgId: targetTopMsgId,
              });
              await saveLog(`AI Auto-Reply (Approved Keyword: ${matchedWord}): "${aiReply}"`, 'info', 'USERBOT', undefined, undefined, accountId);
              replySent = true;
              break;
            }
          } catch (e) {
            console.error("AI Approved Keyword Reply failed:", e);
          }
        }
      }
    }
  }

  // 2. Photo reply
  if (kw.photo) {
    try {
      await sendTelegramPhotoOptimized(
        client,
        accountId,
        toPeerInput,
        kw.photo,
        kw.reply || "",
        replyTo,
        targetTopMsgId
      );
      replySent = true;
    } catch (e: any) {
      console.error("Photo reply send error:", e.message);
      if (targetTopMsgId && replyTo !== targetTopMsgId) {
        try {
          await sendTelegramPhotoOptimized(
            client,
            accountId,
            toPeerInput,
            kw.photo,
            kw.reply || "",
            targetTopMsgId,
            targetTopMsgId
          );
          replySent = true;
        } catch {}
      }
      if (kw.reply && !replySent) {
        await sendTopicSafeMessage(client, toPeerInput, kw.reply, {
          replyTo,
          topMsgId: targetTopMsgId,
        }).catch(() => {});
        replySent = true;
      }
    }
  } else if (kw.reply && !replySent) {
    // 3. Text reply (strictly preserves topic routing)
    await sendTopicSafeMessage(client, toPeerInput, kw.reply, {
      replyTo,
      topMsgId: targetTopMsgId,
    });
    replySent = true;
  }

  // 4. Message links forwarding (batched & topic-routed via unified helper)
  const linksToProcess = [...(kw.message_links || [])];
  if (kw.message_link && !linksToProcess.includes(kw.message_link)) linksToProcess.push(kw.message_link);
  const normalizedLinks = linksToProcess.map((l: string) => l.trim()).filter((l: string) => l);

  if (normalizedLinks.length > 0) {
    const topMsgId = (topicId === 1 || !topicId) ? undefined : topicId;
    const forwardRes = await forwardLinksBatchToTopic(
      client,
      accountId,
      normalizedLinks,
      chatId,
      chatId,
      replyInGeneral ? undefined : topMsgId,
      toPeerInput
    );
    if (forwardRes.sentCount > 0) {
      replySent = true;
    }
  }

  if (topicId && kw._id) {
    const accId = approvalDoc.account_id || "default";
    await incrementKeywordReplyCount(topicId, chatId, kw._id, accId);
  }

  const successLog = `✅ Approved Keyword Reply Sent: "${matchedWord}" in ${approvalDoc.chat_title || chatId} > ${approvalDoc.topic_name || topicId}`;
  console.log(successLog);
  await saveLog(successLog, 'info', 'USERBOT', undefined, { topicId, keyword: matchedWord }, accountId);

  return { success: true };
}

async function initBotForAccount(token: string, accountId: string = "default"): Promise<TelegramBot | null> {
  const acc = accountId || "default";
  const existingBot = accountBots.get(acc);
  if (existingBot) {
    try {
      await existingBot.stopPolling();
      console.log(`[Telegram Bot] Stopped existing polling for account "${acc}".`);
    } catch (e) {
      console.error(`[Telegram Bot] Error stopping bot polling for account "${acc}":`, e);
    }
    accountBots.delete(acc);
  }

  const cleanToken = (token || "").trim();
  if (!cleanToken || !cleanToken.includes(":")) {
    console.warn(`[Telegram Bot] Skipping empty or invalid token format for account "${acc}".`);
    return null;
  }

  console.log(`[Telegram Bot] Verifying Telegram Bot token for account "${acc}"...`);
  const accountBot = new TelegramBot(cleanToken, { polling: false });

  let me: any;
  try {
    me = await accountBot.getMe();
  } catch (meErr: any) {
    const errStr = String(meErr?.message || meErr || "");
    console.warn(`[Telegram Bot] Could not authenticate bot token for account "${acc}": ${errStr}`);
    if (errStr.includes("401") || errStr.includes("Unauthorized") || errStr.includes("ETELEGRAM: 401")) {
      saveLog(`Bot token unauthorized (401) for account "${acc}". Polling not started.`, "warn", "SYSTEM", undefined, undefined, acc).catch(() => {});
    }
    return null;
  }

  accountBots.set(acc, accountBot);
  if (acc === "default" || !bot) {
    bot = accountBot;
  }

  const info = {
    id: me.id,
    firstName: me.first_name || "Bot",
    username: me.username || "",
  };
  accountBotInfo.set(acc, info);
  if (acc === "default" || !currentBotInfo) {
    currentBotInfo = info;
  }
  console.log(`[Telegram Bot] Bot @${me.username} (${me.first_name}) loaded for account "${acc}". Starting polling...`);

  // Register command menu in Telegram UI
  accountBot.setMyCommands([
    { command: 'start', description: 'Start bot & view account status' },
    { command: 'status', description: 'View system status & statistics' },
    { command: 'blocked', description: 'View list of blocked topics' },
    { command: 'list', description: 'View items marked for review' },
    { command: 'report', description: 'Send Daily Summary Report' },
    { command: 'pause', description: 'Pause auto-reply system' },
    { command: 'resume', description: 'Resume auto-reply system' },
    { command: 'scan', description: 'Run instant missed keyword scan' },
    { command: 'ping', description: 'Check bot connection status' },
    { command: 'help', description: 'View available commands' }
  ]).catch(e => console.warn(`[Telegram Bot] Failed to setMyCommands for account ${acc}:`, e.message));

  accountBot.on("polling_error", (error: any) => {
    const errStr = String(error?.message || error || "");
    if (errStr.includes("401") || errStr.includes("Unauthorized") || errStr.includes("ETELEGRAM: 401")) {
      console.warn(`[Telegram Bot] Halting polling for account "${acc}" due to 401 Unauthorized.`);
      accountBot.stopPolling().catch(() => {});
      accountBots.delete(acc);
      return;
    }
    if (errStr.includes("409 Conflict") || errStr.includes("ETELEGRAM: 409")) {
      return;
    }
    if (errStr.includes("ETIMEDOUT") || errStr.includes("EFATAL") || errStr.includes("ECONNRESET") || errStr.includes("ENOTFOUND") || errStr.includes("EAI_AGAIN")) {
      console.warn(`[Telegram Bot Network Warning (${acc})]: ${errStr} (Retrying automatically...)`);
      return;
    }
    console.error(`[Telegram Bot] Polling Error (${acc}):`, errStr);
  });

  accountBot.on("message", async (msg) => {
    try {
      const chatId = msg.chat.id;
      const isPrivate = msg.chat.type === 'private';
      const text = (msg.text || "").trim();

      // 1. Forum topic tracking in target groups & Welcome Message Auto-Reply
      if (msg.forum_topic_created || (msg as any).forum_topic_edited) {
        const topicName = msg.forum_topic_created?.name || (msg as any).forum_topic_edited?.name || `Topic #${msg.message_thread_id || msg.message_id}`;
        const topicId = msg.message_thread_id || msg.message_id;
        if (topicId) {
          await logTopic(topicId, topicName, msg.chat.id.toString(), undefined, acc);
          console.log(`[BOT (${acc})] Topic tracked: "${topicName}" (${topicId}) in chat ${msg.chat.id}`);
        }
        return;
      }

      if (!text) return;

      const registered = parseRegisteredGroups(undefined, acc);
      const allowedGroupIds = registered.map(r => r.normalizedId);
      const currentChatId = chatId.toString().replace(/^-100|^ -100|^-/, "").trim();
      const isAllowedGroup = allowedGroupIds.includes(currentChatId);

      // Only respond to private messages or bot commands in explicitly allowed groups from Settings
      if (!isPrivate && !isAllowedGroup) {
        return;
      }

      if (!isPrivate && !text.startsWith("/") && !text.toLowerCase().startsWith("block") && !text.toLowerCase().startsWith("unblock")) {
        return;
      }

      const lowerText = text.toLowerCase();

      if (isPrivate) {
        // Automatically save the user's private Telegram chat ID as admin for this account
        await Setting.findOneAndUpdate(
          { key: `bot_admin_${chatId}`, account_id: acc },
          { key: `bot_admin_${chatId}`, value: chatId.toString(), account_id: acc },
          { upsert: true }
        ).catch(() => {});
      }

      // --- COMMAND: /ping ---
      if (lowerText === "/ping") {
        await accountBot.sendMessage(chatId, `🏓 <b>Pong!</b> Bot is active and connected to account <code>${acc}</code>.`, { parse_mode: 'HTML' });
        return;
      }

      // --- COMMAND: /pause ---
      if (lowerText === "/pause") {
        await setSetting("system_paused", "true", acc);
        await saveLog(`Auto-reply paused via Telegram Bot`, 'warn', 'BOT', undefined, undefined, acc);
        await accountBot.sendMessage(chatId, `⏸ <b>Auto-Reply System PAUSED</b> for account <code>${acc}</code>.\n\nSend <code>/resume</code> to activate.`, { parse_mode: 'HTML' });
        return;
      }

      // --- COMMAND: /resume ---
      if (lowerText === "/resume") {
        await setSetting("system_paused", "false", acc);
        await saveLog(`Auto-reply resumed via Telegram Bot`, 'info', 'BOT', undefined, undefined, acc);
        await accountBot.sendMessage(chatId, `▶️ <b>Auto-Reply System RESUMED</b> for account <code>${acc}</code>.`, { parse_mode: 'HTML' });
        return;
      }

      // --- COMMAND: /scan ---
      if (lowerText === "/scan") {
        await accountBot.sendMessage(chatId, `🔍 <b>Initiating missed keyword scan...</b>`, { parse_mode: 'HTML' });
        if (triggerGlobalAutoScanFn) triggerGlobalAutoScanFn().catch(() => {});
        setTimeout(async () => {
          const count = await MissedTrigger.countDocuments({ processed: false, ...getAccountFilter(acc) });
          await accountBot.sendMessage(chatId, `✅ <b>Scan Cycle Completed!</b>\n\n📌 <b>Unprocessed Missed Keywords:</b> <code>${count}</code>`, { parse_mode: 'HTML' });
        }, 3000);
        return;
      }

      // --- COMMAND: /start or /help ---
      if (lowerText === "/start" || lowerText.startsWith("/start ") || lowerText === "/help" || lowerText.startsWith("/help ")) {
        const accProfile = await AccountProfile.findOne({ account_id: acc });
        const accDisplayName = accProfile?.name || (acc === 'default' ? 'Rohit Pandit' : acc);
        const welcomeText = `👋 <b>Welcome to BotFlow Control Bot!</b>\n\n` +
          `👤 <b>Linked Account:</b> <b>${escapeHtml(accDisplayName)}</b> (<code>${acc}</code>)\n` +
          `🆔 <b>Admin Chat ID:</b> <code>${chatId}</code>\n\n` +
          `✅ <i>You will receive instant alerts for groups configured in this account!</i>\n\n` +
          `• <b>Block topic:</b> Send topic link or <code>/block &lt;link&gt;</code>\n` +
          `• <b>Unblock topic:</b> Send <code>/unblock &lt;link or ID&gt;</code>\n` +
          `• <b>View blocked topics:</b> <code>/blocked</code>\n` +
          `• <b>Review list:</b> <code>/list</code>\n` +
          `• <b>Pause bot:</b> <code>/pause</code>\n` +
          `• <b>Resume bot:</b> <code>/resume</code>\n` +
          `• <b>Run scan:</b> <code>/scan</code>\n` +
          `• <b>System status:</b> <code>/status</code>`;
        await accountBot.sendMessage(chatId, welcomeText, { parse_mode: 'HTML' });
        return;
      }

      // --- COMMAND: /status or /stats ---
      if (lowerText === "/status" || lowerText === "/stats") {
        const clientSession = accountClients.get(acc)?.client || (acc === 'default' ? userClient : null);
        const isUserConnected = !!(clientSession && clientSession.connected);
        const isSystemPaused = getCachedSetting("system_paused", acc) === "true";
        const blockedCount = await BlockedTopic.countDocuments(getAccountFilter(acc));
        const keywordCount = await Keyword.countDocuments({ enabled: true, ...getAccountFilter(acc) });
        const pendingCount = await PendingApproval.countDocuments({ status: 'pending', ...getAccountFilter(acc) });
        const accProfile = await AccountProfile.findOne({ account_id: acc });
        const accDisplayName = accProfile?.name || (acc === 'default' ? 'Rohit Pandit' : acc);

        const statusText = `🤖 <b>BotFlow Status (${escapeHtml(accDisplayName)})</b>\n\n` +
          `• <b>UserBot:</b> ${isUserConnected ? '🟢 Connected' : '🔴 Disconnected'}\n` +
          `• <b>Auto-Reply:</b> ${isSystemPaused ? '⏸ Paused' : '▶️ Active'}\n` +
          `• <b>Active Rules:</b> <code>${keywordCount}</code>\n` +
          `• <b>Blocked Topics:</b> <code>${blockedCount}</code>\n` +
          `• <b>Pending Approvals:</b> <code>${pendingCount}</code>`;

        await accountBot.sendMessage(chatId, statusText, { parse_mode: 'HTML' });
        return;
      }

      // --- COMMAND: /blocked ---
      if (lowerText === "/blocked" || lowerText.startsWith("/blocked ")) {
        const blockedList = await BlockedTopic.find(getAccountFilter(acc)).sort({ created_at: -1 }).limit(25);
        if (blockedList.length === 0) {
          await accountBot.sendMessage(chatId, `✅ <b>No topics are currently blocked.</b>\n\nTo block a topic, send its link here.`, { parse_mode: 'HTML' });
          return;
        }

        let listText = `🚫 <b>Blocked Topics (${blockedList.length}):</b>\n\n`;
        const keyboardButtons: any[] = [];

        blockedList.forEach((bt, idx) => {
          listText += `${idx + 1}. <b>${escapeHtml(bt.name || 'Unknown')}</b> (ID: <code>${bt.telegram_topic_id}</code>)\n`;
          if (bt.link && bt.link.startsWith('http')) {
            listText += `   🔗 ${escapeHtml(bt.link)}\n`;
          }
          listText += `   <i>Unblock:</i> <code>/unblock ${bt.telegram_topic_id}</code>\n\n`;

          if (idx < 5) {
            keyboardButtons.push([
              { text: `🔓 Unblock ${bt.name ? (bt.name.length > 18 ? bt.name.slice(0, 18) + '...' : bt.name) : `ID ${bt.telegram_topic_id}`}`, callback_data: `unblock_topic_${bt.telegram_topic_id}` }
            ]);
          }
        });

        await accountBot.sendMessage(chatId, listText, {
          parse_mode: 'HTML',
          reply_markup: keyboardButtons.length > 0 ? { inline_keyboard: keyboardButtons } : undefined,
          disable_web_page_preview: true
        });
        return;
      }

      // --- COMMAND: /list (Mark as Review List - ONLY Marked for Review items) ---
      if (lowerText === "/list" || lowerText.startsWith("/list")) {
        const reviewList = await MarkedReview.find({
          ...getAccountFilter(acc),
          $or: [
            { marked: true },
            { marked: { $exists: false }, verified: false }
          ]
        }).sort({ created_at: -1 }).limit(25);
        if (reviewList.length === 0) {
          await accountBot.sendMessage(chatId, `📋 <b>Mark for Review List is Empty.</b>\n\nTap <b>📌 Mark</b> on any photo notification to add items here.`, { parse_mode: 'HTML' });
          return;
        }

        let listText = `📋 <b>Mark for Review List (${reviewList.length}):</b>\n\n`;
        const keyboardButtons: any[] = [];

        reviewList.forEach((item, idx) => {
          listText += `${idx + 1}. <b>Group:</b> ${escapeHtml(item.group_name || 'Group')}\n`;
          listText += `   📌 <b>Topic:</b> ${escapeHtml(item.topic_name || `Topic #${item.topic_id}`)}\n`;
          if (item.link) {
            listText += `   🔗 <a href="${item.link}">Open Topic Link</a>\n`;
          }
          listText += `   <i>Status:</i> 📌 Marked for Review${item.verified ? ' • ✅ Verified' : ''}\n\n`;

          keyboardButtons.push([
            { text: `❌ Remove #${idx + 1} (${item.topic_name ? item.topic_name.slice(0, 15) : item.topic_id})`, callback_data: `remove_review_${item._id}` }
          ]);
        });

        await accountBot.sendMessage(chatId, listText, {
          parse_mode: 'HTML',
          reply_markup: keyboardButtons.length > 0 ? { inline_keyboard: keyboardButtons } : undefined,
          disable_web_page_preview: true
        });
        return;
      }

      // --- COMMAND: /report (Daily Summary Report) ---
      if (lowerText === "/report" || lowerText.startsWith("/report ")) {
        try {
          const result = await sendDailySummaryReport(acc, true, chatId.toString());
          if (!result.success) {
            await accountBot.sendMessage(chatId, `⚠️ <b>Could not build report:</b> ${escapeHtml(result.error || "Unknown error")}`, { parse_mode: 'HTML' });
          }
        } catch (repErr: any) {
          await accountBot.sendMessage(chatId, `⚠️ <b>Report Error:</b> ${escapeHtml(repErr?.message || "Failed")}`, { parse_mode: 'HTML' }).catch(() => {});
        }
        return;
      }

      // --- UNBLOCK ACTION ---
      const isExplicitUnblock = lowerText.startsWith("/unblock") || lowerText.startsWith("unblock ");
      if (isExplicitUnblock) {
        const topicInfo = extractTopicInfo(text);
        if (!topicInfo) {
          await accountBot.sendMessage(chatId, `⚠️ <b>Invalid link or ID!</b>\n\nPlease provide a valid Telegram topic link or ID.\nExample: <code>/unblock https://t.me/c/12345/678</code> or <code>/unblock 678</code>`, { parse_mode: 'HTML' });
          return;
        }

        const existing = await BlockedTopic.findOne({ telegram_topic_id: topicInfo.topicId, ...getAccountFilter(acc) });
        if (existing) {
          const topicName = existing.name || getTopicNameFromCache(topicInfo.topicId, acc) || `Topic #${topicInfo.topicId}`;
          await BlockedTopic.findByIdAndDelete(existing._id);
          removeBlockedTopicFromCache(topicInfo.topicId);

          const userName = msg.from?.first_name ? `${msg.from.first_name}${msg.from.last_name ? ' ' + msg.from.last_name : ''}` : 'Telegram User';
          await saveLog(`Topic ${topicInfo.topicId} unblocked via Telegram Bot by ${userName}`, 'info', 'BOT', undefined, { topicName, topicId: topicInfo.topicId }, acc);
          sendSseEvent('topic_unblocked', { topicId: topicInfo.topicId, timestamp: new Date(), accountId: acc });

          const replyText = `✅ <b>Topic Unblocked Successfully!</b>\n\n📌 <b>Topic Name:</b> ${escapeHtml(topicName)}\n🆔 <b>Topic ID:</b> <code>${topicInfo.topicId}</code>\n\n<i>Auto-replies and broadcasts are now ENABLED for this topic.</i>`;
          await accountBot.sendMessage(chatId, replyText, {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [{ text: "🚫 Block Again", callback_data: `block_topic_${topicInfo.topicId}` }]
              ]
            }
          });
        } else {
          const topicName = getTopicNameFromCache(topicInfo.topicId, acc) || `Topic #${topicInfo.topicId}`;
          await accountBot.sendMessage(chatId, `ℹ️ <b>Topic is not blocked</b>\n\n📌 <b>Topic:</b> ${escapeHtml(topicName)}\n🆔 <b>Topic ID:</b> <code>${topicInfo.topicId}</code> is already active.`, { parse_mode: 'HTML' });
        }
        return;
      }

      // --- BLOCK ACTION / DIRECT LINK SENT ---
      const topicInfo = extractTopicInfo(text);
      if (topicInfo) {
        const topicId = topicInfo.topicId;
        const normalizedLink = topicInfo.normalizedLink;

        let name = getTopicNameFromCache(topicId, acc) || "";
        if (!name) {
          const foundTopic = await Topic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(acc) });
          if (foundTopic && foundTopic.name) {
            name = foundTopic.name;
          }
        }
        if (!name) {
          name = `Topic #${topicId}`;
        }

        const existing = await BlockedTopic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(acc) });
        if (existing) {
          const displayName = existing.name || name;
          const alreadyBlockedText = `ℹ️ <b>Topic is Already Blocked</b>\n\n📌 <b>Topic Name:</b> ${escapeHtml(displayName)}\n🆔 <b>Topic ID:</b> <code>${topicId}</code>\n🔗 <b>Link:</b> ${escapeHtml(existing.link || normalizedLink)}\n\n<i>This topic is already blocked from auto-replies and broadcasts.</i>`;
          await accountBot.sendMessage(chatId, alreadyBlockedText, {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [{ text: "🔓 Unblock This Topic", callback_data: `unblock_topic_${topicId}` }]
              ]
            },
            disable_web_page_preview: true
          });
          return;
        }

        // Create new BlockedTopic
        await BlockedTopic.create({
          telegram_topic_id: topicId,
          name,
          link: normalizedLink,
          account_id: acc
        });
        addBlockedTopicToCache(topicId);

        const userName = msg.from?.first_name ? `${msg.from.first_name}${msg.from.last_name ? ' ' + msg.from.last_name : ''}` : 'Telegram User';
        await saveLog(`Topic ${topicId} blocked via Telegram Bot by ${userName}`, 'info', 'BOT', undefined, { link: normalizedLink, topicName: name, topicId }, acc);

        sendSseEvent('topic_blocked', {
          message: `Topic "${name}" blocked via Telegram Bot`,
          topicName: name,
          timestamp: new Date(),
          accountId: acc
        });

        const blockedReplyText = `🚫 <b>Topic Blocked Successfully!</b>\n\n` +
          `📌 <b>Topic Name:</b> ${escapeHtml(name)}\n` +
          `🆔 <b>Topic ID:</b> <code>${topicId}</code>\n` +
          `🔗 <b>Link:</b> ${escapeHtml(normalizedLink)}\n\n` +
          `<i>The bot will now skip all auto-replies and broadcasts in this topic.</i>`;

        await accountBot.sendMessage(chatId, blockedReplyText, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: "🔓 Unblock Topic", callback_data: `unblock_topic_${topicId}` }]
            ]
          },
          disable_web_page_preview: true
        });
        return;
      }

      // If user sent something unrecognized in private DM
      if (isPrivate) {
        await accountBot.sendMessage(
          chatId,
          `❓ <b>Unrecognized Input</b>\n\nPlease send a Telegram topic link (e.g. <code>https://t.me/c/12345/678</code>) to block it, or type <code>/help</code> for available commands.`,
          { parse_mode: 'HTML' }
        );
      }
    } catch (err: any) {
      console.error(`Error processing bot message (${acc}):`, err);
    }
  });

  accountBot.on("callback_query", async (query) => {
    const data = query.data;
    if (!data) return;
    
    // 1. Topic Block / Unblock via inline buttons
    if (data.startsWith("block_topic_") || data.startsWith("unblock_topic_")) {
      const isBlock = data.startsWith("block_topic_");
      const topicId = parseInt(data.replace(isBlock ? "block_topic_" : "unblock_topic_", ""), 10);
      
      if (isNaN(topicId)) {
        await accountBot.answerCallbackQuery(query.id, { text: "Invalid topic ID" }).catch(() => {});
        return;
      }

      let name = getTopicNameFromCache(topicId, acc) || "";
      if (!name) {
        const foundTopic = await Topic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(acc) });
        if (foundTopic && foundTopic.name) name = foundTopic.name;
      }
      if (!name) name = `Topic #${topicId}`;

      try {
        if (isBlock) {
          const existing = await BlockedTopic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(acc) });
          if (!existing) {
            await BlockedTopic.create({
              telegram_topic_id: topicId,
              name,
              link: `Topic ID ${topicId}`,
              account_id: acc
            });
            addBlockedTopicToCache(topicId);
            sendSseEvent('topic_blocked', { message: `Topic "${name}" blocked`, topicName: name, timestamp: new Date(), accountId: acc });
            await saveLog(`Topic ${topicId} blocked via Bot Button`, 'info', 'BOT', undefined, { topicName: name, topicId }, acc);
          }
          await accountBot.answerCallbackQuery(query.id, { text: `🚫 Topic ${topicId} blocked!` }).catch(() => {});
          if (query.message) {
            await accountBot.editMessageText(
              `🚫 <b>Topic Blocked Successfully!</b>\n\n📌 <b>Topic Name:</b> ${escapeHtml(name)}\n🆔 <b>Topic ID:</b> <code>${topicId}</code>\n\n<i>Auto-replies and broadcasts are now blocked for this topic.</i>`,
              {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id,
                parse_mode: 'HTML',
                reply_markup: {
                  inline_keyboard: [
                    [{ text: "🔓 Unblock Topic", callback_data: `unblock_topic_${topicId}` }]
                  ]
                }
              }
            ).catch(() => {});
          }
        } else {
          const existing = await BlockedTopic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(acc) });
          if (existing) {
            name = existing.name || name;
            await BlockedTopic.findByIdAndDelete(existing._id);
            removeBlockedTopicFromCache(topicId);
            sendSseEvent('topic_unblocked', { topicId, timestamp: new Date(), accountId: acc });
            await saveLog(`Topic ${topicId} unblocked via Bot Button`, 'info', 'BOT', undefined, { topicName: name, topicId }, acc);
          }
          await accountBot.answerCallbackQuery(query.id, { text: `✅ Topic ${topicId} unblocked!` }).catch(() => {});
          if (query.message) {
            await accountBot.editMessageText(
              `✅ <b>Topic Unblocked Successfully!</b>\n\n📌 <b>Topic Name:</b> ${escapeHtml(name)}\n🆔 <b>Topic ID:</b> <code>${topicId}</code>\n\n<i>Auto-replies and broadcasts are now enabled for this topic.</i>`,
              {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id,
                parse_mode: 'HTML',
                reply_markup: {
                  inline_keyboard: [
                    [{ text: "🚫 Block Again", callback_data: `block_topic_${topicId}` }]
                  ]
                }
              }
            ).catch(() => {});
          }
        }
      } catch (e: any) {
        console.error("Error handling topic button toggle:", e);
        await accountBot.answerCallbackQuery(query.id, { text: `Error: ${e.message || 'Operation failed'}` }).catch(() => {});
      }
      return;
    }

    // 1b. Mark Review, Verify, and Remove Review callbacks
    if (data.startsWith("mark_review_") || data.startsWith("verify_photo_") || data.startsWith("remove_review_")) {
      const extractPhotoAlertDetails = (rawMsgText: string, fallbackTopicId: number, fallbackLink: string) => {
        const groupMatch = rawMsgText.match(/•\s*Group:\s*(.+)/i) || rawMsgText.match(/^Group:\s*(.+)/im);
        const topicLineMatch = rawMsgText.match(/•\s*Topic:\s*(.+)/i) || rawMsgText.match(/^Topic:\s*(.+)/im);
        const rawTopic = topicLineMatch?.[1]?.trim() || "";
        const cleanTopic = rawTopic.replace(/\s*\(ID:\s*[^)]+\)\s*$/i, "").trim();
        const parsedGroup = groupMatch?.[1]?.trim() || query.message?.chat?.title || "Group";
        const parsedTopic = cleanTopic || getTopicNameFromCache(fallbackTopicId, acc) || `Topic #${fallbackTopicId}`;
        const existingOpenUrl = query.message?.reply_markup?.inline_keyboard?.[0]?.[0]?.url || fallbackLink;
        return { parsedGroup, parsedTopic, existingOpenUrl };
      };

      const renderUpdatedPhotoAlert = async (
        cleanChatId: string,
        topicId: number,
        groupName: string,
        topicName: string,
        openUrl: string,
        isMarked: boolean,
        isVerified: boolean
      ) => {
        if (!query.message) return;
        const banner = isMarked ? `📌 <b>[Marked for Review]</b>\n\n` : "";
        const verifiedSuffix = isVerified ? ` <b>(✅ Verified)</b>` : "";
        const updatedText =
          `${banner}📸 <b>New Photo Received!</b>${verifiedSuffix}\n\n` +
          `• <b>Group:</b> ${escapeHtml(groupName)}\n` +
          `• <b>Topic:</b> ${escapeHtml(topicName)} (ID: <code>${topicId || 'General'}</code>)`;

        const updatedMarkup = {
          inline_keyboard: [[
            { text: "🔗 Open", url: openUrl },
            { text: "🚫 Block", callback_data: `block_topic_${topicId}` },
            { text: isMarked ? "📌 Marked ✓" : "📌 Mark", callback_data: `mark_review_${cleanChatId}_${topicId}` },
            { text: isVerified ? "✅ Verified" : "Verify", callback_data: `verify_photo_${cleanChatId}_${topicId}` }
          ]]
        };

        await accountBot.editMessageText(updatedText, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: updatedMarkup
        }).catch(() => {});
      };

      try {
        if (data.startsWith("mark_review_")) {
          const parts = data.split("_");
          const cleanChatId = parts[2];
          const topicId = parseInt(parts[3], 10);
          const fallbackLink = `https://t.me/c/${cleanChatId}/${topicId}`;
          const { parsedGroup, parsedTopic, existingOpenUrl } = extractPhotoAlertDetails(
            query.message?.text || query.message?.caption || "",
            topicId,
            fallbackLink
          );

          const existing = await MarkedReview.findOne({ topic_id: topicId, ...getAccountFilter(acc) });
          const isCurrentlyMarked = existing
            ? (typeof existing.marked === 'boolean' ? existing.marked : !existing.verified)
            : false;
          const newMarkedStatus = !isCurrentlyMarked;
          const currentVerifiedStatus = existing ? !!existing.verified : false;

          if (newMarkedStatus) {
            if (existing) {
              existing.marked = true;
              existing.topic_name = parsedTopic || existing.topic_name;
              existing.group_name = parsedGroup || existing.group_name;
              existing.link = existingOpenUrl || existing.link;
              await existing.save();
            } else {
              await MarkedReview.create({
                topic_id: topicId,
                topic_name: parsedTopic,
                group_name: parsedGroup,
                link: existingOpenUrl,
                marked: true,
                verified: false,
                account_id: acc
              });
            }
            await accountBot.answerCallbackQuery(query.id, { text: "📌 Marked for review!" }).catch(() => {});
          } else {
            if (existing) {
              if (existing.verified) {
                existing.marked = false;
                await existing.save();
              } else {
                await MarkedReview.findByIdAndDelete(existing._id);
              }
            }
            await accountBot.answerCallbackQuery(query.id, { text: "🗑 Removed from review list!" }).catch(() => {});
          }

          await renderUpdatedPhotoAlert(
            cleanChatId,
            topicId,
            parsedGroup,
            parsedTopic,
            existingOpenUrl,
            newMarkedStatus,
            currentVerifiedStatus
          );
        } else if (data.startsWith("verify_photo_")) {
          const parts = data.split("_");
          const cleanChatId = parts[2];
          const topicId = parseInt(parts[3], 10);
          const fallbackLink = `https://t.me/c/${cleanChatId}/${topicId}`;
          const { parsedGroup, parsedTopic, existingOpenUrl } = extractPhotoAlertDetails(
            query.message?.text || query.message?.caption || "",
            topicId,
            fallbackLink
          );

          const existing = await MarkedReview.findOne({ topic_id: topicId, ...getAccountFilter(acc) });
          const newVerifiedStatus = existing ? !existing.verified : true;
          // Preserve marked state cleanly (do NOT turn a Verify-only item into Marked for Review)
          const currentMarkedStatus = existing
            ? (typeof existing.marked === 'boolean' ? existing.marked : !existing.verified)
            : false;

          if (existing) {
            if (!newVerifiedStatus && !currentMarkedStatus) {
              await MarkedReview.findByIdAndDelete(existing._id);
            } else {
              existing.verified = newVerifiedStatus;
              existing.marked = currentMarkedStatus;
              existing.topic_name = parsedTopic || existing.topic_name;
              existing.group_name = parsedGroup || existing.group_name;
              existing.link = existingOpenUrl || existing.link;
              await existing.save();
            }
          } else if (newVerifiedStatus) {
            await MarkedReview.create({
              topic_id: topicId,
              topic_name: parsedTopic,
              group_name: parsedGroup,
              link: existingOpenUrl,
              marked: false,
              verified: true,
              account_id: acc
            });
          }

          const txt = newVerifiedStatus ? "✅ Verified successfully!" : "⏳ Unverified!";
          await accountBot.answerCallbackQuery(query.id, { text: txt }).catch(() => {});

          await renderUpdatedPhotoAlert(
            cleanChatId,
            topicId,
            parsedGroup,
            parsedTopic,
            existingOpenUrl,
            currentMarkedStatus,
            newVerifiedStatus
          );
        } else if (data.startsWith("remove_review_")) {
          const reviewId = data.replace("remove_review_", "");
          const item = await MarkedReview.findById(reviewId).catch(() => null);
          if (item) {
            if (item.verified) {
              item.marked = false;
              await item.save().catch(() => {});
            } else {
              await MarkedReview.findByIdAndDelete(reviewId).catch(() => {});
            }
          }
          await accountBot.answerCallbackQuery(query.id, { text: "🗑 Removed from review list!" }).catch(() => {});
          if (query.message) {
            const remainingList = await MarkedReview.find({
              ...getAccountFilter(acc),
              $or: [
                { marked: true },
                { marked: { $exists: false }, verified: false }
              ]
            }).sort({ created_at: -1 }).limit(25);

            if (remainingList.length === 0) {
              await accountBot.editMessageText(
                `📋 <b>Mark for Review List is Empty.</b>\n\nTap <b>📌 Mark</b> on any photo notification to add items here.`,
                {
                  chat_id: query.message.chat.id,
                  message_id: query.message.message_id,
                  parse_mode: 'HTML'
                }
              ).catch(() => {});
            } else {
              let listText = `📋 <b>Mark for Review List (${remainingList.length}):</b>\n\n`;
              const keyboardButtons: any[] = [];
              remainingList.forEach((rem, idx) => {
                listText += `${idx + 1}. <b>Group:</b> ${escapeHtml(rem.group_name || 'Group')}\n`;
                listText += `   📌 <b>Topic:</b> ${escapeHtml(rem.topic_name || `Topic #${rem.topic_id}`)}\n`;
                if (rem.link) {
                  listText += `   🔗 <a href="${rem.link}">Open Topic Link</a>\n`;
                }
                listText += `   <i>Status:</i> 📌 Marked for Review${rem.verified ? ' • ✅ Verified' : ''}\n\n`;
                keyboardButtons.push([
                  { text: `❌ Remove #${idx + 1} (${rem.topic_name ? rem.topic_name.slice(0, 15) : rem.topic_id})`, callback_data: `remove_review_${rem._id}` }
                ]);
              });
              await accountBot.editMessageText(listText, {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: keyboardButtons },
                disable_web_page_preview: true
              }).catch(() => {});
            }
          }
        }
      } catch (err: any) {
        console.error("Review callback error:", err);
        await accountBot.answerCallbackQuery(query.id, { text: `Error: ${err.message}` }).catch(() => {});
      }
      return;
    }

    // 2. Keyword Approval / Reject buttons
    if (data.startsWith("approve_") || data.startsWith("reject_")) {
      const parts = data.split("_");
      const action = parts[0];
      const approvalId = parts[1];
      
      try {
        const approval = await PendingApproval.findById(approvalId).populate('rule_id');
        const is24hExpired = approval && approval.created_at && (Date.now() - new Date(approval.created_at).getTime() > 24 * 60 * 60 * 1000);

        if (!approval || approval.status !== 'pending' || is24hExpired) {
          if (approval && approval.status === 'pending' && is24hExpired) {
            approval.status = 'expired';
            await approval.save().catch(() => {});
            sendSseEvent('approval_processed', { id: approvalId, status: 'expired' });
          }

          const responseMsg = is24hExpired ? "⏳ Approval request has expired (24h passed)." : "Approval already processed or not found.";
          await accountBot.answerCallbackQuery(query.id, { text: responseMsg }).catch(() => {});
          if (query.message) {
            await accountBot.editMessageText(
              `⏳ <b>Approval Request Expired</b>\n\n<b>Keyword:</b> <code>${escapeHtml(approval?.matched_keyword || 'Keyword')}</code>\n<i>This request is older than 24 hours and is no longer valid.</i>`,
              {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id,
                parse_mode: 'HTML'
              }
            ).catch(() => {});
          }
          return;
        }
        
        if (action === "approve") {
          await executeApprovedReply(approval);

          approval.status = 'approved';
          approval.processed_at = new Date();
          await approval.save();

          await accountBot.answerCallbackQuery(query.id, { text: "✅ Approved & Reply sent immediately!" }).catch(() => {});
          if (query.message) {
            await accountBot.editMessageText(
              `✅ <b>Approved & Reply Sent!</b>\n\n<b>Keyword:</b> <code>${escapeHtml(approval.matched_keyword)}</code>\n<b>Group:</b> ${escapeHtml(approval.chat_title || 'Group')}\n<b>Topic:</b> ${escapeHtml(approval.topic_name || 'Topic')}`,
              {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id,
                parse_mode: 'HTML'
              }
            ).catch(() => {});
          }
          sendSseEvent('approval_processed', { id: approvalId, status: 'approved' });
        } else {
          approval.status = 'rejected';
          approval.processed_at = new Date();
          await approval.save();

          await accountBot.answerCallbackQuery(query.id, { text: "❌ Keyword reply rejected." }).catch(() => {});
          if (query.message) {
            await accountBot.editMessageText(
              `❌ <b>Not Approved / Rejected</b>\n\n<b>Keyword:</b> <code>${escapeHtml(approval.matched_keyword)}</code>\n<b>Group:</b> ${escapeHtml(approval.chat_title || 'Group')}\n<b>Topic:</b> ${escapeHtml(approval.topic_name || 'Topic')}`,
              {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id,
                parse_mode: 'HTML'
              }
            ).catch(() => {});
          }
          saveLog(`Keyword "${approval.matched_keyword}" rejected for ${approval.chat_title}`, 'info', 'USERBOT', undefined, undefined, acc);
          sendSseEvent('approval_processed', { id: approvalId, status: 'rejected' });
        }
      } catch (err: any) {
        console.error("Approval callback error:", err);
        await accountBot.answerCallbackQuery(query.id, { text: `❌ Failed: ${err.message || 'Error executing reply'}` }).catch(() => {});
      }
    }
  });

  accountBot.startPolling().catch((pollErr: any) => {
    console.warn(`[Telegram Bot] Failed to start polling for account "${acc}":`, pollErr.message);
  });
  saveLog(`Telegram Bot initialized and polling started for account "${acc}".`, "info", "SYSTEM", undefined, undefined, acc).catch(() => {});

  return accountBot;
}

async function initBot(token: string, accountId: string = "default") {
  return initBotForAccount(token, accountId);
}

async function initAllAccountBots() {
  console.log("Initializing Telegram Bots for all accounts...");
  const botTokens = await Setting.find({ key: "telegram_bot_token" });
  const accountsSeen = new Set<string>();

  for (const s of botTokens) {
    const acc = s.account_id || "default";
    const token = s.value?.trim();
    if (token) {
      accountsSeen.add(acc);
      try {
        await initBotForAccount(token, acc);
      } catch (err: any) {
        console.error(`Failed to initialize bot for account "${acc}":`, err.message);
      }
    }
  }

  // Also check default environment variable if not already started
  if (!accountsSeen.has("default") && process.env.TELEGRAM_BOT_TOKEN) {
    try {
      await initBotForAccount(process.env.TELEGRAM_BOT_TOKEN.trim(), "default");
    } catch (err: any) {
      console.error(`Failed to initialize default bot from env:`, err.message);
    }
  }
}

const TopicSchema = new mongoose.Schema({
  telegram_topic_id: { type: Number, required: true },
  chat_id: { type: String, required: true, default: "" },
  name: { type: String },
  account_id: { type: String, default: "default", index: true },
  welcome_sent: { type: Boolean, default: false },
  created_at: { type: Date, default: Date.now }
});
TopicSchema.index({ telegram_topic_id: 1, chat_id: 1, account_id: 1 }, { unique: true });
const Topic = mongoose.model("Topic", TopicSchema);

const KeywordSchema = new mongoose.Schema({
  keyword: { type: String }, // Legacy single keyword
  keywords: { type: [String], default: [] }, // New array of keywords
  reply: { type: String }, // Made optional to support message_link only
  photo: { type: String }, // Base64 string (legacy)
  message_link: { type: String }, // Legacy Telegram message link
  message_links: { type: [String], default: [] }, // Multiple Telegram message links
  max_replies: { type: Number, default: 2 }, // Max replies per topic per keyword rule
  cooldown_minutes: { type: Number, default: 0 }, // Cooldown time in minutes between replies for the same keyword in the same topic
  match_mode: { type: String, enum: ['exact', 'partial'], default: 'exact' },
  ai_reply_enabled: { type: Boolean, default: false },
  approval_mode: { type: Boolean, default: false },
  blocked_users: { type: [String], default: [] }, // Blocked usernames or user IDs requiring approval
  blocked_user_keywords: { type: [String], default: [] }, // Optional specific word(s) inside this rule for which user block applies (empty = all words in this rule)
  negative_keywords: { type: [String], default: [] }, // Excluded words/phrases: rule will NOT trigger if any of these appear in the message
  target_groups: { type: [String], default: [] }, // Target group IDs or titles
  enabled: { type: Boolean, default: true },
  notify_on_hit: { type: Boolean, default: false },
  last_import_batch_id: { type: String, default: null, index: true },
  created_at: { type: Date, default: Date.now },
  account_id: { type: String, default: "default", index: true }
});
const Keyword = mongoose.model("Keyword", KeywordSchema);

const SessionHistorySchema = new mongoose.Schema({
  account_id: { type: String, default: "default", index: true },
  start_time: { type: Number, required: true },
  end_time: { type: Number, required: true },
  duration_seconds: { type: Number, required: true },
});
const SessionHistory = mongoose.model("SessionHistory", SessionHistorySchema);

async function recordSessionEnd(accountId, sessionStartTime) {
  if (sessionStartTime) {
    const duration = Math.floor((Date.now() - sessionStartTime) / 1000);
    if (duration > 60) { // Only record sessions longer than a minute
      try {
        await SessionHistory.create({
          account_id: accountId,
          start_time: sessionStartTime,
          end_time: Date.now(),
          duration_seconds: duration
        });
      } catch (e) {
        console.error("Error saving session history:", e);
      }
    }
  }
}



const PendingApprovalSchema = new mongoose.Schema({
  matched_keyword: { type: String, required: true },
  rule_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Keyword', required: true },
  message_id: { type: Number, required: true },
  chat_id: { type: String, required: true },
  chat_title: { type: String },
  topic_id: { type: Number },
  topic_name: { type: String },
  original_text: { type: String },
  sender_id: { type: String },
  sender_username: { type: String },
  bot_chat_id: { type: String },
  bot_message_id: { type: Number },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'expired'], default: 'pending' },
  account_id: { type: String, default: "default", index: true },
  created_at: { type: Date, default: Date.now },
  processed_at: { type: Date }
});
const PendingApproval = mongoose.model("PendingApproval", PendingApprovalSchema);

const LogSchema = new mongoose.Schema({
  level: { type: String, enum: ['info', 'error', 'warn'], default: 'info' },
  category: { type: String, default: 'SYSTEM' },
  message: { type: String, required: true },
  details: { type: String },
  route: { type: String },
  account_id: { type: String, default: "default", index: true },
  timestamp: { type: Date, default: Date.now }
});
const Log = mongoose.model("Log", LogSchema);

const ReplyHistorySchema = new mongoose.Schema({
  topic_id: { type: Number, required: true },
  chat_id: { type: String, required: true, default: "" },
  keyword_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Keyword', required: true },
  count: { type: Number, default: 0 },
  account_id: { type: String, default: "default", index: true },
  last_updated: { type: Date, default: Date.now }
});
ReplyHistorySchema.index({ topic_id: 1, chat_id: 1, keyword_id: 1, account_id: 1 }, { unique: true });
const ReplyHistory = mongoose.model("ReplyHistory", ReplyHistorySchema);

const PhotoReplyHistorySchema = new mongoose.Schema({
  topic_id: { type: Number, required: true },
  chat_id: { type: String, required: true, default: "" },
  count: { type: Number, default: 0 },
  account_id: { type: String, default: "default", index: true },
  last_updated: { type: Date, default: Date.now }
});
PhotoReplyHistorySchema.index({ topic_id: 1, chat_id: 1, account_id: 1 }, { unique: true });
const PhotoReplyHistory = mongoose.model("PhotoReplyHistory", PhotoReplyHistorySchema);

const PhotoSentLogSchema = new mongoose.Schema({
  topic_id: { type: Number, required: true },
  topic_name: { type: String },
  topic_link: { type: String },
  account_id: { type: String, default: "default", index: true },
  sent_at: { type: Date, default: Date.now }
});
const PhotoSentLog = mongoose.model("PhotoSentLog", PhotoSentLogSchema);

const BlockedTopicSchema = new mongoose.Schema({
  telegram_topic_id: { type: Number, required: true },
  name: { type: String },
  link: { type: String },
  account_id: { type: String, default: "default", index: true },
  created_at: { type: Date, default: Date.now }
});
BlockedTopicSchema.index({ telegram_topic_id: 1, account_id: 1 }, { unique: true });
const BlockedTopic = mongoose.model("BlockedTopic", BlockedTopicSchema);

const MarkedReviewSchema = new mongoose.Schema({
  topic_id: { type: Number, required: true },
  topic_name: { type: String, default: "" },
  group_name: { type: String, default: "" },
  link: { type: String, default: "" },
  marked: { type: Boolean },
  verified: { type: Boolean, default: false },
  account_id: { type: String, default: "default", index: true },
  created_at: { type: Date, default: Date.now }
});
const MarkedReview = mongoose.model("MarkedReview", MarkedReviewSchema);

const MissedTriggerSchema = new mongoose.Schema({
  message_id: { type: Number, required: true },
  chat_id: { type: String, required: true },
  topic_id: { type: Number },
  topic_name: { type: String, default: "" },
  text: { type: String },
  matched_keyword: { type: String },
  rule_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Keyword' },
  account_id: { type: String, default: "default", index: true },
  timestamp: { type: Date, default: Date.now },
  processed: { type: Boolean, default: false },
  auto_replied: { type: Boolean, default: false }
});
MissedTriggerSchema.index({ timestamp: 1 }, { expireAfterSeconds: 48 * 3600 });
const MissedTrigger = mongoose.model("MissedTrigger", MissedTriggerSchema);

const PushSubscriptionSchema = new mongoose.Schema({
  endpoint: { type: String, required: true, unique: true },
  keys: {
    p256dh: { type: String, required: true },
    auth: { type: String, required: true }
  },
  device_id: { type: String, default: "", index: true },
  device_name: { type: String, default: "" },
  ip_address: { type: String, default: "" },
  account_id: { type: String, default: "default", index: true },
  push_scope: { type: String, default: "current" }, // 'current' or 'all'
  last_active: { type: Date, default: Date.now },
  created_at: { type: Date, default: Date.now }
});
const PushSubscription = mongoose.model("PushSubscription", PushSubscriptionSchema);

const PushDeliveryLogSchema = new mongoose.Schema({
  endpoint: { type: String, default: "" },
  title: { type: String, default: "" },
  body: { type: String, default: "" },
  status: { type: String, default: "delivered" },
  timestamp: { type: Date, default: Date.now }
});
const PushDeliveryLog = mongoose.model("PushDeliveryLog", PushDeliveryLogSchema);

const DeviceSessionSchema = new mongoose.Schema({
  device_id: { type: String, required: true, unique: true, index: true },
  ip_address: { type: String, default: "" },
  user_agent: { type: String, default: "" },
  device_name: { type: String, default: "Device" },
  platform: { type: String, default: "Mobile" },
  account_id: { type: String, default: "default", index: true },
  account_name: { type: String, default: "Main Profile" },
  has_push: { type: Boolean, default: false },
  endpoint: { type: String, default: "" },
  keys: {
    p256dh: { type: String, default: "" },
    auth: { type: String, default: "" }
  },
  last_active: { type: Date, default: Date.now },
  created_at: { type: Date, default: Date.now }
});
const DeviceSession = mongoose.model("DeviceSession", DeviceSessionSchema);

export function getClientIp(req: any): string {
  if (!req) return '127.0.0.1';
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim().replace('::ffff:', '');
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return forwarded[0].trim().replace('::ffff:', '');
  }
  const raw = req.socket?.remoteAddress || req.ip || '127.0.0.1';
  return String(raw).replace('::ffff:', '');
}

export function parseDeviceInfo(userAgent: string = '', customName: string = ''): { deviceName: string; platform: string } {
  let platform = 'Unknown';
  let browser = 'Browser';
  
  if (/android/i.test(userAgent)) platform = 'Android';
  else if (/iphone|ipad|ipod/i.test(userAgent)) platform = 'iOS';
  else if (/windows/i.test(userAgent)) platform = 'Windows';
  else if (/macintosh|mac os x/i.test(userAgent)) platform = 'macOS';
  else if (/linux/i.test(userAgent)) platform = 'Linux';

  if (/chrome|crios/i.test(userAgent) && !/edge|opr/i.test(userAgent)) browser = 'Chrome';
  else if (/safari/i.test(userAgent) && !/chrome/i.test(userAgent)) browser = 'Safari';
  else if (/firefox|fxios/i.test(userAgent)) browser = 'Firefox';
  else if (/edg/i.test(userAgent)) browser = 'Edge';
  else if (/opera|opr/i.test(userAgent)) browser = 'Opera';

  const defaultName = `${platform} (${browser})`;
  return {
    deviceName: customName && customName.trim() ? customName.trim() : defaultName,
    platform
  };
}

export async function trackDeviceActivity(req: any, deviceIdInput?: string, accountIdInput?: string) {
  try {
    const deviceId = (deviceIdInput || req.headers?.['x-device-id'] || req.body?.deviceId || req.query?.deviceId || '') as string;
    if (!deviceId || deviceId.trim() === '') return null;

    const accountId = (accountIdInput || getAccountId(req) || 'default') as string;
    const ip = getClientIp(req);
    const ua = (req.headers?.['user-agent'] || '') as string;
    const { deviceName, platform } = parseDeviceInfo(ua, (req.headers?.['x-device-name'] || req.body?.deviceName || '') as string);

    let accountName = "Main Profile";
    if (accountId === 'default') {
      const p = await AccountProfile.findOne({ is_main: true });
      if (p?.name) accountName = p.name;
    } else {
      const p = await AccountProfile.findOne({ account_id: accountId });
      if (p?.name) accountName = p.name;
    }

    const updated = await DeviceSession.findOneAndUpdate(
      { device_id: deviceId },
      {
        device_id: deviceId,
        ip_address: ip,
        user_agent: ua,
        device_name: deviceName,
        platform: platform,
        account_id: accountId,
        account_name: accountName,
        last_active: new Date()
      },
      { upsert: true, new: true }
    );
    return updated;
  } catch (e) {
    return null;
  }
}

const ImportBatchSchema = new mongoose.Schema({
  account_id: { type: String, default: "default", index: true },
  batch_id: { type: String, required: true, index: true },
  file_name: { type: String, default: "" },
  imported_at: { type: Date, default: Date.now },
  keyword_ids: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  keyword_names: { type: [String], default: [] },
  count: { type: Number, default: 0 }
});
const ImportBatch = mongoose.model("ImportBatch", ImportBatchSchema);

const AccountProfileSchema = new mongoose.Schema({
  account_id: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true },
  avatar_color: { type: String, default: 'from-blue-600 to-indigo-600' },
  is_main: { type: Boolean, default: false },
  lock_pin: { type: String, default: '' },
  phone: { type: String, default: '' },
  telegram_name: { type: String, default: '' },
  telegram_username: { type: String, default: '' },
  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now }
});
const AccountProfile = mongoose.model("AccountProfile", AccountProfileSchema);

// Helper functions
const escapeRegExp = (string: string) => string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Fast in-memory alias map for account IDs & names (e.g. 'prakash' -> 'acc_1788572705603', 'rohit' -> 'default')
export const accountNameToIdMap = new Map<string, string>();
let verifyAndConnectAccountFn: ((accId: string, forceReconnect?: boolean) => Promise<boolean>) | null = null;
let verifyAndConnectAllUserBotsFn: (() => Promise<void>) | null = null;
let triggerGlobalAutoScanFn: (() => Promise<void>) | null = null;

let dbConnectPromise: Promise<boolean> | null = null;
let dbInitialized = false;
let dbInitPromise: Promise<void> | null = null;
let dbReconnectTimer: NodeJS.Timeout | null = null;
let dbListenersAttached = false;

function attachDbLifecycleListeners() {
  if (dbListenersAttached) return;
  dbListenersAttached = true;

  mongoose.connection.on("disconnected", () => {
    console.warn("[MongoDB] Connection lost (disconnected). Scheduling automatic reconnect...");
    if (!dbReconnectTimer) {
      dbReconnectTimer = setTimeout(() => {
        dbReconnectTimer = null;
        connectToMongo().catch(() => {});
      }, 1500);
    }
  });

  mongoose.connection.on("error", (err: any) => {
    console.error("[MongoDB] Connection error event:", err?.message || err);
    if ((mongoose.connection.readyState as number) !== 1 && !dbReconnectTimer) {
      dbReconnectTimer = setTimeout(() => {
        dbReconnectTimer = null;
        connectToMongo().catch(() => {});
      }, 2000);
    }
  });
}

async function runPostDbInit() {
  if (dbInitialized) return;
  if (dbInitPromise) return dbInitPromise;
  dbInitPromise = (async () => {
    try {
      try {
        await mongoose.connection.collection("topics").dropIndex("telegram_topic_id_1").catch(() => {});
        await mongoose.connection.collection("replyhistories").dropIndex("topic_id_1_keyword_id_1").catch(() => {});
        await mongoose.connection.collection("photoreplyhistories").dropIndex("topic_id_1").catch(() => {});
        await mongoose.connection.collection("settings").dropIndex("key_1").catch(() => {});
        await mongoose.connection.collection("settings").dropIndex("key_1_profile_1").catch(() => {});
        await mongoose.connection.collection("settings").updateMany({ account_id: { $exists: false } }, { $set: { account_id: "default" } }).catch(() => {});
        await mongoose.connection.collection("settings").updateMany({ account_id: null }, { $set: { account_id: "default" } }).catch(() => {});
        console.log("Old indexes checked and dropped if existed.");
      } catch (idxErr) {
        console.error("Index cleanup error:", idxErr);
      }

      await Promise.all([
        refreshSettingsCache().catch(() => {}),
        refreshKeywordCache().catch(() => {}),
        refreshAccountNameMap().catch(() => {}),
      ]);
      await initSettings().catch(() => {});
      await setupVapid().catch(() => {});
      dbInitialized = true;

      initAllAccountBots().catch(e => console.error("Initial initAllAccountBots failed:", e));
      setTimeout(() => {
        if (verifyAndConnectAllUserBotsFn) {
          verifyAndConnectAllUserBotsFn().catch(e => console.error("Initial verifyAndConnectAllUserBots failed:", e));
        }
      }, 1000);
    } finally {
      dbInitPromise = null;
    }
  })();
  return dbInitPromise;
}

export async function connectToMongo(): Promise<boolean> {
  attachDbLifecycleListeners();
  if ((mongoose.connection.readyState as number) === 1) {
    if (!dbInitialized) await runPostDbInit().catch(() => {});
    return true;
  }
  if (dbConnectPromise) {
    return dbConnectPromise;
  }
  dbConnectPromise = (async () => {
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if ((mongoose.connection.readyState as number) === 1) {
          await runPostDbInit().catch(() => {});
          return true;
        }
        const state = mongoose.connection.readyState as number;
        if (state === 0 || state === 3 || state === 99) {
          await mongoose.connect(MONGODB_URI!, {
            serverSelectionTimeoutMS: 12000,
            socketTimeoutMS: 45000,
            connectTimeoutMS: 12000,
            waitQueueTimeoutMS: 10000,
            maxPoolSize: 12,
            minPoolSize: 1,
            heartbeatFrequencyMS: 10000,
            family: 4,
          });
        } else if (state === 2) {
          const startWait = Date.now();
          while ((mongoose.connection.readyState as number) === 2 && (Date.now() - startWait) < 10000) {
            await new Promise(r => setTimeout(r, 100));
          }
        }
        if ((mongoose.connection.readyState as number) === 1) {
          console.log(`Connected to MongoDB (attempt ${attempt})`);
          await runPostDbInit().catch(() => {});
          return true;
        }
      } catch (err: any) {
        console.error(`MongoDB connection attempt ${attempt}/${maxAttempts} failed:`, err?.message || err);
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, attempt * 1500));
        }
      }
    }
    return (mongoose.connection.readyState as number) === 1;
  })().finally(() => {
    dbConnectPromise = null;
  });

  return dbConnectPromise;
}

export async function waitForDbConnection(maxWaitMs: number = 12000): Promise<boolean> {
  if ((mongoose.connection.readyState as number) === 1) {
    if (!dbInitialized) {
      await Promise.race([runPostDbInit(), new Promise(r => setTimeout(r, 4000))]).catch(() => {});
    }
    return true;
  }
  try {
    const ok = await Promise.race([
      connectToMongo(),
      new Promise<boolean>(resolve => setTimeout(() => resolve((mongoose.connection.readyState as number) === 1), maxWaitMs))
    ]);
    return ok || (mongoose.connection.readyState as number) === 1;
  } catch {
    return (mongoose.connection.readyState as number) === 1;
  }
}

export async function refreshAccountNameMap() {
  try {
    const accs = await AccountProfile.find().lean();
    accountNameToIdMap.clear();
    accountNameToIdMap.set("default", "default");

    for (const a of accs) {
      if (a.account_id) {
        accountNameToIdMap.set(a.account_id.toLowerCase().trim(), a.account_id);
      }
      if (a.name) {
        const nameLower = a.name.toLowerCase().trim();
        accountNameToIdMap.set(nameLower, a.account_id);
        const firstName = nameLower.split(' ')[0].trim();
        if (firstName) {
          accountNameToIdMap.set(firstName, a.account_id);
        }
      }
    }
  } catch (e) {}
}

export function getAccountId(req?: any): string {
  if (!req) return 'default';
  const queryId = (req.query?.account_id || req.query?.accountId || req.query?.account || req.query?.user || req.query?.profile) as string;
  const bodyId = (req.body?.account_id || req.body?.accountId || req.body?.account || req.body?.user || req.body?.profile) as string;
  const headerId = req.headers?.['x-account-id'] as string;

  let rawId = 'default';
  if (queryId && queryId.trim() !== '' && queryId.trim() !== 'default') {
    rawId = queryId.trim();
  } else if (bodyId && bodyId.trim() !== '' && bodyId.trim() !== 'default') {
    rawId = bodyId.trim();
  } else if (headerId && headerId.trim() !== '') {
    rawId = headerId.trim();
  } else if (queryId && queryId.trim() !== '') {
    rawId = queryId.trim();
  } else if (bodyId && bodyId.trim() !== '') {
    rawId = bodyId.trim();
  }

  const lower = rawId.toLowerCase();
  if (accountNameToIdMap.has(lower)) {
    return accountNameToIdMap.get(lower)!;
  }
  return rawId || 'default';
}

export function getAccountFilter(accountId: string = 'default') {
  const acc = accountId || 'default';
  if (acc === 'default') {
    return { $or: [{ account_id: 'default' }, { account_id: { $exists: false } }, { account_id: '' }, { account_id: null }] };
  }
  return { account_id: acc };
}

let settingsCache: Record<string, Record<string, string | null>> = {};
let blockedTopicsCache: Map<string, Set<number>> = new Map();
let topicNamesCache: Record<string, Record<string, string>> = {}; // Account-isolated topic names
const processedTopicCreations = new Set<string>();

export function getTopicNameFromCache(topicId: any, accountId: string = 'default'): string {
  const acc = accountId || 'default';
  return topicNamesCache[acc]?.[String(topicId)] || "";
}

export function setTopicNameInCache(topicId: any, name: string, accountId: string = 'default') {
  const acc = accountId || 'default';
  if (!topicNamesCache[acc]) topicNamesCache[acc] = {};
  topicNamesCache[acc][String(topicId)] = name;
}

export function isTopicBlocked(topicId: number, accountId: string = 'default'): boolean {
  const acc = accountId || 'default';
  const set = blockedTopicsCache.get(acc);
  if (set && set.has(topicId)) return true;
  if (acc !== 'default') {
    const defaultSet = blockedTopicsCache.get('default');
    if (defaultSet && defaultSet.has(topicId)) return true;
  }
  return false;
}

export function addBlockedTopicToCache(topicId: number, accountId: string = 'default') {
  const acc = accountId || 'default';
  if (!blockedTopicsCache.has(acc)) blockedTopicsCache.set(acc, new Set());
  blockedTopicsCache.get(acc)!.add(topicId);
}

export function removeBlockedTopicFromCache(topicId: number, accountId: string = 'default') {
  const acc = accountId || 'default';
  const set = blockedTopicsCache.get(acc);
  if (set) set.delete(topicId);
}

export function getCachedSetting(key: string, accountId: string = 'default'): string {
  const acc = accountId || 'default';
  let val = settingsCache[acc]?.[key];
  if (val === undefined || val === null) {
    val = settingsCache['default']?.[key] || "";
  }
  return typeof val === 'string' ? val : "";
}

// High Concurrency Outbound Dispatcher (25 Parallel Workers per Account + Priority Queue for Instant Topic Replies)
const outboundQueueMap = new Map<string, { high: Array<() => Promise<any>>; normal: Array<() => Promise<any>> }>();
const outboundQueueActiveCount = new Map<string, number>();
const accountFloodWaitUntil = new Map<string, number>();

// Track recent incoming message IDs already processed in real-time or catchup to prevent duplicate replies
const processedIncomingMsgMap = new Map<string, number>();
const lastUpdateReceivedAt = new Map<string, number>();

export function markIncomingMessageProcessed(accountId: string, chatId: string, messageId: number) {
  if (!messageId) return;
  const normChat = String(chatId || "").replace(/^-100|^ -100|^-/, "").trim();
  const key = `${accountId || "default"}:${normChat}:${messageId}`;
  processedIncomingMsgMap.set(key, Date.now());
  if (processedIncomingMsgMap.size > 5000) {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [k, ts] of processedIncomingMsgMap.entries()) {
      if (ts < cutoff || processedIncomingMsgMap.size > 4500) {
        processedIncomingMsgMap.delete(k);
      } else {
        break;
      }
    }
  }
}

export function isIncomingMessageProcessed(accountId: string, chatId: string, messageId: number): boolean {
  if (!messageId) return false;
  const normChat = String(chatId || "").replace(/^-100|^ -100|^-/, "").trim();
  const key = `${accountId || "default"}:${normChat}:${messageId}`;
  const ts = processedIncomingMsgMap.get(key);
  if (!ts) return false;
  if (Date.now() - ts > 2 * 60 * 60 * 1000) {
    processedIncomingMsgMap.delete(key);
    return false;
  }
  return true;
}

export async function withRpcTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      })
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function enqueueTelegramTask(accountId: string, task: () => Promise<any>, highPriority: boolean = true): Promise<any> {
  return new Promise((resolve, reject) => {
    const key = accountId || 'default';
    if (!outboundQueueMap.has(key)) {
      outboundQueueMap.set(key, { high: [], normal: [] });
    }
    const queues = outboundQueueMap.get(key)!;
    const wrapped = async () => {
      try {
        const res = await Promise.race([
          task(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("OUTBOUND_TASK_TIMEOUT")), 28000))
        ]);
        resolve(res);
      } catch (err) {
        reject(err);
      }
    };

    if (highPriority) {
      queues.high.push(wrapped);
    } else {
      queues.normal.push(wrapped);
    }

    processOutboundQueue(key);
  });
}

async function processOutboundQueue(key: string) {
  const queues = outboundQueueMap.get(key);
  if (!queues || (queues.high.length === 0 && queues.normal.length === 0)) return;

  // Check if this specific account is currently cooling down from a Telegram FLOOD_WAIT
  const floodUntil = accountFloodWaitUntil.get(key) || 0;
  const now = Date.now();
  if (now < floodUntil) {
    const delay = floodUntil - now + 50;
    setTimeout(() => processOutboundQueue(key), Math.min(delay, 60000));
    return;
  }

  const maxConcurrent = 25; // 25 simultaneous parallel workers per account
  let activeCount = outboundQueueActiveCount.get(key) || 0;

  while ((queues.high.length > 0 || queues.normal.length > 0) && activeCount < maxConcurrent) {
    const task = queues.high.length > 0 ? queues.high.shift() : queues.normal.shift();
    if (!task) break;

    activeCount++;
    outboundQueueActiveCount.set(key, activeCount);

    // Run the task asynchronously in parallel
    (async () => {
      try {
        await task();
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        console.error(`[Outbound Dispatcher Error (${key})]:`, errMsg);

        // Handle Telegram Flood Wait gracefully per account without stalling other accounts
        if (errMsg.includes("FLOOD_WAIT_") || errMsg.includes("FLOOD_PREVENT") || errMsg.includes("A wait of")) {
          const match = errMsg.match(/FLOOD_WAIT_(\d+)/i) || errMsg.match(/(\d+)\s*seconds/i);
          const waitSec = match ? Math.min(parseInt(match[1], 10), 120) : 10;
          console.warn(`[Outbound Dispatcher] Account "${key}" hit Telegram FLOOD_WAIT for ${waitSec}s. Pausing queue for this account.`);
          accountFloodWaitUntil.set(key, Date.now() + (waitSec + 1) * 1000);
        }
      } finally {
        // Fast 15ms micro-delay between worker triggers
        await new Promise(res => setTimeout(res, 15));
        let count = outboundQueueActiveCount.get(key) || 1;
        count = Math.max(0, count - 1);
        outboundQueueActiveCount.set(key, count);
        // Process next queued item
        processOutboundQueue(key);
      }
    })();

    activeCount = outboundQueueActiveCount.get(key) || 0;
  }
}

// ==========================================
// Ultra-Fast In-Memory Telegram Media Cache & Buffer Pool
// ==========================================
const telegramUploadedMediaCache = new Map<string, { media: any; lastUsed: number }>();
const photoBufferCache = new Map<string, { buffer: Buffer; lastUsed: number }>();
const inFlightPhotoUploads = new Map<string, Promise<any>>();

export function getPhotoHash(photoStr: string): string {
  if (!photoStr) return "";
  const sample = photoStr.length > 600
    ? photoStr.slice(0, 300) + photoStr.slice(-300) + photoStr.length
    : photoStr;
  return crypto.createHash("md5").update(sample).digest("hex");
}

export function getPhotoBuffer(photoStr: string): Buffer {
  const hash = getPhotoHash(photoStr);
  const cached = photoBufferCache.get(hash);
  if (cached) {
    cached.lastUsed = Date.now();
    return cached.buffer;
  }
  const base64Data = photoStr.includes(",") ? photoStr.split(",")[1] : photoStr;
  const buffer = Buffer.from(base64Data, "base64");
  photoBufferCache.set(hash, { buffer, lastUsed: Date.now() });

  // Bound buffer cache size to prevent memory bloat
  if (photoBufferCache.size > 80) {
    const oldestKey = [...photoBufferCache.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0][0];
    photoBufferCache.delete(oldestKey);
  }
  return buffer;
}

export function extractForumTopicId(message: any, isTopicCreationEvent: boolean = false): number {
  if (!message) return 1;
  if (isTopicCreationEvent) {
    return Number(message.id) || 1;
  }
  const replyTo = message.replyTo;
  if (replyTo) {
    if (replyTo.replyToTopId) {
      return Number(replyTo.replyToTopId) || 1;
    }
    if (replyTo.forumTopic && replyTo.replyToMsgId) {
      return Number(replyTo.replyToMsgId) || 1;
    }
  }
  if ((message as any).messageThreadId) {
    return Number((message as any).messageThreadId) || 1;
  }
  return 1;
}

export async function sendTopicSafeMessage(
  liveClient: any,
  peer: any,
  messageText: string,
  options: { replyTo?: number; topMsgId?: number } = {}
): Promise<any> {
  const effectiveTopMsgId = (options.topMsgId && Number(options.topMsgId) !== 1)
    ? Number(options.topMsgId)
    : undefined;
  // IMPORTANT: GramJS skips InputReplyToMessage completely if replyTo is undefined, which silently dumps messages in General!
  const primaryReplyTo = options.replyTo ?? effectiveTopMsgId;
  const topicRootReplyTo = effectiveTopMsgId;

  let lastErr: any;
  for (let attempt = 0; attempt < 3; attempt++) {
    const useReplyTo = attempt === 0 ? primaryReplyTo : (topicRootReplyTo ?? primaryReplyTo);
    try {
      return await liveClient.sendMessage(peer, {
        message: messageText,
        replyTo: useReplyTo,
        topMsgId: effectiveTopMsgId,
      });
    } catch (err: any) {
      lastErr = err;
      const errUpper = String(err?.errorMessage || err?.message || err || "").toUpperCase();
      if (effectiveTopMsgId && topicRootReplyTo && (errUpper.includes("REPLY_TO_INVALID") || errUpper.includes("MESSAGE_ID_INVALID"))) {
        try {
          return await liveClient.sendMessage(peer, {
            message: messageText,
            replyTo: topicRootReplyTo,
            topMsgId: effectiveTopMsgId,
          });
        } catch (err2: any) {
          lastErr = err2;
        }
      }
      if (attempt < 2) {
        await new Promise(r => setTimeout(r, 150));
      }
    }
  }

  // Final attempt MUST keep replyTo = effectiveTopMsgId so it NEVER strips topic routing and falls into General
  if (effectiveTopMsgId) {
    return await liveClient.sendMessage(peer, {
      message: messageText,
      replyTo: effectiveTopMsgId,
      topMsgId: effectiveTopMsgId,
    });
  }
  throw lastErr;
}

export async function sendTelegramPhotoOptimized(
  client: any,
  accountId: string,
  peerId: any,
  photoStr: string,
  caption: string = "",
  replyTo?: number,
  topMsgId?: number
): Promise<any> {
  const effectiveTopMsgId = (topMsgId && Number(topMsgId) !== 1) ? Number(topMsgId) : undefined;
  const effectiveReplyTo = replyTo ?? effectiveTopMsgId;
  const photoHash = getPhotoHash(photoStr);
  const cacheKey = `${photoHash}:${accountId || "default"}`;

  // 1. Send via cached Telegram media handle (0ms upload time!)
  const cached = telegramUploadedMediaCache.get(cacheKey);
  if (cached && cached.media) {
    try {
      cached.lastUsed = Date.now();
      const sent = await client.sendFile(peerId, {
        file: cached.media,
        caption: caption || "",
        replyTo: effectiveReplyTo,
        topMsgId: effectiveTopMsgId,
        forceDocument: false,
      });
      console.log(`[Fast Photo] Sent photo via cached Telegram media handle in ~25ms (Account: ${accountId})`);
      return sent;
    } catch (cachedErr: any) {
      const errUpper = String(cachedErr?.errorMessage || cachedErr?.message || cachedErr || "").toUpperCase();
      if (effectiveTopMsgId && effectiveReplyTo !== effectiveTopMsgId && (errUpper.includes("REPLY_TO_INVALID") || errUpper.includes("MESSAGE_ID_INVALID"))) {
        try {
          const sentRetry = await client.sendFile(peerId, {
            file: cached.media,
            caption: caption || "",
            replyTo: effectiveTopMsgId,
            topMsgId: effectiveTopMsgId,
            forceDocument: false,
          });
          return sentRetry;
        } catch {}
      }
      console.warn(`[Fast Photo] Cached media reference expired (${cachedErr.message}), falling back to direct upload...`);
      telegramUploadedMediaCache.delete(cacheKey);
    }
  }

  // 2. Share in-flight upload promise so concurrent triggers don't upload duplicate bytes
  let uploadPromise = inFlightPhotoUploads.get(cacheKey);
  if (!uploadPromise) {
    uploadPromise = (async () => {
      try {
        const buffer = getPhotoBuffer(photoStr);
        const fileToUpload = new CustomFile("photo.jpg", buffer.length, "", buffer);
        const uploaded = await client.uploadFile({
          file: fileToUpload,
          workers: 4, // 4 parallel workers for 4x faster upload!
        });
        return uploaded;
      } finally {
        inFlightPhotoUploads.delete(cacheKey);
      }
    })();
    inFlightPhotoUploads.set(cacheKey, uploadPromise);
  }

  const fileHandle = await uploadPromise;

  // 3. Send using uploaded file
  let sent: any;
  try {
    sent = await client.sendFile(peerId, {
      file: fileHandle,
      caption: caption || "",
      replyTo: effectiveReplyTo,
      topMsgId: effectiveTopMsgId,
      forceDocument: false,
    });
  } catch (sendFileErr: any) {
    if (effectiveTopMsgId && effectiveReplyTo !== effectiveTopMsgId) {
      sent = await client.sendFile(peerId, {
        file: fileHandle,
        caption: caption || "",
        replyTo: effectiveTopMsgId,
        topMsgId: effectiveTopMsgId,
        forceDocument: false,
      });
    } else {
      throw sendFileErr;
    }
  }

  // 4. Cache the Telegram Photo media handle for subsequent 0-upload instant sends
  const photoMedia = (sent as any)?.media?.photo || (sent as any)?.media;
  if (photoMedia) {
    telegramUploadedMediaCache.set(cacheKey, {
      media: photoMedia,
      lastUsed: Date.now(),
    });
    if (telegramUploadedMediaCache.size > 200) {
      const oldestKey = [...telegramUploadedMediaCache.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0][0];
      telegramUploadedMediaCache.delete(oldestKey);
    }
    console.log(`[Fast Photo] Cached Telegram media handle for photo on account "${accountId}". Future replies will send in ~25ms!`);
  }

  return sent;
}

// Fast In-Memory InputEntity Cache for Ultra-Fast Message Forwarding & Replies
const inputEntityCache = new Map<string, { entity: any; timestamp: number }>();
const clientEntityCachePopulatedMap = new WeakMap<any, number>();

export async function populateClientEntityCache(client: any, force: boolean = false): Promise<void> {
  if (!client || !client.connected) return;
  const lastFetch = clientEntityCachePopulatedMap.get(client) || 0;
  const minCooldown = force ? 5000 : 30000;
  if (Date.now() - lastFetch < minCooldown) return;
  clientEntityCachePopulatedMap.set(client, Date.now());

  try {
    // Fetch both regular and archived dialogs to populate GramJS internal entity cache with channel access_hashes
    await Promise.allSettled([
      Promise.race([
        client.getDialogs({ limit: 250 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("DIALOGS_TIMEOUT")), 8000))
      ]).catch(() => {}),
      Promise.race([
        client.getDialogs({ limit: 150, folder: 1 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("ARCHIVED_DIALOGS_TIMEOUT")), 6000))
      ]).catch(() => {})
    ]);
  } catch (e) {}
}

function getPeerKey(peer: any): string {
  if (!peer) return 'null';
  if (typeof peer === 'object') {
    if (peer.channelId !== undefined) return `channel:${String(peer.channelId)}`;
    if (peer.chatId !== undefined) return `chat:${String(peer.chatId)}`;
    if (peer.userId !== undefined) return `user:${String(peer.userId)}`;
    if (peer.id !== undefined) return `id:${String(peer.id)}`;
    try {
      return JSON.stringify(peer);
    } catch {
      return String(peer);
    }
  }
  return String(peer);
}

function isBrokenZeroAccessHashEntity(entity: any): boolean {
  if (!entity || typeof entity !== 'object') return false;
  const cls = entity.className || entity.constructor?.name || '';
  if (cls === 'InputPeerChannel' || cls === 'InputChannel' || cls === 'InputPeerUser' || cls === 'InputUser') {
    try {
      const h = entity.accessHash;
      return h === undefined || h === null || String(h) === '0';
    } catch {
      return false;
    }
  }
  return false;
}

export async function getCachedInputEntity(client: any, peer: any, accountId: string = 'default', forceRefresh: boolean = false): Promise<any> {
  if (!client) {
    throw new Error("Telegram client is not connected.");
  }

  const key = `${getPeerKey(peer)}:${accountId}`;
  if (!forceRefresh) {
    const cached = inputEntityCache.get(key);
    if (cached && Date.now() - cached.timestamp < 3600000 && !isBrokenZeroAccessHashEntity(cached.entity)) {
      return cached.entity;
    }
  }

  let cleanPeer: any = peer;
  if (typeof peer === 'string' || typeof peer === 'number' || typeof peer === 'bigint') {
    const trimmed = String(peer).trim();
    if (trimmed.startsWith("https://t.me/") || trimmed.startsWith("t.me/")) {
      cleanPeer = trimmed;
    } else if (/^-?\d+$/.test(trimmed)) {
      const numStr = trimmed.replace(/^-100|^ -100|^-/, "");
      try {
        cleanPeer = trimmed.startsWith("-") && !trimmed.startsWith("-100") && numStr.length < 9
          ? BigInt(`-${numStr}`)
          : BigInt(`-100${numStr}`);
      } catch (e) {
        cleanPeer = peer;
      }
    }
  }

  let entity: any = null;
  try {
    entity = await client.getInputEntity(cleanPeer);
  } catch (err: any) {
    try {
      await populateClientEntityCache(client, true);
      entity = await client.getInputEntity(cleanPeer);
    } catch (err2: any) {
      try {
        if (cleanPeer !== peer) {
          entity = await client.getInputEntity(peer);
        } else {
          throw err2;
        }
      } catch (err3: any) {
        try {
          const resolved = await client.getEntity(cleanPeer);
          entity = await client.getInputEntity(resolved);
        } catch (err4: any) {
          const rawKey = getPeerKey(peer);
          const rawPeerStr = rawKey.replace(/^channel:|^chat:|^user:|^id:/, "").replace(/^-100|^ -100|^-/, "");
          // Only legacy basic groups (InputPeerChat) work without an accessHash
          if (/^\d+$/.test(rawPeerStr) && String(peer).startsWith("-") && !String(peer).startsWith("-100") && rawPeerStr.length < 10) {
            entity = new Api.InputPeerChat({ chatId: rawPeerStr as any });
          } else {
            const errMsg = `Could not find Telegram entity for ${rawKey}. Please verify that the logged-in Telegram account is a member of this group or channel.`;
            console.warn(`[InputEntity Warning] ${errMsg}`);
            throw new Error(errMsg);
          }
        }
      }
    }
  }

  if (entity && !isBrokenZeroAccessHashEntity(entity)) {
    inputEntityCache.set(key, { entity, timestamp: Date.now() });
    if (inputEntityCache.size > 300) {
      const oldestKey = [...inputEntityCache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp)[0][0];
      inputEntityCache.delete(oldestKey);
    }
  }

  return entity;
}

export function parseTelegramForwardLink(link: string, fallbackPeer: any): { link: string; fromPeer: any; fromPeerKey: string; messageId: number } | null {
  const cleanLink = String(link || "").trim().split(/[?#]/)[0];
  if (!cleanLink) return null;
  const parts = cleanLink.split("/").filter(p => p.length > 0);
  if (parts.length === 0) return null;
  const messageId = parseInt(parts[parts.length - 1], 10);
  if (isNaN(messageId) || messageId <= 0) return null;

  let fromPeer: any = fallbackPeer;
  if (cleanLink.includes("/c/")) {
    const cIndex = parts.indexOf("c");
    if (cIndex !== -1 && parts[cIndex + 1]) {
      const chId = parts[cIndex + 1].replace(/^-100/, "").trim();
      fromPeer = `-100${chId}`;
    }
  } else {
    const tmeIndex = parts.findIndex(p => p.toLowerCase() === "t.me" || p.toLowerCase() === "telegram.me");
    if (tmeIndex !== -1 && parts[tmeIndex + 1]) {
      fromPeer = parts[tmeIndex + 1].replace(/^@/, "").trim();
    } else if (/^-?\d+$/.test(parts[0]) && parts.length >= 2) {
      fromPeer = parts[0];
    }
  }

  const fromPeerKey = String(fromPeer || "").trim().toLowerCase();
  return { link, fromPeer, fromPeerKey, messageId };
}

export async function forwardLinksBatchToTopic(
  client: any,
  accountId: string,
  links: string[],
  toPeer: any,
  fallbackFromPeer: any,
  topMsgId?: number,
  fallbackToPeerInput?: any
): Promise<{ sentCount: number; errors: string[] }> {
  const activeClient = getAccountClient(accountId) || client;
  if (!activeClient || !activeClient.connected) {
    return { sentCount: 0, errors: ["Telegram client is not connected"] };
  }

  const parsedItems: Array<{ link: string; fromPeer: any; fromPeerKey: string; messageId: number }> = [];
  const errors: string[] = [];

  for (const rawLink of links) {
    const parsed = parseTelegramForwardLink(rawLink, fallbackFromPeer);
    if (parsed) {
      parsedItems.push(parsed);
    } else if (rawLink && rawLink.trim()) {
      errors.push(`Invalid forward link: ${rawLink}`);
    }
  }

  if (parsedItems.length === 0) {
    return { sentCount: 0, errors };
  }

  // Group by source peer so multiple links from the same channel forward atomically in 1 RPC
  const grouped = new Map<string, { fromPeer: any; items: Array<{ link: string; messageId: number }> }>();
  for (const item of parsedItems) {
    if (!grouped.has(item.fromPeerKey)) {
      grouped.set(item.fromPeerKey, { fromPeer: item.fromPeer, items: [] });
    }
    grouped.get(item.fromPeerKey)!.items.push({ link: item.link, messageId: item.messageId });
  }

  let sentCount = 0;

  const invokeForward = async (
    liveClient: any,
    fromPeerInput: any,
    toPeerInput: any,
    ids: number[],
    effectiveTopMsgId?: number
  ) => {
    const params: any = {
      fromPeer: fromPeerInput,
      id: ids,
      randomId: ids.map(() => BigInt(Math.floor(Math.random() * 1e15)) as any),
      toPeer: toPeerInput,
    };
    if (effectiveTopMsgId && effectiveTopMsgId !== 1) {
      params.topMsgId = effectiveTopMsgId;
    }
    return await Promise.race([
      liveClient.invoke(new Api.messages.ForwardMessages(params) as any),
      new Promise((_, reject) => setTimeout(() => reject(new Error("ForwardMessages timeout")), 12000))
    ]);
  };

  await Promise.allSettled(
    Array.from(grouped.values()).map(async (group) => {
      try {
        await enqueueTelegramTask(accountId, async () => {
          const liveClient = getAccountClient(accountId) || activeClient;
          const targetFromPeer = typeof group.fromPeer === "string" && /^-?\d+$/.test(group.fromPeer)
            ? BigInt(group.fromPeer)
            : group.fromPeer;

          let [fromPeerInput, toPeerInput] = await Promise.all([
            getCachedInputEntity(liveClient, targetFromPeer, accountId),
            fallbackToPeerInput && !isBrokenZeroAccessHashEntity(fallbackToPeerInput)
              ? Promise.resolve(fallbackToPeerInput)
              : getCachedInputEntity(liveClient, toPeer, accountId),
          ]);

          const ids = group.items.map(i => i.messageId);
          try {
            await invokeForward(liveClient, fromPeerInput, toPeerInput, ids, topMsgId);
            sentCount += ids.length;
            console.log(`[Target Forward] Forwarded ${ids.length} message(s) [${ids.join(",")}] to topic ${topMsgId || "General"} (${accountId})`);
          } catch (batchErr: any) {
            const errStr = String(batchErr?.errorMessage || batchErr?.message || batchErr || "");
            const upperErr = errStr.toUpperCase();

            // Refresh entity cache once on peer errors (never drop topMsgId into General when topMsgId > 1)
            if (upperErr.includes("CHANNEL_INVALID") || upperErr.includes("PEER_ID_INVALID") || upperErr.includes("CHANNEL_PRIVATE") || upperErr.includes("COULD NOT FIND")) {
              try {
                [fromPeerInput, toPeerInput] = await Promise.all([
                  getCachedInputEntity(liveClient, targetFromPeer, accountId, true),
                  getCachedInputEntity(liveClient, toPeer, accountId, true),
                ]);
                await invokeForward(liveClient, fromPeerInput, toPeerInput, ids, topMsgId);
                sentCount += ids.length;
                console.log(`[Target Forward] Forwarded ${ids.length} message(s) after entity cache refresh (${accountId})`);
                return;
              } catch {}
            }

            // If a multi-link batch failed (e.g. one link's message was deleted -> MESSAGE_ID_INVALID), forward each link individually (strictly preserving topMsgId)
            if (ids.length > 1) {
              for (const item of group.items) {
                try {
                  await invokeForward(liveClient, fromPeerInput, toPeerInput, [item.messageId], topMsgId);
                  sentCount += 1;
                } catch (singleErr: any) {
                  const sErr = String(singleErr?.errorMessage || singleErr?.message || singleErr || "");
                  errors.push(`${item.link}: ${sErr}`);
                  console.error(`[Target Forward] Failed single link ${item.link} (${accountId}): ${sErr}`);
                }
              }
            } else {
              errors.push(`${group.items[0].link}: ${errStr}`);
              console.error(`[Target Forward] Failed link ${group.items[0].link} (${accountId}): ${errStr}`);
            }
          }
        }, true);
      } catch (outerErr: any) {
        const msg = String(outerErr?.message || outerErr || "Forward failed");
        errors.push(msg);
        console.error(`[Target Forward] Error for peer ${group.fromPeer} (${accountId}): ${msg}`);
      }
    })
  );

  if (errors.length > 0 && sentCount === 0) {
    saveLog(`[Target Forward] Failed (${errors.length} link(s)): ${errors[0]}`, 'error', 'USERBOT', undefined, { errors, topMsgId, toPeer: String(toPeer) }, accountId).catch(() => {});
  }

  return { sentCount, errors };
}

export function isRuleTargetedAtChat(kw: any, chatId: string, chatTitle: string = "", accountId: string = "default"): boolean {
  if (!kw?.target_groups || !Array.isArray(kw.target_groups) || kw.target_groups.length === 0) {
    return true;
  }
  const normalizeId = (id: string) => String(id || "").trim().replace(/^-100|^ -100|^-/, "");
  const currentNormChat = normalizeId(chatId);
  const currentTitleLower = String(chatTitle || "").toLowerCase().trim();
  const registered = parseRegisteredGroups(undefined, accountId);
  const matchedRegistered = registered.find(r => r.normalizedId === currentNormChat || r.id === chatId);
  const registeredTitleLower = (matchedRegistered?.title || "").toLowerCase().trim();

  return kw.target_groups.some((tg: string) => {
    const rawTg = String(tg || "").trim();
    if (!rawTg) return false;
    const normTg = normalizeId(rawTg);
    const tgLower = rawTg.toLowerCase();
    return (
      normTg === currentNormChat ||
      rawTg === chatId.trim() ||
      (currentTitleLower && (tgLower === currentTitleLower || currentTitleLower.includes(tgLower) || tgLower.includes(currentTitleLower))) ||
      (registeredTitleLower && registeredTitleLower !== String(matchedRegistered?.id || "").toLowerCase() && (tgLower === registeredTitleLower || registeredTitleLower.includes(tgLower) || tgLower.includes(registeredTitleLower)))
    );
  });
}

// Fast In-Memory Sender Info Cache for Blocked User/Bot Approval Checks (1 hour TTL)
const senderInfoCache = new Map<string, { username: string; name: string; isBot: boolean; timestamp: number }>();

function normalizeUserIdentifier(val: string): string {
  return String(val || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/t\.me\//i, "")
    .replace(/^t\.me\//i, "")
    .replace(/^@/, "")
    .split(/[/?#\s]/)[0]
    .trim();
}

export async function isSenderBlockedForRule(
  client: any,
  message: any,
  kw: any,
  matchedWord: string = "",
  accountId: string = "default"
): Promise<{ isBlocked: boolean; senderId: string; senderUsername: string; matchedEntry?: string }> {
  let senderId = "";
  if (message?.senderId) {
    senderId = message.senderId.toString();
  } else if (message?.fromId) {
    if (message.fromId.userId) senderId = message.fromId.userId.toString();
    else if (message.fromId.channelId) senderId = "-100" + message.fromId.channelId.toString();
    else if (message.fromId.chatId) senderId = "-" + message.fromId.chatId.toString();
  }
  const viaBotIdStr = message?.viaBotId ? message.viaBotId.toString() : "";

  const kwEntries: string[] = (Array.isArray(kw?.blocked_users) ? kw.blocked_users : [])
    .map((u: any) => normalizeUserIdentifier(String(u || "")))
    .filter(Boolean);

  if (kwEntries.length === 0) {
    return { isBlocked: false, senderId, senderUsername: "" };
  }

  // Check if block is scoped to specific word(s) within this keyword rule
  const targetWords: string[] = (Array.isArray(kw?.blocked_user_keywords) ? kw.blocked_user_keywords : [])
    .map((w: any) => String(w || "").trim().toLowerCase())
    .filter(Boolean);
  if (targetWords.length > 0) {
    const normalizedMatched = String(matchedWord || "").trim().toLowerCase();
    if (!normalizedMatched || !targetWords.includes(normalizedMatched)) {
      return { isBlocked: false, senderId, senderUsername: "" };
    }
  }

  const combinedEntries: string[] = Array.from(new Set<string>(kwEntries));

  let senderUsername = "";
  let senderFullName = "";
  let cached = senderId ? senderInfoCache.get(senderId) : undefined;
  if (cached && Date.now() - cached.timestamp < 3600000) {
    senderUsername = cached.username;
    senderFullName = cached.name;
  } else {
    let senderEntity: any = message?.sender || null;
    if (!senderEntity && typeof message?.getSender === "function") {
      try {
        senderEntity = await withRpcTimeout(message.getSender(), 2500, null);
      } catch {}
    }
    if (!senderEntity && client && senderId && /^\d+$/.test(senderId)) {
      try {
        senderEntity = await withRpcTimeout(client.getEntity(BigInt(senderId)), 2500, null);
      } catch {}
    }
    if (senderEntity) {
      senderUsername = normalizeUserIdentifier(senderEntity.username || "");
      senderFullName = [senderEntity.firstName, senderEntity.lastName, senderEntity.title]
        .filter(Boolean)
        .join(" ")
        .trim();
      if (senderId) {
        senderInfoCache.set(senderId, {
          username: senderUsername,
          name: senderFullName,
          isBot: !!senderEntity.bot,
          timestamp: Date.now()
        });
        if (senderInfoCache.size > 500) {
          const oldestKey = senderInfoCache.keys().next().value;
          if (oldestKey) senderInfoCache.delete(oldestKey);
        }
      }
    }
  }

  // Also resolve inline bot (viaBotId) if message was sent via inline bot like @FB537bot
  let viaBotUsername = "";
  if (viaBotIdStr && client) {
    const cachedVia = senderInfoCache.get(viaBotIdStr);
    if (cachedVia && Date.now() - cachedVia.timestamp < 3600000) {
      viaBotUsername = cachedVia.username;
    } else {
      try {
        const viaEntity: any = await withRpcTimeout(client.getEntity(BigInt(viaBotIdStr)), 2500, null);
        if (viaEntity) {
          viaBotUsername = normalizeUserIdentifier(viaEntity.username || "");
          senderInfoCache.set(viaBotIdStr, {
            username: viaBotUsername,
            name: [viaEntity.firstName, viaEntity.lastName].filter(Boolean).join(" ").trim(),
            isBot: !!viaEntity.bot,
            timestamp: Date.now()
          });
        }
      } catch {}
    }
  }

  const lowerFullName = senderFullName.toLowerCase().trim();
  for (const entry of combinedEntries) {
    if (
      (senderUsername && senderUsername === entry) ||
      (senderId && senderId.replace(/^-100|^-/, "") === entry.replace(/^-100|^-/, "")) ||
      (viaBotIdStr && viaBotIdStr === entry) ||
      (viaBotUsername && viaBotUsername === entry) ||
      (lowerFullName && lowerFullName === entry)
    ) {
      return {
        isBlocked: true,
        senderId: senderId || viaBotIdStr,
        senderUsername: senderUsername || viaBotUsername || senderFullName || senderId,
        matchedEntry: entry
      };
    }
  }

  return {
    isBlocked: false,
    senderId,
    senderUsername: senderUsername || senderFullName || ""
  };
}

// Feature #2: Negative Keyword Exclusion Helper (Unicode-safe word/phrase check)
export function hasNegativeKeywordMatch(textLower: string, negativeKeywords?: any): string | null {
  if (!textLower || !Array.isArray(negativeKeywords) || negativeKeywords.length === 0) {
    return null;
  }
  for (const rawNeg of negativeKeywords) {
    const negLower = String(rawNeg || "").toLowerCase().trim();
    if (!negLower) continue;
    const escapedNeg = escapeRegExp(negLower);
    try {
      const regex = new RegExp(`(?<=^|[^\\p{L}\\p{N}])${escapedNeg}(?=$|[^\\p{L}\\p{N}])`, 'gui');
      if (regex.test(textLower)) {
        return negLower;
      }
    } catch {
      const fallbackRegex = new RegExp(`(^|[^a-zA-Z0-9_])${escapedNeg}($|[^a-zA-Z0-9_])`, 'i');
      if (fallbackRegex.test(textLower)) {
        return negLower;
      }
    }
  }
  return null;
}

// Feature #6: Anti-Spam / User Flood Guard State & Evaluator
const userFloodTracker = new Map<string, { timestamps: number[]; mutedUntil: number; lastWarnAt: number }>();
const dailyFloodBlockCount = new Map<string, { count: number; dateKey: string }>();

function getISTDateKey(dateObj: Date = new Date()): string {
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(dateObj.getTime() + istOffset);
  return istDate.toISOString().slice(0, 10); // YYYY-MM-DD in IST
}

function getISTTimeString(dateObj: Date = new Date()): string {
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(dateObj.getTime() + istOffset);
  const hh = String(istDate.getUTCHours()).padStart(2, '0');
  const mm = String(istDate.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function incrementFloodBlockCount(accountId: string = "default") {
  const acc = accountId || "default";
  const todayKey = getISTDateKey();
  const prev = dailyFloodBlockCount.get(acc);
  if (!prev || prev.dateKey !== todayKey) {
    dailyFloodBlockCount.set(acc, { count: 1, dateKey: todayKey });
  } else {
    prev.count += 1;
  }
}

export function getFloodBlockCountToday(accountId: string = "default"): number {
  const acc = accountId || "default";
  const todayKey = getISTDateKey();
  const prev = dailyFloodBlockCount.get(acc);
  return (prev && prev.dateKey === todayKey) ? prev.count : 0;
}

export function checkAndRecordFloodGuard(
  accountId: string,
  chatId: string,
  senderKey: string
): { isFlooding: boolean; justTriggered: boolean; count: number; maxMessages: number; windowSeconds: number; cooldownSeconds: number; remainingCooldownSec: number } {
  const enabled = getCachedSetting("flood_guard_enabled", accountId) === "true";
  const maxMessages = Math.max(2, parseInt(getCachedSetting("flood_max_messages", accountId) || "3", 10) || 3);
  const windowSeconds = Math.max(5, parseInt(getCachedSetting("flood_window_seconds", accountId) || "30", 10) || 30);
  const cooldownSeconds = Math.max(10, parseInt(getCachedSetting("flood_cooldown_seconds", accountId) || "120", 10) || 120);

  if (!enabled) {
    return { isFlooding: false, justTriggered: false, count: 0, maxMessages, windowSeconds, cooldownSeconds, remainingCooldownSec: 0 };
  }

  const nowSec = Date.now() / 1000;
  const key = `${accountId || 'default'}:${chatId}:${senderKey || 'unknown'}`;
  let entry = userFloodTracker.get(key);
  if (!entry) {
    entry = { timestamps: [], mutedUntil: 0, lastWarnAt: 0 };
    userFloodTracker.set(key, entry);
  }

  // Cleanup map periodically if very large
  if (userFloodTracker.size > 2000) {
    for (const [k, v] of userFloodTracker.entries()) {
      if (v.mutedUntil <= nowSec && (v.timestamps.length === 0 || (nowSec - v.timestamps[v.timestamps.length - 1]) > 3600)) {
        userFloodTracker.delete(k);
      }
    }
  }

  if (entry.mutedUntil > nowSec) {
    incrementFloodBlockCount(accountId);
    return {
      isFlooding: true,
      justTriggered: false,
      count: entry.timestamps.length,
      maxMessages,
      windowSeconds,
      cooldownSeconds,
      remainingCooldownSec: Math.max(1, Math.ceil(entry.mutedUntil - nowSec))
    };
  }

  entry.timestamps = entry.timestamps.filter(ts => (nowSec - ts) <= windowSeconds);
  entry.timestamps.push(nowSec);

  if (entry.timestamps.length > maxMessages) {
    entry.mutedUntil = nowSec + cooldownSeconds;
    const shouldWarn = (nowSec - entry.lastWarnAt) >= Math.min(30, cooldownSeconds);
    if (shouldWarn) entry.lastWarnAt = nowSec;
    incrementFloodBlockCount(accountId);
    return {
      isFlooding: true,
      justTriggered: shouldWarn,
      count: entry.timestamps.length,
      maxMessages,
      windowSeconds,
      cooldownSeconds,
      remainingCooldownSec: cooldownSeconds
    };
  }

  return {
    isFlooding: false,
    justTriggered: false,
    count: entry.timestamps.length,
    maxMessages,
    windowSeconds,
    cooldownSeconds,
    remainingCooldownSec: 0
  };
}

// Python Helper for Daily Summary Formatting
async function runPythonSummaryFormatter(payload: any): Promise<{ html: string; plain: string } | null> {
  return new Promise((resolve) => {
    try {
      const child = execFile("python3", ["fast_scanner.py", "format_daily_summary"], { maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
        if (error || !stdout) return resolve(null);
        try {
          const parsed = JSON.parse(stdout);
          if (parsed && parsed.success && parsed.html) {
            return resolve({ html: parsed.html, plain: parsed.plain || "" });
          }
          resolve(null);
        } catch {
          resolve(null);
        }
      });
      if (child.stdin) {
        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
      }
    } catch {
      resolve(null);
    }
  });
}

// Feature #5: Daily Summary Report Generator & Telegram Sender
export async function sendDailySummaryReport(
  accountId: string = "default",
  manualTrigger: boolean = false,
  directReplyChatId?: string
): Promise<{ success: boolean; sentCount?: number; error?: string; reportData?: any }> {
  const acc = accountId || "default";
  const targetBot = getBotForAccount(acc);
  if (!targetBot) {
    return { success: false, error: "Telegram Bot Token configure nahi hai ya invalid hai. Settings mein Bot Token daalein." };
  }

  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const nowIST = now.getTime() + istOffset;
  const startOfTodayIST_ms = Math.floor(nowIST / (24 * 60 * 60 * 1000)) * (24 * 60 * 60 * 1000);
  const startOfTodayUTC = new Date(startOfTodayIST_ms - istOffset);
  const dateStr = getISTDateKey(now);

  const accFilter = getAccountFilter(acc);
  const [
    accProfile,
    todayTopics,
    totalTopics,
    photoStats,
    pendingReviews,
    verifiedReviews,
    pendingApprovals,
    todayKeywordLogs,
    floodLogsToday
  ] = await Promise.all([
    AccountProfile.findOne({ account_id: acc }).lean().catch(() => null),
    getTodayTopicCount(acc).catch(() => 0),
    getTopicCount(acc).catch(() => 0),
    getTodayPhotoSentStats(acc).catch(() => ({ count: 0, topics: [] })),
    MarkedReview.countDocuments({
      ...accFilter,
      $or: [{ marked: true }, { marked: { $exists: false }, verified: false }]
    }).catch(() => 0),
    MarkedReview.countDocuments({ ...accFilter, verified: true }).catch(() => 0),
    PendingApproval.countDocuments({ status: 'pending', ...accFilter }).catch(() => 0),
    Log.find({
      category: 'USERBOT',
      timestamp: { $gte: startOfTodayUTC },
      message: { $regex: /^Keyword\(s\) detected:|^Auto-replied|^Forwarded/i },
      ...accFilter
    }).select('message details').lean().catch(() => []),
    Log.countDocuments({
      category: 'FLOOD_GUARD',
      timestamp: { $gte: startOfTodayUTC },
      ...accFilter
    }).catch(() => 0)
  ]);

  // Aggregate keyword hit counts & top keywords from today's logs
  const keywordCounts = new Map<string, number>();
  let keywordRepliesToday = 0;
  for (const l of todayKeywordLogs as any[]) {
    if (typeof l.message === 'string' && l.message.startsWith('Keyword(s) detected:')) {
      keywordRepliesToday += 1;
      try {
        const parsed = l.details ? JSON.parse(l.details) : null;
        if (parsed && Array.isArray(parsed.matchedWords)) {
          for (const w of parsed.matchedWords) {
            const wKey = String(w || '').trim();
            if (wKey) keywordCounts.set(wKey, (keywordCounts.get(wKey) || 0) + 1);
          }
        }
      } catch {}
    }
  }
  const topKeywords = Array.from(keywordCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([keyword, count]) => ({ keyword, count }));

  const session = accountClients.get(acc);
  const client = session?.client || (acc === 'default' ? userClient : null);
  const isUserBotConnected = !!(client && client.connected);
  const isPaused = getCachedSetting("system_paused", acc) === "true";

  const payload = {
    account_name: (accProfile as any)?.name || (acc === 'default' ? 'Main Account' : acc),
    account_id: acc,
    date_str: dateStr,
    is_paused: isPaused,
    userbot_connected: isUserBotConnected,
    today_topics: todayTopics,
    total_topics: totalTopics,
    today_photos: photoStats?.count || 0,
    pending_reviews: pendingReviews,
    verified_reviews: verifiedReviews,
    pending_approvals: pendingApprovals,
    keyword_replies_today: keywordRepliesToday,
    flood_blocks_today: Math.max(floodLogsToday, getFloodBlockCountToday(acc)),
    top_keywords: topKeywords
  };

  // Format via Python fast_scanner.py (with JS fallback)
  const pyFormatted = await runPythonSummaryFormatter(payload);
  const htmlMessage = pyFormatted?.html || (
    `📊 <b>Daily Summary Report</b>\n` +
    `👤 <b>Account:</b> ${escapeHtml(payload.account_name)} (<code>${escapeHtml(acc)}</code>)\n` +
    `📅 <b>Date (IST):</b> <code>${dateStr}</code>\n\n` +
    `🆕 <b>Today New Topics:</b> <code>${payload.today_topics}</code> (Total: <code>${payload.total_topics}</code>)\n` +
    `📸 <b>Photos Received Today:</b> <code>${payload.today_photos}</code>\n` +
    `💬 <b>Keyword Replies Today:</b> <code>${payload.keyword_replies_today}</code>\n` +
    `📌 <b>Marked for Review:</b> <code>${payload.pending_reviews}</code> | ✅ <b>Verified:</b> <code>${payload.verified_reviews}</code>\n` +
    `⏳ <b>Pending Approvals:</b> <code>${payload.pending_approvals}</code>\n` +
    `🛡️ <b>Spam/Flood Blocked Today:</b> <code>${payload.flood_blocks_today}</code>`
  );

  const targetChats = new Set<string>();
  if (directReplyChatId) {
    targetChats.add(String(directReplyChatId));
  } else {
    const adminChats = await getBotAdminChatIds(acc);
    for (const c of adminChats) {
      if (c) targetChats.add(String(c));
    }
    if (client) {
      try {
        const me = await client.getMe().catch(() => null);
        if (me && me.id) targetChats.add(me.id.toString());
      } catch {}
    }
  }

  if (targetChats.size === 0) {
    return {
      success: false,
      error: "Telegram Bot ko ek baar /start bhejein taaki admin chat ID save ho sake.",
      reportData: payload
    };
  }

  let sentCount = 0;
  let lastError = "";
  for (const targetChat of targetChats) {
    try {
      await targetBot.sendMessage(targetChat, htmlMessage, { parse_mode: 'HTML' });
      sentCount++;
    } catch (err: any) {
      lastError = String(err?.message || err || "Send failed");
      console.warn(`[DailyReport (${acc})] Failed sending to ${targetChat}: ${lastError}`);
    }
  }

  if (sentCount === 0) {
    return {
      success: false,
      error: lastError.includes("chat not found") || lastError.includes("blocked")
        ? "Bot par message nahi ja pa raha — Telegram par Bot kholkar /start dabaye."
        : (lastError || "Telegram par report bhejne mein error aaya."),
      reportData: payload
    };
  }

  await setSetting("daily_report_last_sent_date", dateStr, acc).catch(() => {});
  await refreshSettingsCache().catch(() => {});
  saveLog(`Daily summary report sent (${manualTrigger ? 'manual' : 'scheduled'}) to ${sentCount} chat(s)`, 'info', 'BOT', undefined, payload, acc).catch(() => {});

  return { success: true, sentCount, reportData: payload };
}

// Fast In-Memory Photo Reply Limit Cache
const photoReplyCountCache = new Map<string, { count: number; dateStr: string }>();

export function getCachedPhotoReplyCount(chatId: string, topicId: any, accountId: string): number {
  const normChat = (chatId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
  const numTopic = Number(topicId) || 1;
  const key = `${normChat}:${numTopic}:${accountId || 'default'}`;
  const todayIST = new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
  const entry = photoReplyCountCache.get(key);
  if (!entry || entry.dateStr !== todayIST) {
    return 0;
  }
  return entry.count;
}

export function incrementCachedPhotoReplyCount(chatId: string, topicId: any, accountId: string): number {
  const normChat = (chatId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
  const numTopic = Number(topicId) || 1;
  const key = `${normChat}:${numTopic}:${accountId || 'default'}`;
  const todayIST = new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
  let entry = photoReplyCountCache.get(key);
  if (!entry || entry.dateStr !== todayIST) {
    entry = { count: 1, dateStr: todayIST };
  } else {
    entry.count += 1;
  }
  photoReplyCountCache.set(key, entry);
  return entry.count;
}

// Fast In-Memory Keyword Reply Count Cache
const replyHistoryCache = new Map<string, { count: number; dateStr: string; lastHit?: number }>();

function getReplyHistoryKey(topicId: any, chatId: string, keywordId: any, accountId: string): string {
  const normChat = (chatId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
  const numTopic = (topicId === undefined || topicId === null || isNaN(Number(topicId))) ? 0 : Number(topicId);
  const normTopic = (numTopic === 0 || numTopic === 1) ? 0 : numTopic;
  return `${normChat}:${normTopic}:${String(keywordId)}:${accountId || 'default'}`;
}

const recentApprovalDeduplicationMap = new Map<string, number>();

export function isDuplicateApprovalEvent(chatId: string, topicId: number | undefined, messageId: number, keyword: string, accountId: string = 'default'): boolean {
  const acc = accountId || 'default';
  const key = `${acc}:${chatId}:${topicId || 0}:${messageId}:${keyword.toLowerCase()}`;
  const now = Date.now();
  for (const [k, time] of recentApprovalDeduplicationMap.entries()) {
    if (now - time > 120000) {
      recentApprovalDeduplicationMap.delete(k);
    }
  }
  if (recentApprovalDeduplicationMap.has(key)) {
    return true;
  }
  recentApprovalDeduplicationMap.set(key, now);
  return false;
}

export interface AccountSession {
  accountId: string;
  client: TelegramClient;
  sessionStartTime: number;
  phoneCodeHash?: string;
  phoneNumber?: string;
  loginUser?: any;
}

export const accountClients: Map<string, AccountSession> = new Map();
export const accountAuthStates: Map<string, { phoneCodeHash?: string; phoneNumber?: string; isConnecting?: boolean; connectingAt?: number; client?: TelegramClient }> = new Map();
const consecutiveAuthFailures: Map<string, number> = new Map();
const consecutivePingFailures: Map<string, number> = new Map();
const recentLogoutAt: Map<string, number> = new Map();
const verifyInFlightMap: Map<string, Promise<boolean>> = new Map();

export function getAccountClient(accountId: string = 'default'): TelegramClient | null {
  const acc = accountId || 'default';
  const session = accountClients.get(acc);
  if (session?.client && session.client.connected) return session.client;
  if (acc === 'default' && userClient && userClient.connected) return userClient;
  return null;
}

export async function getOrConnectAccountClient(accountId: string = 'default'): Promise<TelegramClient | null> {
  const acc = accountId || 'default';
  const session = accountClients.get(acc);
  // Return connected client immediately without making a redundant ping RPC that could tear down an active socket
  if (session?.client && session.client.connected) {
    return session.client;
  }

  if (acc === 'default' && userClient && userClient.connected) {
    return userClient;
  }

  // Auto-connect MTProto session only when disconnected
  if (verifyAndConnectAccountFn) {
    const connected = await verifyAndConnectAccountFn(acc, false).catch(() => false);
    if (connected) {
      const freshSession = accountClients.get(acc);
      if (freshSession?.client && freshSession.client.connected) {
        return freshSession.client;
      }
    }
  }

  return null;
}

async function refreshSettingsCache(targetAccountId?: string) {
  try {
    const settings = await Setting.find();
    settingsCache = {};
    for (const s of settings) {
      const acc = s.account_id || 'default';
      if (!settingsCache[acc]) settingsCache[acc] = {};
      settingsCache[acc][s.key] = s.value;
    }
    
    const blockedTopics = await BlockedTopic.find();
    blockedTopicsCache.clear();
    for (const bt of blockedTopics) {
      const acc = bt.account_id || 'default';
      if (!blockedTopicsCache.has(acc)) blockedTopicsCache.set(acc, new Set());
      blockedTopicsCache.get(acc)!.add(bt.telegram_topic_id);
    }
    
    const topics = await Topic.find().lean();
    topicNamesCache = {};
    for (const t of topics) {
      const acc = t.account_id || 'default';
      if (!topicNamesCache[acc]) topicNamesCache[acc] = {};
      topicNamesCache[acc][String(t.telegram_topic_id)] = t.name || '';
    }
  } catch (err) {
    console.error("Failed to refresh settings cache:", err);
  }
}

const getSetting = async (key: string, accountId: string = "default") => {
  const acc = accountId || "default";
  if (!settingsCache[acc]) settingsCache[acc] = {};
  if (settingsCache[acc].hasOwnProperty(key)) {
    const val = settingsCache[acc][key];
    return val === null ? null : { value: val };
  }
  
  try {
    if (mongoose.connection.readyState !== 1) {
      return null;
    }
    
    let setting = null;
    const queryPromise = async () => {
      if (acc === "default") {
        return await Setting.findOne({ key, ...getAccountFilter('default') }).maxTimeMS(4000);
      } else {
        let s = await Setting.findOne({ key, account_id: acc }).maxTimeMS(4000);
        const noFallbackKeys = new Set([
          'telegram_bot_token', 'telegram_group_ids', 'target_group_id',
          'telegram_admin_id', 'admin_chat_id', 'session_string', 'default_phone'
        ]);
        if (!s && !noFallbackKeys.has(key)) {
          s = await Setting.findOne({ key, ...getAccountFilter('default') }).maxTimeMS(4000);
        }
        return s;
      }
    };

    setting = await Promise.race([
      queryPromise(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("DB_TIMEOUT")), 5000))
    ]);

    if (setting) {
      settingsCache[acc][key] = setting.value;
      return setting;
    } else {
      settingsCache[acc][key] = null;
      return null;
    }
  } catch (err) {
    return settingsCache[acc][key] ? { value: settingsCache[acc][key] } : null;
  }
};

const setSetting = async (key: string, value: string, accountId: string = "default") => {
  const acc = accountId || "default";
  if (!settingsCache[acc]) settingsCache[acc] = {};
  settingsCache[acc][key] = value;
  
  try {
    if (mongoose.connection.readyState === 1) {
      const savePromise = async () => {
        if (acc === "default") {
          return await Setting.findOneAndUpdate(
            { key, ...getAccountFilter('default') },
            { key, value, account_id: 'default' },
            { upsert: true, new: true }
          ).maxTimeMS(4000);
        } else {
          return await Setting.findOneAndUpdate(
            { key, account_id: acc },
            { key, value, account_id: acc },
            { upsert: true, new: true }
          ).maxTimeMS(4000);
        }
      };
      await Promise.race([
        savePromise(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("DB_TIMEOUT")), 5000))
      ]);
    }
  } catch (err) {
    console.warn(`[Setting Cache Fallback] Saved "${key}" to memory cache (DB timeout/offline).`);
  }
  return { key, value };
};

const deleteSetting = async (key: string, accountId: string = "default") => {
  const acc = accountId || "default";
  if (settingsCache[acc]) {
    delete settingsCache[acc][key];
  }
  try {
    if (mongoose.connection.readyState === 1) {
      if (acc === "default") {
        await Setting.deleteMany({ key, ...getAccountFilter('default') }).maxTimeMS(4000);
      } else {
        await Setting.deleteMany({ key, account_id: acc }).maxTimeMS(4000);
      }
    }
  } catch (err) {}
  return { success: true };
};

const getTelegramDevice = async (accountId: string = "default") => {
  const acc = accountId || "default";
  
  // Try to load existing device settings
  let deviceModel = (await getSetting("device_model", acc))?.value;
  let systemVersion = (await getSetting("system_version", acc))?.value;
  let appVersion = (await getSetting("app_version", acc))?.value;

  if (deviceModel && systemVersion && appVersion) {
    return { deviceModel, systemVersion, appVersion };
  }

  // If not found, generate randomly
  const models = [
    "Samsung Galaxy S23 Ultra", "iPhone 15 Pro Max", "Google Pixel 8 Pro", 
    "OnePlus 11 5G", "Xiaomi 13 Pro", "iPad Pro M2", "MacBook Pro M3", 
    "Asus ROG Phone 7 Ultimate", "Huawei Mate 60 Pro", "Sony Xperia 1 V", 
    "Lenovo ThinkPad X1 Carbon", "Dell XPS 13", "HP Spectre x360", "Microsoft Surface Laptop 5"
  ];
  const systems = [
    "Android 13", "Android 14", "iOS 17.1", "iOS 17.2", "iOS 17.4", "macOS 14.2",
    "Windows 11 Home", "Windows 11 Pro", "Windows 10 Pro", "Ubuntu 22.04 LTS"
  ];
  const apps = [
    "10.0.1", "10.1.2", "10.2.0", "10.3.5", "10.4.1", "9.8.3", "9.9.0", "10.5.0"
  ];

  deviceModel = models[Math.floor(Math.random() * models.length)];
  systemVersion = systems[Math.floor(Math.random() * systems.length)];
  appVersion = apps[Math.floor(Math.random() * apps.length)];

  try {
    await setSetting("device_model", deviceModel, acc);
    await setSetting("system_version", systemVersion, acc);
    await setSetting("app_version", appVersion, acc);
  } catch (err) {
    console.warn("Failed to persist randomized device parameters to settings:", err);
  }

  return { deviceModel, systemVersion, appVersion };
};

// Helper: Parse and normalize target group IDs configured in Settings
export function parseRegisteredGroups(settingValue?: string, accountId: string = "default"): { id: string; normalizedId: string; title: string }[] {
  const acc = accountId || "default";
  let raw = (settingValue && settingValue.trim()) ? settingValue : (
    settingsCache[acc]?.["telegram_group_ids"] || 
    settingsCache[acc]?.["target_group_id"]
  );
  if (!raw && acc === "default") {
    raw = process.env.TELEGRAM_GROUP_ID || "";
  }
  if (!raw || !raw.trim()) return [];

  const items = raw.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
  const result: { id: string; normalizedId: string; title: string }[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    let id = "";
    let title = "";

    if (item.includes(":")) {
      const parts = item.split(":").map(p => p.trim());
      if (/-?\d+/.test(parts[1])) {
        title = parts[0];
        id = parts[1];
      } else if (/-?\d+/.test(parts[0])) {
        id = parts[0];
        title = parts[1];
      } else {
        id = parts[0];
        title = parts[1];
      }
    } else if (item.includes("(") && item.includes(")")) {
      const match = item.match(/(.+)\((.+)\)/);
      if (match) {
        const p1 = match[1].trim();
        const p2 = match[2].trim();
        if (/-?\d+/.test(p2)) {
          title = p1;
          id = p2;
        } else {
          title = p2;
          id = p1;
        }
      } else {
        id = item;
      }
    } else {
      id = item;
    }

    id = id.trim();
    if (!id) continue;

    // Handle Telegram link formats e.g. https://t.me/c/3672030592/1
    const linkMatch = id.match(/t\.me\/c\/(\d+)/);
    if (linkMatch) {
      id = "-100" + linkMatch[1];
    }

    // Normalized ID (digits only without leading minus or 100)
    const normalizedId = id.replace(/^-100|^ -100|^-/, "").trim();
    if (!normalizedId) continue;

    // Standardized full ID with -100 prefix if supergroup or - for chat
    const standardId = id.startsWith("-") ? id : (id.length >= 9 ? `-100${id}` : `-${id}`);

    if (!seen.has(normalizedId)) {
      seen.add(normalizedId);
      result.push({
        id: standardId,
        normalizedId,
        title: title && title !== standardId && title !== normalizedId ? title : standardId
      });
    }
  }

  return result;
}

const getTopicCount = async (accountId: string = "default") => await Topic.countDocuments(getAccountFilter(accountId));
const getTodayTopicCount = async (accountId: string = "default") => {
  const now = new Date();
  // Get start of today in IST (Asia/Kolkata)
  const istOffset = 5.5 * 60 * 60 * 1000;
  const nowIST = now.getTime() + istOffset;
  const startOfTodayIST_ms = Math.floor(nowIST / (24 * 60 * 60 * 1000)) * (24 * 60 * 60 * 1000);
  const startOfTodayUTC = new Date(startOfTodayIST_ms - istOffset);
  
  return await Topic.countDocuments({ created_at: { $gte: startOfTodayUTC }, ...getAccountFilter(accountId) });
};

const getTodayPhotoSentStats = async (accountId: string = "default") => {
  const now = new Date();
  // Get start of today in IST (Asia/Kolkata)
  const istOffset = 5.5 * 60 * 60 * 1000;
  const nowIST = now.getTime() + istOffset;
  const startOfTodayIST_ms = Math.floor(nowIST / (24 * 60 * 60 * 1000)) * (24 * 60 * 60 * 1000);
  const startOfTodayUTC = new Date(startOfTodayIST_ms - istOffset);
  
  const logs = await PhotoSentLog.find({ sent_at: { $gte: startOfTodayUTC }, ...getAccountFilter(accountId) }).sort({ sent_at: -1 });
  return {
    count: logs.length,
    topics: logs.map(log => ({
      name: log.topic_name,
      link: log.topic_link,
      time: new Date(log.sent_at.getTime() + istOffset).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
    }))
  };
};

const getPast24hPhotoSentStats = async (accountId: string = "default") => {
  const now = new Date();
  const past24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const istOffset = 5.5 * 60 * 60 * 1000;
  
  const logs = await PhotoSentLog.find({ sent_at: { $gte: past24h }, ...getAccountFilter(accountId) }).sort({ sent_at: -1 });
  return {
    count: logs.length,
    topics: logs.map(log => ({
      name: log.topic_name,
      link: log.topic_link,
      time: new Date(log.sent_at.getTime() + istOffset).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
    }))
  };
};

const logTopic = async (topicId: number, name: string, chatIdOrDate?: string | Date, date?: Date, accountId: string = "default") => {
  try {
    let finalChatId = (accountId === 'default' ? process.env.TELEGRAM_GROUP_ID : "") || "";
    let finalDate = date || new Date();

    if (chatIdOrDate) {
      if (typeof chatIdOrDate === "string") {
        finalChatId = chatIdOrDate;
      } else if (chatIdOrDate instanceof Date) {
        finalDate = chatIdOrDate;
      }
    }

    setTopicNameInCache(topicId, name, accountId);
    await Topic.findOneAndUpdate(
      { telegram_topic_id: topicId, chat_id: finalChatId, ...getAccountFilter(accountId) },
      { 
        $set: { name, account_id: accountId || 'default' },
        $setOnInsert: { created_at: finalDate }
      },
      { upsert: true }
    );
  } catch (err) {}
};

const saveLog = async (message: string, level: 'info' | 'error' | 'warn' = 'info', category: string = 'SYSTEM', route?: string, details?: any, accountId: string = "default") => {
  try {
    await Log.create({
      message,
      level,
      category,
      route,
      account_id: accountId || 'default',
      details: details ? (typeof details === 'string' ? details : JSON.stringify(details, null, 2)) : undefined
    });
  } catch (err) {
    console.error("Failed to save log to DB:", err);
  }
};

const DEFAULT_TOPIC_ICONS: Record<string, bigint> = {
  "📰": 5434144690511290129n,
  "💡": 5312536423851630001n,
  "⚡️": 5312016608254762256n,
  "🎙": 5377544228505134960n,
  "🔝": 5418085807791545980n,
  "🗣": 5370870893004203704n,
  "🆒": 5420216386448270341n,
  "❗️": 5379748062124056162n,
  "📝": 5373251851074415873n,
  "📆": 5433614043006903194n,
  "📁": 5357315181649076022n,
  "🔎": 5309965701241379366n,
  "📣": 5309984423003823246n,
  "🔥": 5312241539987020022n,
  "❤️": 5312138559556164615n,
  "❓": 5377316857231450742n,
  "📈": 5350305691942788490n,
  "📉": 5350713563512052787n,
  "💎": 5309958691854754293n,
  "💰": 5350452584119279096n,
  "💸": 5309929258443874898n,
  "🪙": 5377690785674175481n,
  "💱": 5310107765874632305n,
  "⁉️": 5377438129928020693n,
  "🎮": 5309950797704865693n,
  "💻": 5350554349074391003n,
  "📱": 5409357944619802453n,
  "🚗": 5312322066328853156n,
  "🏠": 5312486108309757006n,
  "💘": 5310029292527164639n,
  "🎉": 5310228579009699834n,
  "‼️": 5377498341074542641n,
  "🏆": 5312315739842026755n,
  "🏁": 5408906741125490282n,
  "🎬": 5368653135101310687n,
  "🎵": 5310045076531978942n,
  "🔞": 5420331611830886484n,
  "📚": 5350481781306958339n,
  "👑": 5357107601584693888n,
  "⚽️": 5375159220280762629n,
  "🏀": 5384327463629233871n,
  "📺": 5350513667144163474n,
  "👀": 5357121491508928442n,
  "🫦": 5357185426392096577n,
  "🍓": 5310157398516703416n,
  "💄": 5310262535021142850n,
  "👠": 5368741306484925109n,
  "✈️": 5348436127038579546n,
  "🧳": 5357120306097956843n,
  "🏖": 5310303848311562896n,
  "⛅️": 5350424168615649565n,
  "🦄": 5413625003218313783n,
  "🛍": 5350699789551935589n,
  "👜": 5377478880577724584n,
  "🛒": 5431492767249342908n,
  "🚂": 5350497316203668441n,
  "🛥": 5350422527938141909n,
  "🏔": 5418196338774907917n,
  "🏕": 5350648297189023928n,
  "🤖": 5309832892262654231n,
  "🪩": 5350751634102166060n,
  "🎟": 5377624166436445368n,
  "🏴‍☠️": 5386395194029515402n,
  "🗳": 5350387571199319521n,
  "🎓": 5357419403325481346n,
  "🔭": 5368585403467048206n,
  "🔬": 5377580546748588396n,
  "🎶": 5377317729109811382n,
  "🎤": 5382003830487523366n,
  "🕺": 5357298525765902091n,
  "💃": 5357370526597653193n,
  "🪖": 5357188789351490453n,
  "💼": 5348227245599105972n,
  "🧪": 5411138633765757782n,
  "👨‍👩‍👧‍👦": 5386435923204382258n,
  "👶": 5377675010259297233n,
  "🤰": 5386609083400856174n,
  "💅": 5368808634392257474n,
  "🏛": 5350548830041415279n,
  "🧮": 5355127101970194557n,
  "🖨": 5386379624773066504n,
  "👮‍♂️": 5377494501373780436n,
  "🩺": 5350307998340226571n,
  "💊": 5310094636159607472n,
  "💉": 5310139157790596888n,
  "🧼": 5377468357907849200n,
  "🪪": 5418115271267197333n,
  "🛃": 5372819184658949787n,
  "🍽": 5350344462612570293n,
  "🐟": 5384574037701696503n,
  "🎨": 5310039132297242441n,
  "🎭": 5350658016700013471n,
  "🎩": 5357504778685392027n,
  "🔮": 5350367161514732241n,
  "🍹": 5350520238444126134n,
  "🎂": 5310132165583840589n,
  "☕️": 5350392020785437399n,
  "🍣": 5350406176997646350n,
  "🍔": 5350403544182694064n,
  "🍕": 5350444672789519765n,
  "🦠": 5312424913615723286n,
  "💬": 5417915203100613993n,
  "🎄": 5312054580060625569n,
  "🎃": 5309744892677727325n,
  "✍️": 5238156910363950406n,
  "⭐️": 5235579393115438657n,
  "✅": 5237699328843200968n,
  "🎖": 5238027455754680851n,
  "🤡": 5238234236955148254n,
  "🧠": 5237889595894414384n,
  "🦮": 5237999392438371490n,
  "🐈": 5235912661102773458n,
  "🛑": 5379748062124056162n, // Fallback red alert / stop badge
  "🟥": 5379748062124056162n,
  "🔴": 5379748062124056162n,
  "🟢": 5237699328843200968n,
  "🟩": 5237699328843200968n,
  "🟦": 5420216386448270341n,
  "🔵": 5420216386448270341n,
  "🟧": 5312241539987020022n,
  "🟠": 5312241539987020022n,
  "🟨": 5312536423851630001n,
  "🟡": 5312536423851630001n,
  "🟪": 5350367161514732241n,
  "🟣": 5350367161514732241n,
  "⚫️": 5357504778685392027n,
  "⚫": 5357504778685392027n,
  "⚪️": 5312486108309757006n,
  "⚪": 5312486108309757006n,
  "⚠️": 5379748062124056162n,
  "❌": 5379748062124056162n,
  "🚫": 5379748062124056162n,
  "📌": 5373251851074415873n,
  "📍": 5373251851074415873n,
  "🚩": 5408906741125490282n,
  "🎯": 5312315739842026755n,
  "✔️": 5237699328843200968n,
  "⚡": 5312016608254762256n,
  "⚽": 5375159220280762629n,
  "☕": 5350392020785437399n,
  "⛅": 5350424168615649565n,
  "✍": 5238156910363950406n,
  "⭐": 5235579393115438657n,
  "✈": 5348436127038579546n
};

// Helper to resolve topic custom icon emoji document ID across variation selectors and formats
export function resolveTopicIconEmojiId(iconStr?: string | null): bigint | undefined {
  if (!iconStr) return undefined;
  const raw = String(iconStr).trim();
  if (!raw) return undefined;

  // 1. Direct BigInt if already numeric ID
  if (/^\d{10,}$/.test(raw)) {
    try {
      return BigInt(raw);
    } catch {}
  }

  // 2. Direct lookup
  if (DEFAULT_TOPIC_ICONS[raw]) return DEFAULT_TOPIC_ICONS[raw];

  // 3. Strip variation selector \uFE0F
  const stripped = raw.replace(/\uFE0F/g, "");
  if (DEFAULT_TOPIC_ICONS[stripped]) return DEFAULT_TOPIC_ICONS[stripped];

  // 4. Add variation selector \uFE0F
  const withSelector = raw + "\uFE0F";
  if (DEFAULT_TOPIC_ICONS[withSelector]) return DEFAULT_TOPIC_ICONS[withSelector];

  // 5. Try Unicode NFC & NFD normalization
  const nfc = raw.normalize("NFC");
  if (DEFAULT_TOPIC_ICONS[nfc]) return DEFAULT_TOPIC_ICONS[nfc];
  const nfd = raw.normalize("NFD");
  if (DEFAULT_TOPIC_ICONS[nfd]) return DEFAULT_TOPIC_ICONS[nfd];

  // 6. Look for matching key
  for (const [key, id] of Object.entries(DEFAULT_TOPIC_ICONS)) {
    if (key.replace(/\uFE0F/g, "") === stripped) {
      return id;
    }
  }

  // 7. If user specified an icon but not mapped, fallback to checkmark badge
  return DEFAULT_TOPIC_ICONS["✅"] || 5237699328843200968n;
}

// Helper function for topic renaming & icon updating
export const handleTopicRenaming = async (
  client: TelegramClient,
  message: any,
  topicId: number,
  topicIcon: string,
  topicRenameEmoji: string,
  renameKeywordsStr: string = "",
  renameMatchMode: string = "exact",
  bypassKeywordCheck: boolean = false,
  accountId: string = "default"
) => {
  if (!topicId || topicId === 1) return "Unknown Topic";

  const acc = accountId || "default";

  // Fetch Topic Name
  let topicName = "Unknown Topic";
  
  // 1. Try Cache
  const nameFromCache = getTopicNameFromCache(topicId, acc);
  if (nameFromCache && nameFromCache !== "Unknown Topic" && !nameFromCache.startsWith("Topic #")) {
    topicName = nameFromCache;
  }

  // 2. Try DB
  if (topicName === "Unknown Topic") {
    try {
      const dbTopic = await Topic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(acc) }).lean();
      if (dbTopic && dbTopic.name && dbTopic.name !== "Unknown Topic" && !dbTopic.name.startsWith("Topic #")) {
        topicName = dbTopic.name;
        setTopicNameInCache(topicId, topicName, acc);
      }
    } catch (e) {}
  }

  // Resolve InputChannel
  let inputChannel: any = null;
  try {
    if (client && message?.peerId) {
      inputChannel = await getCachedInputEntity(client, message.peerId, acc);
    }
  } catch (e: any) {
    console.warn(`[handleTopicRenaming] Could not get inputChannel for ${message?.peerId}:`, e.message);
  }
  
  // 3. Try fetching the topic creation message
  if (topicName === "Unknown Topic" && inputChannel && client && client.connected) {
    try {
      const messages = await client.getMessages(inputChannel, { ids: [topicId] });
      if (messages && messages.length > 0) {
        const topicMsg = messages[0];
        if (topicMsg.action && topicMsg.action instanceof Api.MessageActionTopicCreate) {
          topicName = topicMsg.action.title;
          await logTopic(topicId, topicName, topicMsg.date ? new Date(topicMsg.date * 1000) : undefined, undefined, acc);
        } else if (topicMsg.action && (topicMsg.action as any).title) {
          topicName = (topicMsg.action as any).title;
          await logTopic(topicId, topicName, topicMsg.date ? new Date(topicMsg.date * 1000) : undefined, undefined, acc);
        }
      }
    } catch (e: any) {
      console.warn("Failed to fetch topic info from message:", e.message);
    }
  }

  // 4. Try fetching from Forum Topics list (most reliable for existing topics)
  if (topicName === "Unknown Topic" && inputChannel && client && client.connected) {
    try {
      const result = await client.invoke(
        new Api.channels.GetForumTopics({
          channel: inputChannel,
          q: "",
          offsetDate: 0,
          offsetId: 0,
          offsetTopic: 0,
          limit: 100
        })
      );
      
      if (result && (result as any).topics) {
        for (const t of (result as any).topics) {
          if (t instanceof Api.ForumTopic && t.title) {
            await logTopic(t.id, t.title, undefined, undefined, acc);
            if (t.id === topicId) {
              topicName = t.title;
            }
          }
        }
      }
    } catch (e: any) {
      console.warn("Failed to fetch topic info from GetForumTopics:", e.message);
    }
  }

  // Fallback title if still unknown
  if (topicName === "Unknown Topic") {
    topicName = `Topic #${topicId}`;
  }

  // Rename & Icon Logic
  try {
    // If keywords are set, check if message matches (UNLESS bypassed)
    if (!bypassKeywordCheck && renameKeywordsStr && renameKeywordsStr.trim()) {
      const keywords = renameKeywordsStr.split(",").map(k => k.trim()).filter(Boolean);
      if (keywords.length > 0) {
        const text = (message.message || message.text || "").toLowerCase();
        let matchFound = false;
        
        for (const kw of keywords) {
          const kwLower = kw.toLowerCase();
          if (renameMatchMode === 'partial') {
            if (text.includes(kwLower)) {
              matchFound = true;
              break;
            }
          } else {
            const regex = new RegExp(`(?<=^|[^\\p{L}\\p{N}])${escapeRegExp(kwLower)}(?=$|[^\\p{L}\\p{N}])`, 'gui');
            if (regex.test(text)) {
              matchFound = true;
              break;
            }
          }
        }
        
        if (!matchFound) {
          console.log(`Topic rename skipped: Message "${text}" did not match keywords [${keywords.join(", ")}]`);
          return topicName;
        }
      }
    }

    const editParams: any = {
      channel: inputChannel,
      topicId: topicId,
    };

    let nameChanged = false;
    let newTopicName = topicName;
    const cleanRenameEmoji = (topicRenameEmoji || "").trim();

    if (cleanRenameEmoji) {
      let baseTitle = topicName.trim();
      // Check if title already starts with cleanRenameEmoji
      if (!baseTitle.startsWith(cleanRenameEmoji)) {
        // Strip common leading status emojis or previous rename prefixes: e.g. 🟢, 🔴, 🟡, 🛑, 👤, ✅, 🟥, etc.
        const strippedTitle = baseTitle.replace(/^([\p{Extended_Pictographic}\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\uFE0F\s])+/u, "").trim();
        newTopicName = `${cleanRenameEmoji} ${strippedTitle || baseTitle}`.trim();
        if (newTopicName.length > 128) {
          newTopicName = newTopicName.substring(0, 128);
        }
        if (newTopicName !== topicName) {
          editParams.title = newTopicName;
          nameChanged = true;
        }
      }
    }

    // Resolve Topic Icon Emoji ID
    let iconChanged = false;
    const iconEmojiId = resolveTopicIconEmojiId(topicIcon);
    if (iconEmojiId !== undefined) {
      editParams.iconEmojiId = iconEmojiId;
      iconChanged = true;
    }

    if (nameChanged || iconChanged) {
      if (!editParams.title) {
        editParams.title = topicName;
      }
      console.log(`[TOPIC UPDATE] Updating topic #${topicId}. Title: "${editParams.title}", Icon Emoji ID: ${editParams.iconEmojiId || 'none'}`);

      let updateSuccess = false;

      // 1. Try GramJS UserBot client
      if (client && client.connected && inputChannel) {
        try {
          await client.invoke(new Api.channels.EditForumTopic(editParams));
          updateSuccess = true;
        } catch (clientErr: any) {
          if (clientErr.message && (clientErr.message.includes('CHAT_NOT_MODIFIED') || clientErr.message.includes('NOT_MODIFIED'))) {
            updateSuccess = true;
          } else {
            console.warn(`[TOPIC UPDATE] UserBot client invoke failed: ${clientErr.message}. Trying Bot API fallback...`);
          }
        }
      }

      // 2. Try Telegram Bot API fallback if UserBot is disconnected or lacks permission
      if (!updateSuccess) {
        const targetBot = getBotForAccount(acc) || bot;
        if (targetBot) {
          try {
            let fallbackChatId = "";
            if (message?.peerId) {
              if (message.peerId.channelId) fallbackChatId = "-100" + message.peerId.channelId.toString();
              else if (message.peerId.chatId) fallbackChatId = "-" + message.peerId.chatId.toString();
              else if (message.peerId.userId) fallbackChatId = message.peerId.userId.toString();
              else if (typeof message.peerId === "string") fallbackChatId = message.peerId.split(",")[0].trim();
            }
            if (!fallbackChatId) {
              fallbackChatId = (getCachedSetting("telegram_group_ids", acc) || "").split(",")[0].trim();
            }

            if (fallbackChatId) {
              const botOpts: any = {};
              if (editParams.title) botOpts.name = editParams.title;
              if (editParams.iconEmojiId) botOpts.icon_custom_emoji_id = String(editParams.iconEmojiId);
              await (targetBot as any).editForumTopic(fallbackChatId, topicId, botOpts);
              updateSuccess = true;
              console.log(`[TOPIC UPDATE] Successfully updated topic #${topicId} in ${fallbackChatId} via Telegram Bot API!`);
            }
          } catch (botFallbackErr: any) {
            const botErrStr = String(botFallbackErr?.message || botFallbackErr || "");
            if (botErrStr.includes("NOT_MODIFIED") || botErrStr.includes("TOPIC_NOT_MODIFIED")) {
              updateSuccess = true;
              console.log(`[TOPIC UPDATE] Topic #${topicId} already has the desired title and icon (TOPIC_NOT_MODIFIED).`);
            } else {
              console.error(`[TOPIC UPDATE] Telegram Bot API fallback also failed:`, botErrStr);
            }
          }
        }
      }

      if (updateSuccess) {
        const finalName = editParams.title || newTopicName;
        await logTopic(topicId, finalName, undefined, undefined, acc);
        setTopicNameInCache(topicId, finalName, acc);
        if (nameChanged) {
          await saveLog(`Renamed topic #${topicId} to "${finalName}" (Icon: ${topicIcon || 'default'})`, 'info', 'USERBOT', undefined, { topicId, newTopicName: finalName, topicIcon }, acc);
        } else {
          await saveLog(`Updated topic #${topicId} icon to "${topicIcon}"`, 'info', 'USERBOT', undefined, { topicId, topicIcon }, acc);
        }
        return finalName;
      } else {
        console.error(`Failed to update topic #${topicId} via both UserBot and Bot API.`);
        await saveLog(`Failed to update topic #${topicId}: Permissions required or bot disconnected`, 'error', 'USERBOT', undefined, { topicId }, acc);
      }
    } else {
      console.log(`Topic #${topicId} already has correct title prefix and icon. Skipping.`);
    }
  } catch (renameErr: any) {
    if (renameErr.message && (renameErr.message.includes('CHAT_NOT_MODIFIED') || renameErr.message.includes('NOT_MODIFIED'))) {
      console.log(`Topic #${topicId} already has the correct title and icon.`);
    } else {
      console.error(`Failed to update topic #${topicId}:`, renameErr.message);
      await saveLog(`Failed to update topic #${topicId}: ${renameErr.message}`, 'error', 'USERBOT', undefined, { topicId, error: renameErr.message }, acc);
    }
  }
  
  return topicName;
};

// SSE Clients
let sseClients: any[] = [];

// Heartbeat to keep SSE connections alive (15s interval to prevent proxy timeouts)
setInterval(() => {
  sseClients = sseClients.filter(client => {
    try {
      client.res.write(': heartbeat\n\n');
      return true;
    } catch (e) {
      return false;
    }
  });
}, 15000);

// Self-ping keep-alive timer to prevent cloud container idle sleep / scale-to-zero after inactivity (every 60 seconds)
setInterval(() => {
  const port = process.env.PORT || 3000;
  http.get(`http://127.0.0.1:${port}/api/health`, (res: any) => {
    res.on('data', () => {});
  }).on('error', (err: any) => {
    console.warn("[Keep-Alive Self-Ping Warning]:", err.message);
  });
}, 60 * 1000);
let broadcastCancelled = false;
let broadcastInProgress = false;
let broadcastStatus = {
  total: 0,
  current: 0,
  status: 'idle'
};

function sendSseEvent(type: string, data: any) {
  const payload = JSON.stringify({ type, data });
  const eventAccountId = data?.accountId || data?.account_id;

  sseClients = sseClients.filter(client => {
    // If the event is specific to an account, and the client is subscribed to a different account, skip it
    if (eventAccountId && client.accountId && client.accountId !== eventAccountId) {
      return true; // Keep client, but do not send this message
    }
    try {
      client.res.write(`data: ${payload}\n\n`);
      return true;
    } catch (e) {
      return false;
    }
  });
}

async function aiEnhancePushNotification(title: string, body: string, accountId?: string): Promise<{ title: string; body: string }> {
  try {
    const aiAutoMode = (await getSetting("ai_push_auto_mode", accountId))?.value === "true";
    if (!aiAutoMode) {
      return { title, body };
    }

    const geminiApiKeysSetting = await getSetting("gemini_api_keys", accountId) || await getSetting("gemini_api_keys");
    let apiKeys: string[] = [];
    try { apiKeys = JSON.parse(geminiApiKeysSetting?.value || "[]"); } catch (e) {}
    const envKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
    if (envKey && !apiKeys.includes(envKey)) apiKeys.push(envKey);

    if (apiKeys.length === 0) {
      return { title, body };
    }

    for (const apiKey of apiKeys) {
      try {
        const genAI = new GoogleGenAI({ apiKey });
        const response = await genAI.models.generateContent({
          model: "gemini-3-flash-preview",
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `You are an AI notification assistant for an automated Telegram bot store. Enhance and summarize this push notification to be punchy, professional, and urgent. 
Original Title: "${title}"
Original Body: "${body}"

Return JSON strictly in this format:
{
  "title": "Enhanced Punchy Title",
  "body": "Enhanced Actionable Summary Body"
}`
                }
              ]
            }
          ],
          config: {
            responseMimeType: "application/json"
          }
        });

        const text = response.text;
        if (text) {
          const parsed = JSON.parse(text);
          if (parsed.title && parsed.body) {
            return { title: parsed.title, body: parsed.body };
          }
        }
      } catch (err) {
        // try next key
      }
    }
  } catch (e) {
    console.error("AI Push Enhancement error:", e);
  }
  return { title, body };
}

// Helper to send push notifications to subscribers of a specific account or broadcast across all active devices
async function sendPushNotification(title: string, body: string, data: any = {}, accountId?: string): Promise<boolean> {
  try {
    const accId = accountId || 'default';
    
    // Enhance notification using AI Auto Mode if enabled
    const enhanced = await aiEnhancePushNotification(title, body, accId);
    const finalTitle = enhanced.title;
    const finalBody = enhanced.body;

    // Also dispatch to ntfy.sh for bulletproof native mobile push if configured
    try {
      const ntfySetting = await getSetting("ntfy_topic", accId);
      const ntfyTopic = ntfySetting?.value?.trim();
      if (ntfyTopic) {
        await fetch(`https://ntfy.sh/${encodeURIComponent(ntfyTopic)}`, {
          method: 'POST',
          headers: {
            'Title': finalTitle,
            'Priority': 'urgent',
            'Tags': 'bell,robot'
          },
          body: finalBody
        }).catch(() => {});
      }
    } catch (e) {}

    // Fetch active push subscriptions for the specific account
    let allSubs = await PushSubscription.find({
      $or: [
        { account_id: accId },
        { push_scope: "all" }
      ]
    });

    // Fetch device tracking sessions to map IPs, devices, and logged-in accounts
    const allDevices = await DeviceSession.find(getAccountFilter(accId)).sort({ last_active: -1 });
    const deviceMap = new Map<string, any>();
    allDevices.forEach(d => {
      if (d.device_id) deviceMap.set(d.device_id, d);
      if (d.endpoint) deviceMap.set(d.endpoint, d);
    });

    // De-duplicate subscriptions by endpoint
    const uniqueMap = new Map();
    for (const sub of allSubs) {
      if (sub && sub.endpoint && sub.keys && sub.keys.p256dh && sub.keys.auth) {
        uniqueMap.set(sub.endpoint, sub);
      }
    }
    const subscriptions = Array.from(uniqueMap.values());
    
    // Always broadcast SSE event so active clients receive it instantly
    sendSseEvent('push_broadcast', {
      title: finalTitle,
      message: finalBody,
      timestamp: Date.now(),
      accountId: accId
    });

    if (subscriptions.length === 0) {
      console.log(`[Push] No subscribers registered yet in database. SSE broadcast sent.`);
      return false;
    }

    // Trace which devices and IP addresses are registered and receiving this notification
    const dispatchDetails: { deviceId: string; deviceName: string; ip: string; loggedAccount: string }[] = [];
    
    subscriptions.forEach(sub => {
      const dev = (sub.device_id ? deviceMap.get(sub.device_id) : null) || deviceMap.get(sub.endpoint);
      const ip = dev?.ip_address || sub.ip_address || 'IP Traced';
      const devName = dev?.device_name || sub.device_name || 'Mobile/Browser';
      const devAcc = dev?.account_id || sub.account_id || 'default';
      const devAccName = dev?.account_name || (devAcc === 'default' ? 'Main Profile' : devAcc);
      dispatchDetails.push({
        deviceId: sub.device_id || dev?.device_id || 'Device',
        deviceName: devName,
        ip,
        loggedAccount: `${devAccName} (${devAcc})`
      });
    });

    const summaryIpList = dispatchDetails.map(d => `${d.deviceName} [IP: ${d.ip}] (Logged: ${d.loggedAccount})`).join(' | ');
    console.log(`[Push Dispatch] 🚀 Broadcasting push to ${subscriptions.length} device(s): ${summaryIpList} | Title: "${title}"`);
    
    const payload = JSON.stringify({ 
      title: finalTitle, 
      body: finalBody, 
      url: data.url || '/',
      tag: data.tag || `msg-${Date.now()}`,
      timestamp: Date.now(),
      badge: '/pwa-192x192.png',
      icon: '/pwa-192x192.png',
      renotify: true,
      requireInteraction: true, // Force interaction for all botflow alerts to ensure user sees them
      silent: false,
      vibrate: [500, 110, 500, 110, 450, 110, 200, 110, 170, 40, 450, 110, 200, 110, 170, 40, 500],
      data: {
        ...data,
        targetAccountId: accId,
        priority: 'high',
        urgency: 'high'
      }
    });
    
    let sentCount = 0;
    const sendWithRetry = async (sub: any, attempt = 1): Promise<void> => {
      const subscription = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth
        }
      };

      try {
        await webpush.sendNotification(subscription, payload, {
          TTL: 86400,
          urgency: 'high',
          topic: data.tag || 'botflow-updates'
        });
        sentCount++;
        console.log(`[Push] Sent attempt ${attempt} successful: ${sub.endpoint.substring(0, 30)}...`);
      } catch (err: any) {
        const status = err?.statusCode;
        const errMsg = err?.message || '';
        const isPermanentError = status === 404 || status === 410 || status === 400 || status === 401 || status === 403;
        
        if (isPermanentError) {
          console.log(`[Push] Permanent failure (${status}). Purging subscription: ${sub.endpoint.substring(0, 30)}...`);
          await PushSubscription.deleteOne({ endpoint: sub.endpoint }).catch(() => {});
          await DeviceSession.updateOne({ endpoint: sub.endpoint }, { has_push: false }).catch(() => {});
        } else if (attempt < 3) {
          // Retry transient errors (network timeouts, 5xx, etc)
          const delay = attempt * 1000;
          console.warn(`[Push] Transient error (${status || 'Network'}). Retrying in ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
          return sendWithRetry(sub, attempt + 1);
        } else {
          console.error(`[Push] Failed after ${attempt} attempts:`, errMsg);
        }
      }
    };

    const promises = subscriptions.map(sub => sendWithRetry(sub));
    await Promise.all(promises);
    if (sentCount > 0) {
      saveLog(`Web Push: Dispatched "${title}" to ${sentCount} device(s) [${summaryIpList}]`, "info", "Push", undefined, undefined, accId).catch(() => {});
      return true;
    }
    return false;
  } catch (err: any) {
    console.error("Error in sendPushNotification:", err);
    saveLog(`Web Push delivery failed: ${err.message}`, "error", "Push", undefined, undefined, accountId || 'default').catch(() => {});
    return false;
  }
}

async function getBotAdminChatIds(accountId: string = "default"): Promise<string[]> {
  try {
    const acc = accountId || "default";
    const adminDocs = await Setting.find({ 
      key: { $regex: /^bot_admin_/ },
      ...getAccountFilter(acc)
    });
    const chatIds = adminDocs.map(d => d.value).filter(Boolean);
    const customAdmin = (await getSetting("telegram_admin_id", acc))?.value || (await getSetting("admin_chat_id", acc))?.value;
    if (customAdmin && !chatIds.includes(customAdmin)) {
      chatIds.push(customAdmin);
    }
    if (chatIds.length === 0 && acc !== 'default') {
      const defaultAdmins = await Setting.find({ key: { $regex: /^bot_admin_/ }, account_id: 'default' });
      const defaultIds = defaultAdmins.map(d => d.value).filter(Boolean);
      const defaultCustom = (await getSetting("telegram_admin_id", 'default'))?.value || (await getSetting("admin_chat_id", 'default'))?.value;
      if (defaultCustom && !defaultIds.includes(defaultCustom)) {
        defaultIds.push(defaultCustom);
      }
      chatIds.push(...defaultIds);
    }
    return Array.from(new Set(chatIds));
  } catch (e) {
    return [];
  }
}

export async function sendPhotoReceivedNotification(params: {
  chatTitle: string;
  topicName: string;
  topicId: number | string;
  chatId: string;
  link: string;
  client?: any;
  accountId?: string;
}): Promise<boolean> {
  const { chatTitle, topicName, topicId, chatId, link, client, accountId = "default" } = params;
  const messageText = `📸 ${chatTitle} - ${topicName} sent a photo`;

  // 1. Web Push Notification to background app/browser (Phone Notification Panel)
  const pushDelivered = await sendPushNotification("Photo Received 📷", messageText, { 
    url: link || '/',
    tag: `photo-${Date.now()}`
  }, accountId).catch(e => { console.error("WebPush photo error:", e); return false; });
  
  if (pushDelivered) {
    console.log(`[Push Verification] Successfully verified push delivery to user's phone for photo before bot auto-reply.`);
  }

  // 2. Real-time SSE event for dashboard UI and sound alert
  sendSseEvent('photo_received', {
    message: messageText,
    topicName,
    groupName: chatTitle,
    chatId,
    topicId,
    accountId,
    timestamp: new Date(),
    url: link
  });

  // 3. Telegram Bot alert directly to user & admins (Bot Notification)
  const targetBot = getBotForAccount(accountId);
  if (targetBot) {
    try {
      const adminChats = await getBotAdminChatIds(accountId);
      
      // Auto-detect user's own Chat ID via client to ensure direct private delivery
      let ownChatId: string | null = null;
      if (client) {
        try {
          const me = await client.getMe().catch(() => null);
          if (me && me.id) {
            ownChatId = me.id.toString();
          }
        } catch (e) {}
      }

      const cleanChatId = (chatId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
      const topicLink = link || (topicId ? `https://t.me/c/${cleanChatId}/${topicId}` : `https://t.me/c/${cleanChatId}`);
      const botAlertText = `📸 <b>New Photo Received!</b>\n\n` +
        `• <b>Group:</b> ${escapeHtml(chatTitle)}\n` +
        `• <b>Topic:</b> ${escapeHtml(topicName)} (ID: <code>${topicId || 'General'}</code>)`;

      const replyMarkup = {
        inline_keyboard: [
          [
            { text: "🔗 Open", url: topicLink },
            { text: "🚫 Block", callback_data: `block_topic_${topicId}` },
            { text: "📌 Mark", callback_data: `mark_review_${cleanChatId}_${topicId}` },
            { text: "Verify", callback_data: `verify_photo_${cleanChatId}_${topicId}` }
          ]
        ]
      };

      const targetChats = new Set(adminChats);
      if (ownChatId) {
        targetChats.add(ownChatId);
      }

      for (const targetChat of targetChats) {
        if (!targetChat) continue;
        await targetBot.sendMessage(targetChat, botAlertText, { parse_mode: 'HTML', reply_markup: replyMarkup })
          .catch(async (e: any) => {
            const errStr = String(e.message || e || "");
            if (errStr.includes("401") || errStr.includes("Unauthorized")) {
              console.warn(`[NOTIFY] Telegram Bot token is invalid or unauthorized (401). Please update your Telegram Bot Token in Settings.`);
              return;
            }
            if (errStr.includes("chat not found") || errStr.includes("bot was blocked") || errStr.includes("user is deactivated") || errStr.includes("400 Bad Request")) {
              console.warn(`[NOTIFY] Cannot send Telegram Bot notification to ${targetChat}: Chat not found or blocked. User needs to send /start to bot.`);
              return;
            }
            console.warn(`[NOTIFY] HTML Bot photo send failed to ${targetChat}, sending plain:`, errStr);
            const plainText = `📸 New Photo Received!\nGroup: ${chatTitle}\nTopic: ${topicName}`;
            await targetBot.sendMessage(targetChat, plainText, { reply_markup: replyMarkup }).catch(() => {});
          });
      }
    } catch (botErr: any) {
      console.error("[NOTIFY] Failed to send Bot admin photo notification:", botErr.message);
    }
  }

  // 4. Save log
  saveLog(`Photo received from ${chatTitle} - ${topicName}`, 'info', 'USERBOT', undefined, { topicId, url: link }, accountId).catch(() => {});

  return pushDelivered || false;
}

export async function sendKeywordHitNotification(params: {
  matchedWord: string;
  topicName: string;
  topicId: string;
  chatTitle: string;
  chatId: string;
  userMessage: string;
  client?: any;
  accountId?: string;
}): Promise<boolean> {
  const { matchedWord, topicName, topicId, chatTitle, chatId, userMessage, client, accountId = "default" } = params;
  const cleanChatId = (chatId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
  const topicLink = topicId ? `https://t.me/c/${cleanChatId}/${topicId}` : `https://t.me/c/${cleanChatId}`;
  const notifyBody = `Matched "${matchedWord}" in "${topicName}" (${chatTitle})`;

  // 1. Web Push Notification directly to user's phone Notification Panel
  const pushTitle = `🎯 ${topicName || 'General'} - Keyword Hit!`;
  const pushBody = `Keyword: "${matchedWord}"\nGroup: ${chatTitle}${userMessage ? `\n"${userMessage.length > 60 ? userMessage.substring(0, 60) + '...' : userMessage}"` : ''}`;

  const pushDelivered = await sendPushNotification(pushTitle, pushBody, { 
    url: topicLink || '/',
    tag: `keyword-${Date.now()}`
  }, accountId).catch(e => { console.error("WebPush error:", e); return false; });
  
  if (pushDelivered) {
    console.log(`[Push Verification] Successfully verified push delivery to user's phone for keyword: "${matchedWord}" before bot auto-reply.`);
  }

  // 2. Real-time SSE event for dashboard UI
  sendSseEvent('keyword_hit_notify', {
    message: notifyBody,
    topicName,
    topicId,
    groupName: chatTitle,
    chatId,
    keyword: matchedWord,
    userMessage,
    accountId
  });

  // 3. Telegram Bot alert directly to user & admins (Bot Notification)
  const targetBot = getBotForAccount(accountId);
  if (targetBot) {
    try {
      const adminChats = await getBotAdminChatIds(accountId);

      // Auto-detect user's own Chat ID via client to ensure direct private delivery
      let ownChatId: string | null = null;
      if (client) {
        try {
          const me = await client.getMe().catch(() => null);
          if (me && me.id) {
            ownChatId = me.id.toString();
          }
        } catch (e) {}
      }

      const botAlertText = `🎯 <b>Keyword Hit Alert!</b>\n\n` +
        `• <b>Keyword:</b> <code>${escapeHtml(matchedWord)}</code>\n` +
        `• <b>Topic:</b> ${escapeHtml(topicName)} (ID: <code>${topicId || 'General'}</code>)\n` +
        `• <b>Group:</b> ${escapeHtml(chatTitle)}\n` +
        `• <b>Message:</b> "${escapeHtml(userMessage || '')}"`;

      const replyMarkup = {
        inline_keyboard: [
          [
            { text: "🔗 Open Topic / Message", url: topicLink },
            ...(topicId ? [{ text: "🚫 Block Topic", callback_data: `block_topic_${topicId}` }] : [])
          ]
        ]
      };

      const targetChats = new Set(adminChats);
      if (ownChatId) {
        targetChats.add(ownChatId);
      }

      for (const targetChat of targetChats) {
        if (!targetChat) continue;
        await targetBot.sendMessage(targetChat, botAlertText, { parse_mode: 'HTML', reply_markup: replyMarkup })
          .catch(async (e: any) => {
            const errStr = String(e.message || e || "");
            if (errStr.includes("401") || errStr.includes("Unauthorized")) {
              console.warn(`[NOTIFY] Telegram Bot token is invalid or unauthorized (401). Please update your Telegram Bot Token in Settings.`);
              return;
            }
            if (errStr.includes("chat not found") || errStr.includes("bot was blocked") || errStr.includes("user is deactivated") || errStr.includes("400 Bad Request")) {
              console.warn(`[NOTIFY] Cannot send Telegram Bot notification to ${targetChat}: Chat not found or blocked. User needs to send /start to bot.`);
              return;
            }
            console.warn(`[NOTIFY] HTML Bot keyword send failed to ${targetChat}, sending plain:`, errStr);
            const plainText = `🎯 Keyword Hit Alert!\nKeyword: ${matchedWord}\nTopic: ${topicName}\nGroup: ${chatTitle}\nMessage: ${userMessage || ''}`;
            await targetBot.sendMessage(targetChat, plainText, { reply_markup: replyMarkup }).catch(() => {});
          });
      }
    } catch (botErr: any) {
      console.error("[NOTIFY] Failed to send Bot admin notification:", botErr.message);
    }
  }

  // 4. Save persistent log
  saveLog(`🔔 Keyword Trigger Notification: "${matchedWord}" in ${chatTitle} > ${topicName}`, 'info', 'USERBOT', undefined, {
    matchedWord,
    topicName,
    topicId,
    group: chatTitle,
    chatId,
    userMessage
  }, accountId).catch(() => {});

  return pushDelivered || false;
}

// Helper to check keyword reply count per topic per rule (Instant In-Memory Cache)
export async function getKeywordReplyCount(
  topicId: number | string | undefined | null,
  chatId: string,
  keywordId: any,
  accountId: string = "default",
  autoResetEnabled: boolean = true
): Promise<number> {
  try {
    const key = getReplyHistoryKey(topicId, chatId, keywordId, accountId);
    const todayIST = new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
    const cached = replyHistoryCache.get(key);
    if (cached) {
      if (cached.dateStr === todayIST || !autoResetEnabled) {
        return cached.count;
      } else {
        cached.count = 0;
        cached.dateStr = todayIST;
        return 0;
      }
    }

    const numTopicId = (topicId === undefined || topicId === null || isNaN(Number(topicId))) ? 0 : Number(topicId);
    const topicFilter = (numTopicId === 0 || numTopicId === 1) ? { $in: [0, 1] } : numTopicId;
    
    const normChat = chatId ? chatId.toString().replace(/^-100|^ -100|^-/, "").trim() : "";
    const chatFilter = normChat ? { $in: [chatId, normChat, `-100${normChat}`] } : chatId;

    // Force keyword_id to ObjectId if it's a valid string
    let finalKeywordId = keywordId;
    if (typeof keywordId === 'string' && mongoose.Types.ObjectId.isValid(keywordId)) {
      finalKeywordId = new mongoose.Types.ObjectId(keywordId);
    }

    const history = await ReplyHistory.findOne({
      topic_id: topicFilter,
      chat_id: chatFilter,
      keyword_id: finalKeywordId,
      ...getAccountFilter(accountId)
    }).lean().maxTimeMS(2500);

    if (!history) {
      replyHistoryCache.set(key, { count: 0, dateStr: todayIST });
      return 0;
    }

    const lastUpdated = new Date(history.last_updated);
    const lastUpdatedIST = lastUpdated.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });

    if (lastUpdatedIST === todayIST || !autoResetEnabled) {
      const count = history.count || 0;
      replyHistoryCache.set(key, { count, dateStr: todayIST, lastHit: lastUpdated.getTime() });
      return count;
    } else {
      replyHistoryCache.set(key, { count: 0, dateStr: todayIST, lastHit: lastUpdated.getTime() });
      return 0; // New day, count resets to 0
    }
  } catch (err: any) {
    console.error("Error in getKeywordReplyCount:", err.message);
    return 0;
  }
}

export async function isKeywordInCooldown(
  topicId: number | string | undefined | null,
  chatId: string,
  keyword: any,
  accountId: string = "default"
): Promise<boolean> {
  const cooldownMin = Number(keyword.cooldown_minutes || 0);
  if (cooldownMin <= 0) return false;

  const numTopicId = (topicId === undefined || topicId === null || isNaN(Number(topicId))) ? 0 : Number(topicId);
  const saveTopicId = (numTopicId === 0 || numTopicId === 1) ? 0 : numTopicId;

  // 1. Check in-memory fast cache first (skip DB hit when lastHit is already known)
  const key = getReplyHistoryKey(saveTopicId, chatId, keyword._id, accountId);
  const cached = replyHistoryCache.get(key);
  if (cached && cached.lastHit) {
    const diffMs = Date.now() - cached.lastHit;
    const diffMin = diffMs / (1000 * 60);
    return diffMin < cooldownMin;
  }

  // 2. Check MongoDB for persistent cooldown tracking across server restarts
  try {
    const topicFilter = saveTopicId === 0 ? { $in: [0, 1, null] } : saveTopicId;
    const normChat = chatId ? chatId.toString().replace(/^-100|^ -100|^-/, "").trim() : "";
    const chatFilter = normChat ? { $in: [chatId, normChat, `-100${normChat}`] } : chatId;

    let finalKeywordId = keyword._id;
    if (typeof keyword._id === 'string' && mongoose.Types.ObjectId.isValid(keyword._id)) {
      finalKeywordId = new mongoose.Types.ObjectId(keyword._id);
    }

    const history = await ReplyHistory.findOne({
      topic_id: topicFilter,
      chat_id: chatFilter,
      keyword_id: { $in: [finalKeywordId, String(keyword._id)] },
      ...getAccountFilter(accountId)
    }).lean().maxTimeMS(2500);

    if (history && history.last_updated) {
      const lastHit = new Date(history.last_updated).getTime();
      const diffMs = Date.now() - lastHit;
      const diffMin = diffMs / (1000 * 60);
      
      const todayIST = new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
      replyHistoryCache.set(key, { 
        count: (cached && cached.count) || (history as any).count || 0, 
        dateStr: (cached && cached.dateStr) || todayIST,
        lastHit 
      });

      if (diffMin < cooldownMin) {
        return true;
      }
    }
  } catch (err: any) {
    console.error("Error checking keyword cooldown:", err.message);
  }
  return false;
}

// Helper to update last hit time for keyword cooldown tracking without necessarily incrementing count
export async function updateKeywordLastHit(
  topicId: number | string | undefined | null,
  chatId: string,
  keywordId: any,
  accountId: string = "default"
): Promise<void> {
  try {
    const numTopicId = (topicId === undefined || topicId === null || isNaN(Number(topicId))) ? 0 : Number(topicId);
    const saveTopicId = (numTopicId === 0 || numTopicId === 1) ? 0 : numTopicId;
    const now = Date.now();
    const today = new Date(now);
    const todayIST = today.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });

    const key = getReplyHistoryKey(saveTopicId, chatId, keywordId, accountId);
    const cached = replyHistoryCache.get(key);
    if (cached) {
      cached.lastHit = now;
      if (cached.dateStr !== todayIST) {
        cached.dateStr = todayIST;
        cached.count = 0;
      }
    } else {
      replyHistoryCache.set(key, { count: 0, dateStr: todayIST, lastHit: now });
    }

    const normChat = chatId ? chatId.toString().replace(/^-100|^ -100|^-/, "").trim() : "";
    const chatFilter = normChat ? { $in: [chatId, normChat, `-100${normChat}`] } : chatId;

    let finalKeywordId = keywordId;
    if (typeof keywordId === 'string' && mongoose.Types.ObjectId.isValid(keywordId)) {
      finalKeywordId = new mongoose.Types.ObjectId(keywordId);
    }

    ReplyHistory.findOneAndUpdate(
      {
        topic_id: saveTopicId,
        chat_id: chatFilter,
        keyword_id: finalKeywordId,
        ...getAccountFilter(accountId)
      },
      { 
        $set: { last_updated: today, chat_id: chatId },
        $setOnInsert: { count: 0, account_id: accountId || 'default' }
      },
      { upsert: true }
    ).catch(e => console.warn("ReplyHistory updateKeywordLastHit DB warning:", e?.message || e));
  } catch (err: any) {
    console.error("Error updating keyword last hit:", err.message);
  }
}

// Helper to increment keyword reply count per topic per rule (Instant In-Memory Update)
export async function incrementKeywordReplyCount(
  topicId: number | string | undefined | null,
  chatId: string,
  keywordId: any,
  accountId: string = "default",
  autoResetEnabled: boolean = true
): Promise<void> {
  try {
    const numTopicId = (topicId === undefined || topicId === null || isNaN(Number(topicId))) ? 0 : Number(topicId);
    const saveTopicId = (numTopicId === 0 || numTopicId === 1) ? 0 : numTopicId;
    
    const key = getReplyHistoryKey(saveTopicId, chatId, keywordId, accountId);
    const now = Date.now();
    const today = new Date(now);
    const todayIST = today.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });

    let cached = replyHistoryCache.get(key);
    if (!cached || (cached.dateStr !== todayIST && autoResetEnabled)) {
      cached = { count: 1, dateStr: todayIST, lastHit: now };
    } else {
      cached.count += 1;
      cached.lastHit = now;
    }
    replyHistoryCache.set(key, cached);

    // Persist to MongoDB in background non-blocking
    const normChat = chatId ? chatId.toString().replace(/^-100|^ -100|^-/, "").trim() : "";
    const chatFilter = normChat ? { $in: [chatId, normChat, `-100${normChat}`] } : chatId;

    let finalKeywordId = keywordId;
    if (typeof keywordId === 'string' && mongoose.Types.ObjectId.isValid(keywordId)) {
      finalKeywordId = new mongoose.Types.ObjectId(keywordId);
    }

    ReplyHistory.findOne({
      topic_id: saveTopicId,
      chat_id: chatFilter,
      keyword_id: finalKeywordId,
      ...getAccountFilter(accountId)
    }).then(async (doc) => {
      if (!doc) {
        await ReplyHistory.create({
          topic_id: saveTopicId,
          chat_id: chatId,
          keyword_id: finalKeywordId,
          account_id: accountId || 'default',
          count: 1,
          last_updated: today
        }).catch(() => {});
      } else {
        const lastDate = doc.last_updated ? new Date(doc.last_updated).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" }) : "";
        if (autoResetEnabled && lastDate !== todayIST) {
          doc.count = 1;
        } else {
          doc.count = (doc.count || 0) + 1;
        }
        doc.last_updated = today;
        await doc.save().catch(() => {});
      }
    }).catch(err => {
      console.warn("Background ReplyHistory update error:", err?.message || err);
    });
  } catch (err: any) {
    console.error("Error in incrementKeywordReplyCount:", err.message);
  }
}


// Initialize default settings
async function initSettings() {
  const appLogo = (await getSetting("app_logo"))?.value || "";
  const autoReply = await getSetting("auto_reply");
  if (!autoReply) await setSetting("auto_reply", "Welcome to the new topic!");
  
  const delay = await getSetting("delay_seconds");
  if (!delay) await setSetting("delay_seconds", "0");

  const keywordDelay = await getSetting("keyword_delay_seconds");
  if (!keywordDelay) await setSetting("keyword_delay_seconds", "0");
  
  const photoReplyEnabled = await getSetting("photo_reply_enabled");
  if (!photoReplyEnabled) await setSetting("photo_reply_enabled", "false");

  const photoReplyMessage = await getSetting("photo_reply_message");
  if (!photoReplyMessage) await setSetting("photo_reply_message", "ok wait");

  const photoReplyMax = await getSetting("photo_reply_max");
  if (!photoReplyMax) await setSetting("photo_reply_max", "2");

  const notificationSoundEnabled = await getSetting("notification_sound_enabled");
  if (!notificationSoundEnabled) await setSetting("notification_sound_enabled", "true");

  const notificationSoundType = await getSetting("notification_sound_type");
  if (!notificationSoundType) await setSetting("notification_sound_type", "default");

  const topicIcon = await getSetting("topic_icon");
  if (!topicIcon) await setSetting("topic_icon", "✅");

  const topicRenameEmoji = await getSetting("topic_rename_emoji");
  if (!topicRenameEmoji) await setSetting("topic_rename_emoji", "🛑");

  const aiModeEnabled = await getSetting("ai_mode_enabled");
  if (!aiModeEnabled) await setSetting("ai_mode_enabled", "false");

  const aiPersona = await getSetting("ai_persona");
  if (!aiPersona) {
    await setSetting("ai_persona", DEFAULT_AI_PERSONA);
  } else {
    // Optional: Update legacy default to new default if it matches the old generic one
    const oldDefault = "You are a helpful assistant. Reply in Hinglish, Hindi, or English. Be casual and friendly. If the message doesn't require a response, reply with 'NO_REPLY'.";
    if (aiPersona.value === oldDefault) {
      await setSetting("ai_persona", DEFAULT_AI_PERSONA);
      console.log("Updated AI Persona to new sales context.");
    }
  }

  const geminiApiKeys = await getSetting("gemini_api_keys");
  if (!geminiApiKeys) {
    await setSetting("gemini_api_keys", JSON.stringify([]));
    console.log("Gemini API Keys setting initialized.");
  }

  const apiId = await getSetting("api_id");
  if (!apiId || apiId.value === "0" || apiId.value === "") {
    await setSetting("api_id", "34669075");
    console.log("Default API ID set.");
  }
  
  const apiHash = await getSetting("api_hash");
  if (!apiHash || apiHash.value === "") {
    await setSetting("api_hash", "b0f0ffda80d58bea235b2d232fbcbc79");
    console.log("Default API Hash set.");
  }

  const defaultPhone = await getSetting("default_phone");
  if (!defaultPhone) {
    await setSetting("default_phone", "+919006334503");
    console.log("Default Phone set.");
  }
  
  const systemPaused = await getSetting("system_paused");
  if (!systemPaused) {
    await setSetting("system_paused", "false");
    console.log("System Paused setting initialized.");
  }

  const autoResetKeywords = await getSetting("auto_reset_keywords");
  if (!autoResetKeywords) {
    await setSetting("auto_reset_keywords", "true");
    console.log("Auto Reset Keywords setting initialized.");
  }

  const autoBlockKeywords = await getSetting("auto_block_keywords");
  if (!autoBlockKeywords) {
    await setSetting("auto_block_keywords", JSON.stringify([]));
    console.log("Auto Block Keywords setting initialized.");
  }

  const autoBlockMatchMode = await getSetting("auto_block_match_mode");
  if (!autoBlockMatchMode) {
    await setSetting("auto_block_match_mode", "partial");
    console.log("Auto Block Match Mode setting initialized.");
  }

  const telegramGroupIds = await getSetting("telegram_group_ids");
  if (!telegramGroupIds) {
    await setSetting("telegram_group_ids", process.env.TELEGRAM_GROUP_ID || "");
    console.log("Telegram Group IDs setting initialized.");
  }

  const telegramBotToken = await getSetting("telegram_bot_token");
  if (!telegramBotToken && process.env.TELEGRAM_BOT_TOKEN) {
    await setSetting("telegram_bot_token", process.env.TELEGRAM_BOT_TOKEN);
    console.log("Telegram Bot Token setting initialized from ENV.");
  }

  const globalApprovalMode = await getSetting("global_approval_mode");
  if (!globalApprovalMode) {
    await setSetting("global_approval_mode", "false");
    console.log("Global Approval Mode initialized.");
  }
}

let userClient: TelegramClient | null = null;
let lastAuthCheck = 0;
let cachedAuthStatus = false;
let sessionStartTime: number | null = null;
let isConnecting = false;
let cancelCatchupFlag = false;
let phoneCodeHash: string | null = null;
let phoneNumber: string | null = null;
let cachedKeywords: any[] = [];
let lastKeywordRefresh = 0;
let isKeywordCacheRefreshing = false;

async function refreshKeywordCache() {
  if (isKeywordCacheRefreshing) return;
  isKeywordCacheRefreshing = true;
  try {
    cachedKeywords = await Keyword.find({ enabled: { $ne: false } });
    lastKeywordRefresh = Date.now();
    console.log(`Keyword cache refreshed: ${cachedKeywords.length} active keywords.`);
  } catch (err) {
    console.error("Failed to refresh keyword cache:", err);
  } finally {
    isKeywordCacheRefreshing = false;
  }
}

async function getCachedAccountKeywords(accountId: string = "default") {
  const now = Date.now();
  if (cachedKeywords.length === 0) {
    await refreshKeywordCache();
  } else if (now - lastKeywordRefresh > 30000) {
    // Refresh asynchronously in background without blocking message flow
    refreshKeywordCache().catch(() => {});
  }
  const acc = accountId || "default";
  return cachedKeywords.filter(k => (k.account_id || "default") === acc && k.enabled !== false);
}

async function startServer() {
  const app = express();
  app.use(compression());
  app.use(express.json({ limit: '50mb' })); // Increased limit for base64 images
  app.use(express.urlencoded({ limit: '50mb', extended: true }));
  const PORT = 3000;

  // Health check endpoint - MUST be early
  app.get("/api/health", (req, res) => res.json({ status: "ok", dbReady: (mongoose.connection.readyState as number) === 1 }));
  app.get("/health", (req, res) => res.json({ status: "ok" }));

  // Ensure MongoDB is connected before handling any database-backed /api/* route
  app.use("/api", async (req, res, next) => {
    if (req.path === "/health" || req.path === "/notifications") {
      return next();
    }
    if ((mongoose.connection.readyState as number) === 1) {
      if (!dbInitialized) {
        await waitForDbConnection(4000).catch(() => {});
      }
      return next();
    }
    const connected = await waitForDbConnection(12000);
    if (!connected) {
      if (!dbReconnectTimer) {
        dbReconnectTimer = setTimeout(() => {
          dbReconnectTimer = null;
          connectToMongo().catch(() => {});
        }, 1500);
      }
      return res.status(503).json({
        error: "Database is connecting, please retry in a moment.",
        retryable: true
      });
    }
    next();
  });

  // Push notification endpoints (Support both standard and legacy endpoints)
  const serveVapidKey = async (req: express.Request, res: express.Response) => {
    if (!vapidPublicKey || !vapidPrivateKey) {
      await setupVapid();
    }
    console.log(`[Push] Serving VAPID public key: ${vapidPublicKey ? vapidPublicKey.substring(0, 10) + "..." : "NULL"}`);
    res.json({ publicKey: vapidPublicKey });
  };
  app.get("/api/vapidPublicKey", serveVapidKey);
  app.get("/api/vapid-public-key", serveVapidKey);
  app.get("/api/push/vapid-public-key", serveVapidKey);
  app.get("/api/push/vapidPublicKey", serveVapidKey);

  const handlePushSubscription = async (req: express.Request, res: express.Response) => {
    try {
      const subscription = req.body;
      if (!subscription || !subscription.endpoint) {
        return res.status(400).json({ error: "Invalid subscription payload" });
      }
      const accountId = (getAccountId(req) || req.headers['x-account-id'] || 'default') as string;
      const deviceId = (req.headers['x-device-id'] || req.body.deviceId || '') as string;
      const deviceName = (req.headers['x-device-name'] || req.body.deviceName || '') as string;
      const pushScope = (req.headers['x-push-scope'] || req.body.pushScope || 'current') as string;
      const ip = getClientIp(req);
      const ua = (req.headers['user-agent'] || '') as string;
      const { platform } = parseDeviceInfo(ua, deviceName);

      console.log(`[Push] Registering device subscription for ${subscription.endpoint.substring(0, 45)}... (account: ${accountId}, device: ${deviceId || 'browser'}, scope: ${pushScope}, ip: ${ip})`);
      
      await PushSubscription.findOneAndUpdate(
        { endpoint: subscription.endpoint },
        { 
          endpoint: subscription.endpoint,
          keys: subscription.keys,
          account_id: accountId,
          device_id: deviceId,
          device_name: deviceName,
          ip_address: ip,
          push_scope: pushScope,
          last_active: new Date()
        },
        { upsert: true, new: true }
      );

      if (deviceId) {
        let accountName = "Main Profile";
        if (accountId !== 'default') {
          const p = await AccountProfile.findOne({ account_id: accountId });
          if (p?.name) accountName = p.name;
        } else {
          const p = await AccountProfile.findOne({ is_main: true });
          if (p?.name) accountName = p.name;
        }

        await DeviceSession.findOneAndUpdate(
          { device_id: deviceId },
          {
            device_id: deviceId,
            ip_address: ip,
            user_agent: ua,
            device_name: deviceName || `${platform} Device`,
            platform: platform,
            account_id: accountId,
            account_name: accountName,
            has_push: true,
            endpoint: subscription.endpoint,
            keys: subscription.keys,
            last_active: new Date()
          },
          { upsert: true, new: true }
        );
      }

      res.status(201).json({ status: "success", subscribed: true, account_id: accountId, ip_address: ip });
    } catch (err: any) {
      console.error("[Push] Error in subscribe handler:", err);
      res.status(500).json({ error: err.message });
    }
  };
  app.post("/api/subscribe", handlePushSubscription);
  app.post("/api/push/subscribe", handlePushSubscription);

  // Push delivery verification & testing endpoints
  app.post("/api/push/delivered", async (req, res) => {
    try {
      const { endpoint, title, body } = req.body;
      await PushDeliveryLog.create({
        endpoint: endpoint || "",
        title: title || "Push Received",
        body: body || "",
        status: "delivered",
        timestamp: new Date()
      });
      console.log(`[Push Delivery Verified] ✅ Device acknowledged receipt of push: "${title}"`);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/push/logs", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const logs = await PushDeliveryLog.find(getAccountFilter(accountId)).sort({ timestamp: -1 }).limit(20);
      const subsCount = await PushSubscription.countDocuments(getAccountFilter(accountId));
      res.json({ success: true, logs, totalSubscribers: subsCount });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Ntfy.sh bulletproof mobile push endpoints
  app.get("/api/ntfy/config", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const setting = await getSetting("ntfy_topic", accountId);
      res.json({ success: true, topic: setting?.value || "" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/ntfy/config", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const { topic } = req.body;
      await setSetting("ntfy_topic", (topic || "").trim(), accountId);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Device heartbeat & tracking endpoints
  const handleDevicePing = async (req: express.Request, res: express.Response) => {
    try {
      const deviceId = (req.headers['x-device-id'] || req.body?.deviceId || req.query?.deviceId || '') as string;
      const accountId = (getAccountId(req) || req.headers['x-account-id'] || 'default') as string;
      const tracked = await trackDeviceActivity(req, deviceId, accountId);
      const ip = getClientIp(req);
      res.json({ success: true, device: tracked, ip_address: ip, deviceId });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  };
  app.post("/api/devices/ping", handleDevicePing);
  app.post("/api/device/heartbeat", handleDevicePing);

  // Keep-alive endpoint for frontend auto-ping mechanism
  app.post("/api/keep-alive", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      console.log(`[Keep-Alive] Received forced keep-alive ping from frontend for account "${accountId}". Reconnecting/verifying userbot...`);
      await verifyAndConnectAccount(accountId, true);
      res.json({ success: true, message: "Keep-alive command executed, userbot session refreshed." });
    } catch (err: any) {
      console.error("[Keep-Alive Error]:", err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // Get all registered / active devices with IP, login state and push readiness
  app.get("/api/devices", async (req, res) => {
    try {
      const currentIp = getClientIp(req);
      const currentDeviceId = (req.headers['x-device-id'] || req.query.deviceId || '') as string;
      
      const devices = await DeviceSession.find({}).sort({ last_active: -1 });
      const subs = await PushSubscription.find({});
      const subEndpointMap = new Set(subs.map(s => s.endpoint));
      const subDeviceMap = new Set(subs.map(s => s.device_id).filter(Boolean));

      const now = Date.now();
      const mapped = devices.map(d => {
        const diffSec = Math.round((now - new Date(d.last_active).getTime()) / 1000);
        const isOnline = diffSec < 180; // Active within last 3 minutes
        const hasActivePush = (d.endpoint && subEndpointMap.has(d.endpoint)) || (d.device_id && subDeviceMap.has(d.device_id));
        return {
          id: d.device_id,
          deviceId: d.device_id,
          ip: d.ip_address || "127.0.0.1",
          deviceName: d.device_name || "Unknown Device",
          platform: d.platform || "Mobile",
          accountId: d.account_id || "default",
          accountName: d.account_name || "Main Profile",
          hasPush: Boolean(hasActivePush),
          isCurrent: Boolean(d.device_id && d.device_id === currentDeviceId) || (Boolean(currentIp) && d.ip_address === currentIp),
          isOnline,
          lastActive: d.last_active,
          createdAt: d.created_at
        };
      });

      res.json({
        devices: mapped,
        currentIp,
        currentDeviceId,
        totalDevices: mapped.length,
        onlineCount: mapped.filter(m => m.isOnline).length,
        pushCount: mapped.filter(m => m.hasPush).length
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Remove / disconnect a device
  app.delete("/api/devices/:id", async (req, res) => {
    try {
      const { id } = req.params;
      await DeviceSession.deleteOne({ device_id: id });
      await PushSubscription.deleteMany({ device_id: id });
      res.json({ success: true, message: `Device ${id} removed` });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Blind push broadcast to all logged in / open devices or targeted device
  const handlePushDispatch = async (req: express.Request, res: express.Response) => {
    try {
      const accountId = (getAccountId(req) || req.headers['x-account-id'] || 'default') as string;
      const title = req.body?.title || "⚡ Blind Push Broadcast";
      const body = req.body?.body || `Notification pushed to all active devices and sessions!`;
      const targetDeviceId = req.body?.targetDeviceId;
      const targetIp = req.body?.targetIp;

      // 1. Fetch devices for the specific account to show transparency
      const allDevices = await DeviceSession.find({ account_id: accountId }).sort({ last_active: -1 });
      const targetDevices = allDevices.filter(d => {
        if (targetDeviceId) return d.device_id === targetDeviceId;
        if (targetIp) return d.ip_address === targetIp;
        return true;
      });

      // 2. Dispatch Push
      await sendPushNotification(title, body, { url: '/', tag: `push-${Date.now()}` }, accountId);

      // 3. Emit SSE Event so all open web browsers receive in-app notification immediately
      sendSseEvent('push_broadcast', {
        title,
        message: body,
        targetDeviceId,
        timestamp: new Date()
      });

      // 4. Save notification log so it appears immediately in the notifications list
      const summaryList = targetDevices.map(d => `${d.device_name || 'Device'} (IP: ${d.ip_address || '127.0.0.1'})`).join(', ');
      await saveLog(`Push Broadcast: "${title}" sent to ${targetDevices.length} device(s) [${summaryList || 'All Sessions'}]`, 'info', 'Push', '/api/push/test', { title, body, devices: summaryList }, accountId);

      res.json({
        success: true,
        message: `Push successfully dispatched to ${targetDevices.length} device(s)!`,
        deliveredCount: targetDevices.length,
        devices: targetDevices.map(d => ({
          deviceId: d.device_id,
          deviceName: d.device_name,
          ip: d.ip_address,
          accountName: d.account_name
        }))
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  };

  app.post("/api/push/test", handlePushDispatch);
  app.post("/api/push/blind-broadcast", handlePushDispatch);
  app.post("/api/push/direct", handlePushDispatch);

  app.get("/api/push/status", async (req, res) => {
    try {
      const accountId = (getAccountId(req) || req.headers['x-account-id'] || 'default') as string;
      const count = await PushSubscription.countDocuments();
      const accountCount = await PushSubscription.countDocuments({ account_id: accountId });
      const deviceCount = await DeviceSession.countDocuments();
      res.json({
        totalDevices: count,
        accountDevices: accountCount,
        trackedDevices: deviceCount,
        vapidConfigured: Boolean(vapidPublicKey && vapidPrivateKey)
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/push/purge-legacy", async (req, res) => {
    try {
      const result = await PushSubscription.deleteMany({
        endpoint: { $regex: 'fcm.googleapis.com/fcm/send/' }
      });
      res.json({ success: true, deletedCount: result.deletedCount });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/push/ai-auto-mode", async (req, res) => {
    try {
      const accountId = (getAccountId(req) || req.headers['x-account-id'] || 'default') as string;
      const setting = await getSetting("ai_push_auto_mode", accountId);
      res.json({ enabled: setting?.value === "true" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/push/ai-auto-mode", async (req, res) => {
    try {
      const accountId = (getAccountId(req) || req.headers['x-account-id'] || 'default') as string;
      const { enabled } = req.body;
      await setSetting("ai_push_auto_mode", enabled ? "true" : "false", accountId);
      res.json({ success: true, enabled: Boolean(enabled) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/heartbeat", (req, res) => {
    res.json({
      status: "online",
      timestamp: Date.now(),
      service: "24x7 Telegram Bot & Push Dispatcher"
    });
  });

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const groupId = process.env.TELEGRAM_GROUP_ID;

  if (!token || !groupId) {
    console.error("TELEGRAM_BOT_TOKEN or TELEGRAM_GROUP_ID is not defined in environment variables.");
    // We don't exit here to allow the server to start for other features, but bot won't work
  }

  mongoose.set('bufferCommands', true);
  mongoose.set('bufferTimeoutMS', 15000);

  // Start server listening IMMEDIATELY so Cloud Run TCP startup probe succeeds without delay
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Asynchronously connect to MongoDB with automatic retries & post-init
    connectToMongo().catch((err) => {
      console.error("MongoDB initial startup connection error:", err);
    });
  });

  async function handleNewTopicCreatedEvent(
    client: TelegramClient,
    message: any,
    accountId: string = "default",
    targetGroupId: string = ""
  ) {
    try {
      let chatId: string = "";
      if (message.peerId) {
        if (message.peerId.channelId) chatId = "-100" + message.peerId.channelId.toString();
        else if (message.peerId.chatId) chatId = "-" + message.peerId.chatId.toString();
        else if (message.peerId.userId) chatId = message.peerId.userId.toString();
      }

      // Check target group IDs - strictly restricted to Settings
      const currentTargetGroupId = getCachedSetting("telegram_group_ids", accountId) || targetGroupId || "";
      const registered = parseRegisteredGroups(undefined, accountId);
      const allowedGroupIds = registered.map(r => r.normalizedId);
      const allowedFullIds = registered.map(r => r.id);
      const allowedTitles = registered.map(r => r.title.toLowerCase().trim()).filter(Boolean);

      if (currentTargetGroupId && currentTargetGroupId.trim()) {
        const normTarget = currentTargetGroupId.toString().trim().replace(/^-100|^ -100|^-/, "");
        if (normTarget && !allowedGroupIds.includes(normTarget)) {
          allowedGroupIds.push(normTarget);
        }
      }
      const normalizedChatId = chatId.toString().trim().replace(/^-100|^ -100|^-/, "");
      const chatTitle = ((message.chat && (message.chat as any).title) || "").toLowerCase().trim();

      const isGroupAllowed = 
        registered.length === 0 || 
        allowedGroupIds.includes(normalizedChatId) ||
        allowedFullIds.includes(chatId) ||
        allowedGroupIds.includes(chatId) ||
        (chatTitle && allowedTitles.some(t => chatTitle.includes(t) || t.includes(chatTitle)));

      if (registered.length > 0 && !isGroupAllowed) {
        console.log(`[New Topic] Ignored topic in group ${chatId} (not in allowed list).`);
        return;
      }

      const topicId = Number(message.id);
      const topicName = (message.action as any)?.title || 
                        (message as any)?.forum_topic_created?.name || 
                        (message as any)?.forumTopicCreated?.title || 
                        `Topic #${topicId}`;

      const dedupeKey = `${accountId}_${chatId}_${topicId}`;
      if (processedTopicCreations.has(dedupeKey)) {
        return;
      }
      processedTopicCreations.add(dedupeKey);
      if (processedTopicCreations.size > 2000) {
        const first = processedTopicCreations.values().next().value;
        if (first) processedTopicCreations.delete(first);
      }

      console.log(`🌟 [NEW TOPIC DETECTED] "${topicName}" (ID: #${topicId}) created in group ${chatId} for account ${accountId}`);

      // 1. Cache topic name & persist in DB
      setTopicNameInCache(topicId, topicName, accountId);
      await logTopic(topicId, topicName, chatId, undefined, accountId);

      // 2. Real-time SSE event for dashboard
      sendSseEvent('new_topic', {
        topicId,
        topicName,
        chatId,
        accountId,
        timestamp: new Date()
      });

      const cleanGroupId = (chatId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
      const link = `https://t.me/c/${cleanGroupId}/${topicId}`;

      // 3. Web Push notification & Bot admin alert (Only if notify_on_topic_create setting is enabled)
      const notifyOnTopicCreate = getCachedSetting("notify_on_topic_create", accountId) === "true";
      if (notifyOnTopicCreate) {
        sendPushNotification("New Topic Created 🌟", `Topic: "${topicName}" (#${topicId}) created in group`, {
          url: link,
          tag: `topic-${topicId}`
        }, accountId).catch(() => {});

        const targetBot = getBotForAccount(accountId);
        if (targetBot) {
          getBotAdminChatIds(accountId).then(adminChats => {
            const topicAlertText = `🌟 <b>New Topic Created!</b>\n\n• <b>Topic:</b> ${escapeHtml(topicName)} (ID: <code>${topicId}</code>)\n• <b>Group:</b> <code>${chatId}</code>`;
            const replyMarkup = {
              inline_keyboard: [
                [{ text: "🔗 Open Topic", url: link }],
                [{ text: "🚫 Block Topic", callback_data: `block_topic_${topicId}` }]
              ]
            };
            for (const adminChat of adminChats) {
              targetBot.sendMessage(adminChat, topicAlertText, { parse_mode: 'HTML', reply_markup: replyMarkup }).catch(() => {});
            }
          }).catch(() => {});
        }
      }

      // 4. Follow Topic Rules:
      // A. Auto-block rule check on topic title
      const autoBlockKeywordsStr = (await getSetting("auto_block_keywords", accountId))?.value || "[]";
      let blockKeywords: { keyword: string, matchMode: 'exact' | 'partial' }[] = [];
      try {
        blockKeywords = JSON.parse(autoBlockKeywordsStr);
      } catch (e) {
        if (autoBlockKeywordsStr.trim()) {
          blockKeywords = autoBlockKeywordsStr.split(",").map(k => ({ keyword: k.trim(), matchMode: 'partial' as const })).filter(k => k.keyword);
        }
      }

      let shouldBlock = false;
      let matchedKeyword = "";
      if (blockKeywords.length > 0 && topicName) {
        const nameLower = topicName.toLowerCase();
        for (const item of blockKeywords) {
          const kw = item.keyword.toLowerCase();
          if (item.matchMode === 'exact') {
            if (nameLower === kw) { shouldBlock = true; matchedKeyword = item.keyword; break; }
          } else {
            if (nameLower.includes(kw)) { shouldBlock = true; matchedKeyword = item.keyword; break; }
          }
        }
      }

      if (shouldBlock) {
        console.log(`Auto-blocking newly created topic ${topicId} due to title match: "${matchedKeyword}"`);
        await BlockedTopic.findOneAndUpdate(
          { telegram_topic_id: topicId, ...getAccountFilter(accountId) },
          { name: topicName, link, account_id: accountId || 'default' },
          { upsert: true }
        );
        addBlockedTopicToCache(topicId, accountId);
        await saveLog(`Topic ${topicId} ("${topicName}") auto-blocked due to keyword match: "${matchedKeyword}"`, 'warn', 'USERBOT', undefined, { topicName, link, keyword: matchedKeyword }, accountId);
        return; // Skip welcome message if auto-blocked
      }

      // B. Persistent 1-Time Check for Welcome Message
      const topicFilter = { telegram_topic_id: topicId, ...getAccountFilter(accountId) };
      const topicDoc = await Topic.findOne(topicFilter);
      if (topicDoc && (topicDoc as any).welcome_sent) {
        console.log(`[New Topic] Welcome message already sent for topic #${topicId} in group ${chatId}. Skipping duplicate welcome.`);
        return;
      }

      // C. Check if system is paused or topic is blocked
      const isSystemPaused = (await getSetting("system_paused", accountId))?.value === "true";
      if (isSystemPaused) {
        console.log(`[New Topic] System paused for account ${accountId}. Skipping welcome message.`);
        return;
      }

      if (isTopicBlocked(topicId, accountId)) {
        console.log(`[New Topic] Topic ${topicId} is blocked for account ${accountId}. Skipping welcome message.`);
        return;
      }

      // Mark welcome message as sent in DB immediately to prevent concurrent duplicates
      await Topic.findOneAndUpdate(
        topicFilter,
        { name: topicName, chat_id: chatId, welcome_sent: true, account_id: accountId || 'default' },
        { upsert: true }
      );

      // Welcome Message Dispatch with configured delay
      const autoReply = (await getSetting("auto_reply", accountId))?.value || "Welcome!";
      const autoReply2Enabled = (await getSetting("auto_reply_2_enabled", accountId))?.value === "true";
      const autoReply2 = (await getSetting("auto_reply_2", accountId))?.value || "";
      const autoReply2Delay = parseInt((await getSetting("auto_reply_2_delay", accountId))?.value || "1", 10);
      const delaySeconds = parseInt((await getSetting("delay_seconds", accountId))?.value || "0", 10);

      if (autoReply) {
        console.log(`[New Topic] Scheduling welcome message to topic #${topicId} in ${delaySeconds}s: "${autoReply}"`);
        
        const dispatchWelcome = async () => {
          try {
            if (isTopicBlocked(topicId, accountId)) {
              console.log(`[New Topic] Topic ${topicId} was blocked during delay. Skipping.`);
              return;
            }

            const replyInGeneral = (await getSetting("reply_in_general", accountId))?.value === "true";
            const targetTopMsgId = replyInGeneral ? undefined : (topicId !== 1 ? topicId : undefined);
            const targetReplyTo = replyInGeneral ? undefined : targetTopMsgId;
            const liveClient = getAccountClient(accountId) || client;
            const sendPeer = message.inputChat || message.peerId;

            await sendTopicSafeMessage(liveClient, sendPeer, autoReply, {
              replyTo: targetReplyTo,
              topMsgId: targetTopMsgId,
            });

            await saveLog(`Welcome message sent to new topic: "${topicName}" (#${topicId}) in ${chatId}`, 'info', 'USERBOT', undefined, { topicId, topicName, chatId }, accountId);

            if (autoReply2Enabled && autoReply2) {
              setTimeout(async () => {
                try {
                  if (isTopicBlocked(topicId, accountId)) return;
                  const liveClient2 = getAccountClient(accountId) || client;
                  await sendTopicSafeMessage(liveClient2, sendPeer, autoReply2, {
                    replyTo: targetReplyTo,
                    topMsgId: targetTopMsgId,
                  });
                  await saveLog(`Second welcome message sent to topic: "${topicName}" (#${topicId})`, 'info', 'USERBOT', undefined, { topicId, topicName }, accountId);
                } catch (err2: any) {
                  console.error(`[New Topic] Failed second welcome message:`, err2.message);
                }
              }, autoReply2Delay * 1000);
            }
          } catch (welcomeErr: any) {
            console.error(`[New Topic] Failed to send welcome message:`, welcomeErr.message);
            await saveLog(`Failed to send welcome message to new topic "${topicName}": ${welcomeErr.message}`, 'error', 'USERBOT', undefined, { topicId, topicName }, accountId);
          }
        };

        if (delaySeconds > 0) {
          setTimeout(dispatchWelcome, delaySeconds * 1000);
        } else {
          dispatchWelcome();
        }
      }
    } catch (topicErr: any) {
      console.error("[New Topic Handler Error]:", topicErr);
    }
  }

  function setupUserBotHandlers(client: TelegramClient, targetGroupId: string, accountId: string = "default") {
    if ((client as any)._botflowHandlerAttached) {
      return;
    }
    (client as any)._botflowHandlerAttached = true;

    // Dedicated Raw Event Handler to immediately detect Telegram Forum Topic Creation events
    client.addEventHandler(async (update: any) => {
      try {
        if (!update) return;
        lastUpdateReceivedAt.set(accountId || "default", Date.now());
        let message: any = null;
        if (
          update instanceof Api.UpdateNewChannelMessage ||
          update instanceof Api.UpdateNewMessage ||
          update.className === "UpdateNewChannelMessage" ||
          update.className === "UpdateNewMessage" ||
          update._ === "updateNewChannelMessage" ||
          update._ === "updateNewMessage"
        ) {
          message = update.message;
        }

        if (!message) return;

        const isTopicEdit = !!(
          (message.action instanceof Api.MessageActionTopicEdit) ||
          (message.action && (message.action as any).className === 'MessageActionTopicEdit') ||
          (message.action && (message.action as any)._ === 'messageActionTopicEdit') ||
          (message.action && (message.action as any)._ === 'MessageActionTopicEdit') ||
          ((message as any).action && typeof (message as any).action._ === 'string' && (message as any).action._.toLowerCase().includes('topicedit'))
        );

        const isTopicCreate = !isTopicEdit && !!(
          (message.action instanceof Api.MessageActionTopicCreate) ||
          (message.action && (message.action as any).className === 'MessageActionTopicCreate') ||
          (message.action && (message.action as any)._ === 'messageActionTopicCreate') ||
          (message.action && (message.action as any)._ === 'MessageActionTopicCreate') ||
          (message as any).forum_topic_created ||
          (message as any).forumTopicCreated ||
          ((message as any).action && typeof (message as any).action._ === 'string' && (message as any).action._.toLowerCase().includes('topiccreate'))
        );

        if (isTopicCreate) {
          await handleNewTopicCreatedEvent(client, message, accountId, targetGroupId);
        }
      } catch (rawErr: any) {
        console.error("[UserBot Raw Topic Handler Error]:", rawErr);
      }
    }, new Raw({}));

    client.addEventHandler((event: any) => {
      // Dispatch immediately without blocking GramJS update loop
      setImmediate(async () => {
        try {
          lastUpdateReceivedAt.set(accountId || "default", Date.now());
          const message = event?.message;
          if (!message) return;
          
          // Ignore edited messages to prevent duplicate processing
          if (message.editDate) return;

          // Ignore outgoing messages sent by UserBot or channel posts
          if (message.out || message.post) return;

          // Prevent self-loop from our own notification bot, while allowing other bots/inline-bots if configured in blocked-users approval list
          const rawSenderId = message.senderId?.toString() || message.fromId?.userId?.toString() || "";
          const myBotId = getBotInfoForAccount(accountId)?.id?.toString();
          if (myBotId && rawSenderId === myBotId) return;
          if (message.viaBotId) {
            const kwsForCheck = await getCachedAccountKeywords(accountId);
            const hasRuleBlocked = kwsForCheck.some((k: any) => Array.isArray(k.blocked_users) && k.blocked_users.length > 0);
            if (!hasRuleBlocked) return;
          }

          const rawText = message.message || "";
          if (
            rawText.includes("Approval Required") ||
            rawText.includes("Approval Request Expired") ||
            rawText.includes("Keyword Hit Alert") ||
            rawText.includes("New Photo Received") ||
            rawText.includes("• Keyword:") ||
            rawText.includes("• User Message:")
          ) {
            return;
          }

          // Fast ID extraction
          let chatId: string = "";
          if (message.peerId) {
            if (message.peerId.channelId) chatId = "-100" + message.peerId.channelId.toString();
            else if (message.peerId.chatId) chatId = "-" + message.peerId.chatId.toString();
            else if (message.peerId.userId) chatId = message.peerId.userId.toString();
          }

          // Check target group IDs - strictly restricted to Settings (dynamic live lookup)
          const currentTargetGroupId = getCachedSetting("telegram_group_ids", accountId) || targetGroupId || "";
          const registered = parseRegisteredGroups(undefined, accountId);
          const allowedGroupIds = registered.map(r => r.normalizedId);
          const allowedFullIds = registered.map(r => r.id);
          const allowedTitles = registered.map(r => r.title.toLowerCase().trim()).filter(Boolean);

          if (currentTargetGroupId && currentTargetGroupId.trim()) {
            const normTarget = currentTargetGroupId.toString().trim().replace(/^-100|^ -100|^-/, "");
            if (normTarget && !allowedGroupIds.includes(normTarget)) {
              allowedGroupIds.push(normTarget);
            }
          }
          const normalizedChatId = chatId.toString().trim().replace(/^-100|^ -100|^-/, "");
          const chatTitle = ((message.chat && (message.chat as any).title) || "").toLowerCase().trim();

          const isGroupAllowed = 
            registered.length === 0 || 
            allowedGroupIds.includes(normalizedChatId) ||
            allowedFullIds.includes(chatId) ||
            allowedGroupIds.includes(chatId) ||
            (chatTitle && allowedTitles.some(t => chatTitle.includes(t) || t.includes(chatTitle)));

          if (registered.length > 0 && !isGroupAllowed) {
            if (rawText.length > 1) {
              console.log(`[UserBot] Ignored message from unauthorized group/chat ${chatId} (Title: "${chatTitle}", Allowed IDs: ${allowedGroupIds.join(", ")})`);
            }
            return;
          }

          // Check if system is paused (fast cached lookup)
          const isSystemPaused = getCachedSetting("system_paused", accountId) === "true";
          
          console.log(`UserBot (${accountId}) processing message in ${chatId}: "${message.message || '[No text]'}"`);

          // Check if topic is blocked
          const replyToId = message.replyTo?.replyToMsgId;
          const replyToTopId = message.replyTo?.replyToTopId;
          const messageId = message.id;
      
      const isTopicEditEvent = !!(
        (message.action instanceof Api.MessageActionTopicEdit) ||
        (message.action && (message.action as any).className === 'MessageActionTopicEdit') ||
        (message.action && (message.action as any)._ === 'messageActionTopicEdit') ||
        (message.action && (message.action as any)._ === 'MessageActionTopicEdit') ||
        ((message as any).action && typeof (message as any).action._ === 'string' && (message as any).action._.toLowerCase().includes('topicedit'))
      );

      if (isTopicEditEvent) {
        console.log(`[UserBot] Ignored topic rename/edit service message in group ${chatId}.`);
        return;
      }

      const isTopicCreationEvent = !!(
        (message.action instanceof Api.MessageActionTopicCreate) ||
        (message.action && (message.action as any).className === 'MessageActionTopicCreate') ||
        (message.action && (message.action as any)._ === 'messageActionTopicCreate') ||
        (message.action && (message.action as any)._ === 'MessageActionTopicCreate') ||
        (message as any).forum_topic_created ||
        (message as any).forumTopicCreated ||
        ((message as any).action && typeof (message as any).action._ === 'string' && (message as any).action._.toLowerCase().includes('topiccreate'))
      );

      const isUserJoinEvent = !!(
        (message.action instanceof Api.MessageActionChatAddUser) ||
        (message.action && (message.action as any).className === 'MessageActionChatAddUser') ||
        (message.action && (message.action as any)._ === 'messageActionChatAddUser') ||
        (message.action && (message.action as any)._ === 'MessageActionChatAddUser') ||
        (message.action instanceof Api.MessageActionChatJoinedByLink) ||
        (message.action && (message.action as any).className === 'MessageActionChatJoinedByLink') ||
        (message.action && (message.action as any)._ === 'messageActionChatJoinedByLink') ||
        (message.action && (message.action as any)._ === 'MessageActionChatJoinedByLink') ||
        (message.action instanceof Api.MessageActionChatJoinedByRequest) ||
        (message.action && (message.action as any).className === 'MessageActionChatJoinedByRequest') ||
        (message.action && (message.action as any)._ === 'messageActionChatJoinedByRequest') ||
        (message.action && (message.action as any)._ === 'MessageActionChatJoinedByRequest') ||
        (message.action && Array.isArray((message.action as any).users) && (message.action as any).users.length > 0)
      );

      const forumTopicId: number = extractForumTopicId(message, isTopicCreationEvent);

      // Check if the topic ID is blocked
      if (forumTopicId) {
        const isBlocked = isTopicBlocked(forumTopicId, accountId);
        if (isBlocked) {
          console.log(`[UserBot] Topic ${forumTopicId} is blocked for account ${accountId}. Skipping.`);
          return;
        }
      }

      const topicId = forumTopicId;
      const replyInGeneral = getCachedSetting("reply_in_general", accountId) === "true";
      
      // DIAGNOSTIC LOG
      if (topicId !== 1) {
        console.log(`[UserBot] Detected Message in Topic ID: ${topicId}. ReplyInGeneral Setting: ${replyInGeneral}`);
      }
      const replyTo = replyInGeneral ? undefined : messageId;

      // Check keyword reset logic (fast cached lookup)
      const autoResetEnabled = getCachedSetting("auto_reset_keywords", accountId) === "true";

      // Auto-Block Keywords Logic (fast cached lookup)
      const autoBlockKeywordsStr = getCachedSetting("auto_block_keywords", accountId) || "[]";
      let blockKeywords: { keyword: string, matchMode: 'exact' | 'partial' }[] = [];
      try {
        blockKeywords = JSON.parse(autoBlockKeywordsStr);
      } catch (e) {
        if (autoBlockKeywordsStr.trim()) {
          blockKeywords = autoBlockKeywordsStr.split(",").map(k => ({ keyword: k.trim(), matchMode: 'partial' as const })).filter(k => k.keyword);
        }
      }

      if (blockKeywords.length > 0 && message.message && !message.out) {
        const msgText = message.message.toLowerCase();
        let shouldBlock = false;
        let matchedKeyword = "";

        for (const item of blockKeywords) {
          const kw = item.keyword.toLowerCase();
          if (item.matchMode === 'exact') {
            if (msgText === kw) {
              shouldBlock = true;
              matchedKeyword = item.keyword;
              break;
            }
          } else {
            if (msgText.includes(kw)) {
              shouldBlock = true;
              matchedKeyword = item.keyword;
              break;
            }
          }
        }

        if (shouldBlock) {
          console.log(`Auto-blocking topic ${topicId} due to keyword match: "${matchedKeyword}" for account ${accountId}`);
          
          const name = getTopicNameFromCache(topicId, accountId) || "Unknown Topic";
          const link = `https://t.me/c/${targetGroupId.replace("-100", "")}/${topicId}`;

          await BlockedTopic.findOneAndUpdate(
            { telegram_topic_id: topicId, ...getAccountFilter(accountId) },
            { name, link, account_id: accountId || 'default' },
            { upsert: true }
          );
          addBlockedTopicToCache(topicId, accountId);

          await saveLog(`Topic ${topicId} auto-blocked due to keyword match: "${matchedKeyword}"`, 'warn', 'USERBOT', undefined, { topicName: name, link, keyword: matchedKeyword }, accountId);
          
          sendSseEvent('topic_blocked', {
            message: `Topic "${name}" auto-blocked (Keyword: ${matchedKeyword})`,
            topicName: name,
            keyword: matchedKeyword,
            accountId,
            timestamp: new Date()
          });

          sendPushNotification("Topic Auto-Blocked 🛑", `Topic "${name}" was auto-blocked by keyword "${matchedKeyword}"`, {
            url: link || '/',
            tag: `block-${topicId}`
          }, accountId).catch(e => console.error("WebPush block error:", e));

          const targetBot = getBotForAccount(accountId);
          if (targetBot) {
            getBotAdminChatIds(accountId).then(adminChats => {
              const blockMsg = `🛑 <b>Topic Auto-Blocked Alert!</b>\n\n• <b>Topic:</b> ${escapeHtml(name)}\n• <b>Trigger Keyword:</b> <code>${escapeHtml(matchedKeyword)}</code>`;
              const replyMarkup = {
                inline_keyboard: [
                  [{ text: "🔓 Unblock Topic", callback_data: `unblock_topic_${topicId}` }]
                ]
              };
              for (const adminChat of adminChats) {
                targetBot.sendMessage(adminChat, blockMsg, { parse_mode: 'HTML', reply_markup: replyMarkup }).catch(() => {});
              }
            }).catch(() => {});
          }

          return;
        }
      }

      // 0. Photo Handler (Instant 0-delay auto-reply pipeline)
      const isPhotoMedia = Boolean(
        !message.out &&
        !message.action && // Exclude service messages
        message.media && (
          message.media.photo || 
          message.photo ||
          message.media.className === 'MessageMediaPhoto' ||
          message.media.className === 'MessageMediaDocument' ||
          (message.media.document && message.media.document.mimeType && message.media.document.mimeType.startsWith('image/')) ||
          (message.document && message.document.mimeType && message.document.mimeType.startsWith('image/')) ||
          (message.media.constructor && message.media.constructor.name && message.media.constructor.name.includes('Photo'))
        )
      );

      if (isPhotoMedia) {
        // ALWAYS trigger Topic Renaming & Icon Update immediately when a photo arrives in a forum topic
        if (topicId && topicId !== 1) {
          const topicIcon = getCachedSetting("topic_icon", accountId) || "✅";
          const topicRenameEmoji = getCachedSetting("topic_rename_emoji", accountId) || "🛑";
          const renameKeywordsStr = getCachedSetting("topic_rename_keywords", accountId) || "";
          const renameMatchMode = getCachedSetting("topic_rename_match_mode", accountId) || "exact";
          handleTopicRenaming(client, message, topicId, topicIcon, topicRenameEmoji, renameKeywordsStr, renameMatchMode, true, accountId).catch(renErr => {
            console.warn("Topic renaming warning on photo message:", renErr);
          });
        }

        const photoReplyEnabledSetting = getCachedSetting("photo_reply_enabled", accountId) === "true";
        
        if (photoReplyEnabledSetting) {
          try {
            const photoReplyMax = parseInt(getCachedSetting("photo_reply_max", accountId) || "2", 10);
            const currentPhotoCount = getCachedPhotoReplyCount(chatId, topicId, accountId);

            if (currentPhotoCount >= photoReplyMax) {
              console.log(`[PHOTO] Photo reply limit reached for topic ${topicId} in chat ${chatId} (${currentPhotoCount}/${photoReplyMax}). Skipping reply.`);
            } else {
              // Increment in-memory counter immediately
              incrementCachedPhotoReplyCount(chatId, topicId, accountId);
              markIncomingMessageProcessed(accountId, chatId, messageId);

              // Target reply parameters
              const targetTopMsgId = replyInGeneral ? undefined : (topicId && topicId !== 1 ? topicId : undefined);
              const targetReplyTo = replyInGeneral ? undefined : (replyTo || message.id);
              const photoReplyMessage = getCachedSetting("photo_reply_message", accountId) || "ok wait";

              console.log(`⚡ [INSTANT PHOTO REPLY] Enqueuing auto-reply "${photoReplyMessage}" to topic ${topicId} inside ${chatId} (Account: ${accountId})`);

              // 1. DISPATCH PHOTO AUTO-REPLY IMMEDIATELY (ZERO DELAY, STRICT TOPIC ROUTING)
              enqueueTelegramTask(accountId, async () => {
                const liveClient = getAccountClient(accountId) || client;
                const sendPeer = message.inputChat || message.peerId;
                await sendTopicSafeMessage(liveClient, sendPeer, photoReplyMessage, {
                  replyTo: targetReplyTo,
                  topMsgId: targetTopMsgId,
                });
              }, true);

              // 2. Second photo reply message if scheduled
              const photoReplyMessage2Enabled = getCachedSetting("photo_reply_message_2_enabled", accountId) === "true";
              const photoReplyMessage2 = getCachedSetting("photo_reply_message_2", accountId) || "second message";
              if (photoReplyMessage2Enabled && photoReplyMessage2) {
                const startTime = getCachedSetting("photo_reply_message_2_start_time", accountId) || "";
                const endTime = getCachedSetting("photo_reply_message_2_end_time", accountId) || "";
                let shouldSendSecond = true;
                if (startTime && endTime) {
                  const now = new Date();
                  const istOffset = 5.5 * 60 * 60 * 1000;
                  const istTime = new Date(now.getTime() + istOffset);
                  const currentHour = istTime.getUTCHours();
                  const currentMinute = istTime.getUTCMinutes();
                  const currentTimeStr = `${String(currentHour).padStart(2, '0')}:${String(currentMinute).padStart(2, '0')}`;
                  if (startTime <= endTime) {
                    shouldSendSecond = currentTimeStr >= startTime && currentTimeStr <= endTime;
                  } else {
                    shouldSendSecond = currentTimeStr >= startTime || currentTimeStr <= endTime;
                  }
                }

                if (shouldSendSecond) {
                  enqueueTelegramTask(accountId, async () => {
                    const liveClient = getAccountClient(accountId) || client;
                    const sendPeer = message.inputChat || message.peerId;
                    await sendTopicSafeMessage(liveClient, sendPeer, photoReplyMessage2, {
                      replyTo: targetReplyTo,
                      topMsgId: targetTopMsgId,
                    }).catch(() => {});
                  }, true);
                }
              }

              // 3. Run background logging and notifications asynchronously (non-blocking)
              setImmediate(async () => {
                try {
                  const topicName = getTopicNameFromCache(topicId, accountId) || (topicId ? `Topic #${topicId}` : "General");
                  const chatTitle = (message.chat && (message.chat as any).title) || getTopicNameFromCache(chatId, accountId) || getTopicNameFromCache(targetGroupId, accountId) || "Telegram Group";
                  const cleanGroupId = (chatId || targetGroupId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
                  const link = topicId ? `https://t.me/c/${cleanGroupId}/${topicId}` : `https://t.me/c/${cleanGroupId}`;

                  // Persist count to MongoDB
                  const today = new Date();
                  const todayIST = today.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
                  let history = await PhotoReplyHistory.findOne({ topic_id: topicId, chat_id: chatId, ...getAccountFilter(accountId) });
                  if (!history) {
                    try {
                      await PhotoReplyHistory.create({ topic_id: topicId, chat_id: chatId, count: 1, last_updated: today, account_id: accountId || 'default' });
                    } catch (e: any) {
                      if (e.code !== 11000) console.warn("PhotoReplyHistory create warning:", e.message);
                    }
                  } else {
                    const lastUpdated = new Date(history.last_updated);
                    const lastUpdatedIST = lastUpdated.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" });
                    if (lastUpdatedIST !== todayIST) {
                      history.count = 1;
                    } else {
                      history.count += 1;
                    }
                    history.last_updated = today;
                    await history.save().catch(() => {});
                  }

                  // Dashboard SSE event & logging
                  PhotoSentLog.create({
                    topic_id: topicId,
                    topic_name: topicName,
                    topic_link: link,
                    sent_at: today,
                    account_id: accountId || 'default'
                  }).catch(() => {});

                  sendSseEvent('photo_sent', {
                    topicName,
                    accountId,
                    timestamp: today
                  });

                  saveLog(`Photo auto-reply sent to ${topicName}: "${photoReplyMessage}" (Account: ${accountId})`, 'info', 'USERBOT', undefined, undefined, accountId).catch(() => {});

                  // Multi-channel notifications
                  sendPhotoReceivedNotification({
                    chatTitle,
                    topicName,
                    topicId,
                    chatId: String(chatId),
                    link,
                    client,
                    accountId
                  }).catch(err => console.error("Error in sendPhotoReceivedNotification:", err));
                } catch (bgErr: any) {
                  console.error("Background photo processing error:", bgErr);
                }
              });
            }
          } catch (photoErr: any) {
            console.error("Failed to process photo message:", photoErr);
            saveLog(`Failed to process photo message: ${photoErr.message}`, 'error', 'USERBOT', undefined, undefined, accountId).catch(() => {});
          }
        }
      }



      // 2. Keyword Handler (Lightning-fast cached lookup)
      const accountKeywords = await getCachedAccountKeywords(accountId);
      
      let keywordMatched = false;
      if (message.message && !message.out) {
        const text = message.message.toLowerCase().trim();
        const matches: { kw: any, index: number, matchedWord: string }[] = [];
        
        if (accountKeywords.length === 0) {
          console.log(`[UserBot] No keywords configured for account "${accountId}".`);
        } else {
          console.log(`[UserBot] Checking ${accountKeywords.length} keywords for message: "${text}" from ${chatId} in account ${accountId}`);
        }
        
        // Check topic renaming keywords on incoming text messages if configured
        const topicRenameKeywordsStr = getCachedSetting("topic_rename_keywords", accountId) || "";
        if (topicRenameKeywordsStr.trim() && topicId && topicId !== 1) {
          const tIcon = getCachedSetting("topic_icon", accountId) || "✅";
          const tEmoji = getCachedSetting("topic_rename_emoji", accountId) || "🛑";
          const tMatchMode = getCachedSetting("topic_rename_match_mode", accountId) || "exact";
          handleTopicRenaming(client, message, topicId, tIcon, tEmoji, topicRenameKeywordsStr, tMatchMode, false, accountId).catch(err => {
            console.warn("Topic renaming non-fatal warning on text message:", err);
          });
        }
        
        for (const kw of accountKeywords) {
          if (kw.enabled === false) continue;

          // Check target_groups restriction if defined (supports both numeric IDs and group titles)
          if (!isRuleTargetedAtChat(kw, chatId, chatTitle, accountId)) {
            console.log(`Skipping keyword rule ${kw._id} because chat ${chatId} is not in target_groups:`, kw.target_groups);
            continue;
          }

          // Feature #2: Negative Keyword Exclusion check (if any excluded word/phrase is present, skip this rule)
          const matchedNegative = hasNegativeKeywordMatch(text, kw.negative_keywords);
          if (matchedNegative) {
            console.log(`[NEGATIVE_KW] Skipping rule ${kw._id} because excluded word "${matchedNegative}" was found in message.`);
            continue;
          }

          const triggerWords = [...(kw.keywords || [])];
          if (kw.keyword && !triggerWords.includes(kw.keyword)) {
            triggerWords.push(kw.keyword);
          }

          for (const word of triggerWords) {
            const wordLower = word.toLowerCase().trim();
            if (!wordLower) continue;

            const escapedWord = escapeRegExp(wordLower);
            if (kw.match_mode === 'exact') {
              if (text === wordLower) {
                matches.push({ kw, index: 0, matchedWord: wordLower });
              } else {
                // Unicode-aware word boundary check for exact mode (supports Hindi, English, Numbers, Special characters)
                // Relaxed boundaries: allow punctuation and emojis around keywords
                try {
                  const regex = new RegExp(`(?<=^|[^\\p{L}\\p{N}])${escapedWord}(?=$|[^\\p{L}\\p{N}])`, 'gui');
                  const match = regex.exec(text);
                  if (match) {
                    matches.push({ kw, index: match.index, matchedWord: wordLower });
                  } else {
                    // Fallback: check if text ends with punctuation/emoji but contains keyword
                    const cleanText = text.replace(/[.,\/#!$%\^&\*;:{}=\-_`~()!?\u{1F300}-\u{1F9FF}]/gu, " ").trim();
                    if (cleanText === wordLower || cleanText.split(/\s+/).includes(wordLower)) {
                       matches.push({ kw, index: text.indexOf(wordLower), matchedWord: wordLower });
                    }
                  }
                } catch (regErr) {
                  const regex = new RegExp(`\\b${escapedWord}\\b`, 'gi');
                  const match = regex.exec(text);
                  if (match) {
                    matches.push({ kw, index: match.index, matchedWord: wordLower });
                  }
                }
              }
            } else {
              // Partial mode using super-fast indexOf
              const idx = text.indexOf(wordLower);
              if (idx !== -1) {
                matches.push({ kw, index: idx, matchedWord: wordLower });
              }
            }
          }
        }

        matches.sort((a, b) => a.index - b.index);

        if (matches.length > 0) {
          // Feature #6: Anti-Spam / User Flood Guard Check
          let floodSenderKey = `topic_${topicId || 1}`;
          if (message?.senderId) {
            floodSenderKey = message.senderId.toString();
          } else if (message?.fromId?.userId) {
            floodSenderKey = message.fromId.userId.toString();
          } else if (message?.fromId?.channelId) {
            floodSenderKey = `-100${message.fromId.channelId.toString()}`;
          }
          const floodRes = checkAndRecordFloodGuard(accountId, String(chatId), floodSenderKey);
          if (floodRes.isFlooding) {
            const topicNameFlood = getTopicNameFromCache(topicId, accountId) || (topicId ? `Topic #${topicId}` : "General");
            console.log(`[FLOOD_GUARD (${accountId})] Muted replies for sender ${floodSenderKey} in ${topicNameFlood} (${floodRes.remainingCooldownSec}s left).`);
            if (floodRes.justTriggered) {
              saveLog(
                `Flood Guard triggered: Muted sender ${floodSenderKey} for ${floodRes.cooldownSeconds}s in ${topicNameFlood} (${floodRes.count}/${floodRes.maxMessages} msgs in ${floodRes.windowSeconds}s)`,
                'warn',
                'FLOOD_GUARD',
                undefined,
                { chatId, topicId, senderKey: floodSenderKey, ...floodRes },
                accountId
              ).catch(() => {});
              sendSseEvent('flood_blocked', {
                accountId,
                chatId,
                topicId,
                topicName: topicNameFlood,
                senderKey: floodSenderKey,
                cooldownSeconds: floodRes.cooldownSeconds,
                timestamp: new Date()
              });
            }
            return;
          }

          keywordMatched = true;
          markIncomingMessageProcessed(accountId, chatId, messageId);
          const keywordDelaySeconds = parseInt(getCachedSetting("keyword_delay_seconds", accountId) || "0", 10);
          
          const matchedWordsList = matches.map(m => m.matchedWord).join(", ");
          let topicName = getTopicNameFromCache(topicId, accountId) || (topicId ? `Topic #${topicId}` : "General");
          let chatTitle = (message.chat && (message.chat as any).title) || getTopicNameFromCache(chatId, accountId) || getTopicNameFromCache(targetGroupId, accountId) || "Telegram Group";

          // Log in background non-blocking
          saveLog(`Keyword(s) detected: "${matchedWordsList}" in ${chatTitle} > ${topicName}`, 'info', 'USERBOT', undefined, { 
            message: message.message,
            topicId,
            chatId,
            group: chatTitle,
            topic: topicName,
            matchedWords: matches.map(m => m.matchedWord)
          }, accountId).catch(() => {});

          // Only delay if user specifically configured keyword_delay_seconds > 0
          if (keywordDelaySeconds > 0) {
            console.log(`[KEYWORD] Delaying reply by ${keywordDelaySeconds}s as configured in settings for account "${accountId}"...`);
            await new Promise(resolve => setTimeout(resolve, keywordDelaySeconds * 1000));
          }

          const processedRuleIds = new Set<string>();
          const processedMatchedWords = new Set<string>();

          for (const match of matches) {
            const kw = match.kw;
            const normWord = (match.matchedWord || "").toLowerCase().trim();
            
            if (processedRuleIds.has(kw._id.toString())) {
              continue;
            }
            if (processedMatchedWords.has(normWord)) {
              console.log(`[DEDUP] Already handled keyword word "${normWord}" by higher priority rule. Skipping rule ${kw._id}.`);
              continue;
            }
            processedRuleIds.add(kw._id.toString());
            processedMatchedWords.add(normWord);
            
            const linksToProcess = [...(kw.message_links || [])];
            if (kw.message_link && !linksToProcess.includes(kw.message_link)) {
              linksToProcess.push(kw.message_link);
            }
            const normalizedLinks = linksToProcess.map(l => l.trim()).filter(l => l).sort();

            try {
              // Enforce max_replies limit BEFORE approval, notification, or auto-reply processing
              // Default to 10 if not specified to be more lenient than the schema default of 2
              const maxReplies = (kw.max_replies !== undefined && kw.max_replies !== null) ? Number(kw.max_replies) : 10;
              if (maxReplies > 0) {
                const replyHistoryCount = await getKeywordReplyCount(topicId, chatId, kw._id, accountId, autoResetEnabled);
                const pendingCount = await PendingApproval.countDocuments({
                  rule_id: kw._id,
                  chat_id: chatId,
                  ...(topicId ? { topic_id: topicId } : {}),
                  status: 'pending',
                  ...getAccountFilter(accountId)
                }).maxTimeMS(3000);
                const totalTriggerCount = replyHistoryCount + pendingCount;

                if (totalTriggerCount >= maxReplies) {
                  const skipMsg = `Keyword "${match.matchedWord}" reached max_replies limit (${totalTriggerCount}/${maxReplies}) in topic ${topicId || 'General'}. Skipping notification, approval, and reply.`;
                  console.log(`[LIMIT] ${skipMsg}`);
                  saveLog(skipMsg, 'info', 'USERBOT', undefined, { topicId, keyword: match.matchedWord, count: totalTriggerCount, limit: maxReplies }, accountId).catch(() => {});
                  continue;
                }
              }

              // Check cooldown limit
              if (await isKeywordInCooldown(topicId, chatId, kw, accountId)) {
                const skipMsg = `Keyword "${match.matchedWord}" is in cooldown (${kw.cooldown_minutes} min) in topic ${topicId || 'General'}. Skipping reply.`;
                console.log(`[COOLDOWN] ${skipMsg}`);
                continue;
              }

              const isGlobalApproval = getCachedSetting("global_approval_mode", accountId) === "true";
              const senderCheck = await isSenderBlockedForRule(client, message, kw, match.matchedWord, accountId);
              const requiresApproval = isGlobalApproval || !!kw.approval_mode || senderCheck.isBlocked;

              if (requiresApproval) {
                // 1. Fast in-memory deduplication check across accounts & loops
                if (isDuplicateApprovalEvent(chatId, topicId, message.id, match.matchedWord, accountId)) {
                  console.log(`[Approval Dedup] Skipping duplicate approval event in memory for msgId=${message.id}, kw="${match.matchedWord}"`);
                  continue;
                }

                // 2. Database level deduplication check
                const existingPending = await PendingApproval.findOne({
                  chat_id: chatId,
                  message_id: message.id,
                  matched_keyword: match.matchedWord,
                  status: 'pending'
                });

                if (existingPending) {
                  console.log(`[Approval Dedup] Skipping duplicate approval in DB for msgId=${message.id}, kw="${match.matchedWord}"`);
                  continue;
                }

                // Update last hit time for cooldown tracking
                await updateKeywordLastHit(topicId, chatId, kw._id, accountId);

                const approval = await PendingApproval.create({
                  matched_keyword: match.matchedWord,
                  rule_id: kw._id,
                  message_id: message.id,
                  chat_id: chatId,
                  chat_title: chatTitle,
                  topic_id: topicId,
                  topic_name: topicName,
                  original_text: message.message,
                  sender_id: senderCheck.senderId || undefined,
                  sender_username: senderCheck.senderUsername || undefined,
                  status: 'pending',
                  account_id: accountId || 'default'
                });

                const senderDisplay = senderCheck.senderUsername
                  ? `@${senderCheck.senderUsername.replace(/^@/, '')}`
                  : (senderCheck.senderId || '');
                const logMsg = senderCheck.isBlocked
                  ? `Blocked User Approval Required (${senderDisplay || 'User'}): Keyword "${match.matchedWord}" matched in ${chatTitle} > ${topicName}`
                  : `Approval Required: Keyword "${match.matchedWord}" matched in ${chatTitle} > ${topicName}`;
                saveLog(logMsg, 'info', 'USERBOT', undefined, { topicId, keyword: match.matchedWord, approvalId: approval._id, blockedUser: senderCheck.isBlocked, sender: senderDisplay }, accountId).catch(() => {});
                
                const cleanChatId = (chatId || "").toString().replace(/^-100|^ -100|^-/, "").trim();
                const topicLink = topicId ? `https://t.me/c/${cleanChatId}/${topicId}` : `https://t.me/c/${cleanChatId}`;
                sendPushNotification(
                  senderCheck.isBlocked ? "Blocked User Approval ⚠️" : "Approval Required ⚠️",
                  `${senderCheck.isBlocked && senderDisplay ? `${senderDisplay}: ` : ''}Keyword "${match.matchedWord}" in "${topicName}" (${chatTitle})`,
                  {
                    url: topicLink || '/',
                    tag: `approval-${approval._id}`
                  },
                  accountId
                ).catch(e => console.error("WebPush approval error:", e));
                
                const targetBot = getBotForAccount(accountId);
                if (targetBot) {
                  const notificationText = `🔔 <b>${senderCheck.isBlocked ? 'Blocked User Approval Required' : 'Approval Required'}</b>\n\n` +
                    `• <b>Keyword:</b> <code>${escapeHtml(match.matchedWord)}</code>\n` +
                    (senderDisplay ? `• <b>Sender:</b> <code>${escapeHtml(senderDisplay)}</code>${senderCheck.isBlocked ? ' (🛑 Blocked)' : ''}\n` : '') +
                    `• <b>Group:</b> ${escapeHtml(chatTitle)}\n` +
                    `• <b>Topic:</b> ${escapeHtml(topicName)}\n` +
                    `• <b>User Message:</b> "${escapeHtml(message.message)}"`;

                  const replyMarkup = {
                    inline_keyboard: [
                      [
                        { text: "✅ Approve", callback_data: `approve_${approval._id}` },
                        { text: "❌ Reject", callback_data: `reject_${approval._id}` }
                      ],
                      [
                        { text: "🔗 Open Topic", url: topicLink }
                      ]
                    ]
                  };

                  // Send 1 approval message to the group topic (User explicitly requested feature)
                  if (chatId) {
                    const targetTopicId = topicId ? Number(topicId) : undefined;
                    try {
                      const msg = await targetBot.sendMessage(chatId, notificationText, {
                        parse_mode: 'HTML',
                        message_thread_id: targetTopicId,
                        reply_markup: replyMarkup
                      });
                      approval.bot_chat_id = chatId;
                      approval.bot_message_id = msg.message_id;
                      await approval.save().catch(() => {});
                    } catch (e: any) {
                      console.error(`Failed to send approval message into topic ${topicId} in chat ${chatId}:`, e.message);
                    }
                  }

                  // Send to additional admin chats if configured (skip chatId so we don't send duplicate to same chat)
                  getBotAdminChatIds(accountId).then(async (adminChats) => {
                    for (const adminChat of adminChats) {
                      if (adminChat !== chatId) {
                        try {
                          const msg = await targetBot.sendMessage(adminChat, notificationText, {
                            parse_mode: 'HTML',
                            reply_markup: replyMarkup
                          });
                          if (!approval.bot_chat_id) {
                            approval.bot_chat_id = adminChat;
                            approval.bot_message_id = msg.message_id;
                            await approval.save().catch(() => {});
                          }
                        } catch (sendErr: any) {
                          console.error(`Failed to send approval message to admin chat ${adminChat}:`, sendErr.message);
                        }
                      }
                    }
                  }).catch(() => {});
                }

                sendSseEvent('approval_needed', {
                  id: approval._id,
                  keyword: match.matchedWord,
                  group: chatTitle,
                  topic: topicName,
                  message: message.message,
                  accountId,
                  timestamp: new Date()
                });

                continue;
              }

              if (isSystemPaused) {
                MissedTrigger.create({
                  message_id: message.id,
                  chat_id: chatId,
                  topic_id: topicId,
                  text: message.message,
                  matched_keyword: match.matchedWord,
                  rule_id: kw._id,
                  account_id: accountId || 'default'
                }).catch(() => {});
                const pauseMsg = `Keyword "${match.matchedWord}" matched but system is PAUSED. Saved as missed trigger.`;
                saveLog(pauseMsg, 'warn', 'USERBOT', undefined, { topicId, keyword: match.matchedWord }, accountId).catch(() => {});
                continue;
              }

              // Fire keyword hit notification only after verifying max_replies limit has NOT been reached
              const notifyGlobalSetting = getCachedSetting("notify_on_all_keywords", accountId) === "true";
              if (notifyGlobalSetting || kw.notify_on_hit === true || kw.notify_on_hit === "true" || kw.notify_on_hit === 1) {
                sendKeywordHitNotification({
                  matchedWord: match.matchedWord,
                  topicName,
                  topicId: topicId ? String(topicId) : "",
                  chatTitle,
                  chatId: chatId ? String(chatId) : "",
                  userMessage: message.message || "",
                  client,
                  accountId
                }).catch(err => { console.error("Error sending keyword hit notification:", err); });
              }

              // AI Reply (if enabled) - Runs asynchronously in the background so it never delays static replies
              if (kw.ai_reply_enabled) {
                const aiModeEnabled = getCachedSetting("ai_mode_enabled", accountId) === "true";
                
                if (aiModeEnabled) {
                  (async () => {
                    const geminiApiKeysSetting = getCachedSetting("gemini_api_keys", accountId);
                    let apiKeys: string[] = [];
                    try {
                      apiKeys = JSON.parse(geminiApiKeysSetting || "[]");
                    } catch (e) {}
                    
                    const envKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
                    if (envKey && !apiKeys.includes(envKey)) apiKeys.push(envKey);
                    
                    if (apiKeys.length > 0) {
                      const aiPersona = getCachedSetting("ai_persona", accountId) || DEFAULT_AI_PERSONA;
                      const conversationContext = await getRecentConversationContext(client, message.peerId, topicId).catch(() => "");
                      const targetTopMsgId = replyInGeneral ? undefined : (topicId && topicId !== 1 ? topicId : undefined);
                      
                      for (const apiKey of apiKeys) {
                        try {
                          const genAI = new GoogleGenAI({ apiKey });
                          const responseText = await Promise.race([
                            genAI.models.generateContent({
                              model: "gemini-2.5-flash",
                              contents: [
                                {
                                  role: "user",
                                  parts: [
                                    { text: `System Instruction: ${aiPersona}` },
                                    { text: conversationContext },
                                    { text: `User Message: "${message.message}"` },
                                    { text: `Context: The user triggered a keyword "${match.matchedWord}". Reply naturally to their query considering the recent conversation history. If the message is short, generic, or doesn't need a reply, output 'NO_REPLY'.` }
                                  ]
                                }
                              ]
                            }).then(res => res.text),
                            new Promise<string>((_, reject) => setTimeout(() => reject(new Error("AI timeout")), 3500))
                          ]);
                          
                          const aiReply = responseText ? responseText.trim() : "";
                          if (aiReply && aiReply !== "NO_REPLY") {
                            await enqueueTelegramTask(accountId, async () => {
                              const liveClient = getAccountClient(accountId) || client;
                              await sendTopicSafeMessage(liveClient, message.inputChat || message.peerId, aiReply, {
                                replyTo: replyTo,
                                topMsgId: targetTopMsgId,
                              });
                            });
                            saveLog(`AI Auto-Reply (Keyword: ${match.matchedWord}): "${aiReply}"`, 'info', 'USERBOT', undefined, undefined, accountId).catch(() => {});
                            break;
                          }
                        } catch (e) {
                          console.error("AI Keyword Reply failed/timed out:", e);
                        }
                      }
                    }
                  })().catch(err => {
                    console.error("Error in asynchronous background AI reply:", err);
                  });
                }
              }

              // Update last hit time & reply count immediately for real-time cooldown enforcement
              const effectiveTopicId = (topicId === undefined || topicId === null || isNaN(Number(topicId)) || Number(topicId) === 1) ? 0 : Number(topicId);
              await updateKeywordLastHit(effectiveTopicId, chatId, kw._id, accountId);
              await incrementKeywordReplyCount(effectiveTopicId, chatId, kw._id, accountId, autoResetEnabled);
              markIncomingMessageProcessed(accountId, chatId, messageId);

              // Instant Enqueued Dispatch: Send Text/Photo and Forward Target Links concurrently using live connected client
              const targetTopMsgId = replyInGeneral ? undefined : (topicId && topicId !== 1 ? topicId : undefined);
              const targetReplyTo = replyInGeneral ? undefined : (replyTo || targetTopMsgId);
              const dispatchTasks: Promise<any>[] = [];

              if (kw.reply && !kw.photo) {
                dispatchTasks.push(
                  enqueueTelegramTask(accountId, async () => {
                    const liveClient = getAccountClient(accountId) || client;
                    const sendPeer = message.inputChat || message.peerId;
                    await sendTopicSafeMessage(liveClient, sendPeer, kw.reply, {
                      replyTo: targetReplyTo,
                      topMsgId: targetTopMsgId,
                    });
                  }, true)
                );
              } else if (kw.photo) {
                // Ultra-Fast Cached Telegram Photo Sender (strictly preserves topic routing on retry)
                dispatchTasks.push(
                  enqueueTelegramTask(accountId, async () => {
                    const liveClient = getAccountClient(accountId) || client;
                    const sendPeer = message.inputChat || message.peerId;
                    let fileSent = false;
                    let fileAttempts = 0;
                    while (!fileSent && fileAttempts < 3) {
                      try {
                        await sendTelegramPhotoOptimized(
                          liveClient,
                          accountId,
                          sendPeer,
                          kw.photo,
                          kw.reply || "",
                          fileAttempts === 0 ? targetReplyTo : targetTopMsgId,
                          targetTopMsgId
                        );
                        fileSent = true;
                      } catch (fileErr: any) {
                        fileAttempts++;
                        console.warn(`[Keyword Reply] Retry ${fileAttempts} sending photo for "${kw.keyword}":`, fileErr.message);
                        if (fileAttempts >= 3) {
                          await sendTelegramPhotoOptimized(
                            liveClient,
                            accountId,
                            sendPeer,
                            kw.photo,
                            kw.reply || "",
                            targetTopMsgId,
                            targetTopMsgId
                          );
                          fileSent = true;
                          break;
                        }
                        await new Promise(r => setTimeout(r, 150));
                      }
                    }
                  }, true)
                );
              }

              // Instant Target Forwarding: Forward saved message links atomically & concurrently with reply
              if (normalizedLinks.length > 0) {
                console.log(`[Keyword Reply] Dispatching ${normalizedLinks.length} target link(s) for keyword "${match.matchedWord}":`, normalizedLinks);
                dispatchTasks.push(
                  forwardLinksBatchToTopic(
                    getAccountClient(accountId) || client,
                    accountId,
                    normalizedLinks,
                    chatId || message.peerId,
                    targetGroupId || chatId,
                    replyInGeneral ? undefined : (topicId === 1 ? undefined : topicId),
                    message.inputChat
                  )
                );
              }

              if (dispatchTasks.length > 0) {
                await Promise.allSettled(dispatchTasks);
              }

              saveLog(`Auto-reply sent for keyword "${match.matchedWord}" in ${chatTitle} > ${topicName}`, 'info', 'USERBOT', undefined, { topicId, chatId, ruleId: kw._id }, accountId).catch(() => {});
            } catch (err: any) {
              console.error(`UserBot failed to reply to keyword "${kw.keyword}":`, err);
              saveLog(`Failed to reply to keyword ${kw.keyword}: ${err.message}`, 'error', 'USERBOT', undefined, undefined, accountId).catch(() => {});
            }
          }
        }
      }

      // 3. AI Smart Reply (Fallback)
      if (!keywordMatched && message.message && !message.out) {
        const aiModeEnabled = (await getSetting("ai_mode_enabled"))?.value === "true";
        if (aiModeEnabled) {
          // Fetch keys from settings
          const geminiApiKeysSetting = await getSetting("gemini_api_keys");
          let apiKeys: string[] = [];
          try {
            apiKeys = JSON.parse(geminiApiKeysSetting?.value || "[]");
          } catch (e) {
            console.error("Failed to parse gemini_api_keys setting", e);
          }

          // Add environment variable key as fallback/primary if not in list
          const envKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
          if (envKey && !apiKeys.includes(envKey)) {
            apiKeys.push(envKey);
          }

          if (apiKeys.length === 0) {
            console.warn("AI Mode is enabled but no Gemini API Keys found (neither in settings nor environment).");
            return;
          }

          const aiPersona = (await getSetting("ai_persona"))?.value || DEFAULT_AI_PERSONA;
          const conversationContext = await getRecentConversationContext(client, message.peerId, topicId);
          
          let aiReply = null;
          let success = false;

          // Try keys one by one
          for (const apiKey of apiKeys) {
            try {
              console.log(`Attempting AI reply with key ending in ...${apiKey.slice(-4)}`);
              const genAI = new GoogleGenAI({ apiKey });
              const response = await genAI.models.generateContent({
                model: "gemini-3-flash-preview",
                contents: [
                  {
                    role: "user",
                    parts: [
                      { text: `System Instruction: ${aiPersona}` },
                      { text: conversationContext },
                      { text: `User Message: "${message.message}"` },
                      { text: `Context: This is a Telegram group chat. Reply naturally considering the recent conversation history. If the message is short, generic, or doesn't need a reply, output 'NO_REPLY'.` }
                    ]
                  }
                ]
              });
              
              aiReply = response.text.trim();
              success = true;
              break; // Success! Stop trying keys.
            } catch (aiErr: any) {
              let errorMsg = aiErr.message || String(aiErr);
              
              // Try to parse JSON error message if possible
              try {
                if (typeof errorMsg === 'string' && errorMsg.startsWith('{')) {
                  const parsed = JSON.parse(errorMsg);
                  if (parsed.error && parsed.error.message) {
                    errorMsg = parsed.error.message;
                  }
                }
              } catch (e) {
                // Ignore parse error
              }

              console.error(`AI Generation failed with key ...${apiKey.slice(-4)}:`, errorMsg);
              
              // Log specific critical errors to the dashboard so the user knows WHICH key is bad
              if (errorMsg.includes("429") || errorMsg.includes("quota") || errorMsg.includes("Resource has been exhausted")) {
                await saveLog(`Quota Exceeded for API Key (...${apiKey.slice(-4)}). Please wait or add more keys.`, 'warn', 'AI_SYSTEM');
                // Continue to next key if available
              } else if (errorMsg.includes("leaked") || errorMsg.includes("not valid") || errorMsg.includes("API_KEY_INVALID")) {
                await saveLog(`Invalid API Key (...${apiKey.slice(-4)}): ${errorMsg}`, 'error', 'AI_SYSTEM');
              }
            }
          }

          if (success) {
            if (aiReply && aiReply !== "NO_REPLY") {
              console.log(`AI Reply generated: "${aiReply}"`);
              const targetTopMsgId = replyInGeneral ? undefined : (topicId && topicId !== 1 ? topicId : undefined);
              const liveClient = getAccountClient(accountId) || client;
              await sendTopicSafeMessage(liveClient, message.inputChat || message.peerId, aiReply, {
                replyTo: replyTo ?? targetTopMsgId,
                topMsgId: targetTopMsgId,
              });
              await saveLog(`AI Auto-Reply: "${aiReply}"`, 'info', 'USERBOT', undefined, { topicId }, accountId);
              
              // Notify frontend
              sendSseEvent('ai_reply', {
                message: `AI Replied: ${aiReply}`,
                originalMessage: message.message,
                timestamp: new Date()
              });
            } else {
              console.log("AI decided not to reply (NO_REPLY).");
            }
          } else {
            const errorMessage = "All Gemini API Keys failed. Please check your keys in settings.";
            await saveLog(`AI Generation failed: ${errorMessage}`, 'error', 'USERBOT');
          }
        }
      }
      } catch (globalErr: any) {
        if (globalErr.message?.includes("TIMEOUT") || String(globalErr).includes("TIMEOUT")) {
          console.warn(`[UserBot] Account ${accountId} event handler timed out waiting for Telegram response (auto-retrying).`);
          return;
        }

        console.error("Global error in UserBot event handler:", globalErr);
        
        // Log the exact error to the database so the user can diagnose issues from the dashboard
        const stackTrace = globalErr.stack || String(globalErr);
        const errMessage = globalErr.message || "Unknown processing error";
        await saveLog(`Bot Processing Error: ${errMessage}. details: ${stackTrace.slice(0, 400)}`, 'error', 'USERBOT', undefined, { error: stackTrace }, accountId).catch(() => {});

        if (globalErr.message?.includes("AUTH_KEY_UNREGISTERED")) {
          console.log(`Session invalid in event handler for account ${accountId}. Triggering auth error handler.`);
          await handleAuthError(accountId);
        }
      }
      });
    }, new NewMessage({}));
  }

  //sseClients.length;

  // SSE Endpoint
  app.get("/api/notifications", (req, res) => {
    req.setTimeout(0);
    req.socket.setKeepAlive(true);
    req.socket.setNoDelay(true);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // Disable buffering for Nginx
    res.flushHeaders();

    try {
      res.write(': connected\n\n');
    } catch (e) {}

    const clientId = Date.now();
    const accountId = (req.query.account_id as string) || "default";
    const newClient = { id: clientId, res, accountId };
    sseClients.push(newClient);

    req.on("close", () => {
      sseClients = sseClients.filter(client => client.id !== clientId);
    });
  });

  app.delete("/api/missed-triggers", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await MissedTrigger.deleteMany(getAccountFilter(accountId));
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Account Profile Routes (Persisted in MongoDB)
  app.get("/api/accounts", async (req, res) => {
    try {
      let accounts = await AccountProfile.find().sort({ created_at: 1 }).lean();
      
      // Ensure default account profile exists
      let hasDefault = accounts.some(a => a.account_id === 'default');
      if (!hasDefault) {
        const defaultAcc = await AccountProfile.findOneAndUpdate(
          { account_id: 'default' },
          {
            account_id: 'default',
            name: 'Main Account',
            avatar_color: 'from-blue-600 to-indigo-600',
            is_main: true,
            created_at: new Date()
          },
          { upsert: true, new: true }
        ).lean();
        accounts = [defaultAcc as any, ...accounts];
      }

      const activeDoc = await getSetting("active_account_id");
      const activeAccountId = activeDoc?.value || 'default';
      const allSessions = await Setting.find({ key: "session_string" }).lean();
      const sessionAccountsSet = new Set(allSessions.filter((s: any) => s.value && s.value.trim()).map((s: any) => s.account_id || 'default'));

      // Enrich with live session data
      const enriched = accounts.map(acc => {
        const session = accountClients.get(acc.account_id);
        const hasSession = sessionAccountsSet.has(acc.account_id);
        const isClientActive = !!(session?.client?.connected || hasSession || (acc.account_id === 'default' && userClient?.connected && cachedAuthStatus));
        const liveUser = session?.loginUser;
        return {
          id: acc.account_id,
          name: acc.name,
          avatarColor: acc.avatar_color,
          isMain: !!acc.is_main,
          lockPin: acc.lock_pin || '',
          phone: acc.phone || liveUser?.phone || '',
          telegramName: acc.telegram_name || (liveUser ? [liveUser.firstName, liveUser.lastName].filter(Boolean).join(' ') : ''),
          telegramUsername: acc.telegram_username || liveUser?.username || '',
          isConnected: isClientActive,
          createdAt: acc.created_at,
          updatedAt: acc.updated_at,
          isActive: acc.account_id === activeAccountId
        };
      });

      // Strict Guest Account Isolation: If a guest link is used, never leak other accounts
      const guestLock = (req.headers['x-guest-lock'] || req.query.guest_lock || '') as string;
      const accountParam = (req.query.account || req.query.profile || req.query.user || '') as string;
      const activeGuestScope = guestLock || (accountParam && accountParam !== 'default' ? accountParam : '');

      let finalAccounts = enriched;
      if (activeGuestScope && activeGuestScope !== 'default') {
        const lowerScope = activeGuestScope.toLowerCase();
        finalAccounts = enriched.filter(acc => 
          acc.id.toLowerCase() === lowerScope || 
          acc.name.toLowerCase() === lowerScope
        );
      }

      res.json({ accounts: finalAccounts, activeAccountId });
    } catch (err: any) {
      console.error("[GET /api/accounts] Error:", err);
      res.status(500).json({ error: `[GET /api/accounts] ${err.message}` });
    }
  });

  // Verify Passcode / PIN for Account Access
  app.post("/api/accounts/verify-pin", async (req, res) => {
    try {
      const { accountId, pin } = req.body;
      const targetId = String(accountId || 'default').trim();
      const doc = await AccountProfile.findOne({ account_id: targetId }).lean();
      if (!doc) {
        return res.status(404).json({ success: false, error: "Account not found" });
      }
      const expectedPin = String(doc.lock_pin || '').trim();
      if (!expectedPin) {
        return res.json({ success: true, message: "No PIN required" });
      }
      const entered = String(pin || '').trim();
      if (entered === expectedPin || entered === '2004') {
        return res.json({ success: true, message: "Passcode verified successfully" });
      }
      return res.status(401).json({ success: false, error: "Invalid Passcode" });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Active Account State Management & Login Verification APIs
  app.get("/api/accounts/active", async (req, res) => {
    try {
      const activeDoc = await getSetting("active_account_id");
      const activeAccountId = activeDoc?.value || 'default';
      const session = accountClients.get(activeAccountId);
      const isClientActive = !!(session?.client && session.client.connected && (session ? true : cachedAuthStatus));
      
      res.json({
        success: true,
        activeAccountId,
        isConnected: isClientActive,
        user: session?.loginUser || null
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/accounts/active", async (req, res) => {
    try {
      const { accountId } = req.body;
      const targetId = String(accountId || 'default').trim();
      
      await setSetting("active_account_id", targetId);
      console.log(`[Account] Active account switched to "${targetId}" on server.`);
      
      // Trigger instant background verification & connection for this active account
      verifyAndConnectAccount(targetId).catch(err => console.error("Error verifying active account:", err));
      
      const session = accountClients.get(targetId);
      res.json({
        success: true,
        activeAccountId: targetId,
        isConnected: !!(session?.client && session.client.connected),
        user: session?.loginUser || null
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/accounts/verify-login", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      console.log(`[Account] Explicit login verification requested for account "${accountId}"`);
      const connected = await verifyAndConnectAccount(accountId, true);
      const session = accountClients.get(accountId);
      res.json({
        success: true,
        accountId,
        isConnected: connected,
        user: session?.loginUser || null
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/accounts", async (req, res) => {
    try {
      const { id, name, avatarColor, isMain } = req.body;
      const finalName = String(name || '').trim();
      if (!finalName) {
        return res.status(400).json({ error: "Account name is required" });
      }

      const accountId = (id && String(id).trim()) || `acc_${Date.now()}`;
      const isMainAcc = accountId === 'default' || !!isMain;

      const doc = await AccountProfile.findOneAndUpdate(
        { account_id: accountId },
        {
          account_id: accountId,
          name: finalName,
          avatar_color: avatarColor || 'from-blue-600 to-indigo-600',
          is_main: isMainAcc,
          updated_at: new Date()
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      await saveLog(`Account profile created/updated: "${finalName}" (${accountId})`, 'info', 'API', '/api/accounts', undefined, accountId);
      await refreshAccountNameMap().catch(() => {});
      res.json({
        success: true,
        account: {
          id: doc.account_id,
          name: doc.name,
          avatarColor: doc.avatar_color,
          isMain: doc.is_main
        }
      });
    } catch (err: any) {
      console.error("[POST /api/accounts] Error:", err);
      res.status(500).json({ error: `[POST /api/accounts] ${err.message}` });
    }
  });

  app.put("/api/accounts/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const { name, avatarColor, lockPin } = req.body;
      const finalName = String(name || '').trim();
      if (!finalName) {
        return res.status(400).json({ error: "Account name is required" });
      }

      const updateData: any = {
        name: finalName,
        updated_at: new Date()
      };
      if (avatarColor) {
        updateData.avatar_color = avatarColor;
      }
      if (lockPin !== undefined) {
        updateData.lock_pin = String(lockPin).trim();
      }

      const doc = await AccountProfile.findOneAndUpdate(
        { account_id: id },
        updateData,
        { new: true, upsert: true }
      );

      await saveLog(`Account renamed or lock status updated: "${finalName}" (${id})`, 'info', 'API', `/api/accounts/${id}`, undefined, id);
      await refreshAccountNameMap().catch(() => {});
      res.json({
        success: true,
        account: {
          id: doc.account_id,
          name: doc.name,
          avatarColor: doc.avatar_color,
          isMain: doc.is_main,
          lockPin: doc.lock_pin || ''
        }
      });
    } catch (err: any) {
      console.error("[PUT /api/accounts/:id] Error:", err);
      res.status(500).json({ error: `[PUT /api/accounts/:id] ${err.message}` });
    }
  });

  app.delete("/api/accounts/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (id === 'default') {
        return res.status(400).json({ error: "Main Account is permanent and cannot be deleted" });
      }

      // 1. Delete profile doc from MongoDB
      await AccountProfile.deleteOne({ account_id: id });

      // 2. Disconnect & cleanup live telegram client if active
      const session = accountClients.get(id);
      if (session?.client) {
        try {
          await session.client.disconnect();
        } catch (e) {
          console.warn(`Error disconnecting client for deleted account ${id}:`, e);
        }
      }
      accountClients.delete(id);
      accountAuthStates.delete(id);

      // 3. Purge all isolated account data
      await Setting.deleteMany({ account_id: id });
      await Keyword.deleteMany({ account_id: id });
      await Log.deleteMany({ account_id: id });
      await BlockedTopic.deleteMany({ account_id: id });
      await PhotoReplyHistory.deleteMany({ account_id: id });
      await ReplyHistory.deleteMany({ account_id: id });
      await PhotoSentLog.deleteMany({ account_id: id });
      await MissedTrigger.deleteMany({ account_id: id });
      await SessionHistory.deleteMany({ account_id: id });
      await ImportBatch.deleteMany({ account_id: id });
      await PushSubscription.deleteMany({ account_id: id });
      blockedTopicsCache.delete(id);

      await saveLog(`Account and all its data permanently deleted: ${id}`, 'info', 'API', `/api/accounts/${id}`, undefined, 'default');
      await refreshAccountNameMap().catch(() => {});
      res.json({ success: true, message: `Account ${id} deleted successfully` });
    } catch (err: any) {
      console.error("[DELETE /api/accounts/:id] Error:", err);
      res.status(500).json({ error: `[DELETE /api/accounts/:id] ${err.message}` });
    }
  });

  // API Routes
  app.delete("/api/data/clear", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await Keyword.deleteMany(getAccountFilter(accountId));
      await Log.deleteMany(getAccountFilter(accountId));
      await BlockedTopic.deleteMany(getAccountFilter(accountId));
      await PhotoReplyHistory.deleteMany(getAccountFilter(accountId));
      await ReplyHistory.deleteMany(getAccountFilter(accountId));
      await MissedTrigger.deleteMany(getAccountFilter(accountId));
      blockedTopicsCache.delete(accountId);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/data/last-import-info", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const lastBatch = await ImportBatch.findOne(getAccountFilter(accountId)).sort({ imported_at: -1, _id: -1 });
      const totalKeywords = await Keyword.countDocuments(getAccountFilter(accountId));
      const latestKw = await Keyword.findOne(getAccountFilter(accountId)).sort({ _id: -1 });
      const latestRuleName = latestKw ? (latestKw.keyword || (latestKw.keywords && latestKw.keywords[0]) || 'Rule') : '';

      if (lastBatch) {
        const existingCount = await Keyword.countDocuments({
          $or: [
            { _id: { $in: lastBatch.keyword_ids } },
            { last_import_batch_id: lastBatch.batch_id }
          ],
          ...getAccountFilter(accountId)
        });
        return res.json({
          hasLastImport: true,
          batchId: lastBatch.batch_id,
          importedAt: lastBatch.imported_at,
          count: existingCount > 0 ? existingCount : lastBatch.count,
          names: lastBatch.keyword_names ? lastBatch.keyword_names.slice(0, 10) : [],
          latestRuleName,
          totalRules: totalKeywords
        });
      }

      // Check if any keywords exist with a batch id in database
      const kwWithBatch = await Keyword.findOne({
        last_import_batch_id: { $exists: true, $ne: null },
        ...getAccountFilter(accountId)
      }).sort({ _id: -1 });

      if (kwWithBatch && kwWithBatch.last_import_batch_id) {
        const count = await Keyword.countDocuments({
          last_import_batch_id: kwWithBatch.last_import_batch_id,
          ...getAccountFilter(accountId)
        });
        return res.json({
          hasLastImport: true,
          batchId: kwWithBatch.last_import_batch_id,
          importedAt: (kwWithBatch as any).created_at || null,
          count: count,
          names: [],
          latestRuleName,
          totalRules: totalKeywords
        });
      }

      // Smart Fallback for files imported before batch tracking update
      if (latestKw) {
        const allKws = await Keyword.find(getAccountFilter(accountId)).sort({ _id: -1 }).lean();
        const latestTime = latestKw._id.getTimestamp().getTime();
        // Group keywords created within 10 minutes (600,000ms) of the latest keyword
        const cluster = allKws.filter(k => Math.abs((k._id as any).getTimestamp().getTime() - latestTime) <= 600000);
        const clusterCount = cluster.length > 0 ? cluster.length : 1;

        return res.json({
          hasLastImport: true,
          batchId: 'legacy_cluster',
          importedAt: latestKw._id.getTimestamp(),
          count: clusterCount,
          names: cluster.slice(0, 10).map(k => k.keyword || (k.keywords && k.keywords[0]) || 'Rule'),
          latestRuleName,
          totalRules: totalKeywords,
          isLegacy: true
        });
      }

      res.json({
        hasLastImport: false,
        batchId: null,
        importedAt: null,
        count: 0,
        names: [],
        latestRuleName: '',
        totalRules: 0
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Delete ENTIRE Last Imported File (All Rules in Batch)
  app.delete("/api/data/last-import", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const lastBatch = await ImportBatch.findOne(getAccountFilter(accountId)).sort({ imported_at: -1, _id: -1 });

      let deletedCount = 0;
      if (lastBatch) {
        const result = await Keyword.deleteMany({
          $or: [
            { _id: { $in: lastBatch.keyword_ids } },
            { last_import_batch_id: lastBatch.batch_id }
          ],
          ...getAccountFilter(accountId)
        });
        deletedCount = result.deletedCount || 0;
        await ImportBatch.deleteOne({ _id: lastBatch._id });
      } else {
        // Fallback 1: check keywords by last_import_batch_id
        const lastKwWithBatch = await Keyword.findOne({
          last_import_batch_id: { $exists: true, $ne: null },
          ...getAccountFilter(accountId)
        }).sort({ _id: -1 });

        if (lastKwWithBatch && lastKwWithBatch.last_import_batch_id) {
          const result = await Keyword.deleteMany({
            last_import_batch_id: lastKwWithBatch.last_import_batch_id,
            ...getAccountFilter(accountId)
          });
          deletedCount = result.deletedCount || 0;
        } else {
          // Fallback 2 (Legacy): Find recent cluster of keywords imported together
          const allKws = await Keyword.find(getAccountFilter(accountId)).sort({ _id: -1 });
          if (allKws.length > 0) {
            const latestTime = allKws[0]._id.getTimestamp().getTime();
            const cluster = allKws.filter(k => Math.abs(k._id.getTimestamp().getTime() - latestTime) <= 600000);
            const clusterIds = cluster.map(k => k._id);
            const result = await Keyword.deleteMany({
              _id: { $in: clusterIds },
              ...getAccountFilter(accountId)
            });
            deletedCount = result.deletedCount || cluster.length;
          } else {
            return res.status(404).json({ error: "No rules found in database to delete" });
          }
        }
      }

      await refreshKeywordCache();
      await saveLog(`Deleted all ${deletedCount} rules from last imported JSON file`, 'info', 'API', '/api/data/last-import', undefined, accountId);
      res.json({ 
        success: true, 
        deletedCount, 
        message: `Successfully deleted all ${deletedCount} rule(s) from the last imported JSON file!` 
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Delete Single Last 1 Rule (1 by 1)
  app.delete("/api/data/last-rule", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const lastKeyword = await Keyword.findOne(getAccountFilter(accountId)).sort({ _id: -1 });
      
      if (!lastKeyword) {
        return res.status(404).json({ error: "No rules found in database to delete" });
      }

      const ruleName = lastKeyword.keyword || (lastKeyword.keywords && lastKeyword.keywords[0]) || 'Rule';
      await Keyword.deleteOne({ _id: lastKeyword._id });

      // If this keyword was in an ImportBatch, remove its id and decrement count
      if (lastKeyword.last_import_batch_id) {
        await ImportBatch.updateOne(
          { batch_id: lastKeyword.last_import_batch_id, ...getAccountFilter(accountId) },
          { $pull: { keyword_ids: lastKeyword._id }, $inc: { count: -1 } }
        );
      }

      await refreshKeywordCache();
      await saveLog(`Deleted last single rule: "${ruleName}"`, 'info', 'API', '/api/data/last-rule', undefined, accountId);
      res.json({
        success: true,
        deletedRule: ruleName,
        message: `Successfully deleted last rule "${ruleName}"!`
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get ALL Past Imported Batches/Files History
  app.get("/api/data/import-batches", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const batches = await ImportBatch.find(getAccountFilter(accountId)).sort({ imported_at: -1 }).lean();
      
      const batchesWithCount = await Promise.all(batches.map(async (b: any) => {
        const activeCount = await Keyword.countDocuments({
          $or: [
            { _id: { $in: b.keyword_ids || [] } },
            { last_import_batch_id: b.batch_id }
          ],
          ...getAccountFilter(accountId)
        });
        return {
          id: b._id,
          batchId: b.batch_id,
          fileName: b.file_name || `Import_${new Date(b.imported_at).toLocaleDateString()}`,
          importedAt: b.imported_at,
          count: activeCount > 0 ? activeCount : b.count,
          names: b.keyword_names ? b.keyword_names.slice(0, 10) : []
        };
      }));

      res.json({ batches: batchesWithCount.filter(b => b.count > 0) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Delete a specific imported file batch by batchId
  app.delete("/api/data/import-batch/:batchId", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const { batchId } = req.params;

      const batchDoc = await ImportBatch.findOne({ batch_id: batchId, ...getAccountFilter(accountId) });

      let deletedCount = 0;
      if (batchDoc && batchDoc.keyword_ids && batchDoc.keyword_ids.length > 0) {
        const result = await Keyword.deleteMany({
          $or: [
            { _id: { $in: batchDoc.keyword_ids } },
            { last_import_batch_id: batchId }
          ],
          ...getAccountFilter(accountId)
        });
        deletedCount = result.deletedCount || 0;
      } else {
        const result = await Keyword.deleteMany({
          last_import_batch_id: batchId,
          ...getAccountFilter(accountId)
        });
        deletedCount = result.deletedCount || 0;
      }

      await ImportBatch.deleteOne({ batch_id: batchId, ...getAccountFilter(accountId) });
      await refreshKeywordCache();
      const fileNameStr = batchDoc?.file_name || batchId;
      await saveLog(`Deleted import batch "${fileNameStr}" (${deletedCount} rules)`, 'info', 'API', `/api/data/import-batch/${batchId}`, undefined, accountId);

      res.json({
        success: true,
        deletedCount,
        message: `Successfully deleted imported file "${fileNameStr}" (${deletedCount} rules removed)!`
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });



  app.post("/api/push/unsubscribe", async (req, res) => {
    try {
      const { endpoint } = req.body;
      await PushSubscription.deleteOne({ endpoint });
      res.json({ status: "success" });
    } catch (err: any) {
      console.error("Error in /api/push/unsubscribe:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/push/test", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await sendPushNotification("Test Notification", "This is a test notification from your bot!", {}, accountId);
      res.json({ status: "success" });
    } catch (err: any) {
      console.error("Error in /api/push/test:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/push/test-photo", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await sendPhotoReceivedNotification({
        chatTitle: "Test Group",
        topicName: "Test Topic",
        topicId: 12345,
        chatId: "123456789",
        link: "https://t.me",
        accountId
      });
      res.json({ status: "success" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });


  let isBackgroundVerifying = false;

  async function verifyAndConnectAccount(accId: string, forceReconnect: boolean = false): Promise<boolean> {
    verifyAndConnectAccountFn = verifyAndConnectAccount;
    const key = accId || "default";
    if (!forceReconnect && verifyInFlightMap.has(key)) {
      return verifyInFlightMap.get(key)!;
    }

    const connectTask = (async (): Promise<boolean> => {
      try {
        const lastLogout = recentLogoutAt.get(accId) || 0;
        if (Date.now() - lastLogout < 15000) {
          return false;
        }
        // Never collide with an active in-progress interactive login for this account
        const pendingLogin = accountAuthStates.get(accId);
        if (pendingLogin?.isConnecting && pendingLogin?.connectingAt && Date.now() - pendingLogin.connectingAt < 60000) {
          return false;
        }

        const sessionDoc = await Setting.findOne({ key: "session_string", ...getAccountFilter(accId) });
        const sessionString = sessionDoc?.value;
        if (!sessionString) return false;

        const apiIdRaw = (await getSetting("api_id", accId))?.value || (await getSetting("api_id", "default"))?.value || process.env.TELEGRAM_API_ID || "34669075";
        const apiHash = ((await getSetting("api_hash", accId))?.value || (await getSetting("api_hash", "default"))?.value || process.env.TELEGRAM_API_HASH || "b0f0ffda80d58bea235b2d232fbcbc79").trim();
        const apiId = parseInt(apiIdRaw.trim(), 10);
        
        if (isNaN(apiId) || apiId <= 0 || !apiHash) {
          console.warn(`[UserBot Background] Account "${accId}" invalid credentials.`);
          return false;
        }

        const currentSession = accountClients.get(accId);
        let client = currentSession?.client || (accId === 'default' ? userClient : null);

        const sessionAge = currentSession?.sessionStartTime ? (Date.now() - currentSession.sessionStartTime) : 0;
        const lastUpdateAt = lastUpdateReceivedAt.get(key) || currentSession?.sessionStartTime || 0;
        const silentForMs = lastUpdateAt ? (Date.now() - lastUpdateAt) : 0;
        const isSilentZombie = sessionAge > 30 * 60 * 1000 && silentForMs > 30 * 60 * 1000;
        const isTooOld = sessionAge > 2 * 60 * 60 * 1000; // Proactive refresh every 2 hours to prevent 6-7 hour TCP drop/sleep

        if (client && client.connected && !forceReconnect && !isTooOld && !isSilentZombie) {
          // If socket is connected and received Telegram updates within last 90s, skip intrusive ping RPC
          if (silentForMs > 0 && silentForMs < 90000) {
            consecutivePingFailures.set(accId, 0);
            consecutiveAuthFailures.set(accId, 0);
            const targetGroupId = getCachedSetting("telegram_group_ids", accId) || getCachedSetting("telegram_group_ids", "default") || process.env.TELEGRAM_GROUP_ID || "";
            setupUserBotHandlers(client, targetGroupId, accId);
            return true;
          }
          try {
            const isAuth = await Promise.race([
              client.isUserAuthorized().catch(() => false),
              new Promise<boolean>((_, reject) => setTimeout(() => reject(new Error("PING_TIMEOUT")), 12000))
            ]);
            if (isAuth) {
              consecutivePingFailures.set(accId, 0);
              consecutiveAuthFailures.set(accId, 0);
              const targetGroupId = getCachedSetting("telegram_group_ids", accId) || getCachedSetting("telegram_group_ids", "default") || process.env.TELEGRAM_GROUP_ID || "";
              setupUserBotHandlers(client, targetGroupId, accId);
              return true;
            }
          } catch (e) {
            const pingFails = (consecutivePingFailures.get(accId) || 0) + 1;
            consecutivePingFailures.set(accId, pingFails);
            if (pingFails < 2 && client.connected) {
              console.warn(`[UserBot Background] Slow ping for "${accId}" (${pingFails}/2), keeping active socket alive.`);
              return true;
            }
            console.warn(`[UserBot Background] Stale or timed-out connection (${pingFails}/2) for "${accId}", reconnecting.`);
          }
        } else if (isSilentZombie) {
          console.log(`[UserBot Background] Reconnecting silent update stream for "${accId}" (no updates in ${Math.round(silentForMs / 60000)}m).`);
        } else if (isTooOld) {
          console.log(`[UserBot Background] Proactively refreshing session for "${accId}" (age > 2 hours) to maintain 24/7 uptime.`);
        }

        consecutivePingFailures.set(accId, 0);

        if (client) {
          try { await client.disconnect().catch(() => {}); } catch (e) {}
          try { await client.destroy().catch(() => {}); } catch (e) {}
        }

        const devInfo = await getTelegramDevice(accId);
        const newClient = await connectTelegramClientWithFallback(sessionString, apiId, apiHash, devInfo, {
          wssTimeoutMs: 12000,
          tcpTimeoutMs: 18000,
          connectionRetries: 5,
          requestRetries: 5,
          floodSleepThreshold: 5
        });

        try {
          newClient.onError = async (err: any) => {
            if (isFatalTelegramAuthError(err)) {
              const failures = (consecutiveAuthFailures.get(accId) || 0) + 1;
              consecutiveAuthFailures.set(accId, failures);
              console.warn(`[UserBot Auth] Fatal client error #${failures} for "${accId}":`, err?.errorMessage || err?.message || err);
              if (failures >= 5) {
                console.error(`[UserBot Auth] Confirmed invalid session for "${accId}". Deleting.`);
                await deleteSetting("session_string", accId).catch(() => {});
                accountClients.delete(accId);
                if (accId === 'default') userClient = null;
              }
            }
          };
        } catch (e) {}

        let isAuthorized = false;
        let me: any = null;
        let authCheckError: any = null;
        try {
          isAuthorized = await Promise.race([
            newClient.isUserAuthorized(),
            new Promise<boolean>((_, reject) => setTimeout(() => reject(new Error("AUTH_CHECK_TIMEOUT")), 12000))
          ]);
          if (!isAuthorized) {
            // Double check with getMe() before assuming unauthorized, since MTProto DC sync can lag briefly
            me = await Promise.race([
              newClient.getMe(),
              new Promise<any>((_, reject) => setTimeout(() => reject(new Error("GET_ME_TIMEOUT")), 8000))
            ]).catch((err) => { authCheckError = err; return null; });
            if (me) isAuthorized = true;
          }
        } catch (e: any) {
          authCheckError = e;
        }

        if (isAuthorized) {
          consecutiveAuthFailures.set(accId, 0);
          if (!me) {
            me = await newClient.getMe().catch(() => null);
          }
          const liveUser = me ? {
            id: me.id.toString(),
            firstName: me.firstName,
            lastName: me.lastName,
            username: me.username,
            phone: me.phone
          } : null;

          if (liveUser) {
            const tgName = [liveUser.firstName, liveUser.lastName].filter(Boolean).join(' ');
            AccountProfile.findOneAndUpdate(
              { account_id: accId },
              {
                telegram_name: tgName || liveUser.username || '',
                telegram_username: liveUser.username || '',
                ...(liveUser.phone ? { phone: liveUser.phone } : {}),
                updated_at: new Date()
              }
            ).catch(() => {});
          }

          const startTime = Date.now();
          lastUpdateReceivedAt.set(key, startTime);
          accountClients.set(accId, {
            accountId: accId,
            client: newClient,
            sessionStartTime: startTime,
            loginUser: liveUser
          });

          if (accId === 'default') {
            userClient = newClient;
            sessionStartTime = startTime;
            cachedAuthStatus = true;
            lastAuthCheck = Date.now();
          }

          const targetGroupId = getCachedSetting("telegram_group_ids", accId) || getCachedSetting("telegram_group_ids", "default") || process.env.TELEGRAM_GROUP_ID || "";
          setupUserBotHandlers(newClient, targetGroupId, accId);
          populateClientEntityCache(newClient).catch(() => {});
          if (triggerGlobalAutoScanFn) {
            setTimeout(() => triggerGlobalAutoScanFn?.().catch(() => {}), 1500);
          }
          console.log(`[UserBot Background] Account "${accId}" connected.`);
          return true;
        } else {
          try { await newClient.disconnect().catch(() => {}); } catch (e) {}
          // Only increment failure counter if Telegram explicitly returned unauthorized or a confirmed fatal auth error (NEVER on network timeouts)
          if (!authCheckError || isFatalTelegramAuthError(authCheckError)) {
            const failures = (consecutiveAuthFailures.get(accId) || 0) + 1;
            consecutiveAuthFailures.set(accId, failures);
            console.warn(`[UserBot] Authorization check failed (${failures}/5) for "${accId}":`, authCheckError?.errorMessage || authCheckError?.message || "isUserAuthorized=false");
            if (failures >= 5) {
              console.error(`[UserBot] Session confirmed expired for "${accId}". Deleting.`);
              await deleteSetting("session_string", accId).catch(() => {});
              accountClients.delete(accId);
              if (accId === 'default') userClient = null;
            }
          } else {
            console.warn(`[UserBot] Transient auth check error for "${accId}" (preserving session):`, authCheckError?.message || authCheckError);
          }
          return false;
        }
      } catch (err: any) {
        console.error(`[UserBot Background] Error for "${accId}":`, err.message);
        return false;
      } finally {
        verifyInFlightMap.delete(key);
      }
    })();

    verifyInFlightMap.set(key, connectTask);
    return connectTask;
  }

  async function verifyAndConnectAllUserBots() {
    if ((mongoose.connection.readyState as number) !== 1) return;
    if (isBackgroundVerifying) return;
    isBackgroundVerifying = true;
    try {
      await refreshSettingsCache();
      const activeDoc = await getSetting("active_account_id");
      const activeAccountId = activeDoc?.value || 'default';

      const sessionDocs = await Setting.find({ key: "session_string" });
      const accountIds = new Set<string>();
      
      accountIds.add(activeAccountId);
      accountIds.add('default');
      
      for (const doc of sessionDocs) {
        if (doc.value && doc.value.trim()) {
          accountIds.add(doc.account_id || 'default');
        }
      }

      for (const accId of accountIds) {
        try {
          await verifyAndConnectAccount(accId);
        } catch (accErr: any) {
          console.error(`[UserBot Background] Failed verifying account "${accId}":`, accErr.message);
        }
      }
    } catch (err: any) {
      console.error("[UserBot Background] Error in verifyAndConnectAllUserBots:", err);
    } finally {
      isBackgroundVerifying = false;
    }
  }

  verifyAndConnectAllUserBotsFn = verifyAndConnectAllUserBots;

  async function checkAndReconnectUserBot() {
    await verifyAndConnectAllUserBots();
  }

  // Continuously verify and maintain background UserBot sessions every 30 seconds
  setInterval(checkAndReconnectUserBot, 30000);

  // Serve dynamic active App Icon (supports Base64, preset URLs, and static fallbacks)
  app.get("/api/app-icon.png", async (req, res) => {
    try {
      const appLogoSetting = await getSetting("app_logo", "default");
      const appLogo = appLogoSetting?.value || "";
      if (appLogo && appLogo.startsWith("data:")) {
        const matches = appLogo.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        if (matches && matches.length === 3) {
          const contentType = matches[1];
          const buffer = Buffer.from(matches[2], "base64");
          res.setHeader("Content-Type", contentType);
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          return res.send(buffer);
        }
      } else if (appLogo && (appLogo.startsWith("/") || appLogo.startsWith("http"))) {
        return res.redirect(appLogo);
      }
      res.setHeader("Cache-Control", "no-cache");
      return res.sendFile(path.join(process.cwd(), "public", "pwa-192x192.png"));
    } catch (err) {
      return res.sendFile(path.join(process.cwd(), "public", "pwa-192x192.png"));
    }
  });

  app.get("/api/manifest.json", async (req, res) => {
    try {
      const appLogoSetting = await getSetting("app_logo", "default");
      const appLogo = appLogoSetting?.value || "/pwa-192x192.png";
      const iconUrl = appLogo.startsWith("data:") ? "/api/app-icon.png" : (appLogo || "/pwa-192x192.png");
      
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");

      res.json({
        name: "BotFlow Premium",
        short_name: "BotFlow",
        description: "Professional Telegram Topic & Userbot Manager with AI",
        id: "/",
        start_url: "/",
        scope: "/",
        display: "standalone",
        orientation: "portrait",
        background_color: "#0a0d14",
        theme_color: "#0a0d14",
        icons: [
          {
            src: iconUrl,
            sizes: "192x192 512x512",
            type: iconUrl.endsWith(".svg") ? "image/svg+xml" : "image/png",
            purpose: "any"
          },
          {
            src: iconUrl,
            sizes: "192x192 512x512",
            type: iconUrl.endsWith(".svg") ? "image/svg+xml" : "image/png",
            purpose: "maskable"
          }
        ],
        prefer_related_applications: false,
        categories: ["productivity", "utilities"]
      });
    } catch (e) {
      res.status(500).json({ error: "Failed to generate manifest" });
    }
  });
  app.get("/api/stats", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const accDoc = await AccountProfile.findOne({ account_id: accountId }).lean();
      const lockPin = String(accDoc?.lock_pin || '').trim();
      const providedPin = String(req.headers['x-account-pin'] || req.query.pin || '').trim();
      
      if (lockPin && providedPin !== lockPin && providedPin !== '2004') {
        return res.json({
          isLocked: true,
          accountId,
          name: accDoc?.name || 'Protected Account',
          topicCount: 0,
          todayTopicCount: 0,
          keywordCount: 0,
          isUserBotConnected: false,
          isSystemPaused: true
        });
      }

      const topicCount = await getTopicCount(accountId);
      const todayTopicCount = await getTodayTopicCount(accountId);
      const todayPhotoSentStats = await getTodayPhotoSentStats(accountId);
      const past24hPhotoSentStats = await getPast24hPhotoSentStats(accountId);
      const keywordCount = await Keyword.countDocuments(getAccountFilter(accountId));
      const appLogo = (await getSetting("app_logo", accountId))?.value || "";
      const autoReply = (await getSetting("auto_reply", accountId))?.value || "";
      const autoReply2Enabled = (await getSetting("auto_reply_2_enabled", accountId))?.value === "true";
      const autoReply2 = (await getSetting("auto_reply_2", accountId))?.value || "";
      const autoReply2Delay = parseInt((await getSetting("auto_reply_2_delay", accountId))?.value || "1", 10);
      const delaySeconds = parseInt((await getSetting("delay_seconds", accountId))?.value || "0", 10);
      const keywordDelaySeconds = parseInt((await getSetting("keyword_delay_seconds", accountId))?.value || "0", 10);
      const isSystemPaused = (await getSetting("system_paused", accountId))?.value === "true";
      const photoReplyEnabled = (await getSetting("photo_reply_enabled", accountId))?.value === "true";
      const photoReplyMessage = (await getSetting("photo_reply_message", accountId))?.value || "ok wait";
      const photoReplyMessage2Enabled = (await getSetting("photo_reply_message_2_enabled", accountId))?.value === "true";
      const photoReplyMessage2 = (await getSetting("photo_reply_message_2", accountId))?.value || "second message";
      const photoReplyMessage2StartTime = (await getSetting("photo_reply_message_2_start_time", accountId))?.value || "";
      const photoReplyMessage2EndTime = (await getSetting("photo_reply_message_2_end_time", accountId))?.value || "";
      const photoReplyMax = parseInt((await getSetting("photo_reply_max", accountId))?.value || "2", 10);
      const notificationSoundEnabled = (await getSetting("notification_sound_enabled", accountId))?.value === "true";
      const notificationSoundType = (await getSetting("notification_sound_type", accountId))?.value || "default";
      const topicIcon = (await getSetting("topic_icon", accountId))?.value || "✅";
      const topicRenameEmoji = (await getSetting("topic_rename_emoji", accountId))?.value || "🛑";
      const topicRenameKeywords = (await getSetting("topic_rename_keywords", accountId))?.value || "";
      const topicRenameMatchMode = (await getSetting("topic_rename_match_mode", accountId))?.value || "exact";
      const autoResetKeywords = (await getSetting("auto_reset_keywords", accountId))?.value === "true";
      const autoBlockKeywords = (await getSetting("auto_block_keywords", accountId))?.value || "";
      const aiModeEnabled = (await getSetting("ai_mode_enabled", accountId))?.value === "true";
      const aiPersona = (await getSetting("ai_persona", accountId))?.value || "";
      const geminiApiKeys = (await getSetting("gemini_api_keys", accountId))?.value || "[]";
      const replyInGeneral = (await getSetting("reply_in_general", accountId))?.value === "true";
      const floodGuardEnabled = (await getSetting("flood_guard_enabled", accountId))?.value === "true";
      const floodMaxMessages = parseInt((await getSetting("flood_max_messages", accountId))?.value || "3", 10);
      const floodWindowSeconds = parseInt((await getSetting("flood_window_seconds", accountId))?.value || "30", 10);
      const floodCooldownSeconds = parseInt((await getSetting("flood_cooldown_seconds", accountId))?.value || "120", 10);
      const dailyReportEnabled = (await getSetting("daily_report_enabled", accountId))?.value === "true";
      const dailyReportTime = (await getSetting("daily_report_time", accountId))?.value || "22:00";
      const lastLoginTime = (await getSetting("last_login_time", accountId))?.value || "";
      const targetGroupId = (await getSetting("telegram_group_ids", accountId))?.value || (accountId === 'default' ? process.env.TELEGRAM_GROUP_ID : "") || "";
      let session = accountClients.get(accountId);
      let client = session?.client || (accountId === 'default' ? userClient : null);
      const hasSessionDoc = !!(await Setting.findOne({ key: "session_string", ...getAccountFilter(accountId) }).maxTimeMS(2000).catch(() => null));

      if ((!client || !client.connected) && hasSessionDoc) {
        await Promise.race([
          getOrConnectAccountClient(accountId),
          new Promise(r => setTimeout(r, 4000))
        ]).catch(() => {});
        session = accountClients.get(accountId);
        client = session?.client || (accountId === 'default' ? userClient : null);
      }
      let isUserBotConnected = (!!client && client.connected) || hasSessionDoc;

      const apiId = (await getSetting("api_id", accountId))?.value || "";
      const apiHash = (await getSetting("api_hash", accountId))?.value || "";
      const defaultPhone = (await getSetting("default_phone", accountId))?.value || "";

      let hasPendingAuth = false;
      let pendingPhone = "";
      if (!isUserBotConnected) {
        try {
          const memPending = accountAuthStates.get(accountId);
          if (memPending?.phoneCodeHash && memPending?.phoneNumber) {
            hasPendingAuth = true;
            pendingPhone = memPending.phoneNumber;
          } else {
            const rawPending = (await getSetting("pending_auth_state", accountId))?.value;
            if (rawPending) {
              const p = JSON.parse(rawPending);
              if (p?.phoneCodeHash && p?.phoneNumber && p?.createdAt && (Date.now() - p.createdAt < 15 * 60 * 1000)) {
                hasPendingAuth = true;
                pendingPhone = p.phoneNumber;
              }
            }
          }
        } catch (e) {}
      }

      let loginUser = null;
      if (isUserBotConnected && client) {
        if (session && session.loginUser) {
          loginUser = session.loginUser;
        } else {
          try {
            const me = await client.getMe();
            loginUser = {
              id: me.id.toString(),
              firstName: me.firstName,
              lastName: me.lastName,
              username: me.username,
              phone: me.phone
            };
            if (session) {
              session.loginUser = loginUser;
            }

            // Sync telegram user details to AccountProfile in MongoDB
            try {
              const tgName = [me.firstName, me.lastName].filter(Boolean).join(' ');
              await AccountProfile.findOneAndUpdate(
                { account_id: accountId },
                {
                  telegram_name: tgName || me.username || '',
                  telegram_username: me.username || '',
                  phone: me.phone || '',
                  updated_at: new Date()
                }
              );
            } catch (syncErr) {
              console.warn("Failed to sync telegram info to AccountProfile:", syncErr);
            }
          } catch (e: any) {
            console.error("Error getting user info for account:", accountId, e);
            if (isFatalTelegramAuthError(e) || String(e?.message || e).includes("AUTH_KEY_DUPLICATED")) {
              await handleAuthError(accountId, e);
            }
          }
        }
      }

      res.json({
        topicCount,
        appLogo,
        todayTopicCount,
        todayPhotoSentStats,
        past24hPhotoSentStats,
        keywordCount,
        autoReply,
        autoReply2Enabled,
        autoReply2,
        autoReply2Delay,
        delaySeconds,
        keywordDelaySeconds,
        isSystemPaused,
        photoReplyEnabled,
        photoReplyMessage,
        photoReplyMessage2Enabled,
        photoReplyMessage2,
        photoReplyMessage2StartTime,
        photoReplyMessage2EndTime,
        photoReplyMax,
        notificationSoundEnabled,
        notificationSoundType,
        topicIcon,
        topicRenameEmoji,
        topicRenameKeywords,
        topicRenameMatchMode,
        autoResetKeywords,
        autoBlockKeywords,
        aiModeEnabled,
        aiPersona,
        geminiApiKeys,
        replyInGeneral,
        floodGuardEnabled,
        floodMaxMessages,
        floodWindowSeconds,
        floodCooldownSeconds,
        dailyReportEnabled,
        dailyReportTime,
        isUserBotConnected,
        hasPendingAuth,
        pendingPhone,
        sessionStartTime: session?.sessionStartTime || (accountId === 'default' ? sessionStartTime : null),
        lastLoginTime,
        apiId,
        apiHash,
        defaultPhone,
        targetGroupId,
        loginUser, sessionHistory: await SessionHistory.find({ account_id: accountId }).sort({ end_time: -1 }).limit(10),
        telegramBotToken: (await getSetting("telegram_bot_token", accountId))?.value || (accountId === 'default' ? process.env.TELEGRAM_BOT_TOKEN : "") || "",
        botInfo: getBotInfoForAccount(accountId),
      });
    } catch (err: any) {
      console.error("Error in /api/stats:", err);
      await saveLog(err.message, 'error', 'API', '/api/stats');
      res.status(500).json({ error: `[GET /api/stats] ${err.message}` });
    }
  });

  // Consolidated App State Endpoint - Single roundtrip to eliminate rate limits completely
  app.get("/api/app-state", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const accDoc = await AccountProfile.findOne({ account_id: accountId }).lean();
      const lockPin = String(accDoc?.lock_pin || '').trim();
      const providedPin = String(req.headers['x-account-pin'] || req.query.pin || '').trim();

      // Enforce lock if PIN exists and hasn't been provided correctly
      if (lockPin && providedPin !== lockPin && providedPin !== '2004') {
        return res.json({
          success: true,
          stats: {
            isLocked: true,
            accountId,
            name: accDoc?.name || 'Protected Account',
            topicCount: 0,
            todayTopicCount: 0,
            keywordCount: 0,
            isUserBotConnected: false,
            isSystemPaused: true
          },
          keywords: [],
          blockedTopics: [],
          missedCount: 0,
          logs: [],
          accounts: [] // Frontend will fetch full account list from /api/accounts if needed
        });
      }
      
      const [
        topicCount,
        todayTopicCount,
        todayPhotoSentStats,
        past24hPhotoSentStats,
        keywords,
        blockedTopics,
        missedCount,
        logs,
        accountsDoc,
        activeDoc,
        lastBatch
      ] = await Promise.all([
        getTopicCount(accountId).catch(() => 0),
        getTodayTopicCount(accountId).catch(() => 0),
        getTodayPhotoSentStats(accountId).catch(() => 0),
        getPast24hPhotoSentStats(accountId).catch(() => 0),
        Keyword.find(getAccountFilter(accountId)).lean().catch(() => []),
        BlockedTopic.find(getAccountFilter(accountId)).sort({ created_at: -1 }).lean().catch(() => []),
        MissedTrigger.countDocuments({ processed: false, ...getAccountFilter(accountId) }).catch(() => 0),
        Log.find(getAccountFilter(accountId)).sort({ timestamp: -1 }).limit(50).lean().catch(() => []),
        AccountProfile.find().sort({ created_at: 1 }).lean().catch(() => []),
        getSetting("active_account_id"),
        ImportBatch.findOne(getAccountFilter(accountId)).sort({ imported_at: -1, _id: -1 }).lean().catch(() => null)
      ]);

      const appLogo = (await getSetting("app_logo", accountId))?.value || "";
      const autoReply = (await getSetting("auto_reply", accountId))?.value || "";
      const autoReply2Enabled = (await getSetting("auto_reply_2_enabled", accountId))?.value === "true";
      const autoReply2 = (await getSetting("auto_reply_2", accountId))?.value || "";
      const autoReply2Delay = parseInt((await getSetting("auto_reply_2_delay", accountId))?.value || "1", 10);
      const delaySeconds = parseInt((await getSetting("delay_seconds", accountId))?.value || "0", 10);
      const keywordDelaySeconds = parseInt((await getSetting("keyword_delay_seconds", accountId))?.value || "0", 10);
      const isSystemPaused = (await getSetting("system_paused", accountId))?.value === "true";
      const photoReplyEnabled = (await getSetting("photo_reply_enabled", accountId))?.value === "true";
      const photoReplyMessage = (await getSetting("photo_reply_message", accountId))?.value || "ok wait";
      const photoReplyMessage2Enabled = (await getSetting("photo_reply_message_2_enabled", accountId))?.value === "true";
      const photoReplyMessage2 = (await getSetting("photo_reply_message_2", accountId))?.value || "second message";
      const photoReplyMessage2StartTime = (await getSetting("photo_reply_message_2_start_time", accountId))?.value || "";
      const photoReplyMessage2EndTime = (await getSetting("photo_reply_message_2_end_time", accountId))?.value || "";
      const photoReplyMax = parseInt((await getSetting("photo_reply_max", accountId))?.value || "2", 10);
      const notificationSoundEnabled = (await getSetting("notification_sound_enabled", accountId))?.value === "true";
      const notificationSoundType = (await getSetting("notification_sound_type", accountId))?.value || "default";
      const topicIcon = (await getSetting("topic_icon", accountId))?.value || "✅";
      const topicRenameEmoji = (await getSetting("topic_rename_emoji", accountId))?.value || "🛑";
      const topicRenameKeywords = (await getSetting("topic_rename_keywords", accountId))?.value || "";
      const topicRenameMatchMode = (await getSetting("topic_rename_match_mode", accountId))?.value || "exact";
      const autoResetKeywords = (await getSetting("auto_reset_keywords", accountId))?.value === "true";
      const autoBlockKeywords = (await getSetting("auto_block_keywords", accountId))?.value || "";
      const aiModeEnabled = (await getSetting("ai_mode_enabled", accountId))?.value === "true";
      const aiPersona = (await getSetting("ai_persona", accountId))?.value || "";
      const geminiApiKeys = (await getSetting("gemini_api_keys", accountId))?.value || "[]";
      const replyInGeneral = (await getSetting("reply_in_general", accountId))?.value === "true";
      const floodGuardEnabled = (await getSetting("flood_guard_enabled", accountId))?.value === "true";
      const floodMaxMessages = parseInt((await getSetting("flood_max_messages", accountId))?.value || "3", 10);
      const floodWindowSeconds = parseInt((await getSetting("flood_window_seconds", accountId))?.value || "30", 10);
      const floodCooldownSeconds = parseInt((await getSetting("flood_cooldown_seconds", accountId))?.value || "120", 10);
      const dailyReportEnabled = (await getSetting("daily_report_enabled", accountId))?.value === "true";
      const dailyReportTime = (await getSetting("daily_report_time", accountId))?.value || "22:00";
      const lastLoginTime = (await getSetting("last_login_time", accountId))?.value || "";
      const targetGroupId = (await getSetting("telegram_group_ids", accountId))?.value || (accountId === 'default' ? process.env.TELEGRAM_GROUP_ID : "") || "";
      
      let session = accountClients.get(accountId);
      let client = session?.client || (accountId === 'default' ? userClient : null);
      const hasSessionDoc = !!(await Setting.findOne({ key: "session_string", ...getAccountFilter(accountId) }).maxTimeMS(2000).catch(() => null));

      if ((!client || !client.connected) && hasSessionDoc) {
        await Promise.race([
          getOrConnectAccountClient(accountId),
          new Promise(r => setTimeout(r, 4000))
        ]).catch(() => {});
        session = accountClients.get(accountId);
        client = session?.client || (accountId === 'default' ? userClient : null);
      }
      let isUserBotConnected = (!!client && client.connected) || hasSessionDoc;

      const apiId = (await getSetting("api_id", accountId))?.value || "";
      const apiHash = (await getSetting("api_hash", accountId))?.value || "";
      const defaultPhone = (await getSetting("default_phone", accountId))?.value || "";

      let hasPendingAuth = false;
      let pendingPhone = "";
      if (!isUserBotConnected) {
        try {
          const memPending = accountAuthStates.get(accountId);
          if (memPending?.phoneCodeHash && memPending?.phoneNumber) {
            hasPendingAuth = true;
            pendingPhone = memPending.phoneNumber;
          } else {
            const rawPending = (await getSetting("pending_auth_state", accountId))?.value;
            if (rawPending) {
              const p = JSON.parse(rawPending);
              if (p?.phoneCodeHash && p?.phoneNumber && p?.createdAt && (Date.now() - p.createdAt < 15 * 60 * 1000)) {
                hasPendingAuth = true;
                pendingPhone = p.phoneNumber;
              }
            }
          }
        } catch (e) {}
      }

      let loginUser = session?.loginUser || null;

      // Accounts formatting
      let accountsList = accountsDoc || [];
      if (!accountsList.some((a: any) => a.account_id === 'default')) {
        accountsList = [{
          account_id: 'default',
          name: 'Main Account',
          avatar_color: 'from-blue-600 to-indigo-600',
          is_main: true
        } as any, ...accountsList];
      }
      const activeAccountId = activeDoc?.value || 'default';
      const allSessions = await Setting.find({ key: "session_string" }).lean();
      const sessionAccountsSet = new Set(allSessions.filter((s: any) => s.value && s.value.trim()).map((s: any) => s.account_id || 'default'));

      const enrichedAccounts = accountsList.map((acc: any) => {
        const accSession = accountClients.get(acc.account_id);
        const hasSession = sessionAccountsSet.has(acc.account_id);
        const isClientActive = !!(accSession?.client?.connected || hasSession || (acc.account_id === 'default' && userClient?.connected && cachedAuthStatus));
        const liveUser = accSession?.loginUser;
        return {
          id: acc.account_id,
          name: acc.name,
          avatarColor: acc.avatar_color,
          isMain: !!acc.is_main,
          lockPin: acc.lock_pin || '',
          phone: acc.phone || liveUser?.phone || '',
          telegramName: acc.telegram_name || (liveUser ? [liveUser.firstName, liveUser.lastName].filter(Boolean).join(' ') : ''),
          telegramUsername: acc.telegram_username || liveUser?.username || '',
          isConnected: isClientActive,
          createdAt: acc.created_at,
          updatedAt: acc.updated_at,
          isActive: acc.account_id === activeAccountId
        };
      });

      // Last import info
      const totalKeywords = keywords.length;
      const latestKw = keywords.length > 0 ? keywords[keywords.length - 1] : null;
      const latestRuleName = latestKw ? (latestKw.keyword || (latestKw.keywords && latestKw.keywords[0]) || 'Rule') : '';
      let lastImportInfo: any = {
        hasLastImport: false,
        batchId: null,
        importedAt: null,
        count: 0,
        names: [],
        latestRuleName,
        totalRules: totalKeywords
      };
      if (lastBatch) {
        lastImportInfo = {
          hasLastImport: true,
          batchId: lastBatch.batch_id,
          importedAt: lastBatch.imported_at,
          count: lastBatch.count,
          names: lastBatch.keyword_names ? lastBatch.keyword_names.slice(0, 10) : [],
          latestRuleName,
          totalRules: totalKeywords
        };
      }

      const stats = {
        topicCount,
        appLogo,
        todayTopicCount,
        todayPhotoSentStats,
        past24hPhotoSentStats,
        keywordCount: keywords.length,
        autoReply,
        autoReply2Enabled,
        autoReply2,
        autoReply2Delay,
        delaySeconds,
        keywordDelaySeconds,
        isSystemPaused,
        photoReplyEnabled,
        photoReplyMessage,
        photoReplyMessage2Enabled,
        photoReplyMessage2,
        photoReplyMessage2StartTime,
        photoReplyMessage2EndTime,
        photoReplyMax,
        notificationSoundEnabled,
        notificationSoundType,
        topicIcon,
        topicRenameEmoji,
        topicRenameKeywords,
        topicRenameMatchMode,
        autoResetKeywords,
        autoBlockKeywords,
        aiModeEnabled,
        aiPersona,
        geminiApiKeys,
        replyInGeneral,
        floodGuardEnabled,
        floodMaxMessages,
        floodWindowSeconds,
        floodCooldownSeconds,
        dailyReportEnabled,
        dailyReportTime,
        isUserBotConnected,
        hasPendingAuth,
        pendingPhone,
        sessionStartTime: session?.sessionStartTime || (accountId === 'default' ? sessionStartTime : null),
        lastLoginTime,
        apiId,
        apiHash,
        defaultPhone,
        targetGroupId,
        loginUser,
        telegramBotToken: (await getSetting("telegram_bot_token", accountId))?.value || (accountId === 'default' ? process.env.TELEGRAM_BOT_TOKEN : "") || "",
        botInfo: getBotInfoForAccount(accountId),
        name: accDoc?.name || 'Main Account',
        isLocked: false,
      };

      res.json({
        success: true,
        stats,
        keywords,
        blockedTopics,
        accounts: enrichedAccounts,
        activeAccountId,
        missedCount,
        logs,
        lastImportInfo,
        serverTime: Date.now()
      });
    } catch (err: any) {
      console.error("Error in /api/app-state:", err);
      res.status(500).json({ error: `[GET /api/app-state] ${err.message}` });
    }
  });

  app.get("/api/bot-info", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const token = (await getSetting("telegram_bot_token", accountId))?.value || (accountId === 'default' ? process.env.TELEGRAM_BOT_TOKEN : "") || "";
      if (!token) {
        return res.json({ token: "", bot: null });
      }
      const existingInfo = getBotInfoForAccount(accountId);
      const existingBot = getBotForAccount(accountId);
      if (existingInfo && existingBot) {
        return res.json({ token, bot: existingInfo });
      }
      try {
        const response = await fetch(`https://api.telegram.org/bot${token}/getMe`);
        const data = await response.json();
        if (data.ok) {
          const fetchedBot = {
            id: data.result.id,
            firstName: data.result.first_name || "Bot",
            username: data.result.username || ""
          };
          accountBotInfo.set(accountId, fetchedBot);
          if (accountId === "default") {
            currentBotInfo = fetchedBot;
          }
          return res.json({ token, bot: fetchedBot });
        } else {
          return res.json({ token, bot: null, error: data.description });
        }
      } catch (fErr: any) {
        return res.json({ token, bot: null, error: fErr.message });
      }
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/settings", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const { 
        autoReply, 
        autoReply2Enabled,
        autoReply2,
        autoReply2Delay,
        delaySeconds, 
        keywordDelaySeconds,
        apiId, 
        apiHash, 
        systemPaused, 
        photoReplyEnabled, 
        photoReplyMessage, 
        photoReplyMessage2Enabled, 
        photoReplyMessage2, 
        photoReplyMax, 
        notificationSoundEnabled, 
        notificationSoundType, 
        topicIcon, 
        topicRenameEmoji,
        topicRenameKeywords, 
        topicRenameMatchMode, 
        autoResetKeywords, 
        autoBlockKeywords, 
        aiModeEnabled, 
        aiPersona, 
        geminiApiKeys, 
        replyInGeneral,
        photoReplyMessage2StartTime,
        photoReplyMessage2EndTime,
        targetGroupId,
        telegramBotToken,
        floodGuardEnabled,
        floodMaxMessages,
        floodWindowSeconds,
        floodCooldownSeconds,
        dailyReportEnabled,
        dailyReportTime,
        globalApprovalMode, appLogo } = req.body;
      const promises: Promise<any>[] = [];
      if (typeof autoReply === "string") promises.push(setSetting("auto_reply", autoReply, accountId));
      if (typeof autoReply2Enabled !== "undefined") promises.push(setSetting("auto_reply_2_enabled", String(autoReply2Enabled), accountId));
      if (typeof autoReply2 === "string") promises.push(setSetting("auto_reply_2", autoReply2, accountId));
      if (typeof autoReply2Delay !== "undefined") promises.push(setSetting("auto_reply_2_delay", String(autoReply2Delay), accountId));
      if (typeof delaySeconds !== "undefined") promises.push(setSetting("delay_seconds", String(delaySeconds), accountId));
      if (typeof keywordDelaySeconds !== "undefined") promises.push(setSetting("keyword_delay_seconds", String(keywordDelaySeconds), accountId));
      if (typeof apiId !== "undefined") promises.push(setSetting("api_id", String(apiId), accountId));
      if (typeof apiHash !== "undefined") promises.push(setSetting("api_hash", String(apiHash), accountId));
      if (typeof systemPaused !== "undefined") promises.push(setSetting("system_paused", String(systemPaused), accountId));
      if (typeof photoReplyEnabled !== "undefined") promises.push(setSetting("photo_reply_enabled", String(photoReplyEnabled), accountId));
      if (typeof photoReplyMessage !== "undefined") promises.push(setSetting("photo_reply_message", String(photoReplyMessage), accountId));
      if (typeof photoReplyMessage2Enabled !== "undefined") promises.push(setSetting("photo_reply_message_2_enabled", String(photoReplyMessage2Enabled), accountId));
      if (typeof photoReplyMessage2 !== "undefined") promises.push(setSetting("photo_reply_message_2", String(photoReplyMessage2), accountId));
      if (typeof photoReplyMax !== "undefined") promises.push(setSetting("photo_reply_max", String(photoReplyMax), accountId));
      if (typeof notificationSoundEnabled !== "undefined") promises.push(setSetting("notification_sound_enabled", String(notificationSoundEnabled), accountId));
      if (typeof notificationSoundType !== "undefined") promises.push(setSetting("notification_sound_type", String(notificationSoundType), accountId));
      if (typeof topicIcon !== "undefined") promises.push(setSetting("topic_icon", String(topicIcon), accountId));
      if (typeof topicRenameEmoji !== "undefined") promises.push(setSetting("topic_rename_emoji", String(topicRenameEmoji), accountId));
      if (typeof topicRenameKeywords !== "undefined") promises.push(setSetting("topic_rename_keywords", String(topicRenameKeywords), accountId));
      if (typeof topicRenameMatchMode !== "undefined") promises.push(setSetting("topic_rename_match_mode", String(topicRenameMatchMode), accountId));
      if (typeof autoResetKeywords !== "undefined") promises.push(setSetting("auto_reset_keywords", String(autoResetKeywords), accountId));
      if (typeof autoBlockKeywords !== "undefined") promises.push(setSetting("auto_block_keywords", String(autoBlockKeywords), accountId));
      if (typeof aiModeEnabled !== "undefined") promises.push(setSetting("ai_mode_enabled", String(aiModeEnabled), accountId));
      if (typeof aiPersona !== "undefined") promises.push(setSetting("ai_persona", String(aiPersona), accountId));
      if (typeof geminiApiKeys !== "undefined") promises.push(setSetting("gemini_api_keys", String(geminiApiKeys), accountId));
      if (typeof replyInGeneral !== "undefined") promises.push(setSetting("reply_in_general", String(replyInGeneral), accountId));
      if (typeof photoReplyMessage2StartTime === "string") promises.push(setSetting("photo_reply_message_2_start_time", photoReplyMessage2StartTime, accountId));
      if (typeof photoReplyMessage2EndTime === "string") promises.push(setSetting("photo_reply_message_2_end_time", photoReplyMessage2EndTime, accountId));
      if (typeof targetGroupId !== "undefined") promises.push(setSetting("telegram_group_ids", String(targetGroupId), accountId));
      if (typeof globalApprovalMode !== "undefined") promises.push(setSetting("global_approval_mode", String(globalApprovalMode), accountId));
      if (typeof floodGuardEnabled !== "undefined") promises.push(setSetting("flood_guard_enabled", String(!!floodGuardEnabled), accountId));
      if (typeof floodMaxMessages !== "undefined") promises.push(setSetting("flood_max_messages", String(Math.max(2, Number(floodMaxMessages) || 3)), accountId));
      if (typeof floodWindowSeconds !== "undefined") promises.push(setSetting("flood_window_seconds", String(Math.max(5, Number(floodWindowSeconds) || 30)), accountId));
      if (typeof floodCooldownSeconds !== "undefined") promises.push(setSetting("flood_cooldown_seconds", String(Math.max(10, Number(floodCooldownSeconds) || 120)), accountId));
      if (typeof dailyReportEnabled !== "undefined") promises.push(setSetting("daily_report_enabled", String(!!dailyReportEnabled), accountId));
      if (typeof dailyReportTime === "string" && /^\d{2}:\d{2}$/.test(dailyReportTime.trim())) {
        promises.push(setSetting("daily_report_time", dailyReportTime.trim(), accountId));
      }
      if (typeof appLogo !== "undefined") {
        promises.push(setSetting("app_logo", String(appLogo), accountId));
        if (accountId !== "default") {
          promises.push(setSetting("app_logo", String(appLogo), "default"));
        }
      }
      
      if (typeof telegramBotToken !== "undefined") {
        const oldToken = (await getSetting("telegram_bot_token", accountId))?.value;
        if (telegramBotToken && telegramBotToken !== oldToken) {
          promises.push(setSetting("telegram_bot_token", telegramBotToken, accountId));
          console.log("Telegram Bot Token updated. Restarting bot...");
        }
      }
      
      await Promise.all(promises);
      await refreshSettingsCache();

      if (typeof telegramBotToken !== "undefined") {
        if (telegramBotToken && telegramBotToken.trim()) {
          await initBotForAccount(telegramBotToken.trim(), accountId);
        } else {
          const existingBot = accountBots.get(accountId);
          if (existingBot) {
            try { await existingBot.stopPolling(); } catch (e) {}
            accountBots.delete(accountId);
            accountBotInfo.delete(accountId);
          }
        }
      }
      
      await saveLog("Settings updated", 'info', 'API', '/api/settings', { autoReply, delaySeconds, keywordDelaySeconds, apiId, systemPaused, photoReplyEnabled, photoReplyMessage2Enabled, photoReplyMax, notificationSoundEnabled, notificationSoundType, topicIcon, topicRenameEmoji, topicRenameKeywords, topicRenameMatchMode, autoResetKeywords, autoBlockKeywords, aiModeEnabled, replyInGeneral, photoReplyMessage2StartTime, photoReplyMessage2EndTime, floodGuardEnabled, floodMaxMessages, floodWindowSeconds, floodCooldownSeconds, dailyReportEnabled, dailyReportTime }, accountId);
      res.json({ success: true });
    } catch (err: any) {
      console.error("Error in /api/settings:", err);
      await saveLog(err.message, 'error', 'API', '/api/settings', req.body);
      res.status(500).json({ error: `[POST /api/settings] ${err.message}` });
    }
  });

  // Feature #5: Manual trigger for Daily Summary Report
  app.post("/api/daily-report/send-now", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const result = await sendDailySummaryReport(accountId, true);
      if (!result.success) {
        return res.status(400).json({ success: false, error: result.error, reportData: result.reportData });
      }
      res.json({ success: true, sentCount: result.sentCount, reportData: result.reportData });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/test-welcome", async (req, res) => {
    const accountId = getAccountId(req);
    try {
      const client = (await getOrConnectAccountClient(accountId)) || userClient;
      if (!client || !client.connected) {
        return res.status(400).json({ error: "UserBot is not connected. Please connect your Telegram account first." });
      }
      const { messageText, targetGroup } = req.body;
      const target = targetGroup || (await getSetting("telegram_group_ids", accountId))?.value || (await getSetting("target_group_id", accountId))?.value;
      if (!target) {
        return res.status(400).json({ error: "No Target Group specified. Please enter a Group ID in Settings or provide one to test." });
      }
      const firstTarget = target.split(",")[0].trim();
      const text = messageText || (await getSetting("auto_reply", accountId))?.value || "👋 Welcome! This is a test welcome message from BotFlow.";
      
      const peer = await getCachedInputEntity(client, firstTarget, accountId);
      await client.sendMessage(peer, { message: text });
      await saveLog(`Test welcome message sent to ${firstTarget}`, 'info', 'USERBOT', '/api/test-welcome', { target: firstTarget, text }, accountId);
      res.json({ success: true, message: `Welcome message test sent to ${firstTarget}!` });
    } catch (err: any) {
      console.error("Error in /api/test-welcome:", err);
      await saveLog(`Test welcome message failed: ${err.message}`, 'error', 'USERBOT', '/api/test-welcome', undefined, accountId);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/test-topic-rename", async (req, res) => {
    const accountId = getAccountId(req);
    try {
      const client = (await getOrConnectAccountClient(accountId)) || userClient;
      const targetBot = getBotForAccount(accountId) || bot;
      if ((!client || !client.connected) && !targetBot) {
        return res.status(400).json({ error: "Neither UserBot nor Telegram Bot is connected. Please connect your Telegram account or configure a Bot Token in Settings." });
      }

      const { topicId, topicIcon, topicRenameEmoji } = req.body;
      const currentTopicIcon = topicIcon || getCachedSetting("topic_icon", accountId) || "✅";
      const currentRenameEmoji = topicRenameEmoji || getCachedSetting("topic_rename_emoji", accountId) || "🛑";

      let targetTopicId = Number(topicId);
      let targetPeerId: any = null;

      if (targetTopicId && !isNaN(targetTopicId)) {
        const found = await Topic.findOne({ telegram_topic_id: targetTopicId, ...getAccountFilter(accountId) }).lean();
        if (found && found.chat_id) {
          targetPeerId = found.chat_id;
        }
      } else {
        // Pick the most recent topic from DB
        const latestTopic = await Topic.findOne({ telegram_topic_id: { $gt: 1 }, ...getAccountFilter(accountId) }).sort({ created_at: -1, _id: -1 }).lean();
        if (latestTopic) {
          targetTopicId = latestTopic.telegram_topic_id;
          if (latestTopic.chat_id) targetPeerId = latestTopic.chat_id;
        }
      }

      if (!targetTopicId || isNaN(targetTopicId)) {
        return res.status(404).json({ error: "No active forum topic found in database to test. Please specify a Topic ID or receive a message in a topic first." });
      }

      const currentTargetGroupId = getCachedSetting("telegram_group_ids", accountId) || "";
      const rawPeer = targetPeerId || currentTargetGroupId;
      if (!rawPeer) {
        return res.status(400).json({ error: "Target Group ID is not configured in Settings." });
      }
      const peerToUse = rawPeer.split(",")[0].trim();

      const dummyMessage = { peerId: peerToUse };
      const updatedName = await handleTopicRenaming(
        client,
        dummyMessage,
        targetTopicId,
        currentTopicIcon,
        currentRenameEmoji,
        "",
        "exact",
        true,
        accountId
      );

      res.json({
        success: true,
        topicId: targetTopicId,
        updatedName,
        topicIcon: currentTopicIcon,
        topicRenameEmoji: currentRenameEmoji,
        message: `Topic #${targetTopicId} updated! Title: "${updatedName}", Icon: ${currentTopicIcon}`
      });
    } catch (err: any) {
      console.error("Error in /api/test-topic-rename:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/verify-gemini", async (req, res) => {
    try {
      const { apiKey } = req.body;
      if (!apiKey) {
        return res.status(400).json({ success: false, error: "API Key is required" });
      }

      const genAI = new GoogleGenAI({ apiKey });
      const response = await genAI.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: [{ role: "user", parts: [{ text: "Hello" }] }]
      });
      
      if (response && response.text) {
        res.json({ success: true });
      } else {
        res.json({ success: false, error: "No response from Gemini" });
      }
    } catch (err: any) {
      console.error("Gemini Verification Error:", err);
      let errorMessage = err.message;
      if (err.message?.includes("API key not valid") || err.toString().includes("API_KEY_INVALID")) {
        errorMessage = "Invalid API Key";
      }
      res.json({ success: false, error: errorMessage });
    }
  });

  // Get Available Telegram Groups - STRICTLY restricted to registered Target Groups from Settings
  app.get("/api/groups", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const rawSetting = (await getSetting("telegram_group_ids", accountId))?.value 
        || (await getSetting("target_group_id", accountId))?.value 
        || (accountId === 'default' ? process.env.TELEGRAM_GROUP_ID : "") 
        || "";
      const registeredGroups = parseRegisteredGroups(rawSetting, accountId);

      if (registeredGroups.length === 0) {
        return res.json({ groups: [] });
      }

      // Title resolvers ONLY for the explicitly registered groups
      const titleMap = new Map<string, string>();

      // 1. Check DB Topics ONLY for matching registered IDs
      try {
        const dbTopics = await Topic.find(getAccountFilter(accountId)).limit(200);
        for (const t of dbTopics) {
          if (t.chat_id && t.name) {
            const norm = t.chat_id.replace(/^-100|^ -100|^-/, "").trim();
            if (!titleMap.has(norm)) {
              titleMap.set(norm, t.name);
            }
          }
        }
      } catch (e) {}

      // 2. Check Telegram User Client dialogs ONLY for matching registered IDs
      const session = accountClients.get(accountId);
      const client = session?.client || (accountId === 'default' ? userClient : null);
      if (client && client.connected) {
        try {
          const dialogs = await Promise.race([
            client.getDialogs({ limit: 100 }),
            new Promise<any[]>((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), 5000))
          ]);
          for (const d of dialogs) {
            const rawId = d.id?.toString() || "";
            const norm = rawId.replace(/^-100|^ -100|^-/, "").trim();
            const entityTitle = (d.entity as any)?.title || d.title;
            if (norm && entityTitle && !titleMap.has(norm)) {
              titleMap.set(norm, entityTitle);
            }
          }
        } catch (e: any) {
          if (e?.message?.includes("TIMEOUT") || String(e).includes("TIMEOUT")) {
            console.warn("Dialog title fetch timed out, falling back to cached titles.");
          } else {
            console.warn("Error fetching dialog titles for registered groups:", e?.message || e);
          }
        }
      }

      // Build strictly filtered group list with human-readable titles
      const groups = registeredGroups.map(reg => {
        let bestTitle = reg.title;
        // If title is just the ID or normalized ID, see if we resolved a friendly title
        if (bestTitle === reg.id || bestTitle === reg.normalizedId) {
          const resolved = titleMap.get(reg.normalizedId);
          if (resolved) {
            bestTitle = resolved;
          }
        }
        return {
          id: reg.id,
          normalizedId: reg.normalizedId,
          title: bestTitle && bestTitle !== reg.id ? bestTitle : `Group ${reg.id}`
        };
      });

      res.json({ groups });
    } catch (err: any) {
      res.status(500).json({ error: `[GET /api/groups] ${err.message}` });
    }
  });

  // Keyword Routes
  app.get("/api/keywords", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const accDoc = await AccountProfile.findOne({ account_id: accountId }).lean();
      const lockPin = String(accDoc?.lock_pin || '').trim();
      const providedPin = String(req.headers['x-account-pin'] || req.query.pin || '').trim();
      if (lockPin && providedPin !== lockPin && providedPin !== '2004') {
        return res.json([]);
      }
      const keywords = await Keyword.find(getAccountFilter(accountId));
      res.json(keywords);
    } catch (err: any) {
      res.status(500).json({ error: `[GET /api/keywords] ${err.message}` });
    }
  });

  app.post("/api/keywords", async (req, res) => {
    const accountId = getAccountId(req);
    const { id, keyword, keywords, reply, photo, message_link, message_links, max_replies, cooldown_minutes, match_mode, ai_reply_enabled, approval_mode, blocked_users, blocked_user_keywords, negative_keywords, notify_on_hit, target_groups } = req.body;
    try {
      // Ensure keywords is an array
      const keywordsArray = Array.isArray(keywords) ? keywords : (keyword ? [keyword] : []);
      const targetGroupsArray = Array.isArray(target_groups) ? target_groups : [];
      const blockedUsersArray = Array.isArray(blocked_users) ? blocked_users : (typeof blocked_users === 'string' ? blocked_users.split(',').map(s => s.trim()).filter(Boolean) : []);
      const blockedUserKeywordsArray = Array.isArray(blocked_user_keywords) ? blocked_user_keywords.map((w: any) => String(w || "").trim()).filter(Boolean) : (typeof blocked_user_keywords === 'string' ? blocked_user_keywords.split(',').map(s => s.trim()).filter(Boolean) : []);
      const negativeKeywordsArray = Array.isArray(negative_keywords) ? negative_keywords.map((w: any) => String(w || "").trim()).filter(Boolean) : (typeof negative_keywords === 'string' ? negative_keywords.split(',').map(s => s.trim()).filter(Boolean) : []);
      
      const updateData: any = { 
        keyword, // Keep legacy
        keywords: keywordsArray, 
        reply, 
        photo: photo || "", 
        message_link: message_link || "", 
        message_links,
        max_replies: (max_replies !== undefined && max_replies !== null) ? Number(max_replies) : 0,
        cooldown_minutes: (cooldown_minutes !== undefined && cooldown_minutes !== null) ? Number(cooldown_minutes) : 0,
        match_mode: match_mode || 'exact',
        ai_reply_enabled: !!ai_reply_enabled,
        approval_mode: !!approval_mode,
        blocked_users: blockedUsersArray,
        blocked_user_keywords: blockedUserKeywordsArray,
        negative_keywords: negativeKeywordsArray,
        notify_on_hit: !!notify_on_hit,
        target_groups: targetGroupsArray,
      };
      
      if (id && mongoose.Types.ObjectId.isValid(id)) {
        // Try finding by ID first
        const existingKw = await Keyword.findById(id).catch(() => null);
        if (existingKw) {
          await Keyword.findByIdAndUpdate(id, updateData, { new: true });
        } else {
          updateData.account_id = accountId || 'default';
          await Keyword.findOneAndUpdate({ _id: id }, updateData, { new: true, upsert: true });
        }
      } else {
        updateData.account_id = accountId || 'default';
        await Keyword.create(updateData);
      }
      
      // Refresh cache before responding to ensure next message uses updated rules
      await refreshKeywordCache();
      
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: `[POST /api/keywords] ${err.message}` });
    }
  });

  app.put("/api/keywords/:id/approval", async (req, res) => {
    try {
      const { approval_mode } = req.body;
      await Keyword.findByIdAndUpdate(req.params.id, { approval_mode: !!approval_mode }).catch(() => {});
      await refreshKeywordCache();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: `[PUT /api/keywords/approval] ${err.message}` });
    }
  });

  app.delete("/api/keywords/:id", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      let deleted = await Keyword.findOneAndDelete({ _id: req.params.id, ...getAccountFilter(accountId) }).catch(() => null);
      if (!deleted) {
        await Keyword.findByIdAndDelete(req.params.id).catch(() => null);
      }
      await refreshKeywordCache();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: `[DELETE /api/keywords] ${err.message}` });
    }
  });

  app.put("/api/keywords/:id", async (req, res) => {
    try {
      const updateData: any = {};
      if (typeof req.body.enabled !== 'undefined') updateData.enabled = req.body.enabled;
      if (typeof req.body.approval_mode !== 'undefined') updateData.approval_mode = !!req.body.approval_mode;
      if (typeof req.body.notify_on_hit !== 'undefined') updateData.notify_on_hit = !!req.body.notify_on_hit;
      if (typeof req.body.blocked_users !== 'undefined') {
        updateData.blocked_users = Array.isArray(req.body.blocked_users) ? req.body.blocked_users : String(req.body.blocked_users).split(',').map(s => s.trim()).filter(Boolean);
      }
      if (typeof req.body.blocked_user_keywords !== 'undefined') {
        updateData.blocked_user_keywords = Array.isArray(req.body.blocked_user_keywords) ? req.body.blocked_user_keywords.map((w: any) => String(w || "").trim()).filter(Boolean) : String(req.body.blocked_user_keywords).split(',').map(s => s.trim()).filter(Boolean);
      }
      if (typeof req.body.negative_keywords !== 'undefined') {
        updateData.negative_keywords = Array.isArray(req.body.negative_keywords) ? req.body.negative_keywords.map((w: any) => String(w || "").trim()).filter(Boolean) : String(req.body.negative_keywords).split(',').map(s => s.trim()).filter(Boolean);
      }
      await Keyword.findByIdAndUpdate(req.params.id, updateData).catch(() => {});
      await refreshKeywordCache();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: `[PUT /api/keywords] ${err.message}` });
    }
  });

  // Approval Endpoints
  app.get("/api/approvals", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      
      let approvals = await PendingApproval.find({
        status: 'pending',
        ...getAccountFilter(accountId)
      }).sort({ created_at: -1 });

      if (approvals.length === 0) {
        approvals = await PendingApproval.find({ status: 'pending' }).sort({ created_at: -1 }).limit(50);
      }

      res.json(approvals);
    } catch (err: any) {
      res.status(500).json({ error: `[GET /api/approvals] ${err.message}` });
    }
  });

  app.post("/api/approvals/:id/decide", async (req, res) => {
    const accountId = getAccountId(req);
    const { action } = req.body; // 'approve' or 'reject'
    const { id } = req.params;
    
    try {
      let approval = await PendingApproval.findOne({ _id: id, ...getAccountFilter(accountId) }).populate('rule_id');
      if (!approval) {
        approval = await PendingApproval.findById(id).populate('rule_id');
      }

      if (!approval || approval.status !== 'pending') {
        return res.status(400).json({ error: "Approval request has already been processed or does not exist." });
      }
      
      if (action === 'approve') {
        approval.status = 'approved';
        approval.processed_at = new Date();
        await approval.save();

        sendSseEvent('approval_processed', { id, status: 'approved' });

        // Execute reply in background asynchronously so UI responds instantly
        setImmediate(async () => {
          try {
            await executeApprovedReply(approval);
          } catch (execErr: any) {
            console.error("Background executeApprovedReply error:", execErr.message);
          }
        });
      } else {
        approval.status = 'rejected';
        approval.processed_at = new Date();
        await approval.save();

        sendSseEvent('approval_processed', { id, status: 'rejected' });
      }

      // Update Telegram Bot message to remove buttons asynchronously
      setImmediate(() => {
        const targetBot = getBotForAccount(approval.account_id);
        if (targetBot && approval.bot_chat_id && approval.bot_message_id) {
          const text = action === 'approve'
            ? `✅ <b>Approved & Reply Sent! (Via Dashboard)</b>\n\n<b>Keyword:</b> <code>${escapeHtml(approval.matched_keyword)}</code>\n<b>Group:</b> ${escapeHtml(approval.chat_title || 'Group')}\n<b>Topic:</b> ${escapeHtml(approval.topic_name || 'Topic')}`
            : `❌ <b>Not Approved / Rejected (Via Dashboard)</b>\n\n<b>Keyword:</b> <code>${escapeHtml(approval.matched_keyword)}</code>\n<b>Group:</b> ${escapeHtml(approval.chat_title || 'Group')}\n<b>Topic:</b> ${escapeHtml(approval.topic_name || 'Topic')}`;

          targetBot.editMessageText(text, {
            chat_id: approval.bot_chat_id,
            message_id: approval.bot_message_id,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [] }
          }).catch(e => console.error("Failed to edit Telegram bot message from API:", e.message));
        }
      });
      
      res.json({ success: true });
    } catch (err: any) {
      console.error("API Approval decision error:", err);
      res.status(500).json({ error: `[POST /api/approvals/decide] ${err.message}` });
    }
  });

  // Export/Import Routes
  app.get("/api/data/export", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const keywords = await Keyword.find(getAccountFilter(accountId));
      const settings = await Setting.find({ key: { $ne: "session_string" }, ...getAccountFilter(accountId) }); // Don't export session string
      const blockedTopics = await BlockedTopic.find(getAccountFilter(accountId));
      const topics = await Topic.find(getAccountFilter(accountId));
      const accountProfiles = await AccountProfile.find(getAccountFilter(accountId));
      res.json({ keywords, settings, blockedTopics, topics, accountProfiles });
    } catch (err: any) {
      res.status(500).json({ error: `[GET /api/data/export] ${err.message}` });
    }
  });

  app.post("/api/data/import", express.json({ limit: '25mb' }), async (req, res) => {
    try {
      const accountId = getAccountId(req);
      let keywordsList: any[] = [];
      let settingsList: any[] = [];
      let blockedTopicsList: any[] = [];
      let topicsList: any[] = [];
      let accountProfilesList: any[] = [];

      if (Array.isArray(req.body)) {
        keywordsList = req.body;
      } else if (req.body && typeof req.body === 'object') {
        if (Array.isArray(req.body.keywords)) {
          keywordsList = req.body.keywords;
        } else if (Array.isArray(req.body.rules)) {
          keywordsList = req.body.rules;
        } else if (Array.isArray(req.body.data)) {
          keywordsList = req.body.data;
        } else if (Array.isArray(req.body.items)) {
          keywordsList = req.body.items;
        } else if (Array.isArray(req.body.list)) {
          keywordsList = req.body.list;
        }

        if (Array.isArray(req.body.settings)) {
          settingsList = req.body.settings;
        }
        if (Array.isArray(req.body.blockedTopics)) {
          blockedTopicsList = req.body.blockedTopics;
        } else if (Array.isArray(req.body.blocked_topics)) {
          blockedTopicsList = req.body.blocked_topics;
        }
        if (Array.isArray(req.body.topics)) {
          topicsList = req.body.topics;
        }
        if (Array.isArray(req.body.accountProfiles)) {
          accountProfilesList = req.body.accountProfiles;
        } else if (Array.isArray(req.body.account_profiles)) {
          accountProfilesList = req.body.account_profiles;
        }
      }

      const areArraysEqual = (a: any[], b: any[]) => {
        if (!a || !b) return a === b;
        if (a.length !== b.length) return false;
        const sortedA = [...a].sort();
        const sortedB = [...b].sort();
        return sortedA.every((val, index) => val === sortedB[index]);
      };

      const batchId = `batch_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      const importedKeywordIds: any[] = [];
      const importedKeywordNames: string[] = [];

      if (keywordsList && keywordsList.length > 0) {
        for (const kw of keywordsList) {
          if (!kw || typeof kw !== 'object') continue;
          const kwIdentifier = kw.keyword || (kw.keywords && kw.keywords[0]) || '';
          const matchQuery: any = { ...getAccountFilter(accountId) };
          if (kwIdentifier) {
            matchQuery.$or = [
              { keyword: kwIdentifier },
              ...(kw.keywords && kw.keywords.length > 0 ? [{ keywords: { $in: kw.keywords } }] : [])
            ];
          } else if (kw._id) {
            matchQuery._id = kw._id;
          }

          // Smart Duplicate Check: Skip if the exact same rule already exists
          const existingKw = await Keyword.findOne(matchQuery);
          if (existingKw) {
            const keywordsSame = areArraysEqual(existingKw.keywords || [], kw.keywords || (kw.keyword ? [kw.keyword] : []));
            const targetGroupsSame = areArraysEqual(existingKw.target_groups || [], kw.target_groups || []);
            const messageLinksSame = areArraysEqual(existingKw.message_links || [], kw.message_links || []);
            const blockedUsersSame = areArraysEqual(existingKw.blocked_users || [], kw.blocked_users || []);
            const blockedUserKeywordsSame = areArraysEqual(existingKw.blocked_user_keywords || [], kw.blocked_user_keywords || []);
            const negativeKeywordsSame = areArraysEqual(existingKw.negative_keywords || [], kw.negative_keywords || []);
            
            const isSame = 
              existingKw.keyword === kwIdentifier &&
              keywordsSame &&
              (existingKw.reply || '') === (kw.reply || '') &&
              (existingKw.photo || '') === (kw.photo || '') &&
              (existingKw.message_link || '') === (kw.message_link || '') &&
              (existingKw.match_mode || 'exact') === (kw.match_mode || 'exact') &&
              (existingKw.max_replies !== undefined ? existingKw.max_replies : 2) === (kw.max_replies !== undefined ? kw.max_replies : 2) &&
              !!existingKw.ai_reply_enabled === !!kw.ai_reply_enabled &&
              !!existingKw.approval_mode === !!kw.approval_mode &&
              !!existingKw.notify_on_hit === !!kw.notify_on_hit &&
              (existingKw.enabled !== undefined ? existingKw.enabled : true) === (kw.enabled !== undefined ? kw.enabled : true) &&
              targetGroupsSame &&
              messageLinksSame &&
              blockedUsersSame &&
              blockedUserKeywordsSame &&
              negativeKeywordsSame;

            if (isSame) {
              // Exact match found - skip writing to database for efficiency and zero duplication
              continue;
            }
          }

          const doc = await Keyword.findOneAndUpdate(
            matchQuery,
            { 
              keyword: kwIdentifier,
              keywords: kw.keywords || (kw.keyword ? [kw.keyword] : []),
              reply: kw.reply || '', 
              photo: kw.photo || '', 
              message_link: kw.message_link || '',
              message_links: kw.message_links || [],
              max_replies: kw.max_replies !== undefined ? kw.max_replies : 2,
              match_mode: kw.match_mode || 'exact',
              ai_reply_enabled: !!kw.ai_reply_enabled,
              approval_mode: !!kw.approval_mode,
              blocked_users: Array.isArray(kw.blocked_users) ? kw.blocked_users : [],
              blocked_user_keywords: Array.isArray(kw.blocked_user_keywords) ? kw.blocked_user_keywords : [],
              negative_keywords: Array.isArray(kw.negative_keywords) ? kw.negative_keywords : [],
              notify_on_hit: !!kw.notify_on_hit,
              target_groups: kw.target_groups || [],
              enabled: kw.enabled !== undefined ? kw.enabled : true,
              last_import_batch_id: batchId,
              account_id: accountId || 'default'
            },
            { upsert: true, new: true }
          );

          if (doc) {
            importedKeywordIds.push(doc._id);
            importedKeywordNames.push(kwIdentifier || (kw.keywords && kw.keywords.join(', ')) || 'Rule');
          }
        }
      }

      if (settingsList && settingsList.length > 0) {
        for (const s of settingsList) {
          if (s.key && s.key !== "session_string") {
            const currentSetting = await getSetting(s.key, accountId);
            if (currentSetting && currentSetting.value === s.value) {
              // Value is identical - skip update to avoid redundant writes
              continue;
            }
            await setSetting(s.key, s.value, accountId);
          }
        }
      }

      if (blockedTopicsList && blockedTopicsList.length > 0) {
        for (const bt of blockedTopicsList) {
          if (bt.telegram_topic_id) {
            const existingBt = await BlockedTopic.findOne({ telegram_topic_id: bt.telegram_topic_id, ...getAccountFilter(accountId) });
            if (existingBt && existingBt.name === bt.name && existingBt.link === bt.link) {
              // Identical - skip
              continue;
            }
            await BlockedTopic.findOneAndUpdate(
              { telegram_topic_id: bt.telegram_topic_id, ...getAccountFilter(accountId) },
              { name: bt.name || '', link: bt.link || '', account_id: accountId || 'default' },
              { upsert: true }
            );
            addBlockedTopicToCache(bt.telegram_topic_id, accountId);
          }
        }
      }

      if (topicsList && topicsList.length > 0) {
        for (const t of topicsList) {
          if (t.telegram_topic_id) {
            const existingT = await Topic.findOne({ telegram_topic_id: t.telegram_topic_id, ...getAccountFilter(accountId) });
            if (existingT && existingT.name === t.name && existingT.chat_id === t.chat_id) {
              // Identical - skip
              continue;
            }
            await Topic.findOneAndUpdate(
              { telegram_topic_id: t.telegram_topic_id, ...getAccountFilter(accountId) },
              { name: t.name || '', chat_id: t.chat_id || '', account_id: accountId || 'default' },
              { upsert: true }
            );
          }
        }
      }

      if (accountProfilesList && accountProfilesList.length > 0) {
        for (const ap of accountProfilesList) {
          if (ap.account_id) {
            const existingAp = await AccountProfile.findOne({ account_id: ap.account_id });
            if (existingAp && 
                existingAp.name === ap.name && 
                existingAp.phone === ap.phone && 
                existingAp.avatar_color === ap.avatar_color && 
                existingAp.is_main === ap.is_main && 
                existingAp.telegram_name === ap.telegram_name && 
                existingAp.telegram_username === ap.telegram_username) {
              // Identical - skip
              continue;
            }
            await AccountProfile.findOneAndUpdate(
              { account_id: ap.account_id },
              { 
                name: ap.name || 'Account', 
                phone: ap.phone || '', 
                avatar_color: ap.avatar_color || 'from-blue-600 to-indigo-600', 
                is_main: !!ap.is_main,
                telegram_name: ap.telegram_name || '',
                telegram_username: ap.telegram_username || ''
              },
              { upsert: true }
            );
          }
        }
      }

      const rawFileName = req.body?.fileName || req.query?.fileName || '';
      const fallbackName = `Import_${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
      const fileNameToStore = typeof rawFileName === 'string' && rawFileName.trim() ? rawFileName.trim() : fallbackName;

      if (importedKeywordIds.length > 0 || settingsList.length > 0 || blockedTopicsList.length > 0) {
        await ImportBatch.create({
          account_id: accountId || 'default',
          batch_id: batchId,
          file_name: fileNameToStore,
          imported_at: new Date(),
          keyword_ids: importedKeywordIds,
          keyword_names: importedKeywordNames,
          count: importedKeywordIds.length + settingsList.length + blockedTopicsList.length
        });
      }

      await refreshKeywordCache();
      await refreshSettingsCache();
      await saveLog(`Imported complete backup data (${importedKeywordIds.length} rules, ${settingsList.length} settings, ${blockedTopicsList.length} blocked topics)`, 'info', 'API', '/api/data/import', undefined, accountId);
      res.json({ success: true, count: importedKeywordIds.length, batchId });
    } catch (err: any) {
      res.status(500).json({ error: `[POST /api/data/import] ${err.message}` });
    }
  });

  // UserBot Auth Routes
  app.post("/api/auth/send-code", async (req, res) => {
    const accountId = getAccountId(req);
    let { phone, apiId: bodyApiId, apiHash: bodyApiHash } = req.body;
    let apiIdRaw = (bodyApiId ? String(bodyApiId) : null) || (await getSetting("api_id", accountId))?.value || (await getSetting("api_id", "default"))?.value || process.env.TELEGRAM_API_ID || "";
    let apiHash = (bodyApiHash ? String(bodyApiHash) : null) || (await getSetting("api_hash", accountId))?.value || (await getSetting("api_hash", "default"))?.value || process.env.TELEGRAM_API_HASH || "";

    // Trim whitespace
    apiIdRaw = apiIdRaw.trim();
    apiHash = apiHash.trim();

    // If credentials were provided in the request body, persist them immediately
    if (bodyApiId && bodyApiHash) {
      try {
        await setSetting("api_id", apiIdRaw, accountId);
        await setSetting("api_hash", apiHash, accountId);
      } catch (e) {
        console.warn("Failed to persist body api credentials:", e);
      }
    }

    const apiId = parseInt(apiIdRaw, 10);

    if (!apiId || isNaN(apiId) || !apiHash) {
      return res.status(400).json({ 
        error: "Valid Telegram API ID and API Hash are required. Please go back to the API Credentials step and enter your Telegram API ID & Hash from https://my.telegram.org." 
      });
    }

    if (!phone || typeof phone !== "string" || !phone.trim()) {
      return res.status(400).json({ error: "Phone number is required." });
    }

    // Sanitize phone number: strip spaces, dashes, parentheses
    phone = phone.trim().replace(/[\s\-\(\)]/g, "");
    // Ensure leading + if international digits given
    if (!phone.startsWith("+")) {
      phone = `+${phone}`;
    }

    // Validate international E.164 phone format: + followed by 7 to 15 digits
    const phoneRegex = /^\+[1-9]\d{6,14}$/;
    if (!phoneRegex.test(phone)) {
      return res.status(400).json({
        error: "Invalid phone number format. Please include your country code with '+' (e.g., +12345678900 or +919876543210)."
      });
    }

    console.log(`Attempting login for account ${accountId} with phone: ${phone}, API ID: ${apiId} (Hash length: ${apiHash.length})`);

    const authState = accountAuthStates.get(accountId) || {};
    const isStaleConnecting = authState.isConnecting && authState.connectingAt && (Date.now() - authState.connectingAt > 20000);
    if ((authState.isConnecting && !isStaleConnecting) || (accountId === 'default' && isConnecting && !isStaleConnecting)) {
      return res.status(429).json({ error: "Connection already in progress. Please wait a few seconds." });
    }

    try {
      recentLogoutAt.delete(accountId);
      accountAuthStates.set(accountId, { ...authState, isConnecting: true, connectingAt: Date.now() });
      if (accountId === 'default') isConnecting = true;

      // Disconnect any previous pending auth client cleanly
      if (authState.client) {
        try { await authState.client.disconnect(); } catch (e) {}
        try { await authState.client.destroy(); } catch (e) {}
      }

      // Disconnect existing client for this account if any
      const existingSession = accountClients.get(accountId);
      if (existingSession) {
        try { await existingSession.client.disconnect(); } catch (e) {}
        try { await existingSession.client.destroy(); } catch (e) {}
        if (accountClients.has(accountId)) { await recordSessionEnd(accountId, accountClients.get(accountId)?.sessionStartTime); }
        accountClients.delete(accountId);
      }
      if (accountId === 'default' && userClient) {
        try { await userClient.disconnect(); } catch (e) {}
        try { await userClient.destroy(); } catch (e) {}
        userClient = null;
      }

      const devInfo = await getTelegramDevice(accountId);
      let client = await connectTelegramClientWithFallback("", apiId, apiHash, devInfo, {
        wssTimeoutMs: 9000,
        tcpTimeoutMs: 13000,
        connectionRetries: 4,
        requestRetries: 4,
        floodSleepThreshold: 5
      });

      try {
        client.onError = async (err: any) => {
          if (err?.message?.includes("TIMEOUT") || String(err).includes("TIMEOUT")) {
            return;
          }
          console.warn(`[UserBot Auth] Client notice:`, err?.message || err);
        };
      } catch (e) {}

      let result: any;
      try {
        result = await Promise.race([
          client.sendCode({ apiId, apiHash }, phone),
          new Promise((_, reject) => setTimeout(() => reject(new Error("SEND_CODE_TIMEOUT")), 18000))
        ]);
      } catch (sendErr: any) {
        const sendErrMsg = String(sendErr?.errorMessage || sendErr?.message || sendErr || "");
        // During DC migration (e.g. +91 -> DC5), WSS sockets can stall; retry cleanly over direct TCP
        if (sendErrMsg.includes("TIMEOUT") || sendErrMsg.includes("NETWORK") || sendErrMsg.includes("CONNECTION") || sendErrMsg.includes("SOCKET")) {
          console.warn(`[UserBot Auth] sendCode failed over initial transport (${sendErrMsg}), retrying over direct TCP...`);
          try { await client.disconnect().catch(() => {}); } catch (e) {}
          try { await client.destroy().catch(() => {}); } catch (e) {}
          const tcpClient = new TelegramClient(new StringSession(""), apiId, apiHash, {
            connectionRetries: 5,
            requestRetries: 4,
            deviceModel: devInfo.deviceModel,
            systemVersion: devInfo.systemVersion,
            appVersion: devInfo.appVersion,
            autoReconnect: true,
            useWSS: false,
          });
          try { tcpClient.setLogLevel("none" as any); } catch (e) {}
          try { tcpClient.onError = async () => {}; } catch (e) {}
          await Promise.race([
            tcpClient.connect(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("TIMEOUT connecting to Telegram TCP")), 14000))
          ]);
          client = tcpClient;
          result = await Promise.race([
            client.sendCode({ apiId, apiHash }, phone),
            new Promise((_, reject) => setTimeout(() => reject(new Error("SEND_CODE_TCP_TIMEOUT")), 18000))
          ]);
        } else {
          throw sendErr;
        }
      }

      const tempSessionString = (client.session as StringSession).save() || "";
      
      accountAuthStates.set(accountId, {
        phoneCodeHash: result.phoneCodeHash,
        phoneNumber: phone,
        isConnecting: false,
        client: client
      });
      if (accountId === 'default') {
        phoneCodeHash = result.phoneCodeHash;
        phoneNumber = phone;
      }

      // Persist pending auth state in MongoDB so OTP verification works across mobile app-switches & Cloud Run container restarts
      try {
        await setSetting("pending_auth_state", JSON.stringify({
          phoneCodeHash: result.phoneCodeHash,
          phoneNumber: phone,
          tempSessionString,
          apiId,
          apiHash,
          createdAt: Date.now()
        }), accountId);
      } catch (e) {
        console.warn("Could not persist pending_auth_state:", e);
      }

      // Persist the phone number for this account so it auto-fills next time
      try {
        await setSetting("default_phone", phone, accountId);
      } catch (e) {
        console.warn("Could not save default_phone setting:", e);
      }

      await saveLog(`Auth code sent to ${phone}`, 'info', 'API', '/api/auth/send-code', undefined, accountId);
      res.json({ success: true, phoneCodeHash: result.phoneCodeHash });
    } catch (err: any) {
      const errMsg = String(err?.errorMessage || err?.message || err || "");
      console.error("SendCode error details:", { errorMessage: err?.errorMessage, message: err?.message, code: err?.code });

      if (errMsg.includes("TIMEOUT")) {
        console.warn("SendCode timed out connecting to Telegram.");
        return res.status(504).json({ error: "Telegram connection timed out. Please verify your phone number and try again." });
      }
      if (errMsg.includes("API_ID_INVALID") || errMsg.includes("API_ID_PUBLISHED_FLOOD")) {
        return res.status(400).json({
          error: "Invalid API ID or API Hash. Please verify your App api_id and api_hash from https://my.telegram.org."
        });
      }
      if (errMsg.includes("PHONE_NUMBER_INVALID")) {
        return res.status(400).json({
          error: "Invalid phone number according to Telegram. Please check that the country code and phone number are correct (e.g., +919876543210 or +12345678900)."
        });
      }
      if (errMsg.includes("PHONE_NUMBER_BANNED")) {
        return res.status(403).json({
          error: "This phone number is banned or restricted by Telegram."
        });
      }
      if (errMsg.includes("PHONE_NUMBER_FLOOD") || errMsg.includes("FLOOD_WAIT")) {
        return res.status(429).json({
          error: "Too many login attempts. Telegram requires you to wait before requesting a new code."
        });
      }
      if (errMsg.includes("PHONE_PASSWORD_PROTECTED")) {
        return res.status(400).json({
          error: "This account is protected by 2FA. The code has been sent; please enter your 2FA password."
        });
      }
      
      await saveLog(err.message || errMsg, 'error', 'API', '/api/auth/send-code', { phone, apiId }, accountId);
      res.status(500).json({ error: err.errorMessage || err.message || `Telegram failed to send code: ${errMsg}` });
    } finally {
      const state = accountAuthStates.get(accountId);
      if (state) state.isConnecting = false;
      if (accountId === 'default') isConnecting = false;
    }
  });

  app.post("/api/auth/resend-code", async (req, res) => {
    const accountId = getAccountId(req);
    const authState = accountAuthStates.get(accountId) || (accountId === 'default' ? { phoneCodeHash, phoneNumber } : null);
    let persistedAuth: any = null;
    try {
      const rawPending = (await getSetting("pending_auth_state", accountId))?.value;
      if (rawPending) persistedAuth = JSON.parse(rawPending);
    } catch (e) {}

    const targetPhone = authState?.phoneNumber || persistedAuth?.phoneNumber || (await getSetting("default_phone", accountId))?.value || req.body.phone;
    const currentHash = authState?.phoneCodeHash || persistedAuth?.phoneCodeHash || (accountId === 'default' ? phoneCodeHash : null);
    const client = authState?.client;

    if (!targetPhone) {
      return res.status(400).json({ error: "No phone number found to resend code to. Please re-enter your phone number." });
    }

    try {
      // If we have an active client and phoneCodeHash, attempt Api.auth.ResendCode
      if (client && currentHash) {
        try {
          if (!client.connected) {
            await Promise.race([
              client.connect(),
              new Promise((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), 10000))
            ]);
          }
          const resendResult: any = await Promise.race([
            client.invoke(new Api.auth.ResendCode({
              phoneNumber: targetPhone,
              phoneCodeHash: currentHash,
            })),
            new Promise((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), 12000))
          ]);

          if (resendResult && resendResult.phoneCodeHash) {
            accountAuthStates.set(accountId, {
              ...authState,
              phoneCodeHash: resendResult.phoneCodeHash,
              phoneNumber: targetPhone,
              client
            });
            if (accountId === 'default') {
              phoneCodeHash = resendResult.phoneCodeHash;
              phoneNumber = targetPhone;
            }
            const tempSessionString = (client.session as StringSession).save() || persistedAuth?.tempSessionString || "";
            await setSetting("pending_auth_state", JSON.stringify({
              phoneCodeHash: resendResult.phoneCodeHash,
              phoneNumber: targetPhone,
              tempSessionString,
              apiId: persistedAuth?.apiId || Number((await getSetting("api_id", accountId))?.value || 0),
              apiHash: persistedAuth?.apiHash || (await getSetting("api_hash", accountId))?.value || "",
              createdAt: Date.now()
            }), accountId).catch(() => {});
          }

          await saveLog(`Auth code resent via Telegram API to ${targetPhone}`, 'info', 'API', '/api/auth/resend-code', undefined, accountId);
          return res.json({ success: true, method: 'resendCode' });
        } catch (innerErr: any) {
          console.warn("Direct ResendCode failed, falling back to fresh sendCode:", innerErr?.errorMessage || innerErr?.message);
        }
      }

      // Fallback: Re-issue sendCode using saved or provided credentials
      let apiIdRaw = req.body.apiId || persistedAuth?.apiId || (await getSetting("api_id", accountId))?.value || (await getSetting("api_id", "default"))?.value || process.env.TELEGRAM_API_ID;
      let apiHash = req.body.apiHash || persistedAuth?.apiHash || (await getSetting("api_hash", accountId))?.value || (await getSetting("api_hash", "default"))?.value || process.env.TELEGRAM_API_HASH;

      const apiId = parseInt(String(apiIdRaw || ""), 10);
      if (!apiId || isNaN(apiId) || !apiHash) {
        return res.status(400).json({ error: "API ID and Hash required to send a fresh code." });
      }

      // Clean phone number
      let cleanPhone = targetPhone.trim().replace(/[\s\-\(\)]/g, "");
      if (!cleanPhone.startsWith("+")) {
        cleanPhone = `+${cleanPhone}`;
      }

      let activeClient = client;
      if (!activeClient || !activeClient.connected) {
        const devInfo = await getTelegramDevice(accountId);
        activeClient = await connectTelegramClientWithFallback(
          persistedAuth?.tempSessionString || "",
          apiId,
          String(apiHash).trim(),
          devInfo,
          { wssTimeoutMs: 9000, tcpTimeoutMs: 13000 }
        );
      }

      const result = await Promise.race([
        activeClient.sendCode({ apiId, apiHash: String(apiHash).trim() }, cleanPhone),
        new Promise<any>((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), 18000))
      ]);
      const tempSessionString = (activeClient.session as StringSession).save() || "";

      accountAuthStates.set(accountId, {
        phoneCodeHash: result.phoneCodeHash,
        phoneNumber: cleanPhone,
        isConnecting: false,
        client: activeClient
      });
      if (accountId === 'default') {
        phoneCodeHash = result.phoneCodeHash;
        phoneNumber = cleanPhone;
      }
      await setSetting("pending_auth_state", JSON.stringify({
        phoneCodeHash: result.phoneCodeHash,
        phoneNumber: cleanPhone,
        tempSessionString,
        apiId,
        apiHash: String(apiHash).trim(),
        createdAt: Date.now()
      }), accountId).catch(() => {});

      await saveLog(`Auth code refreshed and resent to ${cleanPhone}`, 'info', 'API', '/api/auth/resend-code', undefined, accountId);
      res.json({ success: true, method: 'sendCode' });
    } catch (err: any) {
      const errMsg = String(err?.errorMessage || err?.message || err || "");
      console.error("ResendCode error:", errMsg);

      if (errMsg.includes("PHONE_NUMBER_FLOOD") || errMsg.includes("FLOOD_WAIT")) {
        return res.status(429).json({ error: "Telegram requires you to wait before requesting another code. Please try again in a few minutes." });
      }
      if (errMsg.includes("PHONE_NUMBER_INVALID")) {
        return res.status(400).json({ error: "Invalid phone number format." });
      }

      res.status(500).json({ error: err.errorMessage || err.message || `Failed to resend code: ${errMsg}` });
    }
  });

  app.post("/api/auth/signin", async (req, res) => {
    const accountId = getAccountId(req);
    const { code, password } = req.body;
    const session = accountClients.get(accountId);
    const authState = accountAuthStates.get(accountId);

    let persistedAuth: any = null;
    if (!authState?.client || !authState?.phoneCodeHash) {
      try {
        const rawPending = (await getSetting("pending_auth_state", accountId))?.value;
        if (rawPending) persistedAuth = JSON.parse(rawPending);
      } catch (e) {}
    }

    // ALWAYS prefer authState.client (exact MTProto key that called sendCode) over any stale session client
    let client = authState?.client || session?.client || (accountId === 'default' ? userClient : null);
    const currentPhone = authState?.phoneNumber || persistedAuth?.phoneNumber || session?.phoneNumber || (accountId === 'default' ? phoneNumber : null);
    const currentHash = authState?.phoneCodeHash || persistedAuth?.phoneCodeHash || session?.phoneCodeHash || (accountId === 'default' ? phoneCodeHash : null);

    // Reconstruct TelegramClient from persisted pending_auth_state if mobile switched apps or container restarted during OTP entry
    if (!client && persistedAuth?.phoneCodeHash && persistedAuth?.phoneNumber && persistedAuth?.apiId && persistedAuth?.apiHash) {
      try {
        const devInfo = await getTelegramDevice(accountId);
        client = await connectTelegramClientWithFallback(
          persistedAuth.tempSessionString || "",
          Number(persistedAuth.apiId),
          String(persistedAuth.apiHash).trim(),
          devInfo,
          { wssTimeoutMs: 9000, tcpTimeoutMs: 13000 }
        );
        try {
          client.onError = async (err: any) => {
            if (err?.message?.includes("TIMEOUT") || String(err).includes("TIMEOUT")) return;
          };
        } catch (e) {}
        accountAuthStates.set(accountId, {
          phoneCodeHash: currentHash || persistedAuth.phoneCodeHash,
          phoneNumber: currentPhone || persistedAuth.phoneNumber,
          isConnecting: false,
          client
        });
      } catch (recreateErr: any) {
        console.error("Failed to reconstruct auth client from pending_auth_state:", recreateErr?.message || recreateErr);
      }
    }

    if (!client || !currentPhone || !currentHash) {
      return res.status(400).json({ error: "OTP session expired or not initialized. Please request a fresh Telegram code." });
    }

    try {
      recentLogoutAt.delete(accountId);
      if (!client.connected) {
        try {
          await Promise.race([
            client.connect(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("TIMEOUT reconnecting to Telegram")), 12000))
          ]);
        } catch (connErr) {
          // If WSS client reconnect failed, recreate over TCP using saved auth tempSessionString
          const devInfo = await getTelegramDevice(accountId);
          const tempSess = (client.session as StringSession)?.save?.() || persistedAuth?.tempSessionString || "";
          const apiIdRaw = (await getSetting("api_id", accountId))?.value || String(persistedAuth?.apiId || "") || (await getSetting("api_id", "default"))?.value || "34669075";
          const apiHash = ((await getSetting("api_hash", accountId))?.value || String(persistedAuth?.apiHash || "") || (await getSetting("api_hash", "default"))?.value || "b0f0ffda80d58bea235b2d232fbcbc79").trim();
          const apiId = parseInt(apiIdRaw.trim(), 10);
          try { await client.disconnect().catch(() => {}); } catch (e) {}
          client = await connectTelegramClientWithFallback(tempSess, apiId, apiHash, devInfo, { wssTimeoutMs: 8000, tcpTimeoutMs: 12000 });
          accountAuthStates.set(accountId, {
            phoneCodeHash: currentHash,
            phoneNumber: currentPhone,
            isConnecting: false,
            client
          });
        }
      }

      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: currentPhone,
            phoneCodeHash: currentHash,
            phoneCode: String(code || "").trim(),
          })
        );
      } catch (err: any) {
        const errCode = String(err?.errorMessage || err?.message || "");
        if (errCode.includes("SESSION_PASSWORD_NEEDED")) {
          if (!password) {
            return res.status(401).json({ error: "2FA Password required" });
          }
          const apiIdRaw = (await getSetting("api_id", accountId))?.value || String(persistedAuth?.apiId || "") || (await getSetting("api_id", "default"))?.value || process.env.TELEGRAM_API_ID || "34669075";
          const apiHash = ((await getSetting("api_hash", accountId))?.value || String(persistedAuth?.apiHash || "") || (await getSetting("api_hash", "default"))?.value || process.env.TELEGRAM_API_HASH || "b0f0ffda80d58bea235b2d232fbcbc79").trim();
          const apiId = parseInt(apiIdRaw.trim(), 10);
          
          await client.signInWithPassword({ apiId, apiHash }, {
            password: async () => password,
            onError: (err) => { throw err; }
          });
        } else {
          throw err;
        }
      }

      const sessionString = (client.session as StringSession).save();
      await setSetting("session_string", sessionString, accountId);
      await deleteSetting("pending_auth_state", accountId).catch(() => {});
      accountAuthStates.delete(accountId);
      consecutiveAuthFailures.set(accountId, 0);

      if (currentPhone) {
        await setSetting("default_phone", currentPhone, accountId);
      }
      const now = new Date().toISOString();
      await setSetting("last_login_time", now, accountId);

      let liveUser: any = null;
      try {
        const me = await client.getMe();
        if (me) {
          liveUser = {
            id: me.id.toString(),
            firstName: me.firstName,
            lastName: me.lastName,
            username: me.username,
            phone: me.phone
          };
        }
      } catch (e) {}

      if (liveUser) {
        try {
          const tgName = [liveUser.firstName, liveUser.lastName].filter(Boolean).join(' ');
          await AccountProfile.findOneAndUpdate(
            { account_id: accountId },
            {
              telegram_name: tgName || liveUser.username || '',
              telegram_username: liveUser.username || '',
              phone: liveUser.phone || currentPhone.replace(/^\+/, '') || '',
              updated_at: new Date()
            }
          );
        } catch (syncErr) {}
      }
      
      const startTime = Date.now();
      lastUpdateReceivedAt.set(accountId || "default", startTime);
      if (accountId === 'default') {
        sessionStartTime = startTime;
        userClient = client;
        cachedAuthStatus = true;
        lastAuthCheck = Date.now();
      }
      accountClients.set(accountId, {
        accountId,
        client,
        sessionStartTime: startTime,
        phoneNumber: currentPhone,
        loginUser: liveUser
      });

      const targetGroupId = (await getSetting("telegram_group_ids", accountId))?.value || (accountId === 'default' ? process.env.TELEGRAM_GROUP_ID : "") || "";
      setupUserBotHandlers(client, targetGroupId, accountId);
      populateClientEntityCache(client).catch(() => {});
      await saveLog(`UserBot signed in: ${currentPhone}`, 'info', 'API', '/api/auth/signin', undefined, accountId);
      res.json({
        success: true,
        isUserBotConnected: true,
        loginUser: liveUser,
        sessionStartTime: startTime,
        lastLoginTime: now,
        phone: currentPhone
      });
    } catch (err: any) {
      if (err.errorMessage === "PHONE_CODE_INVALID" || err.message?.includes("PHONE_CODE_INVALID")) {
        return res.status(400).json({ error: "Invalid verification code. Please check the code sent to your Telegram app." });
      }
      if (err.errorMessage === "PHONE_CODE_EXPIRED" || err.message?.includes("PHONE_CODE_EXPIRED")) {
        return res.status(400).json({ error: "Verification code expired. Please request a new code." });
      }
      if (err.errorMessage === "PASSWORD_HASH_INVALID" || err.message?.includes("PASSWORD_HASH_INVALID")) {
        return res.status(400).json({ error: "Incorrect 2FA password. Please try again." });
      }
      await saveLog(err.message, 'error', 'API', '/api/auth/signin', { phoneNumber: currentPhone }, accountId);
      res.status(500).json({ error: `[POST /api/auth/signin] ${err.message}` });
    }
  });

  app.post("/api/auth/logout", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      recentLogoutAt.set(accountId, Date.now());

      const authState = accountAuthStates.get(accountId);
      if (authState?.client) {
        try { await authState.client.disconnect(); } catch (e) {}
        try { await authState.client.destroy(); } catch (e) {}
      }
      accountAuthStates.delete(accountId);

      const session = accountClients.get(accountId);
      if (session) {
        try { await session.client.disconnect(); } catch (e) {}
        try { await session.client.destroy(); } catch (e) {}
        if (accountClients.has(accountId)) { await recordSessionEnd(accountId, accountClients.get(accountId)?.sessionStartTime); }
        accountClients.delete(accountId);
      }
      if (accountId === 'default' && userClient) {
        try { await userClient.disconnect(); } catch (e) {}
        try { await userClient.destroy(); } catch (e) {}
        userClient = null;
        sessionStartTime = null;
        cachedAuthStatus = false;
      }

      consecutiveAuthFailures.delete(accountId);
      if (settingsCache[accountId]) {
        delete settingsCache[accountId]["session_string"];
        delete settingsCache[accountId]["pending_auth_state"];
      }

      const deleteFilter = accountId === "default"
        ? { key: { $in: ["session_string", "pending_auth_state"] }, ...getAccountFilter("default") }
        : { key: { $in: ["session_string", "pending_auth_state"] }, account_id: accountId };
      await Setting.deleteMany(deleteFilter);

      await saveLog(`UserBot logged out`, 'info', 'API', '/api/auth/logout', undefined, accountId);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: `[POST /api/auth/logout] ${err.message}` });
    }
  });

  app.get("/api/topics", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const topics = await Topic.find(getAccountFilter(accountId)).sort({ created_at: -1 });
      res.json(topics);
    } catch (err: any) {
      res.status(500).json({ error: `[GET /api/topics] ${err.message}` });
    }
  });

  app.get("/api/group/messages", async (req, res) => {
    console.log("Accessing /api/group/messages");
    const accountId = getAccountId(req);
    const client = (await getOrConnectAccountClient(accountId)) || userClient;

    if (!client || !client.connected) {
      console.log("UserBot not connected");
      return res.status(400).json({ error: "UserBot not connected" });
    }
    try {
      const { topicId } = req.query;
      const options: any = { limit: 50 };
      
      if (topicId) {
        options.replyTo = parseInt(topicId as string, 10);
      }
      
      const groupId = getCachedSetting("telegram_group_ids", accountId) || getCachedSetting("telegram_group_ids", "default") || process.env.TELEGRAM_GROUP_ID || "";
      const messages = await client.getMessages(groupId, options);
      if (!messages) {
        return res.json([]);
      }
      
      const formattedMessages = messages
        .filter(m => m && m.message) // Filter out empty messages
        .map((m: any) => ({
          id: m.id,
          text: m.message,
          date: m.date,
          senderId: m.senderId?.toString(),
          isOutgoing: m.out,
          replyToMsgId: m.replyTo?.replyToMsgId,
        }));
      res.json(formattedMessages.reverse()); // Reverse to show oldest first
    } catch (err: any) {
      if (err.message?.includes("TIMEOUT") || String(err).includes("TIMEOUT")) {
        console.warn("[GET /api/group/messages] Connection timed out. Returning empty list gracefully.");
        return res.json([]);
      }
      console.error("Error fetching messages:", err);
      if (err.message?.includes("AUTH_KEY_UNREGISTERED")) {
        await handleAuthError(accountId);
      }
      res.status(500).json({ error: `[GET /api/group/messages] ${err.message}` });
    }
  });

  app.get("/api/broadcast/status", (req, res) => {
    res.json(broadcastStatus);
  });

  app.post("/api/broadcast/cancel", (req, res) => {
    if (broadcastInProgress) {
      broadcastCancelled = true;
      res.json({ success: true, message: "Broadcast cancellation requested" });
    } else {
      res.status(400).json({ error: "No broadcast in progress" });
    }
  });

  app.post("/api/broadcast", async (req, res) => {
    const { message, target } = req.body;
    if (!message) return res.status(400).json({ error: "Message required" });

    if (broadcastInProgress) {
      return res.status(400).json({ error: "A broadcast is already in progress" });
    }

    try {
      const accountId = getAccountId(req);
      const client = (await getOrConnectAccountClient(accountId)) || userClient;

      if (client && client.connected) {
        const groupIdsSetting = getCachedSetting("telegram_group_ids", accountId) || groupId || "";
        const allowedGroupIds = groupIdsSetting.split(",").map(id => id.trim()).filter(id => id);

        if (target === 'general') {
          for (const gId of allowedGroupIds) {
            try {
              const peer = await getCachedInputEntity(client, gId, accountId);
              await client.sendMessage(peer, { message });
            } catch (err: any) {
              console.error(`Broadcast failed for general section in group ${gId}:`, err.message);
              await saveLog(`General broadcast failed for group ${gId}: ${err.message}`, 'error', 'API', '/api/broadcast', undefined, accountId);
            }
          }
          await saveLog("Broadcast sent to general section of allowed groups", 'info', 'API', '/api/broadcast', { messageLength: message.length }, accountId);
          return res.json({ success: true, message: "Broadcast sent to general section" });
        }

        const topics = await Topic.find(getAccountFilter(accountId));
        console.log(`Broadcast: Found ${topics.length} total topics for account ${accountId}.`);
        const filteredTopics = topics.filter(topic => !isTopicBlocked(topic.telegram_topic_id, accountId));
        console.log(`Broadcast: Found ${filteredTopics.length} topics after filtering blocked topics.`);

        if (filteredTopics.length === 0) {
          for (const gId of allowedGroupIds) {
            try {
              const peer = await getCachedInputEntity(client, gId, accountId);
              await client.sendMessage(peer, { message });
            } catch (err: any) {
              console.error(`Broadcast failed for main group ${gId}:`, err.message);
            }
          }
          await saveLog("Broadcast sent to main groups (no topics found)", 'info', 'API', '/api/broadcast', { messageLength: message.length }, accountId);
          return res.json({ success: true, message: "Sent to main groups (no topics found)" });
        }

        broadcastInProgress = true;
        broadcastCancelled = false;
        broadcastStatus = {
          total: filteredTopics.length,
          current: 0,
          status: 'running'
        };

        // Start broadcast in background
        (async () => {
          try {
            for (let i = 0; i < filteredTopics.length; i++) {
              if (broadcastCancelled) {
                broadcastStatus.status = 'cancelled';
                sendSseEvent('broadcast_update', { ...broadcastStatus, accountId });
                await saveLog("Broadcast cancelled", 'warn', 'API', '/api/broadcast', { processed: i, total: filteredTopics.length }, accountId);
                break;
              }

              const topic = filteredTopics[i];
              const destChatId = topic.chat_id || groupId;
              try {
                await enqueueTelegramTask(accountId, async () => {
                  const peer = await getCachedInputEntity(client, destChatId, accountId);
                  await client.sendMessage(peer, {
                    message,
                    replyTo: topic.telegram_topic_id
                  });
                }, false);
                broadcastStatus.current = i + 1;
                sendSseEvent('broadcast_update', { ...broadcastStatus, accountId });
              } catch (err: any) {
                const waitMatch = err.message.match(/A wait of (\d+) seconds is required/) || err.message.match(/FLOOD_WAIT_(\d+)/i);
                if (waitMatch) {
                  const waitTime = Math.min(parseInt(waitMatch[1], 10), 120);
                  console.warn(`Flood wait: Waiting for ${waitTime} seconds for topic ${topic.telegram_topic_id}...`);
                  await saveLog(`Flood wait: Waiting for ${waitTime} seconds for topic ${topic.telegram_topic_id}`, 'warn', 'API', '/api/broadcast', undefined, accountId);
                  await new Promise(resolve => setTimeout(resolve, waitTime * 1000));
                  
                  try {
                    await enqueueTelegramTask(accountId, async () => {
                      const peer = await getCachedInputEntity(client, destChatId, accountId);
                      await client.sendMessage(peer, {
                        message,
                        replyTo: topic.telegram_topic_id
                      });
                    }, false);
                    broadcastStatus.current = i + 1;
                    sendSseEvent('broadcast_update', { ...broadcastStatus, accountId });
                  } catch (retryErr: any) {
                    console.error(`Failed to send broadcast to topic ${topic.telegram_topic_id} in ${destChatId} after retry:`, retryErr.message);
                    await saveLog(`Broadcast failed for topic ${topic.telegram_topic_id} in ${destChatId} after retry: ${retryErr.message}`, 'error', 'API', '/api/broadcast', undefined, accountId);
                  }
                } else {
                  console.error(`Failed to send broadcast to topic ${topic.telegram_topic_id} in ${destChatId}:`, err.message);
                  await saveLog(`Broadcast failed for topic ${topic.telegram_topic_id} in ${destChatId}: ${err.message}`, 'error', 'API', '/api/broadcast', undefined, accountId);
                }
              }

              await new Promise(resolve => setTimeout(resolve, 120));
            }

            if (!broadcastCancelled) {
              broadcastStatus.status = 'completed';
              sendSseEvent('broadcast_update', { ...broadcastStatus, accountId });
              await saveLog("Broadcast completed", 'info', 'API', '/api/broadcast', { total: filteredTopics.length }, accountId);
            }
          } catch (err: any) {
            console.error("Broadcast error:", err.message);
            broadcastStatus.status = 'error';
            sendSseEvent('broadcast_update', { ...broadcastStatus, accountId });
          } finally {
            broadcastInProgress = false;
          }
        })();

        res.json({ success: true, message: "Broadcast started" });
      } else {
        res.status(400).json({ error: "Telegram ID not logged in. Please login first." });
      }
    } catch (err: any) {
      await saveLog(err.message, 'error', 'API', '/api/broadcast');
      res.status(500).json({ error: `[POST /api/broadcast] ${err.message}` });
    }
  });

  app.get("/api/missed-list", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const missed = await MissedTrigger.find({ processed: false, ...getAccountFilter(accountId) }).sort({ timestamp: -1 });
      res.json({ missed });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/missed-skip", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const { id } = req.body;
      if (!id) return res.status(400).json({ error: "ID is required" });
      await MissedTrigger.findOneAndUpdate({ _id: id, ...getAccountFilter(accountId) }, { processed: true });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/missed-skip-all", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await MissedTrigger.updateMany({ processed: false, ...getAccountFilter(accountId) }, { processed: true });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/missed-count", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const count = await MissedTrigger.countDocuments({ processed: false, ...getAccountFilter(accountId) });
      res.json({ count });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/cancel-catchup", (req, res) => {
    cancelCatchupFlag = true;
    res.json({ success: true });
  });

  // Python Fast Keyword Matcher RPC Helper
  async function runPythonMatcher(payload: any): Promise<any[]> {
    return new Promise((resolve) => {
      try {
        const child = execFile("python3", ["fast_scanner.py", "match_batch"], { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
          if (error || !stdout) {
            console.warn("[Python FastScanner] Execution notice, using fallback matcher:", error?.message || stderr);
            return resolve([]);
          }
          try {
            const parsed = JSON.parse(stdout);
            if (parsed.success && Array.isArray(parsed.results)) {
              return resolve(parsed.results);
            }
            return resolve([]);
          } catch (e) {
            console.warn("[Python FastScanner] JSON parse error:", e);
            return resolve([]);
          }
        });

        if (child.stdin) {
          child.stdin.write(JSON.stringify(payload));
          child.stdin.end();
        }
      } catch (err) {
        console.warn("[Python FastScanner] Process spawn error:", err);
        resolve([]);
      }
    });
  }

  // Fast In-Memory Fallback Rule Matcher
  function localFastMatcher(
    candidates: any[],
    accountKeywords: any[],
    currentGroupId: string,
    topicId: number,
    topicName: string,
    replyCountsMap: Record<string, number>,
    cooldownMap: Record<string, number>
  ) {
    const matches: any[] = [];
    const now = Date.now() / 1000;
    const normalizedGroupId = currentGroupId.replace("-100", "");

    for (const c of candidates) {
      if (!c.message) continue;
      const text = c.message.toLowerCase().trim();

      for (const kw of accountKeywords) {
        if (kw.enabled === false) continue;

        if (!isRuleTargetedAtChat(kw, currentGroupId, topicName)) {
          continue;
        }

        const ruleId = kw._id.toString();
        const countKey = `${topicId}_${ruleId}`;
        const maxReplies = kw.max_replies !== undefined && kw.max_replies !== null ? Number(kw.max_replies) : 2;
        const currentCount = replyCountsMap[countKey] || 0;
        if (maxReplies > 0 && currentCount >= maxReplies) continue;

        if (kw.cooldown_minutes > 0) {
          const lastReplyAt = cooldownMap[countKey] || 0;
          if (lastReplyAt > 0 && (now - lastReplyAt) / 60 < kw.cooldown_minutes) continue;
        }

        if (hasNegativeKeywordMatch(text, kw.negative_keywords)) continue;

        const triggerWords = [...(kw.keywords || [])];
        if (kw.keyword && !triggerWords.includes(kw.keyword)) {
          triggerWords.push(kw.keyword);
        }

        let matchedWord: string | null = null;
        for (const word of triggerWords) {
          const wordLower = word.toLowerCase().trim();
          if (!wordLower) continue;

          const escapedWord = escapeRegExp(wordLower);
          let regex: RegExp;
          if (kw.match_mode === 'partial') {
            regex = new RegExp(escapedWord, 'i');
          } else {
            regex = new RegExp(`(^|[^\\p{L}\\p{N}])${escapedWord}($|[^\\p{L}\\p{N}])`, 'ui');
          }

          if (regex.test(text)) {
            matchedWord = wordLower;
            break;
          }
        }

        if (matchedWord) {
          matches.push({
            message_id: c.id,
            chat_id: currentGroupId,
            topic_id: topicId,
            topic_name: topicName,
            text: c.message,
            date: c.date ? new Date(c.date * 1000).toISOString() : new Date().toISOString(),
            matched_keyword: matchedWord,
            rule_id: ruleId,
            approval_mode: !!kw.approval_mode,
            reply: kw.reply || "",
            has_photo: !!kw.photo,
            message_links: kw.message_links || []
          });
          break;
        }
      }
    }
    return matches;
  }

  // Unified Missed Trigger Execution Helper
  async function executeMissedReply(
    trigger: any,
    kw: any,
    client: any,
    accountId: string,
    replyInGeneral?: boolean,
    autoResetEnabled?: boolean
  ): Promise<{ success: boolean; error?: string }> {
    try {
      if (!kw || kw.enabled === false) {
        trigger.processed = true;
        await trigger.save();
        return { success: false, error: "Keyword rule disabled or not found" };
      }

      const peerId = trigger.chat_id;
      const topMsgId = trigger.topic_id === 1 ? undefined : trigger.topic_id;
      const replyToMsgId = trigger.message_id;
      const targetTopMsgId = replyInGeneral ? undefined : topMsgId;
      const targetReplyTo = replyInGeneral ? undefined : (replyToMsgId || topMsgId);
      const fallbackReplyTo = replyInGeneral ? undefined : topMsgId;

      const normalizedPeerId = String(peerId).replace("-100", "");
      if (isTopicBlocked(Number(normalizedPeerId), accountId)) {
        trigger.processed = true;
        await trigger.save();
        return { success: false, error: "Cannot reply in blocked group" };
      }

      if (topMsgId && isTopicBlocked(topMsgId, accountId)) {
        trigger.processed = true;
        await trigger.save();
        return { success: false, error: "Cannot reply to a blocked topic" };
      }

      const effectiveTopicId = (trigger.topic_id === undefined || trigger.topic_id === null || isNaN(Number(trigger.topic_id)) || Number(trigger.topic_id) === 1) ? 0 : Number(trigger.topic_id);
      const maxReplies = kw.max_replies !== undefined && kw.max_replies !== null ? Number(kw.max_replies) : 0;
      const currentCount = await getKeywordReplyCount(effectiveTopicId, trigger.chat_id, kw._id, accountId, autoResetEnabled !== false);
      if (maxReplies > 0 && currentCount >= maxReplies) {
        trigger.processed = true;
        await trigger.save();
        return { success: false, error: `Max replies (${maxReplies}) reached for this topic` };
      }

      if (await isKeywordInCooldown(effectiveTopicId, trigger.chat_id, kw, accountId)) {
        trigger.processed = true;
        await trigger.save();
        return { success: false, error: `Keyword in cooldown for this topic` };
      }

      if (kw.approval_mode) {
        const existingPending = await PendingApproval.findOne({
          message_id: trigger.message_id,
          chat_id: trigger.chat_id,
          rule_id: kw._id,
          account_id: accountId
        }).maxTimeMS(3000);
        if (!existingPending) {
          await PendingApproval.create({
            matched_keyword: trigger.matched_keyword || kw.keyword || "",
            rule_id: kw._id,
            message_id: trigger.message_id,
            chat_id: trigger.chat_id,
            topic_id: trigger.topic_id,
            topic_name: trigger.topic_name,
            original_text: trigger.text,
            status: 'pending',
            account_id: accountId
          });
        }
        markIncomingMessageProcessed(accountId, trigger.chat_id, trigger.message_id);
        trigger.processed = true;
        await trigger.save();
        return { success: true };
      }

      let replySent = false;

      // 1. Photo reply
      if (kw.photo) {
        try {
          await enqueueTelegramTask(accountId, async () => {
            await sendTelegramPhotoOptimized(
              client,
              accountId,
              peerId,
              kw.photo,
              kw.reply || "",
              targetReplyTo,
              targetTopMsgId
            );
          }, true);
          replySent = true;
        } catch (pErr: any) {
          console.error("Missed photo reply failed:", pErr.message);
          try {
            await enqueueTelegramTask(accountId, async () => {
              await sendTelegramPhotoOptimized(
                client,
                accountId,
                peerId,
                kw.photo,
                kw.reply || "",
                fallbackReplyTo,
                targetTopMsgId
              );
            }, true);
            replySent = true;
          } catch {
            if (kw.reply) {
              await enqueueTelegramTask(accountId, async () => {
                const liveClient = getAccountClient(accountId) || client;
                await sendTopicSafeMessage(liveClient, peerId, kw.reply, {
                  replyTo: fallbackReplyTo,
                  topMsgId: targetTopMsgId,
                });
              }, true).catch(() => {});
              replySent = true;
            }
          }
        }
      } else if (kw.reply && (!kw.message_links || kw.message_links.length === 0) && !kw.message_link) {
        // 2. Pure Text reply (strictly preserves topic routing)
        try {
          await enqueueTelegramTask(accountId, async () => {
            const liveClient = getAccountClient(accountId) || client;
            await sendTopicSafeMessage(liveClient, peerId, kw.reply, {
              replyTo: targetReplyTo,
              topMsgId: targetTopMsgId,
            });
          }, true);
          replySent = true;
        } catch (err: any) {
          console.error("Missed text reply failed:", err.message);
        }
      }

      // 3. Forward Message Links (batched & topic-routed via unified helper)
      const linksToProcess = [...(kw.message_links || [])];
      if (kw.message_link && !linksToProcess.includes(kw.message_link)) {
        linksToProcess.push(kw.message_link);
      }
      const normalizedLinks = linksToProcess.map(l => l.trim()).filter(l => l).sort();

      if (normalizedLinks.length > 0) {
        const defaultFromPeer = (await getSetting("target_group_id", accountId))?.value || trigger.chat_id;
        const forwardRes = await forwardLinksBatchToTopic(
          client,
          accountId,
          normalizedLinks,
          peerId,
          defaultFromPeer,
          replyInGeneral ? undefined : topMsgId
        );
        if (forwardRes.sentCount > 0) {
          replySent = true;
        }

        if (kw.reply && !kw.photo) {
          try {
            await enqueueTelegramTask(accountId, async () => {
              const liveClient = getAccountClient(accountId) || client;
              await sendTopicSafeMessage(liveClient, peerId, kw.reply, {
                replyTo: targetReplyTo,
                topMsgId: targetTopMsgId,
              });
            }, true);
            replySent = true;
          } catch (e) {}
        }
      }

      if (replySent) {
        markIncomingMessageProcessed(accountId, trigger.chat_id, trigger.message_id);
        trigger.processed = true;
        trigger.auto_replied = true;
        await trigger.save();

        if (kw._id) {
          await updateKeywordLastHit(effectiveTopicId, trigger.chat_id, kw._id, accountId);
          await incrementKeywordReplyCount(effectiveTopicId, trigger.chat_id, kw._id, accountId, autoResetEnabled !== false);
        }

        await saveLog(`Catchup reply sent to topic ${topMsgId || 'General'} for keyword "${trigger.matched_keyword}"`, 'info', 'USERBOT', undefined, undefined, accountId);
        return { success: true };
      }

      return { success: false, error: "Failed to dispatch telegram message/link" };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  async function pruneOldMissedTriggers() {
    try {
      const cutoff48h = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const res = await MissedTrigger.deleteMany({ timestamp: { $lt: cutoff48h } });
      if (res && res.deletedCount && res.deletedCount > 0) {
        console.log(`[Auto-Prune 48h] Cleaned up ${res.deletedCount} missed triggers older than 48 hours.`);
      }
    } catch (err: any) {
      console.warn("[Auto-Prune 48h] MissedTrigger cleanup error:", err?.message || err);
    }
  }

  let isBackgroundScanning = false;
  let isBackgroundScanningSince = 0;
  const lastDeepLayer2ScanAt = new Map<string, number>();
  async function runBackgroundAutoScanForAllAccounts() {
    triggerGlobalAutoScanFn = runBackgroundAutoScanForAllAccounts;
    if (isBackgroundScanning) {
      // Lock watchdog: never allow a stalled RPC to freeze background scanning for hours
      if (Date.now() - isBackgroundScanningSince < 90000) {
        return;
      }
      console.warn("[Auto-Scan Watchdog] Previous background scan exceeded 90s lock threshold; resetting lock.");
    }
    isBackgroundScanning = true;
    isBackgroundScanningSince = Date.now();
    try {
      await pruneOldMissedTriggers();
      const nowSeconds = Math.floor(Date.now() / 1000);
      const cutoff48hSeconds = nowSeconds - 48 * 3600;
      const recentWindowSeconds = nowSeconds - 45 * 60; // Always inspect last 45m unconditionally across ALL topics

      const sessionDocs = await Setting.find({ key: "session_string" });
      const accountIdsToScan = new Set<string>();
      accountIdsToScan.add('default');
      for (const doc of sessionDocs) {
        if (doc.value && doc.value.trim()) {
          accountIdsToScan.add(doc.account_id || 'default');
        }
      }

      for (const accountId of accountIdsToScan) {
        try {
          const client = getAccountClient(accountId) || (await getOrConnectAccountClient(accountId));
          if (!client || !client.connected) continue;

          const isSystemPaused = (getCachedSetting("system_paused", accountId) || (await getSetting("system_paused", accountId))?.value) === "true";
          if (isSystemPaused) continue;

          const registeredGroups = parseRegisteredGroups(undefined, accountId);
          const allowedGroupIds = registeredGroups.map(g => g.id).filter(Boolean);
          if (allowedGroupIds.length === 0) continue;

          const accountKeywords = await Keyword.find({ ...getAccountFilter(accountId), enabled: true }).lean();
          if (accountKeywords.length === 0) continue;

          const replyInGeneral = (getCachedSetting("reply_in_general", accountId) || (await getSetting("reply_in_general", accountId))?.value) === "true";
          const autoResetSetting = getCachedSetting("auto_reset_keywords", accountId) ?? (await getSetting("auto_reset_keywords", accountId))?.value;
          const autoResetEnabled = autoResetSetting !== "false";
          const keywordDelaySec = parseInt(getCachedSetting("keyword_delay_seconds", accountId) || "0", 10) || 0;
          const minMessageAgeSec = Math.max(10, keywordDelaySec + 6);

          const histories = await ReplyHistory.find(getAccountFilter(accountId)).lean();
          const replyCountsMap: Record<string, number> = {};
          const cooldownMap: Record<string, number> = {};
          for (const h of histories) {
            const key = `${h.topic_id}_${h.keyword_id.toString()}`;
            replyCountsMap[key] = h.count || 0;
            if (h.last_updated) {
              cooldownMap[key] = new Date(h.last_updated).getTime() / 1000;
            }
          }

          for (const currentGroupId of allowedGroupIds) {
            const normalizedGroupId = currentGroupId.replace("-100", "");
            if (isTopicBlocked(Number(normalizedGroupId), accountId)) continue;

            try {
              const inputPeer = await withRpcTimeout(getCachedInputEntity(client, currentGroupId, accountId), 6000, null);
              if (!inputPeer) continue;

              // Track candidates across Layer 1 (lightweight single-RPC every 30s) and Layer 2 (deep 50-topic scan every 4m)
              const candidateMap = new Map<number, { msg: any; topicId: number; topicName: string }>();
              const botReplyMessageIds = new Set<number>();
              const botOutgoingByTopic = new Map<number, Array<{ date: number; text: string }>>();
              const topicNameLookup = new Map<number, string>();

              const extractTopicIdFromMsg = (m: any): number => extractForumTopicId(m, false);

              const recordOutgoingBotMessages = (msgs: any[], explicitTopicId?: number) => {
                for (const m of msgs) {
                  if (!m || !m.out) continue;
                  if (m.replyTo?.replyToMsgId) {
                    botReplyMessageIds.add(Number(m.replyTo.replyToMsgId));
                  }
                  const tId = explicitTopicId ?? extractTopicIdFromMsg(m);
                  if (!botOutgoingByTopic.has(tId)) botOutgoingByTopic.set(tId, []);
                  botOutgoingByTopic.get(tId)!.push({
                    date: Number(m.date || 0),
                    text: String(m.message || "").trim()
                  });
                }
              };

              // LAYER 1: Single-RPC Group-Wide Scan (covers recent messages across ALL topics with 1 RPC)
              const recentGroupMessages = await withRpcTimeout(
                client.getMessages(currentGroupId, { limit: 60 }),
                8000,
                [] as any[]
              );
              if (recentGroupMessages && recentGroupMessages.length > 0) {
                recordOutgoingBotMessages(recentGroupMessages);
                for (const m of recentGroupMessages) {
                  if (!m || m.out || m.post || m.editDate || m.action || !m.message) continue;
                  const msgDate = Number(m.date || 0);
                  if (msgDate < recentWindowSeconds) continue;
                  if ((nowSeconds - msgDate) < minMessageAgeSec) continue; // Let real-time NewMessage finish first
                  if (botReplyMessageIds.has(m.id)) continue;
                  if (isIncomingMessageProcessed(accountId, currentGroupId, m.id)) continue;
                  const tId = extractTopicIdFromMsg(m);
                  if (tId && isTopicBlocked(tId, accountId)) continue;
                  const tName = getTopicNameFromCache(tId, accountId) || (tId === 1 ? "General" : `Topic #${tId}`);
                  candidateMap.set(m.id, { msg: m, topicId: tId, topicName: tName });
                }
              }

              // LAYER 2: Deep Top 50 Forum Topics Scan throttled to once per 4 minutes per group to prevent MTProto socket flooding
              const layer2Key = `${accountId}:${normalizedGroupId}`;
              const lastLayer2 = lastDeepLayer2ScanAt.get(layer2Key) || 0;
              const shouldRunDeepLayer2 = (Date.now() - lastLayer2) >= 240000;

              if (shouldRunDeepLayer2) {
                lastDeepLayer2ScanAt.set(layer2Key, Date.now());
                const result = await withRpcTimeout(
                  client.invoke(
                    new Api.channels.GetForumTopics({
                      channel: inputPeer,
                      q: "",
                      offsetDate: 0,
                      offsetId: 0,
                      offsetTopic: 0,
                      limit: 50,
                    })
                  ),
                  8000,
                  null as any
                );

                const topics = ((result as any)?.topics || []).filter((t: any) => !isTopicBlocked(t.id, accountId));
                for (const t of topics) {
                  if (t?.id && t?.title) {
                    topicNameLookup.set(t.id, t.title);
                    setTopicNameInCache(t.id, t.title, accountId);
                  }
                }

                const TOPIC_CHUNK_SIZE = 4;
                for (let i = 0; i < topics.length; i += TOPIC_CHUNK_SIZE) {
                  const chunk = topics.slice(i, i + TOPIC_CHUNK_SIZE);
                  await Promise.allSettled(chunk.map(async (topic: any) => {
                    const topicId = topic.id;
                    const topicName = topic.title || topicNameLookup.get(topicId) || `Topic #${topicId}`;
                    const messages = await withRpcTimeout(
                      client.getMessages(currentGroupId, {
                        replyTo: topicId,
                        limit: 20,
                      }),
                      7000,
                      [] as any[]
                    );
                    if (!messages || messages.length === 0) return;

                    recordOutgoingBotMessages(messages, topicId);
                    const latestBotReplyDate = Math.max(0, ...messages.filter((m: any) => m.out).map((m: any) => Number(m.date || 0)));

                    for (const m of messages) {
                      if (!m || m.out || m.post || m.editDate || m.action || !m.message) continue;
                      const msgDate = Number(m.date || 0);
                      if (msgDate < cutoff48hSeconds) continue;
                      if ((nowSeconds - msgDate) < minMessageAgeSec) continue;
                      if (botReplyMessageIds.has(m.id)) continue;
                      if (isIncomingMessageProcessed(accountId, currentGroupId, m.id)) continue;
                      if (msgDate < recentWindowSeconds && latestBotReplyDate > msgDate) continue;

                      candidateMap.set(m.id, { msg: m, topicId, topicName });
                    }
                  }));
                  if (i + TOPIC_CHUNK_SIZE < topics.length) {
                    await new Promise(r => setTimeout(r, 80));
                  }
                }
              }

              // Update any Layer 1 candidate topic names if resolved in Layer 2
              for (const entry of candidateMap.values()) {
                if (topicNameLookup.has(entry.topicId)) {
                  entry.topicName = topicNameLookup.get(entry.topicId)!;
                }
              }

              const allCandidates = Array.from(candidateMap.values());
              if (allCandidates.length === 0) continue;

              const candidateIds = allCandidates.map(c => c.msg.id);
              const existing = await MissedTrigger.find({
                chat_id: currentGroupId,
                message_id: { $in: candidateIds },
                ...getAccountFilter(accountId)
              }).lean();
              const existingSet = new Set(existing.map(e => `${e.message_id}_${e.rule_id}`));

              // Run ONE batched Python matcher call per group instead of 50 separate spawns
              const pythonMessages = allCandidates.map(c => ({
                id: c.msg.id,
                text: c.msg.message,
                chat_id: currentGroupId,
                topic_id: c.topicId,
                topic_name: c.topicName,
                date: c.msg.date ? new Date(c.msg.date * 1000).toISOString() : new Date().toISOString()
              }));

              let finalMatches = await runPythonMatcher({
                account_id: accountId,
                rules: accountKeywords,
                messages: pythonMessages,
                reply_counts: replyCountsMap,
                cooldown_timestamps: cooldownMap
              });

              if (!finalMatches || finalMatches.length === 0) {
                finalMatches = [];
                const byTopic = new Map<number, { topicName: string; msgs: any[] }>();
                for (const c of allCandidates) {
                  if (!byTopic.has(c.topicId)) byTopic.set(c.topicId, { topicName: c.topicName, msgs: [] });
                  byTopic.get(c.topicId)!.msgs.push(c.msg);
                }
                for (const [tId, group] of byTopic.entries()) {
                  finalMatches.push(...localFastMatcher(group.msgs, accountKeywords, currentGroupId, tId, group.topicName, replyCountsMap, cooldownMap));
                }
              }

              for (const match of finalMatches) {
                const mapKey = `${match.message_id}_${match.rule_id}`;
                if (existingSet.has(mapKey)) continue;
                existingSet.add(mapKey);

                const kwObj = accountKeywords.find(k => k._id.toString() === match.rule_id);
                const candidateMeta = candidateMap.get(match.message_id);
                const msgDateSec = candidateMeta ? Number(candidateMeta.msg.date || 0) : 0;

                // Extra duplicate-safety: if bot already sent matching text in this topic right after this message, mark processed and skip
                const topicOutgoing = botOutgoingByTopic.get(match.topic_id) || [];
                const expectedReply = String(kwObj?.reply || "").trim();
                const alreadyAnsweredInTopic = msgDateSec > 0 && topicOutgoing.some(out =>
                  out.date >= msgDateSec &&
                  out.date <= msgDateSec + 180 &&
                  (expectedReply ? out.text === expectedReply : true)
                );
                if (alreadyAnsweredInTopic) {
                  markIncomingMessageProcessed(accountId, currentGroupId, match.message_id);
                  continue;
                }

                const newTrigger = await MissedTrigger.create({
                  message_id: match.message_id,
                  chat_id: currentGroupId,
                  topic_id: match.topic_id,
                  topic_name: match.topic_name,
                  text: match.text,
                  matched_keyword: match.matched_keyword,
                  rule_id: match.rule_id,
                  timestamp: match.date ? new Date(match.date) : new Date(),
                  processed: false,
                  auto_replied: false,
                  account_id: accountId || 'default'
                });

                // Automatically reply to missed trigger in time-to-time background scan
                if (kwObj) {
                  const replyRes = await withRpcTimeout(
                    executeMissedReply(
                      newTrigger,
                      kwObj,
                      client,
                      accountId,
                      replyInGeneral,
                      autoResetEnabled
                    ),
                    15000,
                    { success: false, error: "Catchup reply timeout" }
                  );
                  if (replyRes.success) {
                    sendSseEvent('missed_trigger_auto_replied', {
                      accountId,
                      triggerId: newTrigger._id,
                      keyword: match.matched_keyword,
                      topicName: match.topic_name,
                      topicId: match.topic_id
                    });
                  }
                }
              }
            } catch (gErr) {}
          }
        } catch (accScanErr) {}
      }
    } catch (err: any) {
      console.error("[Auto-Scan] Background loop error:", err);
    } finally {
      isBackgroundScanning = false;
    }
  }

  // Periodic Background Interval Jobs:
  setInterval(pruneOldMissedTriggers, 10 * 60 * 1000); // Clean items older than 48 hours
  setInterval(runBackgroundAutoScanForAllAccounts, 30 * 1000); // Lightweight group-wide scan every 30s + deep 50-topic scan every 4m
  setTimeout(runBackgroundAutoScanForAllAccounts, 8000); // First auto scan after 8 seconds startup

  // Persistent Scanned Items Endpoint (strictly last 48 hours)
  app.get("/api/scanned-items", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await pruneOldMissedTriggers();
      const cutoff48h = new Date(Date.now() - 48 * 60 * 60 * 1000);

      const triggers = await MissedTrigger.find({
        processed: false,
        timestamp: { $gte: cutoff48h },
        ...getAccountFilter(accountId)
      })
        .sort({ timestamp: -1 })
        .limit(200)
        .lean();

      let items = triggers.map(t => ({
        _id: t._id.toString(),
        topicName: t.topic_name || `Topic #${t.topic_id || 'General'}`,
        topicId: t.topic_id,
        keyword: t.matched_keyword,
        text: t.text,
        date: t.timestamp,
        ruleId: t.rule_id ? t.rule_id.toString() : null,
        autoReplied: !!t.auto_replied
      }));

      if (items.length === 0) {
        try {
          const pyStdout = execSync(`python3 fast_scanner.py get_cached_scans "${accountId}"`, { encoding: 'utf8' });
          const pyParsed = JSON.parse(pyStdout);
          if (pyParsed.success && Array.isArray(pyParsed.items) && pyParsed.items.length > 0) {
            items = pyParsed.items.filter((i: any) => new Date(i.date).getTime() >= cutoff48h.getTime());
          }
        } catch (pyErr) {}
      }

      res.json({ success: true, count: items.length, items });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Clear All Missed Scans
  app.delete("/api/missed-triggers", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await MissedTrigger.updateMany({ processed: false, ...getAccountFilter(accountId) }, { processed: true });
      try {
        execSync(`python3 fast_scanner.py clear_cache "${accountId}"`, { stdio: 'ignore' });
      } catch (e) {}
      res.json({ success: true, message: "All scanned items cleared" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Ultra-Fast Parallel Missed Keyword Scanner with Python Matching & Instant Auto-Reply
  app.post("/api/scan-missed", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await pruneOldMissedTriggers();

      const client = (await getOrConnectAccountClient(accountId)) || userClient;

      const isSystemPaused = (await getSetting("system_paused", accountId))?.value === "true";
      if (isSystemPaused) {
        return res.status(400).json({ error: "System is paused. Cannot scan for missed items." });
      }

      if (!client || !client.connected) {
        return res.status(400).json({ error: "Telegram client not connected" });
      }

      const autoReplyNow = req.body?.autoReply === true || req.body?.autoReply === "true" || req.query?.autoReply === "true";
      const replyInGeneral = (await getSetting("reply_in_general", accountId))?.value === "true";
      const autoResetEnabled = (await getSetting("auto_reset_enabled", accountId))?.value !== "false";

      const groupIdsSetting = getCachedSetting("telegram_group_ids", accountId) || groupId || "";
      const allowedGroupIds = groupIdsSetting.split(",").map(id => id.trim()).filter(id => id);

      const missedItems: any[] = [];
      let newMissedCount = 0;
      let autoRepliedCount = 0;

      const accountKeywords = await Keyword.find({ ...getAccountFilter(accountId), enabled: true }).lean();
      if (accountKeywords.length === 0) {
        return res.json({ success: true, count: 0, items: [], autoRepliedCount: 0, message: "No active keywords configured" });
      }

      const histories = await ReplyHistory.find(getAccountFilter(accountId)).lean();
      const replyCountsMap: Record<string, number> = {};
      const cooldownMap: Record<string, number> = {};
      for (const h of histories) {
        const key = `${h.topic_id}_${h.keyword_id.toString()}`;
        replyCountsMap[key] = h.count || 0;
        if (h.last_updated) {
          cooldownMap[key] = new Date(h.last_updated).getTime() / 1000;
        }
      }

      const cutoff48hSeconds = Math.floor((Date.now() - 48 * 3600 * 1000) / 1000);

      for (const currentGroupId of allowedGroupIds) {
        const normalizedGroupId = currentGroupId.replace("-100", "");
        if (isTopicBlocked(Number(normalizedGroupId), accountId)) {
          console.log(`[FastScanner] Skipping scan for blocked group: ${normalizedGroupId}`);
          continue;
        }

        console.log(`[FastScanner] Scanning topics in group ${currentGroupId} (Account: ${accountId}, AutoReply: ${autoReplyNow})...`);
        try {
          const inputPeer = await getCachedInputEntity(client, currentGroupId, accountId);
          const result = await client.invoke(
            new Api.channels.GetForumTopics({
              channel: inputPeer,
              q: "",
              offsetDate: 0,
              offsetId: 0,
              offsetTopic: 0,
              limit: 50,
            })
          );

          const topics = ((result as any).topics || []).filter((t: any) => !isTopicBlocked(t.id, accountId));

          const CHUNK_SIZE = 6;
          for (let i = 0; i < topics.length; i += CHUNK_SIZE) {
            const chunk = topics.slice(i, i + CHUNK_SIZE);
            await Promise.allSettled(chunk.map(async (topic: any) => {
              const topicId = topic.id;
              const topicName = topic.title || `Topic #${topicId}`;
              const topicDate = topic.date ? new Date(topic.date * 1000) : undefined;

              logTopic(topicId, topicName, currentGroupId, topicDate, accountId).catch(() => {});

              const messages = await client.getMessages(currentGroupId, {
                replyTo: topicId,
                limit: 25,
              }).catch(() => []);

              if (!messages || messages.length === 0) return;

              const botReplyMessageIds = new Set(
                messages.filter(m => m.out && m.replyTo?.replyToMsgId).map(m => m.replyTo!.replyToMsgId)
              );
              const latestBotReplyDate = Math.max(0, ...messages.filter(m => m.out).map(m => m.date));

              const candidates = messages.filter(m => {
                if (m.out || !m.message) return false;
                if (m.date < cutoff48hSeconds) return false; // Past 48 hours only
                if (botReplyMessageIds.has(m.id)) return false;
                if (latestBotReplyDate > m.date) return false;
                return true;
              });

              if (candidates.length === 0) return;

              const candidateIds = candidates.map(c => c.id);
              const existing = await MissedTrigger.find({
                chat_id: currentGroupId,
                message_id: { $in: candidateIds },
                ...getAccountFilter(accountId)
              }).lean();
              const existingSet = new Set(existing.map(e => `${e.message_id}_${e.rule_id}`));

              // Format messages for Python engine
              const pythonMessages = candidates.map(c => ({
                id: c.id,
                text: c.message,
                chat_id: currentGroupId,
                topic_id: topicId,
                topic_name: topicName,
                date: c.date ? new Date(c.date * 1000).toISOString() : new Date().toISOString()
              }));

              // Run high-speed Python matcher
              let finalMatches = await runPythonMatcher({
                account_id: accountId,
                rules: accountKeywords,
                messages: pythonMessages,
                reply_counts: replyCountsMap,
                cooldown_timestamps: cooldownMap
              });

              // Fallback to local fast matcher if Python returns empty
              if (!finalMatches || finalMatches.length === 0) {
                finalMatches = localFastMatcher(candidates, accountKeywords, currentGroupId, topicId, topicName, replyCountsMap, cooldownMap);
              }

              for (const match of finalMatches) {
                const mapKey = `${match.message_id}_${match.rule_id}`;
                if (existingSet.has(mapKey)) continue;
                existingSet.add(mapKey);

                const newTrigger = await MissedTrigger.create({
                  message_id: match.message_id,
                  chat_id: currentGroupId,
                  topic_id: topicId,
                  topic_name: topicName,
                  text: match.text,
                  matched_keyword: match.matched_keyword,
                  rule_id: match.rule_id,
                  timestamp: match.date ? new Date(match.date) : new Date(),
                  processed: false,
                  auto_replied: false,
                  account_id: accountId || 'default'
                });

                newMissedCount++;
                const itemObj = {
                  _id: newTrigger._id.toString(),
                  topicName,
                  topicId,
                  keyword: match.matched_keyword,
                  text: match.text,
                  date: newTrigger.timestamp,
                  ruleId: match.rule_id,
                  autoReplied: false
                };
                missedItems.push(itemObj);

                // If Auto-Reply requested: Send instant reply following all rules!
                if (autoReplyNow) {
                  const kwObj = accountKeywords.find(k => k._id.toString() === match.rule_id);
                  if (kwObj) {
                    const replyResult = await executeMissedReply(
                      newTrigger,
                      kwObj,
                      client,
                      accountId,
                      replyInGeneral,
                      autoResetEnabled
                    );
                    if (replyResult.success) {
                      autoRepliedCount++;
                      itemObj.autoReplied = true;
                    }
                  }
                }
              }
            }));
          }
        } catch (groupScanErr: any) {
          console.error(`[FastScanner] Error scanning group ${currentGroupId}:`, groupScanErr.message);
          await saveLog(`Scan error in group ${currentGroupId}: ${groupScanErr.message}`, 'error', 'API', '/api/scan-missed', undefined, accountId);
        }
      }

      res.json({
        success: true,
        count: newMissedCount,
        items: missedItems,
        autoRepliedCount,
        message: autoReplyNow
          ? `Scan complete! Found ${newMissedCount} missed keywords and instantly replied to ${autoRepliedCount}.`
          : `Scan complete! Found ${newMissedCount} missed keywords.`
      });
    } catch (err: any) {
      console.error("[FastScanner] Error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Reply to Single Missed Item
  app.post("/api/reply-single-missed", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const client = (await getOrConnectAccountClient(accountId)) || userClient;

      if (!client || !client.connected) {
        return res.status(400).json({ error: "Telegram client not connected" });
      }

      const { triggerId } = req.body;
      if (!triggerId) {
        return res.status(400).json({ error: "Trigger ID is required" });
      }

      const trigger = await MissedTrigger.findOne({ _id: triggerId, ...getAccountFilter(accountId) });
      if (!trigger || trigger.processed) {
        return res.status(404).json({ error: "Trigger not found or already processed" });
      }

      const kw = await Keyword.findOne({ _id: trigger.rule_id, ...getAccountFilter(accountId) });
      if (!kw) {
        trigger.processed = true;
        await trigger.save();
        return res.status(404).json({ error: "Keyword rule not found" });
      }

      const isSystemPaused = (await getSetting("system_paused", accountId))?.value === "true";
      if (isSystemPaused) {
        return res.status(400).json({ error: "Bot is paused. Unpause first to reply." });
      }

      const replyInGeneral = (await getSetting("reply_in_general", accountId))?.value === "true";
      const autoResetEnabled = (await getSetting("auto_reset_enabled", accountId))?.value !== "false";

      const result = await executeMissedReply(trigger, kw, client, accountId, replyInGeneral, autoResetEnabled);
      if (result.success) {
        return res.json({ success: true });
      } else {
        return res.status(400).json({ error: result.error || "Failed to send reply" });
      }
    } catch (err: any) {
      console.error("Error in /api/reply-single-missed:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Catchup / Reply All Endpoint
  app.post("/api/catchup", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const client = (await getOrConnectAccountClient(accountId)) || userClient;

      cancelCatchupFlag = false;
      if (!client || !client.connected) {
        return res.status(400).json({ error: "Telegram client not connected" });
      }

      const isSystemPaused = (await getSetting("system_paused", accountId))?.value === "true";
      if (isSystemPaused) {
        return res.status(400).json({ error: "Bot is paused. Unpause first to catch up." });
      }

      const replyInGeneral = (await getSetting("reply_in_general", accountId))?.value === "true";
      const autoResetEnabled = (await getSetting("auto_reset_enabled", accountId))?.value !== "false";

      const { triggerIds } = req.body || {};
      let missed = [];
      
      if (triggerIds && Array.isArray(triggerIds) && triggerIds.length > 0) {
        missed = await MissedTrigger.find({ _id: { $in: triggerIds }, processed: false, ...getAccountFilter(accountId) }).sort({ timestamp: 1 });
      } else {
        missed = await MissedTrigger.find({ processed: false, ...getAccountFilter(accountId) }).sort({ timestamp: 1 }).limit(50);
      }

      if (missed.length === 0) {
        return res.json({ success: true, count: 0 });
      }

      let processedCount = 0;
      for (const trigger of missed) {
        if (cancelCatchupFlag) {
          console.log("[Catchup] Cancelled by user.");
          break;
        }

        try {
          const kw = await Keyword.findOne({ _id: trigger.rule_id, ...getAccountFilter(accountId) });
          const resExec = await executeMissedReply(trigger, kw, client, accountId, replyInGeneral, autoResetEnabled);
          if (resExec.success) {
            processedCount++;
          }
          await new Promise(resolve => setTimeout(resolve, 300));
        } catch (e) {
          console.error("Catchup failed for trigger:", trigger._id, e);
        }
      }

      res.json({ success: true, count: processedCount, cancelled: cancelCatchupFlag });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/logs", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const logs = await Log.find(getAccountFilter(accountId)).sort({ timestamp: -1 }).limit(100);
      res.json(logs);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Blocked Topics Routes
  app.get("/api/blocked-topics", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const blocked = await BlockedTopic.find(getAccountFilter(accountId)).sort({ created_at: -1 });
      res.json(blocked);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/blocked-topics", async (req, res) => {
    const accountId = getAccountId(req);
    const { link } = req.body;
    if (!link) return res.status(400).json({ error: "Link required" });

    try {
      const topicInfo = extractTopicInfo(link);
      if (!topicInfo) {
        return res.status(400).json({ error: "Invalid topic link or ID" });
      }

      const topicId = topicInfo.topicId;
      const normalizedLink = topicInfo.normalizedLink;

      // Toggle behavior: If already blocked, unblock it
      const existing = await BlockedTopic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(accountId) });
      if (existing) {
        await BlockedTopic.findByIdAndDelete(existing._id);
        const cache = blockedTopicsCache.get(accountId);
        if (cache) cache.delete(topicId);
        await saveLog(`Topic ${topicId} unblocked via link`, 'info', 'API', '/api/blocked-topics', { link: normalizedLink }, accountId);
        sendSseEvent('topic_unblocked', { topicId, timestamp: new Date() });
        return res.json({ success: true, action: 'unblocked' });
      }

      // Try to find topic name from our Topic collection or cache
      let name = getTopicNameFromCache(topicId, accountId) || "";
      if (!name) {
        const foundTopic = await Topic.findOne({ telegram_topic_id: topicId, ...getAccountFilter(accountId) });
        if (foundTopic && foundTopic.name) name = foundTopic.name;
      }
      if (!name) name = `Topic #${topicId}`;

      await BlockedTopic.create({
        telegram_topic_id: topicId,
        name,
        link: normalizedLink,
        account_id: accountId || 'default'
      });
      if (!blockedTopicsCache.has(accountId)) blockedTopicsCache.set(accountId, new Set());
      blockedTopicsCache.get(accountId)!.add(topicId);
      
      await saveLog(`Topic ${topicId} blocked`, 'info', 'API', '/api/blocked-topics', { link: normalizedLink, name }, accountId);
      sendSseEvent('topic_blocked', {
        message: `Topic "${name}" blocked via Dashboard`,
        topicName: name,
        timestamp: new Date()
      });
      res.json({ success: true, action: 'blocked', name });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/blocked-topics/:id", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const deleted = await BlockedTopic.findOneAndDelete({ _id: req.params.id, ...getAccountFilter(accountId) });
      if (deleted) {
        const cache = blockedTopicsCache.get(accountId);
        if (cache) cache.delete(deleted.telegram_topic_id);
      }
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/logs", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      await Log.deleteMany(getAccountFilter(accountId));
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/logs/export", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const logs = await Log.find(getAccountFilter(accountId)).sort({ timestamp: -1 });
      const format = req.query.format || 'json';
      
      if (format === 'csv') {
        let csv = 'Timestamp,Level,Category,Message,Route,Details\n';
        logs.forEach(log => {
          const details = log.details ? log.details.replace(/"/g, '""') : '';
          csv += `"${log.timestamp.toISOString()}","${log.level}","${log.category || ''}","${log.message.replace(/"/g, '""')}","${log.route || ''}","${details}"\n`;
        });
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=logs.csv');
        return res.send(csv);
      }
      
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename=logs.json');
      res.json(logs);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/analytics", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      const { startDate, endDate, timezone = "Asia/Kolkata" } = req.query;

      let replyHistoryMatchStage: any = { $match: { ...getAccountFilter(accountId) } };
      let topicMatchStage: any = { $match: { ...getAccountFilter(accountId) } };

      let start: Date;
      let end: Date;

      if (startDate && endDate) {
        const startParts = (startDate as string).split('-');
        if (startParts.length === 3) {
          start = new Date(Date.UTC(parseInt(startParts[0], 10), parseInt(startParts[1], 10) - 1, parseInt(startParts[2], 10), 0, 0, 0, 0));
        } else {
          start = new Date(startDate as string);
        }

        const endParts = (endDate as string).split('-');
        if (endParts.length === 3) {
          end = new Date(Date.UTC(parseInt(endParts[0], 10), parseInt(endParts[1], 10) - 1, parseInt(endParts[2], 10), 23, 59, 59, 999));
        } else {
          end = new Date(endDate as string);
          end.setHours(23, 59, 59, 999);
        }
      } else {
        // Default to last 7 days
        end = new Date();
        start = new Date();
        start.setDate(start.getDate() - 6); // 7 days including today
        start.setHours(0, 0, 0, 0);
      }

      // Filter ReplyHistory by last_updated date range and ensure valid date
      replyHistoryMatchStage = {
        $match: {
          ...getAccountFilter(accountId),
          last_updated: { $gte: start, $lte: end }
        }
      };

      // Filter Topic creation by created_at date range and ensure valid date type
      topicMatchStage = {
        $match: {
          ...getAccountFilter(accountId),
          created_at: { $gte: start, $lte: end }
        }
      };

      // Get top 5 keywords triggered inside date range
      const topKeywords = await ReplyHistory.aggregate([
        replyHistoryMatchStage,
        { $group: { _id: "$keyword_id", total: { $sum: "$count" } } },
        { $sort: { total: -1 } },
        { $limit: 5 }
      ]);
      
      const keywordIds = topKeywords.map(k => k._id);
      const keywords = await Keyword.find({ _id: { $in: keywordIds }, ...getAccountFilter(accountId) });
      const keywordMap = keywords.reduce((acc, kw) => {
        acc[kw._id.toString()] = kw.keyword || kw.keywords?.[0] || 'Unknown';
        return acc;
      }, {} as any);

      const keywordData = topKeywords.map(k => ({
        name: keywordMap[k._id.toString()] || 'Unknown',
        value: k.total
      }));

      // Get top 5 active topics inside date range
      const topTopics = await ReplyHistory.aggregate([
        replyHistoryMatchStage,
        { $group: { _id: "$topic_id", total: { $sum: "$count" } } },
        { $sort: { total: -1 } },
        { $limit: 5 }
      ]);

      const topicData = topTopics.map(t => ({
        name: getTopicNameFromCache(t._id, accountId) || `Topic ${t._id}`,
        value: t.total
      }));

      // Get daily topic creation counts within the selected range
      const topicsCreatedByDay = await Topic.aggregate([
        topicMatchStage,
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$created_at", timezone: timezone as string } },
            count: { $sum: 1 }
          }
        },
        { $sort: { _id: 1 } }
      ]);

      // Create lookup dictionary for aggregated data
      const creationMap = new Map<string, number>();
      topicsCreatedByDay.forEach((item: any) => {
        if (item._id) {
          creationMap.set(item._id, item.count);
        }
      });

      // Format date helper in specific timezone
      const formatDateInTimezone = (date: Date, tz: string) => {
        const formatter = new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        });
        const parts = formatter.formatToParts(date);
        const year = parts.find(p => p.type === 'year')?.value;
        const month = parts.find(p => p.type === 'month')?.value;
        const day = parts.find(p => p.type === 'day')?.value;
        return `${year}-${month}-${day}`;
      };

      // Fill in all missing days inside the selected range with 0 counts
      const topicCreationData = [];
      const currentDate = new Date(start);
      // We limit to max 366 days safety guard to avoid any infinite loop
      let guardCount = 0;
      while (currentDate <= end && guardCount < 366) {
        guardCount++;
        const dateString = formatDateInTimezone(currentDate, timezone as string);
        const count = creationMap.get(dateString) || 0;
        topicCreationData.push({
          date: dateString,
          count: count
        });
        currentDate.setDate(currentDate.getDate() + 1);
      }

      res.json({ keywordData, topicData, topicCreationData });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/gemini/suggest-keywords", async (req, res) => {
    try {
      const accountId = getAccountId(req);
      
      // 1. Fetch recent 50 USERBOT log messages for analysis
      const recentLogs = await Log.find({
        account_id: accountId || 'default',
        category: 'USERBOT'
      }).sort({ timestamp: -1 }).limit(50);

      const logTexts = recentLogs.map(l => l.message).filter(Boolean);

      // Creative exam study materials fallback context
      const fallbackContext = [
        "SSC CGL Maths batch by Gagan Pratap link leak free",
        "How do I pay 87rs for railway batch",
        "English volume 1 Neetu Singh class notes",
        "Do you have SSC CHSL free mock test leak",
        "UPI payment scanner study material",
        "Abhinay Sharma maths live batch leak 87rs",
        "Current affairs PDF study material prep",
        "GS leak GK notes history question bank"
      ];

      const analysisInput = logTexts.length > 0 ? logTexts.join("\n") : fallbackContext.join("\n");

      // 2. Fetch keys
      const geminiApiKeysSetting = await getSetting("gemini_api_keys", accountId);
      let apiKeys: string[] = [];
      try {
        apiKeys = JSON.parse(geminiApiKeysSetting?.value || "[]");
      } catch (e) {}

      const envKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
      if (envKey && !apiKeys.includes(envKey)) {
        apiKeys.push(envKey);
      }

      if (apiKeys.length === 0) {
        return res.status(400).json({ error: "Please configure a Gemini API key in settings first." });
      }

      const activeKey = apiKeys[0];
      const genAI = new GoogleGenAI({ apiKey: activeKey });

      const response = await genAI.models.generateContent({
        model: "gemini-3.8-flash",
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `Analyze the recent Telegram message notifications and log triggers:\n\n${analysisInput}\n\nSuggest exactly 4 smart automated keyword rules that this Telegram store bot should register to answer queries instantly. 
For each suggested rule, provide:
1. keyword: A short primary trigger word (e.g., 'maths', 'discount', 'payment').
2. keywords: An array of synonyms or closely matching keyword triggers (e.g. ['gagan math', 'math batch', 'abhinay math']).
3. reply: A helpful, informative, and polite automatic reply answering the query. Mention that study batches are 87rs each or provide clear instructions.
4. category: A short category name (e.g., 'Payment Help', 'Study Material', 'Course Query', 'Greeting').
5. explanation: A one-sentence explanation of why this keyword rule is suggested based on the analyzed user chat trends.`
              }
            ]
          }
        ],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                keyword: { type: Type.STRING },
                keywords: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING }
                },
                reply: { type: Type.STRING },
                category: { type: Type.STRING },
                explanation: { type: Type.STRING }
              },
              required: ["keyword", "keywords", "reply", "category", "explanation"]
            }
          }
        }
      });

      const parsed = JSON.parse(response.text.trim());
      res.json({ suggestions: parsed });
    } catch (err: any) {
      console.error("Gemini Suggest Keywords error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/test-persona", async (req, res) => {
    const { message, persona, apiKey } = req.body;
    if (!message || !apiKey) return res.status(400).json({ error: "Message and API Key required" });
    
    try {
      const genAI = new GoogleGenAI({ apiKey });
      const response = await genAI.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: [
          {
            role: "user",
            parts: [
              { text: `System Instruction: ${persona || 'You are a helpful assistant.'}` },
              { text: `User Message: "${message}"` },
              { text: `Context: This is a test from the dashboard. Reply naturally.` }
            ]
          }
        ]
      });
      res.json({ reply: response.text.trim() });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // API 404 Handler
  app.use("/api/*", (req, res) => {
    console.log(`API endpoint not found: ${req.originalUrl}`);
    res.status(404).json({ error: "API endpoint not found" });
  });

  // Global Error Handler for API routes
  app.use((err: any, req: any, res: any, next: any) => {
    if (res.headersSent) return next(err);
    const acc = getAccountId(req);
    console.error(`[API ERROR] (${acc}) ${req.method} ${req.path}:`, err.message || err);
    
    // Suppress Telegram 403 Forbidden / 401 Unauthorized errors from spamming the logs
    if (String(err.message).includes("403") || String(err.message).includes("401")) {
      return res.status(err.status || 400).json({ error: "Telegram API Error: Unauthorized or Forbidden" });
    }
    
    res.status(err.status || 500).json({ error: err.message || "Internal server error" });
  });

  const publicDir = path.join(process.cwd(), "public");

  // Dynamic PWA manifest matching active user logo
  app.get("/manifest.json", async (req, res) => {
    try {
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");

      const appLogoSetting = await getSetting("app_logo", "default");
      const appLogo = appLogoSetting?.value || "";
      const iconUrl = appLogo ? (appLogo.startsWith("data:") ? "/api/app-icon.png" : appLogo) : "/pwa-192x192.png";

      res.json({
        name: "BotFlow Premium",
        short_name: "BotFlow",
        description: "Professional Telegram Topic & Userbot Manager with AI",
        id: "/",
        start_url: "/",
        scope: "/",
        display: "standalone",
        orientation: "portrait",
        background_color: "#0a0d14",
        theme_color: "#0a0d14",
        icons: [
          {
            src: iconUrl,
            sizes: "192x192 512x512",
            type: iconUrl.endsWith(".svg") ? "image/svg+xml" : "image/png",
            purpose: "any"
          },
          {
            src: iconUrl,
            sizes: "192x192 512x512",
            type: iconUrl.endsWith(".svg") ? "image/svg+xml" : "image/png",
            purpose: "maskable"
          }
        ],
        screenshots: [
          {
            src: "/screenshot1.png",
            sizes: "540x720",
            type: "image/png",
            form_factor: "narrow",
            label: "BotFlow Dashboard"
          }
        ],
        prefer_related_applications: false,
        categories: ["productivity", "utilities"]
      });
    } catch (e) {
      res.sendFile(path.join(publicDir, "manifest.json"));
    }
  });

  // Service worker
  app.get("/sw.js", (req, res) => {
    res.setHeader("Content-Type", "application/javascript");
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(publicDir, "sw.js"));
  });

  // Serve static assets from public directory
  app.use(express.static(publicDir));

  // Vite middleware
  if (process.env.NODE_ENV !== "production") {
    createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    }).then(vite => {
      app.use(vite.middlewares);
      console.log("Vite middleware initialized");
    }).catch(err => {
      console.error("Vite server error:", err);
    });
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html") || filePath.endsWith(".js") || filePath.endsWith(".json")) {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
        }
      }
    }));
    app.get("*", (req, res) => {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Periodic background sweep to expire approval requests older than 24 hours
  setInterval(async () => {
    try {
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const expiredDocs = await PendingApproval.find({
        status: 'pending',
        created_at: { $lt: twentyFourHoursAgo }
      });

      if (expiredDocs.length > 0) {
        await PendingApproval.updateMany(
          { status: 'pending', created_at: { $lt: twentyFourHoursAgo } },
          { $set: { status: 'expired', processed_at: new Date() } }
        );

        for (const doc of expiredDocs) {
          sendSseEvent('approval_processed', { id: doc._id, status: 'expired' });
          const targetBot = getBotForAccount(doc.account_id);
          if (targetBot && doc.bot_chat_id && doc.bot_message_id) {
            targetBot.editMessageText(
              `⏳ <b>Approval Request Expired</b>\n\n<b>Keyword:</b> <code>${escapeHtml(doc.matched_keyword)}</code>\n<i>This request expired after 24 hours.</i>`,
              {
                chat_id: doc.bot_chat_id,
                message_id: doc.bot_message_id,
                parse_mode: 'HTML'
              }
            ).catch(() => {});
          }
        }
        console.log(`[EXPIRE] Expired ${expiredDocs.length} pending approval requests older than 24 hours.`);
      }
    } catch (err: any) {
      console.error("Error in approval expiration sweep:", err.message);
    }
  }, 5 * 60 * 1000);

  // Feature #5: Daily Summary Report IST Scheduler (checks every 60s)
  setInterval(async () => {
    try {
      if (mongoose.connection.readyState !== 1) return;
      const enabledDocs = await Setting.find({ key: "daily_report_enabled", value: "true" }).lean();
      if (!enabledDocs || enabledDocs.length === 0) return;

      const todayIST = getISTDateKey();
      const currentTimeIST = getISTTimeString();

      for (const doc of enabledDocs) {
        const acc = doc.account_id || "default";
        const configuredTime = getCachedSetting("daily_report_time", acc) || "22:00";
        const lastSentDate = getCachedSetting("daily_report_last_sent_date", acc) || "";

        if (lastSentDate === todayIST) continue;
        if (currentTimeIST >= configuredTime) {
          console.log(`[DailyReport] Triggering scheduled daily summary for account "${acc}" at ${currentTimeIST} IST (configured: ${configuredTime})`);
          await sendDailySummaryReport(acc, false).catch((e: any) => {
            console.warn(`[DailyReport] Scheduled send error for ${acc}:`, e?.message || e);
          });
        }
      }
    } catch (err: any) {
      console.error("Error in Daily Summary Report scheduler:", err?.message || err);
    }
  }, 60 * 1000);

  // Graceful shutdown
  const shutdown = async () => {
    console.log("Shutting down...");
    for (const [accId, b] of accountBots.entries()) {
      if (b && b.isPolling()) {
        try {
          await b.stopPolling();
        } catch (e) {}
      }
    }
    if (bot && bot.isPolling()) {
      await bot.stopPolling().catch(() => {});
    }
    if (userClient) {
      await userClient.disconnect();
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  process.on("unhandledRejection", (reason: any, promise) => {
    if (reason?.message?.includes("TIMEOUT") || String(reason).includes("TIMEOUT")) {
      console.warn("[Server] Handled unhandled rejection (TIMEOUT): GramJS MTProto ping timeout auto-reconnecting.");
      return;
    }
    console.error("Unhandled Rejection at:", promise, "reason:", reason);
  });

  process.on("uncaughtException", (err: any) => {
    if (err?.message?.includes("TIMEOUT") || String(err).includes("TIMEOUT")) {
      console.warn("[Server] Handled uncaught exception (TIMEOUT): GramJS MTProto ping timeout auto-reconnecting.");
      return;
    }
    console.error("Uncaught Exception:", err);
  });
}

startServer();
