// 2026-12-03 · 1.0.0 通用并发队列：encode 串行编码 / photo 分析复用，零第三方依赖。
// 用法：const queue = createQueue(1); await queue.run(() => doSomething())。
// 任务抛出的错误原样传给调用方，不会中断队列中的其他任务。

/** 队列对外暴露的能力。 */
export interface TaskQueue {
  /** 排队执行一个任务；结果 / 异常与任务本身保持一致。 */
  run<T>(task: () => Promise<T>): Promise<T>
  /** 当前正在执行的任务数。 */
  readonly active: number
  /** 当前等待执行的任务数。 */
  readonly waiting: number
}

/** 把并发数归一化为 >= 1 的整数；非法值按 1 处理。 */
function normalizeConcurrency(value: number): number {
  if (!Number.isFinite(value)) return 1
  const n = Math.floor(value)
  return n >= 1 ? n : 1
}

/**
 * 创建并发队列。
 * - concurrency = 1 时严格串行（隐藏渲染窗口的 executeJavaScript 不能并发）；
 * - 任务按调用顺序启动，先完成的任务先释放名额；
 * - 单个任务同步抛错 / 异步 reject 都只会影响它自己的 Promise。
 */
export function createQueue(concurrency: number): TaskQueue {
  const limit = normalizeConcurrency(concurrency)
  let active = 0
  const waiters: Array<() => void> = []

  /** 在有空余名额时按顺序启动等待中的任务。 */
  const next = (): void => {
    while (active < limit && waiters.length > 0) {
      const start = waiters.shift()
      if (!start) return
      active += 1
      start()
    }
  }

  function run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        let pending: Promise<T>
        try {
          pending = Promise.resolve(task())
        } catch (err) {
          // 任务同步抛错：立即释放名额，继续跑后面的任务
          active -= 1
          reject(err)
          next()
          return
        }
        pending.then(
          (value) => {
            active -= 1
            resolve(value)
            next()
          },
          (err) => {
            active -= 1
            reject(err)
            next()
          }
        )
      }
      waiters.push(start)
      next()
    })
  }

  return {
    run,
    get active(): number {
      return active
    },
    get waiting(): number {
      return waiters.length
    }
  }
}
