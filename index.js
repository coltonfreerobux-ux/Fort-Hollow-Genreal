// Discord bot:
//   /verify  - link your Discord account to your Roblox account (proved by a code in your Roblox About)
//   /promo   - form: promote a Roblox user one rank up
//   /demote  - form: demote a Roblox user one rank down
//   /update  - sync a verified member's Discord rank roles to their Roblox group rank
// Every promotion and demotion is logged to LOG_CHANNEL_ID.
// Runs on Render as a Web Service (it also serves a health-check page, which Render needs).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Client,
  GatewayIntentBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  EmbedBuilder,
} = require('discord.js');
const {
  promoteUser,
  demoteUser,
  getUserByName,
  getUserProfile,
  getRankById,
} = require('./roblox');

const TOKEN = process.env.TOKEN;
if (!TOKEN) throw new Error('TOKEN environment variable is missing');

const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || '1582212984724263104';

// Saved Discord <-> Roblox links. Set DATA_FILE to a path on a persistent disk (see notes),
// otherwise the file is lost whenever Render redeploys the service.
const LINKS_FILE = process.env.DATA_FILE || path.join(__dirname, 'links.json');

function loadLinks() {
  try {
    return JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveLinks(links) {
  fs.writeFileSync(LINKS_FILE, JSON.stringify(links, null, 2));
}

let links = loadLinks();

// Verification codes waiting to be checked: discordId -> { robloxId, robloxName, code, expires }
const pending = new Map();
const CODE_TTL_MS = 15 * 60 * 1000;

// Discord role for each bracket. Matched on the end of the role name, so the emoji prefix doesn't matter.
const BRACKET_ROLES = {
  '10': 'Military Personal',
  '18': 'Military Highranks',
  '21': 'Division Lead',
  '25': 'Military Headquarters',
};

// Roblox rank -> bracket.
//   10-18 -> role 10
//   19-21 -> role 18
//   22-24 -> role 21
//   25+   -> role 25
//   below 10 -> no bracket role
function bracketFor(rank) {
  if (rank >= 25) return '25';
  if (rank >= 22) return '21';
  if (rank >= 19) return '18';
  if (rank >= 10) return '10';
  return null;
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

// Adds the correct bracket role and removes any other bracket roles.
// Leaves every other role alone.
async function syncDiscordRoles(guild, member, rank) {
  await guild.roles.fetch();

  const idByName = {};
  for (const [bracket, suffix] of Object.entries(BRACKET_ROLES)) {
    const role = guild.roles.cache.find(r => r.name.trim().endsWith(suffix));
    if (!role) throw new Error(`no Discord role ending in "${suffix}" in this server`);
    idByName[bracket] = role.id;
  }

  const desiredBracket = bracketFor(rank);
  const desiredId = desiredBracket ? idByName[desiredBracket] : null;

  const bracketIds = Object.values(idByName);
  const toRemove = bracketIds.filter(id => id !== desiredId && member.roles.cache.has(id));
  const toAdd = desiredId && !member.roles.cache.has(desiredId) ? [desiredId] : [];

  if (toRemove.length) await member.roles.remove(toRemove);
  if (toAdd.length) await member.roles.add(toAdd);

  return { desiredBracket, added: toAdd.length, removed: toRemove.length };
}

async function handleVerify(interaction) {
  const discordId = interaction.user.id;

  if (links[discordId]) {
    return interaction.editReply(
      `You're already linked to **${links[discordId].robloxName}**. Ask an admin if that's wrong.`
    );
  }

  const robloxName = interaction.options.getString('roblox', true).trim();
  const user = await getUserByName(robloxName);

  const waiting = pending.get(discordId);
  const stillValid =
    waiting && waiting.robloxId === user.id && waiting.expires > Date.now();

  // Step 1: give them a code to put in their Roblox About section
  if (!stillValid) {
    const code = 'VERIFY-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    pending.set(discordId, {
      robloxId: user.id,
      robloxName: user.name,
      code,
      expires: Date.now() + CODE_TTL_MS,
    });
    return interaction.editReply(
      `To link **${user.name}**, add this code to your Roblox profile's About section:\n\`${code}\`\n` +
        `Then run /verify again with the same username within 15 minutes. You can remove the code after that.`
    );
  }

  // Step 2: check the About section for the code
  const profile = await getUserProfile(user.id);
  if (!(profile.description || '').includes(waiting.code)) {
    return interaction.editReply(
      `The code \`${waiting.code}\` isn't in **${user.name}**'s About section yet. Add it, save, and try again.`
    );
  }

  links[discordId] = { robloxId: user.id, robloxName: user.name };
  saveLinks(links);
  pending.delete(discordId);

  return interaction.editReply(`Verified! You're linked to **${user.name}**. Admins can now run /update on you.`);
}

async function handleUpdate(interaction) {
  const targetUser = interaction.options.getUser('member') || interaction.user;
  const link = links[targetUser.id];

  if (!link) {
    return interaction.editReply(
      `${targetUser.username} isn't verified yet. They need to run /verify with their Roblox username first.`
    );
  }

  const guild = interaction.guild;
  const member = await guild.members.fetch(targetUser.id);
  const info = await getRankById(link.robloxId);
  const result = await syncDiscordRoles(guild, member, info.rank);

  const bracketText = result.desiredBracket
    ? `role ${result.desiredBracket}`
    : 'no rank role (below rank 10)';

  return interaction.editReply(
    `Synced **${member.user.username}** with **${link.robloxName}** (${info.roleName}, rank ${info.rank}).\n` +
      `Target: ${bracketText}. Added ${result.added}, removed ${result.removed} rank role(s).`
  );
}

client.on('interactionCreate', async interaction => {
  // ---- Slash commands ----
  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === 'promo') {
      return interaction.showModal(buildRankModal('promo_modal', 'Promote Roblox User'));
    }

    if (interaction.commandName === 'demote') {
      return interaction.showModal(buildRankModal('demote_modal', 'Demote Roblox User'));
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

client.login(TOKEN);

// Health-check web server for Render
const port = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('promo bot is running');
  })
  .listen(port, () => console.log(`Health check listening on ${port}`));
