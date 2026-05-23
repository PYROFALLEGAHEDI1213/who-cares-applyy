import "dotenv/config";
import express from "express";
import session from "express-session";
import axios from "axios";
import { readFile } from "node:fs/promises";
import mongoose from "mongoose";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoMemoryServer } from "mongodb-memory-server";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  ModalBuilder,
  Partials,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";

const app = express();
app.set("trust proxy", 1);

// Security headers
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "https://cdn.discordapp.com", "data:"],
      connectSrc: ["'self'", "https://discord.com"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// Rate limiting
const generalLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please slow down." },
});
app.use(generalLimiter);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4000);
const BASE_URL = process.env.APP_URL || `https://publish-pool-loved-spouse.trycloudflare.com`;
const REAPPLY_DAYS = Number(process.env.REAPPLY_COOLDOWN_DAYS || 7);
const EDIT_WINDOW_MS = 4 * 60 * 60 * 1000;
const isProd = process.env.NODE_ENV === "production";

if (!process.env.MONGODB_URI || !process.env.DISCORD_BOT_TOKEN || !process.env.DISCORD_CLIENT_ID || !process.env.DISCORD_CLIENT_SECRET || !process.env.DISCORD_GUILD_ID) {
  throw new Error("Missing required env vars.");
}

// Prevent "buffering timed out" crashes when MongoDB is down.
mongoose.set("bufferCommands", false);
mongoose.set("strictQuery", true);

let dbReady = false;
let memoryMongo = null;
let usingMemoryMongo = false;
async function connectDb() {
  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    dbReady = true;
    usingMemoryMongo = false;
    console.log("MongoDB connected");
  } catch (e) {
    dbReady = false;
    console.error("MongoDB connection failed.");
    try {
      if (!memoryMongo) {
        memoryMongo = await MongoMemoryServer.create();
      }
      const memUri = memoryMongo.getUri("who-cares-staff-apply");
      await mongoose.connect(memUri, { serverSelectionTimeoutMS: 8000 });
      dbReady = true;
      usingMemoryMongo = true;
      console.log("Using in-memory MongoDB fallback.");
      return;
    } catch {
      console.error("In-memory Mongo fallback failed. Retrying in 15s...");
      setTimeout(connectDb, 15000);
    }
  }
}
connectDb();

const appSchema = new mongoose.Schema(
  {
    discordId: { type: String, required: true, index: true },
    username: { type: String, required: true },
    answers: {
      minecraftUsername: String,
      irlName: String,
      age: Number,
      experience: String,
      whyChooseYou: String,
      extraNotes: String,
    },
    status: { type: String, enum: ["pending", "accepted", "denied"], default: "pending" },
    reason: String,
    interviewPhase: { type: String, enum: ["none", "cooldown", "active", "complete"], default: "none" },
    interviewCooldownEndsAt: Date,
    interviewQuestionsIndex: { type: Number, default: 0 },
    interviewAnswers: [{ question: String, answer: String }],
    reapplyAvailableAt: Date,
    submittedIp: { type: String, index: true },
    staffRepliedAt: Date,
    editCount: { type: Number, default: 0 },
    staffMessageId: String,
    ticketThreadId: String,
    ticketChannelId: String,
    ticketClosedAt: Date,
  },
  { timestamps: true },
);
const settingsSchema = new mongoose.Schema({
  _id: String,
  applicationsEnabled: Boolean,
  staffStatusMessageId: { type: String, default: null },
});
const logSchema = new mongoose.Schema({ action: String, actorId: String, discordId: String, applicationId: String, meta: mongoose.Schema.Types.Mixed }, { timestamps: true });
const Application = mongoose.model("Application", appSchema);
const Settings = mongoose.model("Settings", settingsSchema);
const AuditLog = mongoose.model("AuditLog", logSchema);

// Draft schema for auto-save
const draftSchema = new mongoose.Schema(
  {
    discordId: { type: String, required: true, index: true, unique: true },
    answers: {
      minecraftUsername: String,
      irlName: String,
      age: Number,
      experience: String,
      whyChooseYou: String,
      extraNotes: String,
    },
  },
  { timestamps: true },
);
const Draft = mongoose.model("Draft", draftSchema);

function clip(text, max = 1000) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.length) {
    return xff.split(",")[0].trim();
  }
  const raw = req.socket?.remoteAddress || req.ip || "";
  return raw === "::ffff:127.0.0.1" || raw === "::1" ? "127.0.0.1" : raw;
}

function canEditPendingApplication(doc) {
  if (!doc || doc.status !== "pending") return false;
  if (doc.staffRepliedAt) return false;
  return Date.now() - new Date(doc.createdAt).getTime() <= EDIT_WINDOW_MS;
}

function sanitizeApplicationForClient(doc) {
  const o = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  delete o.submittedIp;
  return o;
}

// --- Improved Embed Builder ---
function uiEmbed({ title, description, color = 0x5865f2, icon = "", footerText = "Who Cares • Staff System" }) {
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`${icon} ${title}`)
    .setDescription(description)
    .setFooter({ text: footerText })
    .setTimestamp();

  return embed;
}

// --- Improved Application Embed ---
function staffApplicationEmbed(doc) {
  const statusColor = doc.status === "accepted" ? 0x22c55e : doc.status === "denied" ? 0xef4444 : 0x5865f2;
  const statusText = doc.status === "accepted" ? "ACCEPTED" : doc.status === "denied" ? "DENIED" : "PENDING REVIEW";

  return new EmbedBuilder()
    .setColor(statusColor)
    .setTitle("📄 New Staff Application")
    .setDescription(
      `**Applicant:** <@${doc.discordId}>\n` +
      `**User ID:** \`${doc.discordId}\`\n` +
      `**Username:** \`${doc.username}\``,
    )
    .addFields(
      {
        name: "📋 General Info",
        value: `**Minecraft Username:** \`${clip(doc.answers.minecraftUsername, 30)}\`\n**Real Name:** \`${clip(doc.answers.irlName || "N/A", 20)}\`\n**Age:** \`${doc.answers.age}\``,
        inline: true
      },
      {
        name: "📅 Status",
        value: `\`\`\`diff\n${doc.status === "accepted" ? "+ ACCEPTED" : doc.status === "denied" ? "- DENIED" : "+ PENDING REVIEW"}\n\`\`\``,
        inline: true
      },
      { name: "🌍 Experience", value: clip(doc.answers.experience, 500) },
      { name: "❓ Why Choose You?", value: clip(doc.answers.whyChooseYou, 500) },
      { name: "📝 Extra Notes", value: clip(doc.answers.extraNotes) || "*No extra notes provided.*" },
    )
    .setFooter({ text: `Application ID: ${doc.id} • Received at` })
    .setTimestamp(doc.createdAt);
}

function slug(text) {
  return String(text || "applicant")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "applicant";
}

// --- Improved Ticket Creation ---
async function openStaffTicketChannel({ doc, actorId }) {
  if (!dbReady) return null;
  const guild = await bot.guilds.fetch(process.env.DISCORD_GUILD_ID);
  if (!guild) return null;

  const staffChannel = await bot.channels.fetch(process.env.DISCORD_STAFF_CHANNEL_ID);
  const parentCategoryId =
    process.env.DISCORD_TICKET_CATEGORY_ID ||
    (staffChannel && "parentId" in staffChannel ? staffChannel.parentId : null) ||
    null;

  const adminIds = (process.env.ADMIN_USER_IDS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const adminRoles = (process.env.ADMIN_ROLE_IDS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  const channelName = `ticket-${slug(doc.answers.minecraftUsername || doc.username)}`;
  const overwrites = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: bot.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
      ],
    },
  ];

  for (const rid of adminRoles) {
    overwrites.push({
      id: rid,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

  for (const uid of adminIds) {
    overwrites.push({
      id: uid,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

  overwrites.push({
    id: doc.discordId,
    deny: [PermissionFlagsBits.ViewChannel],
  });

  const channel = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    topic: `Staff ticket for application ${doc.id} | Applicant: ${doc.discordId}`,
    parent: parentCategoryId || undefined,
    permissionOverwrites: overwrites,
    reason: `Accepted staff application ${doc.id}`,
  });

  const applicant = await bot.users.fetch(doc.discordId).catch(() => null);
  if (applicant) {
    await applicant
      .send({
        embeds: [
          uiEmbed({
            title: "Welcome to the Staff Team!",
            icon: "🎉",
            description:
              "Congratulations! Your application has been **accepted**.\n\n" +
              "**How to talk with staff:** Reply in **this DM** (with this bot). Your messages are shown to the team in their private ticket channel.\n\n" +
              "**Staff reply here** — you will see their messages in this DM. You **cannot** see the ticket channel yourself.\n\n" +
              "**➜ Remember:** Do not DM human staff members. Use this bot only.",
            color: 0x38bdf8,
          }),
        ],
      })
      .catch(() => console.log("Failed to DM applicant acceptance welcome."));
  }

  await channel.send({
    embeds: [
      uiEmbed({
        title: "Ticket Created — staff channel",
        icon: "🎫",
        description:
          `**Accepted by:** <@${actorId}>\n` +
          `**Applicant:** <@${doc.discordId}> (messages **via bot DM** only — they cannot see this channel)\n` +
          `**Application ID:** \`${doc.id}\`\n\n` +
          `> **Staff:** Write here; messages are forwarded to the applicant’s DMs. Their replies to the bot appear below.\n` +
          `> Full application details are in the **log** channel only.`,
        color: 0x22c55e,
      }),
    ],
  });

  return channel.id;
}

app.use(express.json({ limit: "100kb" }));
app.use(
  session({
    secret: process.env.NEXTAUTH_SECRET || process.env.API_JWT_SECRET || "change-me",
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: isProd, sameSite: "lax", maxAge: 7 * 86400000 },
  }),
);

app.get("/staff-rules.html", (req, res) => {
  if (!req.session.user) {
    req.session.oauthReturnTo = "/staff-rules.html";
    return res.redirect("/auth/discord");
  }
  res.sendFile(path.join(__dirname, "public", "staff-rules.html"));
});

app.use(express.static("public"));
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.get("/application", async (_req, res, next) => {
  try {
    const html = await readFile(path.join(__dirname, "public", "apply.html"), "utf8");
    res.type("html").send(html);
  } catch (e) {
    next(e);
  }
});

async function getSettings() {
  let s = await Settings.findById("global");
  if (!s) s = await Settings.create({ _id: "global", applicationsEnabled: false });
  return s;
}

function requireLogin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Login required" });
  next();
}

function requireDb(_req, res, next) {
  if (!dbReady) return res.status(503).json({ error: "Database is reconnecting. Try again in a few seconds." });
  next();
}

app.get("/auth/discord", (_req, res) => {
  const url = new URL("https://discord.com/api/oauth2/authorize");
  url.searchParams.set("client_id", process.env.DISCORD_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "identify");
  url.searchParams.set("redirect_uri", `${BASE_URL}/auth/callback`);
  res.redirect(url.toString());
});

app.get("/auth/callback", async (req, res) => {
  try {
    const code = req.query.code;
    const tokenRes = await axios.post(
      "https://discord.com/api/oauth2/token",
      new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code: String(code || ""),
        redirect_uri: `${BASE_URL}/auth/callback`,
      }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
    );
    const me = await axios.get("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tokenRes.data.access_token}` },
    });
    req.session.user = {
      discordId: me.data.id,
      username: me.data.username,
      avatar: me.data.avatar ? `https://cdn.discordapp.com/avatars/${me.data.id}/${me.data.avatar}.png` : null,
    };
    const rawReturn = req.session.oauthReturnTo;
    const returnTo =
      typeof rawReturn === "string" && rawReturn.startsWith("/") && !rawReturn.startsWith("//") ? rawReturn : "/";
    delete req.session.oauthReturnTo;
    res.redirect(returnTo);
  } catch {
    res.status(400).send("Discord login failed.");
  }
});

app.post("/auth/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get("/auth/me", (req, res) => res.json({ user: req.session.user || null }));

// Health check endpoint
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    uptime: process.uptime(),
    dbConnected: dbReady,
    usingMemoryMongo,
    timestamp: new Date().toISOString(),
  });
});

app.get("/settings", async (_req, res) => {
  if (!dbReady) return res.json({ applicationsEnabled: false });
  const settings = await getSettings();
  res.json({ applicationsEnabled: !!settings.applicationsEnabled });
});

app.get("/status", requireDb, requireLogin, async (req, res) => {
  const latest = await Application.findOne({ discordId: req.session.user.discordId }).sort({ createdAt: -1 });
  if (!latest) {
    return res.json({ hasApplication: false, canApply: true, canEdit: false, editBlockedReason: null, editDeadline: null });
  }
  const blockedCooldown = latest.reapplyAvailableAt && latest.reapplyAvailableAt > new Date();
  const canApply = latest.status === "denied" && !blockedCooldown;
  const canEdit = canEditPendingApplication(latest);
  let editBlockedReason = null;
  if (latest.status === "pending" && !canEdit) {
    editBlockedReason = latest.staffRepliedAt ? "staff_replied" : "window_expired";
  }
  const editDeadline =
    latest.status === "pending" ? new Date(new Date(latest.createdAt).getTime() + EDIT_WINDOW_MS).toISOString() : null;
  res.json({
    hasApplication: true,
    canApply,
    canEdit,
    editBlockedReason,
    editDeadline,
    reapplyAvailableAt: latest.reapplyAvailableAt || null,
    application: sanitizeApplicationForClient(latest),
  });
});

app.post("/api/apply", requireDb, requireLogin, async (req, res) => {
  const settings = await getSettings();
  if (!settings.applicationsEnabled) return res.status(403).json({ error: "Applications are closed" });
  const { minecraftUsername, irlName, age, experience, whyChooseYou, extraNotes } = req.body || {};
  if (!minecraftUsername || !age || !experience || !whyChooseYou || !extraNotes) {
    return res.status(400).json({ error: "Please complete all fields." });
  }
  const ageNum = Number(age);
  if (!Number.isFinite(ageNum) || !Number.isInteger(ageNum) || ageNum < 14 || ageNum > 40) {
    return res.status(400).json({ error: "Age must be a whole number between 14 and 40." });
  }
  const discordId = req.session.user.discordId;
  const ip = getClientIp(req);
  const ipConflict = await Application.findOne({ submittedIp: ip, discordId: { $ne: discordId } });
  if (ipConflict) {
    return res.status(403).json({
      error: "An application was already submitted from this network location using a different account.",
    });
  }
  const latest = await Application.findOne({ discordId }).sort({ createdAt: -1 });
  if (latest && (latest.status === "pending" || latest.status === "accepted")) {
    return res.status(409).json({ error: "You already have an active application." });
  }
  if (latest?.reapplyAvailableAt && latest.reapplyAvailableAt > new Date()) {
    return res.status(429).json({ error: "Cooldown active", reapplyAvailableAt: latest.reapplyAvailableAt });
  }

  const created = await Application.create({
    discordId,
    username: req.session.user.username,
    submittedIp: ip,
    answers: { minecraftUsername, irlName, age: ageNum, experience, whyChooseYou, extraNotes },
    status: "pending",
  });
  await sendApplicationToStaff(created);
  await AuditLog.create({ action: "apply", discordId, applicationId: created.id });
  res.json({ ok: true, message: "Application sent successfully" });
});

app.patch("/api/application", requireDb, requireLogin, async (req, res) => {
  const settings = await getSettings();
  if (!settings.applicationsEnabled) return res.status(403).json({ error: "Applications are closed" });
  const { minecraftUsername, irlName, age, experience, whyChooseYou, extraNotes } = req.body || {};
  if (!minecraftUsername || !age || !experience || !whyChooseYou || !extraNotes) {
    return res.status(400).json({ error: "Please complete all fields." });
  }
  const ageNum = Number(age);
  if (!Number.isFinite(ageNum) || !Number.isInteger(ageNum) || ageNum < 14 || ageNum > 40) {
    return res.status(400).json({ error: "Age must be a whole number between 14 and 40." });
  }
  const discordId = req.session.user.discordId;
  const doc = await Application.findOne({ discordId }).sort({ createdAt: -1 });
  if (!doc || doc.status !== "pending") {
    return res.status(400).json({ error: "No pending application to update." });
  }
  if (!canEditPendingApplication(doc)) {
    return res.status(403).json({ error: "This application can no longer be edited." });
  }
  doc.answers = { minecraftUsername, irlName, age: ageNum, experience, whyChooseYou, extraNotes };
  doc.username = req.session.user.username;
  doc.editCount = Number(doc.editCount || 0) + 1;
  await doc.save();
  await refreshStaffApplicationMessage(doc);
  await AuditLog.create({ action: "application_edit", discordId, applicationId: doc.id });
  res.json({ ok: true, message: "Application updated successfully" });
});

// Draft endpoints for auto-save
app.get("/api/draft", requireDb, requireLogin, async (req, res) => {
  const draft = await Draft.findOne({ discordId: req.session.user.discordId }).lean();
  res.json({ draft: draft ? draft.answers : null });
});

app.post("/api/draft", requireDb, requireLogin, async (req, res) => {
  const { minecraftUsername, irlName, age, experience, whyChooseYou, extraNotes } = req.body || {};
  const discordId = req.session.user.discordId;
  await Draft.findOneAndUpdate(
    { discordId },
    {
      discordId,
      answers: { minecraftUsername, irlName, age: age ? Number(age) : undefined, experience, whyChooseYou, extraNotes },
    },
    { upsert: true, new: true },
  );
  res.json({ ok: true });
});

app.delete("/api/draft", requireDb, requireLogin, async (req, res) => {
  await Draft.deleteOne({ discordId: req.session.user.discordId });
  res.json({ ok: true });
});

const bot = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel, Partials.Message],
});

// --- Improved Staff Status Embeds (LONG VERSION) ---
function staffApplicationsStatusEmbeds(enabled) {
  if (enabled) {
    return [
      new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle("🎉 STAFF RECRUITMENT OPEN")
        .setDescription(
          "The **Who Cares Staff Team** is now **officially recruiting** new members.\n\n" +

          "We are looking for **active, responsible, and motivated individuals** who are ready to contribute to a positive and well-managed community.\n\n" +

          "**📋 Requirements**\n" +
          "Make sure you meet all conditions before applying:\n" +
          "• Minimum age of **13+**\n" +
          "• At least **2 weeks of activity** in the server\n" +
          "• Clean moderation history (no recent punishments)\n" +
          "• Ability to join voice channels when required\n\n" +

          "**🚀 Application Process**\n" +
          "Our recruitment is structured in multiple steps:\n" +
          "1. **Application Form** — Submit your application with detailed answers\n" +
          "2. **Staff Review** — Internal evaluation by senior staff\n" +
          "3. **Interview Phase** — Selected applicants will be invited to a private ticket interview\n" +
          "4. **Final Decision** — Results will be sent via Direct Message\n\n" +

          "**⚠️ Important Rules**\n" +
          "• Do NOT DM or ping staff about your application\n" +
          "• Any copied or low-effort application will be rejected\n" +
          "• Stay professional throughout the process\n\n" +

          "**📢 Apply Now**\n" +
          "Click below to submit your application and begin your journey."
        )
        .setURL(`${BASE_URL}`)
        .setFooter({ text: "Who Cares • Recruitment System • OPEN" })
        .setTimestamp(),
    ];
  }
  return [
    new EmbedBuilder()
      .setColor(0xED4245)
      .setTitle("🔒 STAFF APPLICATIONS CLOSED")
      .setDescription(
        "We appreciate your interest in joining the **Who Cares Staff Team**.\n\n" +

        "At this time, **applications are officially closed**. Our recruitment system is currently paused while we focus on maintaining quality and organization within the team.\n\n" +

        "**📊 Current Status**\n" +
        "• Our staff team is at full capacity\n" +
        "• Ongoing training for recently accepted members\n" +
        "• Internal improvements and system optimization in progress\n\n" +

        "**📈 How to Prepare for the Next Opening**\n" +
        "Even while applications are closed, you can still increase your chances:\n" +
        "• Stay active and contribute positively to the community\n" +
        "• Follow all server rules consistently\n" +
        "• Help others and show maturity in conversations\n" +
        "• Build a strong and clean reputation\n\n" +

        "**⚠️ Important Policy**\n" +
        "• Applications sent via Direct Messages are **not accepted**\n" +
        "• Asking, begging, or attempting to bribe staff will lead to **automatic denial**\n" +
        "• You must wait for applications to officially reopen\n\n" +

        "**📢 Stay Updated**\n" +
        "All announcements regarding recruitment will be posted in this channel.\n" +
        "Make sure to keep your notifications enabled so you don’t miss the next opportunity."
      )
      .setFooter({ text: "Who Cares • Recruitment System • Currently Paused" })
      .setTimestamp(),
  ];
}

function staffApplicationsStatusComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel("Visit Website")
        .setStyle(ButtonStyle.Link)
        .setURL(BASE_URL)
        .setEmoji("🌐"),
    ),
  ];
}

async function syncStaffApplicationsChannelMessage(applicationsEnabled) {
  const channelId =
    (process.env.DISCORD_STAFF_STATUS_CHANNEL_ID || "").trim() || process.env.DISCORD_STAFF_CHANNEL_ID;
  if (!channelId || !bot.isReady()) return;

  const channel = await bot.channels.fetch(channelId).catch(() => null);
  if (!channel?.isSendable()) return;

  const settings = await getSettings();
  let messageId = settings.staffStatusMessageId;

  const embeds = staffApplicationsStatusEmbeds(applicationsEnabled);
  const components = staffApplicationsStatusComponents();

  if (messageId) {
    try {
      const msg = await channel.messages.fetch(messageId);
      await msg.edit({ embeds, components });
      return;
    } catch {
      await Settings.findByIdAndUpdate("global", { $unset: { staffStatusMessageId: "" } });
      messageId = null;
    }
  }

  if (!applicationsEnabled) return;

  const sent = await channel.send({ embeds, components });
  await Settings.findByIdAndUpdate("global", { staffStatusMessageId: sent.id }, { upsert: true });
}

async function isAdmin(interaction) {
  if ((process.env.ADMIN_USER_IDS || "").split(",").map((x) => x.trim()).includes(interaction.user.id)) return true;
  const allowedRoles = (process.env.ADMIN_ROLE_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowedRoles.length || !interaction.member?.roles?.cache) return false;
  return allowedRoles.some((r) => interaction.member.roles.cache.has(r));
}

function relayTextFromMessage(message) {
  let t = message.content?.trim() || "";
  if (!t && message.embeds?.length) {
    const e = message.embeds[0];
    t = [e.title, e.description, e.footer?.text].filter(Boolean).join("\n") || "[embed]";
  }
  if (!t && message.attachments?.size) t = "*attachment*";
  return t || "*[no text]*";
}

function moderationButtons(id) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`acc:${id}`).setLabel("Accept").setStyle(ButtonStyle.Success).setEmoji("✅"),
      new ButtonBuilder().setCustomId(`deny:${id}`).setLabel("Deny").setStyle(ButtonStyle.Danger).setEmoji("❌"),
      new ButtonBuilder().setCustomId(`denyr:${id}`).setLabel("Deny + Reason").setStyle(ButtonStyle.Secondary).setEmoji("📝"),
    ),
  ];
}

async function sendApplicationToStaff(doc) {
  if (!dbReady) return;
  const logChannelId =
    (process.env.DISCORD_ADMIN_LOG_CHANNEL_ID || "").trim() || process.env.DISCORD_STAFF_CHANNEL_ID;
  const channel = await bot.channels.fetch(logChannelId);
  if (!channel?.isSendable()) return;
  const msg = await channel.send({ embeds: [staffApplicationEmbed(doc)], components: moderationButtons(doc.id) });
  doc.staffMessageId = msg.id;
  await doc.save();
}

async function refreshStaffApplicationMessage(doc) {
  if (!dbReady || !doc?.staffMessageId) return;
  const logChannelId =
    (process.env.DISCORD_ADMIN_LOG_CHANNEL_ID || "").trim() || process.env.DISCORD_STAFF_CHANNEL_ID;
  if (!logChannelId) return;
  try {
    const channel = await bot.channels.fetch(logChannelId);
    if (!channel?.isSendable()) return;
    const msg = await channel.messages.fetch(doc.staffMessageId);

    // Remove buttons if the application is no longer pending
    const components = doc.status === "pending" ? moderationButtons(doc.id) : [];

    await msg.edit({ embeds: [staffApplicationEmbed(doc)], components });
  } catch (e) {
    console.error("refreshStaffApplicationMessage:", e?.message || e);
  }
}

async function isStaffGuildMember(member) {
  if (!member?.user?.id && !member?.id) return false;
  const uid = member.user?.id || member.id;
  if ((process.env.ADMIN_USER_IDS || "").split(",").map((x) => x.trim()).includes(uid)) return true;
  const allowedRoles = (process.env.ADMIN_ROLE_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowedRoles.length || !member.roles?.cache) return false;
  return allowedRoles.some((r) => member.roles.cache.has(r));
}

async function markStaffReplyForPendingApplication(message) {
  try {
    if (!message.guild || message.author.bot) return;
    let member = message.member;
    if (!member) {
      member = await message.guild.members.fetch(message.author.id).catch(() => null);
    }
    if (!(await isStaffGuildMember(member))) return;

    const logChannelId = (process.env.DISCORD_ADMIN_LOG_CHANNEL_ID || "").trim() || process.env.DISCORD_STAFF_CHANNEL_ID;
    if (!logChannelId) return;

    let targetMessageId = null;
    if (typeof message.channel?.isThread === "function" && message.channel.isThread()) {
      const parentId = String(message.channel.parentId ?? "");
      if (parentId !== String(logChannelId)) return;
      const starter = await message.channel.fetchStarterMessage().catch(() => null);
      targetMessageId = starter?.id ?? null;
    } else if (message.reference?.messageId) {
      if (String(message.channel.id) !== String(logChannelId)) return;
      targetMessageId = message.reference.messageId;
    }

    if (!targetMessageId) return;

    const doc = await Application.findOne({ staffMessageId: targetMessageId, status: "pending" });
    if (!doc || doc.staffRepliedAt) return;

    doc.staffRepliedAt = new Date();
    await doc.save();
  } catch (e) {
    console.error("markStaffReplyForPendingApplication:", e?.message || e);
  }
}

bot.on(Events.ClientReady, async () => {
  const commands = [
    new SlashCommandBuilder().setName("staff").setDescription("Manage application system")
      .addSubcommand((s) => s.setName("on").setDescription("Open applications"))
      .addSubcommand((s) => s.setName("off").setDescription("Close applications")),
    new SlashCommandBuilder()
      .setName("ticket")
      .setDescription("Manage application tickets")
      .addSubcommand((s) =>
        s
          .setName("close")
          .setDescription("Close this ticket channel")
          .addStringOption((o) =>
            o.setName("reason").setDescription("Optional closing reason").setRequired(false),
          ),
      ),
  ].map((c) => c.toJSON());
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_BOT_TOKEN);
  await rest.put(Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID, process.env.DISCORD_GUILD_ID), { body: commands });
  console.log(`Bot ready as ${bot.user.tag}`);
});

bot.on(Events.InteractionCreate, async (i) => {
  try {
    if (i.isChatInputCommand() && i.commandName === "staff") {
      if (!(await isAdmin(i))) return i.reply({
        embeds: [uiEmbed({ title: "Access Denied", icon: "🔒", description: "You do not have permission to use this command.", color: 0xef4444 })],
        flags: 64
      });
      if (!dbReady) return i.reply({
        embeds: [uiEmbed({ title: "System Busy", icon: "⚠️", description: "Database is currently reconnecting. Please wait a moment.", color: 0xf59e0b })],
        flags: 64
      });
      const enabled = i.options.getSubcommand() === "on";
      await i.deferReply({ flags: 64 });
      await Settings.findByIdAndUpdate("global", { applicationsEnabled: enabled }, { upsert: true });
      await syncStaffApplicationsChannelMessage(enabled).catch((err) => console.error("Staff status channel message failed:", err));
      await AuditLog.create({ action: enabled ? "staff_on" : "staff_off", actorId: i.user.id });
      return i.editReply({
        embeds: [
          uiEmbed({
            title: enabled ? "Applications Opened" : "Applications Closed",
            icon: enabled ? "🔓" : "🔒",
            description: enabled
              ? "Staff applications are now **open** on the website."
              : "Staff applications are now **closed**.",
            color: enabled ? 0x22c55e : 0xef4444,
          }),
        ],
      });
    }

    if (i.isChatInputCommand() && i.commandName === "ticket") {
      if (!(await isAdmin(i))) {
        return i.reply({
          embeds: [
            uiEmbed({
              title: "Access Denied",
              icon: "🔒",
              description: "You do not have permission to manage tickets.",
              color: 0xef4444,
            }),
          ],
          flags: 64,
        });
      }
      if (!dbReady) {
        return i.reply({
          embeds: [
            uiEmbed({
              title: "System Busy",
              icon: "⚠️",
              description: "Database is currently reconnecting. Please wait a moment.",
              color: 0xf59e0b,
            }),
          ],
          flags: 64,
        });
      }

      const sub = i.options.getSubcommand();
      if (sub !== "close") return;

      const channelId = i.channelId;
      const reason = i.options.getString("reason")?.trim() || "No reason provided.";

      const doc = await Application.findOne({
        $or: [{ ticketChannelId: channelId }, { ticketThreadId: channelId }],
      }).sort({ createdAt: -1 });

      if (!doc) {
        return i.reply({
          embeds: [
            uiEmbed({
              title: "Invalid Channel",
              icon: "🚫",
              description:
                "This command can only be used inside a ticket channel generated by the application system.",
              color: 0x94a3b8,
            }),
          ],
          flags: 64,
        });
      }

      await i.reply({
        embeds: [
          uiEmbed({
            title: "Ticket Closing...",
            icon: "🔒",
            description:
              `Ticket for <@${doc.discordId}> will be closed in a few seconds.\n` +
              `**Reason:** ${clip(reason, 700)}`,
            color: 0xf97316,
          }),
        ],
      });

      doc.ticketClosedAt = new Date();
      await doc.save().catch(() => undefined);
      await AuditLog.create({
        action: "ticket_close",
        actorId: i.user.id,
        discordId: doc.discordId,
        applicationId: doc.id,
        meta: { channelId, reason: reason || null },
      });

      setTimeout(async () => {
        try {
          const ch = await bot.channels.fetch(channelId);
          if (ch && "delete" in ch) {
            await ch.delete(
              `Ticket closed by ${i.user.tag} (${i.user.id}): ${reason}`,
            );
          }
        } catch {
          /* ignore */
        }
      }, 3500);
      return;
    }

    if (i.isButton()) {
      if (!(await isAdmin(i))) return i.reply({
        embeds: [uiEmbed({ title: "Access Denied", icon: "🔒", description: "You cannot use review buttons.", color: 0xef4444 })],
        flags: 64
      });
      if (!dbReady) return i.reply({
        embeds: [uiEmbed({ title: "System Busy", icon: "⚠️", description: "Database is reconnecting. Try again shortly.", color: 0xf59e0b })],
        flags: 64
      });

      const [type, id] = i.customId.split(":");
      const doc = await Application.findById(id);

      if (!doc || doc.status !== "pending") return i.reply({
        embeds: [uiEmbed({ title: "Already Processed", icon: "🛑", description: "This application has already been reviewed.", color: 0x94a3b8 })],
        flags: 64
      });

      if (type === "denyr") {
        const modal = new ModalBuilder()
          .setCustomId(`denyrm:${id}`)
          .setTitle("Deny Reason")
          .setComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId("reason")
                .setLabel("Why was this application denied?")
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true)
                .setPlaceholder("Provide constructive feedback for the applicant...")
                .setMaxLength(1000)
            )
          );
        return i.showModal(modal);
      }

      if (type === "acc") {
        await i.deferReply({ flags: 64 });
        doc.status = "accepted";
        doc.interviewPhase = "complete";
        doc.interviewCooldownEndsAt = undefined;
        await doc.save();

        try {
          const channelId = await openStaffTicketChannel({ doc, actorId: i.user.id });
          if (channelId) {
            doc.ticketChannelId = channelId;
            await doc.save();
          }
        } catch (e) {
          console.error("Ticket channel create failed", e);
        }

        // Refresh the embed to show Accepted status and remove buttons
        await refreshStaffApplicationMessage(doc).catch(console.error);

        await AuditLog.create({ action: "accept", actorId: i.user.id, discordId: doc.discordId, applicationId: doc.id });
        return i.editReply({
          embeds: [
            uiEmbed({
              title: "Application Accepted",
              icon: "✅",
              description:
                "A staff ticket channel was created.\n" +
                "**Applicant** talks only through **DM with the bot**. **Staff** use this ticket channel; messages relay both ways.",
              color: 0x22c55e,
            }),
          ],
        });
      }

      await i.deferReply({ flags: 64 });
      doc.status = "denied";
      doc.reapplyAvailableAt = new Date(Date.now() + REAPPLY_DAYS * 86400000);
      await doc.save();

      const u = await bot.users.fetch(doc.discordId).catch(() => null);
      if (u) {
        await u.send({
          embeds: [
            uiEmbed({
              title: "Application Denied",
              icon: "❌",
              description: "Your application has been reviewed and unfortunately denied. Thank you for your interest!",
              color: 0xef4444,
            }),
          ],
        }).catch(() => console.log("Failed to DM user about denial."));
      }

      // Refresh the embed to show Denied status and remove buttons
      await refreshStaffApplicationMessage(doc).catch(console.error);

      await AuditLog.create({ action: "deny", actorId: i.user.id, discordId: doc.discordId, applicationId: doc.id });
      return i.editReply({
        embeds: [uiEmbed({ title: "Denied", icon: "❌", description: "Applicant has been notified of the decision.", color: 0xef4444 })],
      });
    }

    if (i.isModalSubmit() && i.customId.startsWith("denyrm:")) {
      if (!(await isAdmin(i))) return i.reply({
        embeds: [uiEmbed({ title: "Access Denied", icon: "🔒", description: "You do not have permission for this action.", color: 0xef4444 })],
        flags: 64
      });
      if (!dbReady) return i.reply({
        embeds: [uiEmbed({ title: "System Busy", icon: "⚠️", description: "Database is reconnecting. Try again shortly.", color: 0xf59e0b })],
        flags: 64
      });

      const id = i.customId.split(":")[1];
      const reason = i.fields.getTextInputValue("reason");
      const doc = await Application.findById(id);

      if (!doc || doc.status !== "pending") return i.reply({
        embeds: [uiEmbed({ title: "Already Processed", icon: "🛑", description: "This application is no longer pending.", color: 0x94a3b8 })],
        flags: 64
      });

      await i.deferReply({ flags: 64 });
      doc.status = "denied";
      doc.reason = reason;
      doc.reapplyAvailableAt = new Date(Date.now() + REAPPLY_DAYS * 86400000);
      await doc.save();

      const u = await bot.users.fetch(doc.discordId).catch(() => null);
      if (u) {
        await u.send({
          embeds: [
            uiEmbed({
              title: "Application Denied",
              icon: "❌",
              description: `Your application has been denied.\n\n**Reason from staff:**\n> ${clip(reason, 1500)}`,
              color: 0xef4444,
            }),
          ],
        }).catch(() => console.log("Failed to DM user about denial."));
      }

      // Refresh the embed to show Denied status and remove buttons
      await refreshStaffApplicationMessage(doc).catch(console.error);

      await AuditLog.create({ action: "deny_reason", actorId: i.user.id, discordId: doc.discordId, applicationId: doc.id, meta: { reason } });
      return i.editReply({
        embeds: [uiEmbed({ title: "Denied with Reason", icon: "📝", description: "The applicant has received your feedback.", color: 0xf97316 })],
      });
    }
  } catch (e) {
    console.error(e);
    if (!i.isRepliable()) return;
    const errEmbed = uiEmbed({ title: "Error", icon: "⚠️", description: "An unexpected error occurred.", color: 0xef4444 });
    if (i.deferred) {
      await i.editReply({ embeds: [errEmbed] }).catch(() => { });
    } else if (!i.replied) {
      await i.reply({ embeds: [errEmbed], flags: 64 }).catch(() => { });
    }
  }
});

bot.on(Events.MessageCreate, async (message) => {
  try {
    if (!dbReady || message.author.bot) return;

    if (message.partial) {
      try {
        await message.fetch();
      } catch {
        return;
      }
    }

    const channel = message.channel;
    const isDM =
      channel?.type === ChannelType.DM ||
      channel?.type === ChannelType.GroupDM ||
      (channel && "isDMBased" in channel && typeof channel.isDMBased === "function" && channel.isDMBased());

    if (isDM) {
      const doc = await Application.findOne({
        discordId: message.author.id,
        status: "accepted",
        ticketChannelId: { $ne: null },
      }).sort({ updatedAt: -1 });
      if (!doc?.ticketChannelId || doc.ticketClosedAt) return;

      const stickerCount = message.stickers?.size ?? 0;
      if (!message.content?.trim() && message.attachments.size === 0 && stickerCount === 0) return;

      const ticket = await bot.channels.fetch(doc.ticketChannelId).catch(() => null);
      if (!ticket?.isSendable()) {
        console.error("Relay: ticket channel missing or not sendable:", doc.ticketChannelId);
        return;
      }

      const body = relayTextFromMessage(message);
      const files = [...message.attachments.values()].map((a) => ({
        attachment: a.url,
        name: a.name || "attachment",
      }));

      await ticket.send({
        embeds: [
          new EmbedBuilder()
            .setColor(0x5865f2)
            .setAuthor({
              name: `${message.author.username} — applicant (via DM)`,
              iconURL: message.author.displayAvatarURL({ size: 128 }),
            })
            .setDescription(body)
            .setFooter({ text: "Who Cares • Staff relay" })
            .setTimestamp(),
        ],
        files: files.length ? files : undefined,
      });
      return;
    }

    if (!message.guild) return;
    await markStaffReplyForPendingApplication(message);

    const guildCh = message.channel;
    if (!guildCh?.isTextBased?.()) return;

    const channelIds = new Set([String(guildCh.id)]);
    if ("isThread" in guildCh && typeof guildCh.isThread === "function" && guildCh.isThread() && guildCh.parentId) {
      channelIds.add(String(guildCh.parentId));
    }

    const orConds = [];
    for (const id of channelIds) {
      orConds.push({ ticketChannelId: id });
      orConds.push({ ticketThreadId: id });
    }

    const doc = await Application.findOne({
      status: "accepted",
      $or: orConds,
    });
    if (!doc || doc.ticketClosedAt) return;
    if (String(message.author.id) === String(doc.discordId)) return;

    let member = message.member;
    if (!member) {
      try {
        member = await message.guild.members.fetch({ user: message.author.id });
      } catch {
        member = null;
      }
    }
    const staffLabel = member?.displayName ?? message.author.globalName ?? message.author.username;

    const applicant = await bot.users.fetch(doc.discordId).catch(() => null);
    if (!applicant) return;

    const body = relayTextFromMessage(message);
    const files = [...(message.attachments?.values?.() ?? [])].map((a) => ({
      attachment: a.url,
      name: a.name || "attachment",
    }));

    await applicant
      .send({
        embeds: [
          new EmbedBuilder()
            .setColor(0x22c55e)
            .setAuthor({
              name: `Staff — ${staffLabel}`,
              iconURL: message.author.displayAvatarURL({ size: 128 }),
            })
            .setDescription(body)
            .setFooter({ text: "Reply in this DM to reach staff (via the bot)." })
            .setTimestamp(),
        ],
        files: files.length ? files : undefined,
      })
      .catch((err) => console.error("Relay: could not DM applicant:", err?.message || err));
  } catch (e) {
    console.error("DM/ticket relay:", e);
  }
});

// 404 handler — serve custom HTML page for browser requests
app.use(async (_req, res) => {
  try {
    const html = await readFile(path.join(__dirname, "public", "404.html"), "utf8");
    res.status(404).type("html").send(html);
  } catch {
    res.status(404).json({ error: "Not found" });
  }
});

// Global error handler — serve custom 500 page for browser requests
app.use(async (err, _req, res, _next) => {
  console.error("Unhandled error:", err?.message || err);
  try {
    const html = await readFile(path.join(__dirname, "public", "500.html"), "utf8");
    res.status(500).type("html").send(html);
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

bot.login(process.env.DISCORD_BOT_TOKEN).catch((e) => {
  console.error("Discord bot login failed:", e.message);
});
app.listen(PORT, () => console.log(`Web/API running on http://localhost:${PORT}`));
