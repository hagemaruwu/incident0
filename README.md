# IncidentZero: Intelligent SRE Telemetry & Root-Cause Correlation Engine

Database-native SRE telemetry triage, advisory-locked alert deduplication, cascading blast-radius analysis, and HNSW vector correlation engine built on **PostgreSQL 16 + pgvector** and **Next.js 16**.  
**Author:** Aditya Raj

---

## 1. System Overview

IncidentZero is an SRE incident response platform that eliminates manual war-room coordination by unifying transactional operations and high-dimensional vector search inside **PostgreSQL 16 with pgvector 0.8.7**, avoiding distributed dual-write architectures.

```
                           ┌───────────────────────────────┐
                           │   Next.js 16 Web Interface    │
                           │  (War Room, Triage, Topology) │
                           └───────────────┬───────────────┘
                                           │ Parameterized SQL ($1..$n)
                                           ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                 PostgreSQL 16 Container                                │
│                                                                                        │
│  ┌─────────────────────────┐  ┌───────────────────────────┐  ┌──────────────────────┐  │
│  │   8 Relational Tables   │  │   Procedural PL/pgSQL     │  │  pgvector Extension  │  │
│  │  (Strict 3NF, Domain    │  │  (sp_triage_incident with │  │  (768-d HNSW Index:  │  │
│  │   CHECKs, Foreign Keys) │  │   64-bit Advisory Locks)  │  │   m=16, ef_build=64) │  │
│  └───────────┬─────────────┘  └─────────────┬─────────────┘  └──────────┬───────────┘  │
│              │                              │                           │              │
│              ▼                              ▼                           ▼              │
│  ┌─────────────────────────┐  ┌───────────────────────────┐  ┌──────────────────────┐  │
│  │  BEFORE/AFTER Triggers  │  │  Recursive CTE Graph DAG  │  │  Concurrent MV       │  │
│  │  (State Machine & CDC)  │  │  (Blast-Radius Prediction)│  │  (30-Day MTTR/SLAs)  │  │
│  └─────────────────────────┘  └───────────────────────────┘  └──────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Core Architectural Highlights

1. **Atomic Triage & Deduplication (`sp_triage_incident`)**:
   - Computes an MD5 fingerprint from the service ID and normalized error trace (stripping hex memory addresses and line numbers).
   - Acquires a 64-bit transaction-level advisory lock (`pg_advisory_xact_lock`) to serialize incoming alert storms in shared memory without locking non-existent rows.
   - Deduplicates identical active errors into `error_logs` while allocating atomic sequence values (`nextval`) for novel incidents.
   - Automatically cascades service health to `OUTAGE` (P1) or `DEGRADED` (P2).

2. **HNSW Vector Cosine Distance Search (`fn_find_correlated_root_causes`)**:
   - Indexes 768-dimensional error embeddings using Hierarchical Navigable Small World graphs (`m=16, ef_construction=64, vector_cosine_ops`).
   - Uses subquery KNN ordering (`ORDER BY embedding <=> q LIMIT k`) so PostgreSQL selects the HNSW index scan (`O(log N)`) and sorts final deduplicated matches by cosine similarity.

3. **Cascading Failure Blast-Radius (`fn_compute_blast_radius`)**:
   - Climbs the microservice dependency tree using a recursive Common Table Expression (`WITH RECURSIVE`).
   - Compounds failure propagation probabilities across hops while enforcing cycle exclusion via `WHERE NOT (ds.service_id = ANY(traversal_path))`.
   - Collapses diamond dependencies using `DISTINCT ON (service_id)` to enforce worst-case contagion dominance.

4. **Automated State Machine & CDC Audit Triggers**:
   - `trg_incident_timestamps`: BEFORE trigger auto-stamping `updated_at`, `mitigated_at`, `resolved_at`, and clearing stale resolution timestamps upon incident reopening.
   - `trg_incident_status_history`: AFTER trigger appending state transitions to the timeline and automatically restoring service status to `OPERATIONAL` when all active incidents are resolved.
   - `trg_audit_incidents` & `trg_audit_services`: Change Data Capture (CDC) triggers logging JSON old/new row diffs into `audit_logs`.

5. **Concurrent Materialized View (`mv_service_incident_summary`)**:
   - Pre-computes 30-day MTTR, P95 resolution latency, and SLA availability percentages off the hot transactional path.
   - Backed by a `UNIQUE INDEX` enabling non-blocking `REFRESH MATERIALIZED VIEW CONCURRENTLY`.

---

## 3. Database Schema (8 Tables in 3NF)

| Table | Primary Key | Description |
|---|---|---|
| `users` | `user_id SERIAL` | SRE engineers and commanders (RBAC: `COMMANDER`, `SRE_LEAD`, `OBSERVER`) |
| `services` | `service_id SERIAL` | Microservice catalog with SLAs, tiers (`TIER_0` to `TIER_3`), and status |
| `service_dependencies` | `dependency_id SERIAL` | Directed acyclic graph edges with coupling types and propagation probabilities |
| `incidents` | `incident_id SERIAL` | Incident lifecycle records (`OPEN`, `INVESTIGATING`, `MITIGATED`, `RESOLVED`, `CLOSED`) |
| `incident_status_history` | `history_id BIGSERIAL` | Append-only state transition audit trail populated by database triggers |
| `error_logs` | `log_id BIGSERIAL` | Telemetry logs holding stack traces, MD5 fingerprints, JSON metadata, and `VECTOR(768)` |
| `root_causes` | `root_cause_id SERIAL` | Post-mortem resolutions with `prevention_action_items` (JSONB) linked to incidents |
| `audit_logs` | `audit_id BIGSERIAL` | Change Data Capture (CDC) log capturing table operations, JSON diffs, and actor IDs |

---

## 4. Quickstart & Setup

### Prerequisites
- Docker & Docker Compose
- Node.js 20+ (tested on Node 22)
- npm

### 1. Launch PostgreSQL 16 + pgvector
```bash
docker compose up -d
```

### 2. Verify Database Connection
```bash
docker exec -i incidentzero_db psql -U postgres -d incidentzero -c "SELECT version();"
```

### 3. Run Automated Test Suite
```bash
npm test
# Runs 14 integration tests in test/triage.test.mjs and test/database.test.mjs
```

### 4. Start Next.js Development Server
```bash
npm run dev
```
Open **`http://localhost:3000`** in your browser.

---

## 5. Web Interface Routes

- **`/` (Live SRE War Room)**: Real-time telemetry dashboard with live KPI counters, severity filters, and inline status transition dropdowns.
- **`/incidents/new` (AI Triage Studio)**: Split-screen incident declaration with 400ms debounced vector search and 1-click verified playbook attachment.
- **`/incidents/[id]` (Incident Dossier)**: Interactive post-mortem viewer displaying error logs, stack fingerprints, and the database trigger audit timeline.
- **`/services` (Service Topology)**: Microservice catalog and recursive blast-radius cascading failure graph visualizer.
- **`/evaluation` (SQL Evaluation Lab)**: Interactive query runner executing 7 PostgreSQL workloads (Multi-JOINs, HAVING, Analytic Window functions, Correlated subqueries, HNSW vector search, Recursive CTE, and Materialized Views) with `EXPLAIN` execution plans.

---

## 6. Performance Benchmarks (PostgreSQL 16 + pgvector 0.8.7)

Measured locally against `pgvector/pgvector:pg16` using [`scripts/benchmark.mjs`](scripts/benchmark.mjs) in an isolated temporary database (`incidentzero_bench`, dropped automatically after completion):

| Benchmark | Workload & Scale | Measured Result |
|---|---|---|
| **Alert Deduplication & Triage (500)** | 500 concurrent duplicate alerts across 50 parallel PostgreSQL clients calling `sp_triage_incident` | **500 -> 1 incident** (`499` deduplicated); **1,149.6 alerts/sec** (`p50`: **30.2 ms**, `p95`: **80.7 ms**, wall: `434.9 ms`) |
| **Alert Deduplication & Triage (1,000)** | 1,000 concurrent duplicate alerts across 50 parallel PostgreSQL clients calling `sp_triage_incident` | **1,000 -> 1 incident** (`999` deduplicated); **1,465.9 alerts/sec** (`p50`: **30.8 ms**, `p95`: **53.4 ms**, wall: `682.2 ms`) |
| **Vector Search (`ef_search = 100`)** | 100,000 synthetic 768-d unit-normalized embeddings (2,000 fault clusters, HNSW `m=16, ef_construction=64`, `391 MB` index), 25 cluster queries | **3.79 ms** median vs **174.73 ms** exact seq scan (~46x faster; `2.48 ms` vs `374.95 ms` full join function); **89.6% log recall@5** (**92.0%** incident recall@5) |
| **Vector Search (`ef_search = 200`)** | Same 100,000 synthetic 768-d dataset with higher HNSW search beam (`ef_search = 200`) | **13.72 ms** median vs **174.73 ms** seq scan (`13.04 ms` vs `374.95 ms` full join function); **93.6% log recall@5** (**96.0%** incident recall@5) |
| **Blast-Radius Recursive CTE** | 500 services (`TIER_0`–`TIER_3`) and 733 dependency edges (incl. 350 diamond cross-edges and 25 cycle back-edges, max hop depth 5) | Traverses **500/500 services** in **4.04 ms median** (`7.57 ms` p95, `3.25 ms` `EXPLAIN ANALYZE` execution time) |

> **Note on the 100k embeddings:** The 100,000 vectors in `benchVector` are **synthetic** 768-dimensional unit-normalized embeddings grouped into 2,000 cluster centroids (16 active signature dimensions + background noise, `0.04` per-log jitter, `0.05` query jitter) to model real log clustering while benchmarking PostgreSQL HNSW indexing and `recall@5`.

### Reproducing the Benchmarks

```bash
# Ensure PostgreSQL 16 + pgvector is running
docker compose up -d

# Run the complete benchmark suite (creates and drops temporary incidentzero_bench DB)
npm run benchmark

# Or run individual benchmarks:
node scripts/benchmark.mjs --only=dedup
node scripts/benchmark.mjs --only=vector
node scripts/benchmark.mjs --only=blast
```

---

## 7. Automated Testing & CI

The automated suite in [`test/triage.test.mjs`](test/triage.test.mjs) and [`test/database.test.mjs`](test/database.test.mjs) runs **14 integration tests** covering:
- All 8 3NF tables, `vector` / `pg_trgm` / `uuid-ossp` extensions, HNSW & GIN indexes, and `CHECK` / `UNIQUE` / `ON DELETE RESTRICT` constraints.
- `sp_triage_incident` stack-trace normalization (`0x...` hex and `:line` stripping), `OUTAGE` cascades, and **50-client parallel advisory-lock deduplication**.
- `fn_find_correlated_root_causes` cosine similarity ordering and threshold filtering.
- `fn_compute_blast_radius` cycle exclusion and diamond-path worst-case risk selection.
- `trg_incident_timestamps`, `trg_incident_status_history` (actor tracking & service restoration), `trg_audit_incidents` CDC snapshots, and `REFRESH MATERIALIZED VIEW CONCURRENTLY`.

```bash
npm test
```

Every push and pull request to `main` runs schema migrations, seeds, TypeScript typechecking (`npx tsc --noEmit`), Next.js production build (`npm run build`), and all 14 integration tests in GitHub Actions via [`.github/workflows/ci.yml`](.github/workflows/ci.yml).
