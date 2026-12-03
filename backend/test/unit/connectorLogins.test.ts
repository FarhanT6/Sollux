/**
 * Two logins on one website and one Chrome on the owner's computer: the logins that work in the
 * connector's window keep it; one that does not while another does gets a window of its own.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowFor, loginKey } from '../../src/services/connectorLogins';

const A = loginKey('example-utility.com', 'owner@example.com');
const B = loginKey('example-utility.com', 'meters@example.com');
const none = { window: [], own: [] };

test('a login key is the username, any case, on that site — and readable by no one', () => {
  assert.equal(loginKey('example-utility.com', ' Owner@Example.com '), A);
  assert.notEqual(loginKey('other-site.com', 'owner@example.com'), A);
  assert.doesNotMatch(A, /owner|example/);
});

test('the working login keeps the shared window, and is kept there', () => {
  assert.deepEqual(windowFor(A, [{ key: A, working: true }, { key: B, working: false }], none), { where: 'shared', keep: true });
});

test('a login that is not working while another is gets a window of its own', () => {
  assert.deepEqual(windowFor(B, [{ key: A, working: true }, { key: B, working: false }], none), { where: 'own', keep: true });
});

test('a night with nothing working settles nothing', () => {
  assert.deepEqual(windowFor(B, [{ key: A, working: false }, { key: B, working: false }], none), { where: 'shared', keep: false });
});

test('what is kept holds when a login fails for a night or starts working', () => {
  // The shared window's login failed overnight (the computer asleep): still the shared window.
  assert.deepEqual(windowFor(A, [{ key: A, working: false }, { key: B, working: true }], { window: [A], own: [B] }), { where: 'shared', keep: false });
  // The second login now works in its own window: it stays there.
  assert.deepEqual(windowFor(B, [{ key: A, working: false }, { key: B, working: true }], { window: [A], own: [B] }), { where: 'own', keep: false });
  // A login kept in the shared window counts as working there for a login seen for the first time.
  assert.deepEqual(windowFor(B, [{ key: A, working: false }, { key: B, working: false }], { window: [A], own: [] }), { where: 'own', keep: true });
});
