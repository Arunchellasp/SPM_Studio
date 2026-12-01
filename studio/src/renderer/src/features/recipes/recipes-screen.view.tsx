import { useMemo, useState } from 'react'
import type { ScreenDef } from '../../app/screens'
import { Button } from '../../components/button.view'
import { Card } from '../../components/card.view'
import { Field } from '../../components/field.view'
import { Modal } from '../../components/modal.view'
import { Select } from '../../components/select.view'
import { Table, type Column } from '../../components/table.view'
import { stampOf } from '@shared/io-sim'
import {
  approve,
  byVersion,
  compareRows,
  defaultPair,
  draftOf,
  formatRecipeFile,
  newRecipe,
  recipeTags,
  reject,
  requestApproval,
  saveDraft,
  type CompareRow,
  type RecipeFile,
  type RecipeTag,
  type RecipeValue,
  type RecipeVersion
} from '@shared/recipes'
import { useLive } from '../../stores/live.store'
import { useProject } from '../../stores/project.store'
import { runtimeCommand } from '../../stores/runtime-command'
import { toast } from '../../stores/feedback.store'
import { useUi } from '../../stores/ui.store'
import { approveView, compareTitle, draftFrom, editView, listRows, loadView, parseValue, valueText, type RecipeContext } from './recipes'
import './recipes.css'

/**
 * N06 Recipes (Improved design › N06): the recipes and their versions · Compare vA ↔ vB (changed rows marked,
 * min / max from tags.json, who changed it, what the machine runs now) · the draft's values and its change note ·
 * Save draft · Request approval · Approve / Reject (four eyes) · Load to machine · Export JSON.
 * Step 40: the files are recipes/<id>.json (main writes them); Load sends cmd recipe_load to the runtime.
 */
export function RecipesScreen({ screen }: { screen: ScreenDef }): React.JSX.Element {
  const project = useProject((s) => s.project)
  const openProject = useProject((s) => s.open)
  const recipes = useMemo(() => project?.recipes ?? [], [project])
  const tags = useMemo(() => (project?.tags.tags ?? []) as RecipeTag[], [project])
  const x = useRecipeContext()
  const [sel, setSel] = useState<{ id: string; version: number } | null>(null)
  const [creating, setCreating] = useState(false)
  const rows = listRows(recipes, x.active)
  const pick = sel ?? firstPick(recipes)
  const recipe = recipes.find((r) => r.id === pick?.id)

  if (!project)
    return (
      <div className="n06">
        <h1 className="sr-only-h1">
          {screen.code} {screen.title}
        </h1>
        <Card title="Recipes" className="n06-empty">
          <p>Open a project to see its recipes.</p>
          <Button variant="primary" onClick={() => void openProject()}>
            Open project…
          </Button>
        </Card>
      </div>
    )

  return (
    <div className="n06">
      <h1 className="sr-only-h1">
        {screen.code} {screen.title}
      </h1>
      <Card
        title="Recipes"
        className="n06-list"
        actions={
          <Button
            size="sm"
            variant="quiet"
            onClick={() => setCreating(true)}
            disabled={!editView({ ...emptyRecipe }, x).enabled}
            title={editView({ ...emptyRecipe }, x).why}
          >
            New…
          </Button>
        }
      >
        <ul className="n06-items" aria-label="Recipe versions">
          {rows.map((r) => {
            const selected = pick?.id === r.id && pick.version === r.version
            return (
              <li key={r.key}>
                <button
                  type="button"
                  className={`n06-item n06-st-${r.status.split(' ')[0]}`}
                  aria-pressed={selected}
                  onClick={() => setSel({ id: r.id, version: r.version })}
                  data-testid={`item-${r.id}-v${r.version}`}
                >
                  <span className="n06-item-name">
                    {r.id} {r.title}
                  </span>
                  <span className="n06-item-st">
                    v{r.version} · {r.status}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
        <p className="n06-active" data-testid="active-recipe">
          {x.active
            ? `Machine runs ${x.active.recipe} v${x.active.version} · loaded by ${x.active.by} · ${x.active.at.slice(0, 16)}`
            : 'Machine runs the tags.json defaults'}
        </p>
      </Card>
      {recipe && pick ? (
        <RecipeCard
          key={`${recipe.id}@${pick.version}`}
          recipe={recipe}
          version={pick.version}
          tags={tags}
          x={x}
          onPick={(v) => setSel({ id: recipe.id, version: v })}
        />
      ) : (
        <Card title="Compare" className="n06-compare">
          <p>No recipes yet — New… makes the first one from the defaults of the RECIPE tags.</p>
        </Card>
      )}
      {creating && (
        <NewRecipeDialog
          tags={tags}
          recipes={recipes}
          onClose={(id) => {
            setCreating(false)
            if (id) setSel({ id, version: 1 })
          }}
        />
      )}
    </div>
  )
}
/** what the screen shows first: the first recipe's work version (draft / waiting) or its newest released one */
function firstPick(recipes: readonly RecipeFile[]): { id: string; version: number } | null {
  const r = [...recipes].sort((a, b) => a.id.localeCompare(b.id))[0]
  if (!r) return null
  const [, work] = defaultPair(r, null)
  return work !== undefined ? { id: r.id, version: work } : null
}
const emptyRecipe: RecipeFile = { schema: 'spm.recipe/1', id: '', title: '', versions: [] }

function useRecipeContext(): RecipeContext {
  const link = useLive((s) => s.status.link)
  const machine = useLive((s) => s.machine)
  const active = useLive((s) => s.recipe)
  const role = useUi((s) => s.userRole)
  return { link, machine, role, active }
}
const user = (): string => useUi.getState().userName
const now = (): string => stampOf(new Date())

/** one recipe: compare two versions; the right one is the work side (a draft is edited there) */
function RecipeCard({
  recipe,
  version,
  tags,
  x,
  onPick
}: {
  recipe: RecipeFile
  version: number
  tags: RecipeTag[]
  x: RecipeContext
  onPick: (v: number) => void
}): React.JSX.Element {
  const saveRecipe = useProject((s) => s.saveRecipe)
  const values = useLive((s) => s.state.values)
  const chosen = byVersion(recipe, version)
  // a 'New draft from vN' that is not saved yet lives here until Save draft
  const [unsaved, setUnsaved] = useState<RecipeVersion | null>(null)
  const b = unsaved ?? chosen
  const [aVer, setAVer] = useState<number | undefined>(() => baseFor(recipe, b, x.active))
  const a = aVer !== undefined ? byVersion(recipe, aVer) : undefined
  const editing = b?.status === 'draft' && editView(recipe, x).enabled
  const [texts, setTexts] = useState<Record<string, string>>(() => textsOf(b))
  const [note, setNote] = useState(b?.status === 'draft' ? (b.note ?? '') : '')
  const [dialog, setDialog] = useState<'approve' | 'reject' | 'load' | null>(null)
  const ids = useMemo(() => new Map(tags.map((t, i) => [t.name, i])), [tags])

  const parsed = Object.fromEntries(
    Object.entries(texts).map(
      ([n, t]) =>
        [
          n,
          parseValue(
            t,
            tags.find((x2) => x2.name === n)
          )
        ] as const
    )
  )
  const typed: Record<string, RecipeValue> = Object.fromEntries(Object.entries(parsed).flatMap(([n, p]) => (p.ok ? [[n, p.value]] : [])))
  const shownB: RecipeVersion | undefined = b && editing ? { ...b, values: { ...b.values, ...typed } } : b
  const rows = compareRows(tags, a, shownB)
  const typeErrors = Object.entries(parsed).filter(([, p]) => !p.ok)

  async function persist(r: RecipeFile, done: string): Promise<boolean> {
    const ok = await saveRecipe(r)
    if (ok) toast(done, 'done')
    return ok
  }
  async function onSaveDraft(): Promise<void> {
    if (!b || typeErrors.length) return
    const res = saveDraft(recipe, tags, { ...b.values, ...typed }, note, user(), now())
    if (!res.ok) return void toast(res.why, 'error', 6000)
    if (await persist(res.recipe, `${recipe.id} draft saved`)) {
      setUnsaved(null)
      onPick(draftOf(res.recipe)!.version)
    }
  }
  async function onRequest(): Promise<void> {
    if (!b) return
    const res = requestApproval(recipe, tags, b.version)
    if (!res.ok) return void toast(res.why, 'error', 6000)
    await persist(res.recipe, `${recipe.id} v${b.version} waits for approval`)
  }
  function onExport(): void {
    const blob = new Blob([formatRecipeFile(recipe)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${recipe.id}.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  const cols: Column<CompareRow>[] = [
    {
      key: 'name',
      header: 'Parameter',
      width: 230,
      align: 'left',
      render: (r) => <span title={tags.find((t) => t.name === r.name)?.desc}>{r.name}</span>
    },
    { key: 'unit', header: 'Unit', width: 70, align: 'left', render: (r) => r.unit },
    { key: 'a', header: a ? `v${a.version}` : '—', width: 110, align: 'right', render: (r) => valueText(r.a) },
    {
      key: 'b',
      header: b ? `v${b.version}` : '—',
      width: 150,
      align: 'right',
      render: (r) =>
        editing ? (
          <input
            className={`n06-cell${parsed[r.name] && !parsed[r.name]!.ok ? ' n06-cell-bad' : ''}`}
            aria-label={`${r.name} in v${b!.version}`}
            inputMode="decimal"
            value={texts[r.name] ?? ''}
            onChange={(e) => setTexts({ ...texts, [r.name]: e.target.value })}
          />
        ) : (
          valueText(r.b)
        ),
      cellState: (r) => (r.bad ? 'fault' : r.changed ? 'warn' : 'normal')
    },
    { key: 'min', header: 'Min', width: 90, align: 'right', render: (r) => r.min ?? '' },
    { key: 'max', header: 'Max', width: 90, align: 'right', render: (r) => r.max ?? '' },
    { key: 'by', header: 'Changed by', width: 160, align: 'left', render: (r) => r.by },
    {
      key: 'now',
      header: 'Machine now',
      width: 120,
      align: 'right',
      render: (r) => {
        const v = values[String(ids.get(r.name))]
        return <span data-testid={`now-${r.name}`}>{v === undefined ? '—' : valueText(v as RecipeValue)}</span>
      }
    }
  ]
  const ev = editView(recipe, x)
  const av = approveView(b, x)
  const lv = loadView(recipe, b, x)
  const versions = [...recipe.versions].sort((p, q) => q.version - p.version)
  const noteMissing = editing && !note.trim()
  const unsavedEdits = !!b && editing && (!!unsaved || note.trim() !== b.note || Object.entries(typed).some(([n, v]) => b.values[n] !== v))

  return (
    <Card title={compareTitle(recipe, a, b, x.active)} className="n06-compare">
      <div className="n06-pick">
        <Select
          label="Compare with"
          value={a ? String(a.version) : ''}
          placeholder="—"
          options={versions
            .filter((v) => v.version !== b?.version)
            .map((v) => ({ value: String(v.version), label: `v${v.version} · ${v.status}` }))}
          onChange={(e) => setAVer(e.target.value ? Number(e.target.value) : undefined)}
        />
        <p className="n06-meta" data-testid="version-meta">
          {b && metaText(b)}
        </p>
      </div>
      <Table
        label="Compare"
        columns={cols}
        rows={rows}
        rowKey={(r) => r.name}
        rowState={(r) => (r.bad ? 'fault' : r.changed ? 'warn' : 'normal')}
        fill
      />
      {editing ? (
        <Field
          label="Change note (required)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          error={noteMissing ? 'Say what changed and why' : undefined}
          block
        />
      ) : (
        <p className="n06-note">
          <b>Change note:</b> {b?.note || '—'}
        </p>
      )}
      <div className="n06-acts">
        {b?.status === 'draft' && (
          <>
            <Button
              size="lg"
              disabled={!ev.enabled || noteMissing || typeErrors.length > 0}
              title={ev.why ?? (typeErrors[0] ? `${typeErrors[0][0]}: ${(typeErrors[0][1] as { why: string }).why}` : undefined)}
              onClick={() => void onSaveDraft()}
            >
              Save draft
            </Button>
            <Button
              size="lg"
              variant="primary"
              disabled={!ev.enabled || unsavedEdits}
              title={unsavedEdits ? 'Save the draft first' : ev.why}
              onClick={() => void onRequest()}
            >
              Request approval
            </Button>
          </>
        )}
        {b?.status === 'pending' && (
          <>
            <Button size="lg" variant="primary" disabled={!av.enabled} title={av.why} onClick={() => setDialog('approve')}>
              Approve…
            </Button>
            <Button size="lg" disabled={!av.enabled} title={av.why} onClick={() => setDialog('reject')}>
              Reject…
            </Button>
          </>
        )}
        {b?.status === 'released' && (
          <>
            <Button size="lg" variant="primary" disabled={!lv.enabled} title={lv.why} onClick={() => setDialog('load')}>
              Load to machine
            </Button>
            <Button
              size="lg"
              disabled={!ev.enabled || !!draftOf(recipe)}
              title={draftOf(recipe) ? `v${draftOf(recipe)!.version} is the draft — change that one` : ev.why}
              onClick={() => {
                const d = draftFrom(recipe, b, user(), now())
                setUnsaved(d)
                setTexts(textsOf(d))
                setNote('')
                setAVer(b.version)
              }}
            >
              New draft from v{b.version}
            </Button>
          </>
        )}
        <Button size="lg" onClick={onExport}>
          Export JSON
        </Button>
      </div>
      <p className="n06-hint" data-testid="recipe-hint">
        {b?.status === 'released'
          ? (lv.why ?? 'Load writes these values into the runtime (only while the program is not running).')
          : b?.status === 'pending'
            ? (av.why ?? 'Another person approves (four eyes).')
            : (ev.why ?? 'A released version never changes: a change is a new draft, approved by another person.')}
      </p>
      {dialog === 'approve' && b && <ApproveDialog recipe={recipe} v={b} onClose={() => setDialog(null)} />}
      {dialog === 'reject' && b && <RejectDialog recipe={recipe} v={b} x={x} onClose={() => setDialog(null)} />}
      {dialog === 'load' && b && <LoadDialog recipe={recipe} v={b} tags={tags} values={values} ids={ids} onClose={() => setDialog(null)} />}
    </Card>
  )
}
/** the left side of the compare: for a draft / waiting version its base (the active or newest released one), else the version before */
function baseFor(r: RecipeFile, b: RecipeVersion | undefined, active: RecipeContext['active']): number | undefined {
  if (!b) return undefined
  if (b.status !== 'released') {
    const [base] = defaultPair(r, active)
    if (base !== undefined && base !== b.version) return base
  }
  return [...r.versions].filter((v) => v.version < b.version).sort((p, q) => q.version - p.version)[0]?.version
}
const textsOf = (v: RecipeVersion | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(v?.values ?? {}).map(([n, x]) => [n, typeof x === 'boolean' ? String(x) : String(x)]))
function metaText(v: RecipeVersion): string {
  const s = `v${v.version} · ${v.status === 'pending' ? 'waiting for approval' : v.status} · by ${v.by} ${v.at.slice(0, 16)}`
  if (v.approved_by) return `${s} · approved by ${v.approved_by} ${v.approved_at?.slice(0, 16) ?? ''}`
  if (v.rejected) return `${s} · rejected by ${v.rejected.by}: ${v.rejected.why}`
  return s
}

function ApproveDialog({ recipe, v, onClose }: { recipe: RecipeFile; v: RecipeVersion; onClose: () => void }): React.JSX.Element {
  const saveRecipe = useProject((s) => s.saveRecipe)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [why, setWhy] = useState<string | undefined>()
  const ok = async (): Promise<void> => {
    // step 44: the approver signs (main checks name + password and the role, once); then the release is saved
    const four = approve(recipe, v.version, name, 'Admin', now())
    if (!four.ok) return setWhy(four.why)
    const s = await window.spm.auth.sign(name, password, 'recipe:approve')
    setPassword('')
    if (!s.ok) return setWhy(s.why)
    const res = approve(recipe, v.version, s.user.name, s.user.role, now())
    if (!res.ok) return setWhy(res.why)
    if (await saveRecipe(res.recipe)) {
      toast(`${recipe.id} v${v.version} released — signed by ${s.user.name}`, 'done')
      onClose()
    }
  }
  return (
    <Modal
      title={`Approve ${recipe.id} v${v.version}`}
      onClose={onClose}
      actions={
        <>
          <Button size="xl" onClick={onClose}>
            Cancel
          </Button>
          <Button size="xl" variant="primary" disabled={!name.trim() || !password} onClick={() => void ok()}>
            Approve
          </Button>
        </>
      }
    >
      <p>
        Written by {v.by}: “{v.note}”. Four eyes: the approver is another person — an Admin — and signs with their own name and
        password.
      </p>
      <Field label="Approved by" value={name} autoComplete="off" onChange={(e) => setName(e.target.value)} block />
      <Field
        label="Approver’s password"
        type="password"
        value={password}
        autoComplete="off"
        onChange={(e) => setPassword(e.target.value)}
        error={why}
        block
      />
    </Modal>
  )
}
function RejectDialog({
  recipe,
  v,
  x,
  onClose
}: {
  recipe: RecipeFile
  v: RecipeVersion
  x: RecipeContext
  onClose: () => void
}): React.JSX.Element {
  const saveRecipe = useProject((s) => s.saveRecipe)
  const [why, setWhy] = useState('')
  const [err, setErr] = useState<string | undefined>()
  const ok = async (): Promise<void> => {
    const res = reject(recipe, v.version, user(), x.role, why, now())
    if (!res.ok) return setErr(res.why)
    if (await saveRecipe(res.recipe)) {
      toast(`${recipe.id} v${v.version} back to draft`, 'done')
      onClose()
    }
  }
  return (
    <Modal
      title={`Reject ${recipe.id} v${v.version}`}
      onClose={onClose}
      actions={
        <>
          <Button size="xl" onClick={onClose}>
            Cancel
          </Button>
          <Button size="xl" variant="primary" onClick={() => void ok()}>
            Reject
          </Button>
        </>
      }
    >
      <Field label="Why (the author reads it)" value={why} onChange={(e) => setWhy(e.target.value)} error={err} block />
    </Modal>
  )
}
function LoadDialog({
  recipe,
  v,
  tags,
  values,
  ids,
  onClose
}: {
  recipe: RecipeFile
  v: RecipeVersion
  tags: RecipeTag[]
  values: Record<string, unknown>
  ids: Map<string, number>
  onClose: () => void
}): React.JSX.Element {
  const ok = async (): Promise<void> => {
    const r = await runtimeCommand('recipe_load', { recipe: recipe.id, version: v.version, values: v.values, user: user() })
    if (r.ok) toast(`${recipe.id} v${v.version} loaded`, 'done')
    onClose()
  }
  const names = recipeTags(tags)
    .map((t) => t.name)
    .filter((n) => n in v.values)
  return (
    <Modal
      title={`Load ${recipe.id} v${v.version}`}
      onClose={onClose}
      actions={
        <>
          <Button size="xl" onClick={onClose}>
            Cancel
          </Button>
          <Button size="xl" variant="primary" onClick={() => void ok()}>
            Load
          </Button>
        </>
      }
    >
      <p>The runtime takes these values now; the next cycle runs with them. The load is audited.</p>
      <table className="n06-preview" aria-label={`Load ${recipe.id} v${v.version}`}>
        <thead>
          <tr>
            <th>Parameter</th>
            <th>Machine now</th>
            <th>After load</th>
          </tr>
        </thead>
        <tbody>
          {names.map((n) => {
            const cur = values[String(ids.get(n))] as RecipeValue | undefined
            return (
              <tr key={n} className={cur !== v.values[n] ? 'n06-diff' : undefined}>
                <td>{n}</td>
                <td>{valueText(cur)}</td>
                <td>{valueText(v.values[n])}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Modal>
  )
}
function NewRecipeDialog({
  tags,
  recipes,
  onClose
}: {
  tags: RecipeTag[]
  recipes: RecipeFile[]
  onClose: (id?: string) => void
}): React.JSX.Element {
  const saveRecipe = useProject((s) => s.saveRecipe)
  const [id, setId] = useState('')
  const [title, setTitle] = useState('')
  const [err, setErr] = useState<string | undefined>()
  const ok = async (): Promise<void> => {
    const res = newRecipe(id.trim(), title, tags, recipes, user(), now())
    if (!res.ok) return setErr(res.why)
    if (await saveRecipe(res.recipe)) {
      toast(`${res.recipe.id} made (v1 draft with the defaults)`, 'done')
      onClose(res.recipe.id)
    }
  }
  return (
    <Modal
      title="New recipe"
      onClose={() => onClose()}
      actions={
        <>
          <Button size="xl" onClick={() => onClose()}>
            Cancel
          </Button>
          <Button size="xl" variant="primary" onClick={() => void ok()}>
            Make
          </Button>
        </>
      }
    >
      <Field label="Name (file name)" value={id} onChange={(e) => setId(e.target.value)} error={err} block />
      <Field label="Title" value={title} onChange={(e) => setTitle(e.target.value)} block />
      <p className="n06-hint">v1 starts as a draft with the default of every RECIPE tag in tags.json.</p>
    </Modal>
  )
}
