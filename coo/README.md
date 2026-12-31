# coo

Chat in the terminal, over the PeerPigeon mesh.

```
> coo: test message
< coo: test message
```

`>` went out from here, `<` came in, also when it is your own account on another device. **Nothing is kept:** a message reaches the people in the room at that moment, and nobody
later. If nobody is there, coo says so and the message is gone.

## Start

With PigeonStack, in its folder (before `./pigeon up` works too):

```
./pigeon coo room birds
./pigeon coo
```

On a machine without PigeonStack (Node 22.5 or later):

```
npm install -g https://github.com/PeerPigeon/PigeonStack/archive/refs/heads/main.tar.gz
coo room birds
coo
```

npm 12 also needs `--allow-remote=root`. The same line updates it; `npm uninstall -g pigeonstack-coo` removes it.

`coo room birds` makes a private room and prints an invite. On the other device, `coo room <invite>` joins it.
**Whoever has the invite can read and write in the room**, so send it privately.

## Commands

| | |
| --- | --- |
| `coo` | chat in the current room |
| `coo room [name or invite]` | list the rooms here, go to one, make one, or join one |
| `coo invite` | the current room's invite |
| `coo leave <name>` | forget a room on this device |
| `coo network [name]` | the network rooms are in (`coo` unless you change it) |
| `coo org` | organizations: a placeholder, not built yet |
| `coo login [name]`, `coo logout` | sign in with PigeonIdP, or be a guest |
| `coo name <name>` | the name a guest is shown with |
| `coo whoami` | who and where you are |
| `coo send <text>` | say one thing to whoever is there now; `echo hello \| coo send` too. It waits up to 25 seconds for somebody. Exit code 0 when somebody got it, 75 when nobody did |
| `coo listen [-n 1] [-t 60]` | show what is said from now on, until Ctrl+C, that many messages, or that many seconds |

While chatting, the same words with a slash (`/room`, `/login`, `/quit`).

## Names

- **Signed in:** the PigeonIdP name, checked against the account. Where PigeonOS is logged in, coo uses that account with
  nothing to type.
- **A guest:** anyone can pick any name, so it is shown as `mike (guest)`. With no name it is `coo`.
- `dan (NOT this account)`: the message says it is from dan, and dan's key did not sign it.

## How it works

- **Relays** introduce people to each other: the one PigeonStack runs on this machine, and a public one for people
  elsewhere. A relay sees the network's name, but not the room's, nor any message. A PigeonStack kept to its own network
  (`--local`) keeps coo there too. `COO_RELAY=wss://...` uses only that one.
- **A message** goes straight to each person in the room over PeerPigeon's mesh, encrypted with AES-256-GCM under a key made
  from the room's secret, and signed by its sender with P-256 and ML-DSA-65 together (post-quantum). It is not broadcast, since
  PeerPigeon's peers remember recent broadcasts and give them to newcomers. No storage server and no disk ever has it.
- What someone's own terminal shows is theirs to keep or copy, as in any chat.
- **Storage servers** are used for one thing: looking up PigeonIdP accounts, to sign in and to check names.
- **Clocks:** a message more than 2 minutes off the reader's clock is dropped, so an old one can't be played again.
- **On this device:** `~/.config/coo`, readable by you only. After `coo login` it holds the account's keys, not the password;
  `coo logout` deletes them.

## Tests

`npm test` in PigeonStack's folder.
