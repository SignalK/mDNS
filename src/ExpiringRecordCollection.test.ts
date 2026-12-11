import { describe, it, vi } from 'vitest'
import { withDone } from './test-mocks.js'
import * as chai from 'chai'
import { expect } from 'chai'
import sinon from 'sinon'
import sinonChai from 'sinon-chai'
import 'sinon-chai'
chai.use(sinonChai)
import { PTRRecord, ResourceRecord, SRVRecord, TXTRecord } from './ResourceRecord.js'
import { QueryRecord } from './QueryRecord.js'
import { RecordCollection } from './RecordCollection.js'
import { RType } from './constants.js'

import { ExpiringRecordCollection } from './ExpiringRecordCollection.js'

vi.useFakeTimers()

describe('ExpiringRecordCollection', function () {
  // SRV_1 & SRV_2 are related (same name, type) and will have the same namehash
  // PTR is a shared, non-unique record type
  const SRV_1 = new SRVRecord({ name: 'SRV', target: 'something', ttl: 10 })
  const SRV_2 = new SRVRecord({ name: 'SRV', target: 'different', ttl: 20 })
  const TXT = new TXTRecord({ name: 'TXT', ttl: 10 })
  const PTR = new PTRRecord({ name: 'PTR', ttl: 10 })

  describe('#has()', () => {
    it('should return true if collection already has record and no time has past', () => {
      const collection = new ExpiringRecordCollection([TXT])
      expect(collection.has(TXT)).to.be.true
    })

    it('should return false if it does not have record', () => {
      const collection = new ExpiringRecordCollection([TXT])
      expect(collection.has(TXT)).to.be.true
      vi.advanceTimersByTime(5000)
      expect(collection.has(PTR)).to.be.false
    })
  })

  describe('#add()', function () {
    it('should add record and #_schedule timers', function () {
      const collection = new ExpiringRecordCollection()
      sinon.stub(collection, '_schedule')

      collection.add(PTR)

      expect(collection.size).to.equal(1)
      expect(collection._schedule).to.have.been.calledOnce
    })

    it('should updating existing record', function () {
      const collection = new ExpiringRecordCollection()
      sinon.stub(collection, '_schedule')

      collection.add(PTR)
      collection.add(PTR)

      expect(collection.size).to.equal(1)
    })

    it('should setToExpire instead of adding if TTL=0', function () {
      const zero = new SRVRecord({ name: 'TTL=0', ttl: 0 })
      const collection = new ExpiringRecordCollection()
      sinon.stub(collection, 'setToExpire')

      collection.add(zero)

      expect(collection.size).to.equal(0)
      expect(collection.setToExpire).to.have.been.calledOnce
    })
  })

  describe('#addEach()', function () {
    it('should add each record', () => {
      const collection = new ExpiringRecordCollection()
      collection.addEach([TXT, PTR])

      expect(collection.has(TXT)).to.be.true
      expect(collection.has(PTR)).to.be.true
    })
  })

  describe('#hasAddedWithin()', function () {
    it('should be false if record does not exist yet', () => {
      const collection = new ExpiringRecordCollection([PTR])
      vi.advanceTimersByTime(5000)
      expect(collection.hasAddedWithin(TXT, 1)).to.be.false
    })

    it('should be true if has been added in range', () => {
      const collection = new ExpiringRecordCollection([PTR])
      vi.advanceTimersByTime(5000)

      expect(collection.hasAddedWithin(PTR, 6)).to.be.true
    })

    it("should be false if hasn't been added in range", () => {
      const collection = new ExpiringRecordCollection([PTR])
      vi.advanceTimersByTime(5000)

      expect(collection.hasAddedWithin(PTR, 4)).to.be.false
    })
  })

  describe('#get()', function () {
    it('should return undefined if record does not exist', () => {
      const collection = new ExpiringRecordCollection([PTR])
      vi.advanceTimersByTime(3000)
      expect(collection.get(TXT)).to.be.undefined
    })

    it('should return clone of record with adjusted TTL', () => {
      const collection = new ExpiringRecordCollection([PTR])
      vi.advanceTimersByTime(3000)

      const clone = collection.get(PTR)

      expect(clone).to.not.equal(PTR)
      expect(clone?.ttl).to.equal(7)
    })
  })

  describe('#delete()', function () {
    it('should remove record', function () {
      const collection = new ExpiringRecordCollection([TXT])
      collection.delete(TXT)

      expect(collection.size).to.equal(0)
    })

    it('should remove record id from related group set', () => {
      const collection = new ExpiringRecordCollection([SRV_1, SRV_2])
      collection.delete(SRV_1)
      vi.advanceTimersByTime(3000)

      expect(collection.size).to.equal(1)
      expect((collection as any)._related[SRV_1.namehash].size).to.equal(1)
    })

    it('should do nothing if collection does not have record', function () {
      const collection = new ExpiringRecordCollection()
      collection.delete(SRV_1)

      expect(collection.size).to.equal(0)
    })

    it(
      'should emit "expired" event with record',
      withDone((done) => {
        const collection = new ExpiringRecordCollection([PTR])

        collection.on('expired', (result) => {
          expect(result).to.equal(PTR)
          done()
        })

        collection.delete(PTR)
      })
    )
  })

  describe('#clear()', function () {
    it('should clear all timers and records', function () {
      const collection = new ExpiringRecordCollection([TXT, PTR])
      collection.clear()

      expect(collection.size).to.equal(0)
    })
  })

  describe('#setToExpire()', function () {
    it('should clear timers and delete in 1s', () => {
      const collection = new ExpiringRecordCollection([PTR])

      collection.setToExpire(PTR)
      vi.advanceTimersByTime(3000)

      expect(collection.size).to.equal(0)
    })

    it('should do nothing if it does not have the record', () => {
      const collection = new ExpiringRecordCollection([PTR])

      collection.setToExpire(TXT)
      vi.advanceTimersByTime(1000)

      expect(collection.size).to.equal(1)
    })

    it('should not clear existing delete timers', () => {
      const collection = new ExpiringRecordCollection([PTR])

      collection.setToExpire(PTR)

      vi.advanceTimersByTime(500)
      collection.setToExpire(PTR) // should NOT reset timer to 1s
      vi.advanceTimersByTime(500) // delete should have fired
      expect(collection.size).to.equal(0)
    })

    it('should delete in 1s after all reissue timers have fired', () => {
      const record = new PTRRecord({ name: 'PTR', PTRDName: 'late', ttl: 100 })
      const collection = new ExpiringRecordCollection([record])

      vi.advanceTimersByTime(97_500) // past the reissue at 95-97% of the TTL
      collection.setToExpire(record)
      vi.advanceTimersByTime(1000)

      expect(collection.has(record)).to.be.false
    })

    it('should expire a goodbye that arrives late in the TTL', () => {
      const record = new PTRRecord({ name: 'PTR', PTRDName: 'late', ttl: 100 })
      const goodbye = new PTRRecord({ name: 'PTR', PTRDName: 'late', ttl: 0 })
      const collection = new ExpiringRecordCollection([record])

      vi.advanceTimersByTime(97_500)
      collection.add(goodbye)
      vi.advanceTimersByTime(1000)

      expect(collection.has(record)).to.be.false
    })

    it('should expire a record again after it was re-added', () => {
      const collection = new ExpiringRecordCollection([PTR])

      collection.setToExpire(PTR)
      vi.advanceTimersByTime(500)
      collection.add(PTR) // heard again: back to its full TTL
      vi.advanceTimersByTime(1000)
      expect(collection.has(PTR)).to.be.true

      collection.setToExpire(PTR)
      vi.advanceTimersByTime(1000)
      expect(collection.has(PTR)).to.be.false
    })
  })

  describe('#flushRelated()', function () {
    it('should expire related records added > 1s ago', () => {
      const collection = new ExpiringRecordCollection([SRV_1, TXT, PTR])
      sinon.stub(collection, 'setToExpire')

      vi.advanceTimersByTime(2000)
      collection.flushRelated(SRV_2)

      expect(collection.setToExpire).to.have.been.calledWith(SRV_1)
    })

    it('should not expire records added < 1s ago', () => {
      const collection = new ExpiringRecordCollection([SRV_1, TXT, PTR])
      sinon.stub(collection, 'setToExpire')

      vi.advanceTimersByTime(500)
      collection.flushRelated(SRV_2)

      expect(collection.setToExpire).to.not.have.been.called
    })

    it('should a record should not flush itself', () => {
      const collection = new ExpiringRecordCollection([SRV_1, TXT, PTR])
      sinon.stub(collection, 'setToExpire')

      vi.advanceTimersByTime(2000)
      collection.flushRelated(TXT)

      expect(collection.setToExpire).to.not.have.been.called
    })

    it('should expire related records in 1s late in their TTL', () => {
      const old = new SRVRecord({ name: 'SRV', target: 'old', ttl: 100 })
      const replacement = new SRVRecord({ name: 'SRV', target: 'new', ttl: 100 })
      const collection = new ExpiringRecordCollection([old])

      vi.advanceTimersByTime(97_500) // past the reissue at 95-97% of the TTL
      collection.flushRelated(replacement)
      collection.add(replacement)
      vi.advanceTimersByTime(1000)

      expect(collection.has(old)).to.be.false
      expect(collection.has(replacement)).to.be.true
    })

    it('should *not* flush with non-unique records', () => {
      const collection = new ExpiringRecordCollection([SRV_1, TXT, PTR])
      sinon.stub(collection, 'setToExpire')

      collection.flushRelated(PTR)

      expect(collection.setToExpire).to.not.have.been.called
    })
  })

  describe('#toArray()', function () {
    it('should return array of its records', () => {
      const expiringRecordCollection = new ExpiringRecordCollection([TXT])
      expect(expiringRecordCollection.toArray()).to.eql([TXT])
      vi.advanceTimersByTime(10_000)
    })
  })

  describe('#hasConflictWith()', () => {
    it('should return true if collection has a conflicting record', function () {
      const collection = new ExpiringRecordCollection([SRV_1])
      expect(collection.hasConflictWith(SRV_2)).to.be.true
    })

    it('should return false if collection has no conflicting records', function () {
      const collection = new ExpiringRecordCollection([SRV_1])
      expect(collection.hasConflictWith(TXT)).to.be.false
    })

    it('should not let a record to conflict with itself', function () {
      const collection = new ExpiringRecordCollection([SRV_1])
      expect(collection.hasConflictWith(SRV_1)).to.be.false
    })

    it('should always return false when given non-unique a record', function () {
      const collection = new ExpiringRecordCollection([SRV_1])
      expect(collection.hasConflictWith(PTR)).to.be.false
    })

    it('should not count a conflicting record heard from this host', function () {
      const collection = new ExpiringRecordCollection()
      collection.add(SRV_1, true)
      expect(collection.hasConflictWith(SRV_2)).to.be.false
    })

    it('should count it once another host sends it too', function () {
      const collection = new ExpiringRecordCollection()
      collection.add(SRV_1, true)
      collection.add(SRV_1)
      expect(collection.hasConflictWith(SRV_2)).to.be.true
    })

    it('should count a record from another host beside one from this host', function () {
      const collection = new ExpiringRecordCollection()
      collection.add(SRV_1, true)
      collection.add(new SRVRecord({ name: 'SRV', target: 'third', ttl: 10 }))
      expect(collection.hasConflictWith(SRV_2)).to.be.true
    })
  })

  describe('#expectedAnswers()', function () {
    const question = new QueryRecord({ name: 'SRV', qtype: RType.SRV })

    it('should return the records that answer the question', () => {
      const collection = new ExpiringRecordCollection([SRV_1, SRV_2, TXT])
      const answers = collection.expectedAnswers(question, new RecordCollection())

      expect(answers.map((record) => record.hash)).to.have.members([SRV_1.hash, SRV_2.hash])
    })

    it('should take every record of the name for an ANY question', () => {
      const collection = new ExpiringRecordCollection([SRV_1, SRV_2, TXT])
      const any = new QueryRecord({ name: 'SRV', qtype: RType.ANY })

      const answers = collection.expectedAnswers(any, new RecordCollection())

      expect(answers.map((record) => record.hash)).to.have.members([SRV_1.hash, SRV_2.hash])
    })

    it('should leave out known answers with at least half their TTL left', () => {
      const collection = new ExpiringRecordCollection([SRV_1, SRV_2])
      const known = new RecordCollection([
        new SRVRecord({ name: 'SRV', target: 'something', ttl: 5 })
      ])

      const answers = collection.expectedAnswers(question, known)

      expect(answers.map((record) => record.hash)).to.eql([SRV_2.hash])
    })

    it('should keep known answers with less than half their TTL left', () => {
      const collection = new ExpiringRecordCollection([SRV_1])
      const known = new RecordCollection([
        new SRVRecord({ name: 'SRV', target: 'something', ttl: 4 })
      ])

      const answers = collection.expectedAnswers(question, known)

      expect(answers.map((record) => record.hash)).to.eql([SRV_1.hash])
    })
  })

  describe('#expectAnswer()', function () {
    // long enough TTLs that the records do not run out in these tests
    const SRV_LONG = new SRVRecord({ name: 'SRV', target: 'something', ttl: 120 })
    const PTR_LONG = new PTRRecord({ name: 'PTR', PTRDName: 'something', ttl: 4500 })

    // a browser's first queries: 1s apart, then doubling (RFC 6762, section 5.2)
    const BROWSING = [0, 1000, 3000, 7000]

    // a record heard from another host on 'eth0' 2s ago
    function heard(record: ResourceRecord = SRV_LONG) {
      const collection = new ExpiringRecordCollection()
      collection.add(record, false, 'eth0')
      vi.advanceTimersByTime(2000)
      return collection
    }

    /** Notes a query for the record at each of these times, in ms from now. */
    function queriesAt(
      collection: ExpiringRecordCollection,
      times: number[],
      record: ResourceRecord = SRV_LONG,
      network = 'eth0'
    ) {
      let now = 0
      times.forEach((time) => {
        vi.advanceTimersByTime(time - now)
        now = time
        collection.expectAnswer(record, network)
      })
    }

    function unanswered(collection: ExpiringRecordCollection) {
      return (collection as any)._unanswered.size
    }

    it('should flush a record left unanswered by four queries in 10s', () => {
      const collection = heard()
      const expired = sinon.spy()
      collection.on('expired', expired)

      queriesAt(collection, BROWSING)
      vi.advanceTimersByTime(3000) // 10s after the first query

      // flushed like a goodbye: gone 1s later
      expect(collection.has(SRV_LONG)).to.be.true
      vi.advanceTimersByTime(1000)
      expect(collection.has(SRV_LONG)).to.be.false
      expect(expired).to.have.been.calledOnceWith(SRV_LONG)
      expect(unanswered(collection)).to.equal(0)
    })

    it('should keep a record left unanswered by three queries', () => {
      const collection = heard()

      queriesAt(collection, [0, 1000, 3000])
      vi.advanceTimersByTime(9000)

      expect(collection.has(SRV_LONG)).to.be.true
      expect(unanswered(collection)).to.equal(0)
    })

    it('should count queries again once 10s have passed', () => {
      const collection = heard(PTR_LONG)

      // three in the first 10s, then a new count starts at 10.5s
      queriesAt(collection, [0, 3000, 6000, 10_500, 11_500], PTR_LONG)
      expect(collection.has(PTR_LONG)).to.be.true

      // four within 10s of 10.5s: flushed at 20.5s, gone at 21.5s
      queriesAt(collection, [1000, 2000], PTR_LONG)
      vi.advanceTimersByTime(8000)
      expect(collection.has(PTR_LONG)).to.be.false
    })

    it('should count copies of a query less than 1s apart once', () => {
      const collection = heard()

      // each query over IPv4 and, 5ms later, over IPv6
      queriesAt(collection, [0, 5, 1000, 1005, 3000, 3005])
      vi.advanceTimersByTime(9000)

      expect(collection.has(SRV_LONG)).to.be.true
    })

    it('should keep a record its owner sends again', () => {
      const collection = heard()

      queriesAt(collection, BROWSING)
      vi.advanceTimersByTime(100)
      collection.add(SRV_LONG, false, 'eth0')
      vi.advanceTimersByTime(5000)

      expect(collection.has(SRV_LONG)).to.be.true
      expect(unanswered(collection)).to.equal(0)
    })

    it('should not count a query right after the record was heard', () => {
      const collection = new ExpiringRecordCollection()
      collection.add(SRV_LONG, false, 'eth0')

      // its owner may leave out a record it multicast less than 1s ago
      queriesAt(collection, [500, 1500, 2500, 3500])
      vi.advanceTimersByTime(11_000)

      expect(collection.has(SRV_LONG)).to.be.true
    })

    it('should ignore queries from another network', () => {
      const collection = heard()

      queriesAt(collection, BROWSING, SRV_LONG, 'wlan0')
      vi.advanceTimersByTime(4000)

      expect(collection.has(SRV_LONG)).to.be.true
      expect(unanswered(collection)).to.equal(0)
    })

    it('should never flush a record heard from this host', () => {
      const collection = new ExpiringRecordCollection()
      collection.add(SRV_LONG, true, 'eth0')
      vi.advanceTimersByTime(2000)

      queriesAt(collection, BROWSING)
      vi.advanceTimersByTime(4000)

      expect(collection.has(SRV_LONG)).to.be.true
      expect(unanswered(collection)).to.equal(0)
    })

    it('should never flush a record with more than 1 KB of rdata', () => {
      const long = 'x'.repeat(200)
      const txt = { a: long, b: long, c: long, d: long, e: long, f: long }
      const big = new TXTRecord({ name: 'TXT', txt, ttl: 120 })
      const collection = heard(big)

      queriesAt(collection, BROWSING, big)
      vi.advanceTimersByTime(4000)

      expect(big.rdataLength()).to.be.above(1024)
      expect(collection.has(big)).to.be.true
      expect(unanswered(collection)).to.equal(0)
    })

    it('should ignore records it does not have', () => {
      const collection = heard()

      collection.expectAnswer(TXT, 'eth0')

      expect(unanswered(collection)).to.equal(0)
    })

    it('should stop waiting when the record is deleted or the collection cleared', () => {
      const collection = heard()
      const other = new TXTRecord({ name: 'TXT', ttl: 100 })
      collection.add(other, false, 'eth0')
      vi.advanceTimersByTime(2000)

      collection.expectAnswer(SRV_LONG, 'eth0')
      collection.expectAnswer(other, 'eth0')
      expect(unanswered(collection)).to.equal(2)

      collection.delete(SRV_LONG)
      expect(unanswered(collection)).to.equal(1)

      collection.clear()
      expect(unanswered(collection)).to.equal(0)
      expect((collection as any)._poofTimers.count()).to.equal(0)
    })
  })

  describe('#_getRelatedRecords()', function () {
    it('should return an array of records with the same name', () => {
      const collection = new ExpiringRecordCollection([PTR])
      expect(collection._getRelatedRecords(PTR.namehash)).to.eql([PTR])
      vi.advanceTimersByTime(5_000)
    })

    it('should return an empty array if no related records exist', () => {
      const collection = new ExpiringRecordCollection([PTR])
      expect(collection._getRelatedRecords('???')).to.eql([])
      vi.advanceTimersByTime(5_000)
    })
  })

  describe('#_filterTTL()', function () {
    it('should only return records with TTLs > cutoff', () => {
      const collection = new ExpiringRecordCollection([SRV_1])

      vi.advanceTimersByTime(8_000)
      const results = collection._filterTTL([SRV_1, SRV_2], 0.5)

      expect(results).to.have.lengthOf(1)
      expect(results[0].hash).to.equal(SRV_2.hash)
    })

    it('should return an array of clones', () => {
      const collection = new ExpiringRecordCollection([SRV_1])
      const results = collection._filterTTL([SRV_1], 0.5)

      expect(results).to.not.equal([SRV_1])
      vi.advanceTimersByTime(5_000)
    })

    it('should subtract elapsed TTL for records', () => {
      const collection = new ExpiringRecordCollection([SRV_1])

      vi.advanceTimersByTime(4_000)
      const results = collection._filterTTL([SRV_1], 0.5)

      expect(results).to.have.lengthOf(1)
      expect(results[0].ttl).to.equal(6)
    })
  })

  describe('#_schedule()', function () {
    it('should schedule expiration and reissue timers', () => {
      const collection = new ExpiringRecordCollection([PTR])
      sinon.stub(collection, 'emit')

      vi.advanceTimersByTime(10_000)

      expect(collection.emit)
        .to.have.been.callCount(5)
        .calledWith('reissue', PTR)
        .calledWith('expired', PTR)
    })
  })
})
