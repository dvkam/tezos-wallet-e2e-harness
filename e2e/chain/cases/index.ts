import type { ChainCase } from '../harness.ts'
import { basicCases } from './basic.ts'

// Order is the order of the report. Add the id to ../case-ids.ts as well.
export const chainCases: ChainCase[] = [
  ...basicCases
]
