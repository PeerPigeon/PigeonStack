/**
 * Sending to the rest of the internet: the message signed for the domain (DKIM), then handed to each
 * recipient domain's mail servers (MX, lowest preference first) on port 25, with TLS when they offer it.
 * A temporary refusal (4xx, no answer) is tried again later; a permanent one (5xx) is final.
 */
import { promises as dns } from 'node:dns';
import { dkimSign } from 'mailauth';
import SMTPConnection from 'nodemailer/lib/smtp-connection';

export const domainOf = (address) => String(address).slice(String(address).lastIndexOf('@') + 1).toLowerCase();

/** The hosts to try for a domain: its MX records by preference, or the domain itself (RFC 5321 5.1). */
export async function mxHosts(domain, resolver = dns) {
  try {
    const mx = await resolver.resolveMx(domain);
    // A null MX ("." at preference 0) says the domain takes no mail (RFC 7505).
    if (mx.length === 1 && (mx[0].exchange === '' || mx[0].exchange === '.')) return [];
    return mx.sort((a, b) => a.priority - b.priority).map((m) => m.exchange).filter(Boolean);
  } catch (e) {
    if (e?.code === 'ENODATA' || e?.code === 'ENOTFOUND') return [domain];
    throw e;
  }
}

/** The DKIM-Signature header(s) put in front of the message. */
export async function signDkim(raw, { domain, selector, privateKey }) {
  const result = await dkimSign(raw, { canonicalization: 'relaxed/relaxed', signatureData: [{ signingDomain: domain, selector, privateKey }] });
  if (!result.signatures) throw new Error(`DKIM: ${result.errors?.map((e) => e.err?.message ?? e.err).join('; ') || 'not signed'}`);
  return Buffer.concat([Buffer.from(result.signatures), Buffer.from(raw)]);
}

function sendTo(hostSpec, { name, from, to, raw, timeoutMs }) {
  const [host, port = '25'] = String(hostSpec).split(':');
  return new Promise((resolve) => {
    const conn = new SMTPConnection({
      host, port: Number(port), name, secure: false, opportunisticTLS: true,
      // Most mail servers' certificates aren't for the name in their MX; mail between servers doesn't check.
      tls: { rejectUnauthorized: false, servername: host },
      connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs * 4,
    });
    let done = false;
    const finish = (r) => { if (done) return; done = true; try { conn.quit(); } catch { /* closed */ } resolve(r); };
    conn.on('error', (e) => finish({ host, error: e, temporary: !(e?.responseCode >= 500) }));
    conn.connect((err) => {
      if (err) return finish({ host, error: err, temporary: !(err?.responseCode >= 500) });
      conn.send({ from, to }, raw, (e, info) => {
        if (e) return finish({ host, error: e, temporary: !(e?.responseCode >= 500), rejectedErrors: e.rejectedErrors });
        finish({ host, accepted: info.accepted ?? [], rejected: info.rejected ?? [], rejectedErrors: info.rejectedErrors ?? [], response: info.response });
      });
    });
  });
}

/**
 * One message to the recipients of one domain. Resolves to { delivered: [...], failed: [{ to, error }],
 * retry: [{ to, error }] }.
 */
export async function deliverDomain({ domain, from, to, raw, name, timeoutMs = 30_000, resolver = dns, send = sendTo, via = '' }) {
  let hosts;
  // via: every message through one server (host:port) instead of the domain's own (MAIL_RELAY_HOST).
  try { hosts = via ? [via] : await mxHosts(domain, resolver); } catch (e) { return { delivered: [], failed: [], retry: to.map((t) => ({ to: t, error: `DNS: ${e?.code ?? e?.message}` })) }; }
  if (!hosts.length) return { delivered: [], failed: to.map((t) => ({ to: t, error: `${domain} takes no mail` })), retry: [] };
  let last = 'no mail server answered';
  for (const host of hosts) {
    const r = await send(host, { name, from, to, raw, timeoutMs });
    if (r.error && r.temporary) { last = `${host}: ${r.error.response ?? r.error.message}`; continue; }
    if (r.error) {
      const why = `${host}: ${r.error.response ?? r.error.message}`;
      return { delivered: [], failed: to.map((t) => ({ to: t, error: why })), retry: [] };
    }
    const failed = [], retry = [];
    for (const e of r.rejectedErrors ?? []) {
      const item = { to: e.recipient, error: `${host}: ${e.response ?? e.message}` };
      (e.responseCode >= 500 ? failed : retry).push(item);
    }
    return { delivered: r.accepted, failed, retry };
  }
  return { delivered: [], failed: [], retry: to.map((t) => ({ to: t, error: last })) };
}

/** When to try again: after 5 minutes, 30, 2 hours, 6, then every 6 hours until a day has passed. */
export const RETRY_MS = [5, 30, 120, 360, 360, 360].map((m) => m * 60_000);
