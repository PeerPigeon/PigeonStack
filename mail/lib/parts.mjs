/**
 * Mail between the bridge and Loft's Mail app, and between two people's Mail, as Loft messages
 * (each payload at most 64 kB). A whole message (RFC 5322, as sent on the internet) goes base64 in parts:
 *
 *   { mail: 1, t: 'in',  id, n, of, raw, rcpt?, auth? }   mail for the person (from the bridge, or Loft to Loft)
 *   { mail: 1, t: 'out', id, n, of, raw, rcpt? }          mail the person sends out (to the bridge)
 *   { mail: 1, t: 'hello' } / { mail: 1, t: 'bye' }       the person's address on / off (to the bridge)
 *   { mail: 1, t: 'password', salt, hash } / { off: true } a mail password for mail programs (to the bridge),
 *                                                         and { ok, host, port } back (lib/submit.mjs)
 *   { mail: 1, t: 'status', id, ok, error?, to? }         what became of an 'out' (from the bridge)
 *
 * rcpt (the first part only): who it is for, as the envelope says. auth (from the bridge, first part only):
 * what the sender's checks found ({ spf, dkim, dmarc }).
 */
export const PART_CHARS = 44 * 1024;
const ID = /^[\w-]{8,40}$/;
export const validId = (v) => typeof v === 'string' && ID.test(v);

export function newId() {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(12))).toString('base64url');
}

/** The payloads for one whole message (raw: Buffer or string). extra goes on the first part. */
export function splitMail(t, id, raw, extra = {}) {
  const b64 = Buffer.from(raw).toString('base64');
  const of = Math.max(1, Math.ceil(b64.length / PART_CHARS));
  const parts = [];
  for (let n = 0; n < of; n++) parts.push({ mail: 1, t, id, n, of, raw: b64.slice(n * PART_CHARS, (n + 1) * PART_CHARS), ...(n === 0 ? extra : {}) });
  return parts;
}

/**
 * Puts parts back together. add(key, from, payload) returns { from, id, raw: Buffer, first } once a message
 * has every part from one sender, else null. Parts of a message never finished are let go after maxAgeMs.
 */
export function createAssembler({ maxParts = 400, maxAgeMs = 60 * 60_000 } = {}) {
  const open = new Map();
  return {
    add(from, p, now = Date.now()) {
      for (const [k, m] of open) if (now - m.at > maxAgeMs) open.delete(k);
      if (!p || p.mail !== 1 || !validId(p.id)) return null;
      const n = Number(p.n), of = Number(p.of);
      if (!Number.isInteger(n) || !Number.isInteger(of) || of < 1 || of > maxParts || n < 0 || n >= of || typeof p.raw !== 'string') return null;
      const k = `${from}\n${p.t}\n${p.id}`;
      let m = open.get(k);
      if (!m) { m = { at: now, of, parts: new Array(of), have: 0, first: null }; open.set(k, m); }
      if (m.of !== of || m.parts[n] !== undefined) return null;
      m.parts[n] = p.raw;
      m.have++;
      if (n === 0) m.first = p;
      if (m.have < of) return null;
      open.delete(k);
      return { from, id: p.id, t: p.t, raw: Buffer.from(m.parts.join(''), 'base64'), first: m.first };
    },
    get size() { return open.size; },
  };
}
