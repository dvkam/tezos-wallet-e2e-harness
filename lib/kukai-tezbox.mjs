import { sandboxChain } from '../src/sandbox-chain.ts'

export const kukaiTezboxOrigin = 'http://127.0.0.1:18732'
export const kukaiTezboxRpc = kukaiTezboxOrigin + '/kukai'
export const kukaiTezboxKind = 'tezbox-source-variant'

function replaceExactly(source, original, replacement) {
  if (source.split(original).length !== 2) throw new Error('Unexpected Kukai variant input')
  return source.replace(original, replacement)
}

export const kukaiTezboxOverlay = {
  'src/environments/environment.prod.ts': source => replaceExactly(source, 'export const CONSTANTS: Constants = _CONSTANTS;', `export const CONSTANTS: Constants = {
  ..._CONSTANTS,
  NAME: ${JSON.stringify(sandboxChain.name)},
  NETWORK: ${JSON.stringify(sandboxChain.name)},
  MAINNET: false,
  NODE_URL: [${JSON.stringify(kukaiTezboxRpc)}],
  API_URL: ${JSON.stringify(kukaiTezboxRpc + '/indexer')},
  OBJKT_URL: ${JSON.stringify(kukaiTezboxRpc + '/indexer/graphql')},
  BLOCK_EXPLORER_URL: ${JSON.stringify(kukaiTezboxRpc)},
  ASSETS: {}
};`),
  'src/app/components/misc/uri-handler/uri-handler.component.ts': source => replaceExactly(source,
    '    } else if (!this.isBlocked()) {\n      switch (message.type) {',
    `    } else if (!this.isBlocked()) {
      if ([BeaconMessageType.PermissionRequest, BeaconMessageType.OperationRequest].includes(message.type)) {
        const rpc = CONSTANTS.NODE_URL[0];
        const [chain, genesis] = await Promise.all(['/chains/main/chain_id', '/chains/main/blocks/0/hash'].map(async endpoint => {
          const response = await fetch(rpc + endpoint, { redirect: 'error', signal: AbortSignal.timeout(5000) });
          if (!response.ok) throw new Error('Tezbox chain proof failed');
          return response.json();
        }));
        if (message.network?.rpcUrl !== rpc || chain !== ${JSON.stringify(sandboxChain.id)} || genesis !== ${JSON.stringify(sandboxChain.genesis)}) {
          await this.beaconService.rejectOnNetwork(message);
          return;
        }
      }
      switch (message.type) {`),
  'src/app/services/operation/operation.service.ts': source => {
    const start = source.indexOf('  postRpc(')
    const end = source.indexOf('  getRpc(', start)
    if (start < 0 || end < 0) throw new Error('Unexpected Kukai postRpc implementation')
    return source.slice(0, start) + replaceExactly(source.slice(start, end),
      "if (c > Math.max(3, this.nodeURL.length) - 2 || !(error?.name === 'HttpErrorResponse')) {",
      "if (path === 'injection/operation') throw error;\n        if (c > Math.max(3, this.nodeURL.length) - 2 || !(error?.name === 'HttpErrorResponse')) {") + source.slice(end)
  }
}
