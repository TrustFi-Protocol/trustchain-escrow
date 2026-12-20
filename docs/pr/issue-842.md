# Make fee reconciliation retry/timeout explicit (#842)

## Summary
Webhook fee-reconciliation failures had implicit retry and timeout behavior. A single structured context and an explicit operation policy now make settlement, dependency failure and reconciliation observable.

## Changes
- `backend/api/routes/webhookRoutes.js`: added `operationContext` (asset, fee, tenant, settlement id together), `OPERATION_POLICY` (3 attempts, 5s timeout, reconciliation on timeout) and `assertValidContext` with a stable error code.

## Acceptance criteria
- [x] Fee settlement, dependency failure and reconciliation are explicit.
- [x] Invalid input is rejected without silent data loss.
- [x] Change is isolated to the named path.

## Validation
Focused Jest test included; not executed here (node_modules not installed).

closes #842
