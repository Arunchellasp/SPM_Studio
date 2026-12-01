import { describe, expect, it } from 'vitest'
import {
  AuthCore,
  LOCK_AFTER,
  NOBODY,
  USERS_SCHEMA,
  applyUserChange,
  auditRows,
  recipeGate,
  runtimeDetail,
  type Hasher,
  type StudioAuditLine,
  type UsersFile
} from './auth'
import { ROLES, actionOfOp, may, type Role } from './roles'
import type { RecipeFile } from './recipes'

const fake: Hasher = { hash: async (p) => 'h$' + p, verify: async (h, p) => h === 'h$' + p }
const AT = '2026-12-01 06:00:00.000'
const file = (...u: [string, Role, string?][]): UsersFile => ({
  schema: USERS_SCHEMA,
  users: u.map(([name, role, pw]) => ({ name, role, hash: 'h$' + (pw ?? name.toLowerCase() + '-pass'), created: AT, by: 'B. Lead' }))
})
function rig(f: UsersFile | null = file(['B. Lead', 'Admin'], ['A. Engineer', 'Engineer'], ['O. Operator', 'Operator'])) {
  let t = Date.parse('2026-12-01T06:00:00')
  const lines: StudioAuditLine[] = []
  const store = { f, load: async () => store.f, save: async (x: UsersFile) => void (store.f = structuredClone(x)) }
  const core = new AuthCore(
    fake,
    store,
    (l) => lines.push(l),
    () => t
  )
  return { core, lines, store, tick: (ms: number) => (t += ms) }
}

describe('N10 Admin (step 44): roles per action, login, audit — the rules main and the simulator share', () => {
  it('U-44.1 the design’s matrix: Operator … Admin per action; every runtime command is an action; a Stop is never locked', () => {
    const who = (a: Parameters<typeof may>[1]): Role[] => ROLES.filter((r) => may(r, a))
    expect(who('start')).toEqual(['Operator', 'Technician', 'Engineer', 'Admin']) // design: Start / stop machine
    expect(who('stop')).toEqual(['Viewer', 'Operator', 'Technician', 'Engineer', 'Admin'])
    expect(who('ack')).toEqual(['Operator', 'Technician', 'Engineer', 'Admin'])
    expect(who('jog')).toEqual(['Technician', 'Engineer', 'Admin'])
    expect(who('teach')).toEqual(['Technician', 'Engineer', 'Admin'])
    expect(who('force')).toEqual(['Engineer', 'Admin'])
    expect(who('program:edit')).toEqual(['Engineer', 'Admin']) // Edit sequences
    expect(who('download')).toEqual(['Engineer', 'Admin']) // Online change
    expect(who('recipe:approve')).toEqual(['Admin'])
    expect(who('users:manage')).toEqual(['Admin'])
    // the roadmap's 'Operator cannot write tags': no tag write of any kind
    for (const a of ['simulate', 'force', 'tags:edit', 'program:edit', 'download'] as const) expect(may('Operator', a)).toBe(false)
    const ops = [
      'start',
      'hold',
      'stop',
      'reset',
      'ack',
      'download',
      'write',
      'force',
      'unforce',
      'unforce_all',
      'jog',
      'halt',
      'home',
      'power',
      'axis_reset',
      'move',
      'move_point',
      'teach',
      'recipe_load',
      'shelve',
      'unshelve',
      'alarm_flood',
      'trace_start',
      'trace_stop'
    ] // spm_rt's CmdOp, all of them
    expect(ops.filter((o) => !actionOfOp(o))).toEqual([])
    expect([
      actionOfOp('write'),
      actionOfOp('unforce_all'),
      actionOfOp('mode', { mode: 'Maintenance' }),
      actionOfOp('mode', { mode: 'X' }),
      actionOfOp('shutdown')
    ]).toEqual(['simulate', 'force', 'mode:Maintenance', null, null])
  })

  it('U-44.2 the gate in main: refused in words and audited; the user’s name is the session’s, not what a screen sends', async () => {
    const { core, lines } = rig()
    expect(core.gate('stop', {})).toEqual({ ok: true, args: { user: NOBODY } }) // nobody logged in: a Viewer may still stop
    expect(core.gate('start', {})).toEqual({ ok: false, err: 'DENIED', msg: 'Nobody logged in (Viewer) may not start the machine' })
    await core.login('o. operator', 'o. operator-pass')
    expect(core.current).toEqual({ name: 'O. Operator', role: 'Operator' })
    expect(core.gate('write', { tag: 3, value: true, user: 'A. Engineer' })).toEqual({
      ok: false,
      err: 'DENIED',
      msg: 'O. Operator (Operator) may not write tags'
    })
    expect(core.gate('force', { tag: 5, value: true })).toMatchObject({ ok: false, msg: 'O. Operator (Operator) may not force I/O' })
    expect(core.gate('shutdown', {})).toMatchObject({ ok: false, msg: '"shutdown" is not a command the studio sends' })
    expect(core.gate('start', { user: 'A. Engineer' })).toEqual({ ok: true, args: { user: 'O. Operator' } }) // never the name sent
    expect(core.allow('tags:edit', 'save tags.json')).toBe('O. Operator (Operator) may not change tags')
    expect(lines.filter((l) => l.action === 'denied').map((l) => l.detail)).toEqual([
      'start — Viewer may not start the machine',
      'write tag 3 — Operator may not write tags',
      'force tag 5 — Operator may not force I/O',
      'runtime command "shutdown" — not a command the studio sends',
      'save tags.json — Operator may not change tags'
    ])
    core.commandDone('mode', { mode: 'Manual' }, true)
    core.commandDone('shelve', { code: 'W0310', minutes: 60 }, true)
    core.commandDone('shelve', { code: 'W0310', minutes: 60 }, false) // refused by spm_rt: not audited here
    expect(lines.slice(-2).map((l) => [l.user, l.action, l.detail])).toEqual([
      ['O. Operator', 'mode', 'Manual'],
      ['O. Operator', 'shelve', 'W0310 for 60 min']
    ])
  })

  it('U-44.3 login: the first start makes the first Admin (no default password); wrong passwords lock a name; logout', async () => {
    const empty = rig(null)
    expect(await empty.core.state()).toEqual({ user: null, setup: true })
    expect(await empty.core.login('admin', 'admin')).toEqual({ ok: false, why: 'Wrong name or password' }) // nothing built in
    expect(await empty.core.setup('Ab', 'short')).toEqual({ ok: false, why: 'A password has at least 8 characters' })
    expect(await empty.core.setup('Ab', 'ab')).toEqual({ ok: false, why: 'A password has at least 8 characters' })
    const s = await empty.core.setup(' B. Lead ', 'first-admin-1')
    expect(s).toEqual({ ok: true, state: { user: { name: 'B. Lead', role: 'Admin' }, setup: false } })
    expect(empty.store.f!.users[0]).toMatchObject({ name: 'B. Lead', role: 'Admin', hash: 'h$first-admin-1' })
    expect(await empty.core.setup('X. Y', 'another-one')).toEqual({ ok: false, why: 'There are users already — log in' })

    const { core, lines, tick } = rig()
    for (let i = 1; i < LOCK_AFTER; i++)
      expect(await core.login('A. Engineer', 'Wr0ngPw!')).toEqual({ ok: false, why: 'Wrong name or password' })
    expect(await core.login('A. Engineer', 'Wr0ngPw!')).toEqual({
      ok: false,
      why: 'Too many wrong passwords for “A. Engineer”: try again in 60 s'
    })
    tick(30_000)
    expect(await core.login('A. Engineer', 'a. engineer-pass')).toEqual({
      ok: false,
      why: 'Too many wrong passwords for “A. Engineer”: try again in 30 s'
    })
    tick(30_000)
    expect((await core.login('A. Engineer', 'a. engineer-pass')).ok).toBe(true)
    expect(await core.login('Nobody Here', 'whatever-1')).toEqual({ ok: false, why: 'Wrong name or password' }) // same words: a name is not revealed
    expect(lines.map((l) => l.action)).toEqual([
      'login_failed',
      'login_failed',
      'login_failed',
      'login_failed',
      'locked',
      'login',
      'login_failed'
    ])
    expect(lines.some((l) => /Wr0ngPw!|engineer-pass/.test(JSON.stringify(l)))).toBe(false) // a password is never written down
    expect(await core.logout()).toEqual({ user: null, setup: false })
    expect(lines.at(-1)).toMatchObject({ user: 'A. Engineer', action: 'logout' })

    const bad = new AuthCore(
      fake,
      { load: async () => Promise.reject(new Error('users.json is spm.other/1 (this studio reads spm.users/1)')), save: async () => {} },
      () => {}
    )
    expect(await bad.state()).toEqual({ user: null, setup: false, problem: 'users.json is spm.other/1 (this studio reads spm.users/1)' }) // never a silent 'first start'
  })

  it('U-44.4 users (Admin only): add, role, password, disable — the last Admin stays, nobody changes their own role', async () => {
    const f = file(['B. Lead', 'Admin'], ['A. Engineer', 'Engineer'])
    const lead = { name: 'B. Lead', role: 'Admin' as const }
    expect(
      applyUserChange(f, { name: 'C. New', role: 'Operator', isNew: true }, { name: 'A. Engineer', role: 'Engineer' }, 'h$x', AT)
    ).toEqual({
      ok: false,
      why: 'A. Engineer (Engineer) may not manage users'
    })
    const add = applyUserChange(f, { name: ' C. New ', role: 'Operator', isNew: true, password: 'c-new-pass' }, lead, 'h$c-new-pass', AT)
    expect(add.ok && add.file.users.at(-1)).toEqual({ name: 'C. New', role: 'Operator', hash: 'h$c-new-pass', created: AT, by: 'B. Lead' })
    expect(add.ok && add.audit).toEqual([{ action: 'user_add', detail: 'C. New as Operator' }])
    expect(applyUserChange(f, { name: 'a. engineer', role: 'Operator', isNew: true }, lead, 'h$x', AT)).toEqual({
      ok: false,
      why: 'There is a user “a. engineer” already'
    })
    expect(applyUserChange(f, { name: '!x', role: 'Operator', isNew: true }, lead, 'h$x', AT)).toEqual({
      ok: false,
      why: 'A name has letters, digits, space, dot, - and _'
    })
    expect(applyUserChange(f, { name: 'B. Lead', role: 'Engineer' }, lead, null, AT)).toEqual({
      ok: false,
      why: 'You cannot change your own role — another Admin does'
    })
    expect(applyUserChange(f, { name: 'B. Lead', disabled: true }, lead, null, AT)).toEqual({
      ok: false,
      why: 'You cannot disable yourself'
    })
    const two = file(['B. Lead', 'Admin'], ['Z. Admin', 'Admin'])
    const z = { name: 'Z. Admin', role: 'Admin' as const }
    const down = applyUserChange(two, { name: 'B. Lead', role: 'Engineer' }, z, null, AT)
    expect(down.ok && down.audit).toEqual([{ action: 'user_role', detail: 'B. Lead: Admin → Engineer' }])
    expect(
      applyUserChange(down.ok ? down.file : two, { name: 'Z. Admin', disabled: true }, { name: 'X', role: 'Admin' }, null, AT)
    ).toEqual({
      ok: false,
      why: 'At least one Admin must stay — otherwise nobody can manage users'
    })
    const pw = applyUserChange(f, { name: 'A. Engineer', password: 'new-secret-9' }, lead, 'h$new-secret-9', AT)
    expect(pw.ok && pw.audit).toEqual([{ action: 'user_password', detail: 'A. Engineer: new password set by B. Lead' }])

    const { core, store, lines } = rig()
    await core.login('B. Lead', 'b. lead-pass')
    expect(await core.saveUser({ name: 'T. Tech', role: 'Technician', password: 'short', isNew: true })).toEqual({
      ok: false,
      why: 'A password has at least 8 characters'
    })
    const r = await core.saveUser({ name: 'T. Tech', role: 'Technician', password: 'tech-pass-1', isNew: true })
    expect(r.ok && r.users.map((u) => [u.name, u.role])).toContainEqual(['T. Tech', 'Technician'])
    expect(r.ok && Object.keys(r.users[0]!)).not.toContain('hash') // the screen never sees a hash
    expect(store.f!.users.find((u) => u.name === 'T. Tech')!.hash).toBe('h$tech-pass-1')
    expect(lines.at(-1)).toMatchObject({ user: 'B. Lead', action: 'user_add', detail: 'T. Tech as Technician' })
    expect(await core.changePassword('wrong', 'new-pass-123')).toEqual({ ok: false, why: 'The old password is wrong' })
    expect((await core.changePassword('b. lead-pass', 'new-pass-123')).ok).toBe(true)
    await core.logout()
    expect((await core.login('B. Lead', 'new-pass-123')).ok).toBe(true)
  })

  it('U-44.5 a recipe release needs the approver’s signature (an Admin, not the author), once; a change needs recipe:edit', async () => {
    const v1 = {
      version: 1,
      status: 'released' as const,
      values: { RP_SealTime: 1200 },
      note: 'first',
      by: 'A. Engineer',
      at: AT,
      approved_by: 'B. Lead',
      approved_at: AT
    }
    const v2 = { version: 2, status: 'pending' as const, values: { RP_SealTime: 1600 }, note: 'longer', by: 'A. Engineer', at: AT }
    const old: RecipeFile = { schema: 'spm.recipe/1', id: 'A-12', title: 'Trim', versions: [v1, v2] }
    const released: RecipeFile = { ...old, versions: [v1, { ...v2, status: 'released', approved_by: 'B. Lead', approved_at: AT }] }
    const eng = { name: 'A. Engineer', role: 'Engineer' as const }
    expect(recipeGate(old, released, eng, () => null)).toEqual({
      ok: false,
      why: 'A-12 v2: the approval needs B. Lead’s signature (name + password)'
    })
    expect(recipeGate(old, released, eng, () => ({ name: 'B. Lead', role: 'Admin' }))).toEqual({
      ok: true,
      audit: [{ action: 'recipe_approve', detail: 'A-12 v2 signed by B. Lead (Admin)' }]
    })
    const own = { ...released, versions: [v1, { ...v2, status: 'released' as const, approved_by: 'A. Engineer' }] }
    expect(recipeGate(old, own, eng, () => ({ name: 'A. Engineer', role: 'Admin' }))).toEqual({
      ok: false,
      why: 'Four eyes: A. Engineer wrote v2 and may not approve it'
    })
    const rejected = { ...old, versions: [v1, { ...v2, status: 'draft' as const, rejected: { by: 'A. Engineer', at: AT, why: 'no' } }] }
    expect(recipeGate(old, rejected, eng, () => null)).toEqual({ ok: false, why: 'A. Engineer (Engineer) may not reject recipes' })
    const edited = { ...old, versions: [v1, { ...v2, status: 'draft' as const, values: { RP_SealTime: 1700 } }] }
    expect(recipeGate(old, edited, { name: 'O. Operator', role: 'Operator' }, () => null)).toEqual({
      ok: false,
      why: 'O. Operator (Operator) may not change recipes'
    })
    expect(recipeGate(old, edited, { name: 'T. Tech', role: 'Technician' }, () => null)).toMatchObject({ ok: true })

    const { core } = rig()
    await core.login('A. Engineer', 'a. engineer-pass')
    expect(await core.sign('A. Engineer', 'a. engineer-pass', 'recipe:approve')).toEqual({
      ok: false,
      why: 'A. Engineer (Engineer) may not approve recipes'
    })
    expect(await core.sign('B. Lead', 'wrong', 'recipe:approve')).toEqual({ ok: false, why: 'Wrong name or password' })
    expect(await core.sign('B. Lead', 'b. lead-pass', 'recipe:approve')).toEqual({ ok: true, user: { name: 'B. Lead', role: 'Admin' } })
    expect(core.current).toEqual(eng) // a signature does not change who is logged in
    expect(core.takeSignature('b. lead')).toEqual({ name: 'B. Lead', role: 'Admin' })
    expect(core.takeSignature('B. Lead')).toBeNull() // once
  })

  it('U-44.6 the audit view: the studio’s lines and spm_rt’s, newest first, by user and text; spm_rt’s lines in words', () => {
    const studio: StudioAuditLine[] = [
      {
        time: '2026-12-01 06:10:00.000',
        user: 'O. Operator',
        action: 'denied',
        detail: 'write tag 3 — Operator may not write tags',
        source: 'studio'
      },
      { time: '2026-12-01 06:00:00.000', user: 'O. Operator', action: 'login', detail: 'Operator', source: 'studio' }
    ]
    const rt = [
      {
        time: '2026-12-01 06:05:00.123',
        user: 'A. Engineer',
        action: 'force',
        tag: 'DO_S1_ClampValve',
        kind: 'DO',
        value: true,
        was: false
      },
      {
        time: '2026-12-01 06:06:00.000',
        user: 'A. Engineer',
        action: 'teach',
        tag: 'P_S1_Pick',
        kind: 'POINT',
        value: { AX_X: 150.25 },
        was: { AX_X: 120 }
      },
      {
        time: '2026-12-01 06:07:00.000',
        user: 'A. Engineer',
        action: 'recipe_load',
        tag: 'A-12 v2',
        kind: 'RECIPE',
        value: { RP_SealTime: 1600 },
        was: { RP_SealTime: 1200 }
      },
      { broken: true }
    ]
    const all = auditRows(studio, rt)
    expect(all.map((r) => [r.time.slice(11, 19), r.user, r.action, r.detail, r.source])).toEqual([
      ['06:10:00', 'O. Operator', 'denied', 'write tag 3 — Operator may not write tags', 'studio'],
      ['06:07:00', 'A. Engineer', 'recipe_load', 'A-12 v2: RP_SealTime 1600', 'runtime'],
      ['06:06:00', 'A. Engineer', 'teach', 'P_S1_Pick: AX_X 150.25 (was AX_X 120)', 'runtime'],
      ['06:05:00', 'A. Engineer', 'force', 'DO_S1_ClampValve := TRUE (was FALSE)', 'runtime'],
      ['06:00:00', 'O. Operator', 'login', 'Operator', 'studio']
    ])
    expect(auditRows(studio, rt, { user: 'o. operator' }).length).toBe(2)
    expect(auditRows(studio, rt, { text: 'clamp' }).map((r) => r.action)).toEqual(['force'])
    expect(auditRows(studio, rt, { limit: 1 }).length).toBe(1)
    expect(runtimeDetail({ action: 'unforce', tag: 'DO_X', value: false, why: 'leaving Maintenance' })).toBe(
      'DO_X released, back to FALSE (leaving Maintenance)'
    )
  })
})
