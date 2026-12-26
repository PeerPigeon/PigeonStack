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
| `MAIL_MAX_MB` | `10` | the largest message it takes |
| `MAIL_SEND_PER_DAY` | `200` | recipients a person may send to in a day |
| `MAIL_DKIM_SELECTOR` | `pigeon1` | the DKIM key's name in DNS |
| `MAIL_RELAY_HOST` | (none) | send everything through this server instead |
| `MAIL_SIGNAL` | `ws://127.0.0.1:8788/ws` | the relay (PigeonStack sets it) |

## Tests

```
npm install && npm test
```
