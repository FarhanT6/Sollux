/**
 * Preload for the local dev stack only: `node -r ./scripts/dev/devAuth.cjs`.
 * Swaps @clerk/express for scripts/dev/clerkStub.cjs so the API runs without
 * a Clerk instance, signed in as the seeded owner, and the AWS S3 client for
 * scripts/dev/s3Stub.cjs so files are kept in backend/.dev-files instead of a
 * bucket (no AWS keys needed). It refuses to load in production, and nothing
 * in src/ imports it.
 */
if (process.env.NODE_ENV === 'production' || process.env.RENDER) {
  throw new Error('devAuth is for local development only');
}
// The local dev stack (routes/demo.ts keeps the mock tenant's portal sign-in when it loads the demo).
process.env.SOLLUX_DEV_STACK = '1';
const Module = require('module');
const path = require('path');
const stubs = {
  '@clerk/express': path.join(__dirname, 'clerkStub.cjs'),
  '@aws-sdk/client-s3': path.join(__dirname, 's3Stub.cjs'),
  '@aws-sdk/s3-request-presigner': path.join(__dirname, 's3Stub.cjs'),
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (stubs[request]) return stubs[request];
  return resolve.call(this, request, ...rest);
};
console.log('[devAuth] @clerk/express stubbed: every request is the seeded owner');
console.log(`[devAuth] file storage: backend/.dev-files, served on 127.0.0.1:${process.env.DEV_FILES_PORT || 3901}`);
