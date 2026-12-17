import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://postgres:password123@localhost:5432/incidentzero',
  max: 15,
});

const SAMPLE_VEC = `[${new Array(768).fill('0.001').join(',')}]`;

async function withRollback(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

test('schema includes all 8 3NF tables and required extensions', async () => {
  const tablesRes = await pool.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
  `);
  const tables = tablesRes.rows.map((r) => r.table_name);
  for (const name of [
    'users',
    'services',
    'service_dependencies',
    'incidents',
    'incident_status_history',
    'error_logs',
    'root_causes',
    'audit_logs',
  ]) {
    assert.ok(tables.includes(name), `Expected table ${name} to exist`);
  }

  const extRes = await pool.query(`SELECT extname FROM pg_extension`);
  const exts = extRes.rows.map((r) => r.extname);
  for (const ext of ['vector', 'pg_trgm', 'uuid-ossp']) {
    assert.ok(exts.includes(ext), `Expected extension ${ext} to be installed`);
  }
});

test('indexes include HNSW cosine index and GIN JSONB indexes', async () => {
  const idxRes = await pool.query(`
    SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
  `);
  const byName = new Map(idxRes.rows.map((r) => [r.indexname, r.indexdef]));

  assert.match(byName.get('idx_error_logs_embedding_hnsw') || '', /USING hnsw/i);
  assert.match(byName.get('idx_error_logs_metadata_gin') || '', /USING gin/i);
  assert.match(byName.get('idx_audit_logs_newvalues_gin') || '', /USING gin/i);
  assert.match(byName.get('idx_root_causes_prevention_gin') || '', /USING gin/i);
});

test('incidents.severity CHECK constraint rejects invalid severity P9', async () => {
  await withRollback(async (client) => {
    await assert.rejects(
      () =>
        client.query(`
          INSERT INTO incidents (incident_number, title, description, severity, status, priority, service_id, assigned_to)
          VALUES ('INC-TEST-BAD', 'Bad Severity', 'desc', 'P9', 'OPEN', 'HIGH', 1, 1)
        `),
      (err) => err.code === '23514'
    );
  });
});

test('service_dependencies enforces chk_no_self_loop and uq_service_edge', async () => {
  await withRollback(async (client) => {
    await client.query('SAVEPOINT sp_self');
    await assert.rejects(
      () =>
        client.query(`
          INSERT INTO service_dependencies (upstream_service_id, downstream_service_id, coupling_type, propagation_prob)
          VALUES (1, 1, 'HARD_SYNC', 0.900)
        `),
      (err) => err.code === '23514'
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_self');

    await client.query('SAVEPOINT sp_dup');
    await assert.rejects(
      () =>
        client.query(`
          INSERT INTO service_dependencies (upstream_service_id, downstream_service_id, coupling_type, propagation_prob)
          VALUES (1, 2, 'HARD_SYNC', 0.500)
        `),
      (err) => err.code === '23505'
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_dup');
  });
});

test('services ON DELETE RESTRICT prevents deleting a service referenced by incidents', async () => {
  await withRollback(async (client) => {
    await assert.rejects(
      () => client.query(`DELETE FROM services WHERE service_id = 1`),
      (err) => err.code === '23503'
    );
  });
});

test('sp_triage_incident normalizes hex memory addresses and line numbers when deduplicating', async () => {
  await withRollback(async (client) => {
    const baseParams = (trace) => [
      'Trace Normalization Outage',
      'Testing MD5 trace normalization',
      'P2',
      'HIGH',
      3,
      1,
      200,
      'ERROR',
      'production',
      'Segfault in worker thread',
      trace,
      JSON.stringify({}),
      SAMPLE_VEC,
    ];

    const r1 = await client.query(
      `SELECT * FROM sp_triage_incident($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::vector)`,
      baseParams('at Pool.acquire (/app/pool.ts:42:10) [0x7fff12ab]')
    );
    assert.equal(r1.rows[0].is_deduplicated, false);

    const r2 = await client.query(
      `SELECT * FROM sp_triage_incident($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::vector)`,
      baseParams('at Pool.acquire (/app/pool.ts:99:88) [0xdeadbeef]')
    );
    assert.equal(r2.rows[0].is_deduplicated, true);
    assert.equal(r2.rows[0].incident_id, r1.rows[0].incident_id);
  });
});

test('fn_find_correlated_root_causes filters unrelated vectors below similarity threshold', async () => {
  const orthogonalVec = new Array(768).fill('0');
  orthogonalVec[700] = '1';
  const res = await pool.query(
    `SELECT * FROM fn_find_correlated_root_causes($1::vector, 0.65, 5)`,
    [`[${orthogonalVec.join(',')}]`]
  );
  assert.equal(res.rows.length, 0);
});

test('fn_compute_blast_radius handles cycles and picks highest risk on diamond paths', async () => {
  await withRollback(async (client) => {
    // Inject a cycle back-edge (6 -> 1) and a stronger diamond edge (1 -> 3 at 0.96)
    await client.query(`
      INSERT INTO service_dependencies (upstream_service_id, downstream_service_id, coupling_type, propagation_prob)
      VALUES (6, 1, 'FALLBACK_CACHED', 0.500), (1, 3, 'HARD_SYNC', 0.960)
      ON CONFLICT (upstream_service_id, downstream_service_id)
      DO UPDATE SET propagation_prob = EXCLUDED.propagation_prob
    `);

    const res = await client.query(`SELECT * FROM fn_compute_blast_radius(1)`);
    const ids = res.rows.map((r) => r.service_id);
    assert.equal(new Set(ids).size, ids.length, 'Diamond paths must collapse to 1 row per service');

    const svc3 = res.rows.find((r) => r.service_id === 3);
    assert.ok(svc3, 'order-processor (3) must appear in blast radius');
    assert.equal(Number(svc3.cascade_risk_score), 0.96, 'Must retain worst-case direct risk score');
  });
});

test('trg_incident_timestamps manages mitigated_at and resolved_at across reopen and resolve', async () => {
  await withRollback(async (client) => {
    const ins = await client.query(`
      INSERT INTO incidents (incident_number, title, description, severity, status, priority, service_id, assigned_to)
      VALUES ('INC-TEST-TS', 'TS Test', 'desc', 'P3', 'OPEN', 'LOW', 3, 1)
      RETURNING incident_id, mitigated_at, resolved_at
    `);
    const id = ins.rows[0].incident_id;
    assert.equal(ins.rows[0].resolved_at, null);

    const resolved = await client.query(
      `UPDATE incidents SET status = 'RESOLVED' WHERE incident_id = $1 RETURNING mitigated_at, resolved_at`,
      [id]
    );
    assert.ok(resolved.rows[0].mitigated_at !== null, 'resolved must stamp mitigated_at');
    assert.ok(resolved.rows[0].resolved_at !== null, 'resolved must stamp resolved_at');

    const reopened = await client.query(
      `UPDATE incidents SET status = 'OPEN' WHERE incident_id = $1 RETURNING mitigated_at, resolved_at`,
      [id]
    );
    assert.equal(reopened.rows[0].mitigated_at, null, 'reopening must clear mitigated_at');
    assert.equal(reopened.rows[0].resolved_at, null, 'reopening must clear resolved_at');
  });
});

test('trg_incident_status_history records actor ID and restores service status on resolve', async () => {
  await withRollback(async (client) => {
    await client.query(`SELECT set_config('incidentzero.current_user_id', '2', true)`);

    const ins = await client.query(`
      INSERT INTO incidents (incident_number, title, description, severity, status, priority, service_id, assigned_to)
      VALUES ('INC-TEST-HIST', 'History Test', 'desc', 'P1', 'OPEN', 'CRITICAL', 3, 1)
      RETURNING incident_id
    `);
    const incId = ins.rows[0].incident_id;
    await client.query(`UPDATE services SET status = 'OUTAGE' WHERE service_id = 3`);

    await client.query(`UPDATE incidents SET status = 'RESOLVED' WHERE incident_id = $1`, [incId]);

    const histRes = await client.query(
      `SELECT previous_status, new_status, changed_by FROM incident_status_history WHERE incident_id = $1 ORDER BY history_id ASC`,
      [incId]
    );
    assert.equal(histRes.rows.length, 2);
    assert.equal(histRes.rows[1].previous_status, 'OPEN');
    assert.equal(histRes.rows[1].new_status, 'RESOLVED');
    assert.equal(histRes.rows[1].changed_by, 2, 'Trigger must record acting user from session setting');

    const svcRes = await client.query(`SELECT status FROM services WHERE service_id = 3`);
    assert.equal(svcRes.rows[0].status, 'OPERATIONAL', 'Resolving all active incidents must restore service status');
  });
});

test('trg_audit_incidents writes CDC JSONB snapshots on INSERT and UPDATE', async () => {
  await withRollback(async (client) => {
    await client.query(`SELECT set_config('incidentzero.current_user_id', '3', true)`);

    const ins = await client.query(`
      INSERT INTO incidents (incident_number, title, description, severity, status, priority, service_id, assigned_to)
      VALUES ('INC-TEST-CDC', 'CDC Test', 'desc', 'P2', 'OPEN', 'MEDIUM', 3, 1)
      RETURNING incident_id
    `);
    const incId = ins.rows[0].incident_id;

    await client.query(`UPDATE incidents SET severity = 'P1' WHERE incident_id = $1`, [incId]);

    const cdcRes = await client.query(
      `SELECT action, changed_by, old_values->>'severity' AS old_sev, new_values->>'severity' AS new_sev
       FROM audit_logs WHERE table_name = 'incidents' AND record_id = $1 ORDER BY audit_id ASC`,
      [incId]
    );
    assert.equal(cdcRes.rows.length, 2);
    assert.equal(cdcRes.rows[0].action, 'INSERT');
    assert.equal(cdcRes.rows[1].action, 'UPDATE');
    assert.equal(cdcRes.rows[1].changed_by, 3);
    assert.equal(cdcRes.rows[1].old_sev, 'P2');
    assert.equal(cdcRes.rows[1].new_sev, 'P1');
  });
});

test('mv_service_incident_summary supports concurrent refresh', async () => {
  await pool.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY mv_service_incident_summary`);
  const res = await pool.query(`SELECT count(*)::int AS c FROM mv_service_incident_summary`);
  assert.ok(res.rows[0].c >= 6);
});

test('sp_triage_incident collapses 50 concurrent duplicate alerts into 1 incident', async () => {
  // Use a unique ephemeral service name and clean up any prior failed run first
  await pool.query(`DELETE FROM incidents WHERE service_id IN (SELECT service_id FROM services WHERE service_name LIKE 'ci-concurrency-probe%')`);
  await pool.query(`DELETE FROM services WHERE service_name LIKE 'ci-concurrency-probe%'`);

  const probeName = `ci-concurrency-probe-${Date.now()}`;
  const svcRes = await pool.query(
    `INSERT INTO services (service_name, description, tier, owner_team, sla_target_pct, status)
     VALUES ($1, 'Ephemeral concurrency test service', 'TIER_2', 'CI', 99.90, 'OPERATIONAL')
     RETURNING service_id`,
    [probeName]
  );
  const svcId = svcRes.rows[0].service_id;
  let createdIncIds = [];

  try {
    const calls = Array.from({ length: 50 }, (_, idx) =>
      pool.query(
        `SELECT * FROM sp_triage_incident($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::vector)`,
        [
          'CI Thundering Herd Probe',
          'Concurrent duplicate alert test',
          'P1',
          'CRITICAL',
          svcId,
          1,
          100,
          'FATAL',
          'staging',
          'ConcurrentPoolExhaustedException',
          `at Worker.run (ci.ts:10:5) [0x7fff${idx.toString(16)}]`,
          JSON.stringify({ idx }),
          SAMPLE_VEC,
        ]
      )
    );

    const results = await Promise.all(calls);
    createdIncIds = [...new Set(results.map((r) => r.rows[0].incident_id))];
    const newCount = results.filter((r) => r.rows[0].is_deduplicated === false).length;
    const dupCount = results.filter((r) => r.rows[0].is_deduplicated === true).length;

    assert.equal(createdIncIds.length, 1, 'All 50 concurrent calls must resolve to exactly 1 incident_id');
    assert.equal(newCount, 1, 'Exactly 1 call must create the incident');
    assert.equal(dupCount, 49, 'Remaining 49 concurrent calls must deduplicate');

    const logCountRes = await pool.query(
      `SELECT count(*)::int AS c FROM error_logs WHERE incident_id = $1`,
      [createdIncIds[0]]
    );
    assert.equal(logCountRes.rows[0].c, 50, 'All 50 telemetry error_logs must attach to the single incident');
  } finally {
    if (createdIncIds.length > 0) {
      await pool.query(`DELETE FROM incidents WHERE incident_id = ANY($1::int[])`, [createdIncIds]);
      await pool.query(`DELETE FROM audit_logs WHERE table_name = 'incidents' AND record_id = ANY($1::bigint[])`, [createdIncIds]);
    }
    await pool.query(`DELETE FROM services WHERE service_id = $1`, [svcId]);
    await pool.query(`DELETE FROM audit_logs WHERE table_name = 'services' AND record_id = $1`, [svcId]);
  }
});

test.after(async () => {
  await pool.end();
});
