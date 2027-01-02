-- Experiments (Experiments PRD EX-017, 9.3, Appendix B.1). Applied after 0001_events.sql, which a live store has recorded.
--
-- Who is enrolled in each run: one row per unit once merged, written by the hourly pass and never by ingest, so that a long run on a
-- store whose window is short enrols nobody twice. Nothing else names a unit of a run, and its partition goes 30 days after the last
-- unit was counted.
--
-- A write gives the columns it knows, and every other one what loses against any real value. A minimum does not lose by itself: the
-- default of a tuple is 1970. So a row that knows nothing of `assigned` or `enrolled` holds a time of 2299-12-31 there, as
-- `installation_index` does, and 4294967295 in `counted_in`. A maximum loses at zero.
--
-- Read, one run:
--
--   SELECT installation_id, user_id, min(assigned) AS first, min(enrolled) AS entry, max(other_variant_at) AS other,
--          max(known_before) AS known, min(counted_in) AS batch
--   FROM experiment_enrolments WHERE database_key = {databaseKey:UInt32} AND run = {run:UInt32}
--   GROUP BY installation_id, user_id
--
-- A tuple compares by its first element, then the next: time, then event, which is the event ID as the 16 bytes that sort as it reads
-- (UX Analytics AN-083).

CREATE TABLE IF NOT EXISTS experiment_enrolments
(
    database_key     UInt32,
    -- `analytics_experiment_runs.id`.
    run              UInt32,
    -- Zero when the run's unit is the user ID.
    installation_id  UUID,
    -- Empty when it is the installation.
    user_id          String CODEC(ZSTD(1)),
    assigned         SimpleAggregateFunction(min, Tuple(time DateTime64(3, 'UTC'), event FixedString(16), variant String)),
    enrolled         SimpleAggregateFunction(min, Tuple(time DateTime64(3, 'UTC'), event FixedString(16), passes UInt8, day Date, platform String, app_version String, country String, fresh UInt8, session_id UUID)),
    other_variant_at SimpleAggregateFunction(max, DateTime64(3, 'UTC')),
    -- The unit carried the key before the run (EX-014).
    known_before     SimpleAggregateFunction(max, UInt8),
    -- The batch whose figures it is in; 4294967295 until then.
    counted_in       SimpleAggregateFunction(min, UInt32)
)
ENGINE = AggregatingMergeTree
PARTITION BY (database_key, run)
ORDER BY (database_key, run, installation_id, user_id);
