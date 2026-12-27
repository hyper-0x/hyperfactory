// How many runs in this system are neither done nor cancelled, over all projects. Asked before a new version
// of Hyperfactory replaces the system (src/contract.ts, TERMINAL_STATES). Anything unreadable is an error.
const { existsSync, readdirSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const projects = '/home/factory/projects';
let count = 0;
for (const name of existsSync(projects) ? readdirSync(projects) : []) {
  const file = `${projects}/${name}/data/factory.db`;
  if (!existsSync(file)) continue;
  // A running service holds its database for itself (src/store/store.ts).
  let rows;
  try {
    const database = new DatabaseSync(file, { timeout: 2000 });
    rows = database.prepare('SELECT data FROM runs').all();
    database.close();
  } catch (error) {
    if (error.errcode !== 5) throw error; // 5: SQLITE_BUSY
    console.log('open');
    process.exit(0);
  }
  for (const row of rows) if (!['DONE', 'CANCELLED'].includes(JSON.parse(row.data).state)) count++;
}
console.log(count);
