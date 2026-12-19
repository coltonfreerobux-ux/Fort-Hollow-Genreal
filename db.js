// Stores Discord <-> Roblox links, sticky roles, and warnings in a Postgres database (Neon).
// Reads the connection string from DATABASE_URL, or NEON if that's the name you used in Render.

const { Pool } = require('pg');

// Accepts the bare connection string or a pasted snippet like psql 'postgresql://...'.
function extractConnectionString(raw) {
  const match = String(raw || '').match(/postgres(?:ql)?:\/\/[^\s'"`]+/);
  return match ? match[0] : '';
}
const CONNECTION_STRING = extractConnectionString(process.env.DATABASE_URL || process.env.NEON);
if (!CONNECTION_STRING) {
  throw new Error('DATABASE_URL (or NEON) environment variable is missing');
}

const pool = new Pool({
  connectionString: CONNECTION_STRING,
  ssl: { rejectUnauthorized: false }, // Neon requires SSL
});

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS links (
      discord_id TEXT PRIMARY KEY,
      roblox_id BIGINT NOT NULL,
      roblox_name TEXT NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sticky_roles (
      discord_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      PRIMARY KEY (discord_id, role_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_logs (
      id BIGSERIAL PRIMARY KEY,
      roblox_name TEXT NOT NULL,
      activity TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      logged_by_id TEXT NOT NULL,
      logged_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS warnings (
      id SERIAL PRIMARY KEY,
      discord_id TEXT NOT NULL,
      moderator_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

// ---- Roblox links ----

async function getLink(discordId) {
  const result = await pool.query(
    'SELECT roblox_id, roblox_name FROM links WHERE discord_id = $1',
    [discordId]
  );
  const row = result.rows[0];
  return row ? { robloxId: Number(row.roblox_id), robloxName: row.roblox_name } : null;
}

async function setLink(discordId, robloxId, robloxName) {
  await pool.query(
    `INSERT INTO links (discord_id, roblox_id, roblox_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (discord_id)
     DO UPDATE SET roblox_id = EXCLUDED.roblox_id, roblox_name = EXCLUDED.roblox_name`,
    [discordId, robloxId, robloxName]
  );
}

async function deleteLink(discordId) {
  await pool.query('DELETE FROM links WHERE discord_id = $1', [discordId]);
}

// ---- Sticky roles ----

async function getStickyRoles(discordId) {
  const result = await pool.query('SELECT role_id FROM sticky_roles WHERE discord_id = $1', [discordId]);
  return result.rows.map(r => r.role_id);
}

async function addSticky(discordId, roleId) {
  await pool.query(
    'INSERT INTO sticky_roles (discord_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [discordId, roleId]
  );
}

// Returns true if a sticky entry was removed.
async function removeSticky(discordId, roleId) {
  const result = await pool.query(
    'DELETE FROM sticky_roles WHERE discord_id = $1 AND role_id = $2',
    [discordId, roleId]
  );
  return result.rowCount > 0;
}

// ---- Warnings ----

async function addWarning(discordId, moderatorId, reason) {
  await pool.query(
    'INSERT INTO warnings (discord_id, moderator_id, reason) VALUES ($1, $2, $3)',
    [discordId, moderatorId, reason]
  );
}

// Newest first, up to `limit` rows, plus the total count.
async function getWarnings(discordId, limit = 10) {
  const rows = await pool.query(
    `SELECT moderator_id, reason, created_at FROM warnings
     WHERE discord_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [discordId, limit]
  );
  const count = await pool.query('SELECT COUNT(*)::int AS n FROM warnings WHERE discord_id = $1', [discordId]);
  return { items: rows.rows, total: count.rows[0].n };
}

// ---- Activity log ----

async function addActivity(entry) {
  await pool.query(
    `INSERT INTO activity_logs (roblox_name, activity, minutes, logged_by_id, logged_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [entry.robloxName, entry.activity, entry.minutes, entry.loggedById, entry.loggedBy]
  );
}

module.exports = {
  init,
  addActivity,
  getLink,
  setLink,
  deleteLink,
  getStickyRoles,
  addSticky,
  removeSticky,
  addWarning,
  getWarnings,
};
