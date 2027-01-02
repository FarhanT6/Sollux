import { Request, Response, NextFunction } from 'express';
import { clerkClient, clerkMiddleware, getAuth } from '@clerk/express';
import { db } from '../config/db';
import { TRIAL_DAYS, canWrite, isPlatformAdmin, accessOf } from '../lib/plans';
import { withAiContext } from '../ai/meter';
import { recordsChanged } from '../lib/recordChanges';

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// demo: loading the demo portfolio sets the plan itself (routes/demo.ts, DEMO_LOGINS only).
const WRITE_ALWAYS = /^\/api\/(billing|settings|telemetry|account|auth|demo)(\/|$|\?)/;

// Extend Express Request to include userId
declare global {
  namespace Express {
    interface Request {
      userId?: string;
      // The account whose data this request operates on. For a shared-access
      // member this is the OWNER's id, so every route scopes to the shared
      // account without needing to know about sharing.
      dbUserId?: string;
      // The signed-in person's own user id (differs from dbUserId for members).
      actingUserId?: string;
      // True when the signed-in person owns the account (not a member).
      isAccountOwner?: boolean;
      /** The person who runs Sollux (lib/plans.ts isPlatformAdmin), not a customer. */
      isPlatformAdmin?: boolean;
      // A tenant signed in to the tenant portal (attachTenant).
      tenantAccess?: { id: string; tenantId: string; ownerUserId: string; email: string | null; stripeCustomerId: string | null; autopay: boolean; autopayLabel: string | null; autopayMethodType: string | null };
    }
  }
}

// Clerk auth middleware
export { clerkMiddleware };

/**
 * The API's sign-in check. Clerk's own requireAuth() is for pages: with no
 * valid session it answers 302 to "/", the browser follows it to the API
 * host's root, and the app sees a 404 it cannot explain. That was the "404
 * on the first request" the auditor kept finding on /dashboard, /properties
 * and /portfolio whenever a session token had gone stale (#229). An API
 * says 401, and the app refreshes its token and retries.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!getAuth(req)?.userId) return res.status(401).json({ error: 'Not signed in' });
  next();
}

// Normalize a phone to digits so "(555) 010-0142", "5550100142" and
// "+15550100142" all match the same invite.
function normalizePhone(p?: string | null): string | null {
  if (!p) return null;
  const digits = p.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits || null;
}

// If this user has a pending shared-access invite (by email or phone), link
// them to the owner's account. Guards against self-invite and nesting.
async function linkPendingInvite(user: { id: string; email: string; phone: string | null }) {
  const phone = normalizePhone(user.phone);
  const candidates = await db.accountInvite.findMany({
    where: { acceptedAt: null },
  });
  const match = candidates.find(inv =>
    (inv.email && inv.email.toLowerCase() === user.email.toLowerCase()) ||
    (phone && normalizePhone(inv.phone) === phone)
  );
  if (!match || match.ownerUserId === user.id) return null;

  // Never link to an owner who is themselves a member (no nesting).
  const owner = await db.user.findUnique({ where: { id: match.ownerUserId } });
  if (!owner || owner.ownerUserId) return null;

  const updated = await db.user.update({
    where: { id: user.id },
    data: { ownerUserId: match.ownerUserId },
  });
  await db.accountInvite.update({
    where: { id: match.id },
    data: { acceptedAt: new Date(), acceptedByUserId: user.id },
  });
  console.log(`[SharedAccess] Linked ${user.email} to owner ${match.ownerUserId}`);
  return updated;
}

/**
 * Who a sign-in is, kept for a short while: every request looked the user up
 * and then read every pending invite — two trips to the database before any
 * work, and the Overview makes seven requests at once. A page load (GET) uses
 * the kept row for up to 30 seconds; a change (POST, PUT, PATCH, DELETE)
 * always reads it fresh, because plan limits are checked on changes, and any
 * change drops everything kept, so a removed member or a new plan is seen at
 * once. Invites are looked for when the row is read fresh.
 */
const USER_TTL = 30_000;
const userCache = new Map<string, { user: NonNullable<Awaited<ReturnType<typeof db.user.findUnique>>>; at: number }>();
export function forgetSignIns(): void { userCache.clear(); }

// Middleware to attach the database User record to the request
export async function attachDbUser(req: Request, res: Response, next: NextFunction) {
  try {
    const clerkUserId = getAuth(req)?.userId;
    if (!clerkUserId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const write = WRITE.has(req.method);
    if (write) userCache.clear();
    const kept = !write ? userCache.get(clerkUserId) : undefined;
    const fromCache = !!kept && Date.now() - kept.at < USER_TTL;
    let user = fromCache ? kept!.user : await db.user.findUnique({ where: { clerkUserId } });

    // A tenant's sign-in is for the tenant portal only: it never becomes an
    // owner account of its own (and so never starts a trial or sees owner pages).
    if (!user && await db.tenantPortalAccess.findUnique({ where: { clerkUserId }, select: { id: true } })) {
      return res.status(403).json({ error: 'This sign-in is for the tenant portal.', code: 'TENANT' });
    }

    // Auto-create user record on first request (after Clerk registration).
    // sessionClaims does NOT include email/name by default — Clerk only puts
    // those in the JWT if you've explicitly added them as custom claims in
    // the dashboard. Without that, clerkUser.sessionClaims?.email was always
    // undefined, so every new signup fell back to the same empty string —
    // which collided with the `email @unique` constraint the instant a
    // second account tried to sign up, throwing a Prisma unique-constraint
    // error on every single request from that second account. Fetch the
    // real email from Clerk's API instead of trusting the session claims.
    if (!user) {
      const clerkUser = await clerkClient.users.getUser(clerkUserId);
      const primaryEmail = clerkUser.emailAddresses.find(e => e.id === clerkUser.primaryEmailAddressId)?.emailAddress
        ?? clerkUser.emailAddresses[0]?.emailAddress
        ?? `${clerkUserId}@no-email.sollux.local`;
      const fullName = [clerkUser.firstName, clerkUser.lastName].filter(Boolean).join(' ') || 'User';
      const primaryPhone = clerkUser.phoneNumbers.find(p => p.id === clerkUser.primaryPhoneNumberId)?.phoneNumber
        ?? clerkUser.phoneNumbers[0]?.phoneNumber
        ?? null;

      // Clerk user ids are per-instance. Moving from a development instance to
      // a production one issues an entirely new id for the same person, so this
      // lookup misses and the create below collides with the `email @unique`
      // constraint — throwing on every request and locking the account's owner
      // out of their own data.
      //
      // So: adopt an existing row that carries this email and has no Clerk id
      // bound to it yet, rather than creating a second one. Only a *verified*
      // email is accepted, because an unverified one is just a string the
      // person signing up typed, and honouring it would hand an existing
      // account to anyone who claimed its address.
      const emailIsVerified = clerkUser.emailAddresses.some(
        e => e.emailAddress === primaryEmail && e.verification?.status === 'verified'
      );

      if (emailIsVerified) {
        const orphaned = await db.user.findUnique({ where: { email: primaryEmail } });
        if (orphaned && orphaned.clerkUserId === null) {
          user = await db.user.update({
            where: { id: orphaned.id },
            data: { clerkUserId, fullName: orphaned.fullName || fullName, phone: orphaned.phone ?? primaryPhone },
          });
          console.log(`[Auth] Adopted existing account for ${primaryEmail} under new Clerk id ${clerkUserId}`);
        }
      }

      if (!user) {
        user = await db.user.create({
          data: {
            clerkUserId,
            email: primaryEmail,
            fullName,
            phone: primaryPhone,
            // A new account starts its free trial (lib/plans.ts).
            trialEndsAt: new Date(Date.now() + TRIAL_DAYS * 86_400_000),
            // …with bills and expenses only; the other modules are turned on in Settings (lib/modules.ts).
            modulesJson: [],
          },
        });
      }
    }

    // Shared access: if this person was invited to someone's account and
    // hasn't been linked yet, link them now (matched by email or phone).
    if (!fromCache && !user.ownerUserId) {
      const linked = await linkPendingInvite(user);
      if (linked) user = linked;
    }
    if (!fromCache) userCache.set(clerkUserId, { user, at: Date.now() });

    req.actingUserId = user.id;
    req.isAccountOwner = !user.ownerUserId;
    req.isPlatformAdmin = !user.ownerUserId && isPlatformAdmin(user);
    // Members operate on the owner's data.
    req.dbUserId = user.ownerUserId ?? user.id;

    // A lapsed plan (trial over, or cancelled) keeps everything readable but
    // stops changes, until a plan is chosen. Billing itself, settings and
    // the app's own error reports always go through.
    if (WRITE.has(req.method) && !WRITE_ALWAYS.test(req.originalUrl)) {
      const account = user.ownerUserId ? await db.user.findUnique({ where: { id: user.ownerUserId } }) : user;
      if (account && !canWrite(account)) {
        const a = accessOf(account);
        const why = a.kind === 'lapsed' && a.reason === 'canceled' ? 'Your plan was canceled.'
          : a.kind === 'lapsed' && a.reason === 'unpaid' ? 'Your plan is paused: the last payment did not go through.'
          : 'Your free trial has ended.';
        return res.status(402).json({ error: `${why} Choose a plan to keep adding and changing things — everything you have is still here.`, code: 'PLAN_REQUIRED' });
      }
    }
    // A save that went through: what is worked out from the records is worked out again on the next read.
    if (write && !/^\/api\/telemetry/.test(req.originalUrl)) {
      const account = req.dbUserId;
      res.once('finish', () => { if (res.statusCode < 400) recordsChanged(account); });
    }
    // Any Claude call this request makes is filed under this account's spend.
    void withAiContext({ userId: req.dbUserId }, async () => next());
  } catch (err) {
    next(err);
  }
}

/**
 * The tenant portal's sign-in check: the signed-in person must hold a
 * portal access their landlord gave them (claimed from an invite link).
 * Every portal route scopes to that tenant's own leases.
 */
export async function attachTenant(req: Request, res: Response, next: NextFunction) {
  try {
    const clerkUserId = getAuth(req)?.userId;
    if (!clerkUserId) return res.status(401).json({ error: 'Not signed in' });
    const a = await db.tenantPortalAccess.findUnique({ where: { clerkUserId } });
    if (!a || a.disabled) return res.status(403).json({ error: 'No tenant portal access for this sign-in. Open the invite link your landlord sent.', code: 'NOT_TENANT' });
    req.tenantAccess = a;
    next();
  } catch (err) {
    next(err);
  }
}
