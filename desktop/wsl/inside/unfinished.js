// How many runs in this system are neither done nor cancelled, over all projects. Asked before a new version
// of Hyperfactory replaces the system (src/contract.ts, TERMINAL_STATES). Anything unreadable is an error.
const { existsSync, readdirSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const projects = '/home/factory/projects';
let count = 0;
for (const name of existsSync(projects) ? readdirSync(projects) : []) {
  const file = `${projects}/${name}/data/factory.db`;
  if (!existsSync(file)) continue;
  const database = new DatabaseSync(file, { timeout: 10_000 });
  for (const row of database.prepare('SELECT data FROM runs').all()) {
    if (!['DONE', 'CANCELLED'].includes(JSON.parse(row.data).state)) count++;
  }
  database.close();
}
console.log(count);
