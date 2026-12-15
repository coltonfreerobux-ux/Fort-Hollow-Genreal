// Registers the /promo slash command with Discord.
// Run once (or again after changes): npm run deploy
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
];

const rest = new REST().setToken(TOKEN);

(async () => {
  const route = GUILD_ID
    ? Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID)
    : Routes.applicationCommands(CLIENT_ID);

  await rest.put(route, { body: commands });
  console.log(GUILD_ID ? 'Registered /promo to the guild.' : 'Registered /promo globally (can take up to an hour).');
})().catch(err => {
  console.error(err);
  process.exit(1);
});
