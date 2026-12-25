import type { ChainCase } from '../harness.ts'
import { basicCases } from './basic.ts'
import { confirmationCases } from './confirmation.ts'
import { dataCases } from './data.ts'
import { estimationCases } from './estimation.ts'
import { failureCases } from './failures.ts'
import { offlineCases } from './offline.ts'
import { orderingCases } from './ordering.ts'
import { rpcCases } from './rpc.ts'
import { signerCases } from './signers.ts'

// Order is the order of the report. Add the id to ../case-ids.ts as well.
export const chainCases: ChainCase[] = [
  ...basicCases,
  ...failureCases,
  ...estimationCases,
  ...orderingCases,
  ...dataCases,
  ...signerCases,
  ...rpcCases,
  ...confirmationCases,
  ...offlineCases
]
