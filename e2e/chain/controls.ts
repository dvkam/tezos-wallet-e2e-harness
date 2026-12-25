import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ChainVerdict } from '../../scripts/chain-verdict.ts'

// Controls that show the suite can fail. Each one alters an installed SDK file in the isolated
// workspace after the installed-graph check, the way a broken SDK build would differ. A control
// names the cases that must then fail, or the cases whose observation must differ from an
// unaltered run of the same lane while their checks still hold.

type Control = {
  about: string
  file: string
  // Each lane ships different code. Exactly one alternative must match, exactly once.
  alternatives: { find: string; replace: string }[]
  mustFail: readonly string[]
  // Needs --baseline <report of an unaltered run of the same lane>.
  mustDiffer?: readonly string[]
}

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
    mustFail: ['failwith.payloads']
  },
  'gas-buffer-negative': {
    about: 'Gas estimates come out 500 units below what the operation consumes',
    file: 'node_modules/@taquito/taquito/dist/taquito.umd.js',
    alternatives: [{ find: 'this.MILLIGAS_BUFFER = 100 * 1000;', replace: 'this.MILLIGAS_BUFFER = -500 * 1000;' }],
    mustFail: ['origination.contract', 'call.entrypoint', 'estimate.vs-actual']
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
    mustFail: ['offline.forge-vs-node']
  },
  'pack-int-tag': {
    about: 'PACK writes the wrong tag byte for integers',
    file: 'node_modules/@taquito/michel-codec/dist/taquito-michel-codec.umd.js',
    alternatives: [{ find: 'wr.writeUint8(Tag.Int);', replace: 'wr.writeUint8(Tag.Int + 1);' }],
    mustFail: ['offline.pack-vs-node']
  }
}

export async function applyControl(workspace: string, name: string) {
  const control = controls[name]
  if (!control) throw new Error('Unknown control: ' + name + '. Known: ' + Object.keys(controls).join(', '))
  const file = path.join(workspace, control.file)
  const source = await readFile(file, 'utf8')
  const matching = control.alternatives.filter(option => source.split(option.find).length === 2)
  const [edit] = matching
  if (!edit || matching.length !== 1) throw new Error('Control ' + name + ' does not match ' + control.file + ' exactly once')
  await writeFile(file, source.replace(edit.find, edit.replace))
  return {
    name, about: control.about, file: control.file, find: edit.find, replace: edit.replace,
    mustFail: control.mustFail, mustDiffer: control.mustDiffer ?? []
  }
}

type Observations = Record<string, unknown>

// The control worked when every case named in mustFail failed, and every case named in
// mustDiffer has another observation than in the unaltered baseline run.
export function judgeControl(name: string, verdict: ChainVerdict, observations?: { run: Observations; baseline?: Observations }) {
  const control = controls[name]
  if (!control) throw new Error('Unknown control: ' + name)
  const mustDiffer = control.mustDiffer ?? []
  if (mustDiffer.length && !observations?.baseline) throw new Error('Control ' + name + ' needs --baseline <report of an unaltered run>')
  const failed = new Set(verdict.cases.filter(item => item.status === 'failed' || item.status === 'error').map(item => item.id))
  const missed = control.mustFail.filter(id => !failed.has(id))
  const undetected = mustDiffer.filter(id => observations!.run[id] === undefined || observations!.baseline![id] === undefined ||
    isDeepStrictEqual(observations!.run[id], observations!.baseline![id]))
  const witnesses = control.mustFail.length + mustDiffer.length
  return {
    caught: witnesses > 0 && missed.length === 0 && undetected.length === 0 && (control.mustFail.length === 0 || verdict.status === 'chain-failed'),
    missed, undetected, failed: [...failed],
    // Cases that changed their observation while all their checks still held.
    differedWhilePassing: mustDiffer.filter(id => !undetected.includes(id) && verdict.cases.find(item => item.id === id)?.status === 'passed')
  }
}
