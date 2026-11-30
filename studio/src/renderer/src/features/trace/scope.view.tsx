import { useEffect, useRef, useState } from 'react'
import type uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import type { TraceSignal } from '@shared/trace'
import { laneColor } from './trace'

/**
 * The scope of N08: one lane per signal, stacked (Improved design › N08: Step · ClampOut · Plasma.Ready · Robot.Busy),
 * all on the same time axis (s from the trigger), one cursor for all (uPlot sync). BOOL lanes and steps are drawn as
 * steps; analog values as lines. The trigger is the red line at 0.
 * uPlot is loaded when the scope is first shown (it measures the screen at load — not in the unit tests' jsdom).
 */
let UPlot: typeof uPlot | null = null
/** a canvas cannot read CSS variables: the axis text in the theme's secondary grey */
const AXIS_INK = '#6B7785'
export function Scope({
  signals,
  x,
  y,
  triggered,
  label
}: {
  signals: readonly TraceSignal[]
  x: number[]
  y: number[][]
  triggered: boolean
  label: string
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const plots = useRef<uPlot[]>([])
  const trig = useRef(triggered)
  const keys = signals.map((s) => s.name).join('|')
  const [ready, setReady] = useState(!!UPlot)
  useEffect(() => {
    if (UPlot) return
    void import('uplot').then((m) => {
      UPlot = m.default
      setReady(true)
    })
  }, [])

  // build the lanes when the signals change
  useEffect(() => {
    const el = box.current
    if (!el || !UPlot) return
    const uPlot = UPlot
    const sync = uPlot.sync(`n08-${Math.random()}`)
    const width = Math.max(300, el.clientWidth - 8)
    const laneH = Math.max(70, Math.min(160, Math.floor((el.clientHeight - 40) / Math.max(1, signals.length))))
    plots.current = signals.map((s, i) => {
      const host = document.createElement('div')
      host.className = 'n08-lane'
      host.dataset.testid = `lane-${i}`
      const name = document.createElement('span')
      name.className = 'n08-lane-name'
      name.style.color = laneColor(i)
      name.textContent = s.name
      host.appendChild(name)
      el.appendChild(host)
      const stepped = s.kind === 'step' || (s.kind === 'tag' && s.bool)
      const bool = s.kind === 'tag' && s.bool
      const last = i === signals.length - 1
      return new uPlot(
        {
          width,
          height: laneH + (last ? 30 : 0),
          legend: { show: false },
          cursor: { sync: { key: sync.key }, drag: { x: false, y: false } },
          scales: { x: { time: false }, y: bool ? { range: [-1 / 5, 6 / 5] } : { auto: true } },
          axes: [
            {
              show: last,
              stroke: AXIS_INK,
              grid: { stroke: 'rgba(128,128,128,.15)' },
              values: (_u, v) => v.map((t) => `${t.toFixed(t % 1 ? 1 : 0)} s`)
            },
            {
              size: 64,
              stroke: AXIS_INK,
              grid: { stroke: 'rgba(128,128,128,.15)' },
              ...(bool ? { splits: () => [0, 1], values: (_u: uPlot, v: number[]) => v.map((b) => (b ? 'TRUE' : 'FALSE')) } : {})
            }
          ],
          series: [
            {},
            { label: s.name, stroke: laneColor(i), width: 2, ...(stepped ? { paths: uPlot.paths.stepped!({ align: 1 }) } : {}) }
          ],
          hooks: {
            draw: [
              (u) => {
                if (!trig.current) return
                const cx = u.valToPos(0, 'x', true)
                if (cx < u.bbox.left || cx > u.bbox.left + u.bbox.width) return
                const c = u.ctx
                c.save()
                c.strokeStyle = '#D3312B'
                c.lineWidth = 2
                c.setLineDash([4, 3])
                c.beginPath()
                c.moveTo(cx, u.bbox.top)
                c.lineTo(cx, u.bbox.top + u.bbox.height)
                c.stroke()
                c.restore()
              }
            ]
          }
        },
        [[], []],
        host
      )
    })
    const ro = new ResizeObserver(() => {
      const w = Math.max(300, el.clientWidth - 8)
      plots.current.forEach((p) => p.setSize({ width: w, height: p.height }))
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      plots.current.forEach((p) => p.destroy())
      plots.current = []
      el.querySelectorAll('.n08-lane').forEach((n) => n.remove())
    }
    // the lanes depend on the signals only (keys); the data comes below
  }, [keys, ready]) // eslint-disable-line react-hooks/exhaustive-deps

  // new data (and whether the trigger line is drawn)
  useEffect(() => {
    trig.current = triggered
    plots.current.forEach((p, i) => p.setData([x, y[i] ?? []]))
  }, [x, y, triggered, ready])

  return (
    <div className="n08-scope" data-testid="scope" data-points={x.length}>
      {triggered && (
        <div className="n08-trigtag" data-testid="trigger-at">
          {label}
        </div>
      )}
      <div className="n08-plots" ref={box} />
    </div>
  )
}
