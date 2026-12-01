import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ProgramFile, ProgramFlow, TagFile } from './ipc'
import { compile, describe as line } from './compile'
import { acceptText, argToken, callSummary, parseSig, readFunctionsFile, type FunctionDef } from './functions'

const ROOT = resolve(__dirname, '../../..')
const tags = JSON.parse(readFileSync(resolve(ROOT, 'projects/demo/tags.json'), 'utf8')) as TagFile
const demo = JSON.parse(readFileSync(resolve(ROOT, 'projects/demo/functions/functions.json'), 'utf8')) as unknown
const SEAL: FunctionDef = {
  name: 'SealCycle',
  sig: 'AI:temp, RECIPE|REG|K:seal_ms, DO:heater, K|REG|RECIPE:min_temp',
  doc: 'Heat seal one part',
  file: 'seal'
}
const flow = (args: (string | number)[], func = 'SealCycle'): ProgramFile => ({
  schema: 'spm.program/1',
  flows: [
    {
      name: 'S2_Seal',
      station: 'S2',
      nodes: [
        { id: 'start', type: 'start', pos: [0, 0] },
        { id: 'seal', type: 'call', pos: [0, 96], p: { func, args } },
        { id: 'end', type: 'end', pos: [0, 192] }
      ],
      edges: [
        ['start', 'seal'],
        ['seal', 'end']
      ]
    } as ProgramFlow
  ]
})
const id = (name: string): number => tags.tags.findIndex((t) => t.name === name)

describe('functions from C plugins (step 45)', () => {
  it('U-45.5 signatures and functions.json: read as spm_rt reads them, refused in its words; the demo file is the plugin’s', () => {
    expect(parseSig(SEAL.sig)).toEqual({
      ok: true,
      args: [
        { name: 'temp', accept: ['AI'] },
        { name: 'seal_ms', accept: ['REG', 'RECIPE', 'K'] },
        { name: 'heater', accept: ['DO'] },
        { name: 'min_temp', accept: ['REG', 'RECIPE', 'K'] }
      ]
    })
    expect(parseSig('')).toEqual({ ok: true, args: [] })
    expect(parseSig('AI temp')).toEqual({ ok: false, error: 'argument 1: KINDS:name expected (e.g. "AI:temp")' })
    expect(parseSig('AI:temp, FLOAT:x')).toEqual({
      ok: false,
      error: 'argument 2: "FLOAT" is not DI, DO, AI, AO, REG, RECIPE, COUNTER, TIMER, ALARM, POINT, AXIS or K'
    }) // = spm_rt
    expect(parseSig('K:a,K:b,K:c,K:d,K:e,K:f,K:g,K:h,K:i')).toEqual({ ok: false, error: 'more than 8 arguments' })
    expect([acceptText(['AI']), acceptText(['REG', 'RECIPE', 'K']), acceptText(['DO', 'AO'])]).toEqual([
      'AI',
      'REG, RECIPE or a number',
      'DO or AO'
    ])
    // the committed demo file is what `spm_rt --functions` wrote from seal.c
    const r = readFunctionsFile(demo)
    expect(r.ok && r.file.functions).toEqual([
      { ...SEAL, doc: 'Heat seal one part: heater on, wait for min_temp, hold seal_ms, heater off' }
    ])
    expect(readFunctionsFile({ schema: 'spm.functions/1', api: 2, functions: [] })).toEqual({
      ok: false,
      error: 'the plugins were built for spm_api 2, this studio has 1 — rebuild them'
    })
    expect(readFunctionsFile({ schema: 'x' })).toEqual({ ok: false, error: 'schema must be "spm.functions/1"' })
    expect(callSummary('SealCycle', ['AI_Sealer_Temp', '', 'DO_S2_HeaterOn'], SEAL)).toBe(
      'CALL SealCycle(AI_Sealer_Temp, seal_ms?, DO_S2_HeaterOn, min_temp?)'
    )
    expect(callSummary('', [])).toBe('CALL function?')
  })

  it('U-45.6 the compiler: a Call → CALL with T:<id> / K:<n> in the signature’s order; every wrong argument in words (= spm_rt’s)', () => {
    const ok = compile(flow(['AI_Sealer_Temp', 'RP_SealTime', 'DO_S2_HeaterOn', 180]), tags, [SEAL])
    expect(ok.ok && ok.rt.flows[0]!.steps[1]).toEqual({
      i: 1,
      src: 'seal',
      op: 'CALL',
      func: 'SealCycle',
      args: [`T:${id('AI_Sealer_Temp')}`, `T:${id('RP_SealTime')}`, `T:${id('DO_S2_HeaterOn')}`, 'K:180'],
      next: 2
    })
    expect(ok.ok && ok.text).toContain(`{"i":1,"src":"seal","op":"CALL","func":"SealCycle","args":["T:${id('AI_Sealer_Temp')}"`)
    const errs = (p: ProgramFile, fns: FunctionDef[] = [SEAL]): string[] => {
      const r = compile(p, tags, fns)
      return r.ok ? [] : r.errors.map(line)
    }
    expect(errs(flow(['AI_Sealer_Temp', 'RP_SealTime', 'DO_S2_HeaterOn', 180]), [])).toEqual([
      'S2_Seal · seal: no function SealCycle — functions/functions.json has none (build the plugins)'
    ])
    expect(errs(flow(['DI_S1_PartPresent', 'RP_SealTime', 'DO_S2_HeaterOn', 180]))).toEqual([
      'S2_Seal · seal: SealCycle argument temp: DI_S1_PartPresent is a DI — it takes AI'
    ])
    expect(errs(flow(['AI_Sealer_Temp', 'RP_SealTime', 1, '']))).toEqual([
      'S2_Seal · seal: SealCycle argument heater takes DO, not a number',
      'S2_Seal · seal: SealCycle argument min_temp is not set'
    ])
    expect(errs(flow(['AI_Sealer_Temp', 'NoSuchTag', 'DO_S2_HeaterOn', 180, 5]))).toEqual([
      'S2_Seal · seal: SealCycle takes 4 arguments (AI:temp, RECIPE|REG|K:seal_ms, DO:heater, K|REG|RECIPE:min_temp), not 5',
      'S2_Seal · seal: SealCycle argument seal_ms: no tag NoSuchTag in tags.json'
    ])
    expect(errs(flow([], ''))).toEqual(['S2_Seal · seal: the function is not chosen'])
    expect(argToken('-2.5', { name: 'k', accept: ['K'] }, 'F', new Map(), [])).toEqual({ ok: true, token: 'K:-2.5' })
  })
})
