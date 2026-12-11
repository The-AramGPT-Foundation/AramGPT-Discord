import { DurableObject } from "cloudflare:workers";
import melbowConfig from "../melbow.config.json";
import {
  callAPI,
  getController,
  getUserConf,
  releaseController
} from "./melbow/common.js";
import { createCommands } from "./melbow/commands.js";
import { clamp, pickLoadingMessage, promptFilter } from "./melbow/prompt.js";

const DISCORD_API = "https://discord.com/api/v10";
const BUILD = `melbow-${melbowConfig.engineVersion ?? "1.0"}-workers`;
const GATEWAY_VERSION = "10";

const PRESENCE_REFRESH_MS = 5 * 60 * 1000;
const RECONNECT_DELAY_MS = 3000;
const NOT_READY_TIMEOUT_MS = 60000;
const ROLE_CACHE_MS = 5 * 60 * 1000;

const INTENTS = 33281;

const KEY_META = "meta";

const NO_RESUME_CODES = new Set([4000, 4001, 4002, 4004, 4005, 4007, 4008, 4009, 4010, 4013, 4014]);

export class DiscordGateway extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ws = null;
    this.heartbeatIntervalMs = 41250;
    this.heartbeatPending = false;
    this.seq = null;
    this.sessionId = null;
    this.resumeUrl = null;
    this.botId = null;
    this.ready = false;
    this.lastPresenceSent = 0;
    this.reconnectScheduled = false;
    this.wsOpenedAt = 0;
    this.connectTimeoutMs = 15000;
    this.botRoles = new Map();
    this.botRoleFetches = new Map();
    this.commands = createCommands(melbowConfig);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    switch (path) {
      case "/connect":
        await this.connect();
        break;
      case "/status":
        return new Response(JSON.stringify(this.statusInfo()), {
          headers: { "content-type": "application/json" }
        });
      case "/ensure":
      default:
        await this.connect();
        break;
    }

    return new Response(JSON.stringify(this.statusInfo()), {
      headers: { "content-type": "application/json" }
    });
  }

  async alarm() {
    try {
      const now = Date.now();

      if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
        if (now - this.wsOpenedAt >= this.connectTimeoutMs) {
          console.warn("connect timed out, retrying");
          try {
            this.ws.close(4000, "connect timeout");
          } catch {
            /* noop */
          }
          this.ws = null;
          await this.connect();
        }
        this.scheduleHeartbeat(now + Math.min(this.connectTimeoutMs, this.heartbeatIntervalMs));
        return;
      }

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (!this.ready && this.wsOpenedAt && now - this.wsOpenedAt >= NOT_READY_TIMEOUT_MS) {
          console.warn("socket open but never became ready, reconnecting");
          try {
            this.ws.close(4000, "stalled handshake");
          } catch {
            /* noop */
          }
          this.ws = null;
          this.scheduleHeartbeat(now + RECONNECT_DELAY_MS);
          return;
        }
        if (this.heartbeatPending) {
          console.warn("missed heartbeat ack, reconnecting");
          try {
            this.ws.close(4000, "missed heartbeat ack");
          } catch {
            /* noop */
          }
          this.ws = null;
          this.scheduleHeartbeat(now + RECONNECT_DELAY_MS);
          return;
        }
        this.ws.send(JSON.stringify({ op: 1, d: this.seq }));
        this.heartbeatPending = true;
      } else if (!this.ws) {
        try {
          await this.connect();
        } catch (error) {
          console.error("connect failed:", error);
          this.scheduleHeartbeat(now + RECONNECT_DELAY_MS);
          return;
        }
      }

      if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (now - this.lastPresenceSent >= PRESENCE_REFRESH_MS) {
          this.setPresence();
        }
      }

      this.scheduleHeartbeat(now + this.heartbeatIntervalMs);
    } catch (error) {
      console.error("alarm error:", error);
      this.scheduleHeartbeat(Date.now() + this.heartbeatIntervalMs);
    }
  }

  statusInfo() {
    return {
      ok: this.ready,
      ready: this.ready,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      wsState: this.ws ? this.ws.readyState : -1,
      bot: this.botId,
      seq: this.seq,
      resume: Boolean(this.sessionId),
      build: BUILD,
      model: melbowConfig.model,
      fastModel: melbowConfig.fastModel,
      hasGroqKey: Boolean(this.env.MELBOW_AI_TOKEN || this.env.GROQ_API_KEY)
    };
  }

  async connect() {
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }

    if (!this.env.DISCORD_TOKEN) {
      throw new Error("DISCORD_TOKEN is not set");
    }

    const meta = await this.ctx.storage.get(KEY_META);
    this.sessionId = meta?.sessionId ?? null;
    this.resumeUrl = meta?.resumeUrl ?? null;
    this.seq = meta?.seq ?? null;

    if (!this.botId) {
      try {
        const user = await this.getBotUser();
        this.botId = user.id;
      } catch (error) {
        console.error("failed to fetch bot user:", error);
      }
    }

    const gateway = await this.getGateway();

    this.reconnectScheduled = false;

    const ws = new WebSocket(`${gateway.url}?v=${GATEWAY_VERSION}&encoding=json`);

    ws.addEventListener("open", () => {
      this.wsOpenedAt = Date.now();
      this.heartbeatPending = false;
      console.log("Discord gateway socket open");
    });

    ws.addEventListener("message", (event) => {
      this.handleMessage(event.data).catch((error) => {
        console.error("gateway message handler failed:", error);
      });
    });

    ws.addEventListener("close", (event) => {
      console.warn(`Discord gateway closed (code ${event.code}, clean=${event.wasClean})`);
      if (this.ws === ws) {
        this.ws = null;
      }
      this.ready = false;
      const canResume = !NO_RESUME_CODES.has(event.code);
      this.scheduleHeartbeat(Date.now() + RECONNECT_DELAY_MS);
      if (canResume) {
        this.sessionId = this.sessionId;
        this.resumeUrl = this.resumeUrl;
      } else {
        this.sessionId = null;
        this.resumeUrl = null;
      }
      void this.ctx.storage.put(KEY_META, {
        sessionId: this.sessionId,
        resumeUrl: this.resumeUrl,
        seq: this.seq
      }).catch(() => {});
    });

    ws.addEventListener("error", () => {
      console.error("Discord gateway socket error");
    });

    this.ws = ws;
  }

  async getGateway() {
    const response = await fetch(`${DISCORD_API}/gateway/bot`, {
      headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}` }
    });

    if (!response.ok) {
      throw new Error(`gateway/bot returned ${response.status}: ${await response.text()}`);
    }

    return response.json();
  }

  async getBotUser() {
    const response = await fetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}` }
    });

    if (!response.ok) {
      throw new Error(`users/@me returned ${response.status}: ${await response.text()}`);
    }

    return response.json();
  }

  /** Role IDs the bot currently has in a guild, cached for a few minutes. */
  async getBotRoleIds(guildId) {
    if (!guildId || !this.botId) return new Set();

    const cached = this.botRoles.get(guildId);
    if (cached && Date.now() - cached.at < ROLE_CACHE_MS) {
      return cached.ids;
    }

    const pending = this.botRoleFetches.get(guildId);
    if (pending) return pending;

    const request = (async () => {
      const ids = new Set();

      try {
        const response = await fetch(
          `${DISCORD_API}/guilds/${guildId}/members/${this.botId}`,
          { headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}` } }
        );

        if (response.ok) {
          const member = await response.json();
          for (const id of member.roles ?? []) ids.add(id);
        } else {
          console.warn(
            `could not read bot member in guild ${guildId}: ${response.status}`
          );
        }
      } catch (error) {
        console.error(`failed to read bot roles in guild ${guildId}:`, error);
      } finally {
        this.botRoleFetches.delete(guildId);
      }

      this.botRoles.set(guildId, { ids, at: Date.now() });
      return ids;
    })();

    this.botRoleFetches.set(guildId, request);
    return request;
  }

  async handleMessage(raw) {
    let frame;

    try {
      const data = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      frame = JSON.parse(data);
    } catch (error) {
      console.error("failed to parse gateway frame:", error);
      return;
    }

    const { op, d, s, t } = frame;

    if (s !== undefined && s !== null) {
      this.seq = s;
    }

    switch (op) {
      case 0:
        await this.handleDispatch(t, d);
        break;
      case 1:
        this.sendHeartbeatAck();
        break;
      case 7:
        if (this.ws) {
          this.ws.close(4000, "reconnect requested");
        }
        break;
      case 9:
        console.warn("Discord sent Invalid Session, re-identifying");
        this.sessionId = null;
        this.resumeUrl = null;
        void this.ctx.storage.put(KEY_META, { sessionId: null, resumeUrl: null, seq: null }).catch(() => {});
        this.ready = false;
        if (this.ws) {
          try {
            this.ws.close(4000, "invalid session");
          } catch {
            /* noop */
          }
          this.ws = null;
          this.scheduleHeartbeat(Date.now() + RECONNECT_DELAY_MS);
        }
        break;
      case 10: {
        this.heartbeatIntervalMs = d.heartbeat_interval;
        this.sendIdentify();
        this.scheduleHeartbeat(Date.now() + this.heartbeatIntervalMs);
        break;
      }
      case 11:
        this.heartbeatPending = false;
        break;
      default:
        break;
    }
  }

  async handleDispatch(t, d) {
    switch (t) {
      case "READY":
        this.sessionId = d.session_id;
        this.resumeUrl = d.resume_gateway_url ?? null;
        this.botId = d.user?.id ?? this.botId;
        this.ready = true;
        this.setPresence();
        void this.ctx.storage.put(KEY_META, {
          sessionId: this.sessionId,
          resumeUrl: this.resumeUrl,
          seq: this.seq
        }).catch(() => {});
        console.log(`Logged in as ${d.user?.username ?? "unknown"}`);
        break;
      case "RESUMED":
        this.ready = true;
        this.setPresence();
        console.log("Discord session resumed");
        break;
      case "INTERACTION_CREATE":
        await this.onInteraction(d);
        break;
      case "MESSAGE_CREATE":
        await this.onMessageCreate(d);
        break;
      default:
        break;
    }
  }

  sendIdentify() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    if (this.sessionId && this.resumeUrl) {
      console.log("Resuming Discord session");
      this.ws.send(
        JSON.stringify({
          op: 6,
          d: {
            token: this.env.DISCORD_TOKEN,
            session_id: this.sessionId,
            seq: this.seq ?? null
          }
        })
      );
    } else {
      console.log("Identifying with Discord");
      this.ws.send(
        JSON.stringify({
          op: 2,
          d: {
            token: this.env.DISCORD_TOKEN,
            intents: INTENTS,
            properties: {
              os: "Cloudflare Workers",
              browser: "AramGPT",
              device: "AramGPT"
            }
          }
        })
      );
    }
  }

  sendHeartbeatAck() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ op: 11, d: null }));
    }
  }

  setPresence() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    this.ws.send(
      JSON.stringify({
        op: 3,
        d: {
          since: 0,
          activities: [
            {
              name: "with humans",
              type: 0
            }
          ],
          status: "online",
          afk: false
        }
      })
    );

    this.lastPresenceSent = Date.now();
  }

  scheduleHeartbeat(at) {
    void this.ctx.storage.setAlarm(at).catch(() => {});
  }

  async onMessageCreate(d) {
    if (d.author?.bot) return;
    if (!d.channel_id) return;
    if (!(await this.isMentioned(d))) return;

    if (melbowConfig.respondToEveryone && d.mention_everyone) {
      console.log(
        `[GATEWAY] Responding to @everyone ping in channel ${d.channel_id}.`
      );
    }

    const userId = d.author.id;
    const userconf = getUserConf(this.ctx.storage, userId);

    let waitMessage = null;
    if (userconf.waitmsgs) {
      const loading = pickLoadingMessage(melbowConfig.loadingMessages);
      waitMessage = await this.sendMessage(
        d.channel_id,
        `Response loading...\n-# ${loading}`,
        d,
        { replied_user: false }
      );

      if (!waitMessage.ok) {
        return;
      }
    }

    const model =
      userconf.fastmodel && melbowConfig.fastModel
        ? melbowConfig.fastModel
        : melbowConfig.model;

    const displayName = d.author.global_name ?? d.author.username ?? "unknown";
    const prompt = promptFilter(
      d.content ?? "",
      displayName,
      this.botId,
      d.mentions ?? []
    );

    const controller = getController(userId);
    let answer;

    try {
      answer = await callAPI({
        storage: this.ctx.storage,
        userId,
        model,
        message: prompt,
        config: melbowConfig,
        env: this.env,
        signal: controller.signal
      });
    } finally {
      releaseController(userId, controller);
    }

    const sent = await this.reply(d, clamp(answer));

    if (!sent.ok) {
      if (sent.code === 50035) {
        console.warn(
          `Failed to reply in channel ${d.channel_id} because the original message was deleted.`
        );
        await this.sendMessage(d.channel_id, clamp(answer), undefined, {
          parse: []
        });
        await this.sendMessage(
          d.channel_id,
          "The AI tried to respond, but the message it was replying to was deleted. Please try again."
        );
      } else {
        console.error(
          `reply failed with ${sent.status}; the bot may not have permission to send messages in channel ${d.channel_id}.`
        );
      }
    }

    if (waitMessage?.ok && waitMessage.id) {
      await this.deleteMessage(d.channel_id, waitMessage.id);
    }
  }

  async isMentioned(d) {
    if (melbowConfig.respondToEveryone && d.mention_everyone) return true;

    const content = d.content ?? "";

    if (this.botId && content.includes(`<@${this.botId}>`)) return true;
    if (this.botId && content.includes(`<@!${this.botId}>`)) return true;

    if (
      Array.isArray(d.mentions) &&
      d.mentions.some((m) => m && m.id === this.botId)
    ) {
      return true;
    }

    // discord.js treats a ping of any role the bot has as a mention of the bot,
    // so Melbow answered those too. The raw gateway only gives role IDs, so
    // compare them with the bot's current roles in that guild.
    if (
      melbowConfig.respondToRoleMentions &&
      d.guild_id &&
      Array.isArray(d.mention_roles) &&
      d.mention_roles.length > 0
    ) {
      const roleIds = await this.getBotRoleIds(d.guild_id);
      return d.mention_roles.some((id) => roleIds.has(id));
    }

    return false;
  }

  async onInteraction(d) {
    if (d.type !== 2) return;

    const name = d.data?.name;
    const userId = d.member?.user?.id ?? d.user?.id;
    const ephemeral = name === "discreet";
    const callbackUrl = `${DISCORD_API}/interactions/${d.id}/${d.token}/callback`;

    // Acknowledge immediately so Discord does not time out while storage and the AI run.
    const acknowledgementBody = { type: 5 };
    if (ephemeral) {
      acknowledgementBody.data = { flags: 64 };
    }

    const acknowledgement = await fetch(callbackUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(acknowledgementBody)
    });

    if (!acknowledgement.ok) {
      console.error(
        `interaction acknowledgement failed with ${acknowledgement.status}:`,
        await acknowledgement.text()
      );
      return;
    }

    const command = this.commands[name];
    let content;

    try {
      if (!command) {
        throw new Error(`Unknown command: ${name ?? "(none)"}`);
      }
      if (!userId) {
        throw new Error("Missing user information");
      }

      content = await command.handler({
        storage: this.ctx.storage,
        userId,
        options: this.parseOptions(d.data?.options),
        env: this.env
      });
    } catch (error) {
      console.error("slash command failed:", error);
      content = `Command failed: ${String(error?.message ?? error).slice(0, 1500)}`;
    }

    const editUrl = `${DISCORD_API}/webhooks/${d.application_id}/${d.token}/messages/@original`;
    const response = await fetch(editUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: clamp(content) })
    });

    if (!response.ok) {
      console.error(
        `interaction response edit failed with ${response.status}:`,
        await response.text()
      );
    }
  }

  parseOptions(options) {
    const parsed = {};

    for (const option of options ?? []) {
      parsed[option.name] = option.value;
    }

    return parsed;
  }

  async sendMessage(channelId, content, referenceMessage, allowedMentions) {
    const body = { content };

    if (referenceMessage?.id) {
      body.message_reference = {
        channel_id: channelId,
        message_id: referenceMessage.id,
        fail_if_not_exists: false
      };
    }

    if (allowedMentions) {
      body.allowed_mentions = allowedMentions;
    }

    const response = await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${this.env.DISCORD_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        code: data?.code
      };
    }

    return { ok: true, id: data?.id };
  }

  async deleteMessage(channelId, messageId) {
    const response = await fetch(
      `${DISCORD_API}/channels/${channelId}/messages/${messageId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}` }
      }
    );

    if (!response.ok && response.status !== 404) {
      console.error(
        `delete loading message failed with ${response.status}:`,
        await response.text()
      );
    }
  }

  reply(d, content) {
    // Never let AI output ping @everyone, roles, or users.
    return this.sendMessage(d.channel_id, content, d, { parse: [] });
  }
}
