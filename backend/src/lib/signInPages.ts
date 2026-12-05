/**
 * Pages on the way into a portal, told apart by their address and words (scrapers/portalAgent.ts).
 */
/**
 * A page that says an earlier sign-in ended or was never finished ("You haven't completed the two-factor
 * authentication process yet … try logging in again", a session that expired, a sign-out page): nothing to
 * do there but go back to the login, which Sollux does itself rather than spend the agent's steps on it.
 */
export const SESSION_ENDED_TEXT = /haven'?t completed the (two-factor|2fa|verification)|(your )?session (has )?(expired|ended|timed out)|(please )?(try )?(logging|log|signing|sign) (back )?in again|you (have been|were|are now) (logged|signed) out/i;
export const SESSION_ENDED_URL = /\/(connect\/endsession|logout|logoff|signout|sign-out|log-out|session-?(expired|timeout))\b/i;
/** A page still part of signing in (a code, two-factor, a sign-out) — never kept as the signed-in browser. */
export const AUTH_STEP_URL = /\/(mfa|2fa|otp|authchoice|verify|verification|challenge|connect\/(authorize|endsession)|log-?in|log-?out|sign-?in|sign-?out|logon|logoff)\b/i;
