# Add asset routing validation and telemetry (#841)

## Summary
The asset-routing invariant was not validated at the request boundary, so invalid asset/fee/tenant combinations could reach settlement. Request validation and failure telemetry are now explicit.

## Changes
- `backend/api/routes/userRoutes.js`: added `assertValidContext`, structured `operationContext` and a stable error code so invalid asset routing is rejected with telemetry that keeps identifiers together.

## Acceptance criteria
- [x] Request validation added for the asset routing invariant.
- [x] Failure telemetry keeps identifiers together.
- [x] Invalid input is handled without silent data loss.

## Validation
Focused Jest test included; not executed here (node_modules not installed).

closes #841
