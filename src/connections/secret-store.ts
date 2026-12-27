/**
 * API keys on Linux, in the system's own key store (GNOME Keyring, KWallet) through `secret-tool`. The key goes
 * in on stdin. `secret-tool` says little: a locked store looks like an empty one to `lookup`, and `clear` leaves
 * locked items, so everything is asked with `search` and every change is read back.
 */
import { existsSync } from 'node:fs';
import type { ProviderId } from '../contract.ts';
import { run } from '../engine/process.ts';
import { oneAtATime } from './keychain.ts';
import type { Keychain } from './keychain.ts';

const SERVICE = 'factory-app';
const TIMEOUT_MS = 30_000;

/** Why the key store cannot answer, in words that are safe to show. */
export class KeyStoreError extends Error {
  /** A key is saved, but cannot be read now. */
  saved: boolean;
  constructor(message: string, saved = false) {
    super(message);
    this.saved = saved;
  }
}

const MISSING = 'Keys are kept only in this computer\'s key store, and the program for it is not installed: install the package libsecret-tools.';
const UNREACHABLE = 'No key store answers. Start or unlock one (GNOME Keyring or KWallet) in your desktop session, then try again.';
const MANY = 'The key store holds more than one key for this provider, and which is meant cannot be told: remove the key here and save it again.';
const LOCKED = 'The key store is locked. Unlock it (in "Passwords and Keys", or by logging in to your desktop again), then try again.';

export function openSecretStore({ secretTool, cwd }: { secretTool: string; cwd: string }): Keychain {
  const attributes = (provider: ProviderId) => ['service', SERVICE, 'provider', provider];
  function call(args: string[], input?: string) {
    if (!existsSync(secretTool)) throw new KeyStoreError(MISSING);
    // What it prints is read, so it must not be translated.
    return run([secretTool, ...args], { cwd, env: { LC_ALL: 'C' }, keepStdout: true, signal: AbortSignal.timeout(TIMEOUT_MS), ...(input === undefined ? {} : { input }) });
  }

  /** The saved key, or null when none is. */
  async function read(provider: ProviderId): Promise<string | null> {
    const { exitCode, stdout } = await call(['search', '--all', ...attributes(provider)]);
    if (exitCode !== 0) throw new KeyStoreError(UNREACHABLE);
    // Each item begins with a line like "[/1]". One of several could be any key, and it would go to the provider.
    if ((stdout.match(/^\[\//gm)?.length ?? 0) > 1) throw new KeyStoreError(MANY, true);
    const key = /^secret = (.+)$/m.exec(stdout)?.[1];
    if (key !== undefined) return key;
    // An item that is listed without its secret is locked.
    if (/^\[/m.test(stdout)) throw new KeyStoreError(LOCKED, true);
    return null;
  }

  const inTurn = oneAtATime();
  return {
    read,
    has: async (provider) => (await read(provider)) !== null,
    save: (provider, key) => inTurn(async () => {
      const { log } = await call(['store', `--label=Hyperfactory: ${provider} API key`, ...attributes(provider)], key);
      if ((await read(provider)) === key) return;
      throw new KeyStoreError(/locked/i.test(log) ? LOCKED : 'The key could not be saved. Check that a key store is set up and unlocked.');
    }),
    remove: (provider) => inTurn(async () => {
      await call(['clear', ...attributes(provider)]);
      if ((await read(provider)) !== null) throw new KeyStoreError('The key could not be removed from the key store.');
    }),
  };
}
