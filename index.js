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
const {
  Client,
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

// Discord <-> Roblox links are stored in Neon (see db.js).
const { init: initDb, getLink, setLink, deleteLink } = require('./db');

// Discord role names used for the rank brackets. Matched after removing the emoji prefix.
const PERSONAL_ROLE = 'Military Personal'; // rank 10
const HIGHRANKS_ROLE = 'Military Highranks'; // rank 18
const DIVISION_LEAD_ROLE = 'Division Lead'; // rank 21
const HQ_ROLE = 'Military Headquarters'; // rank 25
const LEADERSHIP_ROLE = 'Leadership'; // rank 30
const BRACKET_ROLE_NAMES = [PERSONAL_ROLE, HIGHRANKS_ROLE, DIVISION_LEAD_ROLE, HQ_ROLE, LEADERSHIP_ROLE];

// Roles a Roblox rank earns, on top of the exact-rank role.
//   10 to 17   -> Military Personal
//   18 to 20   -> Military Personal + Military Highranks
//   21 to 24   -> Military Personal + Division Lead
//   25 to 29   -> Military Personal + Military Headquarters
//   30 and up  -> Military Personal + Leadership
// Only one of the four bracket roles is ever assigned (the highest one reached).
function bracketRoleNamesFor(rank) {
  if (rank < 10) return [];
  const names = [PERSONAL_ROLE];
  if (rank >= 30) names.push(LEADERSHIP_ROLE);
  else if (rank >= 25) names.push(HQ_ROLE);
  else if (rank >= 21) names.push(DIVISION_LEAD_ROLE);
  else if (rank >= 18) names.push(HIGHRANKS_ROLE);
  return names;
}

// "|🏛️|Military Personal" -> "military personal"
function cleanRoleName(name) {
  return name.replace(/^[^A-Za-z0-9]+/, '').trim().toLowerCase();
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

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

  const existing = await getLink(discordId);
  if (existing) {
    return interaction.editReply(
      `You're already linked to **${existing.robloxName}**. Ask an admin if that's wrong.`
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

async function handleUpdate(interaction) {
  const targetUser = interaction.options.getUser('member') || interaction.user;
  const link = await getLink(targetUser.id);

  if (!link) {
    return interaction.editReply(
      `${targetUser.username} isn't verified yet. They need to run /verify first.`
    );
  }

  const guild = interaction.guild;
  const member = await guild.members.fetch(targetUser.id);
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

  let reply =
    `Synced **${member.user.username}** with **${link.robloxName}** (${info.roleName}, rank ${info.rank}).\n` +
    `Added ${result.added}, removed ${result.removed} role(s).`;
  if (result.missing.length) {
    reply += `\nNo Discord role found for: ${result.missing.join(', ')}`;
  }
  return interaction.editReply(reply);
}

client.on('interactionCreate', async interaction => {
  // ---- Slash commands ----
  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === 'promo' || interaction.commandName === 'demote') {
      // Only Military Headquarters and Leadership can promote or demote.
      const allowed = interaction.member.roles.cache.some(r =>
        ['military headquarters', 'leadership'].includes(cleanRoleName(r.name))
      );
      if (!allowed) {
        return interaction.reply({
          content: 'Only Military Headquarters and Leadership can promote or demote.',
          flags: 64,
        });
      }

      const isPromo = interaction.commandName === 'promo';
      return interaction.showModal(
        buildRankModal(
          isPromo ? 'promo_modal' : 'demote_modal',
          isPromo ? 'Promote Roblox User' : 'Demote Roblox User'
        )
      );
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

    if (interaction.commandName === 'unverify') {
      const discordId = interaction.user.id;
      const existing = await getLink(discordId);
      if (!existing) {
        return interaction.reply({ content: "You're not verified, so there's nothing to unlink.", flags: 64 });
      }
      const oldName = existing.robloxName;
      await deleteLink(discordId);
      return interaction.reply({ content: `Unlinked **${oldName}**. Run /verify to link an account again.`, flags: 64 });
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
    await setLink(discordId, robloxId, robloxName);

    try {
      const user = await client.users.fetch(discordId);
      await user.send(`You're verified! Linked to **${robloxName}**. Admins can now run /update on you.`);
    } catch (err) {
      console.error('Could not DM the user:', err.message);
    }

    return sendPage(res, 200, 'Verified', `Linked to ${robloxName}. You can close this tab.`);
  } catch (err) {
    console.error('Callback failed:', err);
    return sendPage(res, 500, 'Verification failed', 'Something went wrong. Try /verify again in a few minutes.');
  }
}

initDb()
  .then(() => console.log('Database ready'))
  .catch(err => {
    console.error('Database setup failed:', err);
    process.exit(1);
  });

client.login(TOKEN);

// Web server: Render health check, plus the Roblox sign-in callback
const port = process.env.PORT || 3000;
http
  .createServer((req, res) => {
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
