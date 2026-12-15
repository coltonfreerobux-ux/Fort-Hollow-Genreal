// Registers all slash commands with Discord (definitions live in commands.js).
// Run after changing commands: npm run deploy
// Needs TOKEN and CLIENT_ID. Add GUILD_ID to register instantly in one server.

const { REST, Routes } = require('discord.js');
const { commands } = require('./commands');

const TOKEN = process.env.TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;

if (!TOKEN || !CLIENT_ID) {
  throw new Error('TOKEN and CLIENT_ID environment variables are required');
}

const rest = new REST().setToken(TOKEN);

(async () => {
  const route = GUILD_ID
    ? Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID)
    : Routes.applicationCommands(CLIENT_ID);

  await rest.put(route, { body: commands });
  console.log(
    `Registered ${commands.length} commands ` +
      (GUILD_ID ? 'to the guild.' : 'globally (can take up to an hour).')
  );
})().catch(err => {
  console.error(err);
  process.exit(1);
});
