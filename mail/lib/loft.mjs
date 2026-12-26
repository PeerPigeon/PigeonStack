/**
 * Loft's app messages, as Loft itself writes and reads them (loft/src/lib/appdata.ts and chatcrypto.ts),
 * for the bridge: it is a PigeonIdP account like anyone's, so what it sends a person's Mail is an ordinary
 * message to their Mail inbox, sealed to their account keys and signed by the bridge's; and what Mail hands
 * the bridge is an ordinary message to the bridge's own inbox, which only the bridge can open.
 *
 *   loft:appbox:<app>:<tag of the person's public key>   the inbox; a message's record key is
 *   m/<tag of the sender's key>/<time>-<random>, its value { v: 1, sealed }.
 */
import * as unsea from 'unsea';

const subtle = () => unsea.getSubtle?.() ?? globalThis.crypto.subtle;

export const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const sha256 = async (text) => new Uint8Array(await subtle().digest('SHA-256', new TextEncoder().encode(text)));
/** A short, fixed stand-in for a key in names (Loft's tag()). */
export const tag = async (label, text, length = 32) => b64url(await sha256(`${label}:${text}`)).slice(0, length);
/** An app's inbox for a person, named from their public key. */
export const boxRoom = async (app, pub) => `loft:appbox:${app}:${await tag('loft-appbox-v1', `${app}:${pub}`, 43)}`;
/** What a message's sender signs: the app's ID first, so a signature for one app means nothing in another. */
export const signedText = (app, text) => `loft-app-message-v1|${app}|${text}`;
/** At most, per message's payload (as JSON): Loft refuses more. */
export const MAX_VALUE = 64 * 1024;

/** A message's record key in the inbox: whose, when, then random. */
export async function messageKey(senderPub, at = Date.now()) {
  return `m/${await tag('loft-sender-v1', senderPub, 12)}/${at.toString(36).padStart(9, '0')}-${b64url(globalThis.crypto.getRandomValues(new Uint8Array(6)))}`;
}

/**
 * The record to put in `to`'s inbox: the payload, signed as `me` over the app's ID and sealed to `to`'s
 * account keys (record: its PigeonIdP record, with epub and, for a post-quantum account, kpub).
 */
export async function sealMessage({ app, me, to, record, payload, at = Date.now() }) {
  const json = JSON.stringify(payload ?? null);
  if (json.length > MAX_VALUE) throw new Error(`a message is at most ${MAX_VALUE / 1024} kB`);
  if (!record?.epub) throw new Error('that account has no key to seal to');
  const text = JSON.stringify({ app, from: me.alias, to, at, payload: JSON.parse(json) });
  const signed = { text, pub: me.keys.pub, qpub: me.keys.qpub, sig: await unsea.signMessage(signedText(app, text), me.keys) };
  const sealed = await unsea.encryptMessageWithMeta(JSON.stringify(signed), record.kpub ? { epub: record.epub, kpub: record.kpub } : { epub: record.epub });
  return { key: await messageKey(me.keys.pub, at), value: JSON.parse(JSON.stringify({ v: 1, sealed })) };
}

/**
 * A record from `me`'s inbox opened, as Loft opens one: sealed to `me`, signed over this app's ID, for `me`,
 * by the account it names (findRecord(alias) gives that account's record: its key must be the signer's).
 * Resolves to { from, at, payload } or null.
 */
export async function openMessage({ app, me, value, findRecord }) {
  const v = value;
  if (!v || v.v !== 1 || !v.sealed) return null;
  try {
    const plain = await unsea.decryptMessageWithMeta(v.sealed, me.keys);
    const signed = JSON.parse(String(plain));
    const ok = await unsea.verifyMessage(signedText(app, signed.text), signed.sig, signed.qpub ? { pub: signed.pub, qpub: signed.qpub } : signed.pub);
    if (!ok) return null;
    const body = JSON.parse(signed.text);
    if (body.app !== app || String(body.to).toLowerCase() !== me.alias.toLowerCase() || typeof body.from !== 'string') return null;
    const sender = await findRecord(String(body.from)).catch(() => null);
    if (!sender || sender.pub !== signed.pub) return null;
    return { from: String(body.from), at: Number(body.at) || 0, payload: body.payload };
  } catch {
    return null;
  }
}
