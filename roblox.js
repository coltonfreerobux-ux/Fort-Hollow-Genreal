// Roblox group helper: finds a user, reads their group rank, moves them up or down, and accepts join requests.
// Every function takes a group ID. The default is the main group.

const MAIN_GROUP_ID = 586354054;
const MOD_GROUP_ID = Number(process.env.MOD_GROUP_ID) || 961752821;
const GROUP_ID = MAIN_GROUP_ID; // kept for the default arguments below

// Your bot account's .ROBLOSECURITY cookie. Set as an environment variable, never in code.
const ROBLOX_COOKIE = process.env.ROBLOX_COOKIE;

let csrfToken = '';

// Sends a write request to Roblox with the cookie and CSRF token.
// Roblox answers the first write with a 403 and a fresh CSRF token, so retry once with it.
async function robloxWrite(url, method, body) {
  if (!ROBLOX_COOKIE) throw new Error('ROBLOX_COOKIE is not set on the server');

  const send = () =>
    fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: `.ROBLOSECURITY=${ROBLOX_COOKIE}`,
        'X-CSRF-Token': csrfToken,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  let res = await send();
  if (res.status === 403 && res.headers.get('x-csrf-token')) {
    csrfToken = res.headers.get('x-csrf-token');
    res = await send();
  }
  return res;
}

async function getUserByName(username) {
  const res = await fetch('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
  });
  if (!res.ok) throw new Error(`username lookup failed (HTTP ${res.status})`);

  const data = await res.json();
  const user = data.data && data.data[0];
  if (!user) throw new Error(`no Roblox user named "${username}"`);
  return { id: user.id, name: user.name };
}

// Returns the user's role in the group ({ id, name, rank }), or null if they aren't in it.
async function getUserGroupRole(userId, groupId = GROUP_ID) {
  const res = await fetch(`https://groups.roblox.com/v2/users/${userId}/groups/roles`);
  if (!res.ok) throw new Error(`group lookup failed (HTTP ${res.status})`);

  const data = await res.json();
  const entry = (data.data || []).find(g => g.group && g.group.id === groupId);
  return entry ? entry.role : null;
}

async function getGroupRoles(groupId = GROUP_ID) {
  const res = await fetch(`https://groups.roblox.com/v1/groups/${groupId}/roles`);
  if (!res.ok) throw new Error(`role list failed (HTTP ${res.status})`);

  const data = await res.json();
  return data.roles || [];
}

// Next role up or down by rank number. Rank 0 is the guest role and is skipped.
function findAdjacentRole(roles, currentRank, direction) {
  const ordered = roles.filter(r => r.rank > 0).sort((a, b) => a.rank - b.rank);
  if (direction === 'up') {
    return ordered.find(r => r.rank > currentRank) || null;
  }
  const below = ordered.filter(r => r.rank < currentRank);
  return below.length ? below[below.length - 1] : null;
}

async function setUserRole(userId, roleId, groupId = GROUP_ID) {
  const res = await robloxWrite(
    `https://groups.roblox.com/v1/groups/${groupId}/users/${userId}`,
    'PATCH',
    { roleId }
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`rank change failed (HTTP ${res.status}): ${body}`);
  }
}

// Sets a group member to the role whose rank number is exactly rankNumber.
// Only moves someone who is in the group and currently below that rank.
async function setRankNumber(userId, rankNumber, groupId = GROUP_ID) {
  const current = await getUserGroupRole(userId, groupId);
  if (!current) {
    return { ok: false, message: 'You are not in the Fort Harlow Military group yet. Join the group first, then claim again.' };
  }
  if (current.rank >= rankNumber) {
    return { ok: false, message: `You are already ${current.name} (rank ${current.rank}), which is rank ${rankNumber} or higher.` };
  }

  const roles = await getGroupRoles(groupId);
  const target = roles.find(r => r.rank === rankNumber);
  if (!target) {
    return { ok: false, message: `The group has no role at rank ${rankNumber}. Tell an admin.` };
  }

  await setUserRole(userId, target.id, groupId);
  return {
    ok: true,
    message: `You have been ranked to ${target.name} (rank ${rankNumber}). The rank tag in game can take a few minutes to update.`,
    oldRole: current.name,
    newRole: target.name,
  };
}

// Moves a group member up to the next role above their current rank (one step up the role list).
// Returns { ok: false, message } when they are not in the group or already at the top.
async function promoteOneRank(userId, groupId = GROUP_ID) {
  const current = await getUserGroupRole(userId, groupId);
  if (!current) {
    return { ok: false, message: 'Not in the group.' };
  }

  const roles = await getGroupRoles(groupId);
  const next = findAdjacentRole(roles, current.rank, 'up');
  if (!next) {
    return { ok: false, message: `Already at the highest rank (${current.name}).` };
  }

  await setUserRole(userId, next.id, groupId);
  return {
    ok: true,
    message: `Promoted to ${next.name}.`,
    oldRole: current.name,
    newRole: next.name,
  };
}

async function changeRank(username, direction, groupId = GROUP_ID) {
  const user = await getUserByName(username);

  const current = await getUserGroupRole(user.id, groupId);
  if (!current) throw new Error(`${user.name} is not in the group`);

  const roles = await getGroupRoles(groupId);
  const next = findAdjacentRole(roles, current.rank, direction);
  if (!next) {
    const edge = direction === 'up' ? 'highest' : 'lowest';
    throw new Error(`${user.name} is already at the ${edge} rank (${current.name})`);
  }

  await setUserRole(user.id, next.id, groupId);
  return { name: user.name, oldRole: current.name, newRole: next.name };
}

function promoteUser(username, groupId = GROUP_ID) {
  return changeRank(username, 'up', groupId);
}

function demoteUser(username, groupId = GROUP_ID) {
  return changeRank(username, 'down', groupId);
}

// Accepts a pending join request for a Roblox user ID into the group.
async function acceptJoinRequest(userId, groupId) {
  const res = await robloxWrite(
    `https://groups.roblox.com/v1/groups/${groupId}/join-requests/users/${userId}`,
    'POST'
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`accept failed (HTTP ${res.status}): ${body}`);
  }
}

// Current group rank for a username. Rank 0 means not in the group.
async function getRankByName(username, groupId = GROUP_ID) {
  const user = await getUserByName(username);
  const role = await getUserGroupRole(user.id, groupId);
  return {
    name: user.name,
    rank: role ? role.rank : 0,
    roleName: role ? role.name : 'Not in group',
  };
}

// Group rank for a Roblox user ID. Rank 0 means not in the group.
async function getRankById(userId, groupId = GROUP_ID) {
  const role = await getUserGroupRole(userId, groupId);
  return {
    rank: role ? role.rank : 0,
    roleName: role ? role.name : 'Not in group',
  };
}

module.exports = {
  MAIN_GROUP_ID,
  MOD_GROUP_ID,
  promoteUser,
  demoteUser,
  acceptJoinRequest,
  getRankByName,
  getUserByName,
  getRankById,
  getGroupRoles,
  setRankNumber,
  promoteOneRank,
};
