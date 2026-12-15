// Stores Discord <-> Roblox links in a Postgres database (Neon).
// Reads the connection string from DATABASE_URL, or NEON if that's the name you used in Render.

const { Pool } = require('pg');

const CONNECTION_STRING = process.env.DATABASE_URL || process.env.NEON;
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
}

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

module.exports = { init, getLink, setLink, deleteLink };
