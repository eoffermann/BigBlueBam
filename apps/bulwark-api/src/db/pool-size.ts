// The size of each bulwark-api postgres.js pool (the write pool, and the read pool when
// DATABASE_READ_URL is set). Its own module, with no imports, so the extraction cap
// (lib/extraction-slots.ts) is sized from the same number the pools are built with and the unit
// tests can read it without opening a connection (#450, the bastion-api #201 pattern).
export const DB_POOL_MAX = 20;
