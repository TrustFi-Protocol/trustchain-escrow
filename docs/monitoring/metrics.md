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

## Dependency Timeout Paths (TrustFi Operations)

Dependency timeout paths (API docs generation, Swagger/OpenAPI serving, and any
downstream dependency call made while serving them) emit structured metrics so
in-flight operations can be retried, timed out, and reconciled without losing
asset settlement context.

### Correlation labels

Every metric on a dependency timeout path carries the same correlation label
set, so asset, fee, tenant, and settlement identifiers stay together in logs,
errors, and metrics:

| Label             | Description                                                        |
| ----------------- | ------------------------------------------------------------------ |
| `dependency`      | Downstream dependency name (e.g. `docs_store`, `swagger_registry`) |
| `operation`       | Logical operation (e.g. `users_paths_load`, `swagger_spec_build`)  |
| `asset`           | Asset code/issuer of the in-flight settlement                      |
| `fee_asset`       | Fee asset code/issuer charged for the operation                    |
| `tenant_id`       | Tenant that owns the operation                                     |
| `settlement_id`   | Settlement identifier of the in-flight operation                   |
| `outcome`         | `success`, `timeout`, `retry`, `reconciled`, `failed`              |

### Metrics

| Metric                                    | Type      | Labels                                                                                          | Description                                                                 |
| ----------------------------------------- | --------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `dependency_operation_duration_ms`        | Histogram | dependency,operation,asset,fee_asset,tenant_id,settlement_id,outcome                            | Latency of the dependency call, buckets [5..5000]ms                         |
| `dependency_operations_total`             | Counter   | dependency,operation,asset,fee_asset,tenant_id,settlement_id,outcome                            | Total dependency operations by terminal outcome                             |
| `dependency_timeouts_total`               | Counter   | dependency,operation,asset,fee_asset,tenant_id,settlement_id                                    | Dependency calls that exceeded the configured timeout                       |
| `dependency_retries_total`                | Counter   | dependency,operation,asset,fee_asset,tenant_id,settlement_id,attempt                            | Retry attempts issued for an in-flight operation                            |
| `dependency_reconciliations_total`        | Counter   | dependency,operation,asset,fee_asset,tenant_id,settlement_id,result                             | Reconciliation runs for in-flight operations (`result`: `matched`, `repaired`, `unresolved`) |
| `dependency_in_flight_operations`         | Gauge     | dependency,operation,asset,fee_asset,tenant_id,settlement_id                                    | Operations currently in flight (awaiting completion or reconciliation)      |

### Retry, timeout, and reconciliation semantics

- **Timeout**: each dependency call is bounded by an explicit timeout. On expiry
  the operation is recorded with `outcome="timeout"`, `dependency_timeouts_total`
  is incremented, and the in-flight operation is retained (never dropped) for
  reconciliation.
- **Retry**: retries are bounded and use exponential backoff with jitter. Each
  attempt increments `dependency_retries_total{attempt=...}`; the final attempt
  records a terminal `outcome` on `dependency_operations_total`.
- **Reconciliation**: operations left in flight after retries are exhausted are
  reconciled against the dependency's authoritative state. The result is
  recorded on `dependency_reconciliations_total{result=...}` and the operation is
  closed with `outcome="reconciled"` (or `outcome="failed"` when unresolved, so
  the failure is surfaced rather than silently dropped).
- **Error convention**: timeout and reconciliation errors include the full
  correlation label set (`asset`, `fee_asset`, `tenant_id`, `settlement_id`) in
  the error payload, matching the OpenAPI contract for the affected endpoints.

### Grafana queries

- Timeout rate: `sum(rate(dependency_timeouts_total[5m])) by (dependency,operation)`
- Retry pressure: `sum(rate(dependency_retries_total[5m])) by (dependency,operation)`
- Unresolved reconciliations: `sum(increase(dependency_reconciliations_total{result="unresolved"}[1h]))`
- In-flight backlog: `sum(dependency_in_flight_operations) by (dependency,operation)`

## Other

- **Node.js**: Heap used, event loop lag (default prom-client)
- **Circuit Breaker**: `circuit_breaker_state{name=...}` (0=closed,1=open)
- **Chaos**: `chaos_injected_total{experiment_id,fault_type}`
