// Sets the database port in Paperclip's config file, or makes the file before the first start.
// Paperclip reads its database's port from its config file only, and keeps a file that is already there.
// Without one it takes the same fixed port at every start, where two of them, or another program, clash.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** False: the file is there but cannot be read. Then it is left as it is. */
export function setDatabasePort(folder: string, port: number): boolean {
  const home = join(folder, 'instances', 'default');
  const file = join(home, 'config.json');
  let config: any;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    // Before the first start: the folders its own setup would name, all inside ours.
    config = {
      $meta: { version: 1, updatedAt: new Date().toISOString(), source: 'onboard' },
      database: {
        embeddedPostgresDataDir: join(home, 'db'),
        backup: { retentionDays: 30, dir: join(home, 'data', 'backups') },
      },
      logging: { mode: 'file', logDir: join(home, 'logs') },
      server: { bind: 'loopback' },
      telemetry: { enabled: false },
      storage: { localDisk: { baseDir: join(home, 'data', 'storage') } },
      secrets: { localEncrypted: { keyFilePath: join(home, 'secrets', 'master.key') } },
    };
  }
  if (typeof config?.database !== 'object' || config.database === null) return false;
  config.database.embeddedPostgresPort = port;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return true;
}
