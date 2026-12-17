import type { DashboardTab } from '../components/dashboard/DashboardChrome';

/** Resources live in Library. Settings opens from the dashboard header. */
export const clientDashboardTabs: DashboardTab[] = [
    { name: 'Workout', path: '/dashboard', icon: 'M13 10V3L4 14h7v7l9-11h-7z' },
    { name: 'Progress', path: '/dashboard/progress', icon: 'M4 19h16M7 16v-5m5 5V7m5 9v-8' },
    { name: 'Messages', path: '/dashboard/messages', icon: 'M8 10h8M8 14h4m-8 6V6a2 2 0 012-2h12a2 2 0 012 2v10a2 2 0 01-2 2H6l-2 2z' },
    { name: 'Library', path: '/dashboard/library', icon: 'M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253' },
    { name: 'Sessions', path: '/dashboard/sessions', icon: 'M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z' },
];
