/**
 * Pages on the way into a portal: one that ended an earlier sign-in (sent back to the login without a step),
 * and the pages still part of signing in (never kept as the signed-in browser). Made-up addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_ENDED_TEXT, SESSION_ENDED_URL, AUTH_STEP_URL } from '../../src/lib/signInPages';

test('an ended or unfinished sign-in is recognised by its words or its address', () => {
  assert.ok(SESSION_ENDED_TEXT.test("Error You haven't completed the two-factor authentication process yet to access your account. Please try logging in again."));
  assert.ok(SESSION_ENDED_TEXT.test('Your session has expired. Please sign in again.'));
  assert.ok(SESSION_ENDED_TEXT.test('You have been logged out.'));
  assert.ok(SESSION_ENDED_URL.test('https://auth.example-servicer.gov/connect/endsession?id=abc'));
  assert.ok(SESSION_ENDED_URL.test('https://auth.example-servicer.gov/Account/Logout?logoutId=abc'));
  // An ordinary sign-in page or dashboard is not one.
  assert.ok(!SESSION_ENDED_TEXT.test('Access Your Account. Username. Password. Continue. Forgot password'));
  assert.ok(!SESSION_ENDED_URL.test('https://www.example-servicer.gov/dashboard'));
});

test('a page still part of signing in is never kept as signed in; the account pages are', () => {
  for (const u of ['https://auth.example-servicer.gov/MFA/AuthChoice?ReturnUrl=x', 'https://auth.example-servicer.gov/Account/Login?ReturnUrl=x',
    'https://auth.example-servicer.gov/connect/authorize/callback?x=1', 'https://portal.example-power.com/verify-code', 'https://portal.example-power.com/signin']) {
    assert.ok(AUTH_STEP_URL.test(u), u);
  }
  for (const u of ['https://www.example-servicer.gov/dashboard', 'https://portal.example-power.com/billing/statements', 'https://portal.example-power.com/account/overview']) {
    assert.ok(!AUTH_STEP_URL.test(u), u);
  }
});
