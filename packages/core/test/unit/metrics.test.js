// Unit-проверки метрик (US-23/T-04): сбор с заглушками БД/ФС, нормализация
// кодов, Prometheus-рендер без ПДн. Живая БД — packages/core/test/metrics.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { collectMetrics, renderPrometheus } from '../../src/services/metrics.js';

const NOW = new Date('2026-12-05T12:00:00Z');

const QUEUE_ROW = {
  pending: 2,
  failed: 1,
  sent: 3,
  dead: 1,
  due: 2,
  exhausted: 1,
  oldest_pending_at: new Date('2026-12-05T11:50:00Z'),
  next_due_at: new Date('2026-12-05T12:00:30Z'),
  max_attempts: 4,
};

const REQUESTS_QUEUE_ROW = {
  total: 6,
  duplicates: 1,
  untriaged: 4,
  oldest_untriaged_at: new Date('2026-12-05T11:00:00Z'),
};

// Заглушка пула: отвечает по узнаваемым фрагментам SQL, как живой pg.
function stubPool({ down = false, errorRows = [], heartbeat = null } = {}) {
  return {
    async query(sql) {
      if (down) throw new Error('connection refused');
      if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }] };
      if (sql.includes('oldest_pending_at')) return { rows: [QUEUE_ROW] };
      if (sql.includes('last_error AS code')) return { rows: errorRows };
      if (sql.includes('FROM audit_events')) return { rows: [{ source: 'site', events: 7 }] };
      if (sql.includes('GROUP BY status')) {
        return { rows: [{ status: 'new', count: 4 }, { status: 'confirmed', count: 2 }] };
      }
      if (sql.includes('oldest_untriaged_at')) return { rows: [REQUESTS_QUEUE_ROW] };
      if (sql.includes('worker_heartbeats')) {
        return { rows: heartbeat ? [{ worker_id: 'outbox', last_seen_at: heartbeat }] : [] };
      }
      throw new Error(`неожиданный SQL: ${sql.slice(0, 60)}`);
    },
  };
}

test('сбор: очередь, ошибки по кодам и heartbeat из БД', async () => {
  const snapshot = await collectMetrics(
    stubPool({
      errorRows: [
        { code: 'delivery', events: 2 },
        { code: 'max_access', events: 1 },
      ],
      heartbeat: new Date('2026-12-05T11:59:30Z'),
    }),
    { now: NOW },
  );
  assert.equal(snapshot.dbOk, true);
  assert.equal(snapshot.outbox.pending, 2);
  assert.equal(snapshot.outbox.failed, 1);
  assert.equal(snapshot.outbox.sent, 3);
  assert.equal(snapshot.outbox.dead, 1);
  assert.equal(snapshot.outbox.oldestPendingAgeSec, 600);
  assert.deepEqual(snapshot.outboxErrorEvents, [
    { code: 'delivery', events: 2 },
    { code: 'max_access', events: 1 },
  ]);
  assert.equal(snapshot.workerHeartbeatAgeSec, 30);
  assert.equal(snapshot.auditEventsTotal, 7);
  assert.deepEqual(snapshot.requests, {
    statusCounts: [{ status: 'new', count: 4 }, { status: 'confirmed', count: 2 }],
    total: 6,
    duplicates: 1,
    untriaged: 4,
    oldestUntriagedAgeSec: 3600,
  });
  assert.ok(snapshot.process.uptimeSec >= 0);
  assert.ok(snapshot.process.rssBytes > 0);
  const rendered = renderPrometheus(snapshot);
  assert.match(rendered, /uyut_audit_events 7/);
  assert.match(rendered, /uyut_requests_by_status\{status="new"\} 4/);
  assert.match(rendered, /uyut_requests_oldest_untriaged_age_seconds 3600/);
});

test('коды ошибок БД в процессных счётчиках сохраняются, свободный текст — unknown', () => {
  const text = renderPrometheus({
    dbOk: true,
    outbox: null,
    outboxErrorEvents: [],
    writeErrors: [
      { code: 'DB_UNAVAILABLE', errors: 2 },
      { code: 'PG_23505', errors: 1 },
      { code: 'Анна +7 908 540-38-88', errors: 1 },
    ],
    auditWriteErrors: [{ code: 'DB_UNAVAILABLE', errors: 1 }],
    workerErrors: [],
    process: null,
    disk: null,
    backup: null,
    app: null,
  });
  assert.match(text, /uyut_outbox_write_errors_total\{code="DB_UNAVAILABLE"\} 2/);
  assert.match(text, /uyut_outbox_write_errors_total\{code="PG_23505"\} 1/);
  assert.match(text, /uyut_outbox_write_errors_total\{code="unknown"\} 1/);
  assert.match(text, /uyut_audit_write_errors_total\{code="DB_UNAVAILABLE"\} 1/);
  assert.equal(text.includes('908'), false);
});

test('испорченный код в БД сводится к unknown и агрегируется', async () => {
  const snapshot = await collectMetrics(
    stubPool({
      errorRows: [
        { code: 'телефон +7 908 540-38-88', events: 1 },
        { code: 'unknown', events: 2 },
        { code: 'delivery', events: 1 },
      ],
    }),
    { now: NOW },
  );
  assert.deepEqual(snapshot.outboxErrorEvents, [
    { code: 'delivery', events: 1 },
    { code: 'unknown', events: 3 },
  ]);
  const text = renderPrometheus(snapshot);
  // Полные ПДн, а не «908»: подстрока цифр легитимно встречается в RSS.
  assert.equal(text.includes('540-38-88'), false);
  assert.equal(text.includes('Анна'), false);
});

test('БД недоступна: dbOk false, очередь null, процесс и диск живы', async () => {
  const snapshot = await collectMetrics(stubPool({ down: true }), {
    now: NOW,
    diskPath: process.cwd(),
  });
  assert.equal(snapshot.dbOk, false);
  assert.equal(snapshot.outbox, null);
  assert.equal(snapshot.requests, null);
  assert.deepEqual(snapshot.outboxErrorEvents, []);
  assert.equal(snapshot.workerHeartbeatAgeSec, null);
  assert.ok(snapshot.process.rssBytes > 0);
  assert.ok(snapshot.disk.totalBytes > 0);
  const text = renderPrometheus(snapshot);
  assert.match(text, /uyut_metrics_db_ok 0/);
  assert.equal(text.includes('uyut_outbox_pending'), false);
  assert.equal(text.includes('uyut_requests_by_status'), false);
});

test('без пула сбор не падает: dbOk false', async () => {
  const snapshot = await collectMetrics(null, { now: NOW });
  assert.equal(snapshot.dbOk, false);
  assert.equal(snapshot.outbox, null);
  assert.equal(snapshot.requests, null);
});

test('диск: ошибка statfs — секция null, сбор продолжается', async () => {
  const snapshot = await collectMetrics(stubPool(), {
    now: NOW,
    diskPath: '/nonexistent-uyut',
    statfsImpl: async () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(snapshot.dbOk, true);
  assert.equal(snapshot.disk, null);
});

test('бэкап: статус и возраст из файлов backup.sh', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uyut-metrics-test-'));
  try {
    await fs.writeFile(
      path.join(dir, 'last-status.json'),
      JSON.stringify({
        status: 'ok',
        exit_code: 0,
        finished_at: '2026-12-05T03:17:02Z',
        duration_seconds: 2,
        size_bytes: 52384,
      }),
    );
    // 03:17:00Z — за минуту до NOW (12:00Z возраст 8 ч 43 мин).
    await fs.writeFile(path.join(dir, 'last-success.epoch'), '1796440620\n');
    const snapshot = await collectMetrics(stubPool(), { now: NOW, backupDir: dir });
    assert.equal(snapshot.backup.lastRunSuccess, 1);
    assert.equal(snapshot.backup.lastDurationSeconds, 2);
    assert.equal(snapshot.backup.lastSizeBytes, 52384);
    assert.equal(snapshot.backup.lastSuccessTimestampSeconds, 1796440620);
    assert.equal(
      snapshot.backup.lastSuccessAgeSeconds,
      Math.floor(NOW.getTime() / 1000) - 1796440620,
    );
    const text = renderPrometheus(snapshot);
    assert.match(text, /uyut_backup_last_run_success 1/);
    assert.match(text, /uyut_backup_last_size_bytes 52384/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('бэкап: каталога нет или JSON битый — секция null', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uyut-metrics-test-'));
  try {
    const absent = await collectMetrics(stubPool(), { now: NOW, backupDir: dir });
    assert.equal(absent.backup, null);
    await fs.writeFile(path.join(dir, 'last-status.json'), '{битый json');
    const broken = await collectMetrics(stubPool(), { now: NOW, backupDir: dir });
    assert.equal(broken.backup, null);
    const unset = await collectMetrics(stubPool(), { now: NOW });
    assert.equal(unset.backup, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('appStats: функция читается в момент сбора', async () => {
  let calls = 0;
  const snapshot = await collectMetrics(stubPool(), {
    now: NOW,
    appStats: () => {
      calls += 1;
      return { healthRequests: 5, readyRequests: 2, lastReadyDurationMs: 4, http5xx: 1, activeRequests: 0, draining: false, maxQueueDepth: 0 };
    },
  });
  assert.equal(calls, 1);
  assert.equal(snapshot.app.http5xx, 1);
  const text = renderPrometheus(snapshot);
  assert.match(text, /uyut_http_5xx_total 1/);
  assert.match(text, /uyut_http_health_requests_total 5/);
});

test('рендер: HELP/TYPE, стабильные имена, пустые секции пропускаются', async () => {
  const snapshot = await collectMetrics(stubPool(), { now: NOW });
  const text = renderPrometheus(snapshot);
  assert.match(text, /# HELP uyut_outbox_pending /);
  assert.match(text, /# TYPE uyut_outbox_pending gauge/);
  assert.match(text, /uyut_outbox_pending 2/);
  assert.match(text, /uyut_outbox_oldest_pending_age_seconds 600/);
  assert.equal(text.includes('uyut_disk_total_bytes'), false);
  assert.equal(text.includes('uyut_backup_last_run_success'), false);
  assert.equal(text.includes('uyut_worker_heartbeat_age_seconds'), false);
  assert.equal(text.endsWith('\n'), true);
  // Ни токенов, ни строк подключения, ни ПДн в выводе.
  assert.equal(/postgres:\/\//.test(text), false);
});

test('рендер: счётчики ошибок процесса — counter с меткой code', () => {
  // В свежем процессе кумулятивные карты ошибок пусты; рендер проверяем
  // на собранном вручную снимке.
  const text = renderPrometheus({
    dbOk: true,
    outbox: null,
    outboxErrorEvents: [{ code: 'delivery', events: 3 }],
    writeErrors: [{ code: 'db_unavailable', errors: 2 }],
    workerErrors: [{ code: 'state_write', errors: 1 }],
    process: null,
    disk: null,
    backup: null,
    app: null,
  });
  assert.match(text, /# TYPE uyut_outbox_write_errors_total counter/);
  assert.match(text, /uyut_outbox_write_errors_total\{code="db_unavailable"\} 2/);
  assert.match(text, /uyut_outbox_worker_errors_total\{code="state_write"\} 1/);
  assert.match(text, /uyut_outbox_error_events\{code="delivery"\} 3/);
});

test('рендер: HELP/TYPE ровно один раз на имя при нескольких кодах', () => {
  const text = renderPrometheus({
    dbOk: true,
    outbox: null,
    outboxErrorEvents: [
      { code: 'delivery', events: 3 },
      { code: 'max_access', events: 1 },
      { code: 'unknown', events: 2 },
    ],
    writeErrors: [
      { code: 'DB_UNAVAILABLE', errors: 2 },
      { code: 'PG_23505', errors: 1 },
    ],
    auditWriteErrors: [],
    workerErrors: [],
    process: null,
    disk: null,
    backup: null,
    app: null,
  });
  const count = (needle) => text.split(needle).length - 1;
  assert.equal(count('# HELP uyut_outbox_error_events'), 1);
  assert.equal(count('# TYPE uyut_outbox_error_events gauge'), 1);
  assert.equal(count('# HELP uyut_outbox_write_errors_total'), 1);
  assert.equal(count('# TYPE uyut_outbox_write_errors_total counter'), 1);
  // HELP/TYPE идут до первого сэмпла семейства.
  assert.ok(text.indexOf('# TYPE uyut_outbox_error_events') < text.indexOf('uyut_outbox_error_events{'));
  assert.equal(count('uyut_outbox_error_events{code='), 3);
});

test('валидация аргументов', async () => {
  await assert.rejects(() => collectMetrics(stubPool(), { now: 'сегодня' }), TypeError);
  await assert.rejects(() => collectMetrics(stubPool(), { workerId: '' }), TypeError);
  await assert.rejects(() => collectMetrics(stubPool(), { diskPath: 42 }), TypeError);
});
