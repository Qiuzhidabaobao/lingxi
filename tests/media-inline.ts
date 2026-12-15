// Node's Electron fixture has no utilityProcess. Run the same jobs through a structured clone.
import { jobs } from '../src/main/media/jobs'

export async function runMedia(task: keyof typeof jobs, ...args: unknown[]) {
  const job = jobs[task] as (...input:unknown[])=>Promise<unknown>
  return structuredClone(await job(...args))
}
