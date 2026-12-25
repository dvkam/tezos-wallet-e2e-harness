import { fileURLToPath } from 'node:url'
import { execFileTimed } from './timed-exec.ts'
const { stdout } = await execFileTimed('python3', [fileURLToPath(new URL('./desktop_artifact.py', import.meta.url)), ...process.argv.slice(2)], { env: process.env, timeout: 30_000 })
process.stdout.write(stdout)
