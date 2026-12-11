/**
 * Shown when a dashboard request found the Cloudflare Access session gone.
 * Reloading sends the browser through Access's login and back to this page;
 * inside the installed app that is the only way to sign in again.
 */
export default function SignedOutNotice({ message, className = '' }: { message?: string; className?: string }) {
    return (
        <div role="alert" className={`rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900 ${className}`}>
            <p className="font-semibold">{message ?? 'Your sign-in has expired.'}</p>
            <p className="mt-1 text-sm">Nothing is lost. Sign in again the usual way and you will come straight back here.</p>
            <button type="button" onClick={() => window.location.reload()} className="mt-3 min-h-11 rounded-lg bg-dash-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-dash-accent-deep">
                Sign in again
            </button>
        </div>
    );
}
