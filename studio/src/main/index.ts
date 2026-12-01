/**
 * Main process: windows, security settings, IPC handlers, runtime bridge.
 * No UI code here; no heavy work on this thread (use worker_threads).
 */
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from 'electron'
import { z } from 'zod'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join as joinPath } from 'node:path'
import {
  IPC,
  type AppInfo,
  type BuildResult,
  type ProjectExportResult,
  type ProjectImportResult,
  type ProjectOpenResult,
  type ProgramFile,
  type ProjectSaveResult,
  type TagFile,
  type DataInfo,
  type DataReportResult,
  type DataWidgetsResult
} from '@shared/ipc'
import {
  EXPORT_PARTS_MAX,
  PARTS_MAX,
  prodConfigOf,
  widgetProblem,
  windowsOf,
  type Dashboard,
  type ProdConfig,
  type WidgetSpec,
  type Window
} from '@shared/production'
import { DataService } from './data/data-service'
import { reportWorkbook } from './data/report-xlsx'
import dataWorkerPath from './data/data-worker?modulePath'
import { RuntimeBridge } from './runtime/bridge'
import { sendTo } from './window-send'
import { openProject, saveRt, saveTags, saveProgram, saveRecipe } from './project/store'
import type { RecipeFile } from '@shared/recipes'
import { SqliteAlarmHistory } from './history/alarm-history-db'
import { alarmRecorder } from '@shared/alarm-history'
import { compile, describe as compileLine } from '@shared/compile'
import { buildMenu } from './project/menu'
import { exportTags, formatOf, importTags } from './project/exchange'
import { AuthCore, auditRows, recipeGate, type AuditQuery } from '@shared/auth'
import { ACTIONS_Z, ROLE_Z } from './auth/auth-zod'
import { StudioAuditFile, UsersFileStore, argon2Hasher, runtimeAudit } from './auth/auth-files'

const RUNTIME_URL = process.env.SPM_RUNTIME_URL ?? 'ws://127.0.0.1:7600'
const isDev = !app.isPackaged

// Machines / containers without a usable GPU (e.g. Codespaces): software rendering
if (process.env.SPM_DISABLE_GPU === '1') app.disableHardwareAcceleration()

let win: BrowserWindow | null = null
const bridge = new RuntimeBridge(RUNTIME_URL)
// step 41: the alarm history — opened when the app is ready (userData), fed by every alarm event of the runtime
let alarmHistory: SqliteAlarmHistory | null = null
/** step 43 · N09: the data worker (production.db + DuckDB), started on the first question */
const data = new DataService(dataWorkerPath)
/**
 * step 44 · N10: the session. users.json + the studio's audit.log in the studio's data folder (SPM_STUDIO_DATA for
 * tests). Every action below asks auth first — the screens' disabled buttons are a courtesy, this is the check.
 */
let auth: AuthCore
let studioAudit: StudioAuditFile
const WidgetZ = z.object({
  id: z.string().max(40),
  title: z.string().max(80),
  source: z.enum(['parts', 'states', 'alarms']),
  fn: z.enum(['count', 'sum', 'avg', 'min', 'max']),
  column: z.string().max(40).optional(),
  group: z.enum(['hour', 'day', 'shift', 'recipe', 'result', 'operator', 'flow', 'state', 'code', 'priority']),
  chart: z.enum(['bar', 'line', 'pie', 'table'])
})
const DashboardZ = z.object({ schema: z.literal('spm.dashboards/1'), widgets: z.array(WidgetZ).max(24) })
/** folder of the open project; only main knows it, so the screens can never write elsewhere */
let projectDir: string | null = null

// ---------------------------------------------------------------- single instance
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1920,
    height: 1080,
    minWidth: 1280,
    minHeight: 720,
    show: false,
    backgroundColor: '#1b2128',
    title: 'SPM Studio',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => win?.show())
  win.on('closed', () => (win = null)) // step 33: nothing may be sent to it any more

  // never open new windows; external http(s) links go to the system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // never navigate away from the app
  win.webContents.on('will-navigate', (e, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (!(isDev && devUrl && url.startsWith(devUrl))) e.preventDefault()
  })
  // a crashed screen is reloaded; main and the machine keep running
  win.webContents.on('render-process-gone', (_e, d) => {
    console.error('renderer gone:', d.reason)
    if (d.reason !== 'clean-exit') win?.webContents.reload()
  })

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  // push current link status and state as soon as the screen is ready
  win.webContents.on('did-finish-load', () => {
    sendTo(win, IPC.runtimeStatus, bridge.getStatus())
    sendTo(win, IPC.runtimeState, bridge.getState())
    // step 33: machine state + alarm list, which the runtime sent before this page existed (reload)
    for (const e of bridge.getReplay()) sendTo(win, IPC.runtimeEvent, e)
  })
}

// ---------------------------------------------------------------- IPC
/** Only accept IPC from our own window's main frame. */
function trusted(e: Electron.IpcMainInvokeEvent): boolean {
  return !!win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame
}

// a light shape check before the real one (Ajv + tags.schema.json in project/store.ts)
const SaveArgs = z.object({ schema: z.string(), tags: z.array(z.object({ name: z.string(), kind: z.string() }).loose()) })
const BuildArgs = z.object({ download: z.boolean() })
const RecipeArgs = z
  .object({ schema: z.literal('spm.recipe/1'), id: z.string(), title: z.string(), versions: z.array(z.unknown()) })
  .loose()
const ProgramArgs = z.object({
  schema: z.literal('spm.program/1'),
  flows: z.array(z.object({ name: z.string(), nodes: z.array(z.unknown()), edges: z.array(z.unknown()) }).loose())
})

const CommandArgs = z.object({
  op: z.string().regex(/^[a-z_]{1,32}$/),
  args: z.record(z.string(), z.unknown()).optional()
})

function registerIpc(): void {
  ipcMain.handle(IPC.appInfo, (e): AppInfo | null => {
    if (!trusted(e)) return null
    return {
      name: app.getName(),
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform
    }
  })

  ipcMain.handle(IPC.runtimeCommand, async (e, payload: unknown) => {
    if (!trusted(e)) return { ok: false, err: 'DENIED' }
    const p = CommandArgs.safeParse(payload)
    if (!p.success) return { ok: false, err: 'BAD_REQUEST', msg: p.error.issues[0]?.message }
    const g = auth.gate(p.data.op, p.data.args) // step 44: the role may? and the user's name is the session's
    if (!g.ok) return g
    const r = await bridge.command(p.data.op, g.args)
    auth.commandDone(p.data.op, g.args, r.ok)
    return r
  })

  ipcMain.handle(IPC.projectOpen, async (e): Promise<ProjectOpenResult> => {
    if (!trusted(e) || !win) return { ok: false, errors: ['DENIED'] }
    const pick = await dialog.showOpenDialog(win, {
      title: 'Open project folder',
      properties: ['openDirectory'],
      defaultPath: projectDir ?? app.getPath('documents')
    })
    const dir = pick.filePaths[0]
    if (pick.canceled || !dir) return { ok: false, cancelled: true, errors: [] }
    const res = await openProject(dir)
    if (res.ok) projectDir = dir
    return res
  })

  ipcMain.handle(IPC.projectSave, async (e, payload: unknown): Promise<ProjectSaveResult> => {
    if (!trusted(e)) return { ok: false, errors: ['DENIED'] }
    if (!projectDir) return { ok: false, errors: ['no project is open'] }
    const p = SaveArgs.safeParse(payload)
    if (!p.success) return { ok: false, errors: ['BAD_REQUEST: ' + (p.error.issues[0]?.message ?? '')] }
    const d = auth.allow('tags:edit', 'save tags.json')
    if (d) return { ok: false, errors: [d] }
    const r = await saveTags(projectDir, p.data as TagFile)
    if (r.ok) auth.note('save_tags', `${basename(projectDir)}/tags.json (${p.data.tags.length} tags)`)
    return r
  })

  // step 27: program.json — light shape check here, the full schema check in saveProgram
  ipcMain.handle(IPC.projectSaveProgram, async (e, payload: unknown): Promise<ProjectSaveResult> => {
    if (!trusted(e)) return { ok: false, errors: ['DENIED'] }
    if (!projectDir) return { ok: false, errors: ['no project is open'] }
    const p = ProgramArgs.safeParse(payload)
    if (!p.success) return { ok: false, errors: ['BAD_REQUEST: ' + (p.error.issues[0]?.message ?? '')] }
    const d = auth.allow('program:edit', 'save program.json')
    if (d) return { ok: false, errors: [d] }
    const r = await saveProgram(projectDir, p.data as unknown as ProgramFile)
    if (r.ok) auth.note('save_program', `${basename(projectDir)}/program.json (${p.data.flows.length} flows)`)
    return r
  })

  // step 41: the alarm history (SQLite)
  const HistoryArgs = z.object({ code: z.string().max(32).optional(), limit: z.number().int().min(1).max(5000).optional() })
  ipcMain.handle(IPC.alarmHistory, async (e, payload: unknown) => {
    if (!trusted(e) || !alarmHistory) return []
    const p = HistoryArgs.safeParse(payload ?? {})
    return p.success ? alarmHistory.list(p.data) : []
  })
  ipcMain.handle(IPC.alarmTop, async (e, payload: unknown) => {
    if (!trusted(e) || !alarmHistory) return []
    const p = z.object({ days: z.number().min(1).max(366) }).safeParse(payload)
    return p.success ? alarmHistory.top(p.data.days) : []
  })

  // step 40: recipes/<id>.json — light shape check here, schema + values against tags.json in saveRecipe
  ipcMain.handle(IPC.projectSaveRecipe, async (e, payload: unknown): Promise<ProjectSaveResult> => {
    if (!trusted(e)) return { ok: false, errors: ['DENIED'] }
    if (!projectDir) return { ok: false, errors: ['no project is open'] }
    const p = RecipeArgs.safeParse(payload)
    if (!p.success) return { ok: false, errors: ['BAD_REQUEST: ' + (p.error.issues[0]?.message ?? '')] }
    const next = p.data as unknown as RecipeFile
    // step 44: a change needs recipe:edit, a release the approver's signature, a rejection recipe:approve
    let old: RecipeFile | null = null
    try {
      if (/^[\w.-]{1,64}$/.test(next.id)) old = JSON.parse(await readFile(joinPath(projectDir, 'recipes', next.id + '.json'), 'utf8')) as RecipeFile
    } catch {
      old = null
    }
    const g = recipeGate(old, next, auth.current, (name) => auth.takeSignature(name))
    if (!g.ok) {
      auth.note('denied', `save recipe ${next.id} — ${g.why}`)
      return { ok: false, errors: [g.why] }
    }
    const r = await saveRecipe(projectDir, next)
    if (r.ok) for (const a of g.audit) auth.note(a.action, a.detail)
    return r
  })

  // step 34: Build / Download (Software implementation › 4e, 6). Always from the files on disk — what is
  // downloaded is exactly what was saved; the screens refuse to download unsaved changes anyway.
  ipcMain.handle(IPC.projectBuild, async (e, payload: unknown): Promise<BuildResult> => {
    if (!trusted(e)) return { ok: false, stage: 'project', errors: ['DENIED'] }
    const p = BuildArgs.safeParse(payload)
    if (!p.success) return { ok: false, stage: 'project', errors: ['BAD_REQUEST: ' + (p.error.issues[0]?.message ?? '')] }
    if (!projectDir) return { ok: false, stage: 'project', errors: ['no project is open'] }
    const denied = (p.data.download ? auth.allow('download', 'build + download') : null) // a build only compiles the saved files: no check
    if (denied) return { ok: false, stage: 'project', errors: [denied] }
    const open = await openProject(projectDir)
    if (!open.ok) return { ok: false, stage: 'project', errors: open.errors }
    if (!open.project.program) return { ok: false, stage: 'project', errors: ['no program.json yet — save the flows first'] }
    const c = compile(open.project.program, open.project.tags, open.project.functions ?? []) // step 45: the plugins' functions
    if (!c.ok) return { ok: false, stage: 'compile', errors: c.errors.map(compileLine) }
    const w = await saveRt(projectDir, c.text)
    if (!w.ok) return { ok: false, stage: 'project', errors: w.errors }
    if (!p.data.download) return { ok: true, rt: c.rt, file: w.file, downloaded: false }
    const r = await bridge.command('download', { rt: c.rt })
    if (!r.ok) return { ok: false, stage: 'download', errors: [`the runtime refused: ${r.msg ?? r.err ?? 'no reason given'}`] }
    if (r.crc !== c.rt.crc)
      return { ok: false, stage: 'download', errors: [`the runtime answered CRC ${String(r.crc)}, expected ${c.rt.crc}`] }
    auth.note('download', `${basename(projectDir)}/program.rt.json · ${c.rt.flows.length} flows · CRC ${c.rt.crc}`) // design N10: online change
    return { ok: true, rt: c.rt, file: w.file, downloaded: true }
  })

  // step 22: Excel / CSV. The screens send tags to export (no path); main asks where. Import returns rows only —
  // nothing is changed on disk, the screens show a preview and apply it as one undo step.
  const SHEETS = [
    { name: 'Excel workbook', extensions: ['xlsx'] },
    { name: 'CSV (comma separated)', extensions: ['csv'] }
  ]
  ipcMain.handle(IPC.projectExport, async (e, payload: unknown): Promise<ProjectExportResult> => {
    if (!trusted(e) || !win) return { ok: false, errors: ['DENIED'] }
    const p = SaveArgs.shape.tags.safeParse(payload)
    if (!p.success) return { ok: false, errors: ['BAD_REQUEST'] }
    const pick = await dialog.showSaveDialog(win, {
      title: 'Export tags',
      defaultPath: joinPath(projectDir ?? app.getPath('documents'), `${projectDir ? basename(projectDir) : 'tags'}-tags.xlsx`),
      filters: SHEETS
    })
    if (pick.canceled || !pick.filePath) return { ok: false, cancelled: true, errors: [] }
    const file = formatOf(pick.filePath) ? pick.filePath : pick.filePath + '.xlsx'
    try {
      await exportTags(file, p.data as TagFile['tags'])
      return { ok: true, file }
    } catch (err) {
      return { ok: false, errors: [`could not write ${file}: ${(err as Error).message}`] }
    }
  })
  // step 43 · N09 Data: production.db of the open project (spm_rt writes it), read and analysed in the data worker
  const dataInfoOf = async (): Promise<DataInfo & { file?: string; cfg?: ProdConfig }> => {
    const none = { windows: [], idealCycleMs: null, shifts: [], db: '', record: [] }
    if (!projectDir) return { ok: false, why: 'Open a project to see its production data', ...none }
    let cfg: ProdConfig
    try {
      cfg = prodConfigOf(JSON.parse(await readFile(joinPath(projectDir, 'config.json'), 'utf8')))
    } catch {
      cfg = prodConfigOf({})
    }
    const file = isAbsolute(cfg.db) ? cfg.db : joinPath(projectDir, cfg.db)
    const base = {
      windows: windowsOf(cfg.shifts, Date.now()),
      idealCycleMs: cfg.idealCycleMs,
      shifts: cfg.shifts,
      db: cfg.db,
      record: cfg.record,
      file,
      cfg
    }
    if (!cfg.enabled) return { ok: false, why: 'The production log is off (config.json: production.enabled false)', ...base }
    return { ok: true, ...base }
  }
  const WindowQ = z.object({ window: z.string().max(16), recipe: z.string().max(64).optional() })
  const winOf = (info: DataInfo, key: string): Window | undefined => info.windows.find((w) => w.key === key)
  ipcMain.handle(IPC.dataInfo, async (e): Promise<DataInfo> => {
    if (!trusted(e)) return { ok: false, why: 'DENIED', windows: [], idealCycleMs: null, shifts: [], db: '', record: [] }
    const all = await dataInfoOf()
    return {
      ok: all.ok,
      why: all.why,
      windows: all.windows,
      idealCycleMs: all.idealCycleMs,
      shifts: all.shifts,
      db: all.db,
      record: all.record
    }
  })
  const reportOf = async (payload: unknown, partsMax = PARTS_MAX): Promise<DataReportResult> => {
    const p = WindowQ.safeParse(payload)
    if (!p.success) return { ok: false, why: 'BAD_REQUEST' }
    const info = await dataInfoOf()
    if (!info.ok || !info.file) return { ok: false, why: info.why ?? 'no production log' }
    const win = winOf(info, p.data.window)
    if (!win) return { ok: false, why: `no window "${p.data.window}"` }
    const r = await data.ask({
      kind: 'report',
      file: info.file,
      win,
      now: Date.now(),
      idealMs: info.idealCycleMs,
      recipe: p.data.recipe ?? '',
      partsMax
    })
    return r.ok && 'report' in r ? { ok: true, report: r.report } : { ok: false, why: r.ok ? 'unexpected answer' : r.why }
  }
  ipcMain.handle(IPC.dataReport, async (e, payload: unknown): Promise<DataReportResult> =>
    trusted(e) ? reportOf(payload) : { ok: false, why: 'DENIED' }
  )
  ipcMain.handle(IPC.dataWidgets, async (e, payload: unknown): Promise<DataWidgetsResult> => {
    if (!trusted(e)) return { ok: false, why: 'DENIED' }
    const p = z.object({ window: z.string().max(16), widgets: z.array(WidgetZ).max(24) }).safeParse(payload)
    if (!p.success) return { ok: false, why: 'BAD_REQUEST' }
    const info = await dataInfoOf()
    if (!info.ok || !info.file) return { ok: false, why: info.why ?? 'no production log' }
    const win = winOf(info, p.data.window)
    if (!win) return { ok: false, why: `no window "${p.data.window}"` }
    const bad = p.data.widgets.map(widgetProblem).find(Boolean)
    if (bad) return { ok: false, why: bad }
    const r = await data.ask({ kind: 'widgets', file: info.file, win, now: Date.now(), widgets: p.data.widgets, shifts: info.shifts })
    return r.ok && 'rows' in r ? { ok: true, rows: r.rows } : { ok: false, why: r.ok ? 'unexpected answer' : r.why }
  })
  ipcMain.handle(IPC.dataDashboards, async (e): Promise<Dashboard> => {
    const empty: Dashboard = { schema: 'spm.dashboards/1', widgets: [] }
    if (!trusted(e) || !projectDir) return empty
    try {
      const d = DashboardZ.safeParse(JSON.parse(await readFile(joinPath(projectDir, 'dashboards.json'), 'utf8')))
      return d.success ? (d.data as Dashboard) : empty
    } catch {
      return empty
    }
  })
  ipcMain.handle(IPC.dataSaveDashboards, async (e, payload: unknown): Promise<{ ok: true } | { ok: false; errors: string[] }> => {
    if (!trusted(e)) return { ok: false, errors: ['DENIED'] }
    if (!projectDir) return { ok: false, errors: ['no project is open'] }
    const d = DashboardZ.safeParse(payload)
    if (!d.success) return { ok: false, errors: ['BAD_REQUEST: ' + (d.error.issues[0]?.message ?? '')] }
    const bad = (d.data.widgets as WidgetSpec[]).map(widgetProblem).find(Boolean)
    if (bad) return { ok: false, errors: [bad] }
    const denied = auth.allow('dashboard:edit', 'save dashboards.json')
    if (denied) return { ok: false, errors: [denied] }
    try {
      await writeFile(joinPath(projectDir, 'dashboards.json'), JSON.stringify(d.data, null, 2) + '\n', 'utf8')
      auth.note('save_dashboards', `${d.data.widgets.length} widgets`)
      return { ok: true }
    } catch (err) {
      return { ok: false, errors: [(err as Error).message] }
    }
  })
  ipcMain.handle(IPC.dataExport, async (e, payload: unknown): Promise<ProjectExportResult> => {
    if (!trusted(e) || !win) return { ok: false, errors: ['DENIED'] }
    const p = WindowQ.extend({ user: z.string().max(48) }).safeParse(payload)
    if (!p.success) return { ok: false, errors: ['BAD_REQUEST'] }
    const denied = auth.allow('data:export', 'export the shift report')
    if (denied) return { ok: false, errors: [denied] }
    const r = await reportOf(p.data, EXPORT_PARTS_MAX) // the file keeps every part; the screen the newest PARTS_MAX
    if (!r.ok) return { ok: false, errors: [r.why] }
    const stamp = new Date(r.report.window.from)
    const day = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')}`
    const what =
      r.report.window.key === 'shift' || r.report.window.key === 'prev'
        ? r.report.window.label.split(' · ')[0]!.replace(' ', '-')
        : r.report.window.label.replace(/\s+/g, '-')
    const pick = await dialog.showSaveDialog(win, {
      title: 'Export report',
      defaultPath: joinPath(projectDir ?? app.getPath('documents'), `report-${day}-${what}.xlsx`),
      filters: [{ name: 'Excel workbook', extensions: ['xlsx'] }]
    })
    if (pick.canceled || !pick.filePath) return { ok: false, cancelled: true, errors: [] }
    const file = /\.xlsx$/i.test(pick.filePath) ? pick.filePath : pick.filePath + '.xlsx'
    try {
      await writeFile(file, await reportWorkbook(r.report, basename(projectDir ?? 'project'), auth.who)) // step 44: the session's name
      auth.note('report_export', `${r.report.window.label} → ${basename(file)} (${r.report.oee.total} parts)`)
      return { ok: true, file }
    } catch (err) {
      return { ok: false, errors: [`could not write ${file}: ${(err as Error).message}`] }
    }
  })

  // step 42 · N08 Export CSV: the screen makes the text, main asks where and writes it (the screens never pass a path)
  const CsvArgs = z.object({ name: z.string().regex(/^[\w.-]{1,80}$/), text: z.string().max(64 * 1024 * 1024) })
  ipcMain.handle(IPC.saveCsv, async (e, payload: unknown): Promise<ProjectExportResult> => {
    if (!trusted(e) || !win) return { ok: false, errors: ['DENIED'] }
    const p = CsvArgs.safeParse(payload)
    if (!p.success) return { ok: false, errors: ['BAD_REQUEST'] }
    const pick = await dialog.showSaveDialog(win, {
      title: 'Export CSV',
      defaultPath: joinPath(projectDir ?? app.getPath('documents'), p.data.name),
      filters: [{ name: 'CSV (comma separated)', extensions: ['csv'] }]
    })
    if (pick.canceled || !pick.filePath) return { ok: false, cancelled: true, errors: [] }
    const file = /\.csv$/i.test(pick.filePath) ? pick.filePath : pick.filePath + '.csv'
    try {
      await writeFile(file, p.data.text, 'utf8')
      return { ok: true, file }
    } catch (err) {
      return { ok: false, errors: [`could not write ${file}: ${(err as Error).message}`] }
    }
  })
  ipcMain.handle(IPC.projectImport, async (e): Promise<ProjectImportResult> => {
    if (!trusted(e) || !win) return { ok: false, errors: ['DENIED'] }
    const pick = await dialog.showOpenDialog(win, {
      title: 'Import tags',
      defaultPath: projectDir ?? app.getPath('documents'),
      properties: ['openFile'],
      filters: [{ name: 'Excel or CSV', extensions: ['xlsx', 'csv'] }, ...SHEETS]
    })
    const file = pick.filePaths[0]
    if (pick.canceled || !file) return { ok: false, cancelled: true, errors: [] }
    try {
      const r = await importTags(file)
      return { ok: true, file, tags: r.tags, errors: r.errors }
    } catch (err) {
      return { ok: false, errors: [`could not read ${basename(file)}: ${(err as Error).message}`] }
    }
  })

  // ---------------------------------------------------------------- step 44 · N10 Admin: login, users, audit
  const Cred = z.object({ name: z.string().max(64), password: z.string().max(256) })
  ipcMain.handle(IPC.authState, async (e) => (trusted(e) ? auth.state() : { user: null, setup: false, problem: 'DENIED' }))
  ipcMain.handle(IPC.authSetup, async (e, payload: unknown) => {
    const p = Cred.safeParse(payload)
    return trusted(e) && p.success ? auth.setup(p.data.name, p.data.password) : { ok: false, why: 'DENIED' }
  })
  ipcMain.handle(IPC.authLogin, async (e, payload: unknown) => {
    const p = Cred.safeParse(payload)
    return trusted(e) && p.success ? auth.login(p.data.name, p.data.password) : { ok: false, why: 'DENIED' }
  })
  ipcMain.handle(IPC.authLogout, async (e) => (trusted(e) ? auth.logout() : { user: null, setup: false }))
  ipcMain.handle(IPC.authSign, async (e, payload: unknown) => {
    const p = Cred.extend({ action: ACTIONS_Z }).safeParse(payload)
    return trusted(e) && p.success ? auth.sign(p.data.name, p.data.password, p.data.action) : { ok: false, why: 'DENIED' }
  })
  ipcMain.handle(IPC.authPassword, async (e, payload: unknown) => {
    const p = z.object({ old: z.string().max(256), password: z.string().max(256) }).safeParse(payload)
    return trusted(e) && p.success ? auth.changePassword(p.data.old, p.data.password) : { ok: false, why: 'DENIED' }
  })
  ipcMain.handle(IPC.authUsers, async (e) => (trusted(e) ? auth.list() : { ok: false, why: 'DENIED' }))
  ipcMain.handle(IPC.authSaveUser, async (e, payload: unknown) => {
    const p = z
      .object({
        name: z.string().max(64),
        role: ROLE_Z.optional(),
        password: z.string().max(256).optional(),
        disabled: z.boolean().optional(),
        isNew: z.boolean().optional()
      })
      .safeParse(payload)
    return trusted(e) && p.success ? auth.saveUser(p.data) : { ok: false, why: 'DENIED' }
  })
  ipcMain.handle(IPC.auditList, async (e, payload: unknown) => {
    if (!trusted(e)) return []
    const p = z.object({ user: z.string().max(64).optional(), text: z.string().max(128).optional(), limit: z.number().int().min(1).max(5000).optional() }).safeParse(payload ?? {})
    return auditRows(await studioAudit.lines(), await runtimeAudit(projectDir), p.success ? (p.data as AuditQuery) : {})
  })

  bridge.on('status', (s) => sendTo(win, IPC.runtimeStatus, s))
  bridge.on('state', (s) => sendTo(win, IPC.runtimeState, s))
  bridge.on('event', (ev) => sendTo(win, IPC.runtimeEvent, ev))
  bridge.on('trace', (f) => sendTo(win, IPC.runtimeTrace, f)) // step 42 · N08
}

// ---------------------------------------------------------------- lifecycle
app.whenReady().then(() => {
  // deny every permission request (camera, notifications, …) by default
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
  try {
    alarmHistory = new SqliteAlarmHistory(joinPath(app.getPath('userData'), 'history', 'alarms.sqlite'))
    const record = alarmRecorder((r) => alarmHistory?.add(r))
    bridge.on('event', (ev) => record(ev))
  } catch (err) {
    console.error('alarm history not available:', (err as Error).message) // the app runs on; History / Top 10 stay empty
  }
  const dataDir = process.env.SPM_STUDIO_DATA ?? app.getPath('userData') // step 44: users.json + audit.log
  studioAudit = new StudioAuditFile(joinPath(dataDir, 'audit.log'))
  auth = new AuthCore(argon2Hasher, new UsersFileStore(joinPath(dataDir, 'users.json')), (l) => studioAudit.add(l))
  registerIpc()
  Menu.setApplicationMenu(buildMenu((cmd) => sendTo(win, IPC.menuCommand, cmd), isDev))
  createWindow()
  bridge.start()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  bridge.stop()
  alarmHistory?.close()
  void data.close()
  alarmHistory = null
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
