CREATE TABLE accounts (
    id UUID PRIMARY KEY,
    balance_paise BIGINT NOT NULL DEFAULT 0 CHECK (balance_paise >= 0)
);

-- The primary key is also the lookup and uniqueness index. No extra index needed.
-- Scope is the account being funded or debited, since this exercise has no users.
-- No FK: failed requests for missing accounts must also be replayable.
CREATE TABLE idempotency_keys (
    account_id UUID NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('deposit', 'transfer')),
    key VARCHAR(128) NOT NULL,
    request_hash CHAR(64) NOT NULL,
    status_code INTEGER,
    response_body JSONB,
    PRIMARY KEY (account_id, operation, key),
    CHECK ((status_code IS NULL) = (response_body IS NULL)),
    CHECK (status_code IS NULL OR status_code BETWEEN 200 AND 499)
);
