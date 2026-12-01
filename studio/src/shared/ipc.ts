/**
 * The only place IPC channel names and payload shapes are defined.
 * main, preload and renderer all import from here, so a rename is one edit.
 */

export const IPC = {
  appInfo: 'app:info',
  runtimeStatus: 'runtime:status', // main → renderer (push)
  runtimeState: 'runtime:state', // main → renderer (push)
  runtimeEvent: 'runtime:event', // main → renderer (push)
  runtimeTrace: 'runtime:trace', // main → renderer (push): step 42, the binary trace frames as they come
  runtimeCommand: 'runtime:command', // renderer → main (invoke)
  projectOpen: 'project:open', // renderer → main (invoke): folder dialog, read + check tags.json
  projectSave: 'project:save', // renderer → main (invoke): check + write tags.json of the open project
  menuCommand: 'menu:command', // main → renderer (push): File menu item clicked
  projectExport: 'project:export', // renderer → main (invoke): save dialog, write .xlsx / .csv (step 22)
  saveCsv: 'file:save-csv', // renderer → main (invoke): step 42, save dialog, write a CSV the screen made (N08 Export CSV)
  projectImport: 'project:import', // renderer → main (invoke): open dialog, read .xlsx / .csv → tags (step 22)
  projectSaveProgram: 'project:save-program', // renderer → main (invoke): check + write program.json (step 27)
  projectBuild: 'project:build', // renderer → main (invoke): compile the saved program → program.rt.json, optionally download (step 34)
  projectSaveRecipe: 'project:save-recipe', // renderer → main (invoke): check + write recipes/<id>.json (step 40)
  alarmHistory: 'alarms:history', // renderer → main (invoke): the alarm history, newest first (step 41)
  alarmTop: 'alarms:top', // renderer → main (invoke): Top 10 of the last days (step 41)
  dataInfo: 'data:info', // step 43 · N09: the production settings and the windows of the open project
  dataReport: 'data:report', // step 43: the report of a window (data worker: production.db + DuckDB)
  dataWidgets: 'data:widgets', // step 43: the dashboard's widgets of a window
  dataDashboards: 'data:dashboards', // step 43: dashboards.json of the project
  dataSaveDashboards: 'data:save-dashboards',
  dataExport: 'data:export', // step 43: the shift report as .xlsx (save dialog)
  authState: 'auth:state', // step 44 · N10: who is logged in (main holds the session)
  authSetup: 'auth:setup', // step 44: the first Admin (only while there are no users)
  authLogin: 'auth:login',
  authLogout: 'auth:logout',
  authSign: 'auth:sign', // step 44: a signature (name + password) for one action — the recipe approval
  authPassword: 'auth:password', // step 44: change one's own password
  authUsers: 'auth:users', // step 44: the users (Admin)
  authSaveUser: 'auth:save-user',
  auditList: 'audit:list' // step 44: the audit trail — the studio's audit.log and spm_rt's, merged
} as const

export interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
}

export type LinkState = 'connecting' | 'online' | 'offline'

/**
 * Link timing (step 31), shared by the bridge (main) and the browser simulator, so both behave alike.
 * A stopped runtime closes the socket → OFFLINE at once; a hung one stops answering pings →
 * OFFLINE when no pong came for STALE_MS, checked every WATCHDOG_MS: at most 2.75 s, inside the 3 s the roadmap asks.
 */
export const LINK = {
  PING_MS: 1000,
  WATCHDOG_MS: 250,
  STALE_MS: 2500,
  BACKOFF_MIN_MS: 500,
  BACKOFF_MAX_MS: 5000
} as const

export interface RuntimeStatus {
  link: LinkState
  url: string
  runtimeVersion?: string
  cycleUs?: number
  cycleMaxUs?: number
  lastError?: string
}

/** Merged live values: tag id (string) → value */
export type TagValues = Record<string, number | boolean | string>

export interface RuntimeState {
  seq: number
  values: TagValues
  /** flow id → current step index */
  pc: Record<string, number>
}

export interface RuntimeEvent {
  ev: string
  ts: number
  [key: string]: unknown
}

export interface CommandResult {
  ok: boolean
  err?: string
  msg?: string
  [key: string]: unknown
}

/** tags.json types are GENERATED from schemas/tags.schema.json (step 17: npm run gen) — never typed twice */
import type { Tag, TagFile } from './generated/tags'
export type { Addr, Pair, Role, Tag, TagFile } from './generated/tags'
/** program.json types, GENERATED from schemas/program.schema.json (step 27) */
import type { ProgramFile } from './generated/program'
export type { ProgramFile, Flow as ProgramFlow, Node as ProgramNode, Edge as ProgramEdge } from './generated/program'
/** the twelve kinds, read from the generated type: a new kind in the schema appears here by itself */
export type TagKind = Tag['kind']

export interface ProjectInfo {
  /** folder name, e.g. 'demo' (config.json may give a nicer name later) */
  name: string
  /** absolute folder path on this PC (shown only, never sent back by the screens) */
  dir: string
  tags: TagFile
  /** step 27: the project's flowcharts; null / missing = no program.json yet (a new project) */
  program?: ProgramFile | null
  /** step 40: recipes/*.json, by id; files that fail their schema are left out and named in recipeErrors */
  recipes?: import('./recipes').RecipeFile[]
  recipeErrors?: string[]
  /** step 45: functions/functions.json — the C plugins' functions (palette, compiler); none = no plugins built */
  functions?: import('./functions').FunctionDef[]
  /** why functions.json was not used (it is then left out; the program's Calls show what is missing) */
  functionsError?: string
}

/** cancelled = the user closed the folder dialog; errors = why the folder could not be opened */
/** step 34: result of Build / Download — the compiled step table (the canvas maps the live pc to nodes with it) */
export type BuildResult =
  | { ok: true; rt: import('./generated/rt').RtFile; file: string; downloaded: boolean }
  | { ok: false; stage: 'project' | 'compile' | 'download'; errors: string[] }

export type ProjectOpenResult = { ok: true; project: ProjectInfo } | { ok: false; cancelled?: boolean; errors: string[] }

/** changed = false: the file on disk was already exactly this (nothing written) */
export type ProjectSaveResult = { ok: true; changed: boolean; file: string } | { ok: false; errors: string[] }

/** step 22: Excel / CSV */
export type ProjectExportResult = { ok: true; file: string } | { ok: false; cancelled?: boolean; errors: string[] }
/** errors = rows that could not be read (the others are in tags) */
export type ProjectImportResult =
  { ok: true; file: string; tags: Tag[]; errors: string[] } | { ok: false; cancelled?: boolean; errors: string[] }

/** File menu items forwarded to the screens */
export type MenuCommand = 'project.open' | 'project.save' | 'project.import' | 'project.export'

/** The typed API exposed to the screens by the preload script. */
export interface StudioApi {
  appInfo(): Promise<AppInfo>
  runtime: {
    command(op: string, args?: Record<string, unknown>): Promise<CommandResult>
    onStatus(cb: (s: RuntimeStatus) => void): () => void
    onState(cb: (s: RuntimeState) => void): () => void
    onEvent(cb: (e: RuntimeEvent) => void): () => void
    /** step 42 · N08: the binary trace frames of spm_rt (shared/trace.ts decodeTraceFrame) */
    onTrace(cb: (frame: Uint8Array) => void): () => void
  }
  project: {
    /** main shows the folder dialog; the screens never pass a path */
    open(): Promise<ProjectOpenResult>
    /** writes tags.json of the project opened last; refused when the schema check fails */
    save(tags: TagFile): Promise<ProjectSaveResult>
    /** step 22: write the given tags to an .xlsx / .csv the user picks */
    exportTags(tags: Tag[]): Promise<ProjectExportResult>
    /** step 22: read an .xlsx / .csv the user picks; the screens decide what to do with the rows */
    importTags(): Promise<ProjectImportResult>
    /** step 27: writes program.json of the project opened last; refused when the schema check fails */
    saveProgram(program: ProgramFile): Promise<ProjectSaveResult>
    /**
     * step 34: compile the SAVED program.json + tags.json of the open project, write program.rt.json;
     * download = also send it to the runtime (only in STOPPED; the runtime checks schema and CRC)
     */
    build(download: boolean): Promise<BuildResult>
    /** step 40: writes recipes/<id>.json of the open project (schema + the values against tags.json) */
    saveRecipe(recipe: import('./recipes').RecipeFile): Promise<ProjectSaveResult>
  }
  /** step 43 · N09 Data: production log, OEE, dashboards, the shift report */
  data: DataApi
  /** step 44 · N10 Admin: login, users, the audit trail (main checks every action against the session's role) */
  auth: AuthApi
  /** step 42: Export CSV — main asks where (save dialog, the project folder first) and writes the text */
  saveCsv(name: string, text: string): Promise<ProjectExportResult>
  /** step 41: the alarm history (SQLite in main, memory in the browser simulator) */
  alarms: import('./alarm-history').AlarmHistoryApi
  /** File menu (Ctrl+O, Ctrl+S) */
  onMenu(cb: (cmd: MenuCommand) => void): () => void
}

// ------------------------------------------------------------------ step 44 · N10 Admin
export interface AuthApi {
  state(): Promise<import('./auth').AuthState>
  setup(name: string, password: string): Promise<import('./auth').AuthResult>
  login(name: string, password: string): Promise<import('./auth').AuthResult>
  logout(): Promise<import('./auth').AuthState>
  sign(name: string, password: string, action: import('./roles').Action): Promise<import('./auth').SignResult>
  changePassword(old: string, password: string): Promise<import('./auth').AuthResult>
  users(): Promise<{ ok: true; users: import('./auth').UserRow[] } | { ok: false; why: string }>
  saveUser(c: import('./auth').UserChange): Promise<{ ok: true; users: import('./auth').UserRow[] } | { ok: false; why: string }>
  audit(q: import('./auth').AuditQuery): Promise<import('./auth').AuditRow[]>
}

// ------------------------------------------------------------------ step 43 · N09 Data
export interface DataInfo {
  ok: boolean
  /** why there is nothing (no project, no production log yet …) */
  why?: string
  windows: import('./production').Window[]
  idealCycleMs: number | null
  shifts: import('./production').ShiftDef[]
  /** production.db, relative to the project (shown) */
  db: string
  record: string[]
}
export type DataReportResult = { ok: true; report: import('./production').Report } | { ok: false; why: string }
export type DataWidgetsResult = { ok: true; rows: import('./production').WidgetRow[][] } | { ok: false; why: string }
export interface DataApi {
  info(): Promise<DataInfo>
  report(q: { window: string; recipe?: string }): Promise<DataReportResult>
  widgets(q: { window: string; widgets: import('./production').WidgetSpec[] }): Promise<DataWidgetsResult>
  dashboards(): Promise<import('./production').Dashboard>
  saveDashboards(d: import('./production').Dashboard): Promise<{ ok: true } | { ok: false; errors: string[] }>
  exportReport(q: { window: string; recipe?: string; user: string }): Promise<ProjectExportResult>
}
