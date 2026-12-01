/**
 * Step 44 · N10 Admin: what the screen shows and allows — the roles matrix as main checks it, the users table's
 * actions, the audit view's rows. Pure, so the unit tests read like the design.
 */
import { MATRIX, ROLES, may, type Role } from '@shared/roles'
import type { AuditRow, SessionUser, UserRow } from '@shared/auth'

export interface MatrixRow {
  label: string
  cells: Record<Role, boolean>
}
/** the design's N10 table: one row per action, ✓ where the role may (the same table main checks) */
export function matrixRows(): MatrixRow[] {
  return MATRIX.map((m) => ({
    label: m.label,
    cells: Object.fromEntries(ROLES.map((r) => [r, may(r, m.action)])) as Record<Role, boolean>
  }))
}

export interface View {
  enabled: boolean
  why?: string
}
const off = (why: string): View => ({ enabled: false, why })
/** a row's role / disable buttons: an Admin manages others; one's own role and account stay (another Admin changes them) */
export function userRowView(row: UserRow, me: SessionUser | null | undefined): { role: View; disable: View; password: View } {
  if (!me || !may(me.role, 'users:manage')) {
    const v = off(`Your role (${me?.role ?? 'Viewer'}) may not manage users`)
    return { role: v, disable: v, password: v }
  }
  const self = row.name.toLowerCase() === me.name.toLowerCase()
  return {
    role: self ? off('You cannot change your own role — another Admin does') : { enabled: true },
    disable: self ? off('You cannot disable yourself') : { enabled: true },
    password: { enabled: true }
  }
}

/** the users the audit can be filtered by (those who appear in it), sorted */
export function auditUsers(rows: readonly AuditRow[]): string[] {
  return [...new Set(rows.map((r) => r.user).filter(Boolean))].sort((a, b) => a.localeCompare(b))
}

/** an action's name as the view shows it ('login_failed' → 'Login failed', 'recipe_load' → 'Recipe load') */
export function actionText(a: string): string {
  const s = a.replace(/[_:]/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** the time column: today the time; another day 'DD-MM HH:MM' (fits the column — found on the PC: '2026-11-30 21:5…') */
export function auditTime(stamp: string, today: string): string {
  return stamp.startsWith(today) ? stamp.slice(11, 19) : `${stamp.slice(8, 10)}-${stamp.slice(5, 7)} ${stamp.slice(11, 16)}`
}
