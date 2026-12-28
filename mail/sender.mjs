/**
 * For mail programs on this machine (sendmail, neomutt, himalaya): takes their mail on this machine only
 * (127.0.0.1) and hands it to a mail bridge anywhere on the mesh (lib/over.mjs). A program run by the
 * user this runs as sends as the account logged in on PigeonOS, with no name or password (lib/here.mjs); any
 * other logs in with a PigeonIdP name and password. Keeps nothing: no mail, no password. README: "On any machine, over the mesh".
 */
import os from 'node:os';
import { SMTPServer } from 'smtp-server';
import { loggedIn, socketUser } from './lib/here.mjs';
import { startMesh } from './lib/mesh.mjs';
import { aliasOf, ownFrom } from './lib/mailtext.mjs';
import { openSender } from './lib/over.mjs';
import { submissionOptions } from './lib/submit.mjs';

const env = process.env;
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
const domain = (env.MAIL_SEND_DOMAIN ?? '').toLowerCase();
const port = Number(env.MAIL_SEND_PORT ?? 2587);
if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) { log('MAIL_SEND_DOMAIN is missing or not a domain: set it in .env'); process.exit(1); }
const bridgeAlias = env.MAIL_SEND_BRIDGE ?? `mail.${domain}`;

log(`Connecting to the mesh${env.MAIL_SIGNAL ? ` through ${env.MAIL_SIGNAL}` : ''}`);
const mesh = await startMesh({ signal: env.MAIL_SIGNAL || undefined, log, session: 'sender' });
const sender = await openSender({ mesh, bridgeAlias, log });

const server = new SMTPServer(submissionOptions({
  domain, host: 'localhost', tls: null, maxBytes: Number(env.MAIL_MAX_MB ?? 10) * 1024 * 1024, aliasOf, log,
  wrong: '5.7.8 Wrong name or password (your PigeonIdP account, as you log in to PigeonOS or Loft)',
  known(session) {
    if (!process.getuid || socketUser(session.remotePort, port) !== process.getuid()) return null;
    const me = loggedIn();
    return me && aliasOf(`${me.alias}@${domain}`, domain) ? { alias: me.alias, checked: { me } } : null;
  },
  check: (alias, password) => sender.login(alias, password),
  send: async (alias, raw, rcpt, login) => {
    const r = await sender.send(login, ownFrom(raw, `${alias}@${domain}`, os.hostname()), rcpt);
    log(`out: ${raw.length} bytes: ${r.error ?? `${r.delivered.length} delivered, ${r.failed.length} failed, ${r.later} later`}`);
    return r;
  },
}));
server.on('error', (e) => {
  if (e.code === 'EACCES' || e.code === 'EADDRINUSE') { log(`Port ${port} can't be used (${e.code}): set MAIL_SEND_PORT in .env`); process.exit(1); }
  log(`SMTP: ${e.message}`);
});
server.listen(port, '127.0.0.1', () => log(`Mail programs on this machine can send as name@${domain}: 127.0.0.1 port ${port}${loggedIn() ? `; without a login, as ${loggedIn().alias}, who is logged in here` : ''}`));

const stop = async () => { log('Stopping'); server.close(); await sender.close(); await mesh.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
