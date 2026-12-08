import { describe, it } from 'vitest'
import { expect } from 'chai'

import * as validate from './validate.js'

const chars = (length: number) => 'a'.repeat(length)

const accepts = (check: () => void) => expect(check).to.not.throw()
const rejects = (check: () => void) => expect(check).to.throw()

describe('validate: limits from the RFCs', function () {
  describe('service name (RFC 6335 5.1, RFC 6763 7)', function () {
    it('accepts a single letter', function () {
      accepts(() => validate.serviceName('_a'))
    })

    it('accepts letters, digits and hyphens', function () {
      accepts(() => validate.serviceName('_Signalk-ws2'))
      accepts(() => validate.serviceName('_1a'))
    })

    it('accepts 15 characters after the underscore', function () {
      accepts(() => validate.serviceName(`_${chars(15)}`))
    })

    it('rejects more than 15 characters', function () {
      rejects(() => validate.serviceName(`_${chars(16)}`))
    })

    it('rejects a lone underscore', function () {
      rejects(() => validate.serviceName('_'))
    })

    it('rejects a name without a letter', function () {
      rejects(() => validate.serviceName('_6000-6063'))
    })

    it('rejects a leading or trailing hyphen', function () {
      rejects(() => validate.serviceName('_-abc'))
      rejects(() => validate.serviceName('_abc-'))
    })

    it('rejects adjacent hyphens', function () {
      rejects(() => validate.serviceName('_a--b'))
    })

    it('rejects other characters', function () {
      for (const name of ['_a_b', '_a b', '_a.b', '_ä']) {
        rejects(() => validate.serviceName(name))
      }
    })
  })

  describe('protocol (RFC 6763 7)', function () {
    it('accepts only _tcp and _udp', function () {
      accepts(() => validate.protocol('_tcp'))
      accepts(() => validate.protocol('_udp'))
      rejects(() => validate.protocol('_sctp'))
    })
  })

  describe('instance and host name (RFC 6763 4.1.1)', function () {
    it('accepts spaces, dots and non-ASCII text', function () {
      accepts(() => validate.label('Dr. Möwe 2'))
    })

    it('accepts 63 bytes and rejects 64', function () {
      accepts(() => validate.label(chars(63)))
      rejects(() => validate.label(chars(64)))
    })

    it('counts bytes, not characters', function () {
      accepts(() => validate.label('ä'.repeat(31)))
      rejects(() => validate.label('ä'.repeat(32)))
    })

    it('rejects every ASCII control character', function () {
      for (let code = 0; code <= 0x1f; code++) {
        rejects(() => validate.label(`a${String.fromCharCode(code)}`))
      }
      rejects(() => validate.label('a\x7f'))
    })
  })

  describe('TXT keys (RFC 6763 6.4)', function () {
    it('rejects an empty key', function () {
      rejects(() => validate.txt({ '': 'value' }))
    })

    it('accepts more than the recommended nine characters', function () {
      accepts(() => validate.txt({ [chars(10)]: 'value' }))
    })

    it('accepts every printable US-ASCII character but "="', function () {
      for (let code = 0x20; code <= 0x7e; code++) {
        const key = String.fromCharCode(code)
        if (key === '=') rejects(() => validate.txt({ [key]: '' }))
        else accepts(() => validate.txt({ [key]: '' }))
      }
    })

    it('rejects characters outside printable US-ASCII', function () {
      for (const key of ['\x1f', '\x7f', 'ä']) {
        rejects(() => validate.txt({ [key]: '' }))
      }
    })
  })

  describe('TXT size (RFC 6763 6.1 and 6.2)', function () {
    it('accepts a "key=value" string of 255 bytes and rejects 256', function () {
      accepts(() => validate.txt({ k: chars(253) }))
      rejects(() => validate.txt({ k: chars(254) }))
    })

    it('applies the same limit to a key without a value', function () {
      accepts(() => validate.txt({ [chars(255)]: true }))
      rejects(() => validate.txt({ [chars(256)]: true }))
    })

    // each entry takes its string plus one length byte
    const entries = (last: number) => ({
      a: chars(253),
      b: chars(253),
      c: chars(253),
      d: chars(253),
      e: chars(253),
      f: chars(last)
    })

    // Stricter than the RFC on purpose: 6.2 only calls records above 1300 bytes
    // "NOT RECOMMENDED", but they no longer fit into a single Ethernet packet
    it('accepts a record of 1300 bytes and rejects 1301', function () {
      accepts(() => validate.txt(entries(17)))
      rejects(() => validate.txt(entries(18)))
    })

    it('counts the length byte of a key without a value', function () {
      accepts(() => validate.txt({ ...entries(15), g: true }))
      rejects(() => validate.txt({ ...entries(16), g: true }))
    })
  })
})
