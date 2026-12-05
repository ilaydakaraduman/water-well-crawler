import express from 'express';
import { stringify } from 'csv-stringify/sync';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLLECTORS } from '../collectors/registry.ts';
import { config } from '../config.ts';
import { processLog } from '../core/log.ts';
import type { RunEvent, RunService } from '../core/runner.ts';
import { NATIONWIDE_HOSTS } from '../core/hosts.ts';
import {
  ApiError, csvColumns, dayDetail, ensureQueryIndexes, fileInfo, listDays, listFiles, listMatches, listRecords, listRuns, meta, parseFilters,
  recordDetail, runDetail, type Filters,
} from '../data/query.ts';
import { exportCsvZip, exportJson, exportName } from '../export/exporter.ts';
import { listCounties, listStates } from '../geo/counties.ts';
import type { Store } from '../store/db.ts';

const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const ACTIVE = new Set(['queued', 'running', 'stopping']);

function sendError(res: express.Response, err: unknown): void {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, param: err.param } });
    return;
  }
  processLog('error', 'server.error', (err as Error).stack ?? String(err));
  res.status(500).json({ error: { code: 'INTERNAL', message: (err as Error).message } });
}

const handle = (fn: (req: express.Request, res: express.Response) => unknown) => (req: express.Request, res: express.Response) => {
  try {
    const out = fn(req, res);
    if (out instanceof Promise) out.catch((err) => sendError(res, err));
  } catch (err) {
    sendError(res, err);
  }
};

/** Paging envelope (10 §3) as JSON, or CSV rows with paging headers. */
function page(req: express.Request, res: express.Response, f: Filters, result: { items: Record<string, unknown>[]; total: number }, columns?: string[]) {
  const next = f.offset + result.items.length < result.total ? f.offset + result.items.length : null;
  const url = (offset: number | null, format?: string) => {
    if (offset === null) return null;
    const q = new URLSearchParams(req.query as Record<string, string>);
    q.set('offset', String(offset));
    if (format) q.set('format', format);
    return `${req.baseUrl}${req.path}?${q}`;
  };
  if (f.format === 'csv') {
    const cols = columns ?? Object.keys(result.items[0] ?? {});
    res.setHeader('X-Total-Count', String(result.total));
    if (next !== null) {
      res.setHeader('X-Next-Offset', String(next));
      res.setHeader('Link', `<${url(next)}>; rel="next"`);
    }
    res.type('text/csv').send(`﻿${stringify([cols, ...result.items.map((r) => cols.map((c) => {
      const v = r[c];
      return v !== null && typeof v === 'object' ? JSON.stringify(v) : v ?? '';
    }))])}`);
    return;
  }
  res.json({
    items: result.items, total: result.total, limit: f.limit, offset: f.offset, next_offset: next,
    filters: { day: f.day, from: f.from, to: f.to, state: f.state, county_geoid: f.geoid, kind: f.kind, source: f.sources, acquisition_method: f.methods, run: f.runs },
    links: { self: url(f.offset), next: url(next), csv: url(f.offset, 'csv') },
  });
}

/** The read-only Data API (10). */
function dataApi(store: Store): express.Router {
  const r = express.Router();
  r.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return sendError(res, new ApiError(405, 'METHOD_NOT_ALLOWED', 'The Data API is read-only'));
    }
    next();
  });
  const filters = (req: express.Request, extra: string[] = []) => parseFilters(req.query as Record<string, unknown>, extra, req.headers.accept ?? '');
  r.get('/meta', handle((_req, res) => res.json(meta())));
  r.get('/days', handle((req, res) => res.json({ items: listDays(store, filters(req)) })));
  r.get('/days/:day', handle((req, res) => res.json(dayDetail(store, req.params.day, filters(req)))));
  r.get('/days/:day/records', handle((req, res) => {
    const f = { ...filters(req), day: req.params.day };
    page(req, res, f, listRecords(store, f), csvColumns(f.kind));
  }));
  r.get('/records', handle((req, res) => {
    const f = filters(req);
    page(req, res, f, listRecords(store, f), csvColumns(f.kind));
  }));
  r.get('/records/:kind/:id', handle((req, res) => res.json(recordDetail(store, req.params.kind, Number(req.params.id)))));
  r.get('/runs', handle((req, res) => {
    const f = filters(req, ['status']);
    page(req, res, f, listRuns(store, f));
  }));
  r.get('/runs/:runId', handle((req, res) => res.json(runDetail(store, req.params.runId))));
  r.get('/runs/:runId/records', handle((req, res) => {
    const f = { ...filters(req), runs: [req.params.runId] };
    page(req, res, f, listRecords(store, f), csvColumns(f.kind));
  }));
  r.get('/runs/:runId/discovered', handle((req, res) => res.json({ items: runDetail(store, req.params.runId).discovered })));
  r.get('/files', handle((req, res) => {
    const f = filters(req, ['content_type', 'doc_kind', 'include_raw']);
    page(req, res, f, listFiles(store, f));
  }));
  r.get('/files/:fileId', handle((req, res) => {
    const info = fileInfo(store, req.params.fileId);
    const cites = /^\d+$/.test(req.params.fileId)
      ? store.db.prepare('SELECT id, report_id FROM driller_reports WHERE run_id=? AND document_ids_json LIKE ?').all(info.meta.run_id, `%${info.meta.sha256}%`)
      : [];
    res.json({ file_id: req.params.fileId, filename: info.filename, content_type: info.contentType, may_contain_personal_info: info.personal, meta: info.meta, cited_by: cites, content: `${req.baseUrl}/files/${req.params.fileId}/content` });
  }));
  r.get('/files/:fileId/content', handle((req, res) => {
    const info = fileInfo(store, req.params.fileId);
    if (info.personal) res.setHeader('X-May-Contain-Personal-Info', 'true');
    res.setHeader('Content-Type', info.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Stored HTML is shown as text so a saved page can't run scripts on this origin.
    if (/html/.test(info.contentType)) res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (!/pdf|image/.test(info.contentType)) res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.setHeader('Content-Disposition', `${info.inline ? 'inline' : 'attachment'}; filename="${String(info.filename).replace(/[^\w.-]+/g, '_')}"`);
    fs.createReadStream(info.abs).pipe(res);
  }));
  r.get('/matches', handle((req, res) => {
    const f = filters(req, ['scope']);
    page(req, res, f, listMatches(store, f));
  }));
  r.use((_req, res) => sendError(res, new ApiError(404, 'NOT_FOUND', 'No such Data API endpoint')));
  return r;
}

export function createApp(store: Store, service: RunService, port: number): express.Express {
  ensureQueryIndexes(store);
  const app = express();
  app.disable('x-powered-by');
  // DNS-rebinding protection: only the loopback names of this server are accepted (10 §1).
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  app.use((req, res, next) => {
    if (!hosts.has(String(req.headers.host))) return sendError(res, new ApiError(421, 'MISDIRECTED', 'This server only answers on 127.0.0.1 and localhost'));
    next();
  });
  app.use('/api/data/v1', dataApi(store));
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    if (origin && !hosts.has(new URL(origin).host)) return sendError(res, new ApiError(403, 'BAD_ORIGIN', 'Cross-origin request refused'));
    if (req.method === 'POST' && !req.is('application/json')) return sendError(res, new ApiError(415, 'BAD_CONTENT_TYPE', 'JSON body required'));
    next();
  });

  app.get('/api/states', (_req, res) => res.json(listStates()));
  app.get('/api/states/:code/counties', (req, res) => res.json(listCounties(req.params.code)));
  app.get('/api/collectors', (_req, res) => res.json({
    collectors: COLLECTORS.map((c) => ({ id: c.id, name: c.name, approach: c.approach, dataKinds: c.dataKinds, nationwide: !!c.plan })),
    nationwideHosts: NATIONWIDE_HOSTS,
    budget: config.budget,
  }));
  app.post('/api/runs', handle((req, res) => {
    const { state, county, approaches, seedUrls, budget } = req.body ?? {};
    if (typeof state !== 'string' || typeof county !== 'string') throw new ApiError(400, 'BAD_INPUT', 'state and county are required');
    if (service.anotherProcessRunning()) throw new ApiError(409, 'RUN_ACTIVE', 'A CLI crawl is running. Try again when it finishes.');
    try {
      res.status(201).json(service.start(state, county, { approaches, seedUrls, budget }));
    } catch (err) {
      throw new ApiError(400, 'BAD_INPUT', (err as Error).message);
    }
  }));
  app.get('/api/runs/:id', handle((req, res) => res.json(runDetail(store, req.params.id))));
  app.post('/api/runs/:id/stop', handle((req, res) => {
    runDetail(store, req.params.id);
    service.stop(req.params.id);
    res.status(202).json({ ok: true });
  }));
  app.post('/api/runs/:id/resume', handle((req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) throw new ApiError(404, 'NOT_FOUND', 'No such run');
    if (run.status !== 'stopped' && run.status !== 'interrupted') throw new ApiError(409, 'NOT_RESUMABLE', `Run is ${run.status}`);
    if (service.anotherProcessRunning()) throw new ApiError(409, 'RUN_ACTIVE', 'Another run is active in a CLI process');
    res.status(202).json(service.resume(req.params.id));
  }));
  app.delete('/api/runs/:id', handle((req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) throw new ApiError(404, 'NOT_FOUND', 'No such run');
    if (ACTIVE.has(run.status)) throw new ApiError(409, 'RUN_ACTIVE', 'Stop the run before deleting it');
    store.deleteRun(req.params.id);
    res.status(204).end();
  }));
  app.get('/api/runs/:id/events', (req, res) => {
    const runId = req.params.id;
    if (!store.getRun(runId)) return sendError(res, new ApiError(404, 'NOT_FOUND', 'No such run'));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (e: RunEvent) => res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    for (const e of service.eventsSince(runId, Number(req.headers['last-event-id'] ?? 0))) send(e);
    const onEvent = (e: RunEvent) => e.runId === runId && send(e);
    service.on('event', onEvent);
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(ping);
      service.off('event', onEvent);
    });
  });
  app.get('/api/runs/:id/log', handle((req, res) => {
    const q = req.query as Record<string, string>;
    res.json(store.getLog(req.params.id, { level: q.level, approach: q.approach, source: q.source, after: q.after ? Number(q.after) : undefined, limit: 2000 }));
  }));
  for (const file of ['log.jsonl', 'summary.json', 'summary.md']) {
    app.get(`/api/runs/:id/${file}`, handle((req, res) => {
      const run = store.getRun(req.params.id);
      if (!run) throw new ApiError(404, 'NOT_FOUND', 'No such run');
      const abs = path.join(store.runDir(run), file);
      if (!fs.existsSync(abs)) throw new ApiError(404, 'NOT_FOUND', `${file} not written yet`);
      res.type(file.endsWith('.md') ? 'text/markdown' : file.endsWith('.json') ? 'application/json' : 'application/x-ndjson').sendFile(abs);
    }));
  }
  const exportRoute = (label: (req: express.Request) => string, scope: (req: express.Request) => Partial<Filters>) => handle(async (req, res) => {
    const q = { ...(req.query as Record<string, unknown>) };
    const withDocuments = q.with_documents === 'true';
    delete q.with_documents;
    const fmt = q.format === 'json' ? 'json' : 'csv';
    delete q.format;
    const f = { ...parseFilters(q), ...scope(req), limit: 50_000 } as Filters;
    const name = label(req);
    if (fmt === 'json') {
      res.setHeader('Content-Disposition', `attachment; filename="${exportName(name, 'json')}"`);
      return res.json(exportJson(store, { filters: f, label: name }));
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${exportName(name, 'zip')}"`);
    await exportCsvZip(store, res, { filters: f, label: name, withDocuments });
  });
  app.get('/api/runs/:id/export', exportRoute((req) => `run-${req.params.id}`, (req) => ({ runs: [req.params.id] })));
  app.get('/api/days/:day/:state/:county/export', exportRoute((req) => `${req.params.day}-${req.params.state}-${req.params.county}`,
    (req) => parseFilters({ day: req.params.day, state: req.params.state, county: req.params.county })));

  const pageFile = (name: string) => (_req: express.Request, res: express.Response) => res.sendFile(path.join(PUBLIC, name));
  app.get('/', pageFile('index.html'));
  app.get('/runs/:id', pageFile('run.html'));
  app.get('/runs/:id/log', pageFile('log.html'));
  app.get('/history', pageFile('history.html'));
  app.get('/days/:day/:state/:county', pageFile('day.html'));
  app.get('/explore', pageFile('explore.html'));
  app.get('/api', pageFile('api.html'));
  app.use('/static', express.static(PUBLIC));
  app.use('/api', (_req, res) => sendError(res, new ApiError(404, 'NOT_FOUND', 'No such endpoint')));
  return app;
}

export function startServer(store: Store, service: RunService, port = config.port): Promise<import('node:http').Server> {
  const app = createApp(store, service, port);
  return new Promise((resolve) => {
    const server = app.listen(port, '127.0.0.1', () => {
      processLog('info', 'server.start', `Listening on http://127.0.0.1:${port}`);
      resolve(server);
    });
  });
}
