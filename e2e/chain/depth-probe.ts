import { describeError } from './errors.ts'
import { sdk } from './sdk.ts'

// One synchronous decode or encode of a deeply nested value, in its own process. Some Taquito
// versions take exponential time on deep input, and a synchronous call cannot be timed out from
// inside the process that makes it. offline.depth-limits starts this file and kills it after a limit.

const [operation, countText, baseHex = ''] = process.argv.slice(2)
const count = Number(countText)
const uint32 = (value: number) => value.toString(16).padStart(8, '0')

// `count` sequences inside each other: the innermost one sits `count - 1` levels below the root.
let nestedHex = '0200000000'
for (let index = 1; index < count; index++) nestedHex = '02' + uint32(nestedHex.length / 2) + nestedHex

let result: unknown
try {
  if (operation === 'unpack') {
    sdk.michelCodec.unpackDataBytes({ bytes: '05' + nestedHex })
    result = 'ok'
  } else if (operation === 'parse') {
    await sdk.localForging.localForger.parse(baseHex + uint32(nestedHex.length / 2) + nestedHex)
    result = 'ok'
  } else if (operation === 'pack') {
    let value: unknown[] = []
    for (let index = 1; index < count; index++) value = [value]
    result = sdk.michelCodec.packDataBytes(value as never).bytes === '05' + nestedHex ? 'ok' : 'different bytes'
  } else {
    throw new Error('Unknown operation ' + operation)
  }
} catch (error) {
  const { class: name, message } = describeError(error, { exactMessage: true })
  result = { class: name, message }
}
console.log(JSON.stringify(result))
