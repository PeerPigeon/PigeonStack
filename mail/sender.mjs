/**
 * For mail programs on this machine (sendmail, neomutt, himalaya): takes their mail on this machine only
 * (127.0.0.1) and hands it to a mail bridge anywhere on the mesh (lib/over.mjs). The login is the person's
 * account name and password, as they log in to PigeonOS with. Keeps nothing: no mail, no password. README: "On any machine, over the mesh".
 */
import { SMTPServer } from 'smtp-server';
import { startMesh } from './lib/mesh.mjs';
import { aliasOf } from './lib/mailtext.mjs';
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
  check: (alias, password) => sender.login(alias, password),
  send: async (_alias, raw, rcpt, login) => {
    const r = await sender.send(login, raw, rcpt);
    log(`out: ${raw.length} bytes: ${r.error ?? `${r.delivered.length} delivered, ${r.failed.length} failed, ${r.later} later`}`);
    return r;
  },
}));
server.on('error', (e) => {
  if (e.code === 'EACCES' || e.code === 'EADDRINUSE') { log(`Port ${port} can't be used (${e.code}): set MAIL_SEND_PORT in .env`); process.exit(1); }
  log(`SMTP: ${e.message}`);
});
server.listen(port, '127.0.0.1', () => log(`Mail programs on this machine can send as name@${domain}: 127.0.0.1 port ${port}`));

const stop = async () => { log('Stopping'); server.close(); await sender.close(); await mesh.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
