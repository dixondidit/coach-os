import type { D1Database } from '@cloudflare/workers-types';

export interface MediaContractReadiness {
  managedAssociations: number;
  urlOnlyManagedDependencies: number;
  managedRawUrlProjections: number;
  unreconciledManagedAssociations: number;
  managedProviderErrorAssets: number;
  successfulReconciliationRuns: number;
  ready: boolean;
}

interface MediaContractReadinessRow {
  managedAssociations: number;
  urlOnlyManagedDependencies: number;
  managedRawUrlProjections: number;
  unreconciledManagedAssociations: number;
  managedProviderErrorAssets: number;
  successfulReconciliationRuns: number;
  ready: number;
}

export async function readMediaContractReadiness(db: D1Database): Promise<MediaContractReadiness> {
  const row = await db.prepare(`
    SELECT managed_associations AS managedAssociations,
           url_only_managed_dependencies AS urlOnlyManagedDependencies,
           managed_raw_url_projections AS managedRawUrlProjections,
           unreconciled_managed_associations AS unreconciledManagedAssociations,
           managed_provider_error_assets AS managedProviderErrorAssets,
           successful_reconciliation_runs AS successfulReconciliationRuns,
           ready
    FROM media_contract_readiness
  `).first<MediaContractReadinessRow>();
  if (!row) throw new Error('Media contract readiness is unavailable');
  return {
    managedAssociations: row.managedAssociations,
    urlOnlyManagedDependencies: row.urlOnlyManagedDependencies,
    managedRawUrlProjections: row.managedRawUrlProjections,
    unreconciledManagedAssociations: row.unreconciledManagedAssociations,
    managedProviderErrorAssets: row.managedProviderErrorAssets,
    successfulReconciliationRuns: row.successfulReconciliationRuns,
    ready: row.ready === 1,
  };
}
