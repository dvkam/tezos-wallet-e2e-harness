import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ChainVerdict } from '../../scripts/chain-verdict.ts'

// Controls that show the suite can fail. Each one alters an installed SDK file in the isolated
// workspace after the installed-graph check, the way a broken SDK build would differ. A control
// names the check that must then fail in a case, or the error a case must end with, or the cases
// whose observation must differ from an unaltered run of the same lane while their checks still hold.
// A case that fails for another reason, such as a node that is gone, does not count.

// One thing a control must cause: a named check that fails, or a crash with a named error.
export type Witness = { case: string; check: string | RegExp } | { case: string; crash: RegExp }
export type Control = {
  about: string
  file: string
  // Each lane ships different code. Exactly one alternative must match, exactly once.
  alternatives: { find: string; replace: string }[]
  mustFail: readonly Witness[]
  // Needs --baseline <report of an unaltered run of the same lane>.
  mustDiffer?: readonly string[]
}
// Taquito refuses the send before the case can check anything, so the case ends with this error.
const gasExhausted = /^TezosOperationError: .*\bgas_exhausted\.operation\b/

export const controls: Record<string, Control> = {
  'preapply-errors-ignored': {
    about: 'Taquito no longer throws when the preapply result holds errors, so it injects operations the node already refused',
    file: 'node_modules/@taquito/taquito/dist/taquito.umd.js',
    alternatives: [{
      find: "throw new TezosOperationError(errors, 'Error occurred during validation simulation of operation', opResponse);",
      replace: 'void errors;'
    }],
    // A batch always estimates first, and the estimate rejects a failing item on its own. Only a single
    // call with explicit limits relies on the preapply answer, so batch.failing-item cannot witness this.
    mustFail: [{ case: 'failwith.payloads', check: 'fail_string with explicit limits: Taquito refuses to send it' }]
  },
  'gas-buffer-negative': {
    about: 'Gas estimates come out 500 units below what the operation consumes',
    file: 'node_modules/@taquito/taquito/dist/taquito.umd.js',
    alternatives: [{ find: 'this.MILLIGAS_BUFFER = 100 * 1000;', replace: 'this.MILLIGAS_BUFFER = -500 * 1000;' }],
    mustFail: ['origination.contract', 'call.entrypoint', 'estimate.vs-actual'].map(id => ({ case: id, crash: gasExhausted }))
  },
  'gas-buffer-zero': {
    about: 'Gas estimates lose their margin of 100 units. Operations still apply, so only the comparison with an unaltered run shows it',
    file: 'node_modules/@taquito/taquito/dist/taquito.umd.js',
    alternatives: [{ find: 'this.MILLIGAS_BUFFER = 100 * 1000;', replace: 'this.MILLIGAS_BUFFER = 0;' }],
    mustFail: [],
    mustDiffer: ['origination.contract', 'call.entrypoint', 'estimate.vs-actual']
  },
  'forge-entrypoint-tag': {
    about: 'The local forger loses the one-byte tag of the set_delegate entrypoint',
    file: 'node_modules/@taquito/local-forging/dist/taquito-local-forging.umd.js',
    alternatives: [{ find: "'03': 'set_delegate',", replace: "'03': 'set_delegate_',"}],
    mustFail: [{ case: 'offline.forge-vs-node', check: /^local forge equals the node for all \d+ operations of seed \d+$/ }]
  },
  'pack-int-tag': {
    about: 'PACK writes the wrong tag byte for integers',
    file: 'node_modules/@taquito/michel-codec/dist/taquito-michel-codec.umd.js',
    alternatives: [{ find: 'wr.writeUint8(Tag.Int);', replace: 'wr.writeUint8(Tag.Int + 1);' }],
    mustFail: [{ case: 'offline.pack-vs-node', check: /^local pack equals the node for all \d+ values of seed \d+$/ }]
  }
}

const describeWitness = (witness: Witness) => witness.case + ('crash' in witness ? ' ends with ' + String(witness.crash) : ' fails ' + (typeof witness.check === 'string' ? '"' + witness.check + '"' : String(witness.check)))

export async function applyControl(workspace: string, name: string, table: Record<string, Control> = controls) {
  const control = table[name]
  if (!control) throw new Error('Unknown control: ' + name + '. Known: ' + Object.keys(table).join(', '))
  const file = path.join(workspace, control.file)
  const source = await readFile(file, 'utf8')
  const matching = control.alternatives.filter(option => source.split(option.find).length === 2)
  const [edit] = matching
  if (!edit || matching.length !== 1) throw new Error('Control ' + name + ' does not match ' + control.file + ' exactly once')
  await writeFile(file, source.replace(edit.find, edit.replace))
  return {
    name, about: control.about, file: control.file, find: edit.find, replace: edit.replace,
    mustFail: control.mustFail.map(describeWitness), mustDiffer: control.mustDiffer ?? []
  }
}

type Observations = Record<string, unknown>

// The control worked when every witness in mustFail happened, by the name of the check or the
// error of the crash, and every case named in mustDiffer has another observation than in the
// unaltered baseline run. That a named case failed is not enough: it may have failed because
// the node was gone.
export function judgeControl(name: string, verdict: ChainVerdict, observations?: { run: Observations; baseline?: Observations },
  table: Record<string, Control> = controls) {
  const control = table[name]
  if (!control) throw new Error('Unknown control: ' + name)
  const mustDiffer = control.mustDiffer ?? []
  if (mustDiffer.length && !observations?.baseline) throw new Error('Control ' + name + ' needs --baseline <report of an unaltered run>')
  const failed = new Set(verdict.cases.filter(item => item.status === 'failed' || item.status === 'error').map(item => item.id))
  const happened = (witness: Witness) => {
    const item = verdict.cases.find(entry => entry.id === witness.case)
    if (!item) return false
    if ('crash' in witness) return item.status === 'error' && witness.crash.test(item.error ?? '')
    return item.failedChecks.some(check => typeof witness.check === 'string' ? check === witness.check : witness.check.test(check))
  }
  const missed = control.mustFail.filter(witness => !happened(witness)).map(describeWitness)
  const undetected = mustDiffer.filter(id => observations!.run[id] === undefined || observations!.baseline![id] === undefined ||
    isDeepStrictEqual(observations!.run[id], observations!.baseline![id]))
  const witnesses = control.mustFail.length + mustDiffer.length
  return {
    caught: witnesses > 0 && missed.length === 0 && undetected.length === 0,
    missed, undetected, failed: [...failed],
    // Cases that changed their observation while all their checks still held.
    differedWhilePassing: mustDiffer.filter(id => !undetected.includes(id) && verdict.cases.find(item => item.id === id)?.status === 'passed')
  }
}
