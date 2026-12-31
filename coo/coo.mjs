#!/usr/bin/env node
/** coo: chat in the terminal over the PeerPigeon mesh (README.md). */
import readline from 'node:readline';
import { DEFAULT_NAME, isInvite, makeInvite, openConfig } from './lib/config.mjs';
import { cleanName, line, MAX_TEXT } from './lib/text.mjs';

const HELP = `coo: chat in the terminal, over the PeerPigeon mesh

  coo                       chat in the current room
  coo room                  the rooms here
  coo room <name>           go to a room; a new one is made, private, with an invite to share
  coo room <invite>         join a room with its invite
  coo invite                show the current room's invite (whoever has it can read and write there)
  coo leave <name>          forget a room on this device
  coo network [name]        show or change the network rooms are in
  coo org                   organizations: not built yet
  coo login [name]          sign in with PigeonIdP (Loft, Chess, Jot and PigeonOS use the same account)
  coo logout                go back to being a guest
  coo name <name>           the name a guest is shown with
  coo whoami                who and where you are
  coo send <text>           say one thing to whoever is there now (or: echo hello | coo send)
  coo listen [-n 1] [-t 60] show what is said from now on, until Ctrl+C, that many messages or seconds

Nothing is kept. A message reaches the people in the room at that moment and nobody later.

While chatting, the same words with a slash: /room /invite /network /org /login /logout /name /whoami /help /quit
COO_RELAY=wss://... uses that relay.
`;
const config = openConfig();
const tty = process.stdin.isTTY && process.stdout.isTTY;
const dim = (s) => (process.stderr.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const note = (s) => process.stderr.write(`${dim(s)}\n`);
const fail = (s, code = 1) => { process.stderr.write(`coo: ${s}\n`); process.exit(code); };

// werift and the relay client write their own notes: they would land in the middle of the chat.
if (!process.env.COO_DEBUG) for (const k of ['log', 'info', 'warn', 'error', 'debug']) console[k] = () => {};
process.on('unhandledRejection', (e) => { if (process.env.COO_DEBUG) process.stderr.write(`${e?.stack ?? e}\n`); });

const load = () => Promise.all([import('./lib/mesh.mjs'), import('./lib/room.mjs')]).then(([mesh, room]) => ({ ...mesh, ...room }));

function needRoom() {
  const room = config.current();
  if (!room) fail(`you're in no room yet. Make one: coo room <name>. Or join one: coo room <invite>`);
  return room;
}

/** The commands that only read or change settings: [lines to show, whether the chat has to join again]. */
async function setting(cmd, args) {
  const s = config.settings();
  switch (cmd) {
    case 'room': {
      if (!args[0]) {
        const rooms = config.rooms();
        return [rooms.length ? rooms.map((r) => `${r.room === s.room ? '*' : ' '} ${r.room}`) : ['No rooms yet: coo room <name> makes one'], false];
      }
      const r = isInvite(args[0]) ? config.join(args[0]) : config.useRoom(args[0].toLowerCase());
      const out = [`Room ${r.room}, network ${r.network}`];
      if (r.made && !isInvite(args[0])) out.push('Made just now, private. To let someone in, send them this, privately:', `coo room ${makeInvite(r)}`);
      return [out, true];
    }
    case 'invite': { const r = config.current(); return [r ? [`coo room ${makeInvite(r)}`] : ["You're in no room yet: coo room <name>"], false]; }
    case 'leave': return [[args[0] && config.leave(args[0]) ? `Room ${args[0]} is forgotten on this device. To come back you need its invite.` : 'Which room? coo leave <name>'], !!args[0]];
    case 'network': {
      if (!args[0]) return [[`Network ${s.network}`], false];
      config.setNetwork(args[0].toLowerCase());
      const now = config.settings();
      return [[`Network ${now.network}, ${now.room ? `room ${now.room}` : 'no room in it yet: coo room <name>'}`], true];
    }
    case 'org': return [['Organizations are not built yet. When they are, a room will be in enterprise : organization : network : room.'], false];
    case 'name': {
      if (!args[0]) return [['coo name <name>'], false];
      const name = config.setName(args.join(' '));
      const me = await config.me();
      return [[me.alias ? `Signed in as ${me.alias}, so that is the name shown; ${name} is for when you are a guest` : `Shown as ${name === DEFAULT_NAME ? name : `${name} (guest)`}`], true];
    }
    case 'logout': config.logout(); return [['Signed out: a guest now'], true];
    case 'whoami': {
      const me = await config.me();
      return [[me.alias ? `${me.alias}, signed in with PigeonIdP` : `${me.name}, a guest (coo login signs in)`, `Network ${s.network}, room ${s.room ?? 'none'}`, 'Organization none (not built yet)'], false];
    }
    default: return null;
  }
}

/** One line typed without showing it. */
function secret(prompt) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { // coo login name < file
      let all = '';
      process.stdin.on('data', (d) => { all += d; }).on('end', () => resolve(all.split(/\r?\n/)[0]));
      return;
    }
    process.stderr.write(prompt);
    const was = process.stdin.isRaw;
    let text = '';
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
    const end = (value) => { process.stdin.off('data', on); process.stdin.setRawMode(was ?? false); process.stdin.pause(); process.stderr.write('\n'); resolve(value); };
    const on = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') return end(text);
        if (c === '\u0003' || c === '\u0004') return end(null);
        if (c === '\u007f' || c === '\b') text = [...text].slice(0, -1).join(''); else if (c >= ' ') text += c;
      }
    };
    process.stdin.on('data', on);
  });
}

const askLine = (q) => new Promise((resolve) => { const rl = readline.createInterface({ input: process.stdin, output: process.stderr }); let a = null; rl.on('close', () => resolve(a)); rl.question(q, (t) => { a = t; rl.close(); }); });

/** Signs in: true when it did. */
async function login(name) {
  const here = config.machineAccount();
  if (here && (!name || name.toLowerCase() === here.alias)) { config.useMachineAccount(); note(`Signed in as ${here.alias}, the account logged in on this computer`); return true; }
  const alias = cleanName(name || (process.stdin.isTTY ? await askLine('PigeonIdP name: ') : '')).toLowerCase();
  if (!alias) { note('coo login <name>'); return false; }
  const password = await secret(`Password for ${alias}: `);
  if (!password) { note('Not signed in'); return false; }
  const { connect, openAccount } = await load();
  const mesh = await connect({ say: note });
  try {
    const r = await openAccount(mesh, alias, password);
    if (r.error) { note(r.error); return false; }
    config.saveAccount(r.alias, JSON.parse(JSON.stringify(r.keys)));
    config.remember(r.alias, r.keys);
    note(`Signed in as ${r.alias}`);
    return true;
  } finally { await mesh.close(); }
}

async function enter({ onMessage, onHere }) {
  const room = needRoom();
  const me = await config.me();
  const { connect, openRoom } = await load();
  const mesh = await connect({ room, say: note });
  const chat = openRoom({ mesh, room, me, config, onMessage, onHere });
  return { room, me, chat, async leave() { await chat.settled(); await mesh.close(); } };
}

async function send(args) {
  let text = args.join(' ');
  if (!text) {
    if (process.stdin.isTTY) fail('send what? coo send <text>', 64);
    for await (const c of process.stdin.setEncoding('utf8')) text += c;
  }
  if (text.length > MAX_TEXT) fail(`a message is at most ${MAX_TEXT} characters`, 64);
  if (!text.trim()) fail('nothing to send', 64);
  const at = await enter({ onMessage: () => {} });
  const got = await at.chat.send(text, 25_000);
  if (got) process.stdout.write(`${line({ mine: true, name: at.me.name, text: text.trimEnd() })}\n`);
  else note('Nobody was in the room, so nobody got it');
  await at.leave();
  return got ? 0 : 75;
}

async function listen(args) {
  const number = (flag) => { const i = args.indexOf(flag); return i < 0 ? 0 : Math.max(1, Number(args[i + 1]) || 1); };
  const most = number('-n');
  const seconds = number('-t');
  let shown = 0;
  let stop;
  const stopped = new Promise((resolve) => { stop = resolve; });
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const at = await enter({ onMessage: (m) => { if (most && shown >= most) return; process.stdout.write(`${line(m)}\n`); if (++shown === most) stop(); } });
  if (seconds) setTimeout(stop, seconds * 1000).unref();
  await stopped;
  // The last one's sender still has to hear that it was got.
  await new Promise((r) => setTimeout(r, 300));
  await at.leave();
  return most && shown < most ? 75 : 0;
}

async function chat() {
  needRoom();
  for (;;) if (!(await session())) return 0;
}

/** In a room until /quit (false) or something changes that means joining again (true). */
async function session() {
  let rl = null;
  let signIn = null; // /login: the name given with it
  // Above the line being typed, which stays as it was.
  const above = (text, out = process.stdout) => {
    if (rl && tty) { readline.clearLine(process.stdout, 0); readline.cursorTo(process.stdout, 0); }
    out.write(`${text}\n`);
    if (rl && tty) rl.prompt(true);
  };
  const at = await enter({
    onMessage: (m) => above(line(m)),
    onHere: (yes) => above(dim(yes ? 'Someone is here' : 'Nobody else is here now'), process.stderr),
  });
  above(dim(`Room ${at.room.room}, as ${at.me.name}${at.me.alias ? '' : ' (guest)'}. Nothing said here is kept. /help lists the commands`), process.stderr);
  rl = readline.createInterface({ input: process.stdin, output: tty ? process.stdout : undefined, terminal: !!tty, prompt: `> ${at.me.name}: ` });
  let sending = Promise.resolve();
  const again = await new Promise((resolve) => {
    let done = false;
    let busy = Promise.resolve();
    const end = (v) => { if (!done) { done = true; resolve(v); } };
    rl.on('SIGINT', () => end(false));
    rl.on('close', () => { void busy.then(() => end(false)); }); // what was typed before the end still goes
    process.once('SIGTERM', () => end(false));
    const handle = async (typed) => {
      if (done) return;
      if (/^\/[a-z]+(\s|$)/.test(typed)) {
        const [cmd, ...args] = typed.slice(1).trim().split(/\s+/);
        if (cmd === 'quit' || cmd === 'exit') return end(false);
        if (cmd === 'help') above(HELP.trimEnd(), process.stderr);
        else if (cmd === 'login') { signIn = args[0] ?? ''; return end(true); }
        else {
          const r = await setting(cmd, args).catch((e) => [[e.message], false]);
          if (!r) above(`No such command: /${cmd}`, process.stderr);
          else {
            above(r[0].join('\n'), process.stderr);
            if (r[1]) return end(!!config.current());
          }
        }
        if (tty) rl.prompt();
        return;
      }
      if (typed.trim()) {
        if (typed.length > MAX_TEXT) above(`Not sent: a message is at most ${MAX_TEXT} characters`, process.stderr);
        else {
          if (!tty) process.stdout.write(`${line({ mine: true, name: at.me.name, text: typed })}\n`);
          sending = Promise.all([sending, at.chat.send(typed).then((got) => { if (!got) above(dim('Nobody else was here, so nobody got that'), process.stderr); }, (e) => above(`Not sent: ${e.message}`, process.stderr))]);
        }
      }
      if (tty) rl.prompt();
    };
    rl.on('line', (typed) => { busy = busy.then(() => handle(typed)); });
    if (tty) rl.prompt();
  });
  await sending;
  const live = rl; rl = null; live.close();
  await at.leave();
  if (signIn !== null) await login(signIn).catch((e) => note(e.message));
  return again;
}

const [cmd, ...args] = process.argv.slice(2);
try {
  let code = 0;
  if (!cmd) code = await chat();
  else if (['help', '-h', '--help'].includes(cmd)) process.stdout.write(HELP);
  else if (cmd === 'login') code = (await login(args[0])) ? 0 : 1;
  else if (cmd === 'send') code = await send(args);
  else if (cmd === 'listen') code = await listen(args);
  else {
    const r = await setting(cmd, args);
    if (!r) fail(`no such command: ${cmd} (coo help)`, 64);
    process.stdout.write(`${r[0].join('\n')}\n`);
  }
  process.exit(code);
} catch (e) { fail(e.message); }
