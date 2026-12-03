# Wallet API QA report

Assessment date: 3 December 2026. Scope: this microservice, its SQL schema,
transaction behavior, HTTP boundary, dependencies, persistence and recovery.

This is a finite, repeatable test campaign. It does not establish that every
possible input, interleaving, operating-system failure or vulnerability is covered.

## Final local results

| Check | Result |
|---|---|
| TypeScript type check and compiled build | Passed |
| Standard integration/adversarial/HTTP/index suite | 43 passed, 0 failed |
| Real-process and PostgreSQL crash suite | 11 passed, 0 failed |
| Measured HTTP benchmark requests | 890,227 |
| Unique transfers posted during measured workloads | 216,047 |
| Unexpected benchmark errors | 0 |
| Per-account model, money conservation and nonnegative-balance checks | Passed after every workload |
| npm dependency audit | 0 reported vulnerabilities |
| Secret scan of staged changes | No leaks found |

The suites contain generated input matrices and model operations within the named
tests; the test count is not a count of all distinct requests or input values.

## Defects reproduced and fixed

| Finding | Reproduction before the fix | Resolution |
|---|---|---|
| High: database connection termination could kill the API | Pause a transfer after its debit, call `pg_terminate_backend`, observe process exit 1 from an unhandled `Client` error event | Handle connection errors for the checked-out transaction client, discard broken connections, and retain normal rollback/error propagation |
| Medium: graceful shutdown could stall on keep-alive | Send SIGTERM while a transfer is paused, release it, observe the committed response but a process still waiting to exit | Set `Connection: close` on responses that finish during shutdown; verify clean exit and persisted replay |
| Medium: overload/outage errors were misclassified | Exhaust a one-connection pool; its acquisition timeout returned 500 | Recognize pg-pool timeout and database/socket outage cases as 503; verify recovery after capacity returns |
| Low: accepted UUID format was incompatible with PostgreSQL | Pass a valid `urn:uuid:...` identifier accepted by the format validator; the database rejected it with 500 | Require the canonical 36-character UUID shape before database access; malformed variants return 400 |

Additional HTTP hardening sets finite receive/inactivity deadlines and checks
receive deadlines every second. No changes to the money-movement API contract or
new service dependencies were needed.

## Automated coverage

The standard PostgreSQL suite and the separate destructive suite check:

- Account creation and balance reads; missing accounts and malformed IDs.
- Account-creation injection and pollution payloads, supplied IDs/balances and
  SQL-shaped query parameters; rejected bodies never reach INSERT, and ignored
  query parameters cannot override server-generated IDs or zero initial balances.
- Successful, exact-balance, insufficient-funds and self-transfers.
- PostgreSQL BIGINT boundaries, overflow races and values above JavaScript's
  safe integer range; no floating-point coercion.
- Nulls, booleans, objects, arrays, exponent/hex/sign/whitespace/Unicode amounts,
  unknown fields, mass assignment, prototype poisoning and SQL-shaped input.
- Invalid content types, unsupported methods, deep JSON, oversized fixed/chunked
  bodies, oversized headers, conflicting Content-Length/Transfer-Encoding and
  duplicate Content-Length framing.
- Idle and trickling incomplete request disconnection, checked over real TCP.
- Concurrent deposits, opposing transfers, overspending, destination overflow,
  and concurrent funding/spending on one source.
- A seeded 1,000-operation reference model; every final account balance is checked.
- 500 ring transfers delivered twice across two app instances; exactly 500
  persisted outcomes and the expected individual balances.
- Concurrent duplicate requests, conflicting payloads, key boundaries and scopes,
  UUID normalization, persisted refusals after funding/account creation, and replay.
- Lock, statement and pool-acquisition timeouts, followed by successful recovery.
- Failure after debit and deferred failure at COMMIT; balances and idempotency
  reservations must roll back together.
- EXPLAIN ANALYZE of balance reads, locked account reads and composite idempotency
  lookups on 100,000 accounts and 100,000 request records; no sequential scans.

## Destructive recovery tests

Each run initializes a private PostgreSQL cluster in a temporary directory, with
`fsync`, `synchronous_commit` and `full_page_writes` enabled. It spawns real compiled
API processes against that cluster. Only those processes and that cluster are
terminated. External application databases are never stopped or cleared.

| Failure point | Assertions |
|---|---|
| Transfer paused after debit | Other connections and HTTP readers still see both original balances |
| API SIGKILL after debit | Neither balance changes; no committed key; retry posts once |
| API SIGKILL after both writes, before COMMIT | Both writes and saved response roll back; retry posts once |
| API SIGKILL during deposit | Deposit and key roll back; retry credits once |
| API SIGTERM during transfer | Existing request finishes, process exits cleanly, outcome replays after restart |
| Transfer backend terminated after debit | API stays alive, returns 503, PostgreSQL rolls back, retry succeeds |
| PostgreSQL immediate shutdown after debit | Incomplete transaction is rolled back through crash recovery; running API reconnects |
| API killed and PostgreSQL crashed after success | Acknowledged balances and the original replay outcome survive |
| Commit completed but proxy withholds HTTP response | Client sees disconnection; after API death/restart the same key returns the original transfer ID |
| Client disconnects during transfer execution | Retry yields one final movement, regardless of whether the first response arrived |
| Multiple API processes start and receive duplicates | Startup migrations are safe and all duplicate responses identify one financial effect |

The database crash test uses `pg_ctl stop -m immediate`, which skips clean shutdown
and requires recovery on restart. This is distinct from normal container recreation.
PostgreSQL documents that behavior in its [pg_ctl reference](https://www.postgresql.org/docs/17/app-pg-ctl.html).

## Performance methodology

The recorded run uses actual localhost HTTP and real PostgreSQL, with a pool of ten
database connections, 32 independent account pairs, 10,000 requests per short
workload, and a separate 60-second mixed read/write soak. Every mutation uses an
idempotency key. A 100-read warm-up precedes measurements.

Seven short workloads cover distributed transfers at concurrency 1/10/50/100, a
single hot source at concurrency 100, duplicate delivery at concurrency 100, and
80% balance reads/20% transfers at concurrency 100. The soak uses that mixed workload.

Each workload asserts all individual balances against the operations actually
posted, total money conservation, nonnegative balances, and expected unique
transfer counts. Full observations and machine/durability metadata are in
[benchmark.json](benchmark.json).

Recorded environment: Apple M5, 10 logical CPUs, 16 GiB RAM, macOS arm64,
Node.js 22.23.1 and PostgreSQL 17.12, with fsync, synchronous commit and full-page
writes enabled. This is a shared developer machine, not a performance-isolated host.

| Workload | Concurrency | Requests | Responses/sec | p50 ms | p95 ms | p99 ms |
|---|---:|---:|---:|---:|---:|---:|
| Distributed transfers | 1 | 10,000 | 412.7 | 2.41 | 3.15 | 3.78 |
| Distributed transfers | 10 | 10,000 | 4,133.7 | 2.62 | 3.38 | 4.10 |
| Distributed transfers | 50 | 10,000 | 7,625.5 | 6.38 | 8.49 | 11.92 |
| Distributed transfers | 100 | 10,000 | 7,350.5 | 12.67 | 18.74 | 40.88 |
| One hot source | 100 | 10,000 | 4,615.7 | 20.00 | 28.33 | 53.26 |
| Duplicate stampede (one posted transfer) | 100 | 10,000 | 9,713.8 | 9.77 | 14.65 | 17.37 |
| 80% reads / 20% transfers | 100 | 10,000 | 13,923.4 | 6.84 | 9.53 | 12.43 |
| 60-second mixed soak | 100 | 820,227 | 13,669.1 | 6.96 | 9.35 | 16.44 |

The soak posted 164,046 unique transfers while serving the balance reads. Every
workload had zero unexpected errors and matched its expected account balances.
In these samples, concurrency beyond 50 did not improve distributed transfer
throughput and increased tail latency. These observations do not define a maximum
capacity, an SLA, or a saturation threshold.

The HTTP client and API share a Node process; PostgreSQL is a separate local
process. This includes real HTTP/database overhead but is not an independently
driven production load test. Throughput is response throughput. In particular, a
duplicate storm posts one transfer, and the mixed workload includes balance reads.
RSS includes the driver and its retained timing/transfer samples and cannot prove
the presence or absence of an API memory leak. The measured process grew from
257.0 MiB to 402.9 MiB during the soak, which warrants a separate, long-running,
independent-driver memory profile before making any leak or resource-sizing claim.

## Security assessment and remaining limits

The dependency audit and secret scan are recorded with the final validation.
Parameterized SQL and strict input schemas resisted the tested injection,
prototype, framing, body-size and mass-assignment cases. Generic server responses
did not disclose database queries, connection strings or stack traces.

**Authentication and account ownership remain absent by assignment design.** A
caller who can reach the API can fund, read or debit another account if its ID is
known. The deposit route simulates funding. This is an open deployment limitation,
not a vulnerability silently considered solved by passing input tests.

There is also no authentication-aware rate limiting or admission cap on concurrent
valid requests. Receive/body/SQL/pool deadlines bound parts of a request's lifetime,
but do not establish resistance to sustained resource exhaustion. Requests without
idempotency keys intentionally execute again when repeated.

Not covered: physical power loss or a dishonest storage controller, disk exhaustion
or filesystem corruption, backup restoration, long network partitions, multi-host
failover, image/host CVE scanning, multi-day leak testing, or production traffic
capacity. PostgreSQL crash recovery with fsync enabled is useful evidence, not a
substitute for testing those conditions.
