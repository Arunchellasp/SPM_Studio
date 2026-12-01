import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthCore } from '@shared/auth'
import { StudioAuditFile, UsersFileStore, argon2Hasher, runtimeAudit } from './auth-files'

describe('N10 (step 44) in main: users.json with argon2id, audit.log appended', () => {
  it('U-44.7 the first Admin and a user are stored as argon2id hashes; login checks them; the audit is JSON lines, added only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spm-auth-'))
    const users = new UsersFileStore(join(dir, 'users.json'))
    const audit = new StudioAuditFile(join(dir, 'audit.log'))
    const core = new AuthCore(argon2Hasher, users, (l) => audit.add(l))
    expect(await core.state()).toEqual({ user: null, setup: true })
    expect((await core.setup('B. Lead', 'first-admin-1')).ok).toBe(true)
    expect((await core.saveUser({ name: 'O. Operator', role: 'Operator', password: 'operator-pw-1', isNew: true })).ok).toBe(true)
    const text = readFileSync(join(dir, 'users.json'), 'utf8')
    const f = JSON.parse(text) as { schema: string; users: { name: string; hash: string }[] }
    expect(f.schema).toBe('spm.users/1')
    for (const u of f.users) expect(u.hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/) // OWASP: 19 MiB, 2 passes
    expect(text).not.toMatch(/first-admin-1|operator-pw-1/)
    if (process.platform !== 'win32') expect(statSync(join(dir, 'users.json')).mode & 0o077).toBe(0) // only the owner reads it

    const again = new AuthCore(argon2Hasher, new UsersFileStore(join(dir, 'users.json')), (l) => audit.add(l)) // a restart
    expect((await again.login('O. Operator', 'operator-pw-x')).ok).toBe(false)
    expect(await again.login('O. Operator', 'operator-pw-1')).toEqual({
      ok: true,
      state: { user: { name: 'O. Operator', role: 'Operator' }, setup: false }
    })
    expect(again.gate('write', { tag: 3, value: true })).toMatchObject({ ok: false, msg: 'O. Operator (Operator) may not write tags' })
    const lines = (await audit.lines()).map((l) => [l.user, l.action])
    expect(lines).toEqual([
      ['B. Lead', 'user_add'],
      ['B. Lead', 'login'],
      ['B. Lead', 'user_add'],
      ['O. Operator', 'login_failed'],
      ['O. Operator', 'login'],
      ['O. Operator', 'denied']
    ])
    expect(readFileSync(join(dir, 'audit.log'), 'utf8').trim().split('\n').length).toBe(6)

    writeFileSync(
      join(dir, 'bad.json'),
      JSON.stringify({ schema: 'spm.users/1', users: [{ name: 'X', role: 'Admin', hash: 'plain-text' }] })
    )
    const bad = new AuthCore(argon2Hasher, new UsersFileStore(join(dir, 'bad.json')), () => {})
    expect(await bad.state()).toMatchObject({
      setup: false,
      problem: expect.stringContaining('every user has a name, a role and an argon2 hash')
    })
    expect(await runtimeAudit(dir)).toEqual([]) // no logs/audit.log yet: nothing, not an error
  }, 20_000)
})
