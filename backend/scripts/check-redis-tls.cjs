// Run in the build container before migrations. Never send AUTH, a command
// or a connection string to the logs. Fail the build while the old instance
// is still available if the configured TLS peer cannot be verified.
const tls = require('node:tls');
const { redisTransport } = require('../dist/workers/redisTransport.js');

async function check(url, ca) {
  if (!/^rediss:\/\//i.test(url || '')) return;
  const endpoint = new URL(url);
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  await new Promise((resolve, reject) => {
    const socket = tls.connect({
      host, port: Number(endpoint.port || 6379), ...redisTransport(url, ca).tls,
    });
    const deadline = setTimeout(() => socket.destroy(new Error('Timeout')), 10000);
    socket.once('secureConnect', () => {
      clearTimeout(deadline);
      socket.destroy();
      resolve();
    });
    socket.once('error', () => {
      clearTimeout(deadline);
      reject(new Error('Redis TLS verification failed'));
    });
  });
  console.log('[build] Redis certificate verified');
}

if (require.main === module && process.env.RENDER) {
  check(process.env.REDIS_URL, process.env.REDIS_CA_PEM).catch(() => {
    console.error('[build] Unable to verify Redis TLS. Check connectivity and REDIS_CA_PEM before retrying.');
    process.exitCode = 1;
  });
}
module.exports = { check };
