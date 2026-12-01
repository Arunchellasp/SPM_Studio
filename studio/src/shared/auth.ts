/**
 * Step 44 · N10 Admin: login, roles per action, the audit trail (Improved design › N10; Software implementation › auth/).
 *
 * One set of rules, two homes: main runs it with argon2id and files (main/auth/), the browser simulator with a
 * stand-in hasher in memory — so both refuse in the same words. Main is where it counts: every runtime command and
 * every save goes through here, and the user's name in a command is the logged-in user's — never what a screen sends.
 *
 * Users file (users.json, next to the studio's audit.log, not in a project): name, role, argon2id hash. No default
 * passwords: the first start asks for the first Admin. Five wrong passwords lock a name for 60 s.
 */
import { actionOfOp, isRole, may, type Action, type Role } from './roles'
import { stampOf } from './io-sim'
import type { RecipeFile } from './recipes'

export const USERS_SCHEMA = 'spm.users/1'
export const LOCK_AFTER = 5
export const LOCK_MS = 60_000
/** a signature (name + password in the Approve dialog) is good for this long, once */
export const SIGN_MS = 120_000
export const NOBODY = '(not logged in)'

export interface UserRecord {
  name: string
  role: Role
  /** argon2id, PHC string ($argon2id$v=19$m=19456,t=2,p=1$…) — never the password */
  hash: string
  disabled?: boolean
  created: string
  by: string
  changed?: string
}
export interface UsersFile {
  schema: typeof USERS_SCHEMA
  users: UserRecord[]
}
export interface SessionUser {
  name: string
  role: Role
}
export interface AuthState {
  user: SessionUser | null
  /** no users yet: the first start asks for the first Admin */
  setup: boolean
  /** users.json cannot be read: nobody can log in until it is fixed (never a silent 'first start') */
  problem?: string
}
export type UserRow = Omit<UserRecord, 'hash'>
export interface UserChange {
  name: string
  role?: Role
  password?: string
  disabled?: boolean
  isNew?: boolean
}
export type AuthResult = { ok: true; state: AuthState } | { ok: false; why: string }
export type SignResult = { ok: true; user: SessionUser } | { ok: false; why: string }

/** one line of the audit trail as the studio writes it (spm_rt writes its own: force, simulate, teach, recipe_load) */
export interface StudioAuditLine {
  time: string
  user: string
  action: string
  detail?: string
  source: 'studio'
}
/** a row of the N10 audit view: the studio's lines and spm_rt's, merged (design: Time · User · Action · Detail) */
export interface AuditRow {
  time: string
  user: string
  action: string
  detail: string
  source: 'studio' | 'runtime'
}
export interface AuditQuery {
  user?: string
  text?: string
  limit?: number
}

export interface Hasher {
  hash(password: string): Promise<string>
  verify(hash: string, password: string): Promise<boolean>
}
export interface UserStore {
  load(): Promise<UsersFile | null>
  save(f: UsersFile): Promise<void>
}

/** the action in words, for 'X (Operator) may not …' */
export const VERB: Record<Action, string> = {
  start: 'start the machine',
  hold: 'hold the machine',
  stop: 'stop the machine',
  reset: 'reset the machine',
  ack: 'acknowledge alarms',
  download: 'download programs',
  force: 'force I/O',
  simulate: 'write tags',
  jog: 'move axes',
  teach: 'teach points',
  'recipe:edit': 'change recipes',
  'recipe:approve': 'approve recipes',
  'recipe:load': 'load recipes',
  'alarm:shelve': 'shelve alarms',
  'alarm:flood': 'run the alarm flood test',
  trace: 'record a trace',
  'data:export': 'export reports',
  'dashboard:edit': 'change dashboards',
  'tags:edit': 'change tags',
  'program:edit': 'change the program',
  'users:manage': 'manage users',
  'mode:Auto': 'switch to Auto',
  'mode:Manual': 'switch to Manual',
  'mode:Maintenance': 'switch to Maintenance'
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** why a name cannot be a user's name (null = fine) */
export function nameProblem(name: string): string | null {
  const n = name.trim()
  if (n.length < 2 || n.length > 32) return 'A name has 2 … 32 characters'
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(n)) return 'A name has letters, digits, space, dot, - and _'
  return null
}
/** why a password is not good enough (null = fine) */
export function passwordProblem(password: string, name: string): string | null {
  if (password.length < 8) return 'A password has at least 8 characters'
  if (password.length > 128) return 'A password has at most 128 characters'
  if (same(password, name)) return 'The password may not be the name'
  return null
}

/** the rules for the users file (pure: the caller saves); actor = the Admin who changes it */
export function applyUserChange(
  f: UsersFile,
  c: UserChange,
  actor: SessionUser,
  hash: string | null,
  at: string
): { ok: true; file: UsersFile; audit: { action: string; detail: string }[] } | { ok: false; why: string } {
  if (!may(actor.role, 'users:manage')) return { ok: false, why: `${actor.name} (${actor.role}) may not manage users` }
  if (c.role !== undefined && !isRole(c.role)) return { ok: false, why: `no role "${String(c.role)}"` }
  if (c.password !== undefined) {
    const p = passwordProblem(c.password, c.name)
    if (p) return { ok: false, why: p }
  }
  const users = f.users.map((u) => ({ ...u }))
  const audit: { action: string; detail: string }[] = []
  if (c.isNew) {
    const p = nameProblem(c.name)
    if (p) return { ok: false, why: p }
    if (users.some((u) => same(u.name, c.name))) return { ok: false, why: `There is a user “${c.name.trim()}” already` }
    if (!c.role) return { ok: false, why: 'Choose a role' }
    if (!hash) return { ok: false, why: 'A new user needs a password' }
    users.push({ name: c.name.trim(), role: c.role, hash, created: at, by: actor.name })
    audit.push({ action: 'user_add', detail: `${c.name.trim()} as ${c.role}` })
    return { ok: true, file: { ...f, users }, audit }
  }
  const u = users.find((x) => same(x.name, c.name))
  if (!u) return { ok: false, why: `no user “${c.name}”` }
  const self = same(u.name, actor.name)
  if (c.role !== undefined && c.role !== u.role) {
    if (self) return { ok: false, why: 'You cannot change your own role — another Admin does' }
    audit.push({ action: 'user_role', detail: `${u.name}: ${u.role} → ${c.role}` })
    u.role = c.role
  }
  if (c.disabled !== undefined && !!c.disabled !== !!u.disabled) {
    if (self) return { ok: false, why: 'You cannot disable yourself' }
    audit.push({ action: c.disabled ? 'user_disable' : 'user_enable', detail: u.name })
    u.disabled = !!c.disabled
  }
  if (hash) {
    u.hash = hash
    audit.push({ action: 'user_password', detail: `${u.name}: new password set by ${actor.name}` })
  }
  if (!users.some((x) => x.role === 'Admin' && !x.disabled))
    return { ok: false, why: 'At least one Admin must stay — otherwise nobody can manage users' }
  if (!audit.length) return { ok: false, why: 'Nothing changed' }
  u.changed = at
  return { ok: true, file: { ...f, users }, audit }
}

/**
 * Who may save this recipe file (main, before it writes recipes/<id>.json): a change needs 'recipe:edit'; a release
 * (waiting → released) needs the approver's signature, taken just before; a rejection needs 'recipe:approve'.
 */
export function recipeGate(
  old: RecipeFile | null,
  next: RecipeFile,
  user: SessionUser | null,
  take: (approver: string) => SessionUser | null
): { ok: true; audit: { action: string; detail: string }[] } | { ok: false; why: string } {
  const role = user?.role ?? 'Viewer'
  const who = user ? `${user.name} (${role})` : `Nobody logged in (${role})`
  const audit: { action: string; detail: string }[] = []
  let edit = false
  const before = new Map((old?.versions ?? []).map((v) => [v.version, v]))
  for (const v of next.versions) {
    const o = before.get(v.version)
    before.delete(v.version)
    if (o?.status === 'pending' && v.status === 'released') {
      const s = take(v.approved_by ?? '')
      if (!s)
        return {
          ok: false,
          why: `${next.id} v${v.version}: the approval needs ${v.approved_by ?? 'the approver'}’s signature (name + password)`
        }
      if (same(s.name, v.by)) return { ok: false, why: `Four eyes: ${v.by} wrote v${v.version} and may not approve it` }
      audit.push({ action: 'recipe_approve', detail: `${next.id} v${v.version} signed by ${s.name} (${s.role})` })
    } else if (o?.status === 'pending' && v.status === 'draft' && v.rejected) {
      if (!may(role, 'recipe:approve')) return { ok: false, why: `${who} may not reject recipes` }
      audit.push({ action: 'recipe_reject', detail: `${next.id} v${v.version}: ${v.rejected.why}` })
    } else if (!o || JSON.stringify(o) !== JSON.stringify(v)) edit = true
  }
  if (before.size) edit = true // a version removed
  if (edit) {
    if (!may(role, 'recipe:edit')) return { ok: false, why: `${who} may not change recipes` }
    audit.push({ action: 'save_recipe', detail: `${next.id} (${next.versions.length} versions)` })
  }
  return { ok: true, audit }
}

/** the detail column for one of spm_rt's audit lines (force, unforce, simulate, teach, recipe_load) */
export function runtimeDetail(l: Record<string, unknown>): string {
  const v = (x: unknown): string =>
    typeof x === 'boolean'
      ? x
        ? 'TRUE'
        : 'FALSE'
      : x && typeof x === 'object'
        ? Object.entries(x as Record<string, unknown>)
            .map(([k, y]) => `${k} ${v(y)}`)
            .join(', ')
        : String(x)
  const tag = String(l.tag ?? '')
  const why = typeof l.why === 'string' && l.why ? ` (${l.why})` : ''
  if (l.action === 'recipe_load') return `${tag}: ${v(l.value)}`
  if (l.action === 'teach') return `${tag}: ${v(l.value)} (was ${v(l.was)})`
  if (l.action === 'unforce') return `${tag} released, back to ${v(l.value)}${why}`
  return `${tag} := ${v(l.value)} (was ${v(l.was)})${why}`
}

/** the N10 view's rows: both logs, newest first, filtered */
export function auditRows(studio: readonly StudioAuditLine[], runtime: readonly Record<string, unknown>[], q: AuditQuery = {}): AuditRow[] {
  const rows: AuditRow[] = [
    ...studio.map((l) => ({ time: l.time, user: l.user, action: l.action, detail: l.detail ?? '', source: 'studio' as const })),
    ...runtime
      .filter((l) => typeof l.time === 'string' && typeof l.action === 'string')
      .map((l) => ({
        time: l.time as string,
        user: String(l.user ?? ''),
        action: l.action as string,
        detail: runtimeDetail(l),
        source: 'runtime' as const
      }))
  ]
  const t = q.text?.trim().toLowerCase()
  return rows
    .filter((r) => !q.user || same(r.user, q.user))
    .filter((r) => !t || `${r.action} ${r.detail}`.toLowerCase().includes(t))
    .sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0))
    .slice(0, q.limit ?? 1000)
}

/** JSON lines → objects (a broken line is skipped, not fatal: the log is appended by two programs) */
export function parseLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const o = JSON.parse(line) as unknown
      if (o && typeof o === 'object') out.push(o as Record<string, unknown>)
    } catch {
      /* a half-written last line */
    }
  }
  return out
}

/** the session, the lockout and the checks — main and the browser simulator each hold one */
export class AuthCore {
  private user: SessionUser | null = null
  private file: UsersFile | null = null
  private loaded = false
  private fails = new Map<string, { n: number; until: number }>()
  private signs: { user: SessionUser; at: number }[] = []
  private dummy: Promise<string> | null = null

  constructor(
    private readonly hasher: Hasher,
    private readonly store: UserStore,
    private readonly audit: (l: StudioAuditLine) => void,
    private readonly now: () => number = Date.now,
    /** the browser simulator starts logged in (its demo user); main never does */
    initial: SessionUser | null = null
  ) {
    this.user = initial
  }

  private stamp(): string {
    return stampOf(new Date(this.now()))
  }
  private log(user: string, action: string, detail?: string): void {
    this.audit({ time: this.stamp(), user, action, ...(detail ? { detail } : {}), source: 'studio' })
  }
  private problem: string | undefined
  private async users(): Promise<UsersFile | null> {
    if (!this.loaded) {
      try {
        this.file = await this.store.load()
      } catch (err) {
        this.problem = (err as Error).message
      }
      this.loaded = true
    }
    return this.file
  }
  get current(): SessionUser | null {
    return this.user
  }
  get role(): Role {
    return this.user?.role ?? 'Viewer'
  }
  /** the name a command carries (spm_rt writes it into its audit lines) */
  get who(): string {
    return this.user?.name ?? NOBODY
  }

  async state(): Promise<AuthState> {
    const f = await this.users()
    if (this.problem) return { user: null, setup: false, problem: this.problem }
    return { user: this.user, setup: !f || f.users.length === 0 }
  }

  /** the first start: no users yet → the first Admin (and logged in) */
  async setup(name: string, password: string): Promise<AuthResult> {
    if (!(await this.state()).setup) return { ok: false, why: 'There are users already — log in' }
    const p = nameProblem(name) ?? passwordProblem(password, name)
    if (p) return { ok: false, why: p }
    const at = this.stamp()
    const file: UsersFile = {
      schema: USERS_SCHEMA,
      users: [{ name: name.trim(), role: 'Admin', hash: await this.hasher.hash(password), created: at, by: name.trim() }]
    }
    await this.store.save(file)
    this.file = file
    this.user = { name: name.trim(), role: 'Admin' }
    this.log(this.user.name, 'user_add', `${this.user.name} as Admin (the first user)`)
    this.log(this.user.name, 'login', 'Admin')
    return { ok: true, state: await this.state() }
  }

  /** name + password → the user (or why not); counts wrong passwords per name */
  private async check(name: string, password: string): Promise<SessionUser | string> {
    const key = name.trim().toLowerCase()
    const f = this.fails.get(key)
    const now = this.now()
    if (f && f.until > now) return `Too many wrong passwords for “${name.trim()}”: try again in ${Math.ceil((f.until - now) / 1000)} s`
    const u = (await this.users())?.users.find((x) => same(x.name, name))
    this.dummy ??= this.hasher.hash('no such user — the same work as a real check')
    const ok = await this.hasher.verify(u ? u.hash : await this.dummy, password)
    if (ok && u && !u.disabled) {
      this.fails.delete(key)
      return { name: u.name, role: u.role }
    }
    const n = (f && f.until <= now && f.n >= LOCK_AFTER ? 0 : (f?.n ?? 0)) + 1
    this.fails.set(key, { n, until: n >= LOCK_AFTER ? now + LOCK_MS : 0 })
    this.log(
      name.trim() || '?',
      n >= LOCK_AFTER ? 'locked' : 'login_failed',
      u?.disabled && ok ? 'user disabled' : `wrong password ${n} of ${LOCK_AFTER}`
    )
    return n >= LOCK_AFTER ? `Too many wrong passwords for “${name.trim()}”: try again in ${LOCK_MS / 1000} s` : 'Wrong name or password'
  }

  async login(name: string, password: string): Promise<AuthResult> {
    const r = await this.check(name, password)
    if (typeof r === 'string') return { ok: false, why: r }
    if (this.user) this.log(this.user.name, 'logout', `${r.name} logged in`)
    this.user = r
    this.log(r.name, 'login', r.role)
    return { ok: true, state: await this.state() }
  }

  async logout(): Promise<AuthState> {
    if (this.user) this.log(this.user.name, 'logout')
    this.user = null
    this.signs = []
    return this.state()
  }

  /** a signature for one action (the Approve dialog): another person's name + password, once, for SIGN_MS */
  async sign(name: string, password: string, action: Action): Promise<SignResult> {
    const r = await this.check(name, password)
    if (typeof r === 'string') return { ok: false, why: r }
    if (!may(r.role, action)) {
      this.log(r.name, 'denied', `signature for "${VERB[action]}" — ${r.role} may not`)
      return { ok: false, why: `${r.name} (${r.role}) may not ${VERB[action]}` }
    }
    this.signs = [...this.signs.filter((s) => this.now() - s.at < SIGN_MS), { user: r, at: this.now() }]
    return { ok: true, user: r }
  }
  /** the signature of `name`, used up (null = none, or too old) */
  takeSignature(name: string): SessionUser | null {
    const i = this.signs.findIndex((s) => same(s.user.name, name) && this.now() - s.at < SIGN_MS)
    if (i < 0) return null
    const [s] = this.signs.splice(i, 1)
    return s!.user
  }

  async changePassword(old: string, password: string): Promise<AuthResult> {
    if (!this.user) return { ok: false, why: 'Log in first' }
    const r = await this.check(this.user.name, old)
    if (typeof r === 'string') return { ok: false, why: r === 'Wrong name or password' ? 'The old password is wrong' : r }
    const p = passwordProblem(password, this.user.name)
    if (p) return { ok: false, why: p }
    const f = (await this.users())!
    const at = this.stamp()
    const hash = await this.hasher.hash(password)
    const file = { ...f, users: f.users.map((u) => (same(u.name, r.name) ? { ...u, hash, changed: at } : u)) }
    await this.store.save(file)
    this.file = file
    this.log(r.name, 'user_password', `${r.name} changed own password`)
    return { ok: true, state: await this.state() }
  }

  /** the users without their hashes (N10, Admin only) */
  async list(): Promise<{ ok: true; users: UserRow[] } | { ok: false; why: string }> {
    const d = this.allow('users:manage')
    if (d) return { ok: false, why: d }
    return { ok: true, users: ((await this.users())?.users ?? []).map(({ hash: _hash, ...u }) => u) }
  }

  async saveUser(c: UserChange): Promise<{ ok: true; users: UserRow[] } | { ok: false; why: string }> {
    const d = this.allow('users:manage', `user ${c.name}`)
    if (d) return { ok: false, why: d }
    const f = (await this.users()) ?? { schema: USERS_SCHEMA, users: [] }
    if (c.password !== undefined) {
      const p = passwordProblem(c.password, c.name)
      if (p) return { ok: false, why: p }
    }
    const hash = c.password !== undefined ? await this.hasher.hash(c.password) : null
    const r = applyUserChange(f, c, this.user!, hash, this.stamp())
    if (!r.ok) return r
    await this.store.save(r.file)
    this.file = r.file
    for (const a of r.audit) this.log(this.user!.name, a.action, a.detail)
    return this.list() as Promise<{ ok: true; users: UserRow[] }>
  }

  /** null = allowed; else the refusal — written to the audit trail ('denied') */
  allow(action: Action, what?: string): string | null {
    if (may(this.role, action)) return null
    const who = this.user ? `${this.user.name} (${this.role})` : `Nobody logged in (${this.role})`
    this.log(this.who, 'denied', `${what ?? VERB[action]} — ${this.role} may not ${VERB[action]}`)
    return `${who} may not ${VERB[action]}`
  }

  /** a runtime command: allowed for this role? the user's name put in (whatever the screen sent) */
  gate(
    op: string,
    args: Record<string, unknown> = {}
  ): { ok: true; args: Record<string, unknown> } | { ok: false; err: 'DENIED'; msg: string } {
    const action = actionOfOp(op, args)
    if (!action) {
      this.log(this.who, 'denied', `runtime command "${op}" — not a command the studio sends`)
      return { ok: false, err: 'DENIED', msg: `"${op}" is not a command the studio sends` }
    }
    const d = this.allow(action, `${op}${typeof args.tag === 'number' || typeof args.tag === 'string' ? ` tag ${String(args.tag)}` : ''}`)
    if (d) return { ok: false, err: 'DENIED', msg: d }
    return { ok: true, args: { ...args, user: this.who } }
  }

  /** after a command went through: the ones spm_rt does not audit itself, but that change the machine */
  commandDone(op: string, args: Record<string, unknown>, ok: boolean): void {
    if (!ok) return
    if (op === 'mode') this.log(this.who, 'mode', String(args.mode))
    if (op === 'shelve') this.log(this.who, 'shelve', `${String(args.code)} for ${String(args.minutes)} min`)
    if (op === 'unshelve') this.log(this.who, 'unshelve', String(args.code))
    if (op === 'alarm_flood') this.log(this.who, 'alarm_flood', `${String(args.count)} alarms`)
  }

  /** a line from main itself (download, saves, exports) */
  note(action: string, detail?: string): void {
    this.log(this.who, action, detail)
  }
}
