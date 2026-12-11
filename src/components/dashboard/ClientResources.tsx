import { useState } from 'react';
import { BookOpen, ChevronRight, Dumbbell, ExternalLink, FileText, Link2, Play, Smartphone, Video, X } from 'lucide-react';
import { anchorableGuides, type ClientDashboardGuide } from '../../lib/dashboardGuides';
import type { CoachBranding } from '../../lib/coachBranding';
import { groupClientResources } from '../../lib/clientResourceGroups';
import { DashboardIslandProvider, useDashboardRuntime } from '../../lib/dashboardRuntime';
import PushNotificationsCard from './PushNotificationsCard';

type Resource = {
    id: number;
    title: string;
    type: string;
    url: string;
    description: string | null;
};

type Props = {
    resources: Resource[];
    branding?: CoachBranding;
    guides?: readonly ClientDashboardGuide[];
};

function getYouTubeId(url: string) {
    const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=)([^#&?]*).*/;
    const match = url.match(regExp);
    return (match && match[2].length === 11) ? match[2] : null;
}

function ResourceTypeIcon({ type }: { type: string }) {
    const normalized = type.trim().toLowerCase();
    if (normalized === 'video') return <Video size={18} />;
    if (normalized === 'equipment') return <Dumbbell size={18} />;
    if (normalized === 'link') return <Link2 size={18} />;
    return <FileText size={18} />;
}

export default function ClientResources({ resources, branding, guides }: Props) {
    return (
        <DashboardIslandProvider branding={branding} guides={guides}>
            <ClientResourcesInner resources={resources} />
        </DashboardIslandProvider>
    );
}

function ClientResourcesInner({ resources }: { resources: Resource[] }) {
    // Inside Coach OS's preview this points the guide at the preview's own copy.
    const { dashboardUrl, guides } = useDashboardRuntime();
    const movementGuides = anchorableGuides(guides);
    const installGuide = guides.find((guide) => guide.slug === 'install');
    const [expandedVideoIds, setExpandedVideoIds] = useState<ReadonlySet<number>>(() => new Set());

    const toggleVideo = (id: number) => {
        setExpandedVideoIds((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const groupedResources = groupClientResources(resources);

    return (
        <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">
            <header className="mb-5">
                <h1 className="text-2xl font-bold tracking-tight text-dash-ink">Resources</h1>
            </header>

            {movementGuides.length > 0 && (
                <section className="mb-8" aria-labelledby="resources-movement-guides">
                    <h2 id="resources-movement-guides" className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">Movement guides</h2>
                    <ul className="divide-y divide-dash-line-soft overflow-hidden rounded-xl border border-dash-line bg-white">
                        {movementGuides.map((guide) => (
                            <li key={guide.slug}>
                                <a
                                    href={dashboardUrl(guide.path)}
                                    className="flex min-h-11 items-center gap-3.5 px-4 py-3.5 transition-colors hover:bg-dash-ground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-dash-accent"
                                >
                                    <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-dash-accent-tint text-dash-accent">
                                        <BookOpen size={18} />
                                    </span>
                                    <span className="min-w-0 flex-1">
                                        <span className="block text-[15px] font-semibold leading-snug text-dash-ink">{guide.title}</span>
                                        <span className="mt-0.5 block text-[13px] leading-snug text-dash-muted">{guide.description}</span>
                                    </span>
                                    <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-dash-accent" />
                                </a>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            {groupedResources.length > 0 && groupedResources.map((group) => (
                    <section key={group.key} className="mb-8" aria-labelledby={`client-resources-${group.key}`}>
                        <h2 id={`client-resources-${group.key}`} className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">{group.heading}</h2>
                        <ul className="divide-y divide-dash-line-soft overflow-hidden rounded-xl border border-dash-line bg-white">
                            {group.resources.map((resource) => {
                                const youtubeId = resource.type === 'video' ? getYouTubeId(resource.url) : null;
                                const isExpanded = youtubeId !== null && expandedVideoIds.has(resource.id);

                                const rowLink = (
                                    <a
                                        href={resource.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="flex min-h-11 min-w-0 flex-1 items-center gap-3.5 px-4 py-3.5 transition-colors hover:bg-dash-ground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-dash-accent"
                                    >
                                        <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-dash-accent-tint text-dash-accent">
                                            <ResourceTypeIcon type={resource.type} />
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span className="block text-[15px] font-semibold leading-snug text-dash-ink">{resource.title}</span>
                                            {resource.description && (
                                                <span className="mt-0.5 block text-[13px] leading-snug text-dash-muted">{resource.description}</span>
                                            )}
                                        </span>
                                        <ExternalLink size={16} aria-hidden="true" className="shrink-0 text-dash-faint" />
                                        <span className="sr-only"> (opens in new tab)</span>
                                    </a>
                                );

                                if (!youtubeId) {
                                    return <li key={resource.id}>{rowLink}</li>;
                                }

                                return (
                                    <li key={resource.id}>
                                        <div className="flex items-center">
                                            {rowLink}
                                            <button
                                                type="button"
                                                aria-expanded={isExpanded}
                                                aria-label={isExpanded ? `Hide video for ${resource.title}` : `Watch ${resource.title} inline`}
                                                onClick={() => toggleVideo(resource.id)}
                                                className="mr-3 inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border border-dash-line bg-dash-ground px-3 text-xs font-semibold text-dash-ink transition-colors hover:border-dash-control hover:bg-dash-accent-tint hover:text-dash-accent"
                                            >
                                                {isExpanded ? <X size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                                                <span>{isExpanded ? 'Hide' : 'Watch'}</span>
                                            </button>
                                        </div>
                                        {isExpanded && (
                                            <div className="border-t border-dash-line-soft bg-dash-ink">
                                                <div className="aspect-video w-full">
                                                    <iframe
                                                        className="h-full w-full"
                                                        src={`https://www.youtube.com/embed/${youtubeId}`}
                                                        title={resource.title}
                                                        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                                                        allowFullScreen
                                                    />
                                                </div>
                                            </div>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    </section>
            ))}

            <section aria-labelledby="resources-app-notifications">
                <h2 id="resources-app-notifications" className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">App &amp; notifications</h2>
                <div className="space-y-3">
                    <PushNotificationsCard headingLevel={3} installGuideHref={dashboardUrl('/dashboard/guides/install')} />
                    {installGuide && (
                        <div className="overflow-hidden rounded-xl border border-dash-line bg-white">
                            <a
                                href={dashboardUrl(installGuide.path)}
                                className="flex min-h-11 items-center gap-3.5 px-4 py-3.5 transition-colors hover:bg-dash-ground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-dash-accent"
                            >
                                <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-dash-accent-tint text-dash-accent">
                                    <Smartphone size={18} />
                                </span>
                                <span className="min-w-0 flex-1">
                                    <span className="block text-[15px] font-semibold leading-snug text-dash-ink">{installGuide.title}</span>
                                    <span className="mt-0.5 block text-[13px] leading-snug text-dash-muted">{installGuide.description}</span>
                                </span>
                                <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-dash-accent" />
                            </a>
                        </div>
                    )}
                </div>
            </section>
        </div>
    );
}
