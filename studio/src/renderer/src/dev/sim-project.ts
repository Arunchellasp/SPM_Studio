/**
 * Browser stand-in for window.spm.project (screens running without Electron: web preview, Playwright).
 * 'Open' gives the demo project (projects/demo/tags.json) without a dialog; 'Save' keeps the file in
 * memory with the same formatting as the main process, so 'changed' means the same thing.
 *
 * No Ajv here: Ajv builds its checker with new Function(), which the screens' Content-Security-Policy
 * (script-src 'self', no 'unsafe-eval') blocks — on purpose. The full schema check runs in the main
 * process (project/store.ts); this stand-in only checks the file version. tools/csp-guard.test.ts keeps it so.
 */
import demoTags from '../../../../../projects/demo/tags.json'
import demoFunctions from '../../../../../projects/demo/functions/functions.json' // step 45: what spm_rt --functions wrote
import { readFunctionsFile, type FunctionDef } from '@shared/functions'
import type { MenuCommand, ProgramFile, StudioApi, TagFile } from '@shared/ipc'
import { formatProgramFile } from '@shared/program-file'
import { formatTagFile } from '@shared/tags-file'
import { makeBigProject } from '@shared/big-project'
import { checkTags, issueText } from '@shared/tags-rules'
import { compile, describe as compileLine } from '@shared/compile'
import type { CommandResult } from '@shared/ipc'
import { formatRecipeFile, valueRefusal, type RecipeFile } from '@shared/recipes'
import { recipeGate, type AuthCore } from '@shared/auth'

// step 40: the demo's recipes/*.json, kept here after a save (the browser has no disk)
const demoRecipes = Object.values(
  import.meta.glob('../../../../../projects/demo/recipes/*.json', { eager: true, import: 'default' })
) as RecipeFile[]

/** step 34: the simulator's runtime takes the download (cmd download, like over the WebSocket) */
export type SimDownload = (op: string, args: Record<string, unknown>) => Promise<CommandResult>

/** step 44: with `auth`, the same checks as main (the browser simulator's session); without, a plain stand-in */
export function makeSimProject(command?: SimDownload, auth?: AuthCore): Pick<StudioApi, 'project' | 'onMenu'> {
  // ?project=big in the address → a 1000-tag project (N03 speed test, step 18)
  const big = typeof location !== 'undefined' && new URLSearchParams(location.search).get('project') === 'big'
  const name = big ? 'big-1000' : 'demo'
  let disk = formatTagFile(big ? makeBigProject() : (demoTags as TagFile))
  // step 27: no program.json in the demo folder; a save keeps it here, a later Open reads it back
  let programDisk: string | null = null
  const recipeDisk = new Map<string, string>(big ? [] : demoRecipes.map((r) => [r.id, formatRecipeFile(r)]))
  const fr = readFunctionsFile(demoFunctions)
  const functions: FunctionDef[] = big || !fr.ok ? [] : fr.file.functions // step 45: the demo's SealCycle (C runs only in spm_rt)
  return {
    project: {
      open: async () => ({
        ok: true,
        project: {
          name,
          dir: `(browser) projects/${name}`,
          tags: JSON.parse(disk) as TagFile,
          program: programDisk ? (JSON.parse(programDisk) as ProgramFile) : null,
          recipes: [...recipeDisk.keys()].sort().map((id) => JSON.parse(recipeDisk.get(id)!) as RecipeFile),
          recipeErrors: [],
          functions
        }
      }),
      // step 40: like main — the values against tags.json, then 'write' recipes/<id>.json
      saveRecipe: async (recipe) => {
        if (recipe.schema !== 'spm.recipe/1') return { ok: false, errors: ['schema: must be "spm.recipe/1"'] }
        let gated: { action: string; detail: string }[] = []
        if (auth) {
          const old = recipeDisk.has(recipe.id) ? (JSON.parse(recipeDisk.get(recipe.id)!) as RecipeFile) : null
          const g = recipeGate(old, recipe, auth.current, (n) => auth.takeSignature(n))
          if (!g.ok) {
            auth.note('denied', `save recipe ${recipe.id} — ${g.why}`)
            return { ok: false, errors: [g.why] }
          }
          gated = g.audit
        }
        const tags = (JSON.parse(disk) as TagFile).tags
        for (const v of recipe.versions) {
          const bad = valueRefusal(tags, v.values)
          if (bad) return { ok: false, errors: [`v${v.version}: ${bad.msg}`] }
        }
        const text = formatRecipeFile(recipe)
        const changed = text !== recipeDisk.get(recipe.id)
        recipeDisk.set(recipe.id, text)
        for (const a of gated) auth?.note(a.action, a.detail)
        return { ok: true, changed, file: `(browser) projects/${name}/recipes/${recipe.id}.json` }
      },
      save: async (tags) => {
        if (tags.schema !== 'spm.tags/1') return { ok: false, errors: ['schema: must be "spm.tags/1"'] }
        const denied = auth?.allow('tags:edit', 'save tags.json')
        if (denied) return { ok: false, errors: [denied] }
        const issues = checkTags(tags.tags) // same last gate as main (step 20)
        if (issues.length) return { ok: false, errors: issues.map(issueText) }
        const text = formatTagFile(tags)
        const changed = text !== disk
        disk = text
        auth?.note('save_tags', `${name}/tags.json (${tags.tags.length} tags)`)
        return { ok: true, changed, file: `(browser) projects/${name}/tags.json` }
      },
      // step 22: no files in a browser — export only says where it would go; import returns a fixed
      // 'edited in Excel' sheet: one tag changed, two new, one bad row (for the import preview tests)
      // step 34: like main — compile the SAVED files, 'write' program.rt.json, optionally download
      build: async (download) => {
        const denied = download ? auth?.allow('download', 'build + download') : null // a build only compiles the saved files
        if (denied) return { ok: false, stage: 'project', errors: [denied] }
        if (!programDisk) return { ok: false, stage: 'project', errors: ['no program.json yet — save the flows first'] }
        const c = compile(JSON.parse(programDisk) as ProgramFile, JSON.parse(disk) as TagFile, functions)
        if (!c.ok) return { ok: false, stage: 'compile', errors: c.errors.map(compileLine) }
        const file = `(browser) projects/${name}/program.rt.json`
        if (!download) return { ok: true, rt: c.rt, file, downloaded: false }
        const r = command ? await command('download', { rt: c.rt }) : { ok: false, msg: 'no runtime' }
        if (!r.ok) return { ok: false, stage: 'download', errors: [`the runtime refused: ${r.msg ?? r.err ?? 'no reason given'}`] }
        auth?.note('download', `${name}/program.rt.json · ${c.rt.flows.length} flows · CRC ${c.rt.crc}`)
        return { ok: true, rt: c.rt, file, downloaded: true }
      },
      saveProgram: async (program) => {
        if (program.schema !== 'spm.program/1') return { ok: false, errors: ['schema: must be "spm.program/1"'] }
        const denied = auth?.allow('program:edit', 'save program.json')
        if (denied) return { ok: false, errors: [denied] }
        const text = formatProgramFile(program)
        const changed = text !== programDisk
        programDisk = text
        auth?.note('save_program', `${name}/program.json (${program.flows.length} flows)`)
        return { ok: true, changed, file: `(browser) projects/${name}/program.json` }
      },
      exportTags: async () => ({ ok: true, file: `(browser) projects/${name}/${name}-tags.xlsx` }),
      importTags: async () => {
        const sheet = (JSON.parse(disk) as TagFile).tags.map((t) => (t.name === 'R_S1_Step' ? { ...t, desc: 'Edited in Excel' } : t))
        sheet.push(
          { name: 'R_Excel_1', kind: 'REG', dtype: 'INT', scope: 'S1', init: 1 },
          { name: 'R_Excel_2', kind: 'REG', dtype: 'BOOL', scope: 'S1', init: false }
        )
        return { ok: true, file: '(browser) tags-edited.xlsx', tags: sheet, errors: ["row 24 (R_Bad): column 'more' is not valid JSON"] }
      }
    },
    // no menu bar in a browser
    onMenu: (_cb: (cmd: MenuCommand) => void) => () => {}
  }
}
