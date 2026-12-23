/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

type Runtime = import("@astrojs/cloudflare").Runtime;

// The adapter v14 removed Astro.locals.runtime; bindings and vars are read via
// this module instead. Typed against the hand-maintained Env interface below —
// switch to `wrangler types` generation if the binding surface grows.
declare module 'cloudflare:workers' {
	export const env: Env;
}

interface Env {
	RESEND_API_KEY: string;
	// Web Push VAPID key pair (base64url). Unset disables push.
	VAPID_PUBLIC_KEY?: string;
	VAPID_PRIVATE_KEY?: string;
	TURNSTILE_SECRET_KEY: string;
	PUBLIC_TURNSTILE_SITE_KEY: string;
	DB: import("@cloudflare/workers-types").D1Database;
	VIDEO_REPLAYS?: import("@cloudflare/workers-types").R2Bucket;
	CF_ACCESS_TEAM_DOMAIN: string;
	CF_ACCESS_AUDIENCE_TAG: string;
	CF_ACCESS_LIBRARY_AUDIENCE_TAG?: string;
	CF_ACCESS_LIBRARY_SERVICE_SUB?: string;
	CF_ACCESS_MOCK_SERVICE_SUB?: string;
	CF_ACCESS_MOCK_MODE: string; // or boolean depending on how it's passed
	MEDIA_CATALOGUE_READ_ENABLED?: string;
	MEDIA_CATALOGUE_MANAGE_ENABLED?: string;
	MEDIA_SIGNED_DELIVERY_ENABLED?: string;
	MEDIA_STILL_TRANSFORM_ORIGIN?: string;
	// Scheduled reminder kill switch (#406): only "true" lets the cron send.
	REMINDERS_ENABLED?: string;
	CF_MEDIA_ACCOUNT_ID?: string;
	CF_IMAGES_API_TOKEN?: string;
	CF_IMAGES_SIGNING_KEY?: string;
	CF_STREAM_API_TOKEN?: string;
	CF_STREAM_WEBHOOK_SECRET?: string;
	CF_STREAM_SIGNING_KEY_ID?: string;
	CF_STREAM_SIGNING_KEY_JWK?: string;
	MEDIA_STREAM_MAX_SIZE_BYTES?: string;
	MEDIA_STREAM_MAX_DURATION_SECONDS?: string;
	CF_MEDIA_API_BASE_URL?: string;
	CF_REALTIME_APP_ID?: string;
	CF_REALTIME_API_TOKEN?: string;
	CF_REALTIME_HOST_PRESET?: string;
	CF_REALTIME_CLIENT_PRESET?: string;
	CF_REALTIME_API_BASE_URL?: string;
	CF_REALTIME_WEBHOOK_PUBLIC_KEY?: string;
	CF_REALTIME_WEBHOOK_KEY_URL?: string;
	IMAGES?: import('./lib/mediaProviders').HostedImagesBinding;
	COACH_EMAIL?: string;
	COACH_ROLE_CLAIM?: string;
	COACH_DISPLAY_NAME?: string;
	COACH_APP_NAME?: string;
	COACH_BRAND_TITLE?: string;
	COACH_APP_SHORT_NAME?: string;
	PUBLIC_ORIGIN?: string;
	COACH_DASHBOARD_ADDRESS?: string;
	PUBLIC_HOME_URL?: string;
	LOGIN_REDIRECT_URL?: string;
	SUPPORT_URL?: string;
	SUPPORT_EMAIL?: string;
	PRIVACY_URL?: string;
	COACH_STORAGE_PREFIX?: string;
	COACH_LEGACY_STORAGE_PREFIX?: string;
	EMAIL_FROM?: string;
	COACH_ALERT_EMAIL?: string;
	COACH_OS_PUBLIC_ORIGIN?: string;
	VAPID_SUBJECT?: string;
	COACH_DEFAULT_TIME_ZONE?: string;
	MEDIA_METADATA_PREFIX?: string;
	MEDIA_LEGACY_METADATA_PREFIX?: string;
	CLIENT_SESSION_FILENAME_PATTERN?: string;
	COACH_DASHBOARD_GUIDES?: string;
	INTAKE_TURNSTILE_OPTIONAL?: string;
	ANATOMY_RIG_ASSET_BASE_URL?: string;
}

declare namespace App {
	interface Locals extends Runtime {
	user?: {
			email?: string;
			sub: string;
			/** Set when dev `?impersonate=` replaced `email`; such a session must not write as the client. */
			impersonating?: boolean;
			[key: string]: unknown;
		};
	}
}
