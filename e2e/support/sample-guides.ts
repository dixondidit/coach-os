import type { ClientDashboardGuide } from '../../src/lib/dashboardGuides';

/** Synthetic sample movement guides used by Core unit and browser tests without importing Private Site modules. */
export const SAMPLE_DASHBOARD_GUIDES: readonly ClientDashboardGuide[] = [
  { slug: 'cars', title: 'CARs', description: 'Controlled Articular Rotations, step by step.', path: '/dashboard/guides/cars', anchorable: true },
  { slug: 'pails-rails', title: 'PAILs & RAILs', description: 'Build strength at the end of your range, with a timer.', path: '/dashboard/guides/pails-rails', anchorable: true },
  { slug: 'squat', title: 'Squat mechanics', description: 'Sit back so the hamstrings carry the load, not the knees.', path: '/dashboard/guides/squat', anchorable: true },
  { slug: 'hip-hinge', title: 'Hip hinge mechanics', description: 'Bend at the hips so the back of the legs carries the load, not the low back.', path: '/dashboard/guides/hip-hinge', anchorable: true },
];
