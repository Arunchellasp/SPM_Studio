/**
 * Step 43 · N09: main's side of the data worker — one worker thread, started on the first question, questions numbered.
 */
import { Worker } from 'node:worker_threads'
import type { Report, ShiftDef, WidgetRow, WidgetSpec, Window } from '../../shared/production'

export type WorkerReq =
  | { id: number; kind: 'report'; file: string; win: Window; now: number; idealMs: number | null; recipe: string; partsMax?: number }
  | { id: number; kind: 'widgets'; file: string; win: Window; now: number; widgets: WidgetSpec[]; shifts: ShiftDef[] }
export type WorkerRes =
  { id: number; ok: true; report: Report } | { id: number; ok: true; rows: WidgetRow[][] } | { id: number; ok: false; why: string }

type Ask = WorkerReq extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never

export class DataService {
  private worker: Worker | null = null
  private next = 1
  private waiting = new Map<number, { resolve: (r: WorkerRes) => void; timer: NodeJS.Timeout }>()

  constructor(
    private readonly workerFile: string,
    private readonly timeoutMs = 30_000
  ) {}

  ask(q: Ask): Promise<WorkerRes> {
    const w = this.start()
    const id = this.next++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        resolve({ id, ok: false, why: `the data worker did not answer within ${this.timeoutMs / 1000} s` })
      }, this.timeoutMs)
      this.waiting.set(id, { resolve, timer })
      w.postMessage({ ...q, id })
    })
  }

  private start(): Worker {
    if (this.worker) return this.worker
    const w = new Worker(this.workerFile)
    w.on('message', (r: WorkerRes) => {
      const p = this.waiting.get(r.id)
      if (!p) return
      clearTimeout(p.timer)
      this.waiting.delete(r.id)
      p.resolve(r)
    })
    const fail = (why: string): void => {
      for (const [id, p] of this.waiting) {
        clearTimeout(p.timer)
        p.resolve({ id, ok: false, why })
      }
      this.waiting.clear()
      this.worker = null
    }
    w.on('error', (e: Error) => fail(`the data worker failed: ${e.message}`))
    w.on('exit', (code) => code && fail(`the data worker stopped (${code})`))
    this.worker = w
    return w
  }

  async close(): Promise<void> {
    await this.worker?.terminate()
    this.worker = null
  }
}
