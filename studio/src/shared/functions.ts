/**
 * Step 45 · functions from C plugins (Software implementation › 6a / 6b): what the studio knows about them.
 *
 * functions/functions.json (made by `spm_rt --functions functions`, which loads the plugins with the runtime's own
 * loader and version check) lists every function with its signature. The palette offers them, the property panel
 * draws one field per argument, the compiler checks every Call against the signature — with the same words as spm_rt
 * (runtime/src/data/prog.c), which checks it again at download.
 *
 * Signature: "AI:temp, RECIPE|REG|K:seal_ms, DO:heater" — per argument the kinds it takes (tag kinds, K = a number).
 */
import type { Tag } from './ipc'

export const FUNCTIONS_SCHEMA = 'spm.functions/1'
/** spm_api.h's SPM_API_VERSION this studio was built with */
export const SPM_API_VERSION = 1
export const ARGS_MAX = 8

export interface FunctionDef {
  name: string
  sig: string
  doc: string
  /** the plugin file it comes from (seal.dll / seal.so) */
  file: string
}
export interface FunctionsFile {
  schema: typeof FUNCTIONS_SCHEMA
  api: number
  functions: FunctionDef[]
}

/** what an argument takes: tag kinds, and 'K' = a number */
export type ArgKind = 'DI' | 'DO' | 'AI' | 'AO' | 'AXIS' | 'POINT' | 'REG' | 'TIMER' | 'COUNTER' | 'ALARM' | 'RECIPE' | 'K'
const KINDS: ArgKind[] = ['DI', 'DO', 'AI', 'AO', 'AXIS', 'POINT', 'REG', 'TIMER', 'COUNTER', 'ALARM', 'RECIPE', 'K']
export interface ArgDef {
  name: string
  accept: ArgKind[]
}
/** an argument in program.json: a tag name or a number */
export type ArgValue = string | number

/** the signature → its arguments, or why it cannot be read (spm_rt refuses such a plugin at load) */
export function parseSig(sig: string): { ok: true; args: ArgDef[] } | { ok: false; error: string } {
  const text = sig.trim()
  if (!text) return { ok: true, args: [] }
  const args: ArgDef[] = []
  for (const part of text.split(',')) {
    const n = args.length + 1
    if (n > ARGS_MAX) return { ok: false, error: `more than ${ARGS_MAX} arguments` }
    const m = /^\s*([A-Z|]+):([^\s,]+)\s*$/.exec(part)
    if (!m) return { ok: false, error: `argument ${n}: KINDS:name expected (e.g. "AI:temp")` }
    const accept = m[1]!.split('|')
    const bad = accept.find((k) => !KINDS.includes(k as ArgKind))
    if (bad !== undefined)
      return { ok: false, error: `argument ${n}: "${bad}" is not DI, DO, AI, AO, REG, RECIPE, COUNTER, TIMER, ALARM, POINT, AXIS or K` }
    args.push({ name: m[2]!, accept: KINDS.filter((k) => accept.includes(k)) })
  }
  return { ok: true, args }
}

/** "REG, RECIPE or a number" — the same words as spm_rt */
export function acceptText(accept: ArgKind[]): string {
  const w = accept.map((k) => (k === 'K' ? 'a number' : k))
  return w.length <= 1 ? (w[0] ?? '') : `${w.slice(0, -1).join(', ')} or ${w.at(-1)}`
}

/** functions.json as read from disk → the file, or why it is not used */
export function readFunctionsFile(o: unknown): { ok: true; file: FunctionsFile } | { ok: false; error: string } {
  const f = o as Partial<FunctionsFile> | null
  if (!f || f.schema !== FUNCTIONS_SCHEMA) return { ok: false, error: `schema must be "${FUNCTIONS_SCHEMA}"` }
  if (f.api !== SPM_API_VERSION)
    return { ok: false, error: `the plugins were built for spm_api ${String(f.api)}, this studio has ${SPM_API_VERSION} — rebuild them` }
  if (!Array.isArray(f.functions)) return { ok: false, error: '"functions" must be a list' }
  for (const d of f.functions) {
    if (typeof d?.name !== 'string' || typeof d.sig !== 'string') return { ok: false, error: 'every function has a name and a sig' }
    const s = parseSig(d.sig)
    if (!s.ok) return { ok: false, error: `${d.name}: ${s.error}` }
  }
  return { ok: true, file: f as FunctionsFile }
}

/** may this tag be an argument of this kind list? */
export const tagFits = (t: Tag, a: ArgDef): boolean => a.accept.includes(t.kind as ArgKind)

/** one argument as written in program.json → the step table token (T:<id> / K:<n>), or why not */
export function argToken(
  v: ArgValue | undefined,
  a: ArgDef,
  fn: string,
  ids: Map<string, number>,
  tags: Tag[]
): { ok: true; token: string } | { ok: false; error: string } {
  if (v === undefined || v === '') return { ok: false, error: `${fn} argument ${a.name} is not set` }
  const num = typeof v === 'number' ? v : /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : null
  if (num !== null) {
    if (!a.accept.includes('K')) return { ok: false, error: `${fn} argument ${a.name} takes ${acceptText(a.accept)}, not a number` }
    return { ok: true, token: `K:${num}` }
  }
  const id = ids.get(String(v))
  if (id === undefined) return { ok: false, error: `${fn} argument ${a.name}: no tag ${String(v)} in tags.json` }
  const t = tags[id]!
  if (!tagFits(t, a)) return { ok: false, error: `${fn} argument ${a.name}: ${t.name} is a ${t.kind} — it takes ${acceptText(a.accept)}` }
  return { ok: true, token: `T:${id}` }
}

/** the one-line summary of a Call node: CALL SealCycle(AI_Sealer_Temp, RP_SealTime, DO_S2_HeaterOn, 180) */
export function callSummary(func: string, args: ArgValue[], def?: FunctionDef): string {
  if (!func) return 'CALL function?'
  const sig = def ? parseSig(def.sig) : null
  const names = sig?.ok ? sig.args.map((a) => a.name) : []
  const n = Math.max(args.length, names.length)
  const shown = Array.from({ length: n }, (_, i) => {
    const v = args[i]
    return v === undefined || v === '' ? `${names[i] ?? 'arg'}?` : String(v)
  })
  return `CALL ${func}(${shown.join(', ')})`
}
