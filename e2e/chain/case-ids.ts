// The cases a lane must run to pass. The verdict reads this list, not the registry, so
// removing a case from a run cannot make the run pass.
export const chainCaseIds = [
  'transfer.implicit',
  'reveal.explicit',
  'origination.contract',
  'call.entrypoint',
  'view.onchain',
  'batch.mixed',
  'delegation.set-unset'
] as const
