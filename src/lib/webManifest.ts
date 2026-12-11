/** Minimal branding fields required to build the dashboard PWA web manifest. */
export interface WebManifestBranding {
  displayName: string;
  shortName: string;
  coachName: string;
}

/** Build the `/manifest.webmanifest` payload for the active tenant branding. */
export function buildWebManifest(branding: WebManifestBranding) {
  return {
    name: branding.displayName,
    short_name: branding.shortName,
    description: "Your training dashboard: this week's workouts, messages, library and guides.",
    id: '/dashboard',
    start_url: '/dashboard',
    scope: '/',
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    orientation: 'portrait',
    background_color: '#f5f6f8',
    theme_color: '#ffffff',
    launch_handler: { client_mode: 'navigate-existing' },
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    shortcuts: [
      { name: "This week's workout", short_name: 'Workout', url: '/dashboard' },
      { name: `Messages with ${branding.coachName}`, short_name: 'Messages', url: '/dashboard/messages' },
      { name: 'Exercise library', short_name: 'Library', url: '/dashboard/library' },
    ],
    screenshots: [
      { src: '/icons/screenshot-workout.png', sizes: '780x1688', type: 'image/png', form_factor: 'narrow', label: "This week's workout" },
      { src: '/icons/screenshot-library.png', sizes: '780x1688', type: 'image/png', form_factor: 'narrow', label: 'Exercise library' },
      { src: '/icons/screenshot-resources.png', sizes: '780x1688', type: 'image/png', form_factor: 'narrow', label: 'Guides and resources' },
    ],
  };
}
