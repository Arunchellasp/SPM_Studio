import { describe, expect, it } from 'vitest'
import a12 from '../../../../../../projects/demo/recipes/A-12.json'
import b04 from '../../../../../../projects/demo/recipes/B-04.json'
import type { RecipeFile } from '@shared/recipes'
import { motionFrom } from '../../stores/live.store'
import { approveView, compareTitle, draftFrom, editView, listRows, loadView, parseValue, valueText, type RecipeContext } from './recipes'

const A12 = a12 as RecipeFile
const B04 = b04 as RecipeFile
const X: RecipeContext = { link: 'online', role: 'Engineer', machine: { state: 'STOPPED', mode: 'Auto', prog: null }, active: null }

describe('N06 Recipes (step 40): the list and why a button is off', () => {
  it('U-40.11 one row per version, the loaded one says active; the compare heading', () => {
    expect(listRows([B04, A12], { recipe: 'A-12', version: 1, by: 'A', at: '' }).map((r) => `${r.id} v${r.version} ${r.status}`)).toEqual([
      'A-12 v1 active',
      'A-12 v2 draft',
      'B-04 v1 released'
    ])
    expect(compareTitle(A12, A12.versions[0], A12.versions[1], null)).toBe('A-12 · Compare v1 (released) ↔ v2 (draft)')
    expect(motionFrom({ ev: 'recipe', ts: 1, active: { recipe: 'B-04', version: 1, by: 'A', at: 'x' } }, { points: {} }).recipe).toEqual({
      recipe: 'B-04',
      version: 1,
      by: 'A',
      at: 'x'
    })
    expect(motionFrom({ ev: 'recipe', ts: 1, active: null }, { points: {} }).recipe).toBeNull()
  })

  it('U-40.12 Load only a released version, online, by a role that may, while the program does not run; edit / approve by role', () => {
    expect(loadView(B04, B04.versions[0], X)).toEqual({ enabled: true })
    expect(loadView(A12, A12.versions[1], X).why).toBe('Only a released version can be loaded (v2 is a draft)')
    expect(loadView(B04, B04.versions[0], { ...X, link: 'offline' }).why).toBe('Runtime OFFLINE')
    expect(loadView(B04, B04.versions[0], { ...X, role: 'Viewer' }).why).toBe('Your role (Viewer) may not load recipes')
    expect(loadView(B04, B04.versions[0], { ...X, role: 'Operator' }).enabled).toBe(true) // a changeover is an operator's job
    expect(loadView(B04, B04.versions[0], { ...X, machine: { state: 'HELD', mode: 'Auto', prog: null } }).why).toBe(
      'A recipe loads only when the program is not running: STOPPED, IDLE, COMPLETE or ABORTED (now HELD)'
    )
    expect(loadView(B04, B04.versions[0], { ...X, active: { recipe: 'B-04', version: 1, by: 'A', at: '' } })).toEqual({
      enabled: true,
      why: 'B-04 v1 is loaded already — load it again'
    })
    expect(editView(A12, { ...X, role: 'Operator' }).why).toBe('Your role (Operator) may not change recipes')
    expect(approveView(A12.versions[1], X).why).toBe('Only a version waiting for approval')
    expect(approveView({ ...A12.versions[1]!, status: 'pending' }, { ...X, role: 'Operator' }).why).toBe(
      'Your role (Operator) may not handle recipe approvals'
    )
    // step 44: a Technician opens the dialog; the approver (an Admin) signs in it
    expect(approveView({ ...A12.versions[1]!, status: 'pending' }, { ...X, role: 'Technician' }).enabled).toBe(true)
  })

  it('U-40.13 typed values and a new draft from a released version', () => {
    expect(parseValue('1 500', { name: 'RP_SealTime', kind: 'RECIPE', dtype: 'INT' }).ok).toBe(false)
    expect(parseValue('12,5', { name: 'RP_X', kind: 'RECIPE', dtype: 'REAL' })).toEqual({ ok: true, value: 12.5 })
    expect(parseValue('on', { name: 'RP_B', kind: 'RECIPE', dtype: 'BOOL' })).toEqual({ ok: true, value: true })
    expect(parseValue('maybe', { name: 'RP_B', kind: 'RECIPE', dtype: 'BOOL' })).toEqual({ ok: false, why: 'true or false' })
    expect(valueText(true)).toBe('TRUE')
    expect(valueText(undefined)).toBe('—')
    expect(draftFrom(A12, A12.versions[0]!, 'A. Engineer', 'now')).toEqual({
      version: 3,
      status: 'draft',
      values: { RP_SealTime: 1200 },
      note: '',
      by: 'A. Engineer',
      at: 'now'
    })
  })
})
