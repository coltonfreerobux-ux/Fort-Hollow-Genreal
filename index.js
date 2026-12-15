// Discord bot: /promo opens a form for a Roblox username and promotes that user one rank.
// Run on Render as a Web Service (it also serves a small health-check page, which Render needs).

const http = require('http');
const {
  Client,
  GatewayIntentBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
} = require('discord.js');
const { promoteUser } = require('./roblox');

const TOKEN = process.env.TOKEN;
if (!TOKEN) throw new Error('TOKEN environment variable is missing');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once('ready', c => {
  console.log(`Logged in as ${c.user.tag}`);
});

client.on('interactionCreate', async interaction => {
  // /promo -> show the form
  if (interaction.isChatInputCommand() && interaction.commandName === 'promo') {
    const modal = new ModalBuilder()
      .setCustomId('promo_modal')
      .setTitle('Promote Roblox User');

    const usernameInput = new TextInputBuilder()
      .setCustomId('username')
      .setLabel('Roblox username')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('Example: Builderman')
      .setMinLength(3)
      .setMaxLength(20)
      .setRequired(true);

    modal.addComponents(new ActionRowBuilder().addComponents(usernameInput));
    return interaction.showModal(modal);
  }

  // Form submitted -> promote the user
  if (interaction.isModalSubmit() && interaction.customId === 'promo_modal') {
    await interaction.deferReply({ flags: 64 }); // 64 = only you see the reply

    const username = interaction.fields.getTextInputValue('username').trim();

    try {
      const result = await promoteUser(username);
      await interaction.editReply(
        `Promoted **${result.name}** from **${result.oldRole}** to **${result.newRole}**.`
      );
    } catch (err) {
      console.error('Promotion failed:', err);
      await interaction.editReply(`Promotion failed: ${err.message}`);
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
