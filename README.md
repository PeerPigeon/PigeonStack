# PigeonStack

One command runs, on your own machine, a federated **FreeRTC relay** and a **PigeonFS** storage server for
[PeerPigeon](https://github.com/PeerPigeon/PeerPigeon) apps:

```
./pigeon up
```

AI agents: start with [AGENTS.md](AGENTS.md) (`./pigeon up --yes --local`, then `./pigeon check`).

**PigeonAI and Mail are not public repos yet.** PigeonStack has settings for a PigeonAI server and a mail
bridge, but both are off and neither is for general use until those repos are public.

- **Your relay.** It introduces peers on your network, and joins the public FreeRTC federation (through
  peer.ooo, decentralize.ooo and oooooooooooooooooooooooooooo.ooo) when it can be reached from the
  internet, so peers anywhere can reach the apps through it. It only passes signaling: it stores no
  messages and carries no streams.
- **Your storage server.** PigeonFS keeps rooms' records and files while nobody is online. It holds hashes
  and ciphertext only: it can't read what it keeps.
- **Everything in one place.** The repos, every service's data and the logs go in the folder or drive
  you pick.
- **Yours in the console.** [console.peerpigeon.io](https://console.peerpigeon.io) shows the relay and the
  storage server as yours, with their numbers, once you pair them with your account (below).

## Chat: coo

`coo` is a chat in the terminal, over the mesh, on machines with PigeonStack and without:

```
./pigeon coo room birds     make a private room; it prints an invite for the other device
./pigeon coo                chat in it
```

```
> coo: test message
< coo: test message
```

`>` went out, `<` came in. Nothing is kept: a message reaches whoever is in the room at that moment, encrypted, and is stored
nowhere. On a machine without PigeonStack (Node 22.5 or later) this installs the `coo` command:

```
npm install -g https://github.com/PeerPigeon/PigeonStack/archive/refs/heads/main.tar.gz
```

Rooms, networks, signing in with PigeonIdP and the rest: [coo/README.md](coo/README.md).

## How it runs

Everything runs on the machine itself, with Node, on macOS or Linux: no VM, no containers.

| Service | Port | Data |
| --- | --- | --- |
| FreeRTC relay, federated (`RELAY_FEDERATION`: `mesh` by default, the router is asked for nothing; `full` asks the router to open its ports with UPnP or NAT-PMP; `off` local only) | 8788 (ws); 9443/udp direct (`RELAY_DIRECT_PORT`); 8443 wss once named (`RELAY_TLS_PORT`) | `RELAY_DATA` |
| PigeonFS storage server | 5173 (its page); 9445-9564/udp browsers' connections (`PIGEONFS_ICE_PORTS`) | `PIGEONFS_DATA`, at most `PIGEONFS_MAX_GB` (10) |

By default the relay asks your router for nothing (`mesh`): it federates when other relays can reach it
as it is (a public address, or ports you forwarded), and otherwise serves your network while its peers
reach the rest of their rooms through the PeerPigeon mesh. `RELAY_FEDERATION=full` in `.env` has it ask the
router to open its ports. PigeonFS signals through the relay.

## Set up

Needs `git`, `curl`, `bash` and Node 22.5 or later (installed beside the repos with nvm if missing).

1. Clone this repo and start it:

   ```
   git clone https://github.com/PeerPigeon/PigeonStack && cd PigeonStack && ./pigeon up
   ```

   The first time, it asks for everything it needs, so there is nothing to edit (Enter takes the
   recommended answer). `./pigeon up --yes` asks nothing and takes the recommended answers; `--dir <folder>`
   says where everything goes; `--local` keeps it to this machine and its network (no federation, and the
   router is asked for nothing). It asks:
   - where to keep everything, and where the repos go;
   - whether to run a relay (recommended) and, if so, whether another PigeonStack already runs on this
     network (a router forwards a port to one machine, so the second takes 9444/udp and 8444);
   - whether to run PigeonFS (recommended), and the most it keeps (10 GB unless you say; 0 for no limit);
   - whether to run a PigeonAI server and a mail bridge: answer no (Enter), they are not public yet;
   - whether to pair it with your account once it is up (step 2);
   - whether to name the relay once it is up (step 3), and to start it by itself (step 4).

   It writes `.env` (change it later, then `./pigeon restart`), clones the repos of what runs, starts it, and
   ends with what is left for you (ports to open).

2. **Make them yours.**

   ```
   ./pigeon pair
   ```

   It opens a page on id.peer.ooo (on a machine with no screen, or over SSH, it prints the link to open on
   any device). Sign in there with a passkey, or your phone, and pick the account; then confirm in the
   terminal. The relay and PigeonFS now answer to that account: press **Refresh** in the console.
   (`./pigeon claim <account key>` does the same with the key the console shows under Relays → Add a relay.)

3. **Give the relay a name** (so the console, and any https page, can reach it over wss://):

   ```
   ./pigeon name
   ```

   This needs your own FreeRTC Worker on Cloudflare and a domain in the same account. It asks which, logs
   in to Cloudflare in your browser if needed, gets a Let's Encrypt certificate for
   `<relay id>.<your domain>` and restarts the relay. A minute or two later it federates under that name.

4. Start it by itself (optional): on macOS, whenever you log in; on Linux (a VPS, say), whenever the
   machine starts, as a systemd service (the system's when run as root, else yours, kept on without a login):

   ```
   ./pigeon autostart on
   ```

## On a VPS

Any Linux server with `git`, `curl` and `bash` runs it natively (Node 22.5 or later, installed with nvm next
to the repos if missing). A VPS has a public address and no router to ask, so open these in the
provider's firewall instead: TCP 8788 (the relay), UDP 9443 (browsers' direct connections), TCP 8443 (its
wss name, after `./pigeon name`) and, for its page, TCP 5173. Then `./pigeon up`: its first
run asks for the rest (pairing, name, autostart).

## Use

```
./pigeon check                   OK or FAIL for each service, and for a record one peer writes and a new
                                 peer reads back after the writer has left (exit 0 when all pass)
./pigeon status                  each service, the address on the network, the links
./pigeon logs [relay|pigeonfs]   follow a service's log
./pigeon update                  pull the repos and this one, restart
./pigeon restart                 restart the services
./pigeon down                    stop them
./pigeon pair                    the relay and PigeonFS become your account's (sign in on a web page)
./pigeon claim <key> | --remove  the same with the console's account key, or nobody's
./pigeon name [--domain d]       a name and certificate for the relay
./pigeon coo                     chat in the terminal (coo/README.md); on a machine without PigeonStack too
```

`./pigeon status` prints the links, for example:

```
Relay federation: direct, wss://3f2a9c1b7d4e8f60.example.com:8443/ws (open port, no tunnel)
Relay:          ws://192.168.1.20:8788/ws  (stats: http://192.168.1.20:8788/stats)
PigeonFS page:  https://192.168.1.20:5173/
```

To clear what PigeonFS keeps for an app (a game's tournaments, everyone's history, a whole room), use the
console: **Apps → the app → Stored data**. Cleared records are moved aside on the server, not deleted.

## If something is off

- **Which part is down:** `./pigeon check`.
- **A service keeps restarting:** `./pigeon logs <service>`.
- **Browsers on other networks can't link to PigeonFS** ("storage servers heard of: 1, connected: 0"): it
  asks the router to forward UDP 9445-9564 (UPnP / NAT-PMP) and says in its log whether it did. If not,
  forward that range to this machine by hand (on a server provider's machine: open it in the firewall and
  set `PIGEONFS_PUBLIC_IP`), then `./pigeon restart`.
- **Relay federation says "not in it":** the relay can't be reached from the internet. Set
  `RELAY_FEDERATION=full` in `.env` (it asks the router to open the ports), or forward TCP 8788 and UDP 9443
  to this machine by hand, then `./pigeon restart`.
- **The console doesn't list the relay as yours:** it needs a wss:// address (`./pigeon name`); an https page
  can't reach a plain ws:// one.

## Files

- `pigeon`: the command (macOS's own bash 3.2 runs it).
- `.env.example`: the settings, copied to `.env` the first time.
- `mail/`: the mail bridge (not public yet: off).
- `check-storage.mjs`: the two peers `./pigeon check` runs to write a record and read it back.
- `AGENTS.md`: the short path for AI agents.

## License

MIT
