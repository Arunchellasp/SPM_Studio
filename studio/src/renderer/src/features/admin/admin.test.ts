import { describe, expect, it } from 'vitest'
import { actionText, auditTime, auditUsers, matrixRows, userRowView } from './admin'

describe('N10 Admin screen (step 44): what it shows and allows', () => {
  it('U-44.8 the roles table is the design’s (✓ per role and action); users: an Admin manages others, not their own role; the audit view', () => {
    const t = Object.fromEntries(
      matrixRows().map((r) => [
        r.label,
        Object.entries(r.cells)
          .filter(([, v]) => v)
          .map(([k]) => k)
      ])
    )
    expect(t['Start / stop machine']).toEqual(['Operator', 'Technician', 'Engineer', 'Admin'])
    expect(t['Jog axes']).toEqual(['Technician', 'Engineer', 'Admin'])
    expect(t['Force I/O']).toEqual(['Engineer', 'Admin'])
    expect(t['Edit sequences']).toEqual(['Engineer', 'Admin'])
    expect(t['Approve recipes']).toEqual(['Admin'])
    expect(t['Manage users']).toEqual(['Admin'])
    expect(t['Write a tag (simulate an input)']).not.toContain('Operator')
    const row = { name: 'B. Lead', role: 'Admin' as const, created: '', by: '' }
    expect(userRowView(row, { name: 'B. Lead', role: 'Admin' }).role).toEqual({
      enabled: false,
      why: 'You cannot change your own role — another Admin does'
    })
    expect(userRowView({ ...row, name: 'O. Operator' }, { name: 'B. Lead', role: 'Admin' }).disable).toEqual({ enabled: true })
    expect(userRowView(row, { name: 'A. Engineer', role: 'Engineer' }).password.why).toBe('Your role (Engineer) may not manage users')
    const r = (user: string): { time: string; user: string; action: string; detail: string; source: 'studio' } => ({
      time: '',
      user,
      action: '',
      detail: '',
      source: 'studio'
    })
    expect(auditUsers([r('O. Operator'), r('A. Engineer'), r('O. Operator'), r('')])).toEqual(['A. Engineer', 'O. Operator'])
    expect([actionText('login_failed'), actionText('recipe_load'), actionText('denied')]).toEqual(['Login failed', 'Recipe load', 'Denied'])
    expect([auditTime('2026-12-01 06:10:00.123', '2026-12-01'), auditTime('2026-11-30 23:10:00.123', '2026-12-01')]).toEqual([
      '06:10:00',
      '2026-11-30 23:10:00'
    ])
  })
})
