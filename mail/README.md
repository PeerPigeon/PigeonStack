# The mail bridge

> Not public yet. Mail is not a public repo yet, so this bridge is off in PigeonStack and not for general
> use.

`name@example.com` for everyone who turns it on in Loft's **Mail** app, working with the whole internet.

- **Between Loft accounts** mail never comes here: Mail seals it to the other person and puts it in their Mail
  inbox on the storage servers itself, end to end.
- **From the internet:** the bridge takes the message on port 25, checks the sender (SPF, DKIM, DMARC; it
  refuses what the sender's own domain says to refuse), and writes it into the person's Mail inbox on the
  storage servers, sealed to their account keys, before it tells the sender it has it. It keeps no copy.
- **To the internet:** Mail hands the bridge the message as an ordinary Loft message, signed by the person's
  account. The bridge checks it is theirs (From must be their own address), signs it for the domain (DKIM)
  and delivers it to each recipient's mail servers. A delivery put off by the other side is tried again for
  a day, in memory only; Mail is told how each recipient went.

The bridge is a PigeonIdP account like anyone's (`mail.example.com`, made the first time it runs), so Loft needs
nothing new: what goes between it and Mail is ordinary Loft app messages. It keeps only its own keys, the
names whose address is on, and the keys of the messages it has handled (no mail).

## Who gets an address

A PigeonIdP account is not enough. The bridge's admin, the account this PigeonStack was claimed for
(`./pigeon claim <account key>`), turns each name on in the PeerPigeon Console's **Mail** page, and can take
it back. Turning it on in Mail asks: the ask shows in the Console, and Mail says it is waiting. Taking one back
stops mail from outside reaching them, and their sending outside Loft, at once. Mail between Loft accounts
doesn't use the bridge. Who has an address is sealed to the bridge and the admin: the rooms show no names.

## Mail programs: sendmail, neomutt, himalaya and others

Anyone whose address is on can send from a mail program too.

What is sent always says the person's own address. A message with no `From` gets it; one that says it is from
somebody else is refused. This only sends: mail that comes in is read in Mail.

### On any machine, over the mesh

On the machine the mail program runs on, with PigeonStack there (no bridge, no Mail app settings, no port to
open, on any network):

```
./pigeon sendmail example.com
```

From then on, on PigeonOS, `sendmail` sends as the account that is logged in. No name, no password, no options, so
a script or an AI running as that user can send:

```
printf 'Subject: Hello\n\nHello\n' | sendmail someone@example.net
```

`./pigeon sendmail` puts a small script in place of BusyBox's `sendmail`, which asks for root once; without it, only
new terminals know where to send. PigeonOS versions with a `sendmail` of their own need none of this.

`mail/sender.mjs` takes the mail on `127.0.0.1` port `2587`, on that machine only. A program run by the user it
runs as needs no login: PigeonOS leaves the logged-in account in a file only that user can read, and the kernel
says whose connection it is. Programs run by other users, and accounts not logged in there, log in with a
PigeonIdP name and password; it opens the account with the password there, and the password never leaves the
machine. It signs the mail as the account, seals it to the bridge and puts it in the bridge's box on the storage servers; the bridge sends it, and
the program gets the bridge's answer. The storage servers see neither the mail nor who it is from. It keeps
nothing. A mail password (below) works there too, for a program that shouldn't be given the account's. `./pigeon sendmail off` turns it off.

For the logged-in account, neomutt needs `set smtp_url="smtp://127.0.0.1:2587/"` and the `set from` and `ssl`
lines below, and nothing else.

With a login, sendmail. This asks for the password, so it is in no history and no list of processes, as it would
be with `-ap`:

```
read -rsp 'Password: ' P; printf 'Subject: Hello\n\nHello\n' | sendmail -S 127.0.0.1:2587 -f ann@example.com -amLOGIN someone@example.net 4< <(printf 'ann\n%s\n' "$P")
```

neomutt (`neomuttrc`):

```
set from="ann@example.com"
set smtp_url="smtp://ann@127.0.0.1:2587/"
set ssl_starttls=no
set ssl_force_tls=no
```

It asks for the password.

himalaya 3 (`config.toml`):

```
[accounts.ann]
default = true
email = "ann@example.com"
smtp.server = "smtp://127.0.0.1:2587"
smtp.starttls = false
smtp.sasl.plain.username = "ann"
smtp.sasl.plain.password.raw = "PASSWORD"
```

### Straight to the bridge

Where there is no PigeonStack, a mail program can also log in to the bridge itself, with a **mail password**. In
Mail, **Mail programs** makes one: it is shown once, sends mail as that person and does nothing else, and can be
replaced or taken back there. The bridge keeps a salted hash of it. The account's own password is not taken
here, since the bridge would see it.

| | |
| --- | --- |
| Server | `mail.example.com` |
| Port | `587`, with STARTTLS (no login is taken without it) |
| Name | the person's name (`ann`) |
| Password | the mail password |

After 10 wrong logins from one address, none is looked at for 15 minutes.

sendmail:

```
printf 'Subject: Hello\n\nHello\n' | sendmail \
  -H 'openssl s_client -quiet -starttls smtp -connect mail.example.com:587' \
  -f ann@example.com -amPLAIN -auann -apMAIL_PASSWORD someone@example.net
```

neomutt (`neomuttrc`):

```
set from="ann@example.com"
set smtp_url="smtp://ann@mail.example.com:587/"
set smtp_pass="MAIL_PASSWORD"
set ssl_force_tls=yes
```

himalaya 3 (`config.toml`):

```
[accounts.ann]
default = true
email = "ann@example.com"
smtp.server = "smtp://mail.example.com:587"
smtp.starttls = true
smtp.sasl.plain.username = "ann"
smtp.sasl.plain.password.raw = "MAIL_PASSWORD"
```

The certificate the bridge makes for itself is not one these programs know. OpenSSL's `s_client` takes it as it
is; neomutt asks; himalaya needs a copy of `tls.crt` (from `MAIL_DATA`), named with `smtp.tls.cert`. A
certificate from a certificate authority, set with `MAIL_TLS_CERT` and `MAIL_TLS_KEY`, avoids that. From outside
this network the router must forward TCP 587 to this machine; inside it, this machine's own address works.

## Running it

PigeonStack starts it on this machine once `.env` has the Mail app's ID and your domain (the first
`./pigeon up` asks for both when you say yes to a mail bridge):

```
MAIL_APP=<the Mail app's ID in Loft>
MAIL_DOMAIN=example.com
MAIL_POSTMASTER=<the Loft name that gets postmaster@ and abuse@>
```

then `./pigeon update` (or `up`). `./pigeon status` says whether it runs; `./pigeon logs mail` follows it.

The first time, it makes its account, a DKIM key, and a certificate for STARTTLS, in `MAIL_DATA`
(`PigeonStack-mail` beside the repos), and writes the DNS records the domain needs to `dns.txt` there:

| Record | What it says |
| --- | --- |
| `example.com MX 10 mail.example.com` | where mail for the domain goes |
| `mail.example.com A <public address>` | this line's address (DNS only, never proxied) |
| `example.com TXT "v=spf1 mx -all"` | only the MX host sends the domain's mail |
| `pigeon1._domainkey.example.com TXT "v=DKIM1; k=rsa; p=…"` | the key the bridge signs with |
| `_dmarc.example.com TXT "v=DMARC1; p=none"` | what to do with mail that fails: nothing, while it starts |

The line also needs: port 25 forwarded by the router to this machine, the address's reverse name (PTR) set to
`mail.example.com` by the ISP, and outgoing port 25 not blocked (the log says `Port 25 out: open` when it isn't).
A line that can't send on port 25 sets `MAIL_RELAY_HOST=host:port` to hand outgoing mail to a sending service.

## Settings

| | Default | |
| --- | --- | --- |
| `MAIL_APP` | (none: the bridge doesn't start) | Mail's app ID in Loft |
| `MAIL_DOMAIN` | (none: the bridge doesn't start) | the domain the addresses are on |
| `MAIL_HOST` | `mail.<domain>` | the MX host's name |
| `MAIL_ALIAS` | `mail.<domain>` | the bridge's PigeonIdP name |
| `MAIL_POSTMASTER` | (none) | the Loft name that gets postmaster@ and abuse@ |
| `MAIL_OWNER_FILE` | (PigeonStack: PigeonFS's `owner.json`) | where the admin's key is read from |
| `MAIL_ADMIN` | (none) | the admin's key, instead of the owner file |
| `MAIL_PORT` | `25` | where it takes mail |
| `MAIL_SUBMIT_PORT` | `587` | where mail programs send, with a login; `0`: nowhere |
| `MAIL_TLS_CERT`, `MAIL_TLS_KEY` | (one made here) | a certificate for `MAIL_HOST` and its key, as files |
| `MAIL_SEND_DOMAIN` | (none) | not the bridge's: mail programs on this machine send as `name@` this, over the mesh |
| `MAIL_SEND_PORT` | `2587` | where they send, on `127.0.0.1` only |
| `MAIL_SEND_BRIDGE` | `mail.<domain>` | the PigeonIdP name of that domain's bridge |
| `MAIL_MAX_MB` | `10` | the largest message it takes |
| `MAIL_SEND_PER_DAY` | `200` | recipients a person may send to in a day |
| `MAIL_DKIM_SELECTOR` | `pigeon1` | the DKIM key's name in DNS |
| `MAIL_RELAY_HOST` | (none) | send everything through this server instead |
| `MAIL_SIGNAL` | `ws://127.0.0.1:8788/ws` | the relay (PigeonStack sets it) |

## Tests

```
npm install && npm test
```
