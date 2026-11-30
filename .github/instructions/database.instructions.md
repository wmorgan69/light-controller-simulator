---
applyTo: "database/**/*.sql,src/**/Persistence/**/*.cs,src/**/Building/BuildingDesignStore.cs,tests/**/*Postgres*.cs,tests/**/*Database*.cs,tests/**/BuildingDesignTests.cs,tests/**/TelemetryStoreTests.cs"
---

# PostgreSQL and persistence rules

- Use PostgreSQL conventions and the repository's existing Npgsql persistence patterns. Keep schema ownership and application-role boundaries explicit.
- Use PostgreSQL `uuid` primary keys generated with UUIDv7 (`DEFAULT uuidv7()`) for application-owned row tables. Keep stable domain, protocol, and externally supplied identifiers as separate columns with their own required uniqueness constraints; use matching types for foreign keys.
- Every persistent application-owned table, including schema-version, relationship, and association tables, must have `created_at timestamptz NOT NULL DEFAULT clock_timestamp()` and `updated_at timestamptz NOT NULL DEFAULT clock_timestamp()`. Ensure every row update refreshes `updated_at` using the existing database trigger pattern, and test the columns and update behavior.
- Normalize relational facts to at least third normal form by default. Represent relationships with foreign keys and enforce required uniqueness, nullability, and domain invariants in the database. Avoid storing duplicate or derivable facts.
- Keep intentional document or snapshot payloads (for example, the building design JSONB aggregate or serialized telemetry) when they are treated as a coherent domain value. Validate them at application boundaries; do not duplicate queryable relational facts into payloads without a justified read-model or performance need. Document and test any deliberate denormalization and its consistency mechanism.
- Use versioned schema changes and preserve existing data unless a destructive reset is explicitly required and approved. Do not silently drop, recreate, or reinterpret existing tables; make compatibility and rollback behavior explicit.
- For new or updated database SQL scripts, create or update the affected schema's `database/<schema>/erd.mmd` in the same change. Keep its tables, keys, and relationships consistent with the resulting schema.
- Parameterize all data values in SQL. Name selected columns explicitly, use constraints rather than application-only checks for invariants that the database can enforce, and keep multi-table state changes in the existing explicit transaction and concurrency-control patterns.
- Shape queries to the access pattern: return only needed columns and rows, avoid N+1 queries, and bound or paginate potentially unbounded results. Preserve current transaction, isolation, revision, and locking guarantees while optimizing.
- Add indexes to support measured filters, joins, ordering, uniqueness, and foreign-key access patterns. PostgreSQL does not automatically index referencing foreign-key columns; add such indexes when the workload needs them. Avoid speculative, duplicate, or write-costly indexes.
- For non-trivial query optimization, inspect representative plans with `EXPLAIN (ANALYZE, BUFFERS)` against isolated representative data and report the evidence. `ANALYZE` executes the statement: use read-only queries or an isolated transaction with a verified rollback for mutations, never production data.
- Add focused PostgreSQL tests for schema constraints, query behavior, transaction boundaries, and meaningful performance-related behavior. Use isolated databases and the existing test helpers; never point tests at the local development database.
