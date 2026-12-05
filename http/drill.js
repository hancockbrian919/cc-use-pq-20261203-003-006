// 演练控制：在不改变协议与真实签名的前提下，注入核验/业务时延、按车道挂起工作，
// 以及在事务已办结后丢弃回信，用来复现“受理但回信未达”和三级压力。
export class DrillController {
  constructor() {
    this.holds = new Map() // lane -> { promise, resolve }
    this.dropOnce = new Set() // 仅丢弃一次的 messageId
    this.dropAlways = new Set() // 持续丢弃的 messageId
  }

  hold(lane) {
    if (!this.holds.has(lane)) {
      let resolve
      const promise = new Promise(resolveValue => { resolve = resolveValue })
      this.holds.set(lane, { promise, resolve })
    }
    return this.holds.get(lane)
  }

  release(lane) {
    const hold = this.holds.get(lane)
    if (hold) {
      hold.resolve()
      this.holds.delete(lane)
    }
  }

  releaseAll() {
    for (const lane of [...this.holds.keys()]) {
      this.release(lane)
    }
  }

  dropReplyOnce(messageId) {
    this.dropOnce.add(messageId)
  }

  dropReplies(messageIds) {
    for (const id of Array.isArray(messageIds) ? messageIds : [messageIds]) {
      this.dropAlways.add(id)
    }
  }

  clearDrops() {
    this.dropOnce.clear()
    this.dropAlways.clear()
  }

  shouldDropReply(messageId) {
    if (this.dropAlways.has(messageId)) {
      return true
    }
    return this.dropOnce.delete(messageId)
  }

  async beforeVerify(delayMs) {
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
    const hold = this.holds.get('verify')
    if (hold) {
      await hold.promise
    }
  }

  async beforeWork(lane, delayMs) {
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
    const hold = this.holds.get(lane)
    if (hold) {
      await hold.promise
    }
  }

  snapshot() {
    return {
      holds: [...this.holds.keys()],
      dropOnce: [...this.dropOnce],
      dropAlways: [...this.dropAlways],
    }
  }
}
