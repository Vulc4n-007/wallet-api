# Wallet API

A small TypeScript/Fastify service backed by PostgreSQL. Accounts start at zero;
deposits add paise and transfers move paise atomically between accounts.

## Run

With Docker Engine and Docker Compose installed:

```sh
docker compose up --build
```

This starts **both PostgreSQL 17 and the API**, waits for the database health
check, and applies migrations before the API listens at `http://localhost:3000`.
Check readiness with `curl http://localhost:3000/health`.

No setup or `.env` file is required. The Compose defaults are local development
credentials, and published ports bind to localhost. To customize them, copy
`.env.example` to `.env`. PostgreSQL uses a named volume, so balances survive
`docker compose down` followed by another startup. `docker compose down --volumes`
also deletes the stored data.

## Test

Run type checking and the integration suite against the Compose PostgreSQL:

```sh
docker compose run --build --rm test
```

The command starts PostgreSQL if necessary. Tests create a unique schema and drop
only that schema afterward; they never truncate application tables. The database
user needs permission to create schemas (the supplied local user has it).

The suite covers successful and refused transfers, concurrent overspending,
opposite-direction transfers, concurrent deposits, idempotent retries and
conflicts, invalid inputs, exact large amounts, overflow, and restart persistence.
A database trigger deliberately fails the credit after the debit to verify that
the entire transfer and its idempotency reservation roll back.

The expanded QA suite also exercises hostile JSON/UUID/amount inputs, request
framing, slow request deadlines, pool/lock/statement timeouts, 1,000 operations
against a reference model, cross-instance duplicate deliveries, deferred COMMIT
failure, and real query plans on 100,000-row tables.

For destructive fault tests, install PostgreSQL 17 server tools locally and run:

```sh
npm run test:resilience
```

This suite creates its **own temporary PostgreSQL cluster** on a free localhost
port. It never stops the database named by `DATABASE_URL` or `TEST_DATABASE_URL`.
It kills its own API processes, terminates its own database backends, performs
unclean PostgreSQL shutdowns, and checks rollback, committed-data recovery and
idempotent retries. A database advisory-lock barrier pauses real requests at known
transaction phases; there are no timing sleeps or fault hooks in application code.
Common PostgreSQL binary locations are detected automatically; set `PG_BIN` to the
directory containing `initdb` and `pg_ctl` if needed. Do not run it as root, since
PostgreSQL refuses to initialize a cluster as root. CI runs these tests separately.

For an HTTP benchmark with money-conservation assertions:

```sh
docker compose run --build --rm test npm run benchmark
```

The default runs 1,000 requests for each workload. To run longer:

```sh
docker compose run --build --rm \
  -e BENCHMARK_REQUESTS=10000 -e BENCHMARK_SOAK_SECONDS=60 \
  test npm run benchmark
```

The benchmark uses a private schema and reports throughput, latency percentiles,
unique posted transfers, memory and errors. Duplicate-response throughput is not
new-transfer throughput. See [the QA report](docs/QA_REPORT.md) and
[recorded benchmark data](docs/benchmark.json) for results and coverage limits.

GitHub Actions runs the same Compose startup, waits for API health, and runs the
test command. To run directly with Node.js 22.9+ and an existing PostgreSQL:

```sh
npm ci
cp .env.example .env
# Adjust DATABASE_URL and TEST_DATABASE_URL for your PostgreSQL instance.
npm run typecheck
npm test
npm run build
npm start
```

`npm run dev` runs the source in watch mode. Both development and compiled startup
apply pending migrations.

## API

Amounts and balances are **decimal strings of integer paise**, not JSON numbers:
`"100"` means one rupee. The supported balance range is zero through
`9223372036854775807` paise (PostgreSQL's signed `BIGINT` maximum). Operation amounts
must be positive, within that limit, and have no sign, whitespace, leading zeros,
decimal point, or exponent. Unknown body fields are rejected.

| Method | Path | Body | Success |
|---|---|---|---|
| POST | `/accounts` | Empty or `{}` | 201: account ID and zero balance |
| POST | `/accounts/:id/deposits` | `{ "amountPaise": "1000" }` | 200: account ID and updated balance |
| POST | `/transfers` | `{ "fromAccountId": "…", "toAccountId": "…", "amountPaise": "250" }` | 201: transfer ID, account IDs, and amount |
| GET | `/accounts/:id/balance` | — | 200: account ID and balance |
| GET | `/health` | — | 200 when the database is reachable |

Create two accounts:

```sh
curl -sS -X POST http://localhost:3000/accounts
curl -sS -X POST http://localhost:3000/accounts
```

Each returns `{ "accountId": "<uuid>", "balancePaise": "0" }`.
Set these variables to the two returned IDs:

```sh
SOURCE='<first-account-id>'
DESTINATION='<second-account-id>'
```

Deposit 1,000 paise, transfer 250, and read the source balance:

```sh
curl -sS -X POST "http://localhost:3000/accounts/$SOURCE/deposits" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: deposit-example-1' \
  -d '{"amountPaise":"1000"}'

curl -sS -X POST http://localhost:3000/transfers \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: transfer-example-1' \
  -d "{\"fromAccountId\":\"$SOURCE\",\"toAccountId\":\"$DESTINATION\",\"amountPaise\":\"250\"}"

curl -sS "http://localhost:3000/accounts/$SOURCE/balance"
```

The final balance is `"750"`. Repeat the transfer with the same key and body:
the response contains the same transfer ID and the balance stays `"750"`.

Errors share this shape:

```json
{
  "error": {
    "code": "INSUFFICIENT_FUNDS",
    "message": "The source account has insufficient funds."
  }
}
```

Invalid input or a self-transfer returns 400. Missing accounts return 404.
Insufficient funds, destination overflow, and conflicting idempotency-key reuse
return 409. Transient database lock/connection failures return 503 where
identifiable; unexpected failures return a generic 500 without database details.

## Correctness and persistence

- PostgreSQL is the source of truth. Balances use `BIGINT`; TypeScript uses
  `bigint` for comparisons, and PostgreSQL's integer arithmetic performs updates.
- Each transfer uses a transaction on one checked-out connection. Both account
  rows are locked in UUID order before checking funds and writing either balance.
  Opposite-direction transfers follow the same locking order. Deposits lock their
  account too, preventing lost updates and concurrent overflow.
- A database `CHECK` constraint independently prevents negative balances. A
  refusal changes neither balance; any unexpected write failure rolls back both.
- Checked-out database clients handle connection error events as well as query
  failures, so a terminated backend cannot crash the API through an unhandled
  event. Broken clients are discarded. Identifiable database outages and pool
  exhaustion return 503.
- Idle/slow request reception is bounded by 15-second inactivity and receive
  deadlines (checked every second). On graceful shutdown, active responses close
  their connections after completing so keep-alive does not stall process exit.
- Deposit and transfer requests optionally accept `Idempotency-Key` (1–128 ASCII
  letters, digits, `.`, `_`, `:`, or `-`). Keys are scoped by the account being
  funded/debited and operation. Since there is no caller model in this exercise,
  they are not scoped by authenticated users.
- The unique key insertion serializes concurrent duplicates. Its payload
  fingerprint and original HTTP outcome are stored in the same transaction as
  balance changes. A matching retry replays that outcome, including a business
  refusal; different contents return 409. A replayed deposit response contains the
  original balance, which may differ from the current balance. Validation errors
  do not consume keys. Failed transactions leave no reservation behind.
- Keys persist without automatic expiry. Use a new key for a new operation and
  the original key after a timeout. Without a key, repeated requests are separate
  operations. Account creation does not support idempotency.
- Startup migrations are tracked in `schema_migrations` and protected by a
  transaction-scoped advisory lock, allowing safe repeated startup.

## Indexes

The account primary key indexes the ID used for balance lookups and row locking.
The idempotency composite primary key indexes `(account_id, operation, key)` and
enforces request uniqueness. `schema_migrations` has a primary key on migration
name. These constraints create their indexes; no duplicate indexes or unused
balance/time indexes are added.

## Structure and tradeoffs

`src/app.ts` contains routes and validation, `src/wallet.ts` contains money movement
and idempotency, `src/db.ts` manages connections/transactions/migrations, and
`src/server.ts` handles startup and shutdown. SQL lives in `migrations/` and
integration tests in `test/`. Runtime dependencies are just Fastify and `pg`.

This is the assignment-sized service: it has no authentication, ownership model,
or real payment-provider integration; the deposit endpoint simulates funding.
Transfer IDs identify responses but there is no transfer-history endpoint or
separate transaction-history table.

**One thing I would change:** add an immutable double-entry ledger alongside the
balance updates, committed in the same transaction, to support audit and
reconciliation. For this brief, balances and persisted request outcomes keep the
implementation small while demonstrating atomicity and concurrency safety.
