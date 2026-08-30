-- 003_expense_splitting
--
-- Shared-expense ledger: one `expenses` row per payer settling a total amount,
-- split across `expense_participants`. Follows the same rules as `transactions`
-- (migrations 001-002): money is BIGINT minor units with an explicit currency
-- drawn from the `currencies` table, identifiers are application-generated
-- UUIDs, and "deletion" is a tombstone rather than a DELETE.
--
-- Participant rows store the share actually assigned at creation time, not a
-- formula: the equal split runs once, in the application, and the result is
-- data to be read back, not re-derived.

BEGIN;

CREATE TABLE IF NOT EXISTS expenses (
    id              UUID        NOT NULL PRIMARY KEY,
    payer_id        UUID        NOT NULL,
    amount_minor    BIGINT      NOT NULL,
    currency        TEXT        NOT NULL,
    description     TEXT,
    idempotency_key TEXT        NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,
    deleted_at      TIMESTAMPTZ,
    deleted_by      UUID,

    CONSTRAINT expenses_amount_minor_positive
        CHECK (amount_minor > 0),
    -- Matches MAX_AMOUNT_MINOR (Number.MAX_SAFE_INTEGER) in src/domain/expense.ts.
    CONSTRAINT expenses_amount_minor_representable
        CHECK (amount_minor <= 9007199254740991),
    CONSTRAINT expenses_currency_supported
        FOREIGN KEY (currency) REFERENCES currencies (code),
    CONSTRAINT expenses_description_length
        CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 500),
    CONSTRAINT expenses_idempotency_key_length
        CHECK (char_length(idempotency_key) BETWEEN 8 AND 255),
    -- A tombstone records both when and by whom, or neither.
    CONSTRAINT expenses_tombstone_is_complete
        CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
);

-- Backs the ON CONFLICT clause in insertWithParticipantsIfAbsent: one result per
-- key, per payer.
CREATE UNIQUE INDEX IF NOT EXISTS expenses_payer_id_idempotency_key_key
    ON expenses (payer_id, idempotency_key);

CREATE TABLE IF NOT EXISTS expense_participants (
    expense_id  UUID   NOT NULL REFERENCES expenses (id),
    user_id     UUID   NOT NULL,
    share_minor BIGINT NOT NULL,

    PRIMARY KEY (expense_id, user_id),
    CONSTRAINT expense_participants_share_minor_positive
        CHECK (share_minor > 0)
);

CREATE OR REPLACE FUNCTION expenses_enforce_append_only()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'expenses is append-only: DELETE is not permitted (id=%)', OLD.id
            USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW.id              IS DISTINCT FROM OLD.id
    OR NEW.payer_id        IS DISTINCT FROM OLD.payer_id
    OR NEW.amount_minor    IS DISTINCT FROM OLD.amount_minor
    OR NEW.currency        IS DISTINCT FROM OLD.currency
    OR NEW.description     IS DISTINCT FROM OLD.description
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.created_at      IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION
            'expenses is append-only: only deleted_at/deleted_by may change (id=%)', OLD.id
            USING ERRCODE = 'restrict_violation';
    END IF;

    -- A tombstone is final; re-stamping it would overwrite who deleted the row.
    IF OLD.deleted_at IS NOT NULL THEN
        RAISE EXCEPTION
            'expenses row is already tombstoned and cannot be modified (id=%)', OLD.id
            USING ERRCODE = 'restrict_violation';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS expenses_append_only ON expenses;
CREATE TRIGGER expenses_append_only
    BEFORE UPDATE OR DELETE ON expenses
    FOR EACH ROW EXECUTE FUNCTION expenses_enforce_append_only();

-- Participant shares are fixed at creation and never revisited on their own —
-- they live and die with their parent expense, which has its own tombstone.
CREATE OR REPLACE FUNCTION expense_participants_enforce_immutable()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION
        'expense_participants is immutable: % is not permitted (expense_id=%)', TG_OP, OLD.expense_id
        USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS expense_participants_immutable ON expense_participants;
CREATE TRIGGER expense_participants_immutable
    BEFORE UPDATE OR DELETE ON expense_participants
    FOR EACH ROW EXECUTE FUNCTION expense_participants_enforce_immutable();

COMMIT;
