/**
 * Preload: the only bridge between screens and the main process.
 * Exposes a small typed API (window.spm); no Node.js objects leak to the page.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type StudioApi } from '@shared/ipc'

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, v: T): void => cb(v)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: StudioApi = {
  appInfo: () => ipcRenderer.invoke(IPC.appInfo),
  runtime: {
    command: (op, args) => ipcRenderer.invoke(IPC.runtimeCommand, { op, args }),
    onStatus: (cb) => subscribe(IPC.runtimeStatus, cb),
    onState: (cb) => subscribe(IPC.runtimeState, cb),
    onEvent: (cb) => subscribe(IPC.runtimeEvent, cb),
    onTrace: (cb) => subscribe(IPC.runtimeTrace, cb)
  },
  project: {
    open: () => ipcRenderer.invoke(IPC.projectOpen),
    save: (tags) => ipcRenderer.invoke(IPC.projectSave, tags),
    exportTags: (tags) => ipcRenderer.invoke(IPC.projectExport, tags),
    importTags: () => ipcRenderer.invoke(IPC.projectImport),
    saveProgram: (program) => ipcRenderer.invoke(IPC.projectSaveProgram, program),
    build: (download) => ipcRenderer.invoke(IPC.projectBuild, { download }),
    saveRecipe: (recipe) => ipcRenderer.invoke(IPC.projectSaveRecipe, recipe)
  },
  saveCsv: (name, text) => ipcRenderer.invoke(IPC.saveCsv, { name, text }),
  data: {
    info: () => ipcRenderer.invoke(IPC.dataInfo),
    report: (q) => ipcRenderer.invoke(IPC.dataReport, q),
    widgets: (q) => ipcRenderer.invoke(IPC.dataWidgets, q),
    dashboards: () => ipcRenderer.invoke(IPC.dataDashboards),
    saveDashboards: (d) => ipcRenderer.invoke(IPC.dataSaveDashboards, d),
    exportReport: (q) => ipcRenderer.invoke(IPC.dataExport, q)
  },
  auth: {
    state: () => ipcRenderer.invoke(IPC.authState),
    setup: (name, password) => ipcRenderer.invoke(IPC.authSetup, { name, password }),
    login: (name, password) => ipcRenderer.invoke(IPC.authLogin, { name, password }),
    logout: () => ipcRenderer.invoke(IPC.authLogout),
    sign: (name, password, action) => ipcRenderer.invoke(IPC.authSign, { name, password, action }),
    changePassword: (old, password) => ipcRenderer.invoke(IPC.authPassword, { old, password }),
    users: () => ipcRenderer.invoke(IPC.authUsers),
    saveUser: (c) => ipcRenderer.invoke(IPC.authSaveUser, c),
    audit: (q) => ipcRenderer.invoke(IPC.auditList, q)
  },
  alarms: {
    list: (q) => ipcRenderer.invoke(IPC.alarmHistory, q),
    top: (days) => ipcRenderer.invoke(IPC.alarmTop, { days })
  },
  onMenu: (cb) => subscribe(IPC.menuCommand, cb)
}

contextBridge.exposeInMainWorld('spm', api)
