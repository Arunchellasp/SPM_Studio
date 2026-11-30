/**
 * Step 40 · the recipe side of the stand-ins of the C runtime (mock runtime, browser simulator): cmd recipe_load
 * with the checks and words of spm_rt (comm.c msg_decode + recipe_parse, machine.c OP_RECIPE_LOAD), the RECIPE tag
 * values for the state frames, evt recipe on connect and after a load, evt audit (action recipe_load).
 */
import type { CommandResult } from './ipc'
import { stampOf } from './io-sim'
import { RECIPE_ID, valueRefusal, type RecipeTag, type RecipeValue } from './recipes'

export interface ActiveRecipe {
  recipe: string
  version: number
  by: string
  at: string
}
export interface RecipeEvent {
  ev: string
  ts: number
  [key: string]: unknown
}
/** the states a recipe may load in: the program is not running (nor paused in the middle of a cycle) */
export const RECIPE_LOAD_STATES = ['STOPPED', 'IDLE', 'COMPLETE', 'ABORTED'] as const

const refuse = (err: string, msg: string): CommandResult => ({ ok: false, err, msg })

export class RecipeRuntime {
  /** tag id → value of every RECIPE tag (what the state frames carry) */
  readonly values = new Map<number, RecipeValue>()
  active: ActiveRecipe | null = null

  constructor(
    private readonly tags: () => readonly RecipeTag[],
    private readonly emit: (e: RecipeEvent) => void,
    private readonly now: () => Date = () => new Date()
  ) {
    this.reset()
  }

  /** start-up: every RECIPE tag at its tags.json default (spm_rt: then recipe_active.json, the mocks keep it in memory) */
  reset(): void {
    this.values.clear()
    this.tags().forEach((t, i) => {
      if (t.kind === 'RECIPE' && (typeof t.default === 'number' || typeof t.default === 'boolean')) this.values.set(i, t.default)
    })
  }

  recipeEvt(): RecipeEvent {
    return { ev: 'recipe', ts: Date.now(), active: this.active }
  }

  /** cmd recipe_load; null = another op (the caller answers it) */
  command(op: string, args: Record<string, unknown>, state: string): CommandResult | null {
    if (op !== 'recipe_load') return null
    const id = args.recipe
    if (typeof id !== 'string' || !RECIPE_ID.test(id)) return refuse('VALUE', 'recipe must be a name of 1 … 15 letters, digits, - _ or .')
    const ver = args.version
    if (typeof ver !== 'number' || !Number.isInteger(ver) || ver < 1) return refuse('VALUE', 'version must be a whole number from 1')
    const values = args.values
    if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length)
      return refuse('VALUE', 'values must be an object {tag: value} with at least one value')
    const bad = valueRefusal(this.tags(), values as Record<string, unknown>)
    if (bad) return refuse(bad.err, bad.msg)
    if (!(RECIPE_LOAD_STATES as readonly string[]).includes(state))
      return refuse('STATE', `a recipe loads only when the program is not running: STOPPED, IDLE, COMPLETE or ABORTED (now ${state})`)
    const ids = new Map(this.tags().map((t, i) => [t.name, i]))
    const was: Record<string, RecipeValue> = {}
    for (const [name, v] of Object.entries(values as Record<string, RecipeValue>)) {
      const i = ids.get(name)!
      const old = this.values.get(i)
      if (old !== undefined) was[name] = old
      this.values.set(i, v)
    }
    const d = this.now()
    const by = typeof args.user === 'string' && args.user ? args.user : 'unknown user'
    this.active = { recipe: id, version: ver, by, at: stampOf(d) }
    this.emit({ ...this.recipeEvt(), ts: d.getTime() })
    this.emit({
      ev: 'audit',
      ts: d.getTime(),
      time: this.active.at,
      user: by,
      action: 'recipe_load',
      tag: `${id} v${ver}`,
      kind: 'RECIPE',
      value: { ...(values as Record<string, RecipeValue>) },
      was
    })
    return { ok: true }
  }
}
