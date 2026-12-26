/**
 * The Sollux demo portfolio: an invented landlord's whole operation, built so a developer can work
 * on every page without seeing anyone's real records. Nothing here comes from a real account — the
 * names, addresses, account numbers, amounts and history are made up, and every PDF it writes is
 * stamped "SAMPLE". Utility companies are real names (the app's readers and portals key on them);
 * banks, lenders, insurers (but two), tenants, vendors and people are invented.
 *
 * Deterministic: the same seed gives the same portfolio, dated back from the day it runs, so the
 * newest bills are always the current month's. On top of the everyday history, demo/scenarios.ts
 * stages every problem Sollux has been built to handle, each listed (DEMO_SCENARIOS) with where to
 * see it. Used by scripts/dev/seed.ts (a local database), scripts/seed-demo-account.ts and the
 * in-app loader (routes/demo.ts: a hosted account, the team's shared dev login).
 *
 *   10 properties (one sold, one vacant, one lot) · 16 units · 17 leases, 27 tenants · 2 years of rent
 *   38 utility, insurance, HOA and loan accounts · ~710 bills and ~670 payments over 2 years
 *   10 loans with their payment history · insurance, claims, property tax (one delinquent)
 *   banks, balances, bank lines, money in flight, cash/check/Venmo wallets · 3 credit cards
 *   expenses, other income, household members, legal, code compliance, repairs, insights, AI usage
 */
import type { PrismaClient, Prisma } from '@prisma/client';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { runScenarios, type DemoScenario } from './scenarios';

const DAY = 86_400_000;
type Db = PrismaClient;

// ── Deterministic randomness ─────────────────────────────────────────────────────────────────────
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let rnd = mulberry32(1);
const between = (a: number, b: number) => a + rnd() * (b - a);
const int = (a: number, b: number) => Math.floor(between(a, b + 1));
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const chance = (p: number) => rnd() < p;
const r2 = (n: number) => Math.round(n * 100) / 100;
const digits = (n: number) => Array.from({ length: n }, () => int(0, 9)).join('');

// ── Dates (noon UTC, so a date never shifts a day in any US time zone) ─────────────────────────────
const D = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d, 12));
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);
const firstOf = (d: Date) => D(d.getUTCFullYear(), d.getUTCMonth(), 1);
const addMonths = (d: Date, n: number) => D(d.getUTCFullYear(), d.getUTCMonth() + n, Math.min(d.getUTCDate(), 28));
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const ym = (d: Date) => d.toISOString().slice(0, 7);
const monthName = (d: Date) => d.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export interface DemoOptions {
  /** The day the demo is "as of" (default: today). */
  today?: Date;
  /** Months of history (default 24). */
  months?: number;
  /** Stores a sample PDF under its key (the local files folder, or the deployment's bucket). None: no PDFs. */
  savePdf?: ((key: string, bytes: Uint8Array) => Promise<void>) | null;
  /** The seed for the generator (default 20261128): another number, another portfolio of the same shape. */
  seed?: number;
  /** The Clerk user id that signs in as a tenant (unit A's first tenant) — the local stack's "user_tenant_mock". */
  tenantClerkUserId?: string | null;
  /** A month of made-up AI usage rows (Settings → AI usage). Off for a hosted account: they would count against its allowance. */
  aiUsage?: boolean;
  log?: (s: string) => void;
}

export interface DemoSummary { [what: string]: number }

/** Fills one owner's account with the demo portfolio. The account should be empty. */
export async function seedDemo(db: Db, userId: string, opts: DemoOptions = {}): Promise<{ count: DemoSummary; scenarios: DemoScenario[] }> {
  rnd = mulberry32(opts.seed ?? 20261128);
  const now = opts.today ?? new Date();
  const TODAY = D(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const MONTHS = opts.months ?? 24;
  const START = firstOf(addMonths(TODAY, -(MONTHS - 1)));
  const log = opts.log ?? (() => {});
  const count: DemoSummary = {};
  const bump = (k: string, n = 1) => { count[k] = (count[k] ?? 0) + n; };

  // ── Sample PDFs ────────────────────────────────────────────────────────────────────────────────
  async function writePdf(key: string, title: string, lines: [string, string][], note?: string): Promise<string | null> {
    if (!opts.savePdf) return null;
    const doc = await PDFDocument.create();
    doc.setTitle(title); doc.setProducer('Sollux demo'); doc.setCreator('Sollux demo');
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    page.drawRectangle({ x: 0, y: 752, width: 612, height: 40, color: rgb(0.96, 0.65, 0.14) });
    page.drawText('SAMPLE — invented data for the Sollux demo. Not a real bill or document.', { x: 36, y: 767, size: 10, font: bold, color: rgb(0.1, 0.1, 0.1) });
    page.drawText(title, { x: 36, y: 712, size: 18, font: bold });
    let y = 676;
    for (const [k, v] of lines) {
      if (!k && !v) { y -= 10; continue; }
      page.drawText(k, { x: 36, y, size: 11, font: k.endsWith(':') ? font : bold });
      if (v) page.drawText(v, { x: 340, y, size: 11, font });
      y -= 18;
      if (y < 60) break;
    }
    if (note) page.drawText(note, { x: 36, y: 40, size: 9, font, color: rgb(0.4, 0.4, 0.4) });
    await opts.savePdf(key, await doc.save());
    bump('pdfs');
    return key;
  }
  const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // ── The owner, the household ──────────────────────────────────────────────────────────────────
  const mom = await db.householdMember.create({ data: { userId, name: 'Rosa Morgan', sortOrder: 1 } });
  const brother = await db.householdMember.create({ data: { userId, name: 'Daniel Morgan', sortOrder: 2 } });
  bump('householdMembers', 2);

  // ── Banks ───────────────────────────────────────────────────────────────────────────────────────
  const operating = await db.bankAccount.create({ data: { userId, name: 'Operating Checking', bank: 'First Harbor Bank', last4: '4821', accountType: 'CHECKING', watchForRentPayments: true, watchForExpenses: true, sortOrder: 1 } });
  const reserve = await db.bankAccount.create({ data: { userId, name: 'Reserve Savings', bank: 'First Harbor Bank', last4: '9150', accountType: 'SAVINGS', sortOrder: 2 } });
  const personalChk = await db.bankAccount.create({ data: { userId, name: 'Personal Checking', bank: 'Coastline Credit Union', last4: '6634', accountType: 'CHECKING', watchForExpenses: true, sortOrder: 3 } });
  const momChk = await db.bankAccount.create({ data: { userId, name: "Rosa's Checking", bank: 'Coastline Credit Union', last4: '2087', accountType: 'CHECKING', ownerLabel: 'Rosa', sortOrder: 4 } });
  bump('bankAccounts', 4);
  for (const [acct, base, drift] of [[operating, 38_400, 900], [reserve, 61_250, 400], [personalChk, 9_870, 250], [momChk, 3_140, 60]] as const) {
    for (let k = 12; k >= 0; k--) {
      const asOf = k === 0 ? TODAY : addMonths(firstOf(TODAY), -k);
      await db.bankBalance.create({ data: { bankAccountId: acct.id, asOfDate: asOf, balance: r2(base + drift * (12 - k) * between(0.6, 1.4) - between(0, drift * 3)), source: 'manual' } });
      bump('bankBalances');
    }
  }

  // ── Properties ──────────────────────────────────────────────────────────────────────────────────
  const prop = (data: Omit<Prisma.PropertyUncheckedCreateInput, 'userId'>) => db.property.create({ data: { userId, country: 'US', ...data } });
  const seaview = await prop({ nickname: 'Seaview Fourplex', address: '2418 Driftwood Ct', city: 'Oceanside', county: 'San Diego', state: 'CA', zip: '92056', type: 'RESIDENTIAL_MULTI', acquisitionDate: D(2020, 7, 14), acquisitionPrice: 1_395_000, estimatedValue: 1_910_000, landValue: 720_000, apn: '162-418-07-00', lotSqft: 7_405, ownerEntity: 'Driftwood Holdings LLC' });
  const storefront = await prop({ nickname: 'Calle Ventana Storefront', address: '905 Calle Ventana', city: 'Oceanside', county: 'San Diego', state: 'CA', zip: '92054', type: 'MIXED_USE', acquisitionDate: D(2023, 2, 2), acquisitionPrice: 1_040_000, estimatedValue: 1_225_000, landValue: 410_000, apn: '147-221-15-00', lotSqft: 5_200, ownerEntity: 'Driftwood Holdings LLC' });
  const home = await prop({ nickname: 'Home', address: '1200 Elm Grove Ln', city: 'Vista', county: 'San Diego', state: 'CA', zip: '92084', type: 'PRIMARY', acquisitionDate: D(2021, 1, 19), acquisitionPrice: 815_000, estimatedValue: 1_060_000, apn: '183-560-22-00', lotSqft: 9_900 });
  const orchard = await prop({ nickname: 'Quail Run Duplex + ADU', address: '731 Quail Run Rd', city: 'Vista', county: 'San Diego', state: 'CA', zip: '92083', type: 'RESIDENTIAL_MULTI', acquisitionDate: D(2024, 5, 7), acquisitionPrice: 880_000, estimatedValue: 1_190_000, apn: '178-044-31-00', lotSqft: 11_250 });
  const imperial = await prop({ nickname: 'Sandpiper House', address: '1550 Sandpiper Way', city: 'Imperial', county: 'Imperial', state: 'CA', zip: '92251', type: 'RESIDENTIAL_SINGLE', acquisitionDate: D(2019, 9, 30), acquisitionPrice: 289_000, estimatedValue: 402_000, apn: '044-512-09-00', lotSqft: 6_100 });
  const elcentro = await prop({ nickname: 'Palo Verde Triplex', address: '412 Palo Verde Ave', city: 'El Centro', county: 'Imperial', state: 'CA', zip: '92243', type: 'RESIDENTIAL_MULTI', acquisitionDate: D(2022, 3, 22), acquisitionPrice: 345_000, estimatedValue: 418_000, apn: '053-160-44-00', lotSqft: 6_500 });
  const brawley = await prop({ nickname: 'Mesquite Cottage', address: '88 Mesquite Ln', city: 'Brawley', county: 'Imperial', state: 'CA', zip: '92227', type: 'RESIDENTIAL_SINGLE', acquisitionDate: D(2023, 10, 1), acquisitionPrice: 199_000, estimatedValue: 236_000, apn: '047-271-12-00', lotSqft: 5_000, notes: 'Vacant — turnover after the last tenant moved out.' });
  const palmbay = await prop({ nickname: 'Heron Cove Bungalow', address: '3307 Heron Cove Dr NE', city: 'Palm Bay', county: 'Brevard', state: 'FL', zip: '32905', type: 'RESIDENTIAL_SINGLE', acquisitionDate: D(2022, 9, 12), acquisitionPrice: 312_000, estimatedValue: 349_000, apn: '28-37-15-HG-00012.0-0003.00', lotSqft: 8_276 });
  const lot = await prop({ nickname: 'Ocotillo Lot', address: '0 Ocotillo Rd', city: 'Seeley', county: 'Imperial', state: 'CA', zip: '92273', type: 'LAND', acquisitionDate: D(2024, 1, 15), acquisitionPrice: 48_000, estimatedValue: 55_000, apn: '051-330-18-00', lotSqft: 43_560 });
  const sold = await prop({ nickname: 'Lakeview Condo (sold)', address: '640 Lakeview Ter #12', city: 'Lake Elsinore', county: 'Riverside', state: 'CA', zip: '92530', type: 'RESIDENTIAL_SINGLE', status: 'SOLD', acquisitionDate: D(2017, 4, 3), acquisitionPrice: 228_000, estimatedValue: 365_000, notes: 'Sold — kept for history.' });
  bump('properties', 10);

  // ── Tenants, units, leases, rent ───────────────────────────────────────────────────────────────
  const FIRST = ['Ava', 'Marcus', 'Lena', 'Omar', 'Priya', 'Jordan', 'Camila', 'Theo', 'Nadia', 'Victor', 'Hannah', 'Malik', 'Sofia', 'Eli', 'Grace', 'Rafael', 'Ivy', 'Tomas', 'Leila', 'Owen', 'Mireya', 'Caleb', 'Yuki', 'Andre', 'Bianca', 'Felix', 'Rosalind', 'Dev'];
  const LAST = ['Whitfield', 'Okafor', 'Castellanos', 'Brennan', 'Iyer', 'Sandoval', 'Lindqvist', 'Haddad', 'Moreau', 'Pacheco', 'Kowalski', 'Ferreira', 'Nakamura', 'Delacroix', 'Abernathy', 'Quintero', 'Valdez', 'Ostrowski', 'Rahimi', 'Calloway'];
  const usedNames = new Set<string>();
  const personName = () => { for (;;) { const n = `${pick(FIRST)} ${pick(LAST)}`; if (!usedNames.has(n)) { usedNames.add(n); return n; } } };
  const phone = () => `(555) ${int(200, 899)}-${digits(4)}`;
  const emailOf = (name: string) => `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com`;

  type Habit = 'ontime' | 'late' | 'split' | 'falling-behind' | 'section8' | 'cash' | 'check' | 'commercial';
  interface LeaseSpec {
    p: { id: string }; unit: string; beds?: number; baths?: number; sqft?: number; people?: number; rent: number; start: Date; end?: Date;
    type?: 'FIXED_TERM' | 'MONTH_TO_MONTH'; status?: 'ACTIVE' | 'ENDED' | 'PENDING'; habit: Habit; deposit?: number; section8?: number;
    business?: string; raises?: [Date, number][]; lateFee?: number;
    /** The day of the month rent is due (1 unless said): a lease due the 15th is paid around the 15th, and not yet early in the month. */
    dueDay?: number;
    /** Moved in partway through a month, charged the full month then and this part month the month after (proratedNextMonth). */
    partNext?: number;
    /** Rent logged in Sollux only for the last n months (records that start partway: Mark rent paid to date). */
    loggedMonths?: number;
  }
  const units = new Map<string, string>();
  const leases: { id: string; spec: LeaseSpec; tenants: { id: string; fullName: string }[]; arrears: number; payments: { id: string; amount: number; paidDate: Date; method: string; periodDate: Date }[] }[] = [];
  const METHODS = ['ZELLE', 'ZELLE', 'ACH', 'VENMO', 'CHECK'] as const;

  async function lease(spec: LeaseSpec) {
    const unitKey = `${spec.p.id}:${spec.unit}`;
    let unitId = units.get(unitKey);
    if (!unitId) {
      unitId = (await db.unit.create({ data: { propertyId: spec.p.id, unitLabel: spec.unit, bedrooms: spec.beds ?? null, bathrooms: spec.baths ?? null, sqft: spec.sqft ?? null } })).id;
      units.set(unitKey, unitId); bump('units');
    }
    const people = await Promise.all(Array.from({ length: spec.people ?? 1 }, async () => {
      const fullName = personName();
      bump('tenants');
      return db.tenant.create({ data: { userId, fullName, email: emailOf(fullName), phone: phone() } });
    }));
    const startRent = spec.raises?.length ? spec.raises[0]![1] : spec.rent;
    const l = await db.lease.create({ data: {
      unitId, startDate: spec.start, endDate: spec.end ?? null, rentAmount: spec.rent, securityDeposit: spec.deposit ?? spec.rent,
      leaseType: spec.type ?? 'MONTH_TO_MONTH', status: spec.status ?? 'ACTIVE', rentDueDay: spec.dueDay ?? 1, ...(spec.partNext ? { firstMonthRent: spec.partNext, proratedNextMonth: true } : {}), businessName: spec.business ?? null,
      section8Amount: spec.section8 ?? null, lateFeeAmount: spec.lateFee ?? 75, lateFeeGraceDays: 5,
      leaseTenants: { create: people.map((t, i) => ({ tenantId: t.id, isPrimary: i === 0 })) },
    } });
    bump('leases');
    if (spec.raises) {
      let prev: number | null = null;
      for (const [at, amount] of spec.raises) { await db.rentChange.create({ data: { leaseId: l.id, effectiveDate: at, newAmount: amount, previousAmount: prev } }); prev = amount; bump('rentChanges'); }
    }
    await db.leaseDeposit.create({ data: { leaseId: l.id, amount: spec.deposit ?? startRent, paidDate: spec.start, method: 'CHECK', bankAccountId: operating.id } });
    bump('leaseDeposits');
    const entry = { id: l.id, spec, tenants: people.map(t => ({ id: t.id, fullName: t.fullName })), arrears: 0, payments: [] as { id: string; amount: number; paidDate: Date; method: string; periodDate: Date }[] };
    leases.push(entry);
    await rentHistory(entry);
    return entry;
  }

  const rentAt = (spec: LeaseSpec, period: Date) => {
    if (spec.partNext && ym(period) === ym(D(spec.start.getUTCFullYear(), spec.start.getUTCMonth() + 1, 1))) return spec.partNext;
    if (!spec.raises) return spec.rent;
    let r = spec.raises[0]![1];
    for (const [at, amount] of spec.raises) if (at <= period) r = amount;
    return r;
  };

  async function rentPay(leaseId: string, periodDate: Date, amount: number, paidDate: Date, method: string, extra: Partial<Prisma.RentPaymentUncheckedCreateInput> = {}) {
    const deposited = method === 'CHECK' || method === 'MONEY_ORDER'
      ? (paidDate < addDays(TODAY, -6) ? { depositedAt: addDays(paidDate, int(1, 4)), bankAccountId: operating.id } : {})
      : method === 'ZELLE' || method === 'ACH' || method === 'SECTION_8' ? { bankAccountId: operating.id } : {};
    const r = await db.rentPayment.create({ data: { leaseId, periodDate, amount: r2(amount), paidDate, method: method as never, status: 'RECEIVED', ...deposited, ...extra } });
    bump('rentPayments');
    return r;
  }

  async function rentHistory(entry: (typeof leases)[number]) {
    const { spec } = entry;
    const last = spec.end && spec.end < TODAY ? firstOf(spec.end) : firstOf(TODAY);
    let period = firstOf(spec.start > START ? spec.start : START);
    if (spec.loggedMonths) { const from = addMonths(firstOf(TODAY), -(spec.loggedMonths - 1)); if (from > period) period = from; }
    if (spec.status === 'PENDING') return;
    let behind = 0;
    while (period <= last) {
      const rent = rentAt(spec, period);
      const thisMonth = ym(period) === ym(TODAY);
      const push = (p: { id: string; amount: unknown; paidDate: Date; method: unknown; periodDate: Date }) => entry.payments.push({ id: p.id, amount: Number(p.amount), paidDate: p.paidDate, method: String(p.method), periodDate: p.periodDate });
      switch (spec.habit) {
        case 'ontime': case 'commercial': {
          const method = spec.habit === 'commercial' ? 'ACH' : pick(METHODS);
          // Around its due day; this month's not yet when that is still ahead.
          const at = addDays(period, (spec.dueDay ?? 1) - 1 + int(-3, 2));
          if (at <= TODAY) push(await rentPay(entry.id, period, rent, at, method));
          break;
        }
        case 'check': push(await rentPay(entry.id, period, rent, addDays(period, int(0, 4)), 'CHECK', { notes: `Check #${int(1001, 1999)}` })); break;
        case 'cash': push(await rentPay(entry.id, period, rent, addDays(period, int(1, 5)), chance(0.7) ? 'CASH' : 'MONEY_ORDER')); break;
        case 'late': {
          if (chance(0.35) && !thisMonth) {
            const fee = spec.lateFee ?? 75;
            await db.rentCharge.create({ data: { leaseId: entry.id, periodDate: period, kind: 'LATE_FEE', amount: fee } }); bump('rentCharges');
            push(await rentPay(entry.id, period, rent + fee, addDays(period, int(7, 14)), 'ZELLE', { notes: 'Rent with the late fee' }));
          } else push(await rentPay(entry.id, period, rent, addDays(period, int(0, 4)), 'ZELLE'));
          break;
        }
        case 'split': {
          const first = r2(rent * 0.55);
          push(await rentPay(entry.id, period, first, addDays(period, int(1, 3)), 'VENMO'));
          if (!thisMonth || TODAY.getUTCDate() > 17) push(await rentPay(entry.id, period, rent - first, addDays(period, int(14, 17)), 'VENMO'));
          break;
        }
        case 'falling-behind': {
          const monthsLeft = Math.round((firstOf(TODAY).getTime() - period.getTime()) / (30.4 * DAY));
          if (monthsLeft > 5) push(await rentPay(entry.id, period, rent, addDays(period, int(0, 5)), 'ZELLE'));
          else if (monthsLeft > 0) { const paid = monthsLeft > 2 ? 1_200 : 800; behind += rent - paid; push(await rentPay(entry.id, period, paid, addDays(period, int(6, 15)), 'CASH_APP', { notes: 'Part of the rent' })); }
          else behind += rent;
          break;
        }
        case 'section8': {
          const hap = spec.section8 ?? 0;
          push(await rentPay(entry.id, period, hap, addDays(period, int(1, 3)), 'SECTION_8', { notes: 'Housing authority payment (HAP)' }));
          push(await rentPay(entry.id, period, rent - hap, addDays(period, int(3, 6)), 'CASH'));
          break;
        }
      }
      period = D(period.getUTCFullYear(), period.getUTCMonth() + 1, 1);
    }
    if (behind > 0) { entry.arrears = behind; await db.lease.update({ where: { id: entry.id }, data: { arrearsBalance: behind } }); }
  }

  const y = TODAY.getUTCFullYear();
  const seaA = await lease({ p: seaview, unit: 'A', beds: 2, baths: 1, sqft: 940, people: 2, rent: 2_725, start: D(y - 4, 8, 1), habit: 'ontime', raises: [[D(y - 4, 8, 1), 2_450], [D(y - 2, 8, 1), 2_575], [D(y - 1, 8, 1), 2_650], [D(y, 8, 1), 2_725]] });
  await lease({ p: seaview, unit: 'B', beds: 2, baths: 1, sqft: 940, rent: 2_575, start: D(y - 3, 2, 1), habit: 'late' });
  const seaC = await lease({ p: seaview, unit: 'C', beds: 2, baths: 1, sqft: 960, people: 2, rent: 2_700, start: D(y - 2, 5, 1), habit: 'falling-behind' });
  const seaD = await lease({ p: seaview, unit: 'D', beds: 1, baths: 1, sqft: 710, rent: 2_495, start: D(y - 1, 0, 15), type: 'FIXED_TERM', end: D(y + 1, 0, 14), habit: 'ontime', dueDay: 15 });
  const cafe = await lease({ p: storefront, unit: 'Suite 100', sqft: 1_350, rent: 3_850, start: D(y - 3, 3, 1), end: D(y + 2, 2, 31), type: 'FIXED_TERM', habit: 'commercial', business: 'Tidewater Coffee Co.', deposit: 7_700 });
  await lease({ p: storefront, unit: 'Apt 1', beds: 1, baths: 1, sqft: 620, rent: 1_950, start: D(y - 2, 9, 1), habit: 'split' });
  await lease({ p: storefront, unit: 'Apt 2', beds: 2, baths: 1, sqft: 780, people: 3, rent: 2_125, start: D(y - 3, 6, 1), habit: 'section8', section8: 1_640 });
  await lease({ p: orchard, unit: 'Front', beds: 3, baths: 2, sqft: 1_280, people: 3, rent: 3_150, start: D(y - 2, 6, 1), habit: 'ontime' });
  await lease({ p: orchard, unit: 'Back', beds: 2, baths: 1, sqft: 980, rent: 2_725, start: D(y - 2, 7, 15), habit: 'check' });
  await lease({ p: orchard, unit: 'ADU', beds: 1, baths: 1, sqft: 540, rent: 1_895, start: D(y, TODAY.getUTCMonth() + 1, 1), type: 'FIXED_TERM', end: D(y + 1, TODAY.getUTCMonth(), 30), status: 'PENDING', habit: 'ontime' });
  await lease({ p: imperial, unit: 'House', beds: 3, baths: 2, sqft: 1_420, people: 4, rent: 1_825, start: D(y - 5, 1, 1), habit: 'late', lateFee: 50 });
  await lease({ p: elcentro, unit: 'Unit 1', beds: 2, baths: 1, sqft: 820, rent: 1_350, start: D(y - 3, 4, 1), habit: 'cash' });
  await lease({ p: elcentro, unit: 'Unit 2', beds: 2, baths: 1, sqft: 820, rent: 1_250, start: D(y - 3, 1, 1), end: D(y, 2, 31), status: 'ENDED', habit: 'ontime' });
  await lease({ p: elcentro, unit: 'Unit 2', beds: 2, baths: 1, sqft: 820, rent: 1_325, start: D(y, 4, 12), habit: 'ontime', partNext: 860 });
  await lease({ p: elcentro, unit: 'Unit 3', beds: 1, baths: 1, sqft: 640, rent: 1_195, start: D(y - 4, 7, 1), habit: 'check', loggedMonths: 6 });
  await lease({ p: brawley, unit: 'House', beds: 2, baths: 1, sqft: 900, rent: 1_150, start: D(y - 3, 11, 1), end: addMonths(firstOf(TODAY), -2), status: 'ENDED', habit: 'cash' });
  const heron = await lease({ p: palmbay, unit: 'House', beds: 3, baths: 2, sqft: 1_510, people: 2, rent: 2_190, start: D(y - 1, 6, 1), end: D(y + 1, 5, 30), type: 'FIXED_TERM', habit: 'ontime', dueDay: 15 });
  await db.scheduledRentIncrease.create({ data: { leaseId: heron.id, effectiveDate: D(y + 1, 6, 1), percent: 3.5, note: 'Renewal increase in the lease' } });
  await db.leaseUtilityCharge.createMany({ data: [{ leaseId: cafe.id, category: 'WATER', amount: 85, note: 'Water/sewer share (NNN)' }, { leaseId: cafe.id, category: 'TRASH', amount: 65, note: 'Trash share (NNN)' }] });
  await db.leasePaymentAlias.create({ data: { leaseId: seaA.id, name: `${seaA.tenants[0]!.fullName.split(' ')[0]![0]}. ${seaA.tenants[0]!.fullName.split(' ')[1]}`, note: 'How the bank shows their Zelle' } });
  // A 3-day notice as served, in the owner's form: the back rent by month on its due day, oldest month in part.
  {
    const owed = Math.max(0, seaC.arrears - 2_700);
    const served = addDays(TODAY, -34);
    const lines: { amount: number; dueDate: string }[] = [];
    for (let i = 1, left = owed; left > 0.005 && i <= 12; i++) {
      const amount = Math.min(2_700, left);
      lines.unshift({ amount, dueDate: ymd(addMonths(firstOf(served), -i + 1)) });
      left -= amount;
    }
    const payable = { name: 'Alex Morgan', phone: '(555) 010-2200', address: '400 Harbor View Dr, Oceanside, CA 92054', email: 'rent@example.com', hours: 'Monday through Friday from 9:00 AM - 5:00 PM' };
    await db.rentNotice.create({ data: {
      leaseId: seaC.id, noticeDate: served, lineItems: lines as unknown as Prisma.InputJsonValue, totalDue: owed, signedByName: 'Alex Morgan', signedByPhone: payable.phone,
      detailsJson: { to: seaC.tenants.map(t => t.fullName).join(', '), premises: '2418 Driftwood Ct, Unit C, Oceanside, CA 92056, San Diego County', payable } as unknown as Prisma.InputJsonValue,
    } });
    await db.user.update({ where: { id: userId }, data: { rentPayableToJson: { ...payable, signer: 'Alex Morgan' } } });
  }
  bump('rentNotices');
  await db.lease.update({ where: { id: seaA.id }, data: { nextIncreaseDate: D(y + 1, 8, 1), nextIncreasePercent: 3 } });

  // Tenant portal: unit A's first tenant signs in (locally, scripts/dev/clerkStub.cjs's "user_tenant_mock").
  if (opts.tenantClerkUserId) await db.tenantPortalAccess.create({ data: { tenantId: seaA.tenants[0]!.id, ownerUserId: userId, email: emailOf(seaA.tenants[0]!.fullName), clerkUserId: opts.tenantClerkUserId, acceptedAt: addDays(TODAY, -60) } });

  // ── Utility accounts, bills and payments ───────────────────────────────────────────────────────
  type Habit2 = 'autopay' | 'ontime' | 'late' | 'behind' | 'partial' | 'plan' | 'nem' | 'escrow';
  interface AcctSpec {
    p: { id: string; address: string; city: string; state: string; zip: string }; unitId?: string; provider: string; slug: string;
    category: 'ELECTRIC' | 'GAS' | 'WATER' | 'SEWER' | 'TRASH' | 'INTERNET' | 'PHONE' | 'HOA' | 'LOAN' | 'INSURANCE' | 'SOLAR';
    /** base: the monthly rate — a bimonthly, quarterly or annual bill is that many months of it. */
    cadence?: 'MONTHLY' | 'BIMONTHLY' | 'QUARTERLY' | 'ANNUAL'; base: number; season?: 'summer' | 'winter' | 'flat'; day: number; dueAfter?: number;
    habit: Habit2; source: 'portal' | 'email' | 'pdf_import'; personal?: boolean; memberId?: string; lateFee?: number; serviceLabel?: string;
    from?: Date; inactive?: boolean; loginUrl?: string; escrowLoanId?: string;
    /** Yearly growth of the bills (a rising bill, an insurance premium up). */
    growth?: number;
    /** Payments before this date were made but never logged in Sollux (records start partway: Catch up). */
    logFrom?: Date;
    /** The newest bill has not come in yet (Statements by month: expected, not here). */
    stopEarly?: boolean;
    /** An unpaid balance comes back on the next bill this much bigger, the fee not listed (City of Imperial's 10%). */
    fold?: number;
    /** Paid by card with a processing fee on top of each payment. */
    cardFee?: number;
    /** A portal that shows each bill as a page, saved in place of a PDF it never gives (Tyler self service). */
    pagesOnly?: boolean;
    lookupCustomerId?: string; lookupName?: string; lookupZip?: string; accountNumber?: string; unitLabel?: string;
  }
  const SPLITS: Record<string, [string, number][]> = {
    ELECTRIC: [['Electric delivery charges', 0.57], ['Electric generation charges', 0.35], ['Taxes and fees', 0.08]],
    SOLAR: [['Net energy charges', 0.9], ['Taxes and fees', 0.1]],
    GAS: [['Gas transportation', 0.55], ['Gas commodity', 0.38], ['Taxes and fees', 0.07]],
    WATER: [['Water service charge', 0.24], ['Water usage', 0.44], ['Sewer service', 0.32]],
    SEWER: [['Sewer service', 1]],
    TRASH: [['Trash and recycling service', 0.91], ['Fuel and environmental fee', 0.09]],
    INTERNET: [['Internet service', 0.86], ['Equipment rental', 0.14]],
    PHONE: [['Plan', 0.81], ['Taxes, fees and surcharges', 0.19]],
    HOA: [['Quarterly assessment', 1]],
    LOAN: [['Monthly payment', 1]],
    INSURANCE: [['Premium installment', 1]],
  };
  const USAGE: Record<string, [number, string] | undefined> = { ELECTRIC: [0.41, 'kWh'], SOLAR: [0.41, 'kWh'], GAS: [2.05, 'therms'], WATER: [11.6, 'HCF'] };
  const seasonOf = (s: AcctSpec, d: Date) => {
    const m = d.getUTCMonth();
    if (s.season === 'summer') return 1 + 0.5 * Math.max(0, Math.cos(((m - 7) / 12) * 2 * Math.PI));
    if (s.season === 'winter') return 1 + 0.75 * Math.max(0, Math.cos((m / 12) * 2 * Math.PI));
    return 1;
  };
  const step = (c?: string) => c === 'BIMONTHLY' ? 2 : c === 'QUARTERLY' ? 3 : c === 'ANNUAL' ? 12 : 1;
  const payMethod = (h: Habit2) => h === 'autopay' ? 'AUTOPAY' : pick(['ONLINE', 'ONLINE', 'ACH', 'CARD', 'CHECK']);
  const accounts: { id: string; spec: AcctSpec; statements: { id: string; statementDate: Date; dueDate: Date; amountDue: number; carried: number }[] }[] = [];
  const outLines: { accountId: string; statementId: string; amount: number; date: Date; name: string; propertyId: string }[] = [];

  async function utility(s: AcctSpec) {
    const number = s.accountNumber ?? (s.category === 'LOAN' ? `SF${digits(8)}` : s.category === 'INSURANCE' ? `PF-${digits(7)}` : `${digits(4)} ${digits(3)} ${digits(3)}`);
    const acct = await db.utilityAccount.create({ data: {
      propertyId: s.p.id, providerName: s.provider, providerSlug: s.slug, category: s.category, accountNumber: number, unitId: s.unitId ?? null,
      serviceLabel: s.serviceLabel ?? null, billingCadence: s.cadence ?? 'MONTHLY', isPersonal: !!s.personal, memberId: s.memberId ?? null,
      isActive: !s.inactive, lateFeeFixed: s.lateFee ?? null, graceDays: s.lateFee ? 0 : null, hasTrueUp: s.habit === 'nem',
      trueUpDate: s.habit === 'nem' ? D(TODAY.getUTCMonth() >= 3 ? y + 1 : y, 3, 18) : null, loginUrl: s.loginUrl ?? null,
      escrowLoanId: s.escrowLoanId ?? null, lookupCustomerId: s.lookupCustomerId ?? null, lookupName: s.lookupName ?? null, lookupZip: s.lookupZip ?? null,
      lastSyncedAt: s.source === 'portal' ? addDays(TODAY, -int(0, 3)) : null, lastSyncStatus: s.source === 'portal' ? 'SUCCESS' : null,
    } });
    bump('utilityAccounts');
    const entry = { id: acct.id, spec: s, statements: [] as (typeof accounts)[number]['statements'] };
    accounts.push(entry);
    const months = step(s.cadence);
    const from = s.from ?? START;
    let at = D(from.getUTCFullYear(), from.getUTCMonth(), s.day);
    if (at < from) at = D(at.getUTCFullYear(), at.getUTCMonth() + 1, s.day);
    let carry = 0, lateFeeNext = 0, deferredTotal = 0, i = 0;
    const lastBills: string[] = [];
    // A growing bill sways from month to month the same way every year: the same months a year apart differ by the
    // growth alone, so Where you can save finds it on any day the demo is loaded. A fresh sway each month could
    // cancel the growth (±12% a month against 32% a year), and which draws a month got depended on the day.
    const swayOfMonth = new Map<number, number>();
    while (at <= TODAY && !(s.inactive && at > addMonths(TODAY, -3))) {
      if (s.stopEarly && addDays(at, 30 * months) > TODAY) break;
      const due = addDays(at, s.dueAfter ?? 21);
      const periodStart = D(at.getUTCFullYear(), at.getUTCMonth() - months, at.getUTCDate() - 3);
      const flat = s.season === 'flat' || s.category === 'INTERNET' || s.category === 'PHONE' || s.category === 'HOA' || s.category === 'LOAN' || s.category === 'INSURANCE';
      const grown = s.growth ? Math.pow(s.growth, (at.getTime() - START.getTime()) / (365 * DAY)) : 1;
      // Drawn either way, so every other account's figures are what they were.
      let sway = flat ? 1 : between(0.88, 1.12);
      if (s.growth && !flat) { sway = swayOfMonth.get(at.getUTCMonth()) ?? sway; swayOfMonth.set(at.getUTCMonth(), sway); }
      let charge = r2(s.base * grown * seasonOf(s, at) * sway * months);
      const lines: Record<string, number> = {};
      for (const [label, share] of SPLITS[s.category] ?? [['Charges', 1]]) lines[label] = r2(charge * share);
      let deferred: number | null = null, notes: string | null = null;
      // Net metering: most of each month's energy cost waits for the yearly true-up in April.
      const trueUpMonth = s.habit === 'nem' && at.getUTCMonth() === 3;
      if (s.habit === 'nem') {
        if (trueUpMonth && i > 0) { charge = r2(deferredTotal + 12.4); deferredTotal = 0; Object.keys(lines).forEach(k => delete lines[k]); lines['Annual true-up'] = r2(charge - 12.4); lines['Minimum charges'] = 12.4; notes = 'Annual net-metering true-up'; }
        else { deferred = r2(charge - 14.25); deferredTotal = r2(deferredTotal + deferred); }
      }
      const fee = lateFeeNext; lateFeeNext = 0;
      if (fee) lines['Late fee'] = fee;
      // A payment arrangement for an old balance, six installments on the bills from eight months ago.
      const planMonth = s.habit === 'plan' && at >= addMonths(firstOf(TODAY), -8) && at < addMonths(firstOf(TODAY), -2);
      const plan = planMonth ? 165 : 0;
      if (plan) lines['Payment arrangement installment'] = plan;
      const amountDue = r2(charge + fee + plan);
      const balance = r2(amountDue + carry - (deferred ?? 0));
      const usage = USAGE[s.category];
      const key = `${userId}/${s.p.id}/${acct.id}/${ym(at)}/statement.pdf`;
      const newest = addDays(at, 30 * months) > TODAY;
      const raw = {
        source: s.source, demo: true, ...(s.pagesOnly ? { pageSaved: true, pdfToCome: false } : {}), chargeBreakdown: lines, statedTotalDue: balance, previousBalance: carry, currentCharges: amountDue,
        accountNumber: number, serviceAddress: `${s.p.address}, ${s.p.city}, ${s.p.state} ${s.p.zip}`,
      };
      const st = await db.statement.create({ data: {
        utilityAccountId: acct.id, statementDate: at, dueDate: due, billingPeriodStart: periodStart, billingPeriodEnd: addDays(at, -3),
        amountDue, pastDueCarried: carry ? r2(carry) : null, balance, penaltiesFees: fee || null, chargesExcludingFees: r2(charge),
        paymentPlanAmount: plan || null, trueUpDeferred: deferred, trueUpBalance: s.habit === 'nem' && !trueUpMonth ? deferredTotal : null,
        usageValue: usage ? r2((charge * 0.5) / usage[0]) : null, usageUnit: usage?.[1] ?? null, notes,
        sourceType: s.source === 'portal' ? 'SCRAPER' : s.source === 'email' ? 'EMAIL' : 'MANUAL',
        rawDataJson: raw as Prisma.InputJsonValue,
      } });
      bump('statements');
      entry.statements.push({ id: st.id, statementDate: at, dueDate: due, amountDue, carried: carry });
      lastBills.push(st.id);
      if (newest || lastBills.length > 0) {
        // PDFs for the two newest bills of each account (older ones are "on file" without one).
        const nextAt = D(at.getUTCFullYear(), at.getUTCMonth() + months, s.day);
        const nextNext = D(at.getUTCFullYear(), at.getUTCMonth() + 2 * months, s.day);
        if (nextNext > TODAY) {
          const k = await writePdf(key, `${s.provider} — statement`, [
            ['Account number:', number], ['Service address:', `${s.p.address}, ${s.p.city}, ${s.p.state} ${s.p.zip}`],
            ['Statement date:', ymd(at)], ['Due date:', ymd(due)], ['', ''],
            ['Previous balance:', money(carry)], ...Object.entries(lines).map(([k2, v]) => [`${k2}:`, money(v)] as [string, string]),
            ...(deferred ? [['Deferred to annual true-up:', `-${money(deferred)}`] as [string, string]] : []),
            ['', ''], ['Total amount due', money(balance)],
          ], `Billing period ${ymd(periodStart)} to ${ymd(addDays(at, -3))}.${nextAt > TODAY ? '' : ''}`);
          if (k) await db.statement.update({ where: { id: st.id }, data: { pdfS3Key: k } });
        }
      }
      // What was paid on it, and when.
      const payable = balance;
      const pays: { date: Date; amount: number; extra?: Partial<Prisma.PaymentUncheckedCreateInput> }[] = [];
      const nextStatement = addDays(at, 30 * months);
      const monthsAgo = Math.round((TODAY.getTime() - at.getTime()) / (30.4 * DAY));
      if (s.habit === 'escrow') { /* the lender pays it from escrow */ }
      else if (due > TODAY) { /* not due yet */ }
      else if (s.habit === 'behind' && monthsAgo <= 2) { /* the last two left unpaid */ }
      else if (s.habit === 'partial' && monthsAgo === 4) pays.push({ date: addDays(due, -2), amount: r2(payable * 0.6) });
      else if (s.habit === 'late' && chance(0.3)) { pays.push({ date: addDays(due, int(3, 7)), amount: payable }); lateFeeNext = s.lateFee ?? 10; }
      else if (s.habit === 'autopay') pays.push({ date: addDays(due, -2), amount: payable });
      else pays.push({ date: addDays(due, -int(2, 9)), amount: payable, ...(plan ? { extra: { planApplied: plan } } : {}) });
      let paidBefore = 0;
      for (const p of pays) {
        if (p.date > TODAY) continue;
        const method = s.cardFee ? 'CARD' : payMethod(s.habit);
        if (s.logFrom && p.date < s.logFrom) { if (p.date < nextStatement) paidBefore += p.amount; continue; }
        const bank = s.personal || s.p.id === home.id ? (s.memberId === mom.id ? momChk : personalChk) : operating;
        const pay = await db.payment.create({ data: {
          utilityAccountId: acct.id, statementId: st.id, amount: p.amount, paymentDate: p.date, paymentMethod: method, status: 'PAID',
          bankAccountId: method === 'CARD' ? null : bank.id, confirmationNumber: chance(0.6) ? `C${digits(9)}` : null, ...(p.extra ?? {}),
          ...(s.cardFee ? { feeAmount: s.cardFee, notes: 'Paid by card on the city website (convenience fee)' } : {}),
        } });
        bump('payments');
        if (p.date < nextStatement) paidBefore += p.amount;
        if (method !== 'CARD' && bank === operating && p.date > addDays(TODAY, -75)) outLines.push({ accountId: acct.id, statementId: st.id, amount: p.amount, date: p.date, name: `${s.provider.toUpperCase()} ${method === 'AUTOPAY' ? 'AUTOPAY' : 'BILL PAY'} ${digits(6)}`, propertyId: s.p.id });
        void pay;
      }
      const left = r2(Math.max(0, payable - paidBefore));
      carry = left > 0.005 && s.fold ? r2(left * (1 + s.fold)) : left;
      at = D(at.getUTCFullYear(), at.getUTCMonth() + months, s.day);
      i++;
    }
    return entry;
  }

  const sea = { ...seaview }, st = { ...storefront }, hm = { ...home }, oc = { ...orchard }, im = { ...imperial }, ec = { ...elcentro }, br = { ...brawley }, pb = { ...palmbay };
  const seaWater = await utility({ p: sea, provider: 'City of Oceanside', slug: 'city-oceanside', category: 'WATER', cadence: 'BIMONTHLY', base: 205, season: 'summer', day: 6, habit: 'ontime', source: 'portal' });
  const seaTrash = await utility({ p: sea, provider: 'Waste Management', slug: 'wm', category: 'TRASH', base: 168.4, season: 'flat', day: 11, habit: 'autopay', source: 'portal' });
  await utility({ p: sea, provider: 'SDG&E', slug: 'sdge', category: 'ELECTRIC', base: 74, season: 'summer', day: 19, habit: 'autopay', source: 'portal', serviceLabel: 'House meter (common areas)' });
  await utility({ p: sea, provider: 'SoCalGas', slug: 'socal-gas', category: 'GAS', base: 96, season: 'winter', day: 23, habit: 'plan', source: 'email' });
  await utility({ p: st, provider: 'SDG&E', slug: 'sdge', category: 'ELECTRIC', base: 205, season: 'summer', day: 14, habit: 'late', lateFee: 18.5, source: 'portal', serviceLabel: 'Suite 100', growth: 1.45 });
  await utility({ p: st, provider: 'SDG&E', slug: 'sdge', category: 'ELECTRIC', base: 41, season: 'summer', day: 14, habit: 'autopay', source: 'portal', serviceLabel: 'Apartments' });
  await utility({ p: st, provider: 'City of Oceanside', slug: 'city-oceanside', category: 'WATER', cadence: 'BIMONTHLY', base: 162, season: 'summer', day: 8, habit: 'ontime', source: 'portal' });
  await utility({ p: st, provider: 'Waste Management', slug: 'wm', category: 'TRASH', base: 211.75, season: 'flat', day: 11, habit: 'ontime', source: 'email' });
  await utility({ p: st, provider: 'Cox Business', slug: 'cox', category: 'INTERNET', base: 139.99, season: 'flat', day: 3, habit: 'autopay', source: 'email' });
  await utility({ p: hm, provider: 'SDG&E', slug: 'sdge', category: 'ELECTRIC', base: 118, season: 'summer', day: 22, habit: 'nem', source: 'portal', serviceLabel: 'Solar (net metering)' });
  await utility({ p: hm, provider: 'SoCalGas', slug: 'socal-gas', category: 'GAS', base: 44, season: 'winter', day: 25, habit: 'autopay', source: 'portal' });
  await utility({ p: hm, provider: 'Vista Irrigation District', slug: 'gmail-fallback', category: 'WATER', cadence: 'BIMONTHLY', base: 148, season: 'summer', day: 2, habit: 'ontime', source: 'email' });
  await utility({ p: hm, provider: 'Waste Management', slug: 'wm', category: 'TRASH', cadence: 'QUARTERLY', base: 52.3, season: 'flat', day: 1, habit: 'ontime', source: 'email' });
  await utility({ p: hm, provider: 'AT&T', slug: 'gmail-fallback', category: 'INTERNET', base: 80, season: 'flat', day: 9, habit: 'autopay', source: 'email' });
  await utility({ p: hm, provider: 'Cox', slug: 'cox', category: 'INTERNET', base: 55, season: 'flat', day: 26, habit: 'autopay', source: 'email', serviceLabel: 'Second line, kept after a move (duplicate service)' });
  await utility({ p: hm, provider: 'T-Mobile', slug: 'gmail-fallback', category: 'PHONE', base: 186.4, season: 'flat', day: 16, habit: 'autopay', source: 'email', personal: true, serviceLabel: 'Family plan (4 lines)' });
  await utility({ p: hm, provider: 'AT&T Wireless', slug: 'gmail-fallback', category: 'PHONE', base: 62.18, season: 'flat', day: 12, habit: 'ontime', source: 'pdf_import', personal: true, memberId: mom.id, serviceLabel: "Rosa's phone" });
  await utility({ p: oc, provider: 'SDG&E', slug: 'sdge', category: 'ELECTRIC', base: 57, season: 'summer', day: 17, habit: 'ontime', source: 'portal', serviceLabel: 'ADU (owner-paid until it rents)' });
  await utility({ p: oc, provider: 'Vista Irrigation District', slug: 'gmail-fallback', category: 'WATER', cadence: 'BIMONTHLY', base: 236, season: 'summer', day: 2, habit: 'ontime', source: 'email' });
  await utility({ p: oc, provider: 'Republic Services', slug: 'republic-services', category: 'TRASH', base: 97.6, season: 'flat', day: 20, habit: 'partial', source: 'portal', logFrom: addMonths(firstOf(TODAY), -9) });
  await utility({ p: im, provider: 'IID', slug: 'iid', category: 'ELECTRIC', base: 131, season: 'summer', day: 5, habit: 'ontime', source: 'portal', stopEarly: true });
  const impWater = await utility({ p: im, provider: 'City of Imperial', slug: 'gmail-fallback', category: 'WATER', base: 88.7, season: 'summer', day: 15, habit: 'behind', fold: 0.1, source: 'portal', lookupName: 'DRIFTWOOD HOLDINGS LLC', loginUrl: 'https://www.invoicecloud.com/portal/(S(demo))/2/customerlocator.aspx?bg=demo' });
  await utility({ p: ec, provider: 'IID', slug: 'iid', category: 'ELECTRIC', base: 64, season: 'summer', day: 7, habit: 'autopay', source: 'portal', serviceLabel: 'House meter' });
  await utility({ p: ec, provider: 'City of El Centro', slug: 'gmail-fallback', category: 'WATER', base: 141.2, season: 'summer', day: 25, habit: 'ontime', source: 'portal', pagesOnly: true, lookupCustomerId: '004417', accountNumber: '12-3456-01', loginUrl: 'https://elcentroca-demo.munisselfservice.com/citizens/UtilityBilling/Default.aspx' });
  await utility({ p: br, provider: 'IID', slug: 'iid', category: 'ELECTRIC', base: 28, season: 'summer', day: 6, habit: 'ontime', source: 'portal', serviceLabel: 'Vacant — minimum service' });
  await utility({ p: br, provider: 'City of Brawley', slug: 'city-brawley', category: 'WATER', base: 61.5, season: 'flat', day: 18, habit: 'late', lateFee: 6.15, source: 'portal', cardFee: 2.95 });
  await utility({ p: br, provider: 'AT&T', slug: 'gmail-fallback', category: 'INTERNET', base: 65, season: 'flat', day: 8, habit: 'autopay', source: 'email', serviceLabel: 'Left on after the tenant moved out' });
  await utility({ p: pb, provider: 'FPL', slug: 'fpl', category: 'ELECTRIC', base: 41, season: 'summer', day: 10, habit: 'autopay', source: 'portal', serviceLabel: 'Common/irrigation meter' });
  await utility({ p: pb, provider: 'Brevard County Water', slug: 'gmail-fallback', category: 'WATER', base: 58.9, season: 'flat', day: 21, habit: 'ontime', source: 'email' });
  await utility({ p: pb, provider: 'Keystone HOA', slug: 'gmail-fallback', category: 'HOA', cadence: 'QUARTERLY', base: 145, season: 'flat', day: 1, dueAfter: 30, habit: 'ontime', source: 'email' });
  await utility({ p: { ...sold }, provider: 'SCE', slug: 'gmail-fallback', category: 'ELECTRIC', base: 61, season: 'summer', day: 12, habit: 'ontime', source: 'email', inactive: true, from: addMonths(START, 0) });

  // ── Loans ─────────────────────────────────────────────────────────────────────────────────────
  const pmt = (principal: number, ratePct: number, n: number) => { const r = ratePct / 1200; return r === 0 ? principal / n : (principal * r) / (1 - Math.pow(1 + r, -n)); };
  interface LoanSpec {
    p?: { id: string }; type: 'MORTGAGE' | 'HELOC' | 'DSCR' | 'COMMERCIAL' | 'SELLER_FINANCING' | 'AUTO' | 'INSTALLMENT_PLAN';
    lender: string; amount: number; rate: number; term: number; origin: Date; escrow?: number; dueDay?: number; interestOnly?: boolean;
    balloonYears?: number; method?: string; personal?: boolean; memberId?: string; utilityAccountId?: string; bank?: { id: string };
    paymentUrl?: string; returnedMonthsAgo?: number;
    /** Payments logged in Sollux only for the last n months (Mark mortgages paid to date). */
    loggedMonths?: number; rateIndex?: string; rateMargin?: number;
  }
  const loans: { id: string; spec: LoanSpec; monthly: number }[] = [];
  async function loan(s: LoanSpec) {
    const monthly = r2(s.interestOnly ? (s.amount * s.rate) / 1200 : pmt(s.amount, s.rate, s.term));
    const l = await db.loan.create({ data: {
      userId, propertyId: s.p?.id ?? null, loanType: s.type, lender: s.lender, accountLast4: digits(4), originalAmount: s.amount, interestRate: s.rate,
      originationDate: s.origin, firstPaymentDate: D(s.origin.getUTCFullYear(), s.origin.getUTCMonth() + 2, s.dueDay ?? 1),
      maturityDate: D(s.origin.getUTCFullYear(), s.origin.getUTCMonth() + 1 + (s.balloonYears ? s.balloonYears * 12 : s.term), s.dueDay ?? 1),
      monthlyPayment: r2(monthly + (s.escrow ?? 0)), escrowAmount: s.escrow ?? null, dueDay: s.dueDay ?? 1, gracePeriodDays: 15,
      balloonPaymentAmount: null, isPersonal: !!s.personal, memberId: s.memberId ?? null, isActive: true, utilityAccountId: s.utilityAccountId ?? null,
      payFromBankAccountId: (s.bank ?? operating).id, paymentType: s.interestOnly ? 'INTEREST_ONLY' : 'AMORTIZING', paymentUrl: s.paymentUrl ?? null,
      rateType: s.type === 'HELOC' ? 'VARIABLE' : 'FIXED', rateIndex: s.rateIndex ?? null, rateMargin: s.rateMargin ?? null,
    } });
    bump('loans');
    // The balance month by month from the start, and the payments of the window.
    let balance = s.amount;
    let due = D(s.origin.getUTCFullYear(), s.origin.getUTCMonth() + 2, s.dueDay ?? 1);
    let lastBalance = balance;
    while (due <= TODAY) {
      const interest = r2((balance * s.rate) / 1200);
      const principal = s.interestOnly ? 0 : r2(Math.min(balance, monthly - interest));
      balance = r2(balance - principal);
      if (due >= START) {
        const late = chance(0.06);
        const date = addDays(due, late ? int(16, 22) : int(-4, 3));
        const unlogged = s.loggedMonths != null && due < addMonths(firstOf(TODAY), -(s.loggedMonths - 1));
        if (date <= TODAY && !unlogged) {
          const amount = r2(monthly + (s.escrow ?? 0) + (late ? 45 : 0));
          const returned = s.returnedMonthsAgo != null && ym(due) === ym(addMonths(firstOf(TODAY), -s.returnedMonthsAgo));
          if (returned) {
            await db.returnedPayment.create({ data: { userId, loanId: l.id, amount, sentOn: addDays(due, -2), returnedOn: addDays(due, 3), periodDate: firstOf(due), method: s.method ?? 'ACH', reason: 'Insufficient funds (R01)', bankFee: 35, lenderFee: 25, notes: 'Sent again from the reserve account three days later' } });
            bump('returnedPayments');
          }
          await db.loanPayment.create({ data: {
            loanId: l.id, date: returned ? addDays(due, 6) : date, amount, billAmount: r2(monthly + (s.escrow ?? 0)), lateFee: late ? 45 : null,
            principal, interest, escrow: s.escrow ?? null, balanceAfter: balance, periodDate: firstOf(due), method: s.method ?? 'ACH',
            confirmationNumber: chance(0.7) ? `${digits(10)}` : null, status: 'PAID',
          } });
          bump('loanPayments');
          lastBalance = balance;
        }
      } else lastBalance = balance;
      due = D(due.getUTCFullYear(), due.getUTCMonth() + 1, s.dueDay ?? 1);
    }
    await db.loan.update({ where: { id: l.id }, data: { currentBalance: lastBalance } });
    loans.push({ id: l.id, spec: s, monthly });
    return l;
  }
  const seaLoan = await loan({ p: seaview, type: 'MORTGAGE', lender: 'Harborline Home Loans', amount: 1_116_000, rate: 3.375, term: 360, origin: D(2020, 7, 14), escrow: 1_412.6, paymentUrl: 'https://example.com/harborline' });
  await loan({ p: storefront, type: 'COMMERCIAL', lender: 'Pacific Crest Bank', amount: 728_000, rate: 6.25, term: 300, origin: D(2023, 2, 2), balloonYears: 10, dueDay: 5 });
  const homeLoan = await loan({ p: home, type: 'MORTGAGE', lender: 'Summit Federal Credit Union', amount: 652_000, rate: 2.875, term: 360, origin: D(2021, 1, 19), escrow: 960.15, bank: personalChk });
  await loan({ p: home, type: 'HELOC', lender: 'Summit Federal Credit Union', amount: 38_400, rate: 8.5, term: 120, origin: D(2024, 3, 2), interestOnly: true, dueDay: 15, bank: personalChk, rateIndex: 'PRIME', rateMargin: 1 });
  await loan({ p: orchard, type: 'DSCR', lender: 'Northpoint Investor Lending', amount: 660_000, rate: 7.125, term: 360, origin: D(2024, 5, 7), escrow: 1_102.4 });
  const sellerNote = await loan({ p: elcentro, type: 'SELLER_FINANCING', lender: 'Seller note — H. Abernathy', amount: 241_500, rate: 6, term: 360, origin: D(2022, 3, 22), balloonYears: 5, method: 'CHECK' });
  await loan({ p: imperial, type: 'MORTGAGE', lender: 'Valley Mortgage Co.', amount: 231_200, rate: 4.25, term: 360, origin: D(2019, 9, 30), escrow: 341.2, loggedMonths: 7 });
  await loan({ p: palmbay, type: 'MORTGAGE', lender: 'Sunshine Coast Mortgage', amount: 249_600, rate: 5.5, term: 360, origin: D(2022, 9, 12), escrow: 618.9, returnedMonthsAgo: 7 });
  await loan({ type: 'AUTO', lender: 'Desert Auto Finance', amount: 28_500, rate: 6.9, term: 72, origin: D(y - 2, 4, 20), dueDay: 20, personal: true, memberId: brother.id, bank: personalChk });
  // A solar loan billed like a utility: its own account with monthly statements, the loan linked to it.
  const solar = await utility({ p: hm, provider: 'Service Finance Company', slug: 'gmail-fallback', category: 'LOAN', base: 231.18, season: 'flat', day: 4, dueAfter: 24, habit: 'autopay', source: 'email', serviceLabel: 'Solar panel loan' });
  await loan({ p: home, type: 'INSTALLMENT_PLAN', lender: 'Service Finance Company', amount: 41_200, rate: 2.99, term: 240, origin: D(2021, 5, 1), dueDay: 28, utilityAccountId: solar.id, bank: personalChk });
  // The seller note's check for this month is in the mail.
  const noteMonth = await db.loanPayment.findFirst({ where: { loanId: sellerNote.id }, orderBy: { date: 'desc' } });
  if (noteMonth && noteMonth.date > addDays(TODAY, -6)) {
    await db.pendingOutflow.create({ data: { userId, bankAccountId: operating.id, amount: noteMonth.amount, description: `Check #${int(2100, 2199)} to H. Abernathy (seller note)`, kind: 'CHECK', direction: 'OUT', sourceRef: `loanpay:${noteMonth.id}`, expectedDate: noteMonth.date, loanId: sellerNote.id } });
    bump('pendingOutflows');
  }

  // ── Insurance ───────────────────────────────────────────────────────────────────────────────────
  // Home insurance paid from the mortgage's escrow: an account whose yearly bill reads as paid.
  const homeIns = await utility({ p: hm, provider: 'Safeco Insurance', slug: 'gmail-fallback', category: 'INSURANCE', cadence: 'ANNUAL', base: 163.35, season: 'flat', day: 20, dueAfter: 26, habit: 'escrow', source: 'email', escrowLoanId: homeLoan.id, from: D(y - 2, 0, 1), growth: 1.17 });
  // A premium-financed policy: a down payment and nine monthly installments.
  const finance = await db.utilityAccount.create({ data: { propertyId: seaview.id, providerName: 'Harbor Premium Finance', providerSlug: 'gmail-fallback', category: 'INSURANCE', accountNumber: `PF-${digits(7)}`, billingCadence: 'MONTHLY', notes: 'Finances the Seaview policy' } });
  bump('utilityAccounts');
  const policyStart = D(TODAY.getUTCMonth() >= 6 ? y : y - 1, 6, 1);
  for (let k = 0; k < 10; k++) {
    const due = addMonths(policyStart, k);
    const amount = k === 0 ? 1_620 : 512.4;
    const s2 = await db.statement.create({ data: {
      utilityAccountId: finance.id, statementDate: addDays(due, -20), dueDate: due, amountDue: amount, balance: amount, isDownPayment: k === 0, isScheduled: due > TODAY,
      chargesExcludingFees: amount, sourceType: 'EMAIL', notes: k === 0 ? 'Down payment' : `Installment ${k} of 9`,
      rawDataJson: { source: 'email', demo: true, chargeBreakdown: { [k === 0 ? 'Downpayment' : 'Premium installment']: amount } } as Prisma.InputJsonValue,
    } });
    bump('statements');
    if (due <= addDays(TODAY, -2)) { await db.payment.create({ data: { utilityAccountId: finance.id, statementId: s2.id, amount, paymentDate: addDays(due, -int(1, 4)), paymentMethod: 'ACH', status: 'PAID', bankAccountId: operating.id } }); bump('payments'); }
  }
  const policies: [{ id: string }, string, 'PROPERTY' | 'BUSINESS' | 'LIABILITY' | 'FLOOD' | 'UMBRELLA' | 'AUTO', number, Partial<Prisma.InsurancePolicyUncheckedCreateInput>][] = [
    [seaview, 'Pacific Shoreline Insurance', 'PROPERTY', 6_229, { utilityAccountId: finance.id, dwellingLimit: 1_450_000, liabilityLimit: 1_000_000, deductible: 5_000, premiumFrequency: 'ANNUAL', effectiveDate: policyStart, expirationDate: addMonths(policyStart, 12), mortgageePayee: 'Harborline Home Loans ISAOA' }],
    [storefront, 'Golden State Commercial Insurance', 'BUSINESS', 7_918, { dwellingLimit: 1_100_000, liabilityLimit: 2_000_000, deductible: 2_500, effectiveDate: D(y, 2, 1), expirationDate: D(y + 1, 2, 1) }],
    [home, 'Safeco Insurance', 'PROPERTY', 2_284, { utilityAccountId: homeIns.id, dwellingLimit: 780_000, deductible: 2_500, effectiveDate: D(y, 1, 20), expirationDate: D(y + 1, 1, 20), mortgageePayee: 'Summit Federal Credit Union' }],
    [home, 'Pacific Shoreline Insurance', 'UMBRELLA', 1_250, { liabilityLimit: 2_000_000, effectiveDate: D(y, 4, 1), expirationDate: D(y + 1, 4, 1) }],
    [orchard, 'Coastal Mutual Insurance', 'PROPERTY', 3_150, { dwellingLimit: 960_000, deductible: 2_500, effectiveDate: D(y, 5, 7), expirationDate: D(y + 1, 5, 7) }],
    [imperial, 'Valley Home Insurance', 'PROPERTY', 1_642, { dwellingLimit: 380_000, deductible: 1_000, effectiveDate: D(y, 8, 30), expirationDate: D(y + 1, 8, 30) }],
    [elcentro, 'Valley Home Insurance', 'PROPERTY', 2_376, { dwellingLimit: 445_000, deductible: 1_000, effectiveDate: D(y, 3, 22), expirationDate: D(y + 1, 3, 22) }],
    [palmbay, 'Bamboo Insurance', 'PROPERTY', 3_412, { dwellingLimit: 330_000, windHailDeductible: '2% ($6,600)', deductible: 2_500, effectiveDate: D(y, 8, 12), expirationDate: D(y + 1, 8, 12) }],
    [palmbay, 'Atlantic Flood Insurance', 'FLOOD', 812, { dwellingLimit: 250_000, deductible: 1_250, effectiveDate: D(y, 8, 12), expirationDate: D(y + 1, 8, 12) }],
    [home, 'Coastline Auto Insurance', 'AUTO', 1_968, { isPersonal: true, effectiveDate: D(y, 3, 1), expirationDate: D(y, 9, 1), premiumFrequency: 'SEMI_ANNUAL' }],
  ];
  const policyIds: Record<string, string> = {};
  for (const [p, carrier, type, premium, extra] of policies) {
    const pol = await db.insurancePolicy.create({ data: { propertyId: p.id, carrier, policyType: type, premiumAmount: premium, termPremium: premium, policyNumber: `${carrier.split(' ').map(w => w[0]).join('')}-${digits(8)}`, agentName: pick(['Dana Whitlock', 'Ruben Ortega', 'Kim Albright']), agentPhone: phone(), namedInsured: p.id === home.id ? 'Alex Morgan' : 'Driftwood Holdings LLC', isActive: true, ...extra } });
    policyIds[`${p.id}:${type}`] = pol.id;
    bump('insurancePolicies');
  }
  await db.insuranceClaim.create({ data: { propertyId: seaview.id, policyId: policyIds[`${seaview.id}:PROPERTY`], claimNumber: `CLM-${digits(7)}`, dateOfLoss: D(y - 1, 1, 9), reportedOn: D(y - 1, 1, 10), cause: 'Water damage', description: 'Supply line burst under the kitchen sink in unit B; flooring and lower cabinets replaced.', status: 'CLOSED', amountClaimed: 14_820, amountPaid: 9_820, deductibleApplied: 5_000, adjusterName: 'Paula Grant' } });
  await db.insuranceClaim.create({ data: { propertyId: palmbay.id, policyId: policyIds[`${palmbay.id}:PROPERTY`], claimNumber: `CLM-${digits(7)}`, dateOfLoss: addDays(TODAY, -51), reportedOn: addDays(TODAY, -49), cause: 'Wind', description: 'Shingles lifted on the rear slope after a storm; tarped, awaiting the adjuster’s estimate.', status: 'OPEN', amountClaimed: 11_400, adjusterName: 'Marcus Feld', nextStep: 'Roofer’s second estimate to the adjuster', nextStepDate: addDays(TODAY, 6) } });
  bump('insuranceClaims', 2);

  // ── Property tax ────────────────────────────────────────────────────────────────────────────────
  const caProps: [{ id: string; apn: string | null }, number, string][] = [[seaview, 1_910_000 * 0.78, 'San Diego County Treasurer-Tax Collector'], [storefront, 1_225_000 * 0.86, 'San Diego County Treasurer-Tax Collector'], [home, 1_060_000 * 0.8, 'San Diego County Treasurer-Tax Collector'], [orchard, 1_190_000 * 0.78, 'San Diego County Treasurer-Tax Collector'], [imperial, 402_000 * 0.74, 'Imperial County Treasurer-Tax Collector'], [elcentro, 418_000 * 0.84, 'Imperial County Treasurer-Tax Collector'], [brawley, 236_000 * 0.86, 'Imperial County Treasurer-Tax Collector'], [lot, 55_000 * 0.9, 'Imperial County Treasurer-Tax Collector']];
  const fy = TODAY.getUTCMonth() >= 6 ? y : y - 1; // the fiscal year that started last July
  for (const [p, assessed, authority] of caProps) {
    for (const start of [fy - 2, fy - 1, fy]) {
      const annual = r2(assessed * 0.0112 * Math.pow(1.02, start - (fy - 2)));
      const half = r2(annual / 2);
      const i1Due = D(start, 11, 10), i2Due = D(start + 1, 3, 10);
      const delinquent = p.id === brawley.id && start === fy - 1;
      const i1Paid = i1Due < TODAY && !(p.id === brawley.id && start === fy - 1) ? addDays(i1Due, -int(3, 20)) : null;
      const i2Paid = i2Due < TODAY && !delinquent ? addDays(i2Due, -int(3, 20)) : null;
      await db.taxAssessment.create({ data: {
        propertyId: p.id, taxYear: `${start}-${String(start + 1).slice(2)}`, annualTaxAmount: annual, assessedValue: r2(assessed * Math.pow(1.02, start - (fy - 2))),
        installment1Amount: half, installment2Amount: half, installment1Due: i1Due, installment2Due: i2Due, installment1Paid: i1Paid, installment2Paid: i2Paid,
        status: delinquent ? 'DELINQUENT' : i1Paid && i2Paid ? 'PAID' : i1Paid ? 'PARTIALLY_PAID' : 'UNPAID', apn: p.apn, taxingAuthority: authority,
        billNumber: `${start}-${digits(6)}`, taxRate: 1.1218, escrowLoanId: p.id === seaview.id ? seaLoan.id : p.id === home.id ? homeLoan.id : null,
        installment2Delinquent: delinquent ? D(start + 1, 3, 11) : null,
        penaltiesOwed: delinquent ? r2(annual * 0.1 + 10) : null, balanceOwed: delinquent ? r2(annual * 1.1 + 10) : null,
        lookedUpAt: addDays(TODAY, -int(5, 25)),
      } });
      bump('taxAssessments');
      if (delinquent) {
        await db.taxDefault.create({ data: { propertyId: p.id, taxYear: `${start}-${String(start + 1).slice(2)}`, status: 'OPEN', defaultNumber: `D-${digits(6)}`, defaultDate: D(start + 1, 5, 30), taxAmount: annual, penalties: r2(annual * 0.1 + 10), costs: 33, amountToRedeem: r2(annual * 1.1 + 43 + annual * 0.015 * 5), redeemGoodThrough: D(y, TODAY.getUTCMonth() + 1, 0), powerToSellDate: D(start + 6, 6, 1), lookedUpAt: addDays(TODAY, -9) } });
        bump('taxDefaults');
      }
    }
  }
  for (const year of [y - 2, y - 1, y]) {
    const annual = r2(4_380 * Math.pow(1.03, year - (y - 2)));
    await db.taxAssessment.create({ data: { propertyId: palmbay.id, taxYear: String(year), annualTaxAmount: annual, installment1Amount: annual, installment1Due: D(year + 1, 2, 31), installment1Paid: year < y ? D(year, 10, 26) : null, status: year < y ? 'PAID' : 'UNPAID', apn: palmbay.apn, taxingAuthority: 'Brevard County Tax Collector', billNumber: `${year}-${digits(7)}`, notes: year < y ? 'Paid in November for the 4% discount' : 'Pay by Nov 30 for the 4% discount' } });
    bump('taxAssessments');
  }

  // ── Improvements, expenses, other income ──────────────────────────────────────────────────────
  const improvements: [{ id: string }, string, number, string, Date][] = [
    [seaview, 'Roof replacement (all four units)', 28_450, 'Roofing', D(y - 2, 4, 20)],
    [orchard, 'ADU construction', 186_300, 'Addition', D(y - 1, 8, 1)],
    [imperial, 'HVAC replacement — 4-ton heat pump', 9_850, 'HVAC', D(y - 1, 5, 12)],
    [elcentro, 'Water heater, unit 3', 1_640, 'Plumbing', D(y, 1, 3)],
    [storefront, 'Storefront ADA ramp and door', 12_900, 'Accessibility', D(y - 1, 10, 15)],
    [brawley, 'Turnover: paint, LVP flooring, fixtures', 7_420, 'Interior', addDays(TODAY, -20)],
  ];
  for (const [p, description, cost, category, at] of improvements) { await db.improvement.create({ data: { propertyId: p.id, description, cost, category, contractor: pick(['Coastline Builders', 'Mesa Pro Construction', 'Bright Line Electric & Plumbing']), startDate: addDays(at, -30), completionDate: at } }); bump('improvements'); }

  const rentals = [seaview, storefront, orchard, imperial, elcentro, brawley, palmbay];
  for (let k = MONTHS - 1; k >= 0; k--) {
    const m = addMonths(firstOf(TODAY), -k);
    const exp = (data: Omit<Prisma.ExpenseUncheckedCreateInput, 'userId'>) => { bump('expenses'); return db.expense.create({ data: { userId, ...data } }); };
    for (const p of [seaview, storefront, orchard]) await exp({ propertyId: p.id, category: 'LANDSCAPING', amount: p === orchard ? 180 : 140, date: addDays(m, int(2, 8)), vendor: 'Green Tide Landscaping', description: 'Monthly landscaping' });
    await exp({ propertyId: palmbay.id, category: 'PROPERTY_MANAGEMENT', amount: r2(2_190 * 0.09), date: addDays(m, 12), vendor: 'Sunrise Property Management', description: 'Management fee (9%)' });
    if (chance(0.7)) { const p = pick(rentals); await exp({ propertyId: p.id, category: pick(['REPAIRS_MAINTENANCE', 'HANDYMAN', 'REPAIRS_MAINTENANCE'] as const), amount: r2(between(85, 640)), date: addDays(m, int(0, 27)), vendor: pick(["Marco's Handyman Services", 'Rapid Rooter Plumbing', 'Bright Line Electric & Plumbing', 'Coastal Appliance Repair']), description: pick(['Garbage disposal replaced', 'Leak under bathroom sink', 'GFCI outlet replaced', 'Dishwasher pump', 'Door lock rekeyed', 'Water heater flush', 'Smoke detectors replaced']) }); }
    if (chance(0.45)) { const p = pick(rentals); await exp({ propertyId: p.id, category: 'SUPPLIES', amount: r2(between(25, 220)), date: addDays(m, int(0, 27)), vendor: pick(['Home Depot', "Lowe's", 'Amazon']), description: pick(['Air filters', 'Paint and supplies', 'Light bulbs and batteries', 'Weed killer, sprinklers']) }); }
    if (chance(0.3)) await exp({ category: pick(['SUBSCRIPTIONS', 'PHONE', 'TRAVEL'] as const), amount: r2(between(12, 140)), date: addDays(m, int(0, 27)), vendor: pick(['Software subscription', 'Mileage — property visits', 'Office supplies']), isPersonal: false });
    if (chance(0.5)) await exp({ category: pick(['MEDICAL', 'SUBSCRIPTIONS'] as const), amount: r2(between(20, 260)), date: addDays(m, int(0, 27)), vendor: pick(['Pharmacy', 'Clinic copay', 'Streaming']), isPersonal: true, memberId: mom.id });
    await db.otherIncome.create({ data: { userId, category: 'LAUNDRY', amount: r2(between(70, 145)), receivedDate: addDays(m, int(25, 27)), description: 'Seaview laundry machines', method: 'CASH' } });
    bump('otherIncome');
  }
  await db.expense.create({ data: { userId, propertyId: brawley.id, category: 'ADVERTISING', amount: 49, date: addDays(TODAY, -12), vendor: 'Rental listing site', description: 'Listing for Mesquite Cottage' } });
  await db.expense.create({ data: { userId, propertyId: orchard.id, category: 'PERMITS', amount: 4_812, date: D(y - 1, 6, 10), vendor: 'City of Vista', description: 'ADU building permit and fees' } });
  await db.expense.create({ data: { userId, propertyId: storefront.id, category: 'INSURANCE', amount: 7_918, date: D(y, 1, 26), vendor: 'Golden State Commercial Insurance', description: 'Annual premium, paid in full' } });
  bump('expenses', 3);
  await db.otherIncome.create({ data: { userId, category: 'HANDYMAN_SERVICE', amount: 350, receivedDate: addDays(TODAY, -40), description: 'Helped a neighbor with a fence repair', method: 'ZELLE' } });
  bump('otherIncome');

  // ── Utility reimbursement: unit D pays a quarter of the water and trash ───────────────────────
  const reimb = await db.utilityReimbursement.create({ data: { leaseId: seaD.id, enabled: true, rulesJson: [{ category: 'WATER', mode: 'PERCENT', value: 25 }, { category: 'TRASH', mode: 'PERCENT', value: 25 }] as unknown as Prisma.InputJsonValue, accountIdsJson: [seaWater.id, seaTrash.id] as unknown as Prisma.InputJsonValue, payableTo: 'Driftwood Holdings LLC' } });
  for (let k = 3; k >= 1; k--) {
    const periodStart = addMonths(firstOf(TODAY), -k), periodEnd = addDays(addMonths(periodStart, 1), -1);
    const bills = [...seaWater.statements, ...seaTrash.statements].filter(s2 => s2.statementDate >= periodStart && s2.statementDate <= periodEnd);
    const lines = bills.map(b => ({ statementId: b.id, base: b.amountDue, amount: r2(b.amountDue * 0.25), category: seaWater.statements.includes(b) ? 'WATER' : 'TRASH', at: b.statementDate }));
    const total = r2(lines.reduce((t, l) => t + l.amount, 0));
    if (!total) continue;
    const paid = k > 1;
    const inv = await db.reimbursementInvoice.create({ data: { reimbursementId: reimb.id, periodStart, periodEnd, subtotal: total, total, status: 'SENT', dueDate: addDays(periodEnd, 15), paidAmount: paid ? total : 0, paidAt: paid ? addDays(periodEnd, int(3, 10)) : null,
      lines: { create: lines.map(l => ({ kind: 'STATEMENT', category: l.category, label: `${l.category === 'WATER' ? 'City of Oceanside water' : 'Waste Management'} — ${monthName(l.at)}`, baseAmount: l.base, amount: l.amount, sharePercent: 25, statementId: l.statementId, sortKey: l.at })) } } });
    bump('reimbursementInvoices');
    if (paid) {
      const rp = await db.reimbursementPayment.create({ data: { leaseId: seaD.id, amount: total, paidDate: addDays(periodEnd, int(3, 10)), method: 'ZELLE', invoiceId: inv.id, bankAccountId: operating.id } });
      for (const l of lines) await db.reimbursementAllocation.create({ data: { paymentId: rp.id, category: l.category, periodDate: periodStart, amount: l.amount, statementId: l.statementId, invoiceId: inv.id } });
      bump('reimbursementPayments');
    }
  }

  // ── Bank lines: rent in, bills out, a couple left for the owner ───────────────────────────────
  let n = 0;
  for (const l of leases) for (const p of l.payments) {
    if (p.paidDate < addDays(TODAY, -60) || !['ZELLE', 'ACH', 'SECTION_8'].includes(p.method)) continue;
    const who = p.method === 'SECTION_8' ? 'HOUSING AUTHORITY HAP' : `${p.method === 'ZELLE' ? 'ZELLE FROM' : 'ACH CREDIT'} ${l.tenants[0]!.fullName.toUpperCase()}`;
    await db.incomingTransaction.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-in-${++n}`, amount: p.amount, date: p.paidDate, name: who, channel: p.method === 'ZELLE' ? 'zelle' : 'ach', matchedLeaseId: l.id, rentPaymentId: p.id, status: 'APPLIED' } });
    bump('incomingTransactions');
  }
  await db.incomingTransaction.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-in-${++n}`, amount: 3_120, date: addDays(TODAY, -3), name: 'DEPOSIT', memo: 'Branch deposit — 3 items', status: 'UNMATCHED' } });
  await db.incomingTransaction.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-in-${++n}`, amount: 450, date: addDays(TODAY, -5), name: 'ZELLE FROM J RIVERA', status: 'SUGGESTED', matchedLeaseId: seaC.id, reviewNote: 'Looks like part of unit C’s rent' } });
  bump('incomingTransactions', 2);
  n = 0;
  for (const o of outLines) {
    await db.outgoingTransaction.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-out-${++n}`, amount: o.amount, date: o.date, name: o.name, matchType: 'UTILITY', propertyId: o.propertyId, utilityAccountId: o.accountId, statementId: o.statementId, status: 'APPLIED', appliedType: 'STATEMENT' } });
    bump('outgoingTransactions');
  }
  await db.outgoingTransaction.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-out-${++n}`, amount: 186.42, date: addDays(TODAY, -4), name: 'THE HOME DEPOT #1234', matchType: 'HARDWARE', status: 'SUGGESTED', category: 'SUPPLIES' } });
  bump('outgoingTransactions');
  await db.pendingOutflow.create({ data: { userId, bankAccountId: operating.id, amount: 1_350, description: 'Unit 1 rent (cash) deposited at the branch', kind: 'CHECK', direction: 'IN', expectedDate: addDays(TODAY, -1), sourceRef: 'demo:cash-deposit' } });
  bump('pendingOutflows');

  // ── Wallets: cash, checks on hand, Venmo ──────────────────────────────────────────────────────
  const since = addMonths(firstOf(TODAY), -8);
  const cash = await db.wallet.create({ data: { userId, kind: 'CASH', startedAt: since, openingBalance: 640 } });
  await db.wallet.create({ data: { userId, kind: 'CHECK', startedAt: since, openingBalance: 0 } });
  const venmo = await db.wallet.create({ data: { userId, kind: 'VENMO', startedAt: since, openingBalance: 215.5 } });
  bump('wallets', 3);
  for (let k = 7; k >= 0; k--) {
    const m = addMonths(firstOf(TODAY), -k);
    await db.walletMovement.create({ data: { walletId: cash.id, date: addDays(m, 9), amount: -r2(between(1_100, 2_400)), type: 'TO_BANK', bankAccountId: operating.id, description: 'Cash deposit at the branch', source: 'manual' } });
    await db.walletMovement.create({ data: { walletId: cash.id, date: addDays(m, 17), amount: -r2(between(40, 160)), type: 'SPENT', description: pick(['Hardware store', 'Cleaning supplies', 'Locksmith']), propertyId: pick(rentals).id, source: 'manual' } });
    await db.walletMovement.create({ data: { walletId: venmo.id, date: addDays(m, 19), amount: -r2(between(1_500, 3_400)), type: 'TO_BANK', bankAccountId: operating.id, description: 'Transfer to Operating Checking', source: 'email' } });
    bump('walletMovements', 3);
  }

  // ── Credit cards ──────────────────────────────────────────────────────────────────────────────
  const cardSpecs: { name: string; issuer: string; network: string; last4: string; limit: number; apr: number; close: number; due: number; business: boolean; memberId?: string; spend: [number, number]; payFull: boolean; merchants: [string, string, string][] }[] = [
    { name: 'Business Cash Visa', issuer: 'Chase', network: 'VISA', last4: '2210', limit: 25_000, apr: 24.99, close: 22, due: 17, business: true, spend: [900, 3_800], payFull: true, merchants: [['Home Depot', 'SUPPLIES', 'Hardware'], ["Lowe's", 'SUPPLIES', 'Hardware'], ['Rental listing site', 'ADVERTISING', 'Advertising'], ['Shell', 'TRAVEL', 'Fuel'], ['Software subscription', 'SUBSCRIPTIONS', 'Software']] },
    { name: 'Home Improvement Card', issuer: 'Citi', network: 'MASTERCARD', last4: '7781', limit: 12_000, apr: 29.99, close: 3, due: 28, business: true, spend: [200, 1_900], payFull: false, merchants: [['Home Depot', 'SUPPLIES', 'Hardware'], ['Appliance outlet', 'REPAIRS_MAINTENANCE', 'Appliances']] },
    { name: 'Rewards Mastercard', issuer: 'Capital One', network: 'MASTERCARD', last4: '5503', limit: 6_500, apr: 27.49, close: 11, due: 6, business: false, memberId: mom.id, spend: [150, 700], payFull: true, merchants: [['Grocery market', 'OTHER', 'Groceries'], ['Pharmacy', 'MEDICAL', 'Pharmacy'], ['Streaming', 'SUBSCRIPTIONS', 'Streaming']] },
  ];
  for (const c of cardSpecs) {
    const card = await db.creditCard.create({ data: { userId, name: c.name, issuer: c.issuer, network: c.network, last4: c.last4, cardholderName: c.memberId ? 'Rosa Morgan' : 'Alex Morgan', isBusiness: c.business, memberId: c.memberId ?? null, status: 'ACTIVE', creditLimit: c.limit, purchaseApr: c.apr, statementClosingDay: c.close, paymentDueDay: c.due, autopay: c.payFull ? 'STATEMENT_BALANCE' : 'NONE', autopayFromBankAccountId: c.payFull ? (c.memberId ? momChk.id : operating.id) : null, annualFee: c.business && c.issuer === 'Chase' ? 0 : null, rewardsType: 'CASHBACK' } });
    bump('creditCards');
    let prev = 0;
    for (let k = 12; k >= 1; k--) {
      const closing = D(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - k + 1, c.close);
      if (closing > TODAY) continue;
      const periodStart = addDays(D(closing.getUTCFullYear(), closing.getUTCMonth() - 1, c.close), 1);
      const txs = Array.from({ length: int(4, 11) }, () => { const [merchant, category] = pick(c.merchants); return { merchant, category, amount: r2(between(c.spend[0] / 8, c.spend[1] / 5)), date: addDays(periodStart, int(0, 27)) }; });
      const purchases = r2(txs.reduce((t, x) => t + x.amount, 0));
      const paid = prev ? (c.payFull ? prev : r2(Math.max(35, prev * 0.25))) : 0;
      const interest = !c.payFull && prev - paid > 0 ? r2(((prev - paid) * c.apr) / 1200) : 0;
      const newBalance = r2(prev - paid + purchases + interest);
      const stmt = await db.cardStatement.create({ data: { cardId: card.id, closingDate: closing, periodStart, dueDate: D(closing.getUTCFullYear(), closing.getUTCMonth() + 1, c.due), previousBalance: prev, paymentsCredits: paid, purchases, interestCharged: interest || null, newBalance, minimumPayment: r2(Math.max(35, newBalance * 0.02)), creditLimit: c.limit, availableCredit: r2(c.limit - newBalance), purchaseApr: c.apr, daysInCycle: 30 } });
      bump('cardStatements');
      for (const x of txs) { await db.cardTransaction.create({ data: { cardId: card.id, statementId: stmt.id, date: x.date, description: x.merchant.toUpperCase(), merchant: x.merchant, amount: x.amount, kind: 'PURCHASE', category: x.category, isBusiness: c.business, propertyId: c.business ? pick(rentals).id : null } }); bump('cardTransactions'); }
      if (paid) { await db.cardPayment.create({ data: { cardId: card.id, date: addDays(periodStart, int(-6, -1)), amount: paid, fromBankAccountId: c.memberId ? momChk.id : operating.id, method: c.payFull ? 'AUTOPAY' : 'ONLINE', postedStatementId: stmt.id } }); bump('cardPayments'); }
      prev = newBalance;
    }
    await db.creditCard.update({ where: { id: card.id }, data: { currentBalance: prev, balanceAsOf: TODAY } });
  }

  // ── Legal, code compliance, repairs ───────────────────────────────────────────────────────────
  const ud = await db.legalMatter.create({ data: {
    userId, propertyId: seaview.id, leaseId: seaC.id, title: `Unlawful detainer — Seaview unit C`, matterType: 'Eviction', status: 'AWAITING_HEARING', priority: 'HIGH',
    filedDate: addDays(TODAY, -19), attorney: 'Lena Fairbanks', attorneyFirm: 'Fairbanks Tenancy Law', attorneyPhone: phone(), court: 'Superior Court — North County', caseNumber: `${String(y).slice(2)}UD0${digits(4)}`,
    opposingParty: seaC.tenants.map(t => t.fullName).join(', '), claimAmount: seaC.arrears, nextHearingDate: addDays(TODAY, 12), description: 'Rent unpaid in part for five months; 3-day notice served, not cured.',
  } });
  // Each event is an eviction step (lib/eviction.ts): the case followed from the tenant's row and page.
  for (const [at, eventType, step, title, done] of [
    [-34, 'NOTICE', 'NOTICE', '3-day notice to pay or quit served', true], [-30, 'NOTICE', 'NOTICE_EXPIRED', 'Notice ran out, not cured', true],
    [-19, 'FILING', 'FILED', 'Unlawful detainer filed', true], [-14, 'SERVICE', 'SERVED', 'Summons and complaint served', true],
    [-6, 'MOTION', 'ANSWER', 'Tenant answered — trial set', true], [12, 'HEARING', 'HEARING', 'Trial', false],
  ] as const) {
    await db.legalEvent.create({ data: { legalMatterId: ud.id, date: addDays(TODAY, at), eventType, step, title, isCompleted: done } });
  }
  await db.legalFee.createMany({ data: [
    { legalMatterId: ud.id, date: addDays(TODAY, -19), category: 'FILING', amount: 385, description: 'Court filing fee', isPaid: true, paidDate: addDays(TODAY, -19) },
    { legalMatterId: ud.id, date: addDays(TODAY, -14), category: 'SERVICE', amount: 95, description: 'Process server', isPaid: true, paidDate: addDays(TODAY, -13) },
    { legalMatterId: ud.id, date: addDays(TODAY, -18), category: 'ATTORNEY', amount: 1_250, description: 'Flat fee through trial', isPaid: false },
  ] });
  const small = await db.legalMatter.create({ data: { userId, propertyId: elcentro.id, title: 'Security deposit dispute — former unit 2 tenant', matterType: 'SMALL_CLAIMS', status: 'SETTLED', filedDate: D(y, 4, 3), closedDate: D(y, 6, 18), claimAmount: 1_250, settlementAmount: 650, outcome: 'Settled: $650 of the deposit returned' } });
  await db.legalEvent.create({ data: { legalMatterId: small.id, date: D(y, 6, 18), eventType: 'SETTLEMENT', title: 'Settled before the hearing', isCompleted: true } });
  bump('legalMatters', 2);
  await db.complianceItem.createMany({ data: [
    { userId, propertyId: brawley.id, kind: 'CITATION', title: 'Overgrown weeds and debris (vacant property)', agency: 'City of Brawley Code Enforcement', caseNumber: `CE-${digits(5)}`, issuedDate: addDays(TODAY, -16), dueDate: addDays(TODAY, 14), fineAmount: 250, status: 'OPEN', violations: 'Weeds over 12 inches; debris in the side yard' },
    { userId, propertyId: orchard.id, kind: 'PERMIT', title: 'ADU building permit', agency: 'City of Vista Building Division', referenceNumber: `B${y - 1}-${digits(4)}`, issuedDate: D(y - 1, 6, 10), status: 'CLOSED', resolvedDate: D(y, 8, 22), notes: 'Final inspection passed' },
    { userId, propertyId: seaview.id, kind: 'INSPECTION', title: 'Rental housing inspection', agency: 'City of Oceanside Code Enforcement', dueDate: addDays(TODAY, 21), status: 'IN_PROGRESS', notes: 'Smoke and CO detectors in every unit; GFCI at kitchen counters' },
  ] });
  bump('complianceItems', 3);
  const repairs: [{ id: string }, string, string, string, 'EMERGENCY' | 'URGENT' | 'ROUTINE', 'OPEN' | 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED', number, string | null][] = [
    [seaview, 'Kitchen faucet dripping', 'The kitchen faucet drips all night even when shut tight.', 'PLUMBING', 'ROUTINE', 'COMPLETED', -42, "Marco's Handyman Services"],
    [seaview, 'No hot water', 'Water has been cold since this morning.', 'PLUMBING', 'URGENT', 'COMPLETED', -15, 'Rapid Rooter Plumbing'],
    [storefront, 'Back door lock sticks', 'Hard to lock the back door at closing.', 'LOCKS_DOORS', 'ROUTINE', 'SCHEDULED', -6, "Marco's Handyman Services"],
    [orchard, 'AC not cooling', 'Blowing warm air in the afternoon.', 'HVAC', 'URGENT', 'IN_PROGRESS', -3, 'Desert Air HVAC'],
    [imperial, 'Ants in the kitchen', 'Lines of ants along the counter.', 'PEST', 'ROUTINE', 'OPEN', -1, null],
    [elcentro, 'Ceiling stain after rain', 'Brown stain on the bedroom ceiling of unit 3.', 'ROOF_LEAK', 'URGENT', 'OPEN', -2, null],
    [palmbay, 'Dishwasher not draining', 'Standing water after every cycle.', 'APPLIANCE', 'ROUTINE', 'COMPLETED', -70, 'Coastal Appliance Repair'],
    [seaview, 'Outlet sparked', 'Bathroom outlet sparked when plugging in a hair dryer.', 'ELECTRICAL', 'EMERGENCY', 'COMPLETED', -120, 'Bright Line Electric & Plumbing'],
  ];
  for (const [p, title, description, category, urgency, status, at, vendor] of repairs) {
    const l = leases.find(x => x.spec.p.id === p.id && x.spec.status !== 'ENDED' && x.spec.status !== 'PENDING');
    const r = await db.maintenanceRequest.create({ data: { ownerUserId: userId, propertyId: p.id, leaseId: l?.id ?? null, tenantId: l?.tenants[0]?.id ?? null, title, description, category, urgency, status, vendor, cost: status === 'COMPLETED' ? r2(between(95, 480)) : null, completedAt: status === 'COMPLETED' ? addDays(TODAY, at + 2) : null, scheduledFor: status === 'SCHEDULED' ? addDays(TODAY, 2) : null, createdBy: 'TENANT', permissionToEnter: true, createdAt: addDays(TODAY, at) } });
    await db.maintenanceUpdate.create({ data: { requestId: r.id, author: 'OWNER', body: status === 'OPEN' ? 'Thanks — looking into it today.' : status === 'COMPLETED' ? `Fixed by ${vendor}.` : `${vendor} is booked.` } });
    bump('maintenanceRequests');
  }

  // ── A building project abroad, tax paperwork ─────────────────────────────────────────────────
  const project = await db.developmentProject.create({ data: { userId, name: 'Casita build — Lot 14', country: 'Mexico', city: 'Ensenada', localCurrency: 'MXN', budgetUsd: 145_000, budgetLocal: 2_494_000, floors: 2, status: 'IN_PROGRESS', startDate: D(y - 1, 2, 1), targetDate: D(y + 1, 5, 30), description: 'Two-storey casita; shell complete, finishes under way.' } });
  for (let k = 0; k < 9; k++) {
    const usd = r2(between(6_000, 18_000)), rate = r2(between(16.9, 18.4));
    await db.projectTransfer.create({ data: { projectId: project.id, date: addMonths(D(y - 1, 2, 10), k * 2), amountUsd: usd, feeUsd: 25, exchangeRate: rate, amountLocal: r2(usd * rate), method: 'WIRE', recipient: 'Constructora Bahía (contractor)', purpose: pick(['Foundation', 'Framing', 'Block and roof', 'Windows', 'Electrical', 'Plumbing', 'Finishes']), bankAccountId: reserve.id } });
    bump('projectTransfers');
  }
  const taxYear = y - 1;
  for (const l of loans.filter(x => ['MORTGAGE', 'DSCR', 'COMMERCIAL'].includes(x.spec.type))) {
    await db.taxDocument.create({ data: { userId, taxYear, formType: '1098', direction: 'RECEIVED', status: 'RECEIVED', issuerName: l.spec.lender, loanId: l.id, propertyId: l.spec.p?.id ?? null, amount: r2(l.spec.amount * l.spec.rate / 100 * 0.93) } });
    bump('taxDocuments');
  }
  await db.taxDocument.create({ data: { userId, taxYear, formType: '1099-NEC', direction: 'ISSUED', status: 'FILED', recipientName: "Marco's Handyman Services", amount: 7_850, filedDate: D(y, 0, 29) } });
  await db.taxDocument.create({ data: { userId, taxYear, formType: '1099-INT', direction: 'RECEIVED', status: 'RECEIVED', issuerName: 'First Harbor Bank', amount: 1_214.66 } });
  await db.taxDocument.create({ data: { userId, taxYear, formType: 'Schedule E', direction: 'FILED', status: 'FILED', filedDate: D(y, 3, 11) } });
  bump('taxDocuments', 3);
  for (const [q, due] of [[1, D(y, 3, 15)], [2, D(y, 5, 15)], [3, D(y, 8, 15)], [4, D(y + 1, 0, 15)]] as const) {
    await db.taxPayment.create({ data: { userId, taxYear: y, kind: 'ESTIMATED', jurisdiction: 'FEDERAL', period: `Q${q}`, amount: 4_200, dueDate: due, paidDate: due < TODAY ? addDays(due, -2) : null, method: 'IRS Direct Pay' } });
    bump('taxPayments');
  }

  // ── Insights, notices, documents, AI usage ───────────────────────────────────────────────────
  const behindBill = impWater.statements[impWater.statements.length - 1];
  await db.serviceNotice.create({ data: { userId, utilityAccountId: impWater.id, kind: 'DISCONNECTION', provider: 'City of Imperial', accountLast4: '7710', noticeDate: addDays(TODAY, -6), cutoffDate: addDays(TODAY, 8), amountDemanded: behindBill ? r2(behindBill.amountDue + behindBill.carried) : 190, summary: 'Two bills past due; service may be shut off unless paid.', status: 'OPEN', source: 'email' } });
  bump('serviceNotices');
  const insights: [{ id: string }, 'ANOMALY' | 'SAVINGS' | 'REMINDER' | 'INFO', 'INFO' | 'WARNING' | 'ALERT', string, string, number | null, string][] = [
    [storefront, 'ANOMALY', 'WARNING', 'SDG&E (Suite 100) up 31% on last year', 'October’s bill is 31% above October last year with similar weather. The café may have added equipment.', null, 'anomaly:sdge-suite100'],
    [imperial, 'REMINDER', 'ALERT', 'City of Imperial water is two bills behind', 'Two bills unpaid and a shut-off notice received; the city adds 10% to the previous balance each month.', null, 'late:imperial-water'],
    [storefront, 'SAVINGS', 'INFO', 'Late fees on SDG&E (Suite 100)', 'Four late fees in the last year. Autopay from Operating Checking would avoid them.', 74, 'savings:late-fees-sdge'],
    [orchard, 'SAVINGS', 'INFO', 'DSCR loan at 7.125%', 'Rates for similar DSCR loans are about 6.4%. A refinance could save roughly $3,700 a year before costs.', 3_700, 'savings:refi-orchard'],
    [brawley, 'SAVINGS', 'INFO', 'Internet still billed at a vacant property', 'No tenant since two months ago; pausing the service saves about $70 a month.', 840, 'savings:vacant-service'],
    [seaview, 'INFO', 'INFO', 'Unit A renewal increase coming', 'A 3% increase is scheduled with the renewal; send the notice 30 days ahead.', null, 'rent:increase-seaview-a'],
    [palmbay, 'REMINDER', 'WARNING', 'Brevard County property tax: 4% discount until Nov 30', 'Paying this year’s bill in November takes 4% off.', 186, 'tax:discount-palmbay'],
    [brawley, 'REMINDER', 'ALERT', 'Property tax in default', 'Last year’s second installment was not paid and the parcel defaulted on June 30. Redeem to stop penalties.', null, 'tax:default-brawley'],
    [home, 'INFO', 'INFO', 'Solar true-up in April', 'The net-metering balance so far is deferred to April’s true-up bill.', null, 'trueup:home'],
  ];
  for (const [p, insightType, severity, title, body, potentialSavings, dedupeKey] of insights) { await db.aIInsight.create({ data: { propertyId: p.id, insightType, severity, title, body, potentialSavings, dedupeKey } }); bump('insights'); }

  const docs: [{ id: string }, string, 'LEASE' | 'INSURANCE' | 'TAX' | 'CONTRACT', [string, string][]][] = [
    [seaview, 'Lease — Seaview unit D', 'LEASE', [['Tenant:', seaD.tenants[0]!.fullName], ['Premises:', '2418 Driftwood Ct, Unit D, Oceanside CA'], ['Term:', `${ymd(seaD.spec.start)} to ${ymd(seaD.spec.end!)}`], ['Rent:', money(2_495)], ['Deposit:', money(2_495)]]],
    [storefront, 'Commercial lease — Tidewater Coffee Co.', 'LEASE', [['Tenant:', 'Tidewater Coffee Co.'], ['Premises:', '905 Calle Ventana, Suite 100'], ['Base rent:', money(3_850)], ['Utilities:', 'Water/sewer and trash shares (NNN)']]],
    [palmbay, 'Insurance declarations — Bamboo', 'INSURANCE', [['Carrier:', 'Bamboo Insurance'], ['Dwelling:', money(330_000)], ['Hurricane deductible:', '2% ($6,600)'], ['Annual premium:', money(3_412)]]],
    [orchard, 'ADU construction contract', 'CONTRACT', [['Contractor:', 'Coastline Builders'], ['Scope:', '540 sq ft detached ADU'], ['Price:', money(186_300)]]],
  ];
  for (const [p, title, category, lines] of docs) {
    const key = `${userId}/documents/${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pdf`;
    const written = await writePdf(key, title, lines);
    await db.document.create({ data: { userId, propertyId: p.id, title, category, s3Key: written ?? key, pageCount: 1, sourceType: 'UPLOAD' } });
    bump('documents');
  }
  const FEATURES = opts.aiUsage === false ? [] : ['bill-read@inbox', 'bill-read@portal', 'assistant', 'insights', 'tax-lookup', 'savings-research', 'deposit-read', 'portal-agent'];
  for (let k = FEATURES.length ? 30 : -1; k >= 0; k--) {
    for (let j = int(2, 9); j > 0; j--) {
      const feature = pick(FEATURES);
      const input = int(2_000, feature === 'portal-agent' ? 60_000 : 14_000), output = int(200, 2_400);
      await db.aiUsage.create({ data: { userId, feature, model: chance(0.92) ? 'claude-sonnet-5' : 'claude-opus-5-5', inputTokens: input, outputTokens: output, costUsd: r2((input * 3 + output * 15) / 1_000_000 * 100) / 100, createdAt: addDays(TODAY, -k) } });
      bump('aiUsage');
    }
  }

  // The owner's personal checking runs low this month (the pay planner makes it up from checks on hand).
  await db.bankBalance.updateMany({ where: { bankAccountId: personalChk.id, asOfDate: TODAY }, data: { balance: 1_240.55 } });

  const scenarios = await runScenarios({
    db, userId, today: TODAY,
    props: { seaview, storefront, home, orchard, imperial, elcentro, brawley, palmbay, lot },
    banks: { operating, reserve, personal: personalChk, mom: momChk }, people: { mom, brother },
    accounts, leases, loans, premiumFinanceAccountId: finance.id, writePdf, bump,
  });
  log(`demo: ${Object.entries(count).map(([k, v]) => `${v} ${k}`).join(', ')}; ${scenarios.length} scenarios`);
  return { count, scenarios };
}
