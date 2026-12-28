/**
 * The little the bridge reads of a message's text: its headers (who it is from and for), never its body.
 */
import addressparser from 'nodemailer/lib/addressparser';

const ALIAS = /^[a-z0-9](?:[a-z0-9._-]{0,62})$/;

/** The Loft name an address on our domain is for (name@domain, or name+anything@domain), or null. */
export function aliasOf(address, domain) {
  const a = String(address ?? '').trim().toLowerCase();
  const at = a.lastIndexOf('@');
  if (at < 1 || a.slice(at + 1) !== domain) return null;
  const local = a.slice(0, at).split('+')[0];
  return ALIAS.test(local) && !local.includes('..') ? local : null;
}

/** The header section (up to the first empty line), unfolded into one line per field. */
export function headerBlock(raw) {
  const text = Buffer.from(raw).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const head = end < 0 ? text : text.slice(0, end);
  return head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
}
const fields = (headers, name) => headers.filter((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`)).map((l) => l.slice(name.length + 1).trim());
const addresses = (values) => values.flatMap((v) => addressparser(v, { flatten: true })).map((a) => String(a.address ?? '').toLowerCase()).filter(Boolean);

/** Every address in the From fields. */
export const fromAddresses = (headers) => addresses(fields(headers, 'From'));

/** Who it goes to: the envelope Mail gave, else To, Cc and Bcc; each once, at most 50. */
export function envelopeOf(given, headers) {
  const list = Array.isArray(given) && given.length ? given.map((a) => String(a).trim().toLowerCase()) : addresses([...fields(headers, 'To'), ...fields(headers, 'Cc'), ...fields(headers, 'Bcc')]);
  return [...new Set(list.filter((a) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(a)))].slice(0, 50);
}

/** The message without its Bcc fields (whoever is in Bcc gets it, but nobody sees who). */
export function withoutBcc(raw) {
  const text = Buffer.from(raw).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  if (end < 0) return Buffer.from(raw);
  const head = text.slice(0, end).replace(/^Bcc:.*(?:\r?\n[ \t].*)*\r?\n?/gim, '');
  return Buffer.from(head + text.slice(end), 'latin1');
}

/** Date and Message-ID added if the message has none. */
export function withHeaders(raw, { domain, now = new Date() }) {
  const headers = headerBlock(raw);
  const add = [];
  if (!fields(headers, 'Date').length) add.push(`Date: ${now.toUTCString().replace('GMT', '+0000')}`);
  if (!fields(headers, 'Message-ID').length) add.push(`Message-ID: <${Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(12))).toString('base64url')}@${domain}>`);
  return add.length ? Buffer.concat([Buffer.from(add.join('\r\n') + '\r\n'), Buffer.from(raw)]) : Buffer.from(raw);
}

/** From added if the message has none (sendmail's callers often leave it out). */
export function withFrom(raw, address) {
  if (fields(headerBlock(raw), 'From').length) return Buffer.from(raw);
  // Text with no headers at all (its first line isn't one): they go before it, with an empty line between.
  const first = Buffer.from(raw).toString('latin1').split(/\r?\n/, 1)[0];
  const gap = first === '' || /^[!-9;-~]+:/.test(first) ? '' : '\r\n';
  return Buffer.concat([Buffer.from(`From: ${address}\r\n${gap}`), Buffer.from(raw)]);
}

/**
 * What the sender's checks say, and whether to refuse the message: a DMARC failure where the sender's
 * domain asks for that (p=reject), or an SPF failure with no DKIM signature of the sender's to vouch for it.
 */
export function authVerdict(auth) {
  const spf = auth?.spf?.status?.result ?? 'none';
  const dkimResults = auth?.dkim?.results ?? [];
  const dkim = dkimResults.some((r) => r?.status?.result === 'pass') ? 'pass' : dkimResults.length ? (dkimResults[0]?.status?.result ?? 'fail') : 'none';
  const dmarc = auth?.dmarc ? (auth.dmarc.status?.result ?? 'none') : 'none';
  const policy = auth?.dmarc?.policy ?? auth?.dmarc?.p ?? 'none';
  const summary = { spf, dkim, dmarc };
  if (dmarc === 'fail' && policy === 'reject') return { reject: true, why: "the sender's domain says to refuse mail that fails its checks (DMARC)", summary };
  if (spf === 'fail' && dkim !== 'pass') return { reject: true, why: "the sender's domain doesn't send from this address (SPF)", summary };
  return { reject: false, summary };
}

/**
 * A From a mail program made up from this machine's name (ann@laptop) with the person's own address in its
 * place, its name kept. Any other From is left as it is, for the caller to judge.
 */
export function ownFrom(raw, address, hostname = '') {
  const from = fromAddresses(headerBlock(raw));
  const host = String(from[0] ?? '').split('@')[1] ?? '';
  if (from.length !== 1 || !(host === String(hostname).toLowerCase() || !host.includes('.') || host === 'localhost.localdomain')) return Buffer.from(raw);
  const text = Buffer.from(raw).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const head = end < 0 ? text : text.slice(0, end);
  const was = from[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Buffer.from(head.replace(/^From:.*(?:\r?\n[ \t].*)*/im, (f) => f.replace(new RegExp(was, 'i'), address)) + (end < 0 ? '' : text.slice(end)), 'latin1');
}
