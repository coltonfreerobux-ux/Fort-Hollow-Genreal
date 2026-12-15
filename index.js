// Discord bot:
//   /promo   - form: promote a Roblox user one rank up
//   /demote  - form: demote a Roblox user one rank down
//   /update  - sync a member's Discord rank roles to their Roblox group rank
// Every promotion and demotion is logged to LOG_CHANNEL_ID.
// Runs on Render as a Web Service (it also serves a health-check page, which Render needs).

const http = require('http');
const {
  Client,
  GatewayIntentBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  EmbedBuilder,
} = require('discord.js');
const { promoteUser, demoteUser, getRankByName } = require('./roblox');

const TOKEN = process.env.TOKEN;
if (!TOKEN) throw new Error('TOKEN environment variable is missing');

const GUILD_ID = process.env.GUILD_ID;
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || '1582212984724263104';

// Discord roles are matched by name: a role named "10", "18", "21", or "25".
const BRACKET_NAMES = ['10', '18', '21', '25'];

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
  for (const name of BRACKET_NAMES) {
    const role = guild.roles.cache.find(r => r.name === name);
    if (!role) throw new Error(`no Discord role named "${name}" in this server`);
    idByName[name] = role.id;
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

client.on('interactionCreate', async interaction => {
  // ---- Slash commands ----
  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === 'promo') {
      return interaction.showModal(buildRankModal('promo_modal', 'Promote Roblox User'));
    }

    if (interaction.commandName === 'demote') {
      return interaction.showModal(buildRankModal('demote_modal', 'Demote Roblox User'));
    }

    if (interaction.commandName === 'update') {
      await interaction.deferReply({ flags: 64 });
      try {
        const robloxName = interaction.options.getString('roblox', true).trim();
        const targetUser = interaction.options.getUser('member') || interaction.user;

        const guild = interaction.guild;
        const member = await guild.members.fetch(targetUser.id);

        const info = await getRankByName(robloxName);
        const result = await syncDiscordRoles(guild, member, info.rank);

        const bracketText = result.desiredBracket
          ? `role ${result.desiredBracket}`
          : 'no rank role (below rank 10)';

        await interaction.editReply(
          `Synced **${member.user.username}** with **${info.name}** (${info.roleName}, rank ${info.rank}).\n` +
            `Target: ${bracketText}. Added ${result.added}, removed ${result.removed} rank role(s).`
        );
      } catch (err) {
        console.error('Update failed:', err);
        await interaction.editReply(`Update failed: ${err.message}`);
      }
      return;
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
