# Key Metrics Definitions

All metrics exposed via prom-client at `/metrics`. Default labels: `{app="stellar-trust-escrow", env=...}`

## HTTP Metrics

| Metric                     | Type      | Labels                   | Description                     | Grafana Query                                                         |
| -------------------------- | --------- | ------------------------ | ------------------------------- | --------------------------------------------------------------------- |
| `http_request_duration_ms` | Histogram | method,route,status_code | Req latency buckets [5..5000]ms | `histogram_quantile(0.95, rate(http_request_duration_ms_bucket[5m]))` |
| `http_requests_total`      | Counter   | method,route,status_code | Total reqs                      | `sum(rate(http_requests_total[5m])) by (route)`                       |
| `http_requests_in_flight`  | Gauge     | -                        | Concurrent reqs                 | `http_requests_in_flight`                                             |

## Database (Prisma)

| Metric                                | Type      | Labels          | Description    | Grafana Query                                                          |
| ------------------------------------- | --------- | --------------- | -------------- | ---------------------------------------------------------------------- |
| `db_query_duration_ms`                | Histogram | model,operation | Query latency  | p95: `histogram_quantile(0.95, rate(db_query_duration_ms_bucket[5m]))` |
| `db_queries_total`                    | Counter   | model,operation | Query count    | `sum(rate(db_queries_total[5m])) by (model)`                           |
| `db_slow_queries_total`               | Counter   | model,operation | >200ms queries | `increase(db_slow_queries_total[1h])`                                  |
| `db_connections_active`               | Gauge     | -               | Active conns   | `db_connections_active`                                                |
| `db_connection_pool_exhaustion_total` | Counter   | -               | Pool exhausted | `increase(...[5m]) > 0`                                                |

## Cache

| Metric                            | Type    | Labels     | Description                                |
| --------------------------------- | ------- | ---------- | ------------------------------------------ |
| `cache_hits_total`/`misses_total` | Counter | key_prefix | Hit rate: `rate(hits[5m]) / (hits+misses)` |
| `cache_size`                      | Gauge   | -          | Current size                               |

## Business Metrics

| Metric                       | Type    | Description   |
| ---------------------------- | ------- | ------------- |
| `active_escrows`             | Gauge   | Live escrows  |
| `escrows_created_total`      | Counter | Created count |
| `disputes_raised_total`      | Counter | Disputes      |
| `milestones_completed_total` | Counter | Milestones    |

## Compliance Dependency Metrics

Structured metrics emitted by `backend/api/controllers/complianceController.js` for TrustFi multi-asset compliance operations. All three metrics carry the correlation labels `operation`, `asset`, `fee`, `tenant`, and `settlement` so asset, fee, tenant, and settlement context stay together in logs, errors, and dashboards.

| Metric                                | Type      | Labels                                                              | Description                                                                 |
| ------------------------------------- | --------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `compliance_dependency_events_total`  | Counter   | operation, outcome, asset, fee, tenant, settlement                  | Dependency outcomes per operation (`success`, `timeout`, `retry`, `reconciled`, `failed`) |
| `compliance_dependency_duration_ms`   | Histogram | operation, outcome, asset, fee, tenant, settlement                  | Dependency call latency buckets [5..5000]ms                                 |
| `compliance_inflight_operations`      | Gauge     | operation, asset, fee, tenant, settlement                           | In-flight compliance operations awaiting dependency settlement              |

### Example Grafana Queries

- Timeout rate per operation:
  `sum(rate(compliance_dependency_events_total{outcome="timeout"}[5m])) by (operation) / sum(rate(compliance_dependency_events_total[5m])) by (operation)`
- Reconciliation backlog (in-flight operations not yet reconciled):
  `sum(compliance_inflight_operations) by (operation, asset, tenant, settlement) - sum(rate(compliance_dependency_events_total{outcome="reconciled"}[5m])) by (operation, asset, tenant, settlement)`
- p95 dependency latency:
  `histogram_quantile(0.95, sum(rate(compliance_dependency_duration_ms_bucket[5m])) by (le, operation))`

### Retry / Timeout / Reconciliation Contract

- **Timeout**: each dependency call is bounded by an explicit timeout; on expiry the operation is recorded with `outcome="timeout"` and the in-flight gauge is decremented only after the operation is settled or handed to reconciliation.
- **Retry**: transient dependency failures are retried with bounded attempts and backoff, each attempt recorded as `outcome="retry"`; retries never drop the asset/fee/tenant/settlement context.
- **Reconciliation**: operations that exhaust retries remain tracked in `compliance_inflight_operations` and are reconciled against the dependency's authoritative state, emitting `outcome="reconciled"` (or `outcome="failed"` with the full correlation labels) so no settlement is silently lost.

## Other

- **Node.js**: Heap used, event loop lag (default prom-client)
- **Circuit Breaker**: `circuit_breaker_state{name=...}` (0=closed,1=open)
- **Chaos**: `chaos_injected_total{experiment_id,fault_type}`
