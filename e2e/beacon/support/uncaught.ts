// How a peer reports an error that nothing in its process handled.

/**
 * One line for an uncaught error: its kind, name and message, and where it was created when
 * that is inside an installed package. The place tells two errors with the same text apart;
 * a path inside node_modules is the same in every installation of the same packages.
 */
export function describeUncaught(kind: 'unhandled rejection' | 'uncaught exception', value: unknown) {
  let text: string
  if (value instanceof Error) text = value.name + ': ' + value.message
  else if (typeof value === 'string') text = value
  else { try { text = JSON.stringify(value) ?? String(value) } catch { text = String(value) } }
  const frames = value instanceof Error && typeof value.stack === 'string' ? value.stack.split('\n').slice(1) : []
  const place = /node_modules\/([^\s)]+)/.exec(frames.find(line => line.includes('node_modules/')) ?? '')
  return kind + ': ' + text.replace(/\s+/g, ' ').trim().slice(0, 600) + (place ? ' (from ' + place[1] + ')' : '')
}
