/**
 * The account logged in on this machine, for a mail program that runs as the same user: sendmail then needs
 * no name and no password. PigeonOS leaves the account ({ alias, keys }) in a file only that user can read,
 * at each login; anything that runs as them could sign as them already.
 *
 * Which user is at the other end of a connection from this machine is the kernel's to say (Linux:
 * /proc/net/tcp). Where it can't be told, the program has to log in.
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ESTABLISHED = '01';
const LOOPBACK = /(^|0000)0100007F$/; // 127.0.0.1 as the kernel writes it, also as an IPv4-mapped address

/** The user ID holding the socket 127.0.0.1:fromPort -> 127.0.0.1:toPort, or null. */
export function socketUser(fromPort, toPort, read = (f) => readFileSync(f, 'utf8')) {
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let table;
    try { table = read(file); } catch { continue; }
    for (const line of table.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 8 || f[3] !== ESTABLISHED) continue;
      const [from, fp] = f[1].split(':'); const [to, tp] = f[2].split(':');
      if (LOOPBACK.test(from) && LOOPBACK.test(to) && parseInt(fp, 16) === fromPort && parseInt(tp, 16) === toPort) return Number(f[7]);
    }
  }
  return null;
}

const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
/** Where PigeonOS leaves the logged-in account (Moove's copy of the login's hand-over). */
export const ACCOUNT_FILES = [path.join(config, 'pigeonos/account.json'), path.join(config, 'moove/account.json')];

/** The logged-in account { alias, keys }, or null. Read each time: another login changes it. */
export function loggedIn(files = ACCOUNT_FILES, uid = process.getuid?.()) {
  for (const file of files) {
    try {
      const s = statSync(file);
      // Ours, and nobody else's to read or write.
      if (s.uid !== uid || (s.mode & 0o077)) continue;
      const a = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof a.alias === 'string' && typeof a.keys?.pub === 'string' && typeof a.keys.priv === 'string') return { alias: a.alias.trim().toLowerCase(), keys: a.keys };
    } catch { /* not there, or not an account */ }
  }
  return null;
}
