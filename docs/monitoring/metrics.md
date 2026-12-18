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

## Settlement delivery and timeout recovery

An administrator can report a delivery attempt with POST /api/events/:id/delivery.
Send an Idempotency-Key (1–128 printable non-space ASCII characters), status
(success or failure), optional attemptedAt (epoch milliseconds), and the
asset, feeId and settlementId when known. The server resolves the tenant.
This endpoint measures delivery attempts. It does not send a webhook or move funds.

For example, report an attempt with Idempotency-Key of settlement-7-attempt-1
and the following JSON body.

```json
{"status":"success","asset":"USDC","feeId":"fee-3","settlementId":"settlement-7"}
```

Repeat the same payload and key after an uncertain response. A matching
in-flight request returns 409, changed payloads return 422 and completed
responses below 500 replay for 24 hours in the same process. Use a fresh key
for a distinct delivery attempt. A 5xx releases the key. Check the delivery
source before replaying across restarts or replicas. The histogram
event_delivery_attempt_latency_ms records ledger-to-attempt latency by status.

POST /api/expiry/run expects a positive integer batchSize when supplied
(default 50, capped at 500). A malformed size returns 400 and an overlapping
manual run for the same tenant in the same process returns 409. Expiry errors
use error.code, error.message and error.fields for operation context.
The global REQUEST_TIMEOUT_MS deadline (default 30000) returns 503 without
cancelling the batch. Check /api/expiry/status and /api/expiry/pending and
review partial failures before retrying. A timeout does not establish rollback.

Health database and email probes use DOWNSTREAM_TIMEOUT_MS (default 10000).
The Stellar probe uses HEALTH_STELLAR_TIMEOUT_MS (default 5000). A subsequent
probe retries the read. No write is automatically resubmitted.

dependency_timeouts_total and dependency_timeout_duration_ms track the
affected operation. Expiry counts affected batches, including partial failures.
dependency_timeout_reconciliations_total records late completion, failure or
partial completion when the underlying outcome is observable. The asset, fee,
tenant and settlement labels indicate present or unknown. Use the request ID
to correlate actual identifiers in logs. Public health checks lack tenant scope.
