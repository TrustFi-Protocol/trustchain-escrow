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

## Dispute Operations (Dependency Timeout Path)

Dispute operations that call external dependencies (e.g. settlement/escrow services) are
wrapped in a bounded retry + timeout path. All labels carry the TrustFi context
(`asset`, `fee`, `tenant`, `settlement`) so a single operation can be traced end to end.

| Metric                                     | Type      | Labels                                                              | Description                                                                 |
| ------------------------------------------ | --------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `dispute_dependency_duration_ms`           | Histogram | operation,dependency,asset,fee,tenant,settlement                    | Latency of each dependency attempt (buckets [5..5000]ms)                    |
| `dispute_dependency_timeouts_total`        | Counter   | operation,dependency,asset,fee,tenant,settlement                    | Attempts that exceeded the per-attempt timeout                              |
| `dispute_dependency_retry_attempts_total`  | Counter   | operation,dependency,attempt,asset,fee,tenant,settlement            | Retry attempts made (attempt = 1..maxRetries)                               |
| `dispute_dependency_retry_exhausted_total` | Counter   | operation,dependency,asset,fee,tenant,settlement                    | Operations that failed after all retries were exhausted                     |
| `dispute_dependency_reconciliations_total` | Counter   | operation,dependency,outcome,asset,fee,tenant,settlement            | In-flight operations reconciled after timeout (`outcome` = recovered\|failed) |
| `dispute_dependency_in_flight`             | Gauge     | operation,dependency,asset,fee,tenant,settlement                    | Dependency calls currently in flight                                        |

### Example PromQL

```promql
# p95 dependency latency for dispute settlement calls
histogram_quantile(0.95,
  sum(rate(dispute_dependency_duration_ms_bucket{operation="resolve"}[5m])) by (le, dependency))

# Timeout rate per tenant
sum(rate(dispute_dependency_timeouts_total[5m])) by (tenant)

# Retry exhaustion (should page if sustained)
sum(increase(dispute_dependency_retry_exhausted_total[15m])) by (operation, dependency)

# Reconciliation outcomes after timeout
sum(rate(dispute_dependency_reconciliations_total[5m])) by (outcome)

# In-flight dependency calls
sum(dispute_dependency_in_flight) by (operation, dependency)
```

### Timeout, Retry, and Reconciliation Semantics

- **Timeout**: each dependency attempt is bounded by a per-attempt timeout (default 5s,
  configurable via `DISPUTE_DEPENDENCY_TIMEOUT_MS`). A timed-out attempt increments
  `dispute_dependency_timeouts_total` and is treated as a retryable failure.
- **Retry**: retries are bounded (default 2 retries, configurable via
  `DISPUTE_DEPENDENCY_MAX_RETRIES`) with exponential backoff. Each retry increments
  `dispute_dependency_retry_attempts_total{attempt=N}`. When retries are exhausted the
  operation increments `dispute_dependency_retry_exhausted_total` and returns the existing
  error convention (no silent data loss — the dispute state is left unchanged and the
  failure is logged with asset, fee, tenant, and settlement identifiers).
- **Reconciliation**: if a dependency call times out after the request may have been
  applied upstream, the operation is recorded as in-flight and reconciled by re-querying
  the dependency for the settlement/asset state. The reconciliation result increments
  `dispute_dependency_reconciliations_total{outcome="recovered"|"failed"}`; a `failed`
  outcome surfaces the original error and preserves the dispute record for manual review.

## Other

- **Node.js**: Heap used, event loop lag (default prom-client)
- **Circuit Breaker**: `circuit_breaker_state{name=...}` (0=closed,1=open)
- **Chaos**: `chaos_injected_total{experiment_id,fault_type}`
