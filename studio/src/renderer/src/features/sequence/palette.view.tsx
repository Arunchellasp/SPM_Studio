import { Icon } from '../../components/icon.view'
import { useProject } from '../../stores/project.store'
import { useSequence } from '../../stores/sequence.store'
import { STEP_DEFS, TERMINAL_DEFS } from './flow'

/** the drag data type: only drops from this palette create nodes */
export const DND_TYPE = 'application/x-spm-node'
/** step 45: a function of the palette is dragged as 'call:<name>' */
export const CALL_PREFIX = 'call:'

/**
 * Node palette (Software implementation › 4b: 'drag a node type onto the canvas → creates node with default params').
 * Drag onto the canvas = at the drop point. Click / Enter = below the lowest node (the keyboard way).
 */
export function NodePalette(): React.JSX.Element {
  const addStep = useSequence((s) => s.addStep)
  return (
    <>
      <ul className="seq-palette" aria-label="Node palette">
        {[...TERMINAL_DEFS.map((d) => ({ ...d, shape: 'terminal', icon: undefined })), ...STEP_DEFS].map((d) => (
          <li key={d.type}>
            <button
              type="button"
              className="seq-pal-item"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(DND_TYPE, d.type)
                e.dataTransfer.effectAllowed = 'move'
              }}
              onClick={() => addStep(d.type)}
              title={`${d.op} — done when: ${d.done}. Drag onto the canvas, or click to add below the last node.`}
            >
              <span className={`seq-pal-shape seq-pal-${d.shape}`} aria-hidden="true">
                {d.icon && <Icon name={d.icon} />}
              </span>
              <span>{d.title}</span>
            </button>
          </li>
        ))}
      </ul>
      <FunctionPalette />
    </>
  )
}

/**
 * Step 45 · the project's functions from C plugins (functions/functions.json, made by spm_rt --functions): one entry
 * each, with its arguments in the tooltip. Drag or click = a Call node with that function, its arguments to fill in.
 */
function FunctionPalette(): React.JSX.Element | null {
  const addStep = useSequence((s) => s.addStep)
  const project = useProject((s) => s.project)
  if (!project) return null
  const fns = project.functions ?? []
  return (
    <div className="seq-functions">
      <p className="seq-pal-head">Functions</p>
      {project.functionsError && (
        <p className="seq-later" role="note">
          {project.functionsError}
        </p>
      )}
      {!fns.length && !project.functionsError && (
        <p className="seq-later" role="note">
          No functions yet — build the plugins in functions/ (build.cmd), then open the project again.
        </p>
      )}
      {fns.length > 0 && (
        <ul className="seq-palette" aria-label="Functions">
          {fns.map((f) => (
            <li key={f.name}>
              <button
                type="button"
                className="seq-pal-item"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(DND_TYPE, CALL_PREFIX + f.name)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onClick={() => addStep('call', undefined, f)}
                title={`CALL ${f.name}(${f.sig}) — ${f.doc} (${f.file}). Drag onto the canvas, or click to add below the last node.`}
              >
                <span className="seq-pal-shape seq-pal-call" aria-hidden="true">
                  <Icon name="function" />
                </span>
                <span>{f.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
