import { describe, it, beforeEach, afterEach, vi } from 'vitest'
import { withDone } from './test-mocks.js'
import { expect } from 'chai'
import sinon from 'sinon'
import _ from 'lodash'

import { Packet } from './Packet.js'
import {
  ARecord,
  NSECRecord,
  PTRRecord,
  ResourceRecord,
  SRVRecord,
  TXTRecord
} from './ResourceRecord.js'
import { QueryRecord } from './QueryRecord.js'
import { RType } from './constants.js'
import { Responder } from './Responder.js'
import { NetworkInterface } from './NetworkInterface.js'
import { Platform } from './Platform.js'

import * as Fake from './test-mocks.js'
import { Probe } from './Probe.js'
import { GoodbyeResponse, MulticastResponse, UnicastResponse } from './Response.js'

vi.useFakeTimers()

describe('Responder constructor', () => {
  const networkInterface = Fake.NetworkInterface()

  const PTR = new PTRRecord({ name: '_service._tcp.local.' })
  const SRV = new SRVRecord({ name: 'Instance 1._service._tcp.local.' })
  const TXT = new TXTRecord({ name: 'Bad!' })

  describe('#constructor()', () => {
    it('should parse instance name from records', () => {
      const records = [PTR, SRV]
      const responder = new Responder(networkInterface, records)

      expect(responder._fullname).to.equal('Instance 1._service._tcp.local.')
      expect(responder._instance).to.equal('Instance 1')
    })

    it('should take a service type named like a protocol, as in _udp._tcp', () => {
      const srv = new SRVRecord({ name: 'Example._udp._tcp.local.', target: 'box.local.' })
      const responder = new Responder(networkInterface, [srv])

      expect(responder._instance).to.equal('Example')
    })

    it('should throw if records have 0 unique instance names', () => {
      const records = [PTR]

      expect(() => new Responder(networkInterface, records)).to.throw(Error)
    })

    it('should throw if records have > 1 unique instance name', () => {
      const records = [PTR, SRV, TXT]

      expect(() => new Responder(networkInterface, records)).to.throw(Error)
    })

    it('should throw if parsing name from records fails', () => {
      const records = [TXT]

      expect(() => new Responder(networkInterface, records)).to.throw(Error)
    })

    it('should return a new Responder FSM', () => {
      const records = [SRV]

      expect(new Responder(networkInterface, records).transition).to.be.a('function')
    })
  })
})

describe('Responder', () => {
  function harness(records: ResourceRecord[], bridgeable?: ResourceRecord[]) {
    const networkInterface = Fake.NetworkInterface()
    const cache = Fake.ExpRecCollection()
    const response = Fake.MulticastResponse()
    const unicast = Fake.UnicastResponse()
    const goodbye = Fake.Goodbye()
    const probe = Fake.Probe()

    cache.hasConflictWith.returns(false)
    networkInterface.cache = cache

    class ResponderWithMocks extends Responder {
      protected createProbe(): Probe {
        return probe
      }
      protected createGoodbyeResponse(): GoodbyeResponse {
        return goodbye
      }
      protected createMulticastResponse(): MulticastResponse {
        return response
      }
      protected createUnicastResponse(): UnicastResponse {
        return unicast
      }
    }

    return {
      networkInterface,
      cache,
      response,
      unicast,
      goodbye,
      probe,
      responder: new ResponderWithMocks(networkInterface, records, bridgeable)
    }
  }

  const service = '_http._tcp.local.'
  const fullname = 'Instance._http._tcp.local.'

  // records on interface 1
  const PTR_1 = new PTRRecord({ name: service, PTRDName: fullname })
  const SRV_1 = new SRVRecord({ name: fullname, target: '1' })
  const TXT_1 = new TXTRecord({ name: fullname })
  const NSEC_1 = new NSECRecord({ name: fullname })

  // records on interface 2
  const PTR_2 = new PTRRecord({ name: service, PTRDName: fullname })
  const SRV_2 = new SRVRecord({ name: fullname, target: '2' })
  const TXT_2 = new TXTRecord({ name: fullname })
  const NSEC_2 = new NSECRecord({ name: fullname })

  // test responder uses records for both networkInterface
  const records = [PTR_1, SRV_1, TXT_1, NSEC_1]
  const bridgeable = [PTR_1, SRV_1, TXT_1, NSEC_1, PTR_2, SRV_2, TXT_2, NSEC_2]

  afterEach(() => sinon.restore())

  describe('#start()', () => {
    it('should transition to probing state', () => {
      const { responder } = harness(records, bridgeable)
      responder.start()

      expect(responder.state).to.equal('probing')
      responder.stop()
    })
  })

  describe('#stop()', () => {
    it('should transition to stopped state', () => {
      const { responder } = harness(records, bridgeable)
      responder.stop()

      expect(responder.state).to.equal('stopped')
    })

    it('should emit stopped', () => {
      const { responder } = harness(records, bridgeable)
      const stopped = sinon.spy()
      responder.on('stopped', stopped)

      responder.stop()

      expect(stopped).to.have.been.calledOnce
    })
  })

  describe('#goodbye()', () => {
    it('should do nothing if already stopped', () => {
      const { responder } = harness(records, bridgeable)
      const fn = sinon.stub()

      responder.stop()
      responder.goodbye(fn)

      expect(responder.state).to.equal('stopped')
      expect(fn).to.have.been.called
    })
  })

  describe('#updateEach()', () => {
    it('should filter records and invoke update each', () => {
      const srv = new SRVRecord({ name: fullname, target: 'old.target' })
      const { responder } = harness([srv])

      sinon.stub(responder, 'handle')

      responder.updateEach(RType.SRV, (record) => {
        ;(<SRVRecord>record).target = 'new.target'
      })

      expect(srv.target).to.equal('new.target')
      expect(responder.handle).to.have.been.calledWithMatch('update')
    })
  })

  describe('#getRecords()', () => {
    it('should return filtered records', () => {
      const { responder } = harness(records, bridgeable)

      expect(responder.getRecords()).to.eql(records)
    })
  })

  describe('#once()', () => {
    it(
      'should add a listener that gets removed after one use',
      withDone((done) => {
        const { responder } = harness(records, bridgeable)

        const listener = sinon.spy()
        responder.once('event', listener)

        responder.emit('event')
        responder.emit('event')

        expect(listener).to.have.been.calledOnce
        done()
      })
    )
  })

  describe('#_addListeners()', () => {
    it('should handle interface events', () => {
      const { responder, networkInterface } = harness(records, bridgeable)
      sinon.stub(responder, 'handle')
      sinon.stub(responder, 'transition')

      responder.start() // <-- adds listeners

      networkInterface.emit('probe', 'fake probe obj')
      networkInterface.emit('error', 'fake error obj')

      expect(responder.handle)
        .to.have.been.calledWith('probe', 'fake probe obj')
        .calledOn(responder)

      expect(responder.transition)
        .to.have.been.calledWith('stopped', 'fake error obj')
        .calledOn(responder)
      responder.stop()
    })
  })

  describe('#_removeListeners()', () => {
    it('should remove all responder listeners from each interface', () => {
      const { responder, networkInterface } = harness(records, bridgeable)
      ;(responder as any)._addListeners()
      ;(responder as any)._removeListeners()

      expect(networkInterface.off).callCount(4)
    })
  })

  describe('#_stopActives()', () => {
    it(
      'should send stop event on offswith',
      withDone((done) => {
        const { responder } = harness(records, bridgeable)
        responder._offswitch.once('stop', done)

        responder._stopActives()
      })
    )
  })

  describe('#_sendProbe()', () => {
    it('should filter unique records for each interface to send', () => {
      const { responder, probe } = harness(records, bridgeable)
      ;(responder as any)._sendProbe(_.noop, _.noop)

      expect(probe.add).to.have.been.calledWithMatch([SRV_1, TXT_1, NSEC_1])
    })

    // RFC 6762 8.1: a host probing MUST NOT consult its cache for answers
    it('should probe even if all records are in the cache', () => {
      const { responder, cache, probe } = harness(records, bridgeable)
      const onSuccess = sinon.spy()

      cache.has.returns(true)

      ;(responder as any)._sendProbe(onSuccess, _.noop)
      expect(probe.add).to.have.been.calledWithMatch([SRV_1, TXT_1, NSEC_1])
      expect(probe.start).to.have.been.called
      expect(onSuccess).to.not.have.been.called
    })

    it('should probe even if the cache holds a conflicting record', () => {
      const { responder, cache, probe } = harness(records, bridgeable)
      const onFail = sinon.spy()

      cache.hasConflictWith.withArgs(SRV_1).returns(true)

      ;(responder as any)._sendProbe(_.noop, onFail)
      expect(probe.add).to.have.been.calledWithMatch([SRV_1, TXT_1, NSEC_1])
      expect(probe.start).to.have.been.called
      expect(onFail).to.not.have.been.called
    })

    it(
      'should call onSuccess with true if probing completed early',
      withDone((done) => {
        const { responder, probe } = harness(records, bridgeable)

        function onSuccess(wasCompletedEarly: boolean) {
          expect(wasCompletedEarly).to.be.true
          done()
        }

        ;(responder as any)._sendProbe(onSuccess, _.noop)
        probe.emit('complete', true)
      })
    )

    it(
      'should do onFail if any probe has a conflict',
      withDone((done) => {
        const { responder, probe } = harness(records, bridgeable)

        ;(responder as any)._sendProbe(_.noop, done)
        probe.emit('conflict')
      })
    )
  })

  describe('#_sendAnnouncement()', () => {
    it('should repeats should default to 1 or use given number', () => {
      const { responder, response } = harness(records, bridgeable)

      responder._sendAnnouncement()
      expect(response.repeat).to.have.been.calledWith(1)

      responder._sendAnnouncement(3)
      expect(response.repeat).to.have.been.calledWith(3)
    })
  })

  describe('#_sendGoodbye()', () => {
    it('should filter records by interface to send on', () => {
      const { responder, goodbye } = harness(records, bridgeable)

      responder._sendGoodbye(_.noop)

      expect(goodbye.add).to.have.been.calledWithMatch([PTR_1, SRV_1, TXT_1, NSEC_1])
    })

    it("should remove records that shouldn't be goodbyed", () => {
      const { responder, goodbye } = harness(records, bridgeable)

      sinon.stub(SRV_1, 'canGoodbye').returns(false)

      responder._sendGoodbye(_.noop)

      expect(goodbye.add).to.have.been.calledWithMatch([PTR_1, TXT_1, NSEC_1])
    })

    it(
      'should do callback when all goodbyes have been sent',
      withDone((done) => {
        const { responder, goodbye } = harness(records, bridgeable)

        responder._sendGoodbye(done)

        goodbye.emit('stopped')
      })
    )
  })

  describe('#_rename()', () => {
    const { responder } = harness(records, bridgeable)

    it('should rename "Name" -> "Name (2)"', () => {
      const name = responder._rename('Name')
      expect(name).to.equal('Name (2)')
    })

    it('should rename "Name (2)" -> "Name (3)"', () => {
      const name = responder._rename('Name (2)')
      expect(name).to.equal('Name (3)')
    })

    it('should rename host names without spaces: "host" -> "host-2" -> "host-3"', () => {
      const host = harness([new ARecord({ name: 'host.local.', address: '1.1.1.1' })]).responder

      expect(host._rename('host')).to.equal('host-2')
      expect(host._rename('host-2')).to.equal('host-3')
    })

    it('should keep a renamed label within 63 bytes', () => {
      const dotted = 'a'.repeat(60) + '.xy' // 63 bytes, one label since dots stay inside it
      const renamed = responder._rename(dotted)

      expect(Buffer.byteLength(renamed)).to.be.at.most(63)
      expect(renamed).to.equal('a'.repeat(59) + ' (2)')
      expect(Buffer.byteLength(responder._rename(renamed))).to.be.at.most(63)
      expect(responder._rename(renamed)).to.equal('a'.repeat(59) + ' (3)')
    })

    it('should cut a long name at whole characters', () => {
      const name = 'ö'.repeat(31) + 'a' // 63 bytes
      const renamed = responder._rename(name)

      expect(Buffer.byteLength(renamed)).to.be.at.most(63)
      expect(renamed).to.equal('ö'.repeat(29) + ' (2)')
      expect(renamed).to.not.include('\ufffd')
    })

    it('should keep a renamed host name within 63 bytes', () => {
      const host = harness([new ARecord({ name: 'host.local.', address: '1.1.1.1' })]).responder

      expect(host._rename('h'.repeat(63))).to.equal('h'.repeat(61) + '-2')
      expect(host._rename('h'.repeat(61) + '-9')).to.equal('h'.repeat(60) + '-10')
    })

    it('should count up names that hold a line or paragraph separator', () => {
      for (const separator of ['\u2028', '\u2029']) {
        const name = 'A' + separator + 'a'.repeat(55)
        const renamed = responder._rename(name)

        expect(renamed).to.equal(name + ' (2)')
        expect(responder._rename(renamed)).to.equal(name + ' (3)')
      }
    })

    it('should count up suffixes past the precision of a number', () => {
      const host = harness([new ARecord({ name: 'host.local.', address: '1.1.1.1' })]).responder

      expect(host._rename('host-9007199254740992')).to.equal('host-9007199254740993')
      expect(responder._rename('Name (9007199254740992)')).to.equal('Name (9007199254740993)')
    })

    it('should start over when the next suffix alone does not fit in a label', () => {
      const name = '(' + '9'.repeat(61) + ')' // 63 bytes, all suffix
      const renamed = responder._rename(name)

      expect(Buffer.byteLength(renamed)).to.be.at.most(63)
      expect(renamed).to.equal('(' + '9'.repeat(58) + ' (2)')

      const host = harness([new ARecord({ name: 'host.local.', address: '1.1.1.1' })]).responder
      const hostname = 'h-' + '9'.repeat(61)
      expect(host._rename(hostname)).to.equal('h-' + '9'.repeat(59) + '-2')
    })

    it('should still count up a name that is only a suffix', () => {
      expect(responder._rename('(2)')).to.equal('(3)')
    })

    it('should keep short dotted names as they are', () => {
      expect(responder._rename('Dr. Möwe 2')).to.equal('Dr. Möwe 2 (2)')
    })
  })

  describe('#_onProbe()', () => {
    it('should do nothing with empty probe packets', () => {
      const { responder } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')

      responder._onProbe(new Packet())

      expect(createMulticastResponse).to.not.have.been.called
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should do nothing if no probes can be answered', () => {
      const { responder } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: 'Some Other Record.local.' })])

      responder._onProbe(packet)

      expect(createMulticastResponse).to.not.have.been.called
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should send multicast if QM and answer sent recently', () => {
      const { responder, networkInterface, response } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV })])

      networkInterface.hasRecentlySent.returns(true)
      responder._onProbe(packet)

      expect(createMulticastResponse).to.have.been.called
      expect(response.defensive).to.have.been.called
      expect(response.add).to.have.been.calledWithMatch([SRV_1])

      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should send unicast if QU and answer sent recently', () => {
      const { responder, networkInterface, unicast } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV, QU: true })])

      networkInterface.hasRecentlySent.returns(true)
      responder._onProbe(packet)

      expect(createMulticastResponse).to.not.have.been.called

      expect(createUnicastResponse).to.have.been.called
      expect(unicast.respondTo).to.have.been.calledWith(packet)
      expect(unicast.defensive).to.have.been.called
      expect(unicast.add).to.have.been.calledWithMatch([SRV_1])
    })

    it('should send multicast & unicast if needed', () => {
      const { responder, networkInterface, response, unicast } = harness(records, bridgeable)
      const packet = new Packet()

      packet.setQuestions([
        new QueryRecord({ name: fullname, qtype: RType.SRV }),
        new QueryRecord({ name: service, qtype: RType.PTR, QU: true })
      ])

      networkInterface.hasRecentlySent.returns(true)
      responder._onProbe(packet)

      expect(response.add).to.have.been.calledWithMatch([SRV_1])
      expect(unicast.add).to.have.been.calledWithMatch([PTR_1])
    })

    it('should always send multicast if answer was not sent recently', () => {
      const { responder, networkInterface, response } = harness(records, bridgeable)
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV, QU: true })])

      networkInterface.hasRecentlySent.returns(false)
      responder._onProbe(packet)

      expect(response.add).to.have.been.calledWithMatch([SRV_1])
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should send negative responses when needed', () => {
      const { responder, response } = harness(records, bridgeable)
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.AAAA })])

      responder._onProbe(packet)

      expect(response.add).to.have.been.calledWithMatch([NSEC_1])
      expect(createUnicastResponse).to.not.have.been.called
    })
  })

  describe('#_onQuery()', () => {
    function truncatedQuery() {
      const origin = { address: '192.168.1.9', port: 5353 }
      const first = new Packet(undefined, origin)
      first.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV })])
      first.header.TC = 1

      const rest = new Packet(undefined, origin)
      rest.setAnswers([SRV_1])

      return { first, rest }
    }

    it('should wait for the known answers of a truncated query', () => {
      const { responder, probe } = harness(records, bridgeable)
      responder.start()
      probe.emit('complete')
      const answer = sinon.spy(responder as any, '_answer')
      const { first, rest } = truncatedQuery()

      responder._onQuery(first)
      responder._onQuery(rest)
      expect(answer).to.not.have.been.called

      vi.advanceTimersByTime(500)

      expect(answer).to.have.been.calledOnceWith(first, [SRV_1])
      responder.stop()
    })

    it('should answer every question of a query split over several packets', () => {
      const { responder, probe } = harness(records, bridgeable)
      responder.start()
      probe.emit('complete')
      const answer = sinon.spy(responder as any, '_answer')
      const origin = { address: '192.168.1.9', port: 5353 }

      // questions that did not fit in one packet: each packet but the last has TC set
      const q1 = new QueryRecord({ name: fullname, qtype: RType.SRV })
      const q2 = new QueryRecord({ name: fullname, qtype: RType.TXT })
      const q3 = new QueryRecord({ name: 'other.local.' })
      const packets = [[q1], [q2], [q3]].map((questions, i) => {
        const packet = new Packet(undefined, origin)
        packet.setQuestions(questions)
        packet.header.TC = i < 2 ? 1 : 0
        return packet
      })
      packets[1].setAnswers([SRV_1])

      packets.forEach((packet) => responder._onQuery(packet))
      expect(answer).to.not.have.been.called

      vi.advanceTimersByTime(500)

      expect(answer).to.have.been.calledOnce
      const [, knownAnswers, questions] = answer.firstCall.args
      expect(questions).to.eql([q1, q2, q3])
      expect(knownAnswers).to.eql([SRV_1])
      responder.stop()
    })

    it('should answer a finished truncated query before a new one from the same host', () => {
      const { responder, probe } = harness(records, bridgeable)
      responder.start()
      probe.emit('complete')
      const answer = sinon.spy(responder as any, '_answer')
      const { first, rest } = truncatedQuery()
      rest.header.TC = 0

      responder._onQuery(first)
      responder._onQuery(rest) // the last packet of the first query

      const next = new Packet(undefined, first.origin)
      next.setQuestions([new QueryRecord({ name: fullname, qtype: RType.TXT })])
      next.header.TC = 1
      responder._onQuery(next)

      expect(answer).to.have.been.calledOnceWith(first, [SRV_1])
      vi.advanceTimersByTime(500)
      expect(answer).to.have.been.calledTwice
      expect(answer.secondCall.args[0]).to.equal(next)
      responder.stop()
    })

    it('should drop a truncated query when it stops meanwhile', () => {
      const { responder, probe } = harness(records, bridgeable)
      responder.start()
      probe.emit('complete')
      const answer = sinon.spy(responder as any, '_answer')

      responder._onQuery(truncatedQuery().first)
      responder.stop()
      vi.advanceTimersByTime(500)

      expect(answer).to.not.have.been.called
    })

    it('should do nothing with empty query packets', () => {
      const { responder } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      responder._onQuery(new Packet())

      expect(createMulticastResponse).to.not.have.been.called
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should do nothing if no questions can be answered', () => {
      const { responder } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: 'Some Other Record.local.' })])

      responder._onQuery(packet)

      expect(createMulticastResponse).to.not.have.been.called
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should send multicast if QM and answer sent recently', () => {
      const { responder, networkInterface, response } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV })])

      networkInterface.hasRecentlySent.returns(true)
      responder._onQuery(packet)

      expect(createMulticastResponse).to.have.been.called
      expect(response.add).to.have.been.calledWithMatch([SRV_1])

      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should send unicast if QU and answer sent recently', () => {
      const { responder, networkInterface, unicast } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV, QU: true })])

      networkInterface.hasRecentlySent.returns(true)
      responder._onQuery(packet)

      expect(createMulticastResponse).to.not.have.been.called

      expect(createUnicastResponse).to.have.been.called
      expect(unicast.respondTo).to.have.been.calledWith(packet)
      expect(unicast.add).to.have.been.calledWithMatch([SRV_1])
    })

    it('should send moth unicast & multicast if needed', () => {
      const { responder, networkInterface, unicast, response } = harness(records, bridgeable)
      const packet = new Packet()

      packet.setQuestions([
        new QueryRecord({ name: fullname, qtype: RType.SRV }),
        new QueryRecord({ name: service, qtype: RType.PTR, QU: true })
      ])

      networkInterface.hasRecentlySent.returns(true)
      responder._onQuery(packet)

      expect(response.add).to.have.been.calledWithMatch([SRV_1])
      expect(unicast.add).to.have.been.calledWithMatch([PTR_1])
    })

    it('should always send multicast if answer was not sent recently', () => {
      const { responder, networkInterface, response } = harness(records, bridgeable)
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV, QU: true })])

      networkInterface.hasRecentlySent.returns(false)
      responder._onQuery(packet)

      expect(response.add).to.have.been.calledWithMatch([SRV_1])
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should always send unicast if packet is from a legacy source', () => {
      const { responder, unicast } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const packet = new Packet()
      packet.origin.port = 8765 // non mDNS port

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV })])

      responder._onQuery(packet)

      expect(packet.isLegacy()).to.be.true
      expect(createMulticastResponse).to.not.have.been.called
      expect(unicast.add).to.have.been.calledWithMatch([SRV_1])
    })

    it('should suppress answers in known list if ttl > 0.5 original', () => {
      const { responder } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV })])

      packet.setAnswers([SRV_1]) // @ max default TTL

      responder._onQuery(packet)

      expect(createMulticastResponse).to.not.have.been.called
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should not suppress answers in known list if ttl < 0.5 original', () => {
      const { responder } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.SRV })])

      const clone = SRV_1.clone()
      clone.ttl = 1 // lowest possible TTL

      packet.setAnswers([clone])

      responder._onQuery(packet)

      expect(createMulticastResponse).to.have.been.called
      expect(createUnicastResponse).to.not.have.been.called
    })

    it('should send negative responses when needed', () => {
      const { responder, response } = harness(records, bridgeable)
      const createUnicastResponse = sinon.spy(responder as any, 'createUnicastResponse')
      const packet = new Packet()

      packet.setQuestions([new QueryRecord({ name: fullname, qtype: RType.AAAA })])

      responder._onQuery(packet)

      expect(response.add).to.have.been.calledWithMatch([NSEC_1])
      expect(createUnicastResponse).to.not.have.been.called
    })
  })

  describe('#_onAnswer()', () => {
    const conflictingSRV = new SRVRecord({
      name: fullname,
      target: 'conflicting' // <- conflict
    })

    const differentPTR = new PTRRecord({
      name: service,
      PTRDName: 'different',
      isUnique: false // <- can't be a conflict, just a different answer
    })

    it('should do nothing with empty answer packets', () => {
      const { responder } = harness(records, bridgeable)
      sinon.stub(responder, 'transition')
      sinon.stub(responder, '_sendAnnouncement')
      responder._onAnswer(new Packet())

      expect(responder._sendAnnouncement).to.not.have.been.called
      expect(responder.transition).to.not.have.been.called
    })

    it('should do nothing with non-conflicting answers', () => {
      const { responder } = harness(records, bridgeable)
      sinon.stub(responder, 'transition')
      sinon.stub(responder, '_sendAnnouncement')
      responder._onAnswer(new Packet())

      const packet = new Packet()
      packet.setAnswers([SRV_1, differentPTR])

      responder._onAnswer(packet)

      expect(responder._sendAnnouncement).to.not.have.been.called
      expect(responder.transition).to.not.have.been.called
    })

    it('should transition to probing on conflciting answers', () => {
      const { responder } = harness(records, bridgeable)
      sinon.stub(responder, 'transition')
      sinon.stub(responder, '_sendAnnouncement')
      responder._onAnswer(new Packet())

      const packet = new Packet()
      packet.setAnswers([conflictingSRV])

      responder._onAnswer(packet)

      expect(responder.transition).to.have.been.calledWith('probing')
    })

    it('should ignore conflicting answers from this machine (Bonjour/Avahi)', () => {
      const { responder } = harness(records, bridgeable)
      sinon.stub(responder, 'transition')
      sinon.stub(responder, '_sendAnnouncement')

      const packet = new Packet()
      packet.setAnswers([conflictingSRV])
      sinon.stub(packet, 'isLocal').returns(true)

      responder._onAnswer(packet)

      expect(responder.transition).to.not.have.been.called
    })

    it('should re-announce "conflicting" bridged records', () => {
      const { responder } = harness(records, bridgeable)
      sinon.stub(responder, 'transition')
      sinon.stub(responder, '_sendAnnouncement')
      responder._onAnswer(new Packet())

      const packet = new Packet()
      packet.setAnswers([SRV_2]) // SRV for interface 2

      responder._onAnswer(packet) // on interface 1

      expect(responder.transition).to.not.have.been.called
      expect(responder._sendAnnouncement).to.have.been.called
    })

    it("should re-announce records TTL=0'd by another responder", () => {
      const { responder } = harness(records, bridgeable)
      sinon.stub(responder, 'transition')
      sinon.stub(responder, '_sendAnnouncement')
      responder._onAnswer(new Packet())

      const goodbyeRecord = SRV_1.clone()
      goodbyeRecord.ttl = 0

      const packet = new Packet()
      packet.setAnswers([goodbyeRecord])

      responder._onAnswer(packet)

      expect(responder.transition).to.not.have.been.called
      expect(responder._sendAnnouncement).to.have.been.called
    })
  })

  describe('Sanity tests:', () => {
    it('should probe -> announce -> respond', () => {
      const { responder, probe } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')
      const createProbe = sinon.spy(responder as any, 'createProbe')

      responder.start()

      // now sending probes
      expect(createProbe).to.have.been.called

      // fake probes report complete:
      probe.emit('complete')

      // should be announcing:
      expect(createMulticastResponse).to.have.been.called
      expect(responder.state).to.equal('responding')
      responder.stop()
    })

    it('should report probing complete after announcing', () => {
      const { responder, probe } = harness(records, bridgeable)
      const probingComplete = sinon.spy()
      responder.on('probingComplete', probingComplete)

      responder.start()
      probe.emit('complete')

      expect(probingComplete).to.have.been.calledOnce
      responder.stop()
    })

    it('should hold probes for 5s if too many conflicts', () => {
      const { responder, probe } = harness(records, bridgeable)
      const createProbe = sinon.spy(responder as any, 'createProbe')

      // add a bunch of conflicts
      _.times(25, () => responder._conflicts.increment())
      responder.start()

      // not called yet, waiting for timeout due to conflicts
      expect(createProbe).to.not.have.been.called

      vi.advanceTimersByTime(6_000)

      // probe queue fired
      expect(createProbe).to.have.been.called

      probe.emit('complete')
      expect(responder.state).to.equal('responding')
      responder.stop()
    })

    it('should reset conflict count after 15s', () => {
      const { responder } = harness(records, bridgeable)

      // add a bunch of conflicts
      _.times(25, () => responder._conflicts.increment())
      responder.start()

      vi.advanceTimersByTime(16_000)
      expect(responder._conflicts.count()).to.equal(0)
      responder.stop()
    })

    it('should automatically rename itself as conflicts are found', () => {
      const { responder, probe } = harness(records, bridgeable)
      responder.start()

      expect(responder._instance).to.equal('Instance')
      probe.emit('conflict') // <- conflict!

      expect(responder._instance).to.equal('Instance (2)')
      probe.emit('conflict') // <- again!

      expect(responder._instance).to.equal('Instance (3)')
      expect(responder._conflicts.count()).to.equal(2)

      probe.emit('complete') // <- now successful
      expect(responder.state).to.equal('responding')

      expect(SRV_1.name).to.equal('Instance (3)' + '.' + service)
      expect(PTR_1.PTRDName).to.equal('Instance (3)' + '.' + service)
      responder.stop()
    })

    it('should rename an instance with a dot as one label', () => {
      const dotted = 'Dr\\. Möwe 2._http._tcp.local.'
      const PTR = new PTRRecord({ name: service, PTRDName: dotted })
      const SRV = new SRVRecord({ name: dotted, target: '1' })
      const { responder, probe } = harness([PTR, SRV])
      const rename = sinon.spy()
      responder.on('rename', rename)

      responder.start()
      expect(responder._instance).to.equal('Dr. Möwe 2')

      probe.emit('conflict')

      expect(rename).to.have.been.calledOnceWith('Dr. Möwe 2 (2)')
      expect(SRV.name).to.equal('Dr\\. Möwe 2 (2)._http._tcp.local.')
      expect(PTR.PTRDName).to.equal('Dr\\. Möwe 2 (2)._http._tcp.local.')
      responder.stop()
    })

    it('should skip announcing if all probes end early', () => {
      const { responder, probe } = harness(records, bridgeable)
      const createMulticastResponse = sinon.spy(responder as any, 'createMulticastResponse')

      responder.start()
      probe.emit('complete', true) // <- ended early

      expect(createMulticastResponse).to.not.have.been.called
      responder.stop()
    })

    it('should stop probing and re-probe if records are updated', () => {
      const { responder, probe } = harness(records, bridgeable)
      const createProbe = sinon.spy(responder as any, 'createProbe')
      responder.start()

      expect(createProbe).to.have.been.called
      expect(probe.start).to.have.been.calledOnce

      responder.updateEach(RType.SRV, (record) => {
        ;(<SRVRecord>record).target = 'Updated.local.'
      })

      expect(probe.start).to.have.been.calledTwice
      responder.stop()
    })

    it(
      "shouldn't send goodbyes if probing not complete",
      withDone((done) => {
        const { responder, goodbye } = harness(records, bridgeable)

        responder.start()

        responder.goodbye(() => {
          expect(goodbye.start).to.not.have.been.called
          done()
        })
        responder.stop()
      })
    )

    it(
      'should send goodbyes if probing complete',
      withDone((done) => {
        const { responder, probe, goodbye } = harness(records, bridgeable)

        // put into responding state
        responder.start()
        probe.emit('complete')

        responder.goodbye(() => {
          expect(responder.state).to.equal('stopped')
          done()
        })

        goodbye.emit('stopped')
        responder.stop()
      })
    )

    it('should announce record updates when in responding state', () => {
      const { responder, probe, response } = harness(records, bridgeable)

      // put into responding state
      responder.start()
      probe.emit('complete')

      responder.updateEach(RType.SRV, () => {})

      expect(response.add).to.have.been.calledWithMatch([PTR_1, SRV_1, TXT_1, NSEC_1])
      responder.stop()
    })

    it('should announce record updates as often as the first announcement', () => {
      const { responder, probe, response } = harness(records, bridgeable)

      // put into responding state
      responder.start()
      probe.emit('complete')
      response.repeat.resetHistory()

      responder.updateEach(RType.TXT, () => {})

      expect(response.repeat).to.have.been.calledOnceWith(3)
      responder.stop()
    })

    it('should answer probes', () => {
      const { responder, probe, networkInterface, response } = harness(records, bridgeable)

      // put into responding state
      responder.start()
      probe.emit('complete')

      // a conflicting probe
      const probePacket = new Packet()
      probePacket.setQuestions([new QueryRecord({ name: SRV_1.name })])
      probePacket.setAnswers([new SRVRecord({ name: SRV_1.name })])

      // now responding & answering queries
      networkInterface.emit('probe', probePacket)

      expect(response.add).to.have.been.calledWithMatch([SRV_1, TXT_1, NSEC_1])
      responder.stop()
    })

    it('should answer queries', () => {
      const { responder, probe, networkInterface, response } = harness(records, bridgeable)

      // put into responding state (w/o announcing)
      responder.start()
      probe.emit('complete', true)

      const queryPacket = new Packet()
      queryPacket.setQuestions([new QueryRecord({ name: SRV_1.name })])

      // now responding & answering queries
      networkInterface.emit('query', queryPacket)

      expect(response.add).to.have.been.calledWithMatch([SRV_1, TXT_1, NSEC_1])
      responder.stop()
    })

    it('should rename/re-probe when a conflicting answer comes in', () => {
      const { responder, probe, networkInterface } = harness(records, bridgeable)

      // put into responding state
      responder.start()
      probe.emit('complete')

      // create a conflicting record/packet
      const conflict = new Packet()
      conflict.setAnswers([new SRVRecord({ name: SRV_1.name, port: 3456 })])

      // now responding & hearing other responder answers
      networkInterface.emit('answer', conflict)

      // conflict causes it to re-probe
      expect(responder.state).to.equal('probing')
      responder.stop()
    })

    it('stopped state should be terminal', () => {
      const { responder } = harness(records, bridgeable)

      responder.stop()
      responder.start()

      expect(responder.state).to.equal('stopped')
    })
  })
})

// Real responders, probes and responses on an interface whose multicast comes
// back to it, as it does on a real socket, so its own records end up in its
// cache.
describe('Responder probing with its own records in the cache', () => {
  const LOCAL = '192.168.0.10'
  const REMOTE = '192.168.0.99'
  const HOST = 'boat.local.'

  let sent: Packet[] = []

  beforeEach(() => {
    sent = []
    sinon.stub(Platform, 'getNetworkInterfaces').returns(<any>{
      eth0: [
        {
          address: LOCAL,
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:01',
          internal: false,
          cidr: `${LOCAL}/24`
        }
      ]
    })
  })

  afterEach(() => {
    vi.clearAllTimers()
    sinon.restore()
  })

  function loopbackInterface() {
    const intf = new NetworkInterface()

    const socket = {
      address: () => ({ family: 'IPv4', address: '0.0.0.0', port: 5353 }),
      send(
        buf: Buffer,
        _offset: number,
        _length: number,
        port: number,
        _address: string,
        callback: (err: Error | null) => void
      ) {
        sent.push(new Packet(buf, { address: LOCAL, port: 5353 }))
        if (port === 5353) {
          const origin = { address: LOCAL, port: 5353, family: 'IPv4' as const, size: buf.length }
          setImmediate(() => intf._onMessage(buf, origin))
        }
        callback(null)
      }
    }

    ;(intf as any)._sockets = [socket]
    ;(intf as any)._isBound = true

    return intf
  }

  // the records an Advertisement makes for its host name
  function hostRecords(name = HOST, address = LOCAL) {
    const A = new ARecord({ name, address, ttl: 120 })
    const NSEC = new NSECRecord({ name, existing: [RType.A], ttl: 120 })
    A.additionals = [NSEC]
    return [A, NSEC]
  }

  function answerFrom(intf: NetworkInterface, address: string, records: ResourceRecord[]) {
    const packet = new Packet()
    packet.setResponseBit()
    packet.setAnswers(records)

    const buf = packet.toBuffer()
    intf._onMessage(buf, { address, port: 5353, family: 'IPv4', size: buf.length })
  }

  const probes = () => sent.filter((packet) => packet.isProbe())

  // responses that carry our address record: announcements and answers
  const responses = () =>
    sent.filter(
      (packet) =>
        packet.isAnswer() &&
        packet.answers.some((r) => r.rrtype === RType.A && (r as ARecord).address === LOCAL)
    )

  it('should probe and announce again after a conflicting answer (RFC 6762 9)', async () => {
    const intf = loopbackInterface()
    const responder = new Responder(intf, hostRecords())

    responder.start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(responder.state).to.equal('responding')
    expect(intf.cache.has(hostRecords()[0])).to.be.true
    sent = []

    // another host announces the same name with its own address
    answerFrom(intf, REMOTE, hostRecords(HOST, REMOTE))
    expect(responder.state).to.equal('probing')

    await vi.advanceTimersByTimeAsync(10_000)
    expect(probes()).to.have.lengthOf(3)
    expect(responses()).to.not.be.empty
    expect(responder.state).to.equal('responding')
    expect(responder._fullname).to.equal(HOST)
    responder.stop()
  })

  it('should not rename for a conflicting record it only has in its cache (RFC 6762 8.1)', async () => {
    const intf = loopbackInterface()

    // another host used the name earlier and is gone now
    answerFrom(intf, REMOTE, hostRecords(HOST, REMOTE))

    const responder = new Responder(intf, hostRecords())
    const renamed = sinon.spy()
    responder.on('rename', renamed)

    responder.start()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(probes()).to.have.lengthOf(3)
    expect(renamed).to.not.have.been.called
    expect(responder._fullname).to.equal(HOST)
    expect(responder.state).to.equal('responding')
    responder.stop()
  })

  it('should rename when another host answers its probe', async () => {
    const intf = loopbackInterface()

    // another host that owns the name defends it
    intf.on('probe', (packet: Packet) => {
      if (packet.questions.some((q) => q.name === HOST)) {
        answerFrom(intf, REMOTE, hostRecords(HOST, REMOTE))
      }
    })

    const responder = new Responder(intf, hostRecords())
    const renamed = sinon.spy()
    responder.on('rename', renamed)

    responder.start()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(renamed).to.have.been.calledOnceWith('boat-2')
    expect(responder._fullname).to.equal('boat-2.local.')
    expect(responder.state).to.equal('responding')
    responder.stop()
  })

  it('should probe and announce when restarted with its records cached (RFC 6762 8)', async () => {
    const intf = loopbackInterface()
    const before = new Responder(intf, hostRecords())

    before.start()
    await vi.advanceTimersByTimeAsync(10_000)

    // a network change or a wake stops the responders without goodbyes and
    // starts new ones
    before.stop()
    sent = []

    const after = new Responder(intf, hostRecords())
    after.start()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(probes()).to.have.lengthOf(3)
    expect(responses()).to.not.be.empty
    expect(after.state).to.equal('responding')
    after.stop()
  })

  // Every Advertisement has its own host name responder with the same records.
  describe('with several responders for the same host name', () => {
    it('should probe without renaming or announcing again when one is running', async () => {
      const intf = loopbackInterface()
      const first = new Responder(intf, hostRecords())
      const second = new Responder(intf, hostRecords())
      const renamed = sinon.spy()
      first.on('rename', renamed)
      second.on('rename', renamed)

      first.start()
      await vi.advanceTimersByTimeAsync(10_000)
      sent = []

      second.start()
      await vi.advanceTimersByTimeAsync(10_000)

      // the first one answers the probe with the same records, which ends
      // the probe early, so the second one does not announce them again
      expect(probes()).to.have.lengthOf(1)
      expect(responses()).to.have.lengthOf(1)
      expect(renamed).to.not.have.been.called
      expect(first.state).to.equal('responding')
      expect(second.state).to.equal('responding')
      expect(second._fullname).to.equal(HOST)
      first.stop()
      second.stop()
    })

    it('should probe and announce once when restarted together', async () => {
      const intf = loopbackInterface()
      const before = [new Responder(intf, hostRecords()), new Responder(intf, hostRecords())]

      before.forEach((responder) => responder.start())
      await vi.advanceTimersByTimeAsync(10_000)
      before.forEach((responder) => responder.stop())
      sent = []

      const after = [new Responder(intf, hostRecords()), new Responder(intf, hostRecords())]
      const renamed = sinon.spy()
      after.forEach((responder) => responder.on('rename', renamed))

      after.forEach((responder) => responder.start())
      await vi.advanceTimersByTimeAsync(10_000)

      // probes from this host are no conflict. No more announcements than one
      // responder sends (3 at most): the later one finishes early on the
      // first one's announcement, or its copy is suppressed as sent less than
      // a second ago.
      expect(probes()).to.have.lengthOf(6)
      expect(responses().length).to.be.within(1, 3)
      expect(renamed).to.not.have.been.called
      after.forEach((responder) => expect(responder.state).to.equal('responding'))
      after.forEach((responder) => responder.stop())
    })
  })
})
