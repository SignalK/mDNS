import { describe, it, beforeEach, vi } from 'vitest'
import { withDone } from './test-mocks.js'
import { expect } from 'chai'
import sinon from 'sinon'
import _ from 'lodash'

import { Packet } from './Packet.js'
import { ARecord, NSECRecord, PTRRecord, ResourceRecord, TXTRecord } from './ResourceRecord.js'
import { ExpiringRecordCollection } from './ExpiringRecordCollection.js'
import { GoodbyeResponse, MulticastResponse, UnicastResponse } from './Response.js'

import * as Fake from './test-mocks.js'

vi.useFakeTimers()

describe('MulticastResponse', () => {
  const intf = Fake.NetworkInterface()
  const offswitch = Fake.EventEmitter()

  beforeEach(() => sinon.resetHistory())

  describe('#constructor()', () => {
    it('should attach listeners', () => {
      new MulticastResponse(intf, offswitch)

      expect(intf.on).to.have.been.called
      expect(offswitch.on).to.have.been.called
    })
  })

  describe('#add()', () => {
    it('should add to this._answers and add random delay', () => {
      const response = new MulticastResponse(intf, offswitch)

      // accept single records:
      response.add(new ARecord({ name: 'Unique' }))
      expect(response._delay).to.equal(0)

      // accept array of records:
      response.add([new PTRRecord({ name: 'Shared' })])
      expect(response._delay).to.be.within(20, 120)

      expect(response._answers.size).to.equal(2)
    })
  })

  describe('#start()', () => {
    it('should make packet and _send() after delay', () => {
      const response = new MulticastResponse(intf, offswitch)
      sinon.stub(response, '_send')

      response.start()
      vi.advanceTimersByTime(120) // <-- the longest random delay possible

      expect(response._send).to.have.been.called
    })

    it('should ignore delay if defensive is set', () => {
      const response = new MulticastResponse(intf, offswitch)
      sinon.stub(response, '_send')

      response._delay = 100
      response.defensive(true)

      response.start()
      vi.advanceTimersByTime(0)

      expect(response._send).to.have.been.called
    })
  })

  describe('#stop()', () => {
    it(
      'should stop & remove listeners',
      withDone((done) => {
        const response = new MulticastResponse(intf, offswitch)

        response.on('stopped', () => {
          expect(intf.off).to.have.been.called
          expect(offswitch.off).to.have.been.called
          done()
        })

        response.stop()
      })
    )

    it(
      'should not do anything if already stopped',
      withDone((done) => {
        const response = new MulticastResponse(intf, offswitch)

        const stopped = sinon.spy()
        response.on('stopped', stopped)

        response.stop()
        response.stop() // <-- does nothing

        expect(stopped).to.have.been.calledOnce
        done()
      })
    )
  })

  describe('#_send()', () => {
    it('should not reschedule if out of repeats', () => {
      const response = new MulticastResponse(intf, offswitch)
      sinon.stub(response, '_suppressRecents').returns(new Packet())

      response._send()

      expect(response._next).to.equal(1000)
    })

    it('should reschedule next response, doubling delay', () => {
      const response = new MulticastResponse(intf, offswitch)
      sinon.stub(response, '_suppressRecents').returns(new Packet())
      sinon.stub(response, '_makePacket')
      sinon.stub(response, 'stop')

      intf.send.yields()

      response.repeat(3)
      response._send()

      vi.advanceTimersByTime(1_000)
      expect(intf.send).to.have.callCount(2)
      expect(response.stop).to.not.have.been.called

      vi.advanceTimersByTime(2_000)
      expect(intf.send).to.have.callCount(3)
      expect(response.stop).to.have.been.called

      vi.advanceTimersByTime(4_000)
      expect(intf.send).to.not.have.callCount(4)
    })
  })

  describe('repeats, with the interface history', () => {
    // An interface that records outgoing answers and additionals, and their
    // sender, like the real one, so recently sent records are suppressed by time.
    function recordingInterface() {
      const history = new ExpiringRecordCollection([], 'history')
      const sentBy = new Map<string, string | undefined>()
      const recording = Fake.NetworkInterface()

      // what another response sending the packet does to the history
      const sendOther = (packet: Packet) => {
        const records = [...packet.answers, ...packet.additionals]
        history.addEach(records)
        records.forEach((record) => sentBy.set(record.hash, packet.sender))
      }

      recording.send.callsFake((packet: Packet, _destination?: unknown, callback?: () => void) => {
        sendOther(packet)
        callback?.()
      })
      recording.hasRecentlySent.callsFake((record: ResourceRecord, range = 1) =>
        history.hasAddedWithin(record, range)
      )
      recording.lastSentBy.callsFake((record: ResourceRecord) => sentBy.get(record.hash))
      return { recording, sendOther }
    }

    const fromOther = (answers: ResourceRecord[], additionals: ResourceRecord[] = []) => {
      const packet = new Packet().setResponseBit()
      packet.setAnswers(answers)
      packet.setAdditionals(additionals)
      packet.sender = 'another response'
      return packet
    }

    const sent = (recording: ReturnType<typeof Fake.NetworkInterface>) =>
      recording.send.getCalls().map((call) => (call.args[0] as Packet).answers.length)

    it('should send its answers again on the repeat one second later', () => {
      const { recording } = recordingInterface()
      const TXT = new TXTRecord({ name: 'TXT' })

      new MulticastResponse(recording, offswitch).add(TXT).repeat(3).start()
      vi.advanceTimersByTime(3_000)

      expect(sent(recording)).to.eql([1, 1, 1])
    })

    it('should leave out answers another response sent since', () => {
      const { recording, sendOther } = recordingInterface()
      const TXT = new TXTRecord({ name: 'TXT' })

      new MulticastResponse(recording, offswitch).add(TXT).repeat(3).start()
      vi.advanceTimersByTime(500)
      sendOther(fromOther([TXT]))
      vi.advanceTimersByTime(2_500)

      expect(sent(recording)).to.eql([1, 0, 1])
    })

    it('should leave out an answer another response sent in the same millisecond', () => {
      const { recording, sendOther } = recordingInterface()
      const A = new ARecord({ name: 'host.local.', address: '192.168.1.5' })

      new MulticastResponse(recording, offswitch).add(A).repeat(3).start()
      vi.advanceTimersByTime(0)
      // a service response carrying the address record as an additional
      sendOther(fromOther([new PTRRecord({ name: '_http._tcp.local.' })], [A]))
      vi.advanceTimersByTime(3_000)

      expect(sent(recording)).to.eql([1, 0, 1])
    })
  })

  describe('#_makePacket()', () => {
    it('should add additionals without repeating answers', () => {
      const response = new MulticastResponse(intf, offswitch)

      const A = new TXTRecord({ name: 'A' })
      const B = new TXTRecord({ name: 'B' })
      const C = new TXTRecord({ name: 'C', additionals: [A] })
      const D = new TXTRecord({ name: 'D', additionals: [B] })

      response.add([A, C, D])

      const packet = response._makePacket()

      expect(packet.isAnswer()).to.be.true
      expect(packet.answers).to.eql([A, C, D])
      expect(packet.additionals).to.eql([B]) // <-- should not include A
    })
  })

  describe('#_suppressRecents()', () => {
    const response = new MulticastResponse(intf, offswitch)

    const A = new TXTRecord({ name: 'A' })
    const B = new TXTRecord({ name: 'B' })

    it('should suppress recently sent answers & additionals', () => {
      const packet = new Packet()
      packet.setAnswers([A, B])

      intf.hasRecentlySent.withArgs(A).returns(false)
      intf.hasRecentlySent.withArgs(B).returns(true)

      const output = response._suppressRecents(packet)

      expect(output.answers).to.eql([A]) // <-- B suppressed
    })

    it('should do 250ms for defensive responses & 1s for others', () => {
      const packet = new Packet()
      packet.answers = [A]

      response.defensive(true)
      response._suppressRecents(packet)

      expect(intf.hasRecentlySent).to.have.been.calledWith(A, 0.25)

      response.defensive(false)
      response._suppressRecents(packet)

      expect(intf.hasRecentlySent).to.have.been.calledWith(A, 1)
    })
  })

  describe('#_onAnswer()', () => {
    const A = new TXTRecord({ name: 'A' })
    const B = new TXTRecord({ name: 'B' })

    it('should suppress queued answers found in incoming packet', () => {
      const response = new MulticastResponse(intf, offswitch)

      response._queuedPacket = new Packet()
      response._queuedPacket.setAnswers([A, B])

      const packet = new Packet()
      packet.setAnswers([A])

      response._onAnswer(packet)

      expect(response._queuedPacket.answers).to.eql([B]) // <-- A suppressed
    })

    it('should not suppress TTL=0 answers', () => {
      const response = new MulticastResponse(intf, offswitch)
      const dead = new TXTRecord({ name: 'A', ttl: 0 })

      response._queuedPacket = new Packet()
      response._queuedPacket.setAnswers([A, B])

      const packet = new Packet()
      packet.setAnswers([dead])

      expect(response._queuedPacket.answers).to.eql([A, B]) // <-- not suppressed
    })

    it('should exit if response is in stopped state', () => {
      const response = new MulticastResponse(intf, offswitch)
      response.stop()

      response._queuedPacket = new Packet()
      response._queuedPacket.setAnswers([A, B])

      const packet = new Packet()
      packet.setAnswers([A])

      response._onAnswer(packet)

      expect(response._queuedPacket.answers).to.eql([A, B]) // <-- not suppressed
    })

    it('should exit if incoming packet originated on same interface', () => {
      const response = new MulticastResponse(intf, offswitch)

      response._queuedPacket = new Packet()
      response._queuedPacket.setAnswers([A, B])

      const packet = new Packet()
      packet.setAnswers([A])
      sinon.stub(packet, 'isLocal').returns(true)

      response._onAnswer(packet)

      expect(response._queuedPacket.answers).to.eql([A, B]) // <-- not suppressed
    })
  })
})

describe('GoodbyeResponse', () => {
  const intf = Fake.NetworkInterface()
  const offswitch = Fake.EventEmitter()

  beforeEach(() => sinon.resetHistory())

  describe('#constructor()', () => {
    it('should inherit from MulticastResponse', () => {
      const goodbye = new GoodbyeResponse(intf, offswitch)

      expect(goodbye).to.be.instanceof(MulticastResponse)
    })
  })

  describe('#_makePacket()', () => {
    it('should add clones to packet and TTL=0 them', () => {
      const goodbye = new GoodbyeResponse(intf, offswitch)

      const add = new NSECRecord({ name: 'removed' })
      const answer = new TXTRecord({ name: 'bye', additionals: [add] })
      goodbye.add(answer)

      const packet = goodbye._makePacket()

      expect(packet.isAnswer()).to.be.true
      expect(packet.answers).to.have.lengthOf(1)
      expect(packet.answers[0]).to.not.equal(answer)
      expect(packet.answers[0].ttl).to.equal(0)
      expect(packet.additionals).to.be.empty
    })
  })

  describe('#_suppressRecents()', () => {
    it('should do nothing', () => {
      const goodbye = new GoodbyeResponse(intf, offswitch)
      const packet = new Packet()

      expect(goodbye._suppressRecents(packet)).to.equal(packet)
    })
  })
})

describe('UnicastResponse', () => {
  const intf = Fake.NetworkInterface()
  const offswitch = Fake.EventEmitter()

  beforeEach(() => sinon.resetHistory())

  describe('#add()', () => {
    it('should add to this._answers and add random delay', () => {
      const response = new UnicastResponse(intf, offswitch)

      // accept single records:
      response.add(new ARecord({ name: 'Unique' }))
      expect(response._delay).to.equal(0)

      // accept array of records:
      response.add([new PTRRecord({ name: 'Shared' })])
      expect(response._delay).to.be.within(20, 120)

      expect(response._answers.size).to.equal(2)
    })
  })

  describe('#start()', () => {
    it('should make packet and send after delay', () => {
      const response = new UnicastResponse(intf, offswitch)
      sinon.stub(response, '_makePacket')

      response._delay = 100
      response.start()

      vi.advanceTimersByTime(100)

      expect(intf.send).to.have.been.called
    })

    it('should ignore delay if defensive or legacy are set', () => {
      const response = new UnicastResponse(intf, offswitch)
      sinon.stub(response, '_makePacket')

      response.defensive(true)
      response.start()

      vi.advanceTimersByTime(0)

      expect(intf.send).to.have.been.called
    })

    it(
      'should stop after packet is sent',
      withDone((done) => {
        const response = new UnicastResponse(intf, offswitch)
        sinon.stub(response, '_makePacket')
        intf.send.yields()

        response.on('stopped', () => done())

        response.defensive(true)
        response.start()
        vi.advanceTimersByTime(120)
      })
    )

    describe('with several responses to one query', () => {
      // Every Advertisement has its own host name responder, so each of them
      // answers a query for the host name with an equal A record.
      const host = () => new ARecord({ name: 'host.local', address: '192.168.1.5' })
      const other = new ARecord({ name: 'other.local', address: '192.168.1.6' })

      const legacyQuery = () => {
        const query = new Packet()
        query.origin.address = '192.168.1.77'
        query.origin.port = 2222
        return query
      }

      it('should send an answer only once', () => {
        const query = legacyQuery()
        const first = new UnicastResponse(intf, offswitch).respondTo(query).add(host())
        const second = new UnicastResponse(intf, offswitch).respondTo(query).add(host())
        const stopped = sinon.spy()
        second.on('stopped', stopped)

        first.start()
        second.start()
        vi.advanceTimersByTime(0)

        expect(intf.send).to.have.been.calledOnce
        expect(stopped).to.have.been.called
      })

      it('should send only the answers not sent yet', () => {
        const query = legacyQuery()
        new UnicastResponse(intf, offswitch).respondTo(query).add(host()).start()
        new UnicastResponse(intf, offswitch).respondTo(query).add([host(), other]).start()
        vi.advanceTimersByTime(0)

        expect(intf.send).to.have.been.calledTwice
        const answers = intf.send.secondCall.args[0].answers
        expect(answers).to.have.lengthOf(1)
        expect(answers[0].name).to.equal('other.local')
      })

      it('should answer another query again', () => {
        new UnicastResponse(intf, offswitch).respondTo(legacyQuery()).add(host()).start()
        new UnicastResponse(intf, offswitch).respondTo(legacyQuery()).add(host()).start()
        vi.advanceTimersByTime(0)

        expect(intf.send).to.have.been.calledTwice
      })
    })
  })

  describe('#stop()', () => {
    it(
      'should stop & remove listeners',
      withDone((done) => {
        const response = new UnicastResponse(intf, offswitch)

        response.on('stopped', () => {
          expect(intf.off).to.have.been.called
          expect(offswitch.off).to.have.been.called
          done()
        })

        response.stop()
      })
    )

    it('should not do anything if already stopped', () => {
      const response = new UnicastResponse(intf, offswitch)

      response.stop()
      response.stop() // <-- does nothing

      expect(offswitch.off).to.not.have.been.calledTwice
    })
  })

  describe('#_makePacket()', () => {
    const A = new TXTRecord({ name: 'A' })
    const B = new TXTRecord({ name: 'B' })
    const C = new TXTRecord({ name: 'C', additionals: [A] })
    const D = new TXTRecord({ name: 'D', additionals: [B] })
    const NSEC = new NSECRecord({ name: 'NSEC' })

    it('should add additionals without repeating answers', () => {
      const response = new UnicastResponse(intf, offswitch)
      response.add([A, C, D])

      const packet = response._makePacket()

      expect(packet.isAnswer()).to.be.true
      expect(packet.answers).to.eql([A, C, D])
      expect(packet.additionals).to.eql([B]) // <-- A not included again
    })

    it('should make legacy packets', () => {
      const response = new UnicastResponse(intf, offswitch)
      response.add([A, NSEC])

      const unicastQuery = new Packet()
      unicastQuery.origin.port = 2222 // <-- not 5353, so 'legacy'
      unicastQuery.header.ID = 123

      response.respondTo(unicastQuery)

      const packet = response._makePacket()

      expect(packet.header.ID).to.equal(unicastQuery.header.ID)
      expect(packet.answers).to.have.lengthOf(1)
      expect(packet.answers[0]).to.not.equal(A) // <-- clone
      expect(packet.answers[0].rrtype).to.equal(A.rrtype) // <-- NSEC removed
      expect(packet.answers[0].ttl).to.equal(10) // <-- TTL adjusted
    })
  })
})
