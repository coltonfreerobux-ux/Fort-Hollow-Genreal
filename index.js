// Discord bot:
//   /verify    - gives a "Verify with Roblox" button. Roblox login links the account.
//   /unverify  - unlinks your own account
//   /update    - sync a verified member's Discord roles to their Roblox group rank
//   /promo, /demote - form: promote or demote a Roblox user one rank (HQ and Leadership only)
//   /modaccept, /modpromotion - form: accept a join request into the mod group, or promote a mod-group member
//                  (Leadership or the mod-group role only)
//   /sticky, /unsticky - keep a role on a member so /update never removes it (admins only)
//   Moderation - kick, ban, unban, timeout, untimeout, warn, warnings, purge, slowmode,
//                lock, unlock, raidmode (Moderators and Admins)
//   Anti-raid  - join-spike detection, raid mode, and anti-spam timeouts
// /update also sets Mod (rank above 5) and Admin (rank above 10) from the mod group rank.
// Sticky roles are never removed by /update.
// Every action is logged to LOG_CHANNEL_ID.
// Runs on Render as a Web Service. It also serves the Roblox sign-in callback at the root URL.

const http = require('http');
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
const {
  promoteUser,
  demoteUser,
  getRankById,
  getGroupRoles,
  getUserByName,
  acceptJoinRequest,
  setRankNumber,
  MAIN_GROUP_ID,
  MOD_GROUP_ID,
} = require('./roblox');
const { createVerifyLink, takeState, exchangeCodeForRobloxUser } = require('./oauth');
const {
  init: initDb,
  getLink,
  setLink,
  deleteLink,
  getStickyRoles,
  addSticky,
  removeSticky,
  addWarning,
  getWarnings,
  addActivity,
  setActivityMessage,
  setActivityStatus,
  getActivity,
} = require('./db');
const { commands } = require('./commands');

const TOKEN = process.env.TOKEN;
if (!TOKEN) throw new Error('TOKEN environment variable is missing');

const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || '1582212984724263104';

// Staff roles. Moderators and Admins can use mod commands. Admins can also use /sticky and /unsticky.
// /update sets these from the mod group rank.
const MOD_ROLE_ID = process.env.MOD_ROLE_ID || '1582503247459917956';
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID || '1582503335989215414';

// Role that can use /modaccept and /modpromotion, in addition to the Leadership role.
const MOD_GROUP_PERMISSION_ROLE_ID = '1582502020768731217';
const MOD_RANK_FOR_MOD_ROLE = 5; // mod group rank above this gets the Mod role
const MOD_RANK_FOR_ADMIN_ROLE = 10; // mod group rank above this gets the Admin role

// IA group: members with a rank above 5 and below 11 get the IA role and their exact IA group role.
const IA_GROUP_ID = Number(process.env.IA_GROUP_ID) || 825147054;
const IA_ROLE_NAME = '🏛️| IA';
const IA_RANK_MIN_EXCLUSIVE = 5;
const IA_RANK_MAX_EXCLUSIVE = 11;

// Special Weapons and Tactics group: rank above 5 gets the Discord role for the group's rank 5 role
// (|⚔️| SWAT) plus the Discord role for their own role in that group.
const NEW_GROUP_ID = 908545722;
const NEW_GROUP_BASE_RANK = 5;
const NEW_GROUP_MIN_EXCLUSIVE = 5;

// Verification roles. Verified is given on /verify and taken on /unverify.
// Unverified is given when someone joins and on /unverify, and taken when they verify.
const GUILD_ID = process.env.GUILD_ID || '';
const VERIFIED_ROLE_ID = '1582553949188399214';
const UNVERIFIED_ROLE_ID = '1582852955235950793';

// Main group abbreviations for nicknames. Keys are cleaned role names (see cleanRoleName).
const MAIN_RANK_ABV = {
  guest: 'GST',
  member: 'MBR',
  owner: 'OWN',
  'military personal': 'MPR',
  'private class 1': 'PC1',
  'private class 2': 'PC2',
  'private class 3': 'PC3',
  'private class 4': 'PC4',
  'private class 5': 'PC5',
  sergeant: 'SGT',
  officer: 'OFC',
  corporal: 'CPL',
  'staff sergeant': 'SSG',
  'military highranks': 'HRK',
  captain: 'CPT',
  major: 'MAJ',
  'division lead': 'DLD',
  'lieutenant colonel': 'LTC',
  colonel: 'COL',
  'military headquarters': 'MHQ',
  'brigadier general': 'BGN',
  'major general': 'MGN',
  'lieutenant general': 'LGN',
  general: 'GEN',
  leadership: 'LDR',
  'chief of staff': 'COS',
  developer: 'DEV',
  'project lead': 'PLD',
  admin: 'ADM',
  'co-owner': 'COW',
};

// Anti-raid and anti-spam settings
const JOIN_WINDOW_MS = 10_000; // look back 10 seconds
const JOIN_LIMIT = 8; // this many joins inside the window turns raid mode on
const RAID_MODE_MS = 15 * 60_000; // automatic raid mode lasts 15 minutes
const MIN_ACCOUNT_AGE_MS = 7 * 24 * 60 * 60_000; // during raid mode, accounts younger than this get kicked
const SPAM_WINDOW_MS = 5_000;
const SPAM_LIMIT = 6; // this many messages inside the window counts as spam
const SPAM_TIMEOUT_MS = 10 * 60_000;

// Discord role names used for the rank brackets. Matched after removing the emoji prefix.
const PERSONAL_ROLE = 'Military Personal'; // rank 10
const HIGHRANKS_ROLE = 'Military Highranks'; // rank 18
const DIVISION_LEAD_ROLE = 'Division Lead'; // rank 21
const HQ_ROLE = 'Military Headquarters'; // rank 25
const LEADERSHIP_ROLE = 'Leadership'; // rank 30
const BRACKET_ROLE_NAMES = [PERSONAL_ROLE, HIGHRANKS_ROLE, DIVISION_LEAD_ROLE, HQ_ROLE, LEADERSHIP_ROLE];

const COLOR_GOOD = 0x2ecc71;
const COLOR_BAD = 0xe74c3c;
const COLOR_MOD = 0x3498db;
const COLOR_WARN = 0xf1c40f;

// Roles a Roblox rank earns, on top of the exact-rank role.
//   11 to 17   -> Military Personal
//   18 to 20   -> Military Personal + Military Highranks
//   21 to 24   -> Military Personal + Division Lead
//   25 to 29   -> Military Personal + Military Headquarters
//   30 and up  -> Military Personal + Leadership
// Rank 10 and below get no bracket roles. Only one of the four bracket roles is ever assigned (the highest one reached).
function bracketRoleNamesFor(rank) {
  if (rank <= 10) return [];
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

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers, // needed for join events and member lookups
    GatewayIntentBits.GuildMessages, // needed for anti-spam (message content is not read)
  ],
});

client.once('ready', c => {
  console.log(`Logged in as ${c.user.tag}`);
});

function isStaff(member) {
  return member.roles.cache.has(MOD_ROLE_ID) || member.roles.cache.has(ADMIN_ROLE_ID);
}

function isAdmin(member) {
  return member.roles.cache.has(ADMIN_ROLE_ID);
}

// /modaccept and /modpromotion: Leadership role, or the mod group permission role.
function canUseModGroupCommands(member) {
  return (
    member.roles.cache.has(MOD_GROUP_PERMISSION_ROLE_ID) ||
    member.roles.cache.some(r => cleanRoleName(r.name) === 'leadership')
  );
}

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

// Posts an embed to the log channel. fields is an array of [name, value] pairs.
async function logEmbed(title, color, fields) {
  try {
    const channel = await client.channels.fetch(LOG_CHANNEL_ID);
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(color)
      .addFields(
        fields.map(([name, value]) => ({
          name,
          value: String(value || '-').slice(0, 1024),
          inline: true,
        }))
      )
      .setTimestamp();
    await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error('Failed to write to log channel:', err);
  }
}

async function logAction(action, targetName, oldRole, newRole, by) {
  await logEmbed(
    action === 'promote' ? 'Promotion' : 'Demotion',
    action === 'promote' ? COLOR_GOOD : COLOR_BAD,
    [
      ['Roblox user', targetName],
      ['Change', `${oldRole} -> ${newRole}`],
      ['By', by],
    ]
  );
}

// Makes the member's rank-related Discord roles match their Roblox rank.
//   - Military Personal at rank 10+
//   - a bracket role (Highranks, Division Lead, Headquarters, Leadership) for higher ranks
//   - the Discord role whose name matches their exact Roblox role
// Roles that don't belong to this system are left alone. Sticky roles are never removed.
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

  const stickyIds = new Set(await getStickyRoles(member.id));

  const toRemove = [...managedIds].filter(
    id => !desiredIds.has(id) && member.roles.cache.has(id) && !stickyIds.has(id)
  );
  const kept = [...managedIds].filter(
    id => !desiredIds.has(id) && member.roles.cache.has(id) && stickyIds.has(id)
  ).length;
  const toAdd = [...desiredIds].filter(id => !member.roles.cache.has(id));

  if (toRemove.length) await member.roles.remove(toRemove);
  if (toAdd.length) await member.roles.add(toAdd);

  return { addedIds: toAdd, removedIds: toRemove, kept, missing };
}

// Sets the Mod and Admin roles from the member's mod group rank, and gives them the Discord role
// matching their exact mod group role. Roles whose names also belong to the main group are left alone.
//   rank above 5  -> Mod role
//   rank above 10 -> Admin role (and Mod role)
async function syncModRoles(guild, member, modRank, modRoleName, modGroupRoleNames, mainGroupRoleNames) {
  await guild.roles.fetch();

  const mainKeys = new Set([...BRACKET_ROLE_NAMES, ...mainGroupRoleNames].map(cleanRoleName));
  const modKeys = new Set(modGroupRoleNames.map(cleanRoleName).filter(k => !mainKeys.has(k)));

  const idByKey = new Map();
  const modGroupIds = new Set();
  for (const role of guild.roles.cache.values()) {
    const key = cleanRoleName(role.name);
    if (!idByKey.has(key)) idByKey.set(key, role.id);
    if (modKeys.has(key)) modGroupIds.add(role.id);
  }

  const wanted = new Set();
  if (modRank > MOD_RANK_FOR_MOD_ROLE) wanted.add(MOD_ROLE_ID);
  if (modRank > MOD_RANK_FOR_ADMIN_ROLE) wanted.add(ADMIN_ROLE_ID);

  const missing = [];
  if (modRank > 0 && modRoleName) {
    const id = idByKey.get(cleanRoleName(modRoleName));
    if (id) wanted.add(id);
    else missing.push(modRoleName);
  }

  const stickyIds = new Set(await getStickyRoles(member.id));
  const candidates = new Set([...modGroupIds, MOD_ROLE_ID, ADMIN_ROLE_ID]);

  const toRemove = [...candidates].filter(
    id => !wanted.has(id) && member.roles.cache.has(id) && !stickyIds.has(id)
  );
  const toAdd = [...wanted].filter(id => !member.roles.cache.has(id));

  if (toRemove.length) await member.roles.remove(toRemove);
  if (toAdd.length) await member.roles.add(toAdd);

  return { addedIds: toAdd, removedIds: toRemove, missing };
}

// IA group sync.
//   rank 6 to 10: the IA role and the Discord role matching their exact IA group role.
//   rank 11 and up, and rank 5 and below: no roles from this group.
// Role names shared with the main or mod groups are left alone.
async function syncIaRoles(guild, member, grantIa, roleName, iaGroupRoleNames, otherGroupRoleNames) {
  await guild.roles.fetch();

  const otherKeys = new Set([...BRACKET_ROLE_NAMES, ...otherGroupRoleNames].map(cleanRoleName));
  const iaKey = cleanRoleName(IA_ROLE_NAME);
  const groupKeys = new Set(
    iaGroupRoleNames.map(cleanRoleName).filter(k => !otherKeys.has(k) && k !== iaKey)
  );

  const idByKey = new Map();
  const groupIds = new Set();
  for (const role of guild.roles.cache.values()) {
    const key = cleanRoleName(role.name);
    if (!idByKey.has(key)) idByKey.set(key, role.id);
    if (groupKeys.has(key)) groupIds.add(role.id);
  }
  const iaId = idByKey.get(iaKey);

  const wanted = new Set();
  const missing = [];
  if (grantIa) {
    if (iaId) wanted.add(iaId);
    else missing.push(IA_ROLE_NAME);
  }
  if (roleName) {
    const id = idByKey.get(cleanRoleName(roleName));
    if (id) wanted.add(id);
    else missing.push(roleName);
  }

  const stickyIds = new Set(await getStickyRoles(member.id));
  const candidates = new Set([...groupIds, ...(iaId ? [iaId] : [])]);

  const toRemove = [...candidates].filter(
    id => !wanted.has(id) && member.roles.cache.has(id) && !stickyIds.has(id)
  );
  const toAdd = [...wanted].filter(id => !member.roles.cache.has(id));

  if (toRemove.length) await member.roles.remove(toRemove);
  if (toAdd.length) await member.roles.add(toAdd);

  return { addedIds: toAdd, removedIds: toRemove, missing };
}

// Special Weapons and Tactics group sync.
//   rank above 5: the Discord role for the group's rank 5 role, and the Discord role for their own role.
//   rank 5 and below: neither. Roles shared with other groups are left alone.
async function syncNewGroupRoles(guild, member, rank, ownRoleName, baseRoleName, groupRoleNames, otherGroupRoleNames) {
  await guild.roles.fetch();

  const otherKeys = new Set([...BRACKET_ROLE_NAMES, ...otherGroupRoleNames].map(cleanRoleName));
  const groupKeys = new Set(groupRoleNames.map(cleanRoleName).filter(k => !otherKeys.has(k)));

  const idByKey = new Map();
  const groupIds = new Set();
  for (const role of guild.roles.cache.values()) {
    const key = cleanRoleName(role.name);
    if (!idByKey.has(key)) idByKey.set(key, role.id);
    if (groupKeys.has(key)) groupIds.add(role.id);
  }

  const wanted = new Set();
  const missing = [];
  if (rank > NEW_GROUP_MIN_EXCLUSIVE) {
    for (const name of [baseRoleName, ownRoleName]) {
      if (!name) continue;
      const id = idByKey.get(cleanRoleName(name));
      if (id) wanted.add(id);
      else missing.push(name);
    }
  }

  const stickyIds = new Set(await getStickyRoles(member.id));
  const toRemove = [...groupIds].filter(
    id => !wanted.has(id) && member.roles.cache.has(id) && !stickyIds.has(id)
  );
  const toAdd = [...wanted].filter(id => !member.roles.cache.has(id));

  if (toRemove.length) await member.roles.remove(toRemove);
  if (toAdd.length) await member.roles.add(toAdd);

  return { addedIds: toAdd, removedIds: toRemove, missing };
}

// Verified / Unverified roles. verified = true when someone links with /verify.
async function applyVerifiedRoles(discordId, verified) {
  try {
    const guild = GUILD_ID ? await client.guilds.fetch(GUILD_ID) : client.guilds.cache.first();
    const member = await guild.members.fetch(discordId);
    const addId = verified ? VERIFIED_ROLE_ID : UNVERIFIED_ROLE_ID;
    const removeId = verified ? UNVERIFIED_ROLE_ID : VERIFIED_ROLE_ID;
    await member.roles.add(addId);
    if (member.roles.cache.has(removeId)) await member.roles.remove(removeId);
  } catch (err) {
    console.error('Verified role update failed:', err.message);
  }
}

// Nickname style: "ABV|RobloxName". Falls back to the role name if the abbreviation isn't known.
function mainRankAbv(info) {
  if (info.rank === 0) return MAIN_RANK_ABV.guest;
  return MAIN_RANK_ABV[cleanRoleName(info.roleName)] || info.roleName;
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

// Syncs every role group for one verified member. Used by /update and the web panel.
async function syncMemberById(guild, discordId) {
  const link = await getLink(discordId);
  const member = await guild.members.fetch(discordId);
  // Verified members always get the Verified role (and lose Unverified) when /update runs.
  await applyVerifiedRoles(discordId, true);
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

  // Mod group: Mod and Admin roles, plus the Discord role for their exact mod group role.
  const modInfo = await getRankById(link.robloxId, MOD_GROUP_ID);
  const modGroupRoles = await getGroupRoles(MOD_GROUP_ID);
  const modResult = await syncModRoles(
    guild,
    member,
    modInfo.rank,
    modInfo.rank > 0 ? modInfo.roleName : null,
    modGroupRoles.map(r => r.name),
    groupRoleNames
  );

  // IA group: ranks 6 to 10 get the IA role and their exact IA role. Rank 11 and up get nothing from this group.
  const iaInfo = await getRankById(link.robloxId, IA_GROUP_ID);
  const iaGroupRoles = await getGroupRoles(IA_GROUP_ID);
  const inIaBand = iaInfo.rank > IA_RANK_MIN_EXCLUSIVE && iaInfo.rank < IA_RANK_MAX_EXCLUSIVE;
  const iaResult = await syncIaRoles(
    guild,
    member,
    inIaBand,
    inIaBand ? iaInfo.roleName : null,
    iaGroupRoles.map(r => r.name),
    [...groupRoleNames, ...modGroupRoles.map(r => r.name)]
  );

  // Special Weapons and Tactics group: rank above 5 gets the rank 5 role plus their own role.
  const newInfo = await getRankById(link.robloxId, NEW_GROUP_ID);
  const newGroupRoles = await getGroupRoles(NEW_GROUP_ID);
  const baseRole = newGroupRoles.find(r => r.rank === NEW_GROUP_BASE_RANK);
  const newResult = await syncNewGroupRoles(
    guild,
    member,
    newInfo.rank,
    newInfo.rank > 0 ? newInfo.roleName : null,
    baseRole ? baseRole.name : null,
    newGroupRoles.map(r => r.name),
    [...groupRoleNames, ...modGroupRoles.map(r => r.name), ...iaGroupRoles.map(r => r.name)]
  );

  const addedIds = [...new Set([...result.addedIds, ...modResult.addedIds, ...iaResult.addedIds, ...newResult.addedIds])];
  const removedIds = [...new Set([...result.removedIds, ...modResult.removedIds, ...iaResult.removedIds, ...newResult.removedIds])];
  const missing = [...result.missing, ...modResult.missing, ...iaResult.missing, ...newResult.missing];

  return {
    username: member.user.username,
    robloxName: link.robloxName,
    rankAbv: mainRankAbv(info),
    roleName: info.roleName,
    rank: info.rank,
    added: addedIds.length,
    removed: removedIds.length,
    addedIds,
    removedIds,
    missing,
  };
}

async function handleUpdate(interaction) {
  const targetUser = interaction.options.getUser('member') || interaction.user;
  const link = await getLink(targetUser.id);

  if (!link) {
    return interaction.editReply(
      `${targetUser.username} isn't verified yet. They need to run /verify first.`
    );
  }

  const r = await syncMemberById(interaction.guild, targetUser.id);
  const mention = ids => (ids.length ? ids.map(id => `<@&${id}>`).join(' ') : 'None');
  const embed = new EmbedBuilder()
    .setTitle(`Roles updated for ${r.username}`)
    .setColor(COLOR_GOOD)
    .addFields(
      { name: 'Rank | Username', value: `${r.rankAbv}|${r.robloxName}`, inline: false },
      { name: 'Roles added', value: mention(r.addedIds), inline: true },
      { name: 'Roles taken', value: mention(r.removedIds), inline: true }
    )
    .setTimestamp();
  if (r.missing.length) {
    embed.setFooter({ text: `No Discord role found for: ${r.missing.join(', ')}` });
  }

  // Role mentions are only in the embed fields. allowedMentions lets those mentions through.
  const pings = [...new Set([...r.addedIds, ...r.removedIds])];
  return interaction.editReply({
    embeds: [embed],
    allowedMentions: { roles: pings },
  });
}

// ---- Activity log ----
// Grey = unchecked, green = approved, red = denied.
const ACTIVITY_COLORS = { unchecked: 0x95a5a6, approved: 0x2ecc71, denied: 0xe74c3c };
const activityRetries = new Map(); // retry key -> { robloxUser, activity, time, expires }
const RETRY_TTL_MS = 15 * 60_000;

// Members can log their own linked account. Military Headquarters and Leadership can log for anyone.
function canLogForOthers(member) {
  return member.roles.cache.some(r => ['military headquarters', 'leadership'].includes(cleanRoleName(r.name)));
}

function formatMinutes(total) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function buildActivityEmbed(row) {
  const status = row.status || 'unchecked';
  const statusText = status === 'unchecked' ? 'UNCHECKED' : `${status.toUpperCase()} by ${row.reviewedBy}`;
  return new EmbedBuilder()
    .setTitle('Activity log')
    .setColor(ACTIVITY_COLORS[status])
    .addFields(
      { name: 'User', value: row.robloxName },
      { name: 'Activity', value: row.activity },
      { name: 'Time', value: formatMinutes(row.minutes) },
      { name: 'Logged by', value: row.loggedBy, inline: true },
      { name: 'Status', value: statusText, inline: true }
    )
    .setFooter({ text: `Log #${row.id}` })
    .setTimestamp(new Date(row.createdAt || Date.now()));
}

function buildActivityModal(prefill = {}) {
  const user = new TextInputBuilder()
    .setCustomId('username').setLabel('Username').setStyle(TextInputStyle.Short)
    .setMinLength(3).setMaxLength(20).setRequired(true).setPlaceholder('Example: Builderman');
  const activity = new TextInputBuilder()
    .setCustomId('activity').setLabel('Activity (what they did)').setStyle(TextInputStyle.Paragraph)
    .setMaxLength(300).setRequired(true);
  const time = new TextInputBuilder()
    .setCustomId('time').setLabel('Time online (HH:MM)').setStyle(TextInputStyle.Short)
    .setMinLength(5).setMaxLength(5).setRequired(true).setPlaceholder('HH:MM');
  if (prefill.robloxUser) user.setValue(prefill.robloxUser);
  if (prefill.activity) activity.setValue(prefill.activity);
  if (prefill.time) time.setValue(prefill.time);

  return new ModalBuilder()
    .setCustomId('activity_modal')
    .setTitle('Activity log')
    .addComponents(
      new ActionRowBuilder().addComponents(user),
      new ActionRowBuilder().addComponents(activity),
      new ActionRowBuilder().addComponents(time)
    );
}

// Form submit: check the time, check ownership, save, and post a grey log embed.
async function handleActivitySubmit(interaction) {
  const robloxUser = interaction.fields.getTextInputValue('username').trim();
  const activity = interaction.fields.getTextInputValue('activity').trim();
  const time = interaction.fields.getTextInputValue('time').trim();

  const match = time.match(/^(\d{2}):([0-5]\d)$/);
  if (!match) {
    // Discord can't check a field before submit, so reject and offer a button that reopens the form filled in.
    const key = crypto.randomBytes(6).toString('hex');
    activityRetries.set(key, { robloxUser, activity, time, expires: Date.now() + RETRY_TTL_MS });
    const button = new ButtonBuilder()
      .setCustomId(`activity_retry:${key}`)
      .setLabel('Fix time and resubmit')
      .setStyle(ButtonStyle.Primary);
    return interaction.reply({
      content: 'Time must be in HH:MM format, for example 01:30. Your other entries are kept.',
      components: [new ActionRowBuilder().addComponents(button)],
      flags: 64,
    });
  }

  await interaction.deferReply({ flags: 64 });
  try {
    const own = await getLink(interaction.user.id);
    const isOwn = own && own.robloxName.toLowerCase() === robloxUser.toLowerCase();
    if (!isOwn && !canLogForOthers(interaction.member)) {
      return interaction.editReply(
        'You can only log activity for your own linked Roblox account. Military Headquarters and Leadership can log for anyone.'
      );
    }

    const minutes = Number(match[1]) * 60 + Number(match[2]);
    const id = await addActivity({
      robloxName: robloxUser,
      activity,
      minutes,
      loggedById: interaction.user.id,
      loggedBy: interaction.user.tag,
    });

    const channel = await client.channels.fetch(LOG_CHANNEL_ID);
    const msg = await channel.send({
      embeds: [buildActivityEmbed({
        id, robloxName: robloxUser, activity, minutes,
        loggedBy: interaction.user.tag, status: 'unchecked', createdAt: new Date(),
      })],
    });
    await setActivityMessage(id, msg.id);
    return interaction.editReply(`Logged #${id} for **${robloxUser}** (${formatMinutes(minutes)} online).`);
  } catch (err) {
    console.error('Activity log failed:', err);
    return interaction.editReply(`Could not save the log: ${err.message}`);
  }
}

// "Fix time and resubmit" button: reopen the form with the earlier entries filled in.
async function handleActivityRetry(interaction) {
  const key = interaction.customId.slice('activity_retry:'.length);
  const entry = activityRetries.get(key);
  activityRetries.delete(key);
  if (!entry || entry.expires < Date.now()) {
    return interaction.reply({ content: 'That form expired. Run /activity-log again.', flags: 64 });
  }
  return interaction.showModal(buildActivityModal(entry));
}

// /approve and /deny: admin team only. Updates the record and recolors the log embed.
async function handleActivityReview(interaction, status) {
  if (!isAdmin(interaction.member)) {
    return interaction.reply({ content: 'Only the admin team can approve or deny logs.', flags: 64 });
  }
  const id = interaction.options.getInteger('log_id');
  const row = await getActivity(id);
  if (!row) {
    return interaction.reply({ content: `No log #${id}.`, flags: 64 });
  }

  await interaction.deferReply({ flags: 64 });
  await setActivityStatus(id, status, interaction.user.tag);

  let embedUpdated = false;
  if (row.logMessageId) {
    try {
      const channel = await client.channels.fetch(LOG_CHANNEL_ID);
      const msg = await channel.messages.fetch(row.logMessageId);
      await msg.edit({ embeds: [buildActivityEmbed({ ...row, status, reviewedBy: interaction.user.tag })] });
      embedUpdated = true;
    } catch (err) {
      console.error('Could not update log message:', err.message);
    }
  }
  const note = embedUpdated ? '' : ' The log message could not be found, so only the record changed.';
  return interaction.editReply(`Marked log #${id} ${status}.${note}`);
}

// ---- Sticky roles (admins only) ----

async function handleSticky(interaction, on) {
  const target = interaction.options.getMember('user');
  const role = interaction.options.getRole('role');
  if (!target) return interaction.reply({ content: "That user isn't in this server.", flags: 64 });

  if (!on) {
    const removed = await removeSticky(target.id, role.id);
    if (!removed) {
      return interaction.reply({ content: `**${role.name}** wasn't sticky on ${target.user.tag}.`, flags: 64 });
    }
    await logEmbed('Sticky role removed', COLOR_WARN, [
      ['Member', target.user.tag],
      ['Role', role.name],
      ['By', interaction.user.tag],
    ]);
    return interaction.reply({
      content: `**${role.name}** is no longer sticky on ${target.user.tag}. /update can manage it again.`,
      flags: 64,
    });
  }

  await addSticky(target.id, role.id);
  if (!target.roles.cache.has(role.id)) {
    await target.roles.add(role.id, `Sticky role set by ${interaction.user.tag}`);
  }
  await logEmbed('Sticky role set', COLOR_MOD, [
    ['Member', target.user.tag],
    ['Role', role.name],
    ['By', interaction.user.tag],
  ]);
  return interaction.reply({
    content: `**${role.name}** is now sticky on ${target.user.tag}. /update won't remove it.`,
    flags: 64,
  });
}

// ---- Moderation commands (Moderators and Admins) ----

const MOD_COMMANDS = new Set([
  'kick', 'ban', 'unban', 'timeout', 'untimeout', 'warn', 'warnings',
  'purge', 'slowmode', 'lock', 'unlock', 'raidmode',
]);

// Returns an error message if the command can't target this member, otherwise null.
function guardTarget(interaction, member) {
  if (member.id === interaction.user.id) return "You can't use this command on yourself.";
  if (member.id === client.user.id) return "Nice try.";
  if (isStaff(member)) return "You can't use this command on a Moderator or Admin.";
  return null;
}

async function handleModCommand(interaction) {
  const name = interaction.commandName;
  const by = interaction.user.tag;
  const reason = interaction.options.getString('reason') || 'No reason given';
  await interaction.deferReply({ flags: 64 });

  try {
    switch (name) {
      case 'kick': {
        const member = interaction.options.getMember('user');
        if (!member) return interaction.editReply("That user isn't in this server.");
        const err = guardTarget(interaction, member);
        if (err) return interaction.editReply(err);
        if (!member.kickable) return interaction.editReply("I can't kick that member. Check my role is higher than theirs.");
        await member.kick(`${reason} (by ${by})`);
        await logEmbed('Kick', COLOR_BAD, [['Member', member.user.tag], ['Reason', reason], ['By', by]]);
        return interaction.editReply(`Kicked ${member.user.tag}.`);
      }

      case 'ban': {
        const user = interaction.options.getUser('user');
        const days = interaction.options.getInteger('delete_days') || 0;
        const member = await interaction.guild.members.fetch(user.id).catch(() => null);
        if (member) {
          const err = guardTarget(interaction, member);
          if (err) return interaction.editReply(err);
          if (!member.bannable) return interaction.editReply("I can't ban that member. Check my role is higher than theirs.");
        }
        await interaction.guild.members.ban(user.id, {
          reason: `${reason} (by ${by})`,
          deleteMessageSeconds: days * 86400,
        });
        await logEmbed('Ban', COLOR_BAD, [
          ['User', user.tag],
          ['Reason', reason],
          ['Messages deleted', `${days} day(s)`],
          ['By', by],
        ]);
        return interaction.editReply(`Banned ${user.tag}.`);
      }

      case 'unban': {
        const userId = interaction.options.getString('user_id').trim();
        if (!/^\d{17,20}$/.test(userId)) return interaction.editReply('Give a valid Discord user ID (numbers only).');
        await interaction.guild.bans.remove(userId, `${reason} (by ${by})`);
        await logEmbed('Unban', COLOR_GOOD, [['User ID', userId], ['Reason', reason], ['By', by]]);
        return interaction.editReply(`Unbanned user ID ${userId}.`);
      }

      case 'timeout': {
        const member = interaction.options.getMember('user');
        if (!member) return interaction.editReply("That user isn't in this server.");
        const err = guardTarget(interaction, member);
        if (err) return interaction.editReply(err);
        if (!member.moderatable) return interaction.editReply("I can't timeout that member. Check my role is higher than theirs.");
        const minutes = interaction.options.getInteger('minutes');
        await member.timeout(minutes * 60_000, `${reason} (by ${by})`);
        await logEmbed('Timeout', COLOR_WARN, [
          ['Member', member.user.tag],
          ['Length', `${minutes} minute(s)`],
          ['Reason', reason],
          ['By', by],
        ]);
        return interaction.editReply(`Timed out ${member.user.tag} for ${minutes} minute(s).`);
      }

      case 'untimeout': {
        const member = interaction.options.getMember('user');
        if (!member) return interaction.editReply("That user isn't in this server.");
        if (!member.moderatable) return interaction.editReply("I can't change that member's timeout.");
        await member.timeout(null, `Timeout removed by ${by}`);
        await logEmbed('Timeout removed', COLOR_GOOD, [['Member', member.user.tag], ['By', by]]);
        return interaction.editReply(`Removed the timeout from ${member.user.tag}.`);
      }

      case 'warn': {
        const user = interaction.options.getUser('user');
        const member = interaction.options.getMember('user');
        if (member) {
          const err = guardTarget(interaction, member);
          if (err) return interaction.editReply(err);
        }
        const warnReason = interaction.options.getString('reason');
        await addWarning(user.id, interaction.user.id, warnReason);
        const { total } = await getWarnings(user.id, 1);
        try {
          await user.send(`You received a warning in the server: ${warnReason}`);
        } catch (dmErr) {
          console.error('Could not DM the warned user:', dmErr.message);
        }
        await logEmbed('Warning', COLOR_WARN, [
          ['Member', user.tag],
          ['Reason', warnReason],
          ['Total warnings', total],
          ['By', by],
        ]);
        return interaction.editReply(`Warned ${user.tag}. They now have ${total} warning(s).`);
      }

      case 'warnings': {
        const user = interaction.options.getUser('user');
        const { items, total } = await getWarnings(user.id, 10);
        if (!total) return interaction.editReply(`${user.tag} has no warnings.`);
        const lines = items.map(w => {
          const when = Math.floor(new Date(w.created_at).getTime() / 1000);
          return `<t:${when}:d> by <@${w.moderator_id}>: ${w.reason}`;
        });
        return interaction.editReply(
          `**${user.tag}** has ${total} warning(s). Last ${items.length}:\n${lines.join('\n')}`
        );
      }

      case 'purge': {
        const amount = interaction.options.getInteger('amount');
        const deleted = await interaction.channel.bulkDelete(amount, true);
        await logEmbed('Purge', COLOR_MOD, [
          ['Channel', `<#${interaction.channelId}>`],
          ['Deleted', deleted.size],
          ['By', by],
        ]);
        return interaction.editReply(
          `Deleted ${deleted.size} message(s). Discord skips messages older than 14 days.`
        );
      }

      case 'slowmode': {
        const seconds = interaction.options.getInteger('seconds');
        await interaction.channel.setRateLimitPerUser(seconds, `Set by ${by}`);
        await logEmbed('Slowmode', COLOR_MOD, [
          ['Channel', `<#${interaction.channelId}>`],
          ['Seconds', seconds],
          ['By', by],
        ]);
        return interaction.editReply(seconds ? `Slowmode set to ${seconds} second(s).` : 'Slowmode is off.');
      }

      case 'lock': {
        await interaction.channel.permissionOverwrites.edit(
          interaction.guild.roles.everyone,
          { SendMessages: false },
          { reason: `Locked by ${by}` }
        );
        await logEmbed('Channel locked', COLOR_WARN, [['Channel', `<#${interaction.channelId}>`], ['By', by]]);
        return interaction.editReply('Channel locked.');
      }

      case 'unlock': {
        await interaction.channel.permissionOverwrites.edit(
          interaction.guild.roles.everyone,
          { SendMessages: null },
          { reason: `Unlocked by ${by}` }
        );
        await logEmbed('Channel unlocked', COLOR_GOOD, [['Channel', `<#${interaction.channelId}>`], ['By', by]]);
        return interaction.editReply('Channel unlocked.');
      }

      case 'raidmode': {
        const enabled = interaction.options.getBoolean('enabled');
        raidModeUntil = enabled ? Infinity : 0;
        await logEmbed('Raid mode ' + (enabled ? 'ON' : 'OFF'), enabled ? COLOR_BAD : COLOR_GOOD, [
          ['Set by', by],
          ['Effect', enabled ? 'New accounts under 7 days old are kicked until turned off' : 'Normal joins allowed'],
        ]);
        return interaction.editReply(
          enabled ? 'Raid mode is on. Turn it off with /raidmode enabled:false.' : 'Raid mode is off.'
        );
      }
    }
  } catch (err) {
    console.error(`/${name} failed:`, err);
    return interaction.editReply(`Failed: ${err.message}`);
  }
}

// ---- Anti-raid and anti-spam ----

// 0 = off, Infinity = turned on by a mod, otherwise the time an automatic raid mode ends.
let raidModeUntil = 0;
function isRaidModeOn() {
  return Date.now() < raidModeUntil;
}

const recentJoins = [];

client.on('guildMemberAdd', async member => {
  const now = Date.now();
  recentJoins.push(now);
  while (recentJoins.length && now - recentJoins[0] > JOIN_WINDOW_MS) recentJoins.shift();

  if (!isRaidModeOn() && recentJoins.length >= JOIN_LIMIT) {
    raidModeUntil = now + RAID_MODE_MS;
    await logEmbed('Raid detected', COLOR_BAD, [
      ['Joins', `${recentJoins.length} in ${JOIN_WINDOW_MS / 1000}s`],
      ['Action', 'Raid mode on for 15 minutes. New accounts under 7 days old are kicked.'],
    ]);
  }

  const accountAge = now - member.user.createdTimestamp;
  if (isRaidModeOn() && accountAge < MIN_ACCOUNT_AGE_MS) {
    try {
      await member.kick('Anti-raid: account too new during raid mode');
      await logEmbed('Anti-raid kick', COLOR_BAD, [
        ['Member', member.user.tag],
        ['Account age', `${Math.floor(accountAge / 3_600_000)} hour(s)`],
      ]);
      return;
    } catch (err) {
      console.error('Anti-raid kick failed:', err.message);
    }
  }

  // New members get Unverified. Someone who is already linked to a Roblox account gets Verified instead.
  try {
    const linked = await getLink(member.id);
    await member.roles.add(linked ? VERIFIED_ROLE_ID : UNVERIFIED_ROLE_ID);
  } catch (err) {
    console.error('Join role failed:', err.message);
  }
});

const recentMessages = new Map(); // user ID -> timestamps of recent messages

setInterval(() => {
  const cutoff = Date.now() - SPAM_WINDOW_MS;
  for (const [userId, times] of recentMessages) {
    if (!times.some(t => t > cutoff)) recentMessages.delete(userId);
  }
}, 60_000).unref();

client.on('messageCreate', async message => {
  if (!message.guild || message.author.bot || !message.member) return;
  if (isStaff(message.member)) return;

  const now = Date.now();
  const times = (recentMessages.get(message.author.id) || []).filter(t => now - t < SPAM_WINDOW_MS);
  times.push(now);

  if (times.length < SPAM_LIMIT) {
    recentMessages.set(message.author.id, times);
    return;
  }

  recentMessages.delete(message.author.id);
  try {
    await message.member.timeout(SPAM_TIMEOUT_MS, 'Anti-spam: too many messages');
    await logEmbed('Anti-spam timeout', COLOR_WARN, [
      ['Member', message.author.tag],
      ['Length', '10 minutes'],
      ['Channel', `<#${message.channelId}>`],
    ]);
  } catch (err) {
    console.error('Anti-spam timeout failed:', err.message);
  }
});

// ---- Interactions ----

client.on('interactionCreate', async interaction => {
  // ---- Form and button interactions for /activity-log ----
  if (interaction.isModalSubmit() && interaction.customId === 'activity_modal') {
    return handleActivitySubmit(interaction);
  }
  if (interaction.isButton() && interaction.customId.startsWith('activity_retry:')) {
    return handleActivityRetry(interaction);
  }

  // ---- Slash commands ----
  if (interaction.isChatInputCommand()) {
    const name = interaction.commandName;

    if (name === 'activity-log') {
      return interaction.showModal(buildActivityModal());
    }
    if (name === 'approve') return handleActivityReview(interaction, 'approved');
    if (name === 'deny') return handleActivityReview(interaction, 'denied');

    if (name === 'promo' || name === 'demote') {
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

      const isPromo = name === 'promo';
      return interaction.showModal(
        buildRankModal(
          isPromo ? 'promo_modal' : 'demote_modal',
          isPromo ? 'Promote Roblox User' : 'Demote Roblox User'
        )
      );
    }

    if (name === 'verify') {
      await interaction.deferReply({ flags: 64 });
      try {
        return await handleVerify(interaction);
      } catch (err) {
        console.error('Verify failed:', err);
        return interaction.editReply(`Verification failed: ${err.message}`);
      }
    }

    if (name === 'unverify') {
      const discordId = interaction.user.id;
      const existing = await getLink(discordId);
      if (!existing) {
        return interaction.reply({ content: "You're not verified, so there's nothing to unlink.", flags: 64 });
      }
      const oldName = existing.robloxName;
      await deleteLink(discordId);
      await applyVerifiedRoles(discordId, false);
      return interaction.reply({ content: `Unlinked **${oldName}**. Run /verify to link an account again.`, flags: 64 });
    }

    if (name === 'update') {
      // Public reply, so the role pings in the embed notify people. Ephemeral messages never ping.
      await interaction.deferReply();
      try {
        return await handleUpdate(interaction);
      } catch (err) {
        console.error('Update failed:', err);
        return interaction.editReply(`Update failed: ${err.message}`);
      }
    }

    if (name === 'modaccept' || name === 'modpromotion') {
      if (!canUseModGroupCommands(interaction.member)) {
        return interaction.reply({
          content: 'Only Leadership or the mod group role can use this command.',
          flags: 64,
        });
      }
      const isAccept = name === 'modaccept';
      return interaction.showModal(
        buildRankModal(
          isAccept ? 'modaccept_modal' : 'modpromotion_modal',
          isAccept ? 'Accept Into Mod Group' : 'Promote in Mod Group'
        )
      );
    }

    if (name === 'sticky' || name === 'unsticky') {
      if (!isAdmin(interaction.member)) {
        return interaction.reply({ content: 'Only Admins can use this command.', flags: 64 });
      }
      try {
        return await handleSticky(interaction, name === 'sticky');
      } catch (err) {
        console.error(`/${name} failed:`, err);
        return interaction.reply({ content: `Failed: ${err.message}`, flags: 64 });
      }
    }

    if (MOD_COMMANDS.has(name)) {
      if (!isStaff(interaction.member)) {
        return interaction.reply({ content: 'Only Moderators and Admins can use this command.', flags: 64 });
      }
      return handleModCommand(interaction);
    }
  }

  // ---- Mod group form submissions ----
  if (interaction.isModalSubmit() && (interaction.customId === 'modaccept_modal' || interaction.customId === 'modpromotion_modal')) {
    const isAccept = interaction.customId === 'modaccept_modal';
    await interaction.deferReply({ flags: 64 });
    const username = interaction.fields.getTextInputValue('username').trim();
    try {
      if (isAccept) {
        const user = await getUserByName(username);
        await acceptJoinRequest(user.id, MOD_GROUP_ID);
        await logEmbed('Mod group: accepted', COLOR_GOOD, [
          ['Roblox user', user.name],
          ['Group', MOD_GROUP_ID],
          ['By', interaction.user.tag],
        ]);
        await interaction.editReply(`Accepted **${user.name}** into the mod group.`);
      } else {
        const result = await promoteUser(username, MOD_GROUP_ID);
        await logEmbed('Mod group: promotion', COLOR_GOOD, [
          ['Roblox user', result.name],
          ['Change', `${result.oldRole} -> ${result.newRole}`],
          ['By', interaction.user.tag],
        ]);
        await interaction.editReply(
          `Promoted **${result.name}** in the mod group from **${result.oldRole}** to **${result.newRole}**.`
        );
      }
    } catch (err) {
      console.error(isAccept ? 'Mod accept failed:' : 'Mod promotion failed:', err);
      await interaction.editReply(`${isAccept ? 'Accept' : 'Promotion'} failed: ${err.message}`);
    }
    return;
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
    await applyVerifiedRoles(discordId, true);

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

// Called by the Roblox game when a player finishes Basic Training and presses Claim Rank.
// Sets their main-group rank to rank 11. Protected by the TRAINING_SECRET header.
async function handleTrainingClaim(req, res) {
  const sendJson = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.method !== 'POST') return sendJson(405, { ok: false, message: 'POST only' });

  const expected = process.env.TRAINING_SECRET || '';
  if (!expected) return sendJson(503, { ok: false, message: 'TRAINING_SECRET is not set on the bot' });

  const given = Buffer.from(String(req.headers['x-training-secret'] || ''));
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return sendJson(401, { ok: false, message: 'Bad secret' });
  }

  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10000) return sendJson(413, { ok: false, message: 'Body too large' });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return sendJson(400, { ok: false, message: 'Body must be JSON' });
  }

  const userId = Number(data.userId);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return sendJson(400, { ok: false, message: 'Bad userId' });
  }

  try {
    const result = await setRankNumber(userId, 11, MAIN_GROUP_ID);
    console.log(`Training claim for ${userId}: ${result.message}`);
    return sendJson(result.ok ? 200 : 400, result);
  } catch (err) {
    console.error('Training claim failed:', err);
    return sendJson(500, { ok: false, message: 'Rank change failed. Tell an admin.' });
  }
}

// ---- Training conclude: promote each trainee one rank and log the training ----
// Called by the Roblox game when an instructor concludes a training. Protected by TRAINING_SECRET.
async function promoteOneRank(userId) {
  const current = await getRankById(userId, MAIN_GROUP_ID);
  if (!current || current.rank === 0) {
    return { ok: false, message: 'not in the Military group' };
  }
  const roles = await getGroupRoles(MAIN_GROUP_ID);
  const next = roles
    .filter(r => r.rank > 0)
    .sort((a, b) => a.rank - b.rank)
    .find(r => r.rank > current.rank);
  if (!next) {
    return { ok: false, message: `already at the top rank (${current.roleName})` };
  }
  const result = await setRankNumber(userId, next.rank, MAIN_GROUP_ID);
  return result.ok
    ? { ok: true, message: `${current.roleName} -> ${next.name}` }
    : { ok: false, message: result.message };
}

async function handleTrainingConclude(req, res) {
  const sendJson = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.method !== 'POST') return sendJson(405, { ok: false, message: 'POST only' });

  const expected = process.env.TRAINING_SECRET || '';
  if (!expected) return sendJson(503, { ok: false, message: 'TRAINING_SECRET is not set on the bot' });

  const given = Buffer.from(String(req.headers['x-training-secret'] || ''));
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return sendJson(401, { ok: false, message: 'Bad secret' });
  }

  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20000) return sendJson(413, { ok: false, message: 'Body too large' });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return sendJson(400, { ok: false, message: 'Body must be JSON' });
  }
  if (!Array.isArray(data.trainees)) {
    return sendJson(400, { ok: false, message: 'trainees must be a list' });
  }

  const clip = (v, n = 100) => String(v ?? '').slice(0, n) || '-';
  const seen = new Set();
  const results = [];
  for (const t of data.trainees.slice(0, 50)) {
    const name = clip(t && t.name, 40);
    const userId = Number(t && t.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      results.push({ name, ok: false, message: 'bad user ID' });
      continue;
    }
    if (seen.has(userId)) continue;
    seen.add(userId);
    try {
      const r = await promoteOneRank(userId);
      results.push({ name, ok: r.ok, message: r.message });
    } catch (err) {
      console.error('Training promotion failed:', err);
      results.push({ name, ok: false, message: 'rank change failed' });
    }
  }

  const lines = results.map(r => `${r.name}: ${r.ok ? 'promoted' : 'not promoted'} (${r.message})`);
  await logEmbed('Training concluded', COLOR_WARN, [
    { name: 'Training name', value: clip(data.trainingName), inline: true },
    { name: 'Type', value: clip(data.trainingType), inline: true },
    { name: 'Training ID', value: clip(data.trainingId), inline: true },
    { name: 'Instructor', value: clip(data.instructor), inline: true },
    { name: 'Time started', value: clip(data.startedAt), inline: true },
    { name: 'Time concluded', value: clip(data.concludedAt), inline: true },
    { name: 'Trainees', value: (lines.join('\n') || 'None').slice(0, 1000) },
  ]);

  return sendJson(200, { ok: true, results });
}

initDb()
  .then(() => console.log('Database ready'))
  .catch(err => {
    console.error('Database setup failed:', err);
    process.exit(1);
  });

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
      const linked = await getLink(syncMatch[2]);
      if (!linked) return sendJson(res, 404, { error: 'That member has not linked with /verify' });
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

client.login(TOKEN);

// Web server: Render health check, plus the Roblox sign-in callback
const port = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://localhost');
    if (reqUrl.pathname.startsWith('/api/') || req.method === 'OPTIONS') {
      return handleApi(req, res, reqUrl);
    }
    if (req.url.split('?')[0] === '/training/claim') {
      return handleTrainingClaim(req, res);
    }
    if (req.url.split('?')[0] === '/training/conclude') {
      return handleTrainingConclude(req, res);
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
