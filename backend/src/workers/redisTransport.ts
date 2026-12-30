import { isIP } from 'node:net';
// A private CA can be supplied as PEM, including escaped newlines.
export function redisTransport(url: string, ca?: string) {
  if (!/^rediss:\/\//i.test(url)) return {};
  const pem = ca?.trim().replace(/\\n/g, '\n');
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  return { tls: { rejectUnauthorized: true, ...(isIP(host) ? {} : { servername: host }), ...(pem ? { ca: pem } : {}) } };
}
