import { useEffect, useRef, useState } from 'react'
import type { EChartsType } from 'echarts'

/**
 * One ECharts chart (N09). ECharts is loaded with the first chart (not in the unit tests' jsdom); the option is set as
 * given — data.ts builds it. data-points says how many values the chart holds (for the tests).
 */
let EC: typeof import('echarts') | null = null
export function EChart({
  option,
  height = 260,
  label
}: {
  option: Record<string, unknown>
  height?: number
  label: string
}): React.JSX.Element {
  const el = useRef<HTMLDivElement>(null)
  const chart = useRef<EChartsType | null>(null)
  const [ready, setReady] = useState(!!EC)
  useEffect(() => {
    if (EC) return
    void import('echarts').then((m) => {
      EC = m
      setReady(true)
    })
  }, [])
  useEffect(() => {
    if (!ready || !el.current || !EC) return
    const c = EC.init(el.current, undefined, { renderer: 'canvas' })
    chart.current = c
    const ro = new ResizeObserver(() => c.resize())
    ro.observe(el.current)
    return () => {
      ro.disconnect()
      c.dispose()
      chart.current = null
    }
  }, [ready])
  useEffect(() => {
    chart.current?.setOption(option, true)
  }, [option, ready])
  const series = (option.series as { data?: unknown[] }[] | undefined) ?? []
  return <div ref={el} className="n09-chart" style={{ height }} role="img" aria-label={label} data-points={series[0]?.data?.length ?? 0} />
}
