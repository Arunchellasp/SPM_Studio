/**
 * Step 43 · N09: the data worker (Software implementation › 8b 'heavy queries run in a worker thread so the screen never
 * freezes'). It reads production.db (read-only) and runs DuckDB; main only passes the questions and the answers.
 */
import { parentPort } from 'node:worker_threads'
import { duckReport, duckWidgets } from './duck'
import { readProduction } from './production-file'
import type { WorkerReq, WorkerRes } from './data-service'

parentPort?.on('message', async (q: WorkerReq) => {
  const reply = (r: WorkerRes): void => parentPort!.postMessage(r)
  try {
    const read = readProduction(q.file, q.win.from, q.win.to)
    if (!read.ok) return reply({ id: q.id, ok: false, why: read.why })
    if (q.kind === 'report')
      return reply({ id: q.id, ok: true, report: await duckReport(read.data, q.win, q.now, q.idealMs, q.recipe, q.partsMax) })
    return reply({ id: q.id, ok: true, rows: await duckWidgets(q.widgets, read.data, q.win, q.now, q.shifts) })
  } catch (err) {
    reply({ id: q.id, ok: false, why: (err as Error).message })
  }
})
