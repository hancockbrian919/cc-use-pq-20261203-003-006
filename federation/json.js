import { Fault } from './contract.js'

function malformed() {
  return new Fault(400, 'MALFORMED_JSON', '请求需要无重复字段的 UTF-8 JSON')
}

const numberPattern = /-?(?:0|[1-9][0-9]*)/y
const spaces = /[\t\n\r ]*/y
const stringPattern = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[a-fA-F0-9]{4}))*"/y

class Reader {
  constructor(source) {
    this.source = source
    this.index = 0
  }

  take(pattern) {
    pattern.lastIndex = this.index
    const match = pattern.exec(this.source)
    if (!match) {
      throw malformed()
    }
    this.index = pattern.lastIndex
    return match[0]
  }

  skip() {
    this.take(spaces)
  }

  symbol(symbol) {
    this.skip()
    if (this.source[this.index] === symbol) {
      this.index++
      return true
    }
    return false
  }

  object(depth) {
    const object = {}
    if (this.symbol('}')) {
      return object
    }
    do {
      this.skip()
      const key = JSON.parse(this.take(stringPattern))
      if (Object.hasOwn(object, key) || !this.symbol(':')) {
        throw malformed()
      }
      Object.defineProperty(object, key, {
        value: this.value(depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      })
      if (this.symbol('}')) {
        return object
      }
    } while (this.symbol(','))
    throw malformed()
  }

  array(depth) {
    const array = []
    if (this.symbol(']')) {
      return array
    }
    do {
      array.push(this.value(depth + 1))
      if (this.symbol(']')) {
        return array
      }
    } while (this.symbol(','))
    throw malformed()
  }

  value(depth) {
    if (depth > 24) {
      throw malformed()
    }
    this.skip()
    const character = this.source[this.index]
    switch (character) {
      case '{':
        this.index++
        return this.object(depth)
      case '[':
        this.index++
        return this.array(depth)
      case '"':
        return JSON.parse(this.take(stringPattern))
      case 't':
        return this.literal('true', true)
      case 'f':
        return this.literal('false', false)
      case 'n':
        return this.literal('null', null)
      default: {
        const value = Number(this.take(numberPattern))
        if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
          throw malformed()
        }
        return value
      }
    }
  }

  literal(token, value) {
    if (!this.source.startsWith(token, this.index)) {
      throw malformed()
    }
    this.index += token.length
    return value
  }

  parse() {
    const value = this.value(0)
    this.skip()
    if (this.index !== this.source.length) {
      throw malformed()
    }
    return value
  }
}

export function decodeJson(bytes) {
  let source
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw malformed()
  }
  return new Reader(source).parse()
}
