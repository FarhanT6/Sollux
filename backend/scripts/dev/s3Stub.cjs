/**
 * Stand-in for @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner in the local dev stack
 * (scripts/dev/devAuth.cjs): files live under backend/.dev-files on this machine, and a "signed URL"
 * is a link to a small file server on 127.0.0.1 that checks an HMAC and an expiry, the way S3 checks
 * its signature. So the app opens and uploads PDFs with no AWS account and no production bucket.
 * Only PutObject, GetObject and DeleteObject are needed (services/s3Service.ts). Never loaded in
 * production: devAuth.cjs refuses to run there, and nothing in src/ imports this file.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');

const ROOT = path.resolve(__dirname, '../../.dev-files');
const PORT = Number(process.env.DEV_FILES_PORT || 3901);
const SECRET = crypto.randomBytes(24).toString('hex');
const TYPES = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain', csv: 'text/csv' };

function fileOf(key) {
  const file = path.resolve(ROOT, String(key));
  if (!file.startsWith(ROOT + path.sep)) throw new Error('dev storage: key outside the files folder');
  return file;
}
const typeOf = key => TYPES[String(key).split('.').pop().toLowerCase()] || 'application/octet-stream';
const sign = (key, exp) => crypto.createHmac('sha256', SECRET).update(`${key}\n${exp}`).digest('hex').slice(0, 40);

class PutObjectCommand { constructor(input) { this.input = input; } }
class GetObjectCommand { constructor(input) { this.input = input; } }
class DeleteObjectCommand { constructor(input) { this.input = input; } }
class HeadObjectCommand { constructor(input) { this.input = input; } }
class ListObjectsV2Command { constructor(input) { this.input = input; } }

function missing(key) {
  const e = new Error(`NoSuchKey: ${key}`);
  e.name = 'NoSuchKey';
  e.$metadata = { httpStatusCode: 404 };
  return e;
}

class S3Client {
  constructor() {}
  async send(cmd) {
    // Every file under the dev folder, as one page (the storage report sums them by account).
    if (cmd instanceof ListObjectsV2Command) {
      const out = [];
      const walk = (dir, rel) => { for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(dir, e.name), r); else out.push({ Key: r, Size: fs.statSync(path.join(dir, e.name)).size }); } };
      walk(ROOT, '');
      return { Contents: out, IsTruncated: false };
    }
    const key = cmd.input && cmd.input.Key;
    const file = fileOf(key);
    if (cmd instanceof PutObjectCommand) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.isBuffer(cmd.input.Body) ? cmd.input.Body : Buffer.from(cmd.input.Body));
      return {};
    }
    if (cmd instanceof GetObjectCommand) {
      if (!fs.existsSync(file)) throw missing(key);
      return { Body: Readable.from([fs.readFileSync(file)]), ContentType: typeOf(key), ContentLength: fs.statSync(file).size };
    }
    if (cmd instanceof HeadObjectCommand) {
      if (!fs.existsSync(file)) throw missing(key);
      return { ContentType: typeOf(key), ContentLength: fs.statSync(file).size };
    }
    if (cmd instanceof DeleteObjectCommand) { fs.rmSync(file, { force: true }); return {}; }
    throw new Error(`dev storage: ${cmd && cmd.constructor && cmd.constructor.name} is not supported`);
  }
}

let server = null;
function serve() {
  if (server) return;
  server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
      const key = decodeURIComponent(url.pathname.slice(1));
      const exp = Number(url.searchParams.get('exp'));
      const sig = url.searchParams.get('sig') || '';
      const good = sign(key, exp);
      if (!exp || exp < Date.now() || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) {
        res.writeHead(403, { 'content-type': 'text/plain' }); res.end('Link expired or not signed'); return;
      }
      const file = fileOf(key);
      if (!fs.existsSync(file)) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
      res.writeHead(200, { 'content-type': typeOf(key), 'content-disposition': 'inline', 'cache-control': 'private, max-age=300' });
      fs.createReadStream(file).pipe(res);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' }); res.end('Bad request');
    }
  });
  server.on('error', e => console.warn(`[dev storage] file server on :${PORT} did not start: ${e.message}`));
  server.listen(PORT, '127.0.0.1');
  server.unref();
}

async function getSignedUrl(_client, cmd, opts = {}) {
  serve();
  const key = cmd.input.Key;
  const exp = Date.now() + (Number(opts.expiresIn) || 3600) * 1000;
  return `http://localhost:${PORT}/${encodeURIComponent(key).replace(/%2F/g, '/')}?exp=${exp}&sig=${sign(key, exp)}`;
}

serve();
module.exports = { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command, getSignedUrl, DEV_FILES_ROOT: ROOT };
