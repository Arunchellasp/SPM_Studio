import { describe, expect, it } from 'vitest'
import type { ProgramFile, TagFile } from '@shared/ipc'
import demoTags from '../../../../../../projects/demo/tags.json'
import demoProgram from '../../../../../../projects/demo/program.json'
import { defaultPick, keyOf, rateText, recordSpec, recordView, statusText, traceProject } from './trace'

const tags = demoTags as unknown as TagFile
const program = demoProgram as unknown as ProgramFile

describe('N08 (step 42): what the screen offers and says', () => {
  it('U-42.11 the demo project: the flow’s steps with their labels, a first pick, Record off with the reason, the status line', () => {
    const tp = traceProject(tags, program)
    expect(tp.signals[0]).toEqual({ kind: 'step', flow: 0, name: `${program.flows[0]!.name}.Step` })
    expect(tp.stepLabel(0, 2)).toBe('s2 closed (Wait input)') // the compiled step table, as the runtime runs it
    expect(tp.stepLabel(0, 3)).toBe('s3 pick (Move)')
    expect(tp.stepLabel(0, 99)).toBe('step 99')
    // a second flow still being drawn (found on the PC): the first keeps its labels, the unfinished one has numbers
    const half = { ...program, flows: [...program.flows, { ...program.flows[0]!, id: 'f2', name: 'S2_Main', edges: [] }] } as ProgramFile
    const tp2 = traceProject(tags, half)
    expect(tp2.stepLabel(0, 2)).toBe('s2 closed (Wait input)')
    expect(tp2.stepLabel(1, 2)).toBe('step 2')
    const first = defaultPick(tp.signals)
    expect(first.map((k) => tp.signals.find((s) => keyOf(s) === k)!.name)).toEqual([
      `${program.flows[0]!.name}.Step`,
      'DO_S1_ClampValve',
      'DI_S1_ClampClosed',
      'DI_S1_ClampOpen',
      'AX_S1_X position'
    ])
    const picked = first.map((k) => tp.signals.find((s) => keyOf(s) === k)!)
    const ui = { trigger: first[1]!, edge: 'falling' as const, level: '', preS: '2', lengthS: '20' }
    expect(recordSpec(ui, picked)).toEqual({ spec: { trigger: { signal: 1, edge: 'falling', level: 0.5 }, preMs: 2000, lengthMs: 20000 } })
    expect(recordSpec({ ...ui, trigger: first[4]!, level: '' }, picked)).toEqual({ why: 'The trigger level must be a number' })
    expect(recordSpec({ ...ui, preS: '25' }, picked)).toEqual({ why: 'Pre-trigger 0 … less than the record length' })
    expect(recordSpec({ ...ui, trigger: '', preS: 'x' }, picked)).toEqual({ why: 'Pre-trigger must be a number of seconds' })
    const ok = recordSpec(ui, picked)
    expect(recordView('online', 'Operator', 5, ok)).toEqual({ enabled: true })
    expect(recordView('online', 'Viewer', 5, ok)).toEqual({ enabled: false, why: 'Your role (Viewer) may not record a trace' })
    expect(recordView('offline', 'Engineer', 5, ok)).toEqual({ enabled: false, why: 'Runtime OFFLINE' })
    expect(recordView('online', 'Engineer', 9, ok)).toEqual({ enabled: false, why: 'At most 8 signals' })
    const spec = 'spec' in ok ? ok.spec : null
    expect(statusText('armed', spec, 'DO_S1_ClampValve', 0, null)).toBe('Armed — waiting for DO_S1_ClampValve ↓ falling')
    expect(statusText('recording', spec, '', 4200, 3000)).toBe('Recording 3.2 s / 20.0 s') // from 2 s before the trigger
    expect(rateText({ samples: 20000, missing: 0, rate: 1000 })).toBe('20,000 samples · 1000 / s · no gaps')
    expect(rateText({ samples: 20000, missing: 12, rate: 998 })).toBe('20,000 samples · 998 / s · 12 missing')
  })
})
