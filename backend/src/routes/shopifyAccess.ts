import { requireAnyGrant, requirePermission } from '../rbac'

/**
 * Route guards shared by the Shopify Data Import surface.
 *
 * The Data Import page lives under `/shopify/data-import` (a `shopify`-module
 * page), but its routes used to demand `system:edit` — so a Shopify-only role
 * could open the page and got 403 on every single button, while a `system:edit`
 * user without any Shopify grant could drive them. Both halves are accepted
 * here: a Shopify create/edit grant OR the historical system:edit, which keeps
 * every existing admin working unchanged.
 */
export const shopifyDataImportGuard = requireAnyGrant([
  { module: 'shopify', action: 'edit' },
  { module: 'shopify', action: 'create' },
  { module: 'system', action: 'edit' },
])

/**
 * `POST /api/v1/shopify/enrich` rewrites order rows from Shopify data — it is
 * a mutation, so it needs `shopify:edit`, not `shopify:view`.
 */
export const shopifyEnrichGuard = requirePermission('shopify', 'edit')
