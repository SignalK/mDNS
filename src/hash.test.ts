import { describe, it } from 'vitest'
import { expect } from 'chai'
import { hash } from './hash.js'

const stringify = hash.stringify

describe('hash', function () {
  describe('stringify()', function () {
    it('should hash objects whose keys differ only in case the same', function () {
      expect(hash({ toString: true, Z: true })).to.equal(hash({ tostring: true, z: true }))
      expect(hash({ B: 1, a: 2 })).to.equal(hash({ b: 1, A: 2 }))
      expect(hash({ B: 1, a: 2 })).to.not.equal(hash({ b: 2, A: 1 }))
    })

    it('should handle objects with their own toString or valueOf', function () {
      expect(() => hash({ toString: true, valueOf: null })).to.not.throw()
      expect(hash({ toString: true })).to.not.equal(hash({ valueOf: true }))
    })

    it('should handle arrays of primitives', function () {
      const input = ['foo', 'bar', 1, 2, true, false]
      const expected = '["foo","bar",1,2,true,false]'

      expect(stringify(input)).to.equal(expected)
    })

    it('should handle arrays of arrays of primitives', function () {
      const input = [
        ['foo', 'bar'],
        [1, 2],
        [true, false]
      ]
      const expected = '[["foo","bar"],[1,2],[true,false]]'

      expect(stringify(input)).to.equal(expected)
    })

    it('should handle objects & sort keys', function () {
      const input = { foo: 'bar', eggs: 'ham' }
      const expected = '{"eggs":"ham","foo":"bar"}'

      expect(stringify(input)).to.equal(expected)
    })

    it('should handle nested objects', function () {
      const input = { foo: 'bar', baz: { eggs: 'ham' } }
      const expected = '{"baz":{"eggs":"ham"},"foo":"bar"}'

      expect(stringify(input)).to.equal(expected)
    })

    it('should not break on null and co', function () {
      const input = [0, null, undefined]
      const expected = '[0,null,]'

      expect(stringify(input)).to.equal(expected)
    })

    it('should handle buffers', function () {
      const input = Buffer.from('123')
      const expected = '{"type":"Buffer","data":[49,50,51]}'

      expect(stringify(input)).to.equal(expected)
    })
  })

  describe('.hash()', function () {
    it('should make are string arguments lowercase', function () {
      const str_A = 'UPPERCASE'
      const str_B = 'uppercase'

      expect(hash(str_A)).to.equal(hash(str_B))
    })

    it('should be deterministic with objects', function () {
      const obj_A = { foo: 'bar', ham: 'eggs' }
      const obj_B = { ham: 'eggs', foo: 'bar' }

      expect(hash(obj_A)).to.equal(hash(obj_B))
    })

    it('should treat object keys case-insensitively', function () {
      const obj_A = { foo: 'bar', hAm: 'eggs' }
      const obj_B = { FOO: 'bar', HaM: 'eggs' }

      expect(hash(obj_A)).to.equal(hash(obj_B))
    })

    it('should work with buffers too', function () {
      expect(hash('foo', Buffer.from('123'))).to.equal(hash('foo', Buffer.from('123')))
    })
  })
})
