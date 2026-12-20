# Document multi-asset retry cache invalidation (#843)

## Summary
The multi-asset retry path had no documented cache-invalidation rules, so stale fee/settlement data could be reused across retries. Rules are now explicit alongside the retry policy.

## Changes
- `backend/api/routes/webhookRoutes.js`: documented `CACHE_INVALIDATION` rules alongside the retry policy; every retry invalidates the tenant/settlement cache key before reconciliation, and context identifiers stay together in logs.

## Acceptance criteria
- [x] Cache-invalidation rules for the multi-asset retry path are documented.
- [x] Asset, fee, tenant and settlement identifiers stay together.
- [x] Invalid input and dependency failure are handled without silent loss.

## Validation
Focused Jest test included; not executed here (node_modules not installed).

closes #843
