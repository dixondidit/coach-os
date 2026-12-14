import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { anatomyRigAssetBaseUrlFromDocument, normalizeAnatomyRigAssetBaseUrl } from './anatomyDemo';
import { brandingFromDocument, normalizeCoachBranding, type CoachBranding } from './coachBranding';
import { resolveDashboardGuides, type ClientDashboardGuide } from './dashboardGuides';

export type DashboardRuntime = {
  apiBase?: string;
  dashboardBase?: string;
  readOnly?: boolean;
  branding?: CoachBranding;
  guides?: readonly ClientDashboardGuide[];
  anatomyRigAssetBaseUrl?: string;
};

const DashboardRuntimeContext = createContext<DashboardRuntime>({});

export function DashboardRuntimeProvider({ value, children }: { value: DashboardRuntime; children: ReactNode }) {
  return <DashboardRuntimeContext.Provider value={value}>{children}</DashboardRuntimeContext.Provider>;
}

/** Provides island-level SSR/hydration branding or guides overrides while inheriting parent runtime values. */
export function DashboardIslandProvider({
  branding,
  guides,
  anatomyRigAssetBaseUrl,
  children,
}: {
  branding?: CoachBranding;
  guides?: readonly ClientDashboardGuide[];
  anatomyRigAssetBaseUrl?: string;
  children: ReactNode;
}) {
  const parent = useDashboardRuntime();
  if (!branding && !guides && !anatomyRigAssetBaseUrl) return <>{children}</>;
  return (
    <DashboardRuntimeProvider
      value={{
        apiBase: parent.apiBase,
        dashboardBase: parent.dashboardBase,
        readOnly: parent.readOnly,
        branding: branding ?? parent.branding,
        guides: guides ?? parent.guides,
        anatomyRigAssetBaseUrl: anatomyRigAssetBaseUrl ?? parent.anatomyRigAssetBaseUrl,
      }}
    >
      {children}
    </DashboardRuntimeProvider>
  );
}

export function useDashboardRuntime() {
  const runtime = useContext(DashboardRuntimeContext);
  const serializedBranding = runtime.branding ? JSON.stringify(runtime.branding) : '';
  const docBrandingRaw = typeof document !== 'undefined' ? (document.documentElement?.dataset?.coachBranding ?? '') : '';
  const branding = useMemo(
    () => normalizeCoachBranding(runtime.branding ?? brandingFromDocument()),
    [serializedBranding, docBrandingRaw],
  );
  const serializedGuides = runtime.guides ? JSON.stringify(runtime.guides) : '';
  const docGuidesRaw = typeof document !== 'undefined' ? (document.documentElement?.dataset?.coachGuides ?? '') : '';
  const guides = useMemo(
    () => resolveDashboardGuides(runtime.guides),
    [serializedGuides, docGuidesRaw],
  );
  const docAnatomyBase = typeof document !== 'undefined' ? (document.documentElement?.dataset?.anatomyRigAssetBaseUrl ?? '') : '';
  const anatomyRigAssetBaseUrl = useMemo(
    () => normalizeAnatomyRigAssetBaseUrl(runtime.anatomyRigAssetBaseUrl ?? anatomyRigAssetBaseUrlFromDocument()),
    [runtime.anatomyRigAssetBaseUrl, docAnatomyBase],
  );
  const origin = typeof window === 'undefined' ? 'http://dashboard-runtime.test' : window.location.origin;
  const apiUrl = (input: string | URL) => runtime.apiBase
    ? rewriteDashboardUrl(input, '/api', runtime.apiBase, origin)
    : String(input);
  const dashboardUrl = (input: string | URL) => runtime.dashboardBase
    ? rewriteDashboardUrl(input, '/dashboard', runtime.dashboardBase, origin)
    : String(input);
  /**
   * `fetch` for the dashboard's own JSON APIs. When the Cloudflare Access
   * session has expired, Access answers with a redirect to its login page
   * instead of JSON; this surfaces that as a SignedOutError so screens can
   * offer "sign in again" instead of a cryptic failure. Inside the Coach OS
   * preview the proxy never redirects, so the check is skipped there.
   */
  const apiFetch = async (input: string | URL, init: RequestInit = {}) => {
    const guarded = !runtime.apiBase;
    const response = await fetch(apiUrl(input), guarded ? { redirect: 'manual', ...init } : init);
    if (guarded && isAccessRedirect(response)) throw new SignedOutError();
    return response;
  };
  return { ...runtime, branding, guides, anatomyRigAssetBaseUrl, readOnly: runtime.readOnly ?? false, apiUrl, dashboardUrl, apiFetch };
}

/** The Access session ended; the only fix is to load a page and sign in again. */
export class SignedOutError extends Error {
  constructor() {
    super('Your sign-in has expired. Sign in again to continue.');
    this.name = 'SignedOutError';
  }
}

export function isSignedOut(failure: unknown): failure is SignedOutError {
  return failure instanceof SignedOutError || (failure instanceof Error && failure.name === 'SignedOutError');
}

export function isAccessRedirect(response: Pick<Response, 'type' | 'redirected' | 'url'>) {
  // With `redirect: 'manual'` a 302 to the login page is an opaque redirect.
  if (response.type === 'opaqueredirect') return true;
  return response.redirected && /\.cloudflareaccess\.com\//.test(response.url);
}

export function rewriteDashboardUrl(input: string | URL, prefix: '/api' | '/dashboard', base: string, origin: string) {
  const value = String(input);
  let url: URL;
  try { url = new URL(value, origin); } catch { return value; }
  if (url.origin !== new URL(origin).origin) return value;
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return value;
  const suffix = url.pathname.slice(prefix.length);
  return `${base.replace(/\/$/, '')}${suffix}${url.search}${url.hash}`;
}
