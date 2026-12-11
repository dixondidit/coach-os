/**
 * Client Resources grouped by type, in the order both surfaces show them:
 * Watch (video), Read (article, link), Equipment (equipment). The client's
 * Resources page and Coach OS (Resources tab, Overview drill-down) share this
 * so the headings never drift apart.
 *
 * A row whose type is not one of the four known types lands in Read rather than
 * vanishing: a resource the coach shared should always reach the client.
 */

export type ClientResourceGroupKey = 'watch' | 'read' | 'equipment';

export type ClientResourceGroup<T> = {
    key: ClientResourceGroupKey;
    heading: string;
    resources: T[];
};

export const CLIENT_RESOURCE_GROUPS: readonly { key: ClientResourceGroupKey; heading: string; types: readonly string[] }[] = [
    { key: 'watch', heading: 'Watch', types: ['video'] },
    { key: 'read', heading: 'Read', types: ['article', 'link'] },
    { key: 'equipment', heading: 'Equipment', types: ['equipment'] },
];

const FALLBACK_GROUP: ClientResourceGroupKey = 'read';

/** The group a resource type belongs to. Unknown types fall back to Read. */
export function clientResourceGroupKey(type: string | null | undefined): ClientResourceGroupKey {
    const normalized = (type ?? '').trim().toLowerCase();
    return CLIENT_RESOURCE_GROUPS.find((group) => group.types.includes(normalized))?.key ?? FALLBACK_GROUP;
}

/**
 * The non-empty groups in display order. Resources keep their input order
 * within a group, so callers decide the sort (newest first today).
 */
export function groupClientResources<T extends { type: string | null | undefined }>(resources: readonly T[]): ClientResourceGroup<T>[] {
    const buckets = new Map<ClientResourceGroupKey, T[]>(CLIENT_RESOURCE_GROUPS.map((group) => [group.key, []]));
    for (const resource of resources) buckets.get(clientResourceGroupKey(resource.type))!.push(resource);
    return CLIENT_RESOURCE_GROUPS
        .map((group) => ({ key: group.key, heading: group.heading, resources: buckets.get(group.key)! }))
        .filter((group) => group.resources.length > 0);
}
