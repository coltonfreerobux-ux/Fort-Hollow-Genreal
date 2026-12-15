// Roblox OAuth login for /verify.
// The user signs into Roblox on Roblox's own page, and Roblox sends them back to /callback
// with a code. The bot swaps that code for the user's Roblox ID. No bio code needed.

const crypto = require('crypto');

const CLIENT_ID = process.env.ROBLOX_CLIENT_ID;
const CLIENT_SECRET = process.env.ROBLOX_CLIENT_SECRET;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
// Redirect to the site root (no path), because Roblox's docs only show plain domain redirects.
const REDIRECT_URI = PUBLIC_URL;

// state -> { discordId, expires }. Ties each login to the Discord user who asked for it.
const states = new Map();
const STATE_TTL_MS = 10 * 60 * 1000;

function createVerifyLink(discordId) {
  if (!CLIENT_ID || !PUBLIC_URL) {
    throw new Error('ROBLOX_CLIENT_ID and PUBLIC_URL must be set on the server');
  }

  const state = crypto.randomBytes(16).toString('hex');
  states.set(state, { discordId, expires: Date.now() + STATE_TTL_MS });

  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid profile',
    response_type: 'code',
    state,
  });
  return `https://apis.roblox.com/oauth/v1/authorize?${params.toString()}`;
}

// Returns the Discord ID for a state and deletes it, so each link works once.
function takeState(state) {
  const entry = states.get(state);
  states.delete(state);
  if (!entry || entry.expires < Date.now()) return null;
  return entry.discordId;
}

async function exchangeCodeForRobloxUser(code) {
  const tokenRes = await fetch('https://apis.roblox.com/oauth/v1/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: REDIRECT_URI,
    }).toString(),
  });
  if (!tokenRes.ok) throw new Error(`token exchange failed (HTTP ${tokenRes.status})`);
  const { access_token: accessToken } = await tokenRes.json();

  const infoRes = await fetch('https://apis.roblox.com/oauth/v1/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!infoRes.ok) throw new Error(`userinfo failed (HTTP ${infoRes.status})`);
  const info = await infoRes.json();

  const robloxId = Number(info.sub);

  // Look up the current username from the ID.
  const userRes = await fetch(`https://users.roblox.com/v1/users/${robloxId}`);
  const user = userRes.ok ? await userRes.json() : {};

  return { robloxId, robloxName: user.name || info.preferred_username || String(robloxId) };
}

module.exports = { createVerifyLink, takeState, exchangeCodeForRobloxUser, PUBLIC_URL };
