// Slash command definitions. Shared by deploy-commands.js (registers them) and index.js (handles them).

const { SlashCommandBuilder } = require('discord.js');

const reasonOption = o =>
  o.setName('reason').setDescription('Reason (shown in the log)').setRequired(false).setMaxLength(400);

const commands = [
  // ---- Roblox group ----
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
    .setName('unverify')
    .setDescription('Unlink your Roblox account from your Discord account')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('update')
    .setDescription('Sync a verified member’s Discord rank roles to their Roblox rank')
    .addUserOption(o => o.setName('member').setDescription('Member to update (defaults to you)').setRequired(false))
    .toJSON(),

  // ---- Mod group (Leadership or the mod-group role only) ----
  new SlashCommandBuilder()
    .setName('modaccept')
    .setDescription('Accept a Roblox user’s join request into the mod group')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('modpromotion')
    .setDescription('Promote a Roblox user one rank in the mod group')
    .toJSON(),

  // ---- Sticky roles (admins only) ----
  new SlashCommandBuilder()
    .setName('sticky')
    .setDescription('Keep a role on a member so /update never removes it (admins only)')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addRoleOption(o => o.setName('role').setDescription('Role to keep on this member').setRequired(true))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('unsticky')
    .setDescription('Let /update manage a sticky role again (admins only)')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addRoleOption(o => o.setName('role').setDescription('Role to release from this member').setRequired(true))
    .toJSON(),

  // ---- Moderation (Moderators and Admins) ----
  new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Kick a member from the server')
    .addUserOption(o => o.setName('user').setDescription('Member to kick').setRequired(true))
    .addStringOption(reasonOption)
    .toJSON(),

  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a user from the server')
    .addUserOption(o => o.setName('user').setDescription('User to ban').setRequired(true))
    .addStringOption(reasonOption)
    .addIntegerOption(o =>
      o.setName('delete_days').setDescription('Days of their messages to delete (0 to 7)')
        .setRequired(false).setMinValue(0).setMaxValue(7)
    )
    .toJSON(),

  new SlashCommandBuilder()
    .setName('unban')
    .setDescription('Unban a user by their Discord ID')
    .addStringOption(o => o.setName('user_id').setDescription('Discord user ID').setRequired(true))
    .addStringOption(reasonOption)
    .toJSON(),

  new SlashCommandBuilder()
    .setName('timeout')
    .setDescription('Stop a member from chatting for a set time')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addIntegerOption(o =>
      o.setName('minutes').setDescription('Minutes (1 to 40320)').setRequired(true).setMinValue(1).setMaxValue(40320)
    )
    .addStringOption(reasonOption)
    .toJSON(),

  new SlashCommandBuilder()
    .setName('untimeout')
    .setDescription('Remove a member’s timeout')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('warn')
    .setDescription('Warn a member (stored, and they get a DM)')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(400))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('warnings')
    .setDescription('Show a member’s last 10 warnings')
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('purge')
    .setDescription('Delete recent messages in this channel')
    .addIntegerOption(o =>
      o.setName('amount').setDescription('Messages to delete (1 to 100)').setRequired(true).setMinValue(1).setMaxValue(100)
    )
    .toJSON(),

  new SlashCommandBuilder()
    .setName('slowmode')
    .setDescription('Set slowmode in this channel (0 turns it off)')
    .addIntegerOption(o =>
      o.setName('seconds').setDescription('Seconds between messages (0 to 21600)').setRequired(true)
        .setMinValue(0).setMaxValue(21600)
    )
    .toJSON(),

  new SlashCommandBuilder()
    .setName('lock')
    .setDescription('Stop everyone from sending messages in this channel')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('unlock')
    .setDescription('Let everyone send messages in this channel again')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('raidmode')
    .setDescription('Turn raid mode on or off (kicks new accounts under 7 days old)')
    .addBooleanOption(o => o.setName('enabled').setDescription('On or off').setRequired(true))
    .toJSON(),
  new SlashCommandBuilder()
    .setName('activity-log')
    .setDescription('Open a form to log what a Roblox user did and how long they were online')
    .toJSON(),

  new SlashCommandBuilder()
    .setName('approve')
    .setDescription('Mark an activity log as approved (admins only)')
    .addIntegerOption(o => o.setName('log_id').setDescription('Log number from the log embed').setRequired(true).setMinValue(1))
    .toJSON(),

  new SlashCommandBuilder()
    .setName('deny')
    .setDescription('Mark an activity log as denied (admins only)')
    .addIntegerOption(o => o.setName('log_id').setDescription('Log number from the log embed').setRequired(true).setMinValue(1))
    .toJSON(),
];

module.exports = { commands };
