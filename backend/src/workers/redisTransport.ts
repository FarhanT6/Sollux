// A private CA can be supplied as PEM, including escaped newlines.
export function redisTransport(url: string, ca?: string) {
  if (!/^rediss:\/\//i.test(url)) return {};
  const pem = ca?.trim().replace(/\\n/g, '\n');
  return { tls: { rejectUnauthorized: true, ...(pem ? { ca: pem } : {}) } };
}
