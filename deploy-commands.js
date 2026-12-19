// Registers /promo, /demote, /verify, and /update with Discord.
// Run after changing commands: npm run deploy
// Needs TOKEN and CLIENT_ID. Add GUILD_ID to register instantly in one server.

const { REST, Routes, SlashCommandBuilder } = require('discord.js');

const TOKEN = process.env.TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;

if (!TOKEN || !CLIENT_ID) {
  throw new Error('TOKEN and CLIENT_ID environment variables are required');
}

const commands = [
  new SlashCommandBuilder()
    .setName('promo')
    .setDescription('Promote a Roblox user one rank in the group')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('demote')
    .setDescription('Demote a Roblox user one rank in the group')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('verify')
    .setDescription('Link your Discord account to your Roblox account')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('update')
    .setDescription('Sync a verified member’s Discord rank roles to their Roblox rank')
    .addUserOption(option =>
      option
        .setName('member')
        .setDescription('Member to update (defaults to you)')
        .setRequired(false)
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName('activity-log')
    .setDescription('Log what a Roblox user did and how long they were online')
    .addStringOption(option =>
      option.setName('roblox_user').setDescription('Roblox username').setRequired(true).setMaxLength(20)
    )
    .addStringOption(option =>
      option.setName('activity').setDescription('What they did').setRequired(true).setMaxLength(300)
    )
    .addStringOption(option =>
      option.setName('time_online').setDescription('Time online, hh:mm (example 01:30)').setRequired(true).setMaxLength(5)
    )
    .toJSON(),
];

const rest = new REST().setToken(TOKEN);

(async () => {
  const route = GUILD_ID
    ? Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID)
    : Routes.applicationCommands(CLIENT_ID);

  await rest.put(route, { body: commands });
  console.log(
    GUILD_ID
      ? 'Registered /promo, /demote, /verify, /update to the guild.'
      : 'Registered /promo, /demote, /verify, /update globally (can take up to an hour).'
  );
})().catch(err => {
  console.error(err);
  process.exit(1);
});
