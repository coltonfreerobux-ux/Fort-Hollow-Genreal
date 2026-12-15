// Roblox group helper: finds a user, reads their group rank, and moves them one rank up or down.

const GROUP_ID = 586354054;

// Your bot account's .ROBLOSECURITY cookie. Set as an environment variable, never in code.
const ROBLOX_COOKIE = process.env.ROBLOX_COOKIE;

let csrfToken = '';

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

// Returns { id, name, rank } for the group, or null if the user isn't in the group.
async function getUserGroupRole(userId) {
  const res = await fetch(`https://groups.roblox.com/v2/users/${userId}/groups/roles`);
  if (!res.ok) throw new Error(`group lookup failed (HTTP ${res.status})`);

  const data = await res.json();
  const entry = (data.data || []).find(g => g.group && g.group.id === GROUP_ID);
  return entry ? entry.role : null;
}

async function getGroupRoles() {
  const res = await fetch(`https://groups.roblox.com/v1/groups/${GROUP_ID}/roles`);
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

async function setUserRole(userId, roleId) {
  if (!ROBLOX_COOKIE) throw new Error('ROBLOX_COOKIE is not set on the server');

  const url = `https://groups.roblox.com/v1/groups/${GROUP_ID}/users/${userId}`;
  const send = () =>
    fetch(url, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `.ROBLOSECURITY=${ROBLOX_COOKIE}`,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ roleId }),
    });

  let res = await send();
  // Roblox answers the first write with a 403 and a fresh CSRF token. Retry once with it.
  if (res.status === 403 && res.headers.get('x-csrf-token')) {
    csrfToken = res.headers.get('x-csrf-token');
    res = await send();
  }
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`rank change failed (HTTP ${res.status}): ${body}`);
  }
}

async function changeRank(username, direction) {
  const user = await getUserByName(username);

  const current = await getUserGroupRole(user.id);
  if (!current) throw new Error(`${user.name} is not in the group`);

  const roles = await getGroupRoles();
  const next = findAdjacentRole(roles, current.rank, direction);
  if (!next) {
    const edge = direction === 'up' ? 'highest' : 'lowest';
    throw new Error(`${user.name} is already at the ${edge} rank (${current.name})`);
  }

  await setUserRole(user.id, next.id);
  return { name: user.name, oldRole: current.name, newRole: next.name };
}

function promoteUser(username) {
  return changeRank(username, 'up');
}

function demoteUser(username) {
  return changeRank(username, 'down');
}

// Current group rank for a username. Rank 0 means not in the group.
async function getRankByName(username) {
  const user = await getUserByName(username);
  const role = await getUserGroupRole(user.id);
  return {
    name: user.name,
    rank: role ? role.rank : 0,
    roleName: role ? role.name : 'Not in group',
  };
}

// The users API does not return the About text, so read the public profile page instead.
// Returns the page HTML, which contains the About section.
async function getProfilePage(userId) {
  const res = await fetch(`https://www.roblox.com/users/${userId}/profile`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`profile page lookup failed (HTTP ${res.status})`);
  return res.text();
}

// Group rank for a Roblox user ID. Rank 0 means not in the group.
async function getRankById(userId) {
  const role = await getUserGroupRole(userId);
  return {
    rank: role ? role.rank : 0,
    roleName: role ? role.name : 'Not in group',
  };
}

module.exports = {
  promoteUser,
  demoteUser,
  getRankByName,
  getUserByName,
  getProfilePage,
  getRankById,
  getGroupRoles,
};
