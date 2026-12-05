import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';
import type { RunEvent, RunService } from '../core/runner.ts';
import { exportCsvZip, exportFileName, exportJson } from '../export/exporter.ts';
import { listCounties, listStates, resolveCounty } from '../geo/counties.ts';
import { hasAdapter, planSources } from '../sources/registry.ts';
import { isEntityTable, type Store } from '../store/db.ts';

const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const ACTIVE = new Set(['queued', 'running']);
const fail = (res: express.Response, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export function createApp(store: Store, service: RunService): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  // Mutations must come from this page, so another website can't start crawls in the background.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return fail(res, 403, 'BAD_ORIGIN', 'Cross-origin request refused');
    if (req.method === 'POST' && req.path === '/api/runs' && !req.is('application/json')) return fail(res, 415, 'BAD_CONTENT_TYPE', 'JSON required');
    next();
  });

  app.get('/api/states', (_req, res) => {
    res.json(listStates().map((s) => ({ ...s, hasAdapter: hasAdapter(s.code) })));
  });
  app.get('/api/states/:code/counties', (req, res) => {
    res.json(listCounties(req.params.code));
  });
  app.get('/api/sources', (req, res) => {
    try {
      const county = resolveCounty(String(req.query.state ?? ''), String(req.query.county ?? ''));
      res.json(planSources(county).map(({ def }) => ({
        id: def.id, name: def.name, publisher: def.publisher, access: def.access, dataTypes: def.dataTypes,
        terms: def.terms.status, termsNotes: def.terms.notes, unavailable: def.unavailable?.detail,
      })));
    } catch (err) {
      fail(res, 400, 'BAD_INPUT', (err as Error).message);
    }
  });

  app.post('/api/runs', (req, res) => {
    const { state, county, sources, dataTypes, allowUnreviewed } = req.body ?? {};
    if (typeof state !== 'string' || typeof county !== 'string') return fail(res, 400, 'BAD_INPUT', 'state and county are required');
    if (service.anotherProcessRunning()) return fail(res, 409, 'RUN_ACTIVE', 'A CLI crawl is running. Try again when it finishes.');
    try {
      res.status(201).json(service.start(state, county, { sources, dataTypes, allowUnreviewed: allowUnreviewed === true }));
    } catch (err) {
      fail(res, 400, 'BAD_INPUT', (err as Error).message);
    }
  });
  app.get('/api/runs', (req, res) => {
    res.json(store.listRuns({ state: str(req.query.state), status: str(req.query.status) }));
  });

  app.param('id', (req, res, next, id) => {
    if (!store.getRun(id)) return fail(res, 404, 'NOT_FOUND', 'No such run');
    next();
  });
  app.get('/api/runs/:id', (req, res) => {
    res.json({ run: store.getRun(req.params.id), sources: store.getRunSources(req.params.id) });
  });
  app.post('/api/runs/:id/cancel', (req, res) => {
    service.cancel(req.params.id);
    res.status(202).json({ ok: true });
  });
  app.delete('/api/runs/:id', (req, res) => {
    if (ACTIVE.has(store.getRun(req.params.id)!.status)) return fail(res, 409, 'RUN_ACTIVE', 'Cancel the run before deleting it');
    store.deleteRun(req.params.id);
    res.status(204).end();
  });

  app.get('/api/runs/:id/events', (req, res) => {
    const runId = req.params.id;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (e: RunEvent) => res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`);
    const lastId = Number(req.headers['last-event-id'] ?? 0);
    for (const e of service.eventsSince(runId, lastId)) send(e);
    const listener = (e: RunEvent) => {
      if (e.runId === runId) send(e);
    };
    service.on('event', listener);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      service.off('event', listener);
    });
  });

  app.get('/api/runs/:id/records', (req, res) => {
    const type = String(req.query.type ?? 'wells');
    if (!isEntityTable(type)) return fail(res, 400, 'BAD_INPUT', 'Unknown record type');
    res.json(store.queryRecords(type, req.params.id, {
      source: str(req.query.source), page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 50,
      sort: str(req.query.sort), dir: str(req.query.dir), q: str(req.query.q),
    }));
  });
  app.get('/api/runs/:id/matches', (req, res) => {
    res.json(store.getMatches(req.params.id));
  });

  app.get('/api/runs/:id/export', async (req, res) => {
    const format = String(req.query.format ?? 'json');
    const source = str(req.query.source);
    const types = str(req.query.types)?.split(',');
    if (format !== 'csv' && format !== 'json') return fail(res, 400, 'BAD_INPUT', 'format must be csv or json');
    const ext = format === 'csv' ? 'zip' : 'json';
    res.setHeader('content-type', format === 'csv' ? 'application/zip' : 'application/json');
    res.setHeader('content-disposition', `attachment; filename="${exportFileName(store, req.params.id, ext, source)}"`);
    try {
      await (format === 'csv' ? exportCsvZip : exportJson)(store, req.params.id, res, { source, types });
    } catch (err) {
      res.destroy(err as Error);
    }
  });

  app.get('/api/runs/:id/log', (req, res) => {
    res.json(store.getLog(req.params.id, { level: str(req.query.level), source: str(req.query.source), after: Number(req.query.after) || 0 }));
  });
  const artifacts: Record<string, string> = { 'log.jsonl': 'application/x-ndjson', 'summary.json': 'application/json', 'summary.md': 'text/markdown; charset=utf-8' };
  app.get('/api/runs/:id/artifact/:name', (req, res) => {
    const type = artifacts[req.params.name];
    if (!type) return fail(res, 404, 'NOT_FOUND', 'No such artifact');
    const file = path.join(config.dataDir, 'runs', req.params.id, req.params.name);
    if (!fs.existsSync(file)) return fail(res, 404, 'NOT_FOUND', 'Not written yet');
    res.type(type).send(fs.readFileSync(file));
  });

  const page = (file: string) => (_req: express.Request, res: express.Response) => res.sendFile(path.join(PUBLIC, file));
  app.get('/', page('index.html'));
  app.get('/runs', page('runs.html'));
  app.get('/runs/:runId', page('run.html'));
  app.get('/runs/:runId/log', page('log.html'));
  app.use('/static', express.static(PUBLIC));
  return app;
}

export function startServer(store: Store, service: RunService, port = config.port, host = '127.0.0.1') {
  const server = createApp(store, service).listen(port, host, () => {
    console.log(`Water Well Crawler UI: http://${host}:${port}`);
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.error(`Port ${port} is already in use. Stop the other server, or choose another port with --port.`);
    process.exit(1);
  });
  return server;
}
