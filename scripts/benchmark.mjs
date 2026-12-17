import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const BASE_URL =
  process.env.DATABASE_URL || 'postgresql://postgres:password123@localhost:5432/incidentzero';
const BENCH_DB = 'incidentzero_bench';

function withDbName(connStr, dbName) {
  const url = new URL(connStr);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function percentile(sorted, p) {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

function avg(arr) {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function makeUnitVec(dim = 768, base = null, jitter = 0.04) {
  const arr = new Float32Array(dim);
  let sumSq = 0;
  if (!base) {
    const hotStart = Math.floor(Math.random() * (dim - 16));
    for (let i = 0; i < dim; i++) {
      const val =
        i >= hotStart && i < hotStart + 16
          ? (Math.random() * 2 - 1) * 1.0
          : (Math.random() * 2 - 1) * 0.05;
      arr[i] = val;
      sumSq += val * val;
    }
  } else {
    for (let i = 0; i < dim; i++) {
      const val = base[i] + (Math.random() * 2 - 1) * jitter;
      arr[i] = val;
      sumSq += val * val;
    }
  }
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < dim; i++) arr[i] /= norm;
  return arr;
}

function vecToStr(arr) {
  let s = '[';
  for (let i = 0; i < arr.length; i++) {
    if (i > 0) s += ',';
    s += arr[i].toFixed(4);
  }
  return s + ']';
}

function parseExecTime(planRows) {
  for (const r of planRows) {
    const line = r['QUERY PLAN'];
    const m = line.match(/Execution Time:\s+([\d.]+)\s+ms/);
    if (m) return Number(m[1]);
  }
  return null;
}

async function setupBenchDb() {
  const adminPool = new pg.Pool({ connectionString: withDbName(BASE_URL, 'postgres'), max: 2 });
  try {
    await adminPool.query(`DROP DATABASE IF EXISTS ${BENCH_DB} WITH (FORCE);`);
    await adminPool.query(`CREATE DATABASE ${BENCH_DB};`);
  } finally {
    await adminPool.end();
  }

  const benchPool = new pg.Pool({ connectionString: withDbName(BASE_URL, BENCH_DB), max: 2 });
  try {
    const sqlFiles = [
      'db/migrations/01_extensions_and_schema.sql',
      'db/migrations/02_indexes_hnsw_gin.sql',
      'db/migrations/03_triggers_cdc_and_history.sql',
      'db/migrations/04_sp_triage_and_vector_fn.sql',
      'db/migrations/05_materialized_views.sql',
      'db/seeds/01_seed_core_data.sql',
    ];
    for (const rel of sqlFiles) {
      const sql = readFileSync(join(ROOT, rel), 'utf8');
      await benchPool.query(sql);
    }
  } finally {
    await benchPool.end();
  }
}

async function teardownBenchDb() {
  const adminPool = new pg.Pool({ connectionString: withDbName(BASE_URL, 'postgres'), max: 2 });
  try {
    await adminPool.query(`DROP DATABASE IF EXISTS ${BENCH_DB} WITH (FORCE);`);
  } finally {
    await adminPool.end();
  }
}

async function benchDedup(benchUrl, totalAlerts, concurrency) {
  const pool = new pg.Pool({ connectionString: benchUrl, max: concurrency });
  const testVec = vecToStr(makeUnitVec(768));

  await pool.query(`DELETE FROM incidents WHERE title = 'Benchmark Alert Storm'`);
  const beforeRes = await pool.query(`SELECT count(*)::int AS c FROM incidents`);

  // Pre-warm pool connections
  const warm = await Promise.all(Array.from({ length: concurrency }, () => pool.connect()));
  warm.forEach((c) => c.release());

  const sql = `SELECT * FROM sp_triage_incident($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::vector)`;
  const latencies = [];
  const incidentIds = new Set();
  let createdCount = 0;
  let dedupCount = 0;
  let nextIdx = 0;

  const startAll = performance.now();
  async function worker() {
    const client = await pool.connect();
    try {
      while (true) {
        const idx = nextIdx++;
        if (idx >= totalAlerts) break;
        const params = [
          'Benchmark Alert Storm',
          'Concurrent thundering herd stress test',
          'P1',
          'CRITICAL',
          3,
          1,
          12000,
          'FATAL',
          'production',
          `ConnectionTimeoutException: Pool starved at worker #${idx}`,
          `at Pool.acquire (/src/db/pool.ts:45:12) [0x7fff${(idx % 9999).toString(16)}]`,
          JSON.stringify({ worker: idx }),
          testVec,
        ];
        const t0 = performance.now();
        const res = await client.query(sql, params);
        latencies.push(performance.now() - t0);
        const row = res.rows[0];
        incidentIds.add(row.incident_id);
        if (row.is_deduplicated) dedupCount++;
        else createdCount++;
      }
    } finally {
      client.release();
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const totalMs = performance.now() - startAll;

  const afterRes = await pool.query(`SELECT count(*)::int AS c FROM incidents`);
  latencies.sort((a, b) => a - b);
  await pool.end();

  return {
    totalAlerts,
    concurrency,
    newIncidentsCreated: afterRes.rows[0].c - beforeRes.rows[0].c,
    deduplicatedCount: dedupCount,
    createdFlagCount: createdCount,
    totalWallMs: Number(totalMs.toFixed(1)),
    alertsPerSec: Number((totalAlerts / (totalMs / 1000)).toFixed(1)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
  };
}

async function benchVector(benchUrl) {
  const pool = new pg.Pool({ connectionString: benchUrl, max: 4 });
  const client = await pool.connect();

  const NUM_INCIDENTS = 2000;
  const TOTAL_VECTORS = 100000;
  const BATCH_SIZE = 500;
  const NUM_QUERIES = 25;

  try {
    await client.query(`
      TRUNCATE TABLE audit_logs, root_causes, error_logs, incident_status_history, incidents RESTART IDENTITY CASCADE;
    `);
    await client.query(`DROP INDEX IF EXISTS idx_error_logs_embedding_hnsw;`);

    // 2,000 synthetic cluster centroids (16-dim hot signatures + background noise, L2-normalized)
    const clusters = Array.from({ length: NUM_INCIDENTS }, () => makeUnitVec(768));

    await client.query(`ALTER TABLE incidents DISABLE TRIGGER trg_audit_incidents;`);
    await client.query(`ALTER TABLE incidents DISABLE TRIGGER trg_incident_status_history;`);

    const incNums = [];
    const titles = [];
    const descs = [];
    const sevs = [];
    const statuses = [];
    const prios = [];
    const svcIds = [];
    const assignees = [];
    for (let i = 1; i <= NUM_INCIDENTS; i++) {
      incNums.push(`INC-BENCH-${String(i).padStart(5, '0')}`);
      titles.push(`Synthetic Cluster Incident #${i}`);
      descs.push(`Synthetic incident cluster #${i}`);
      sevs.push(i % 2 === 0 ? 'P1' : 'P2');
      statuses.push('RESOLVED');
      prios.push('HIGH');
      svcIds.push(((i - 1) % 6) + 1);
      assignees.push(((i - 1) % 6) + 1);
    }

    const incRes = await client.query(
      `INSERT INTO incidents (incident_number, title, description, severity, status, priority, service_id, assigned_to, resolved_at)
       SELECT u.*, NOW()
       FROM UNNEST($1::varchar[], $2::varchar[], $3::text[], $4::varchar[], $5::varchar[], $6::varchar[], $7::int[], $8::int[]) AS u
       RETURNING incident_id;`,
      [incNums, titles, descs, sevs, statuses, prios, svcIds, assignees]
    );
    const incIds = incRes.rows.map((r) => r.incident_id);

    await client.query(
      `INSERT INTO root_causes (incident_id, category, summary, root_cause_details, resolved_by, time_to_detect_minutes, time_to_resolve_minutes)
       SELECT id, 'NETWORK_TIMEOUT', 'Synthetic cluster root cause #' || id, 'Details', 1, 5, 25
       FROM UNNEST($1::int[]) AS id;`,
      [incIds]
    );

    await client.query(`ALTER TABLE incidents ENABLE TRIGGER trg_audit_incidents;`);
    await client.query(`ALTER TABLE incidents ENABLE TRIGGER trg_incident_status_history;`);

    for (let offset = 0; offset < TOTAL_VECTORS; offset += BATCH_SIZE) {
      const bIncIds = [];
      const bFps = [];
      const bMsgs = [];
      const bVecs = [];
      for (let j = 0; j < BATCH_SIZE; j++) {
        const globalIdx = offset + j;
        const clusterIdx = globalIdx % NUM_INCIDENTS;
        bIncIds.push(incIds[clusterIdx]);
        bFps.push(`fp_bench_${clusterIdx}`);
        bMsgs.push(`Synthetic telemetry log #${globalIdx}`);
        bVecs.push(vecToStr(makeUnitVec(768, clusters[clusterIdx], 0.04)));
      }
      await client.query(
        `INSERT INTO error_logs (incident_id, log_level, source_service, environment, fingerprint, message, embedding)
         SELECT u.id, 'ERROR', 'auth-service', 'production', u.fp, u.msg, u.vec::vector(768)
         FROM UNNEST($1::int[], $2::varchar[], $3::text[], $4::text[]) AS u(id, fp, msg, vec);`,
        [bIncIds, bFps, bMsgs, bVecs]
      );
    }

    // Build HNSW index (single-worker keeps memory inside Docker's default 64MB /dev/shm)
    const tBuild0 = performance.now();
    await client.query(`SET max_parallel_maintenance_workers = 0;`);
    await client.query(`SET maintenance_work_mem = '512MB';`);
    await client.query(`
      CREATE INDEX idx_error_logs_embedding_hnsw
      ON error_logs USING hnsw (embedding vector_cosine_ops)
      WITH (m = 16, ef_construction = 64);
    `);
    await client.query(`ANALYZE error_logs;`);
    const indexBuildSec = Number(((performance.now() - tBuild0) / 1000).toFixed(2));

    const stats = (
      await client.query(`
        SELECT count(*)::int AS total_vectors,
               pg_size_pretty(pg_relation_size('idx_error_logs_embedding_hnsw')) AS hnsw_index_size
        FROM error_logs;
      `)
    ).rows[0];

    const queries = Array.from({ length: NUM_QUERIES }, (_, q) => {
      const idx = Math.floor((q * NUM_INCIDENTS) / NUM_QUERIES);
      return vecToStr(makeUnitVec(768, clusters[idx], 0.05));
    });

    // Exact Sequential Scan ground truth
    await client.query(`SET enable_indexscan = off; SET enable_bitmapscan = off; SET enable_seqscan = on;`);
    const seqTimes = [];
    const fnSeqTimes = [];
    const exactLogSets = [];
    const exactIncSets = [];
    for (const qVec of queries) {
      const ex = await client.query(
        `EXPLAIN ANALYZE SELECT log_id FROM error_logs ORDER BY embedding <=> $1::vector(768) ASC LIMIT 5;`,
        [qVec]
      );
      seqTimes.push(parseExecTime(ex.rows));
      const r1 = await client.query(
        `SELECT log_id FROM error_logs ORDER BY embedding <=> $1::vector(768) ASC LIMIT 5;`,
        [qVec]
      );
      exactLogSets.push(new Set(r1.rows.map((x) => x.log_id)));

      const tFn = performance.now();
      const r2 = await client.query(
        `SELECT matched_incident_id FROM fn_find_correlated_root_causes($1::vector(768), 0.5, 5);`,
        [qVec]
      );
      fnSeqTimes.push(performance.now() - tFn);
      exactIncSets.push(new Set(r2.rows.map((x) => x.matched_incident_id)));
    }

    const efResults = [];
    for (const ef of [40, 100, 200]) {
      await client.query(`SET enable_seqscan = off; SET enable_indexscan = on; SET enable_bitmapscan = on; SET hnsw.ef_search = ${ef};`);
      const hnswTimes = [];
      const fnHnswTimes = [];
      let logHits = 0;
      let logTot = 0;
      let incHits = 0;
      let incTot = 0;

      for (let i = 0; i < queries.length; i++) {
        const qVec = queries[i];
        const ex = await client.query(
          `EXPLAIN ANALYZE SELECT log_id FROM error_logs ORDER BY embedding <=> $1::vector(768) ASC LIMIT 5;`,
          [qVec]
        );
        hnswTimes.push(parseExecTime(ex.rows));
        const r1 = await client.query(
          `SELECT log_id FROM error_logs ORDER BY embedding <=> $1::vector(768) ASC LIMIT 5;`,
          [qVec]
        );
        for (const row of r1.rows) if (exactLogSets[i].has(row.log_id)) logHits++;
        logTot += exactLogSets[i].size;

        const tFn = performance.now();
        const r2 = await client.query(
          `SELECT matched_incident_id FROM fn_find_correlated_root_causes($1::vector(768), 0.5, 5);`,
          [qVec]
        );
        fnHnswTimes.push(performance.now() - tFn);
        for (const row of r2.rows) if (exactIncSets[i].has(row.matched_incident_id)) incHits++;
        incTot += exactIncSets[i].size;
      }

      efResults.push({
        efSearch: ef,
        rawKnnMedianMs: Number(median(hnswTimes).toFixed(2)),
        fnAvgMs: Number(avg(fnHnswTimes).toFixed(2)),
        logRecallAt5Pct: Number(((logHits / logTot) * 100).toFixed(1)),
        incidentRecallAt5Pct: Number(((incHits / incTot) * 100).toFixed(1)),
      });
    }

    await client.query(`RESET ALL;`);
    return {
      totalVectors: stats.total_vectors,
      hnswIndexSize: stats.hnsw_index_size,
      indexBuildSec,
      queriesTested: NUM_QUERIES,
      seqScanRawMedianMs: Number(median(seqTimes).toFixed(2)),
      seqScanFnAvgMs: Number(avg(fnSeqTimes).toFixed(2)),
      efResults,
    };
  } finally {
    client.release();
    await pool.end();
  }
}

async function benchBlastRadius(benchUrl) {
  const pool = new pg.Pool({ connectionString: benchUrl, max: 2 });
  const client = await pool.connect();
  const TOTAL_SERVICES = 500;

  try {
    await client.query('BEGIN');
    await client.query(`ALTER TABLE services DISABLE TRIGGER trg_audit_services;`);
    await client.query(
      `TRUNCATE TABLE service_dependencies, root_causes, error_logs, incident_status_history, incidents, services RESTART IDENTITY CASCADE;`
    );

    const names = [];
    const tiers = [];
    const teams = [];
    for (let i = 1; i <= TOTAL_SERVICES; i++) {
      names.push(`svc-node-${String(i).padStart(4, '0')}`);
      tiers.push(i <= 6 ? 'TIER_0' : i <= 40 ? 'TIER_1' : i <= 180 ? 'TIER_2' : 'TIER_3');
      teams.push(`Platform Team ${(i % 10) + 1}`);
    }

    await client.query(
      `INSERT INTO services (service_name, description, tier, owner_team, sla_target_pct, status)
       SELECT u.name, 'Benchmark service ' || u.name, u.tier, u.team, 99.90, 'OPERATIONAL'
       FROM UNNEST($1::varchar[], $2::varchar[], $3::varchar[]) AS u(name, tier, team);`,
      [names, tiers, teams]
    );

    const ups = [];
    const downs = [];
    const types = [];
    const probs = [];
    const edgeSet = new Set();

    function addEdge(u, v, type, prob) {
      if (u === v) return;
      const key = `${u}->${v}`;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      ups.push(u);
      downs.push(v);
      types.push(type);
      probs.push(prob);
    }

    for (let i = 2; i <= TOTAL_SERVICES; i++) {
      let parent;
      if (i <= 6) parent = 1;
      else if (i <= 31) parent = 2 + ((i - 7) % 5);
      else if (i <= 156) parent = 7 + ((i - 32) % 25);
      else parent = 32 + ((i - 157) % 125);
      const coupling = i <= 31 ? 'HARD_SYNC' : i <= 156 ? 'SOFT_ASYNC' : 'FALLBACK_CACHED';
      const prob = Math.min(Number((0.55 + ((i * 17) % 40) / 100).toFixed(3)), 0.98);
      addEdge(parent, i, coupling, prob);
    }
    for (let k = 0; k < 350; k++) {
      const child = 10 + ((k * 7) % (TOTAL_SERVICES - 10));
      const altParent = Math.max(2, child - (3 + (k % 15)));
      addEdge(altParent, child, 'SOFT_ASYNC', Number((0.3 + (k % 40) / 100).toFixed(3)));
    }
    for (let k = 0; k < 25; k++) {
      addEdge(40 + k * 10, 2 + (k % 5), 'FALLBACK_CACHED', 0.15);
    }

    await client.query(
      `INSERT INTO service_dependencies (upstream_service_id, downstream_service_id, coupling_type, propagation_prob)
       SELECT u.up, u.down, u.ctype, u.prob
       FROM UNNEST($1::int[], $2::int[], $3::varchar[], $4::numeric[]) AS u(up, down, ctype, prob);`,
      [ups, downs, types, probs]
    );
    await client.query(`ALTER TABLE services ENABLE TRIGGER trg_audit_services;`);
    await client.query('COMMIT');
    await client.query('ANALYZE services; ANALYZE service_dependencies;');

    const warm = await client.query(`SELECT * FROM fn_compute_blast_radius(1);`);
    const times = [];
    for (let r = 0; r < 50; r++) {
      const t0 = performance.now();
      await client.query(`SELECT * FROM fn_compute_blast_radius(1);`);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);

    const explainRes = await client.query(`EXPLAIN ANALYZE SELECT * FROM fn_compute_blast_radius(1);`);
    return {
      totalServices: TOTAL_SERVICES,
      totalEdges: ups.length,
      traversedServices: warm.rows.length,
      p50Ms: Number(percentile(times, 50).toFixed(2)),
      p95Ms: Number(percentile(times, 95).toFixed(2)),
      explainExecMs: parseExecTime(explainRes.rows),
    };
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1] || 'all';
  const benchUrl = withDbName(BASE_URL, BENCH_DB);

  console.log(`Setting up isolated benchmark database (${BENCH_DB})...`);
  await setupBenchDb();

  try {
    const report = {};
    if (onlyArg === 'all' || onlyArg === 'dedup') {
      console.log('Running dedup + triage latency benchmarks (500 & 1,000 alerts @ 50 clients)...');
      report.dedup500 = await benchDedup(benchUrl, 500, 50);
      report.dedup1000 = await benchDedup(benchUrl, 1000, 50);
    }
    if (onlyArg === 'all' || onlyArg === 'vector') {
      console.log('Running 100k synthetic 768-d vector HNSW vs SeqScan + Recall@5 benchmark...');
      report.vector100k = await benchVector(benchUrl);
    }
    if (onlyArg === 'all' || onlyArg === 'blast') {
      console.log('Running 500-service blast-radius recursive CTE benchmark...');
      report.blast500 = await benchBlastRadius(benchUrl);
    }
    console.log('\n=== BENCHMARK RESULTS ===');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    console.log(`Cleaning up ${BENCH_DB}...`);
    await teardownBenchDb();
  }
}

await main();
