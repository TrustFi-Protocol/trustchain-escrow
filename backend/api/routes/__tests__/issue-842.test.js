const { operationContext, OPERATION_POLICY, assertValidContext } = require('../webhookRoutes.js');

describe('Make fee reconciliation retry/timeout explicit (#842)', () => {
  test('keeps asset, fee, tenant and settlement together', () => {
    const ctx = operationContext({ body: { asset: 'USDC', fee: '1', settlementId: 's1' }, header: () => 't1' });
    expect(ctx).toMatchObject({ asset: 'USDC', fee: '1', tenant: 't1', settlementId: 's1' });
  });
  test('rejects missing identifiers without silent data loss', () => {
    expect(() => assertValidContext({ tenant: null, settlementId: null })).toThrow(/invalid_operation_context/);
  });
  test('defines retry, timeout and reconciliation', () => {
    expect(OPERATION_POLICY).toMatchObject({ maxAttempts: 3, timeoutMs: 5000, reconcileOnTimeout: true });
  });
});
