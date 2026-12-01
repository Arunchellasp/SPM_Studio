import { beforeEach, describe, expect, it } from 'vitest'
import type { TagFile } from '@shared/ipc'
import demoTags from '../../../../../../projects/demo/tags.json'
import type { FunctionDef } from '@shared/functions'
import { useSequence } from '../../stores/sequence.store'
import { makeStep, stepDef, summary, type FlowNode, type StepParams } from './flow'
import { checkFlow } from './flow.rules'
import { callArgs, parseCallArg, tagsForArg } from './node-schema'
import { fromProgram, toProgram } from './program'

const tags = (demoTags as TagFile).tags
const SEAL: FunctionDef = {
  name: 'SealCycle',
  sig: 'AI:temp, RECIPE|REG|K:seal_ms, DO:heater, K|REG|RECIPE:min_temp',
  doc: 'Heat seal one part',
  file: 'seal'
}

describe('N02 Call nodes (step 45)', () => {
  beforeEach(() => useSequence.getState().reset())

  it('U-45.7 a function from the palette is a Call node: its name as title, one open field per argument, checked like the compiler', () => {
    const id = useSequence.getState().addStep('call', undefined, SEAL)
    const n = useSequence.getState().nodes.find((x) => x.id === id)!
    expect(n).toMatchObject({
      type: 'call',
      selected: true,
      data: { label: 'SealCycle', p: { func: 'SealCycle', args: ['', '', '', ''] } }
    })
    expect(stepDef('call')).toMatchObject({ title: 'Function', op: 'CALL', shape: 'call', icon: 'function' })
    expect(summary('call', n.data.p)).toBe('CALL SealCycle(arg?, arg?, arg?, arg?)') // '?' = open: dashed until filled
    const args = callArgs(SEAL)
    expect(tagsForArg(args[0]!, tags).map((t) => t.name)).toEqual(['AI_Sealer_Temp'])
    expect(tagsForArg(args[2]!, tags).map((t) => t.name)).toEqual(['DO_S1_ClampValve', 'DO_S1_Vacuum', 'DO_S2_HeaterOn'])
    expect(parseCallArg(args[1]!, '1500', tags)).toEqual({ ok: true, value: 1500 })
    expect(parseCallArg(args[2]!, '1', tags)).toEqual({ ok: false, error: 'heater takes DO, not a number' })
    expect(parseCallArg(args[0]!, 'DI_S1_PartPresent', tags)).toEqual({ ok: false, error: 'DI_S1_PartPresent is a DI — temp takes AI' })
    expect(parseCallArg(args[0]!, 'Nope', tags)).toEqual({ ok: false, error: 'no tag Nope in the project' })

    // the rules: an unknown function, a wrong argument (a tag changed kind in N03); open arguments are not listed
    const call = (p: StepParams['call']): FlowNode => ({
      ...makeStep('call', [], { x: 0, y: 96 }, SEAL),
      id: 'seal',
      data: { label: 'SealCycle', p }
    })
    const issues = (p: StepParams['call'], fns: FunctionDef[] = [SEAL]): string[] =>
      checkFlow([call(p)], [], tags, fns)
        .filter((i) => i.rule === 'bad-call')
        .map((i) => i.message)
    expect(issues({ func: 'SealCycle', args: ['', '', '', ''] })).toEqual([])
    expect(issues({ func: 'SealCycle', args: ['AI_Sealer_Temp', 'RP_SealTime', 'DO_S2_HeaterOn', 180] })).toEqual([])
    expect(issues({ func: 'SealCycle', args: ['AI_Sealer_Temp', 'RP_SealTime', 'DI_S1_PartPresent', 180] })).toEqual([
      'SealCycle argument heater: DI_S1_PartPresent is a DI — heater takes DO'
    ])
    expect(issues({ func: 'SealCycle', args: [] }, [])).toEqual(['no function SealCycle in functions/functions.json (no plugins built)'])

    // program.json: the Call keeps its function and arguments both ways
    const p = toProgram([
      {
        name: 'S2',
        station: 'S2',
        autostart: false,
        nodes: [call({ func: 'SealCycle', args: ['AI_Sealer_Temp', 'RP_SealTime', 'DO_S2_HeaterOn', 180] })],
        edges: []
      }
    ])
    expect(p.flows[0]!.nodes[0]).toMatchObject({
      id: 'seal',
      type: 'call',
      p: { func: 'SealCycle', args: ['AI_Sealer_Temp', 'RP_SealTime', 'DO_S2_HeaterOn', 180] }
    })
    const back = fromProgram(p)
    expect(back.errors).toEqual([])
    expect(back.flows[0]!.nodes[0]!.data.p).toEqual({ func: 'SealCycle', args: ['AI_Sealer_Temp', 'RP_SealTime', 'DO_S2_HeaterOn', 180] })
  })
})
