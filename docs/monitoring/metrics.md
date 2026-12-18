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

## Dependency Timeout (Notifications & Auto-Refresh)

All dependency-timeout metrics carry the TrustFi context labels `asset`, `fee`, `tenant`, and `settlement` so operators can correlate a timeout with the in-flight settlement it belongs to.

| Metric                                    | Type      | Labels                                                                 | Description                                                                                   | Grafana Query                                                                                                   |
| ----------------------------------------- | --------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `dependency_timeout_total`                | Counter   | dependency,operation,asset,fee,tenant,settlement                       | Dependency calls that exceeded their timeout budget                                           | `sum(rate(dependency_timeout_total[5m])) by (dependency,operation)`                                              |
| `dependency_retry_total`                  | Counter   | dependency,operation,asset,fee,tenant,settlement,attempt               | Retry attempts issued after a timeout or transient failure                                    | `sum(rate(dependency_retry_total[5m])) by (dependency,attempt)`                                                 |
| `dependency_timeout_duration_ms`          | Histogram | dependency,operation,asset,fee,tenant,settlement                       | Latency of timed-out dependency calls, buckets [50..10000]ms                                  | `histogram_quantile(0.95, sum(rate(dependency_timeout_duration_ms_bucket[5m])) by (le,dependency))`             |
| `dependency_reconciliation_total`         | Counter   | dependency,operation,asset,fee,tenant,settlement,outcome               | In-flight operations reconciled after timeout (`outcome` = `recovered` \| `failed` \| `pending`) | `sum(rate(dependency_reconciliation_total[5m])) by (outcome)`                                                   |
| `dependency_reconciliation_pending`       | Gauge     | dependency,operation,asset,fee,tenant,settlement                       | Operations still awaiting reconciliation (must not silently drop)                            | `sum(dependency_reconciliation_pending) by (dependency,settlement)`                                             |
| `dependency_in_flight_operations`         | Gauge     | dependency,operation,asset,fee,tenant,settlement                       | Operations currently in flight and subject to timeout/retry                                   | `sum(dependency_in_flight_operations) by (operation)`                                                           |

### Alerting / Reconciliation Notes

- Alert on `increase(dependency_timeout_total[5m]) > 0` per `dependency` for notifications and auto-refresh paths.
- Alert when `dependency_reconciliation_pending` stays non-zero for more than 10 minutes; these represent in-flight operations that have not yet been reconciled and must be retried or escalated rather than discarded.
- `dependency_reconciliation_total{outcome="failed"}` indicates a timeout that could not be reconciled automatically; the associated `asset`, `fee`, `tenant`, and `settlement` labels identify the affected settlement for manual follow-up.

## Other

- **Node.js**: Heap used, event loop lag (default prom-client)
- **Circuit Breaker**: `circuit_breaker_state{name=...}` (0=closed,1=open)
- **Chaos**: `chaos_injected_total{experiment_id,fault_type}`

## Global registry access

When METRICS_TOKEN is configured, send it as a bearer token. Without it,
only unscoped internal scrapes are accepted. Requests with resolved tenant
context, a tenant-bound user or X-Tenant-Id / X-Tenant-Slug require the
operator token and otherwise receive 401. Keep the endpoint on a trusted
network and configure the token for shared deployments.

Concurrent authorised reads share one pending registry collection per process.
A request timeout does not cancel collection. A later scrape can retry once
the collection settles. Scrapes neither deliver nor acknowledge notifications.
