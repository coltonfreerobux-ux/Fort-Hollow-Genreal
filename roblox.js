// Roblox group helper: looks up a user, finds their current group role,
// and moves them to the next role up in the group.

const GROUP_ID = 586354054;

// Your account's .ROBLOSECURITY cookie. Set as an environment variable, never in code.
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

async function getUserGroupRole(userId) {
  const res = await fetch(`https://groups.roblox.com/v2/users/${userId}/groups/roles`);
  if (!res.ok) throw new Error(`group lookup failed (HTTP ${res.status})`);

  const data = await res.json();
  const entry = (data.data || []).find(g => g.group && g.group.id === GROUP_ID);
  return entry ? entry.role : null; // { id, name, rank }
}

async function getGroupRoles() {
  const res = await fetch(`https://groups.roblox.com/v1/groups/${GROUP_ID}/roles`);
  if (!res.ok) throw new Error(`role list failed (HTTP ${res.status})`);

  const data = await res.json();
  return data.roles || [];
}

// The role with the smallest rank above the current one.
// Rank 0 is the guest role, so it is skipped.
function findNextRole(roles, currentRank) {
  const ordered = roles.filter(r => r.rank > 0).sort((a, b) => a.rank - b.rank);
  return ordered.find(r => r.rank > currentRank) || null;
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

async function promoteUser(username) {
  const user = await getUserByName(username);

  const current = await getUserGroupRole(user.id);
  if (!current) throw new Error(`${user.name} is not in the group`);

  const roles = await getGroupRoles();
  const next = findNextRole(roles, current.rank);
  if (!next) throw new Error(`${user.name} is already at the highest rank (${current.name})`);

  await setUserRole(user.id, next.id);
  return { name: user.name, oldRole: current.name, newRole: next.name };
}

module.exports = { promoteUser };
