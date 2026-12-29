import { Suspense } from 'react';
import NotFoundPage from './pages/NotFoundPage';
import { lazyPage, PageLoading } from './lib/lazyPage';
import Toaster from './components/Toaster';
import Logo from './components/brand/Logo';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useParams } from 'react-router-dom';
import { useAuth } from '@clerk/clerk-react';
import { SignIn, SignUp } from '@clerk/clerk-react';
import { isNative } from './lib/native';
import OverviewScreen from './pages/phone/OverviewScreen';
import { Responsive } from './ios';
import AppLayout from './components/layout/AppLayout';
import Section from './components/layout/Section';
import DashboardPage from './pages/DashboardPage';

// Pages load when first opened (lib/lazyPage.ts): the app was one 2.3 MB file
// holding every page, downloaded in full before anything showed — and again
// after every deploy. The first screens (Overview) stay in the main file.
const PrivacyPage = lazyPage(() => import('./pages/PolicyPage').then(m => ({ default: m.PrivacyPage })));
const TermsPage = lazyPage(() => import('./pages/PolicyPage').then(m => ({ default: m.TermsPage })));
const LandingPage = lazyPage(() => import('./pages/LandingPage'));
const MoreScreen = lazyPage(() => import('./pages/phone/MoreScreen'), { prefetch: true });
const UtilitiesScreen = lazyPage(() => import('./pages/phone/UtilitiesScreen'), { prefetch: true });
const FinancesScreen = lazyPage(() => import('./pages/phone/FinancesScreen'), { prefetch: true });
const PaidFromScreen = lazyPage(() => import('./pages/phone/PaidFromScreen'));
const PaymentsScreen = lazyPage(() => import('./pages/phone/PaymentsScreen'), { prefetch: true });
const UtilityDetailPage = lazyPage(() => import('./pages/UtilityDetailPage'), { prefetch: true });
const InsightsPage = lazyPage(() => import('./pages/InsightsPage'), { prefetch: true });
const PaymentPrioritiesPage = lazyPage(() => import('./pages/PaymentPrioritiesPage'));
const SettingsPage = lazyPage(() => import('./pages/SettingsPage'), { prefetch: true });
const FinancesPage = lazyPage(() => import('./pages/FinancesPage'), { prefetch: true });
const OperatingExpensesPage = lazyPage(() => import('./pages/OperatingExpensesPage'));
const TenantsHubPage = lazyPage(() => import('./pages/TenantsHubPage'), { prefetch: true });
const PortfolioPage = lazyPage(() => import('./pages/PortfolioPage'), { prefetch: true });
const PropertyHubPage = lazyPage(() => import('./pages/PropertyHubPage'), { prefetch: true });
const TodosPage = lazyPage(() => import('./pages/TodosPage'), { prefetch: true });
const LegalPage = lazyPage(() => import('./pages/LegalPage'));
const ImportPage = lazyPage(() => import('./pages/ImportPage'), { prefetch: true });
const ScanPage = lazyPage(() => import('./pages/ScanPage'));
const LoanDetailPage = lazyPage(() => import('./pages/LoanDetailPage'));
const NoticeDetailPage = lazyPage(() => import('./pages/NoticeDetailPage'));
const RentLedgerPage = lazyPage(() => import('./pages/RentLedgerPage'));
const PnlStatementPage = lazyPage(() => import('./pages/PnlStatementPage'));
const TimelinePage = lazyPage(() => import('./pages/TimelinePage'), { prefetch: true });
const TenantRoute = lazyPage(() => import('./pages/TenantDetailPage').then(m => ({ default: m.TenantRoute })));
const ReimbursementInvoicePage = lazyPage(() => import('./pages/ReimbursementInvoicePage'));
const ProjectsPage = lazyPage(() => import('./pages/ProjectsPage'));
const MoneyFlowPage = lazyPage(() => import('./pages/MoneyFlowPage'), { prefetch: true });
const TaxesPage = lazyPage(() => import('./pages/TaxesPage'));
const InsurancePage = lazyPage(() => import('./pages/InsurancePage'));
const PriceChangesPage = lazyPage(() => import('./pages/PriceChangesPage'));
const BillsPage = lazyPage(() => import('./pages/BillsPage'), { prefetch: true });
const VaultPage = lazyPage(() => import('./pages/VaultPage'));
const PersonalPage = lazyPage(() => import('./pages/PersonalPage'), { prefetch: true });
const CreditCardPage = lazyPage(() => import('./pages/CreditCardPage'));
const RepairsPage = lazyPage(() => import('./pages/RepairsPage'));
const RepairDetailPage = lazyPage(() => import('./pages/RepairsPage').then(m => ({ default: m.RepairDetailPage })));
const PortalLayout = lazyPage(() => import('./pages/portal/PortalLayout'));
const PortalJoinPage = lazyPage(() => import('./pages/portal/PortalJoinPage'));
const PortalHomePage = lazyPage(() => import('./pages/portal/PortalHomePage'));
const PortalRepairsPage = lazyPage(() => import('./pages/portal/PortalRepairsPage'));
const PortalRepairPage = lazyPage(() => import('./pages/portal/PortalRepairsPage').then(m => ({ default: m.PortalRepairPage })));
const PortalPaymentsPage = lazyPage(() => import('./pages/portal/PortalPaymentsPage'));

/** The bills paid by account, on a computer: a tab of Bills, opened on the account and days in the link. */
function PaidDesktop() {
  const { search } = useLocation();
  return <Navigate to={`/bills?view=payments${search ? `&${search.slice(1)}` : ''}`} replace />;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { isSignedIn, isLoaded } = useAuth();
  const { pathname } = useLocation();
  if (!isLoaded) return <div className="flex h-screen items-center justify-center text-gray-400">Loading...</div>;
  // Signed out, the front door is the landing page (the app opens on sign-in).
  if (!isSignedIn && pathname === '/' && !isNative) return <LandingPage />;
  if (!isSignedIn) return <Navigate to="/sign-in" replace />;
  return <>{children}</>;
}

// Inside the iOS app the page's address is capacitor://localhost. Clerk's
// "Continue with Google" (and any sign-in that comes back through a link)
// must send the browser back to an https address, and refuses this one
// ("Invalid URL scheme ... redirect_url"); Google also blocks its sign-in
// inside embedded web views. So the app offers email and password (or a
// code) only.
const nativeAuthAppearance = isNative
  ? { elements: { socialButtonsRoot: { display: 'none' }, dividerRow: { display: 'none' } } }
  : undefined;

function NativeSignInNote() {
  return (
    <p className="max-w-xs text-center text-xs text-gray-500">
      In the app, sign in with your email and password. If your account was made with Google,
      set a password first on the website: Settings → Account → Sign-in &amp; security → Set a password.
    </p>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<PageLoading />}>
      <Routes>
        {/* Public: Google's OAuth consent screen links to these. */}
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/welcome" element={<LandingPage />} />
        <Route path="/sign-in/*" element={
          <div className="flex h-screen items-center justify-center bg-[#161616]">
            <div className="flex flex-col items-center gap-3">
              <div className="mb-2"><Logo size={40} tagline /></div>
              <SignIn routing="path" path="/sign-in" afterSignInUrl="/dashboard" appearance={nativeAuthAppearance} />
              {isNative && <NativeSignInNote />}
            </div>
          </div>
        } />
        <Route path="/sign-up/*" element={
          <div className="flex h-screen items-center justify-center bg-[#161616]">
            <div className="flex flex-col items-center gap-3">
              <div className="mb-2"><Logo size={40} tagline /></div>
              <SignUp routing="path" path="/sign-up" afterSignUpUrl="/dashboard" appearance={nativeAuthAppearance} />
              {isNative && <NativeSignInNote />}
            </div>
          </div>
        } />

        {/* A printable page: no sidebar, no scroll container, so what prints
            is the statement and nothing else. */}
        <Route path="/reimbursements/:id" element={<ProtectedRoute><ReimbursementInvoicePage /></ProtectedRoute>} />

        {/* The tenant portal: its own frame, none of the owner's pages.
            The invite link works signed out (it offers sign-up first). */}
        <Route path="/portal/join" element={<PortalJoinPage />} />
        <Route path="/portal" element={<ProtectedRoute><PortalLayout /></ProtectedRoute>}>
          <Route index element={<PortalHomePage />} />
          <Route path="repairs" element={<PortalRepairsPage />} />
          <Route path="repairs/:id" element={<PortalRepairPage />} />
          <Route path="payments" element={<PortalPaymentsPage />} />
        </Route>

        <Route path="/" element={<ProtectedRoute><AppLayout /></ProtectedRoute>}>
          <Route index element={<Navigate to="/dashboard" replace />} />
          <Route path="dashboard" element={<Section group="overview"><Responsive phone={<OverviewScreen />} desktop={<DashboardPage />} /></Section>} />

          {/* Properties */}
          <Route path="properties" element={<Responsive phone={<UtilitiesScreen />} desktop={<Navigate to="/bills" replace />} />} />
          {/* One page per property: the old utilities page is its Bills tab. */}
          <Route path="properties/:id" element={<ToPropertyBills />} />
          <Route path="properties/:propertyId/utilities/:accountId" element={<UtilityDetailPage />} />

          {/* Finances hub */}
          <Route path="finances" element={<Responsive phone={<FinancesScreen />} desktop={<Section group="money"><FinancesPage /></Section>} />} />
          <Route path="taxes" element={<Section group="money"><TaxesPage /></Section>} />
          <Route path="insurance" element={<Section group="money"><InsurancePage /></Section>} />
          <Route path="price-changes" element={<Section group="money"><PriceChangesPage /></Section>} />
          <Route path="money-flow" element={<Section group="money"><MoneyFlowPage /></Section>} />
          {/* On a computer, part of Finances → Costs; a phone keeps the page (from More). */}
          <Route path="operating-expenses" element={<Responsive phone={<OperatingExpensesPage />} desktop={<Navigate to="/finances?tab=costs&view=property" replace />} />} />
          <Route path="bills" element={<BillsPage />} />
          <Route path="personal" element={<Section group="personal"><PersonalPage /></Section>} />
          <Route path="vault" element={<Section group="personal"><VaultPage /></Section>} />
          <Route path="personal/cards/:id" element={<CreditCardPage />} />
          {/* Compliance is part of Legal (folded under it there). */}
          <Route path="compliance" element={<Navigate to="/legal" replace />} />
          <Route path="projects" element={<Section group="personal"><ProjectsPage /></Section>} />
          <Route path="projects/:id" element={<ProjectsPage />} />
          <Route path="loans/:id" element={<LoanDetailPage />} />

          {/* Portfolio hub */}
          <Route path="portfolio" element={<Section group="rent"><PortfolioPage /></Section>} />
          <Route path="portfolio/:id" element={<PropertyHubPage />} />

          {/* Tenants hub */}
          <Route path="tenants" element={<Section group="rent"><TenantsHubPage /></Section>} />
          <Route path="tenants/ledger/:leaseId" element={<RentLedgerPage />} />
          <Route path="pnl" element={<PnlStatementPage />} />
          <Route path="pnl/:propertyId" element={<PnlStatementPage />} />
          <Route path="tenants/:id" element={<TenantRoute />} />
          <Route path="timeline" element={<Section group="rent"><TimelinePage /></Section>} />
          <Route path="notices/:id" element={<NoticeDetailPage />} />
          <Route path="repairs" element={<Section group="rent"><RepairsPage /></Section>} />
          <Route path="repairs/:id" element={<RepairDetailPage />} />


          {/* Legal */}
          <Route path="legal" element={<Section group="rent"><LegalPage /></Section>} />

          {/* Standalone pages */}
          {/* On a computer, payments live on Bills (the pay planner and pay-first are off for now). */}
          <Route path="payments" element={<Responsive phone={<PaymentsScreen />} desktop={<Navigate to="/bills?view=payments" replace />} />} />
          <Route path="payments/made" element={<Responsive phone={<PaidFromScreen />} desktop={<PaidDesktop />} />} />
          <Route path="payments/priorities" element={<Responsive phone={<PaymentPrioritiesPage />} desktop={<Navigate to="/bills" replace />} />} />
          {/* ClickUp operations went unused and had no way in; the address goes home. */}
          <Route path="operations" element={<Navigate to="/dashboard" replace />} />
          <Route path="insights" element={<Section group="overview"><InsightsPage /></Section>} />
          <Route path="todos" element={<Section group="overview"><TodosPage /></Section>} />
          <Route path="settings" element={<SettingsPage />} />
          {/* Phone: everything not in the tab bar. */}
          <Route path="more" element={<MoreScreen />} />

          {/* Import */}
          <Route path="import" element={<Section group="add"><ImportPage /></Section>} />
          <Route path="scan" element={<Section group="add"><ScanPage /></Section>} />

          {/* An address with no page says so (and is reported) instead of
              quietly landing on the dashboard. */}
          <Route path="*" element={<NotFoundPage />} />
        </Route>

        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
      </Suspense>
      <Toaster />
    </BrowserRouter>
  );
}

function ToPropertyBills() {
  const { id } = useParams<{ id: string }>();
  return <Navigate to={`/portfolio/${id}?tab=Bills`} replace />;
}
