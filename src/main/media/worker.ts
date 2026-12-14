import { jobs } from './jobs'

const port = process.parentPort
port.on('message', async ({ data }) => {
  const { id, task, args } = data
  try {
    if (!Object.hasOwn(jobs, task)) throw new Error('未知图片任务')
    const run = jobs[task as keyof typeof jobs] as (...args: unknown[]) => Promise<unknown>
    port.postMessage({ id, result: await run(...args) })
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
})
