// Discord bot:
//   /verify  - gives a "Verify with Roblox" button. Roblox login links the account.
//   /promo   - form: promote a Roblox user one rank up
//   /demote  - form: demote a Roblox user one rank down
//   /update  - sync a verified member's Discord roles to their Roblox group rank
// Every promotion and demotion is logged to LOG_CHANNEL_ID.
// Runs on Render as a Web Service. It also serves the Roblox sign-in callback at the root URL.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Client,
  ChannelType,
  GatewayIntentBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} = require('discord.js');
const { promoteUser, demoteUser, getUserByName, getRankById, getGroupRoles } = require('./roblox');
const { createVerifyLink, takeState, exchangeCodeForRobloxUser } = require('./oauth');

const TOKEN = process.env.TOKEN;
if (!TOKEN) throw new Error('TOKEN environment variable is missing');

const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || '1582212984724263104';

// Saved Discord <-> Roblox links.
// If DATABASE_URL is set (Neon Postgres), links are stored there and survive redeploys.
// Otherwise they go in a JSON file. Set DATA_FILE to a persistent disk path if you use the file.
// Accepts DATABASE_URL or NEON. Either can hold the bare connection string or a pasted snippet
// like psql 'postgresql://...'. The code pulls out the postgres:// link.
function extractDatabaseUrl(raw) {
  const match = String(raw || '').match(/postgres(?:ql)?:\/\/[^\s'"`]+/);
  return match ? match[0] : '';
}
const DATABASE_URL = extractDatabaseUrl(process.env.DATABASE_URL || process.env.NEON);
const LINKS_FILE = process.env.DATA_FILE || path.join(__dirname, 'links.json');

const pool = DATABASE_URL
  ? new (require('pg').Pool)({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: true } })
  : null;
if (pool) pool.on('error', err => console.error('Postgres pool error:', err.message));

// In-memory copy of all links, keyed by Discord ID. Loaded once at startup.
let links = {};

async function loadLinks() {
  if (pool) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS links (
        discord_id  TEXT PRIMARY KEY,
        roblox_id   BIGINT NOT NULL,
        roblox_name TEXT NOT NULL
      )`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS activity_logs (
        id            BIGSERIAL PRIMARY KEY,
        roblox_name   TEXT NOT NULL,
        activity      TEXT NOT NULL,
        minutes       INTEGER NOT NULL,
        logged_by_id  TEXT NOT NULL,
        logged_by     TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    const { rows } = await pool.query('SELECT discord_id, roblox_id, roblox_name FROM links');
    return Object.fromEntries(
      rows.map(r => [r.discord_id, { robloxId: Number(r.roblox_id), robloxName: r.roblox_name }])
    );
  }
  try {
    return JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveLink(discordId, value) {
  links[discordId] = value;
  if (pool) {
    await pool.query(
      `INSERT INTO links (discord_id, roblox_id, roblox_name) VALUES ($1, $2, $3)
       ON CONFLICT (discord_id) DO UPDATE SET roblox_id = EXCLUDED.roblox_id, roblox_name = EXCLUDED.roblox_name`,
      [discordId, value.robloxId, value.robloxName]
    );
  } else {
    fs.writeFileSync(LINKS_FILE, JSON.stringify(links, null, 2));
  }
}

// Discord role names used for the rank brackets. Matched after removing the emoji prefix.
const PERSONAL_ROLE = 'Military Personal';
const DIVISION_LEAD_ROLE = 'Division Lead';
const HQ_ROLE = 'Military Headquarters';
const LEADERSHIP_ROLE = 'Leadership'; // placeholder: confirm the exact Discord role name
const BRACKET_ROLE_NAMES = [PERSONAL_ROLE, DIVISION_LEAD_ROLE, HQ_ROLE, LEADERSHIP_ROLE];

// Bracket roles a Roblox rank earns, on top of the exact-rank role.
//   10+        -> Military Personal
//   19 to 21   -> Division Lead
//   22 to 25   -> Military Headquarters
//   above 25   -> Leadership
function bracketRoleNamesFor(rank) {
  const names = [];
  if (rank >= 10) names.push(PERSONAL_ROLE);
  if (rank > 25) names.push(LEADERSHIP_ROLE);
  else if (rank >= 22) names.push(HQ_ROLE);
  else if (rank >= 19) names.push(DIVISION_LEAD_ROLE);
  return names;
}

// "|🏛️|Military Personal" -> "military personal"
function cleanRoleName(name) {
  return name.replace(/^[^A-Za-z0-9]+/, '').trim().toLowerCase();
}

// Only members with the HQ or Leadership role may promote, demote, or sync other members.
const ADMIN_ROLE_KEYS = new Set([HQ_ROLE, LEADERSHIP_ROLE].map(cleanRoleName));

function isAdmin(member) {
  if (!member || !member.roles) return false;
  return member.roles.cache.some(role => ADMIN_ROLE_KEYS.has(cleanRoleName(role.name)));
}

// Guilds lists channels. GuildMessages + MessageContent let the web panel read and send messages.
// MessageContent is a privileged intent: turn it on under the bot's settings in the Discord Developer Portal.
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once('ready', c => {
  console.log(`Logged in as ${c.user.tag}`);
});

function buildRankModal(customId, title) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title);
  const usernameInput = new TextInputBuilder()
    .setCustomId('username')
    .setLabel('Roblox username')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Example: Builderman')
    .setMinLength(3)
    .setMaxLength(20)
    .setRequired(true);
  modal.addComponents(new ActionRowBuilder().addComponents(usernameInput));
  return modal;
}

async function logAction(action, targetName, oldRole, newRole, by) {
  try {
    const channel = await client.channels.fetch(LOG_CHANNEL_ID);
    const embed = new EmbedBuilder()
      .setTitle(action === 'promote' ? 'Promotion' : 'Demotion')
      .setColor(action === 'promote' ? 0x2ecc71 : 0xe74c3c)
      .addFields(
        { name: 'Roblox user', value: targetName, inline: true },
        { name: 'Change', value: `${oldRole} -> ${newRole}`, inline: true },
        { name: 'By', value: by, inline: true }
      )
      .setTimestamp();
    await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error('Failed to write to log channel:', err);
  }
}

// Makes the member's rank-related Discord roles match their Roblox rank.
//   - Military Personal at rank 10+
//   - a bracket role (Division Lead, Headquarters, Leadership) for higher ranks
//   - the Discord role whose name matches their exact Roblox role
// Roles that don't belong to this system are left alone.
async function syncDiscordRoles(guild, member, rank, rankRoleName, groupRoleNames) {
  await guild.roles.fetch();

  const managedKeys = new Set([...BRACKET_ROLE_NAMES, ...groupRoleNames].map(cleanRoleName));

  const idByKey = new Map();
  const managedIds = new Set();
  for (const role of guild.roles.cache.values()) {
    const key = cleanRoleName(role.name);
    if (!idByKey.has(key)) idByKey.set(key, role.id);
    if (managedKeys.has(key)) managedIds.add(role.id);
  }

  const wantedNames = [...bracketRoleNamesFor(rank)];
  if (rank > 0 && rankRoleName) wantedNames.push(rankRoleName);

  const desiredIds = new Set();
  const missing = [];
  for (const name of new Set(wantedNames.map(cleanRoleName))) {
    const id = idByKey.get(name);
    if (id) desiredIds.add(id);
    else missing.push(name);
  }

  const toRemove = [...managedIds].filter(id => !desiredIds.has(id) && member.roles.cache.has(id));
  const toAdd = [...desiredIds].filter(id => !member.roles.cache.has(id));

  if (toRemove.length) await member.roles.remove(toRemove);
  if (toAdd.length) await member.roles.add(toAdd);

  return { added: toAdd.length, removed: toRemove.length, missing };
}

async function handleVerify(interaction) {
  const discordId = interaction.user.id;

  if (links[discordId]) {
    return interaction.editReply(
      `You're already linked to **${links[discordId].robloxName}**. Ask an admin if that's wrong.`
    );
  }

  const link = createVerifyLink(discordId);
  const button = new ButtonBuilder()
    .setLabel('Verify with Roblox')
    .setStyle(ButtonStyle.Link)
    .setURL(link);

  return interaction.editReply({
    content: 'Click the button and sign in to Roblox to link your account. The link expires in 10 minutes.',
    components: [new ActionRowBuilder().addComponents(button)],
  });
}

// ---- Activity log ----
// Activity goes to Postgres when DATABASE_URL/NEON is set, and to activity.json otherwise.
const ACTIVITY_FILE = path.join(path.dirname(LINKS_FILE), 'activity.json');

async function saveActivity(entry) {
  if (pool) {
    await pool.query(
      `INSERT INTO activity_logs (roblox_name, activity, minutes, logged_by_id, logged_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [entry.robloxName, entry.activity, entry.minutes, entry.loggedById, entry.loggedBy]
    );
    return;
  }
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'));
  } catch {}
  list.push({ ...entry, createdAt: new Date().toISOString() });
  fs.writeFileSync(ACTIVITY_FILE, JSON.stringify(list, null, 2));
}

async function logActivity(robloxName, activity, time, by) {
  try {
    const channel = await client.channels.fetch(LOG_CHANNEL_ID);
    const embed = new EmbedBuilder()
      .setTitle('Activity log')
      .setColor(0x3498db)
      .addFields(
        { name: 'Roblox user', value: robloxName, inline: true },
        { name: 'Time online', value: time, inline: true },
        { name: 'By', value: by, inline: true },
        { name: 'Activity', value: activity }
      )
      .setTimestamp();
    await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error('Failed to write activity to log channel:', err);
  }
}

// Members can log their own linked Roblox account. HQ or Leadership can log for anyone.
async function handleActivityLog(interaction) {
  const robloxUser = interaction.options.getString('roblox_user').trim();
  const activity = interaction.options.getString('activity').trim();
  const time = interaction.options.getString('time_online').trim();

  const match = time.match(/^(\d{2}):([0-5]\d)$/);
  if (!match) {
    return interaction.editReply('Time online must be in hh:mm format, for example 01:30.');
  }
  const minutes = Number(match[1]) * 60 + Number(match[2]);

  const own = links[interaction.user.id];
  const isOwn = own && own.robloxName.toLowerCase() === robloxUser.toLowerCase();
  if (!isOwn && !isAdmin(interaction.member)) {
    return interaction.editReply(
      'You can only log activity for your own linked Roblox account. HQ or Leadership can log for anyone.'
    );
  }

  await saveActivity({
    robloxName: robloxUser,
    activity,
    minutes,
    loggedById: interaction.user.id,
    loggedBy: interaction.user.tag,
  });
  await logActivity(robloxUser, activity, time, interaction.user.tag);
  return interaction.editReply(`Logged **${robloxUser}**: ${activity} (${time} online).`);
}

async function handleUpdate(interaction) {
  const targetUser = interaction.options.getUser('member') || interaction.user;
  const link = links[targetUser.id];

  if (!link) {
    return interaction.editReply(
      `${targetUser.username} isn't verified yet. They need to run /verify first.`
    );
  }

  const r = await syncMemberById(interaction.guild, targetUser.id);
  let reply =
    `Synced **${r.username}** with **${r.robloxName}** (${r.roleName}, rank ${r.rank}).\n` +
    `Added ${r.added}, removed ${r.removed} role(s).`;
  if (r.missing.length) {
    reply += `\nNo Discord role found for: ${r.missing.join(', ')}`;
  }
  return interaction.editReply(reply);
}

// Syncs one verified member's Discord roles to their Roblox rank. Used by /update and the web panel.
async function syncMemberById(guild, discordId) {
  const link = links[discordId];
  const member = await guild.members.fetch(discordId);
  const info = await getRankById(link.robloxId);
  const groupRoles = await getGroupRoles();
  const groupRoleNames = groupRoles.map(r => r.name);

  const result = await syncDiscordRoles(
    guild,
    member,
    info.rank,
    info.rank > 0 ? info.roleName : null,
    groupRoleNames
  );
  return {
    username: member.user.username,
    robloxName: link.robloxName,
    roleName: info.roleName,
    rank: info.rank,
    ...result,
  };
}

client.on('interactionCreate', async interaction => {
  // ---- Slash commands ----
  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === 'promo' || interaction.commandName === 'demote') {
      if (!isAdmin(interaction.member)) {
        return interaction.reply({ content: 'Only HQ or Leadership can use this command.', flags: 64 });
      }
      const isPromote = interaction.commandName === 'promo';
      return interaction.showModal(
        buildRankModal(isPromote ? 'promo_modal' : 'demote_modal', isPromote ? 'Promote Roblox User' : 'Demote Roblox User')
      );
    }

    if (interaction.commandName === 'activity-log') {
      await interaction.deferReply({ flags: 64 });
      try {
        return await handleActivityLog(interaction);
      } catch (err) {
        console.error('Activity log failed:', err);
        return interaction.editReply(`Could not save the log: ${err.message}`);
      }
    }

    if (interaction.commandName === 'verify') {
      await interaction.deferReply({ flags: 64 });
      try {
        return await handleVerify(interaction);
      } catch (err) {
        console.error('Verify failed:', err);
        return interaction.editReply(`Verification failed: ${err.message}`);
      }
    }

    if (interaction.commandName === 'update') {
      await interaction.deferReply({ flags: 64 });
      try {
        return await handleUpdate(interaction);
      } catch (err) {
        console.error('Update failed:', err);
        return interaction.editReply(`Update failed: ${err.message}`);
      }
    }
  }

  // ---- Form submissions ----
  if (interaction.isModalSubmit() && (interaction.customId === 'promo_modal' || interaction.customId === 'demote_modal')) {
    const isPromote = interaction.customId === 'promo_modal';
    // Check again on submit, in case roles changed while the form was open.
    if (!isAdmin(interaction.member)) {
      return interaction.reply({ content: 'Only HQ or Leadership can use this command.', flags: 64 });
    }
    await interaction.deferReply({ flags: 64 });

    const username = interaction.fields.getTextInputValue('username').trim();
    try {
      const result = isPromote ? await promoteUser(username) : await demoteUser(username);
      await logAction(
        isPromote ? 'promote' : 'demote',
        result.name,
        result.oldRole,
        result.newRole,
        interaction.user.tag
      );
      await interaction.editReply(
        `${isPromote ? 'Promoted' : 'Demoted'} **${result.name}** from **${result.oldRole}** to **${result.newRole}**.`
      );
    } catch (err) {
      console.error(isPromote ? 'Promotion failed:' : 'Demotion failed:', err);
      await interaction.editReply(`${isPromote ? 'Promotion' : 'Demotion'} failed: ${err.message}`);
    }
  }
});

function sendPage(res, status, title, message) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>${title}</h2><p>${message}</p></body></html>`);
}

// Roblox sends the user back here after they sign in.
async function handleCallback(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const code = url.searchParams.get('code');
  const discordId = takeState(url.searchParams.get('state') || '');

  if (!code || !discordId) {
    return sendPage(res, 400, 'Link expired', 'Run /verify in Discord again to get a new link.');
  }

  try {
    const { robloxId, robloxName } = await exchangeCodeForRobloxUser(code);
    await saveLink(discordId, { robloxId, robloxName });

    try {
      const user = await client.users.fetch(discordId);
      await user.send(`You're verified! Linked to **${robloxName}**. Run /update to sync your Discord roles with your Roblox rank.`);
    } catch (err) {
      console.error('Could not DM the user:', err.message);
    }

    return sendPage(res, 200, 'Verified', `Linked to ${robloxName}. You can close this tab.`);
  } catch (err) {
    console.error('Callback failed:', err);
    return sendPage(res, 500, 'Verification failed', 'Something went wrong. Try /verify again in a few minutes.');
  }
}

// ---- Web panel API ----
// The GitHub Pages panel calls these routes. Every request must send the panel code
// in the X-Panel-Code header, checked against PANEL_CODE on the server.
// The bot token never leaves the server.
const PANEL_CODE = process.env.PANEL_CODE || '';
const PANEL_ORIGIN = process.env.PANEL_ORIGIN || '*';

function panelHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': PANEL_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, X-Panel-Code',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    ...extra,
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, panelHeaders({ 'Content-Type': 'application/json' }));
  res.end(JSON.stringify(body));
}

function panelCodeOk(req) {
  if (!PANEL_CODE) return false;
  const given = Buffer.from(String(req.headers['x-panel-code'] || ''));
  const want = Buffer.from(PANEL_CODE);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function readJsonBody(req, limit = 10_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > limit) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Only text channels and announcement channels in guilds the bot is in.
async function getPanelChannel(channelId) {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.guildId || !client.guilds.cache.has(channel.guildId)) return null;
  if (!channel.isTextBased() || channel.isDMBased()) return null;
  return channel;
}

async function handleApi(req, res, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, panelHeaders());
    return res.end();
  }

  if (!panelCodeOk(req)) {
    return sendJson(res, 401, { error: 'Wrong code' });
  }

  try {
    // GET /api/check
    if (req.method === 'GET' && url.pathname === '/api/check') {
      return sendJson(res, 200, { ok: true });
    }

    // GET /api/config: the default guild from the GUILD_ID env var, so the panel loads it automatically
    if (req.method === 'GET' && url.pathname === '/api/config') {
      return sendJson(res, 200, { guildId: process.env.GUILD_ID || null });
    }

    // GET /api/guilds/:guildId/channels
    const guildMatch = url.pathname.match(/^\/api\/guilds\/(\d+)\/channels$/);
    if (req.method === 'GET' && guildMatch) {
      const guild = client.guilds.cache.get(guildMatch[1]);
      if (!guild) return sendJson(res, 404, { error: 'The bot is not in that server' });

      const channels = await guild.channels.fetch();
      const categories = new Map();
      const names = new Map();
      for (const ch of channels.values()) {
        if (!ch) continue;
        if (ch.type === ChannelType.GuildCategory) names.set(ch.id, ch.name);
      }
      for (const ch of channels.values()) {
        if (!ch || !ch.isTextBased() || ch.isThread() || ch.isVoiceBased()) continue;
        const key = ch.parentId || 'none';
        if (!categories.has(key)) {
          categories.set(key, { name: names.get(ch.parentId) || 'No category', channels: [] });
        }
        categories.get(key).channels.push({ id: ch.id, name: ch.name, position: ch.rawPosition });
      }
      const result = [...categories.values()].map(c => ({
        name: c.name,
        channels: c.channels.sort((a, b) => a.position - b.position).map(({ id, name }) => ({ id, name })),
      }));
      return sendJson(res, 200, { guild: guild.name, categories: result });
    }

    // POST /api/guilds/:guildId/sync/:discordId: sync one verified member's roles
    const syncMatch = url.pathname.match(/^\/api\/guilds\/(\d+)\/sync\/(\d+)$/);
    if (req.method === 'POST' && syncMatch) {
      const guild = client.guilds.cache.get(syncMatch[1]);
      if (!guild) return sendJson(res, 404, { error: 'The bot is not in that server' });
      if (!links[syncMatch[2]]) return sendJson(res, 404, { error: 'That member has not linked with /verify' });
      const r = await syncMemberById(guild, syncMatch[2]);
      return sendJson(res, 200, { username: r.username, robloxName: r.robloxName, roleName: r.roleName, rank: r.rank, added: r.added, removed: r.removed, missing: r.missing });
    }

    // GET /api/channels/:channelId/messages?limit=50
    const readMatch = url.pathname.match(/^\/api\/channels\/(\d+)\/messages$/);
    if (readMatch && req.method === 'GET') {
      const channel = await getPanelChannel(readMatch[1]);
      if (!channel) return sendJson(res, 404, { error: 'Channel not found' });

      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 100);
      const messages = await channel.messages.fetch({ limit });
      const list = [...messages.values()].reverse().map(m => ({
        id: m.id,
        content: m.content,
        timestamp: m.createdAt.toISOString(),
        author: {
          id: m.author.id,
          name: m.author.username,
          bot: m.author.bot,
          avatar: m.author.displayAvatarURL({ size: 64 }),
        },
        attachments: [...m.attachments.values()].map(a => ({
          url: a.url,
          name: a.name,
          type: a.contentType || '',
        })),
        embeds: m.embeds.map(e => ({
          url: e.url || null,
          title: e.title || null,
          description: e.description || null,
          image: (e.image && e.image.url) || (e.thumbnail && e.thumbnail.url) || null,
        })),
      }));
      return sendJson(res, 200, { channel: channel.name, messages: list });
    }

    // POST /api/channels/:channelId/messages  { content }
    if (readMatch && req.method === 'POST') {
      const channel = await getPanelChannel(readMatch[1]);
      if (!channel) return sendJson(res, 404, { error: 'Channel not found' });

      const body = await readJsonBody(req);
      const content = String(body.content || '').trim();
      if (!content || content.length > 2000) {
        return sendJson(res, 400, { error: 'Message must be 1 to 2000 characters' });
      }
      const sent = await channel.send({ content });
      return sendJson(res, 200, { id: sent.id });
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Panel API error:', err);
    return sendJson(res, 500, { error: err.message });
  }
}

// Load saved links first, then log the bot in.
loadLinks()
  .then(loaded => {
    links = loaded;
    console.log(`Loaded ${Object.keys(links).length} saved link(s)`);
    return client.login(TOKEN);
  })
  .catch(err => {
    console.error('Startup failed:', err);
    process.exit(1);
  });

// Web server: Render health check, the web panel API, and the Roblox sign-in callback
const port = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/') || req.method === 'OPTIONS') {
      return handleApi(req, res, url);
    }

    // Roblox sends the login back to the root URL with ?code=...&state=...
    const isCallback =
      req.url.startsWith('/callback') || new URL(req.url, 'http://localhost').searchParams.has('state');
    if (isCallback) {
      return handleCallback(req, res);
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('promo bot is running');
  })
  .listen(port, () => console.log(`Web server listening on ${port}`));
