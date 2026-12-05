import fs from 'node:fs/promises'
import os from 'node:os'

const minimumGiB = 4
const minimumBytes = minimumGiB * 1024 ** 3

async function wslHostMount() {
  const drive = (process.env.WALLET_WSL_HOST_DRIVE ?? 'C').toUpperCase()
  if (!/^[A-Z]$/.test(drive)) throw new Error('WALLET_WSL_HOST_DRIVE must be a Windows drive letter, e.g. C')
  const mounts = await fs.readFile('/proc/self/mountinfo', 'utf8')
  for (const line of mounts.split('\n')) {
    const [local, remote = ''] = line.split(' - ')
    const [, , , root, mount] = local.split(' ')
    const [type, source, options = ''] = remote.split(' ')
    const driveSource = drive + ':'
    if (root !== '/' || !['drvfs', '9p'].includes(type)) continue
    if (source?.toUpperCase().startsWith(driveSource) ||
      type === '9p' && options.toUpperCase().includes('ANAME=DRVFS;PATH=' + driveSource)) {
      return mount.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    }
  }
  throw new Error('Cannot check free space on Windows drive ' + drive + ': under WSL; mount that drive before running')
}

export async function ensureDiskSpace(directories) {
  const locations = directories.map(directory => ({ directory, label: directory }))
  if (/microsoft|wsl/i.test(os.release())) {
    const directory = await wslHostMount()
    locations.push({ directory, label: 'Windows host drive at ' + directory })
  }
  for (const { directory, label } of locations) {
    const { bavail, bsize } = await fs.statfs(directory)
    const free = bavail * bsize
    if (free < minimumBytes) {
      throw new Error('Not enough free space on ' + label + ': ' + (free / 1024 ** 3).toFixed(2) +
        ' GiB available; at least ' + minimumGiB + ' GiB required before installing')
    }
  }
}
