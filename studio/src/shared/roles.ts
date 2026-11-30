/**
 * Step 32 · who may do what (per action, not per page — Improved design › N10 Roles).
 * A first, fixed table for the header; phase J (login, users file) moves the check into main
 * and adds the audit trail. A Stop is never locked: anyone at the HMI may stop the machine.
 */
export const ROLES = ['Viewer', 'Operator', 'Technician', 'Engineer'] as const
export type Role = (typeof ROLES)[number]

export type Action =
  | 'start'
  | 'hold'
  | 'stop'
  | 'reset'
  | 'ack'
  | 'download'
  | 'force'
  | 'simulate'
  | 'jog'
  | 'teach'
  | 'recipe:edit'
  | 'recipe:approve'
  | 'recipe:load'
  | 'alarm:shelve'
  | 'alarm:flood'
  | 'trace'
  | 'data:export'
  | 'dashboard:edit'
  | 'mode:Auto'
  | 'mode:Manual'
  | 'mode:Maintenance'

const MAY: Record<Action, readonly Role[]> = {
  stop: ROLES,
  start: ['Operator', 'Technician', 'Engineer'],
  hold: ['Operator', 'Technician', 'Engineer'],
  reset: ['Operator', 'Technician', 'Engineer'],
  ack: ['Operator', 'Technician', 'Engineer'],
  download: ['Technician', 'Engineer'], // step 34: changes what the machine does — not an operator's job // step 33: acknowledging is an operator's job; a Viewer only looks
  force: ['Technician', 'Engineer'], // step 38: overrides a real signal — and only in Maintenance (the runtime checks that)
  simulate: ['Technician', 'Engineer'], // step 38: a simulated sensor on the simulated card
  jog: ['Technician', 'Engineer'], // step 39 · N05: jog, home, move, enable — and only in Manual (the runtime checks that)
  teach: ['Technician', 'Engineer'], // step 39: changes where the machine goes — audited with who and when
  'recipe:edit': ['Technician', 'Engineer'], // step 40 · N06: drafts and asking for approval
  'recipe:approve': ['Engineer'], // step 40: approve / reject — and never one's own change (four eyes, shared/recipes.ts)
  'recipe:load': ['Operator', 'Technician', 'Engineer'], // step 40: a released recipe is an operator's choice (changeover)
  'alarm:shelve': ['Technician', 'Engineer'], // step 41 · N07: shelving hides an alarm for a while — always time-limited
  'alarm:flood': ['Engineer'], // step 41: the SimCard flood test (a test, not an operator's tool)
  trace: ['Operator', 'Technician', 'Engineer'], // step 42 · N08: recording changes nothing in the machine; a Viewer only looks
  'data:export': ['Operator', 'Technician', 'Engineer'], // step 43 · N09: the shift report leaves the PC
  'dashboard:edit': ['Technician', 'Engineer'], // step 43 · N09: the project's dashboards.json
  'mode:Auto': ['Technician', 'Engineer'],
  'mode:Manual': ['Technician', 'Engineer'],
  'mode:Maintenance': ['Engineer']
}

export const may = (role: Role, action: Action): boolean => MAY[action].includes(role)
