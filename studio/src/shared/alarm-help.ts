/**
 * Step 41 · N07 — the rationalization of the alarms the demo machine knows (Improved design › N07 'Selected ·
 * rationalization': cause, consequence, operator action, linked signals). Alarms of ALARM tags get their text from
 * tags.json; a code without an entry says so — the gap is visible instead of hidden.
 */
export interface AlarmHelp {
  cause: string
  consequence: string
  action: string
  signals: string[]
}
export const ALARM_HELP: Record<string, AlarmHelp> = {
  E1202: {
    cause: 'Plasma generator not ready (I1.00 FALSE) while in step s3',
    consequence: 'Part not cleaned; station held — the machine aborts (P1)',
    action: 'Check generator power and gas; press Reset, then Start',
    signals: ['Plasma.Ready', 'Plasma.Power', 'Station.StepTime']
  },
  W0310: {
    cause: 'Glue tank below 20 % (level sensor, station 3)',
    consequence: 'About 30 parts left before dispensing stops',
    action: 'Refill the glue tank at the next part change; the warning clears by itself',
    signals: ['Glue.Level']
  },
  E9001: {
    cause: 'A flow step could not run (a refused move, a missing tag)',
    consequence: 'The machine aborted; the runtime log has the step and the reason',
    action: 'Read the runtime log line for E9001, fix the program, Download, Reset',
    signals: []
  }
}
/** the help of a code; flood test alarms share one entry */
export function helpOf(code: string): AlarmHelp | undefined {
  if (/^F\d{4}$/.test(code))
    return {
      cause: 'The SimCard flood test (N07 › Flood test) raised it',
      consequence: 'None — a test of how the alarm screens read in a flood',
      action: 'Acknowledge; the condition goes by itself after 60 s',
      signals: []
    }
  return ALARM_HELP[code]
}
/** 'Plasma ready … (station 2)' → station 'Station 2' and the message without it */
export function splitStation(text: string): { message: string; station: string } {
  const m = /\s*\(station (\d+)\)\s*$/i.exec(text)
  return m ? { message: text.slice(0, m.index), station: `Station ${m[1]}` } : { message: text, station: '' }
}
