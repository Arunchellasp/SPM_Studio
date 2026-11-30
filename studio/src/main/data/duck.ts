/**
 * Step 43 · N09: the analysis in DuckDB (Software implementation › 'Data worker: SQLite + DuckDB queries, export').
 * The rows of a window go into an in-memory DuckDB (parts, alarms, and the machine's states as spans); the part sums,
 * the parts per hour and the dashboard widgets are SQL. The state spans, the OEE formula and the losses come from
 * shared/production.ts — the same code the screen's tests check — so DuckDB and the browser simulator say the same.
 */
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import {
  PARTS_MAX,
  hoursOf,
  lossesOf,
  oeeOf,
  rowLabel,
  spansOf,
  widgetSql,
  type ProdData,
  type Report,
  type ShiftDef,
  type WidgetRow,
  type WidgetSpec,
  type Window
} from '../../shared/production'

let inst: DuckDBInstance | null = null
async function connect(): Promise<DuckDBConnection> {
  inst ??= await DuckDBInstance.create(':memory:')
  return inst.connect()
}

/** a fresh connection with the window's rows in temp tables */
async function load(d: ProdData, win: Window, now: number): Promise<DuckDBConnection> {
  const con = await connect()
  await con.run(
    'CREATE OR REPLACE TEMP TABLE parts(id BIGINT, ts BIGINT, flow VARCHAR, result VARCHAR, cycle_ms DOUBLE, recipe VARCHAR, operator VARCHAR, data VARCHAR)'
  )
  await con.run('CREATE OR REPLACE TEMP TABLE alarms(ts BIGINT, act VARCHAR, code VARCHAR, text VARCHAR, priority INTEGER, "by" VARCHAR)')
  await con.run('CREATE OR REPLACE TEMP TABLE spans(ts BIGINT, t1 BIGINT, state VARCHAR, minutes DOUBLE)')
  const ap = await con.createAppender('parts')
  for (const p of d.parts) {
    ap.appendBigInt(BigInt(p.id))
    ap.appendBigInt(BigInt(Math.round(p.ts)))
    ap.appendVarchar(p.flow)
    ap.appendVarchar(p.result)
    ap.appendDouble(p.cycle_ms)
    ap.appendVarchar(p.recipe)
    ap.appendVarchar(p.operator)
    ap.appendVarchar(p.data)
    ap.endRow()
  }
  ap.closeSync()
  const aa = await con.createAppender('alarms')
  for (const a of d.alarms) {
    aa.appendBigInt(BigInt(Math.round(a.ts)))
    aa.appendVarchar(a.act)
    aa.appendVarchar(a.code)
    aa.appendVarchar(a.text)
    aa.appendInteger(a.priority)
    aa.appendVarchar(a.by)
    aa.endRow()
  }
  aa.closeSync()
  const as = await con.createAppender('spans')
  for (const s of spansOf(d.states, win.from, win.to, now)) {
    as.appendBigInt(BigInt(Math.round(s.from)))
    as.appendBigInt(BigInt(Math.round(s.to)))
    as.appendVarchar(s.state)
    as.appendDouble((s.to - s.from) / 60000)
    as.endRow()
  }
  as.closeSync()
  return con
}
/** only the parameters a statement names (DuckDB refuses one it does not use) */
function bind(sql: string, all: Record<string, string | number | bigint>): Record<string, string | number | bigint> {
  return Object.fromEntries(Object.entries(all).filter(([k]) => new RegExp(`\\$${k}\\b`).test(sql)))
}
async function rows(con: DuckDBConnection, sql: string, all: Record<string, string | number | bigint>): Promise<Record<string, unknown>[]> {
  return (await con.runAndReadAll(sql, bind(sql, all))).getRowObjectsJS() as Record<string, unknown>[]
}
const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : Number(v ?? 0))
/** the local-time offset of the window (ms to add to UTC), for hour / day / shift buckets */
const offOf = (win: Window): number => -new Date(win.from).getTimezoneOffset() * 60000

export async function duckReport(
  d: ProdData,
  win: Window,
  now: number,
  idealMs: number | null,
  recipe = '',
  partsMax = PARTS_MAX
): Promise<Report> {
  const con = await load(d, win, now)
  try {
    const end = Math.min(win.to, now)
    const f = recipe ? ' AND recipe = $recipe' : ''
    const params: Record<string, string | number | bigint> = {
      from: BigInt(win.from),
      to: BigInt(end),
      off: BigInt(offOf(win)),
      ...(recipe ? { recipe } : {})
    }
    const sums = (
      await rows(
        con,
        `SELECT count(*) AS n, count(*) FILTER (WHERE result = 'OK') AS good, avg(cycle_ms) AS avg FROM parts WHERE ts >= $from AND ts < $to${f}`,
        params
      )
    )[0]!
    const hours = await rows(
      con,
      `SELECT ((ts + $off) // 3600000) * 3600000 - $off AS h, count(*) AS n, count(*) FILTER (WHERE result = 'NG') AS ng FROM parts WHERE ts >= $from AND ts < $to${f} GROUP BY h`,
      params
    )
    const latest = await rows(
      con,
      `SELECT * FROM parts WHERE ts >= $from AND ts < $to${f} ORDER BY ts DESC, id DESC LIMIT ${Math.trunc(partsMax)}`,
      params
    )
    const recipes = await rows(
      con,
      `SELECT DISTINCT recipe FROM parts WHERE ts >= $from AND ts < $to AND recipe <> '' ORDER BY recipe`,
      params
    )
    const spans = spansOf(d.states, win.from, win.to, now)
    const planned = spans.filter((s) => s.state !== 'OFF').reduce((a, s) => a + s.to - s.from, 0)
    const run = spans.filter((s) => s.state === 'EXECUTE').reduce((a, s) => a + s.to - s.from, 0)
    const oee = oeeOf(planned, run, num(sums.n), num(sums.good), idealMs)
    const counts = new Map(hours.map((h) => [num(h.h), { count: num(h.n), ng: num(h.ng) }]))
    return {
      window: win,
      recipe,
      now,
      oee,
      avgCycleMs: sums.avg === null || sums.avg === undefined ? null : num(sums.avg),
      perHour: hoursOf(win, now, counts, idealMs, spans),
      losses: lossesOf(spans, d.alarms, oee, idealMs),
      parts: latest.map((p) => ({
        id: num(p.id),
        ts: num(p.ts),
        flow: String(p.flow),
        result: p.result as 'OK' | 'NG',
        cycle_ms: num(p.cycle_ms),
        recipe: String(p.recipe),
        operator: String(p.operator),
        data: String(p.data)
      })),
      recipes: recipes.map((r) => String(r.recipe)),
      alarms: d.alarms.filter((a) => a.act === 'raise' && a.ts >= win.from && a.ts < end),
      spans
    }
  } finally {
    con.closeSync()
  }
}

export async function duckWidget(w: WidgetSpec, d: ProdData, win: Window, now: number, shifts: readonly ShiftDef[]): Promise<WidgetRow[]> {
  return (await duckWidgets([w], d, win, now, shifts))[0]!
}
/** several widgets over the same rows: loaded once */
export async function duckWidgets(
  ws: readonly WidgetSpec[],
  d: ProdData,
  win: Window,
  now: number,
  shifts: readonly ShiftDef[]
): Promise<WidgetRow[][]> {
  const sqls = ws.map((w) => widgetSql(w, shifts))
  const con = await load(d, win, now)
  try {
    const out: WidgetRow[][] = []
    for (const [i, w] of ws.entries()) {
      const rs = await rows(con, sqls[i]!, { from: BigInt(win.from), to: BigInt(Math.min(win.to, now)), off: BigInt(offOf(win)) })
      const time = w.group === 'hour' || w.group === 'day'
      out.push(
        rs
          .map((r) => {
            const key = time ? num(r.k) : String(r.k ?? '')
            return { key, label: rowLabel(w.group, key), value: num(r.v) }
          })
          .sort((a, b) =>
            typeof a.key === 'number' && typeof b.key === 'number' ? a.key - b.key : String(a.key).localeCompare(String(b.key))
          )
      )
    }
    return out
  } finally {
    con.closeSync()
  }
}
