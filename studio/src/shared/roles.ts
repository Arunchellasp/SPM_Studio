/**
 * Who may do what (per action, not per page — Improved design › N10 Roles).
 * Step 32: a first, fixed table for the header. Step 44 (N10 Admin): the design's matrix — Operator, Technician,
 * Engineer, Admin (+ Viewer: nobody logged in, or a user who only looks) — and main checks it on every action
 * (shared/auth.ts), whatever a screen shows. A Stop is never locked: anyone at the HMI may stop the machine.
 */
export const ROLES = ['Viewer', 'Operator', 'Technician', 'Engineer', 'Admin'] as const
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
  | 'tags:edit'
  | 'program:edit'
  | 'users:manage'
  | 'mode:Auto'
  | 'mode:Manual'
  | 'mode:Maintenance'

const OPS = ['Operator', 'Technician', 'Engineer', 'Admin'] as const
const TECH = ['Technician', 'Engineer', 'Admin'] as const
const ENG = ['Engineer', 'Admin'] as const

const MAY: Record<Action, readonly Role[]> = {
  stop: ROLES, // design N10 'Start / stop machine' — and a Stop is never locked, not even for a Viewer
  start: OPS,
  hold: OPS,
  reset: OPS,
  ack: OPS, // design: 'Acknowledge alarms'
  download: ENG, // design: 'Edit sequences', 'Online change' — Engineer, Admin (step 34 had Technician too)
  'program:edit': ENG, // step 44: program.json
  'tags:edit': ENG, // step 44: tags.json — the program's names and addresses
  force: ENG, // design: 'Force I/O' — Engineer, Admin; and only in Maintenance (the runtime checks that)
  simulate: TECH, // step 38: write a simulated sensor's value — a tag write; an Operator never writes tags
  jog: TECH, // design: 'Jog axes'; only in Manual (the runtime checks that)
  teach: TECH, // design: 'Teach points'
  'recipe:edit': TECH, // step 40 · N06: drafts and asking for approval
  'recipe:approve': ['Admin'], // design: 'Approve recipes' — Admin; signed with name + password, never one's own change
  'recipe:load': OPS, // step 40: a released recipe is an operator's choice (changeover)
  'alarm:shelve': TECH, // step 41 · N07: always time-limited
  'alarm:flood': ENG, // step 41: the SimCard flood test
  trace: OPS, // step 42 · N08: recording changes nothing in the machine
  'data:export': OPS, // step 43 · N09: the shift report leaves the PC
  'dashboard:edit': TECH, // step 43: the project's dashboards.json
  'users:manage': ['Admin'], // design: 'Manage users'
  'mode:Auto': TECH,
  'mode:Manual': TECH,
  'mode:Maintenance': ENG
}

export const may = (role: Role, action: Action): boolean => MAY[action].includes(role)

export const isRole = (r: unknown): r is Role => typeof r === 'string' && (ROLES as readonly string[]).includes(r)

/** the N10 matrix, rows in the design's order first (the screen shows it as it is checked) */
export const MATRIX: { action: Action; label: string }[] = [
  { action: 'start', label: 'Start / stop machine' },
  { action: 'ack', label: 'Acknowledge alarms' },
  { action: 'jog', label: 'Jog axes' },
  { action: 'teach', label: 'Teach points' },
  { action: 'force', label: 'Force I/O' },
  { action: 'program:edit', label: 'Edit sequences' },
  { action: 'download', label: 'Online change (download)' },
  { action: 'recipe:approve', label: 'Approve recipes' },
  { action: 'users:manage', label: 'Manage users' },
  { action: 'tags:edit', label: 'Edit tags' },
  { action: 'simulate', label: 'Write a tag (simulate an input)' },
  { action: 'recipe:edit', label: 'Change recipes' },
  { action: 'recipe:load', label: 'Load a recipe' },
  { action: 'alarm:shelve', label: 'Shelve alarms' },
  { action: 'trace', label: 'Record a trace' },
  { action: 'data:export', label: 'Export reports' },
  { action: 'dashboard:edit', label: 'Change dashboards' },
  { action: 'mode:Manual', label: 'Mode Auto / Manual' },
  { action: 'mode:Maintenance', label: 'Mode Maintenance' }
]

/** what a runtime command is, as an action (main checks it before it reaches spm_rt); null = not a command a screen may send */
export function actionOfOp(op: string, args: Record<string, unknown> = {}): Action | null {
  switch (op) {
    case 'start':
    case 'hold':
    case 'stop':
    case 'reset':
    case 'ack':
    case 'force':
    case 'teach':
      return op
    case 'unforce':
    case 'unforce_all':
      return 'force'
    case 'write':
      return 'simulate'
    case 'jog':
    case 'halt':
    case 'home':
    case 'move':
    case 'move_point':
    case 'power':
    case 'axis_reset':
      return 'jog'
    case 'recipe_load':
      return 'recipe:load'
    case 'shelve':
    case 'unshelve':
      return 'alarm:shelve'
    case 'alarm_flood':
      return 'alarm:flood'
    case 'trace_start':
    case 'trace_stop':
      return 'trace'
    case 'download':
      return 'download'
    case 'mode':
      return args.mode === 'Auto' || args.mode === 'Manual' || args.mode === 'Maintenance' ? `mode:${args.mode}` : null
    default:
      return null
  }
}
