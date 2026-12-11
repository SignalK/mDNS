import { describe, it, beforeEach, vi } from 'vitest'
import { withDone } from './test-mocks.js'
import { expect } from 'chai'
import sinon from 'sinon'
import _ from 'lodash'

import { Packet } from './Packet.js'
import { QueryRecord } from './QueryRecord.js'
import {
  AAAARecord,
  ARecord,
  PTRRecord,
  ResourceRecord,
  SRVRecord,
  TXTRecord
} from './ResourceRecord.js'
import { RType } from './constants.js'
import { ExpiringRecordCollection } from './ExpiringRecordCollection.js'
import { NetworkInterface } from './NetworkInterface.js'
import { ServiceResolver } from './ServiceResolver.js'

import * as Fake from './test-mocks.js'
import { Query } from './Query.js'

vi.useFakeTimers()

describe('ServiceResolver', () => {
  const fullname = 'Instance (2)._service._tcp.local.'
  const target = 'Target.local.'
  const type = '_service._tcp.local.'

  const PTR = new PTRRecord({ name: type, PTRDName: fullname })
  const SRV = new SRVRecord({ name: fullname, target: target, port: 8000 })
  const TXT = new TXTRecord({ name: fullname })
  const AAAA = new AAAARecord({ name: target, address: '::1' })
  const A = new ARecord({ name: target, address: '1.1.1.1' })

  function harness(name = fullname) {
    const networkInterface = Fake.NetworkInterface()
    const cache = Fake.ExpRecCollection()
    const query = Fake.Query()

    networkInterface.cache = cache

    class ServiceResolverWithMocks extends ServiceResolver {
      protected createQuery(): Query {
        return query
      }
    }

    return {
      networkInterface,
      query,
      cache,
      resolver: new ServiceResolverWithMocks(name, networkInterface)
    }
  }

  beforeEach(() => sinon.resetHistory())

  describe('#constructor()', () => {
    it('should parse fullname / make new FSM', () => {
      const { resolver } = harness()

      expect(resolver.instance).to.equal('Instance (2)')
      expect(resolver.serviceType).to.equal('_service')
      expect(resolver.protocol).to.equal('_tcp')
      expect(resolver.tld).to.equal('local')
      expect(resolver.transition).to.be.a('function')
    })
  })

  describe('#service()', () => {
    it('should return the same obj each time (updated props)', () => {
      const { resolver } = harness()

      expect(resolver.service()).to.equal(resolver.service())
    })

    it('should return the right stuff', () => {
      const { resolver } = harness()

      expect(resolver.service()).to.eql({
        fullname: fullname,
        name: 'Instance (2)',
        type: { name: 'service', protocol: 'tcp' },
        domain: 'local',
        host: '',
        port: 0,
        addresses: [],
        txt: {},
        txtRaw: {}
      })
    })

    it('should report an instance name with a dot unescaped', () => {
      const { resolver } = harness('Dr\\. Möwe 2._http._tcp.local.')

      expect(resolver.service().name).to.equal('Dr. Möwe 2')
      expect(resolver.service().fullname).to.equal('Dr\\. Möwe 2._http._tcp.local.')
      expect(resolver.ptrname).to.equal('_http._tcp.local.')
    })

    it('should remove service type underscore only if needed', () => {
      const name = 'Instance (2).service._tcp.local.'
      const { resolver } = harness(name)

      expect(resolver.service().type).to.eql({ name: 'service', protocol: 'tcp' })
    })

    it("should freeze address/txt/txtRaw so they can't be modified", () => {
      const { resolver } = harness()
      resolver.txt = {}
      resolver.txtRaw = {}

      const service = resolver.service()
      service.addresses.push('something')
      service.txt.key = 'added!'
      service.txtRaw.key = Buffer.from('added!')

      expect(service.addresses).to.not.eql(resolver.addresses)
      expect(service.txt).to.not.eql(resolver.txt)
      expect(service.txtRaw).to.not.eql(resolver.txtRaw)
    })
  })

  describe('#once()', () => {
    it(
      'should add a listener that gets removed after one use',
      withDone((done) => {
        const { resolver } = harness()

        // should only get called once (or mocha errs)
        resolver.once('event', (one, two) => {
          expect(one).to.equal(1)
          expect(two).to.equal(2)
          done()
        })

        resolver.emit('event', 1, 2)
        resolver.emit('event')
      })
    )
  })

  describe('#_addListeners()', () => {
    it(
      'should listen to networkInterface and networkInterface cache',
      withDone((done) => {
        const { resolver, networkInterface, cache } = harness()
        const allCalled = _.after(4, done)

        sinon.stub(resolver, 'transition').callsFake(allCalled)
        sinon.stub(resolver, '_onAnswer').callsFake(allCalled)
        sinon.stub(resolver, '_onReissue').callsFake(allCalled)
        sinon.stub(resolver, '_onExpired').callsFake(allCalled)

        resolver._removeListeners()
        resolver._addListeners()

        networkInterface.emit('answer')
        networkInterface.emit('error')
        cache.emit('reissue')
        cache.emit('expired')
      })
    )
  })

  describe('#_sendReissueQuery()', () => {
    // A one-shot query that nobody answers (the device is gone, which is the
    // reason for reissuing) must give up by itself, otherwise it would stay
    // registered on the interface until the resolver stops.
    it('should send a one-shot query that times out', () => {
      const { resolver, query } = harness()

      resolver._sendReissueQuery([{ name: target, rrtype: RType.A } as any])

      expect(query.continuous).to.have.been.calledWith(false)
      expect(query.setTimeout).to.have.been.calledWith(2000)
      expect(query.start).to.have.been.called
    })
  })

  describe('#_onReissue()', () => {
    it('should ignore irrelevant records', () => {
      const { resolver } = harness()
      sinon.spy(resolver, 'handle')

      const ignore = new ARecord({ name: 'ignore!' })
      resolver._onReissue(ignore)

      expect(resolver.handle).to.not.have.been.called
    })

    it('should pass relevant records to handle fn (name)', () => {
      const { resolver } = harness()
      sinon.spy(resolver, 'handle')

      resolver._onReissue(SRV)

      expect(resolver.handle).to.have.been.calledWith('reissue', SRV)
    })

    it('should pass relevant records to handle fn (target)', () => {
      const { resolver } = harness()
      sinon.spy(resolver, 'handle')

      resolver.target = 'Target.local.'
      resolver._onReissue(A)

      expect(resolver.handle).to.have.been.calledWith('reissue', A)
    })

    it('should pass relevant records to handle fn (PTR)', () => {
      const { resolver } = harness()
      sinon.spy(resolver, 'handle')

      resolver._onReissue(PTR)

      expect(resolver.handle).to.have.been.calledWith('reissue', PTR)
    })
  })

  describe('#_onExpired()', () => {
    it('should ignore irrelevant records', () => {
      const { resolver } = harness()
      sinon.stub(resolver, 'transition')

      const ignore = new ARecord({ name: 'ignore!' })
      resolver._onExpired(ignore)

      expect(resolver.transition).to.not.have.been.called
    })

    it('should stop if PTR or SRV expires', () => {
      const { resolver } = harness()
      sinon.stub(resolver, 'transition')

      resolver._onExpired(SRV)
      resolver._onExpired(PTR)

      expect(resolver.transition).to.have.been.calledTwice.calledWith('stopped')
    })

    it('should not stop if another SRV for the service is left', () => {
      const { resolver, cache } = harness()
      sinon.stub(resolver, 'transition')
      sinon.stub(resolver, 'handle')

      const moved = new SRVRecord({ name: fullname, target: target, port: 8080 })
      cache.find.onFirstCall().returns([moved])
      cache.find.returns([])

      resolver._onExpired(SRV)

      expect(resolver.transition).to.not.have.been.called
      expect(resolver.handle).to.have.been.calledWith('incomingRecords', [moved])

      cache.find.resetBehavior()
    })

    it('should keep the SRV in use if it is still cached', () => {
      const { resolver, cache } = harness()
      sinon.stub(resolver, 'transition')
      sinon.stub(resolver, 'handle')
      resolver.port = 9090
      resolver.target = target

      const older = new SRVRecord({ name: fullname, target: target, port: 8080 })
      const inUse = new SRVRecord({ name: fullname, target: target, port: 9090 })
      cache.find.returns([older, inUse])

      resolver._onExpired(SRV)

      expect(resolver.transition).to.not.have.been.called
      expect(resolver.handle).to.not.have.been.called

      cache.find.resetBehavior()
    })

    it('should fall back to the freshest SRV, with the cached addresses of its target', () => {
      const { resolver, cache } = harness()
      sinon.stub(resolver, 'transition')
      sinon.stub(resolver, 'handle')
      resolver.port = 8000
      resolver.target = target

      const stale = new SRVRecord({ name: fullname, target: 'Stale.local.', port: 7000, ttl: 10 })
      const fresh = new SRVRecord({ name: fullname, target: 'Other.local.', port: 8000, ttl: 100 })
      const address = new ARecord({ name: 'Other.local.', address: '3.3.3.3' })
      cache.find.onFirstCall().returns([stale, fresh])
      cache.find.onSecondCall().returns([address])
      cache.find.returns([])

      resolver._onExpired(SRV)

      expect(resolver.transition).to.not.have.been.called
      expect(resolver.handle).to.have.been.calledOnceWith('incomingRecords', [fresh, address])
      expect(cache.find.secondCall.args[0]).to.include({ name: 'Other.local.', qtype: RType.A })

      cache.find.resetBehavior()
    })

    it('should remove dying addresses and unresolve if needed', () => {
      const { resolver } = harness()
      sinon.stub(resolver, 'transition')

      resolver.target = 'Target.local.'
      resolver.addresses = ['1.1.1.1', '::1']

      resolver._onExpired(A)

      expect(resolver.transition).to.not.have.been.called
      expect(resolver.addresses).to.eql(['::1'])

      resolver._onExpired(AAAA)

      expect(resolver.transition).to.have.been.calledWith('unresolved')
      expect(resolver.addresses).to.be.empty
    })

    it('should clear TXT data if TXT record dies', () => {
      const { resolver } = harness()
      sinon.stub(resolver, 'transition')

      resolver._onExpired(TXT)

      expect(resolver.transition).to.been.calledWith('unresolved')
    })
  })

  describe('#_processRecords()', () => {
    it('should handle SRV changes', () => {
      const { resolver } = harness()
      resolver.port = 9999
      resolver.target = 'Target'
      resolver.addresses = ['1.1.1.1']

      expect(resolver._processRecords([SRV])).to.be.true
      expect(resolver.port).to.equal(8000)
      expect(resolver._processRecords([SRV])).to.be.false // unchanged

      const change = new SRVRecord({
        name: fullname,
        target: 'changed.local.'
      })

      expect(resolver._processRecords([change])).to.be.true
      expect(resolver.target).to.equal('changed.local.')
      expect(resolver.addresses).to.be.empty
    })

    it('should handle address record changes', () => {
      const { resolver } = harness()
      resolver.target = target
      resolver.addresses = ['1.1.1.1']

      const more = new ARecord({ name: target, address: '2.2.2.2' })

      resolver._processRecords([A])
      expect(resolver.addresses).to.eql(['1.1.1.1']) // unchanged

      resolver._processRecords([AAAA, more])
      expect(resolver.addresses).to.eql(['1.1.1.1', '2.2.2.2', '::1'])
    })

    it('should handle TXT record changes', () => {
      const { resolver } = harness()
      resolver.txt = {}
      resolver.txtRaw = {}

      const change = new TXTRecord({ name: fullname, txt: { key: 'value' } })

      expect(resolver._processRecords([change])).to.be.true
      expect(resolver.txt).to.eql(change.txt)
      expect(resolver.txtRaw).to.eql(change.txtRaw)

      expect(resolver._processRecords([change])).to.be.false // unchanged
    })

    it('should ignore irrelevant records', () => {
      const { resolver } = harness()
      const ignore = new PTRRecord({ name: 'ignore!' })

      expect(resolver._processRecords([ignore])).to.be.false
    })

    it('should ignore TTL=0 goodbye records', () => {
      const { resolver } = harness()

      const goodbye = SRV.clone()
      goodbye.ttl = 0

      expect(resolver._processRecords([goodbye])).to.be.false
      expect(resolver.target).to.be.null
    })
  })

  describe('#_queryForMissing()', () => {
    it('should get missing SRV/TXTs', () => {
      const { resolver, query } = harness()
      sinon.stub(resolver, 'handle')

      resolver.target = null
      resolver._queryForMissing()

      expect(query.add).to.have.been.calledOnce
      expect(query.add.firstCall.args[0]).to.have.lengthOf(2)
    })

    it('should get missing A/AAAAs', () => {
      const { resolver, query } = harness()
      sinon.stub(resolver, 'handle')

      resolver.target = 'Target.local.'
      resolver.txtRaw = {}
      resolver._queryForMissing()

      expect(query.add).to.have.been.calledOnce
      expect(query.add.firstCall.args[0]).to.have.lengthOf(2)
    })

    it('should get missing TXT/A/AAAAs', () => {
      const { resolver, query } = harness()
      sinon.stub(resolver, 'handle')

      resolver.target = 'Target.local.'
      resolver._queryForMissing()

      expect(query.add).to.have.been.calledOnce
      expect(query.add.firstCall.args[0]).to.have.lengthOf(3)
    })

    it('should check interface caches before sending queries', () => {
      const { resolver, query, cache } = harness()
      sinon.stub(resolver, 'handle')

      cache.find.returns([TXT])

      resolver.target = 'Target.local.'
      resolver.addresses = ['1.1.1.1']
      resolver._queryForMissing() // <- will try to find TXT record

      expect(resolver.handle).to.have.been.calledWith('incomingRecords', [TXT])
      expect(query.add).to.not.have.been.called

      cache.find.resetBehavior()
    })
  })

  describe('Sanity checks:', () => {
    it(
      'should resolve w/ all needed starting records',
      withDone((done) => {
        const { resolver } = harness()

        resolver.once('resolved', () => {
          expect(resolver.addresses).to.eql(['1.1.1.1', '::1'])
          expect(resolver.target).to.equal(target)
          expect(resolver.port).to.equal(8000)
          expect(resolver.txt).to.eql({})
          expect(resolver.isResolved()).to.be.true

          done()
        })

        expect(resolver.isResolved()).to.be.false
        resolver.start([PTR, SRV, TXT, A, AAAA])
      })
    )

    it('should not need/ask for AAAA in this case', () => {
      const { resolver } = harness()
      const createQuery = sinon.spy(resolver as any, 'createQuery')

      resolver.start([SRV, TXT, A])

      expect(createQuery).to.not.have.been.called
    })

    it('should ask for SRV/TXT of a received instance with a dot under its one label', () => {
      const label = (text: string) =>
        Buffer.concat([Buffer.from([Buffer.byteLength(text)]), Buffer.from(text)])
      const type = Buffer.concat([label('_http'), label('_tcp'), label('local'), Buffer.alloc(1)])
      const instance = Buffer.concat([label('Dr. Möwe 2'), type])

      // a response with one PTR answer: type, class IN, TTL 4500, rdata length
      const header = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0])
      const fields = Buffer.from([0, RType.PTR, 0, 1, 0, 0, 0x11, 0x94, 0, instance.length])
      const ptr = new Packet(Buffer.concat([header, type, fields, instance]))
        .answers[0] as PTRRecord

      const { resolver, query } = harness(ptr.PTRDName)
      resolver.start()

      expect(resolver.service().name).to.equal('Dr. Möwe 2')

      const questions = query.add.firstCall.args[0] as { name: string; qtype: number }[]
      expect(questions.map((question) => question.qtype)).to.eql([RType.SRV, RType.TXT])

      const wire = new Packet()
        .setQuestions(questions.map((question) => new QueryRecord(question)))
        .toBuffer()
      expect(wire.includes(instance)).to.be.true
      resolver.stop()
    })

    it('should ask for address records', () => {
      const { resolver, query } = harness()
      resolver.start([PTR, SRV, TXT])

      expect(query.add).to.have.been.calledWithMatch([
        { name: target, qtype: RType.A },
        { name: target, qtype: RType.AAAA }
      ])
      resolver.stop()
    })

    it('should check networkInterface caches for answers first', () => {
      const { resolver, query, cache } = harness()

      cache.find.callsFake((question) => (question.qtype === RType.A ? [A] : []))
      resolver.start([PTR, SRV])

      // A came from the cache, TXT and AAAA are still missing. Handling the
      // cached A asks again, and the last query replaces the earlier one.
      expect(query.add.lastCall.args[0]).to.eql([
        { name: fullname, qtype: RType.TXT },
        { name: target, qtype: RType.AAAA }
      ])

      cache.find.resetBehavior()
    })

    it('should not keep asking for AAAA once the cache resolved the service', () => {
      const { resolver, query, cache } = harness()

      cache.find.callsFake((question) => (question.qtype === RType.A ? [A] : []))
      resolver.start([PTR, SRV, TXT])

      expect(resolver.state).to.equal('resolved')
      expect(query.add).to.not.have.been.called

      cache.find.resetBehavior()
    })

    it('should not ask for any record it found in the cache', () => {
      const { resolver, query, cache } = harness()

      cache.find.callsFake((question) => {
        if (question.qtype === RType.A) return [A]
        if (question.qtype === RType.AAAA) return [AAAA]
        return []
      })
      resolver.start([PTR, SRV, TXT])

      expect(resolver.state).to.equal('resolved')
      expect(resolver.addresses).to.eql(['1.1.1.1', '::1'])
      expect(query.add).to.not.have.been.called

      cache.find.resetBehavior()
    })

    it('should ask for SRV and ignore A/AAAAs (target unknown)', () => {
      const { resolver, query } = harness()

      resolver.start([TXT, A, AAAA])

      expect(resolver.target).to.be.null
      expect(resolver.addresses).to.be.empty

      expect(query.add).to.have.been.calledWithMatch([{ name: fullname, qtype: RType.SRV }])
      resolver.stop()
    })

    it(
      'should resolve when needed answers come',
      withDone((done) => {
        const { resolver, networkInterface } = harness()
        resolver.start([SRV, TXT])
        resolver.on('resolved', done)

        const packet = new Packet()
        packet.setAnswers([A, AAAA])

        networkInterface.emit('answer', packet)
      })
    )

    it('should change queries if needed info changes', () => {
      const { resolver, query, networkInterface } = harness()

      resolver.start([SRV, TXT]) // unresolved

      const updated = new SRVRecord({
        name: fullname,
        target: 'Updated Target.local.',
        port: 8000
      })

      const packet = new Packet()
      packet.setAnswers([updated])

      networkInterface.emit('answer', packet)

      expect(query.add).to.have.been.calledWithMatch([
        { name: 'Updated Target.local.', qtype: RType.A },
        { name: 'Updated Target.local.', qtype: RType.AAAA }
      ])
      resolver.stop()
    })

    it('should unresolve w/ incomplete changes (new SRV no A/AAAA)', () => {
      const { resolver, networkInterface } = harness()

      resolver.start([SRV, TXT, A, AAAA]) // is now resolved

      const updated = new SRVRecord({
        name: fullname,
        target: 'Updated Target.local.',
        port: 8000
      })

      const packet = new Packet()
      packet.setAnswers([updated])

      networkInterface.emit('answer', packet)

      expect(resolver.state).to.equal('unresolved')
      resolver.stop()
    })

    it(
      'should notify when service info gets updated',
      withDone((done) => {
        const { resolver, networkInterface } = harness()

        resolver.start([SRV, TXT, A, AAAA]) // is now resolved

        resolver.on('updated', () => {
          expect(resolver.port).to.equal(1111)
          done()
        })

        const updated = new SRVRecord({
          name: fullname,
          target: target,
          port: 1111 // <- new port
        })

        const packet = new Packet()
        packet.setAnswers([updated])

        networkInterface.emit('answer', packet)
      })
    )

    it('should query for updates as records get stale', () => {
      const { resolver, query, cache } = harness()

      resolver.start([SRV, TXT, A, AAAA]) // is now resolved

      cache.emit('reissue', SRV)
      cache.emit('reissue', TXT)
      cache.emit('reissue', A)

      // wait for batch timer
      vi.advanceTimersByTime(1000)

      expect(query.add).to.have.been.calledWithMatch([
        { name: fullname, qtype: RType.SRV },
        { name: type, qtype: RType.PTR },
        { name: fullname, qtype: RType.TXT },
        { name: target, qtype: RType.A }
      ])
    })

    it('should query for reissue updates when unresolved too', () => {
      const { resolver, query, cache } = harness()

      resolver.start([SRV, TXT, A, AAAA]) // is now resolved

      cache.emit('expired', TXT)
      expect(resolver.isResolved()).to.be.false

      cache.emit('reissue', SRV)
      cache.emit('reissue', A)

      // wait for batch timer
      vi.advanceTimersByTime(1000)

      expect(query.add).to.have.been.calledWithMatch([
        { name: fullname, qtype: RType.SRV },
        { name: type, qtype: RType.PTR },
        { name: target, qtype: RType.A }
      ])
    })

    it(
      'should go down if the SRV dies (notified from cache)',
      withDone((done) => {
        const { resolver, cache } = harness()

        resolver.start([SRV, TXT, A, AAAA]) // is now resolved
        resolver.on('down', done)

        cache.emit('expired', SRV)
      })
    )

    it(
      'should go down if the SRV dies, even if unresolved',
      withDone((done) => {
        const { resolver, cache } = harness()

        resolver.start()
        resolver.on('down', done)

        cache.emit('expired', SRV)
      })
    )

    describe('with a real cache', () => {
      // Resolves the service from records that went through a real cache, the
      // way NetworkInterface handles an incoming answer packet
      function resolvedWithCache() {
        const { resolver, networkInterface } = harness()
        const cache = new ExpiringRecordCollection()
        networkInterface.cache = cache

        const deliver = (records: ResourceRecord[]) => {
          const packet = new Packet()
          packet.setResponseBit()
          packet.setAnswers(records)

          NetworkInterface.prototype._addToCache.call(networkInterface, packet)
          networkInterface.emit('answer', packet)
        }

        const events: string[] = []
        resolver.on('resolved', () => events.push('resolved'))
        resolver.on('updated', () => events.push('updated'))
        resolver.on('down', () => events.push('down'))

        resolver.start()
        deliver([SRV, TXT, A, AAAA])

        // the cache flushes only records that are older than 1s
        vi.advanceTimersByTime(5 * 1000)

        const cleanUp = () => {
          resolver.stop()
          cache.clear()
        }

        return { resolver, deliver, events, cleanUp }
      }

      it('should take a new port from a replaced SRV as an update', () => {
        const { resolver, deliver, events, cleanUp } = resolvedWithCache()

        deliver([new SRVRecord({ name: fullname, target: target, port: 8080 })])

        // the old SRV expires 1s after the cache-flush
        vi.advanceTimersByTime(1100)

        expect(events).to.eql(['resolved', 'updated'])
        expect(resolver.state).to.equal('resolved')
        expect(resolver.port).to.equal(8080)

        cleanUp()
      })

      it('should take a new target from a replaced SRV as an update', () => {
        const { resolver, deliver, events, cleanUp } = resolvedWithCache()
        const renamed = 'Renamed.local.'

        deliver([
          new SRVRecord({ name: fullname, target: renamed, port: 8000 }),
          new ARecord({ name: renamed, address: '2.2.2.2' })
        ])

        // the old SRV expires 1s after the cache-flush
        vi.advanceTimersByTime(1100)

        expect(events).to.eql(['resolved', 'updated'])
        expect(resolver.state).to.equal('resolved')
        expect(resolver.target).to.equal(renamed)
        expect(resolver.addresses).to.eql(['2.2.2.2'])

        // the address records of the old target expiring change nothing
        vi.advanceTimersByTime(115 * 1000)

        expect(events).to.eql(['resolved', 'updated'])
        expect(resolver.addresses).to.eql(['2.2.2.2'])

        cleanUp()
      })

      it('should not go back to an older port when the first SRV expires', () => {
        const { resolver, deliver, events, cleanUp } = resolvedWithCache()

        deliver([new SRVRecord({ name: fullname, target: target, port: 8080 })])
        vi.advanceTimersByTime(200)

        // less than 1s after 8080: the cache keeps 8080 next to 9090
        deliver([new SRVRecord({ name: fullname, target: target, port: 9090 })])

        // the first SRV (8000) expires 1s after the first cache-flush
        vi.advanceTimersByTime(1100)

        expect(events).to.eql(['resolved', 'updated', 'updated'])
        expect(resolver.port).to.equal(9090)

        cleanUp()
      })

      it('should report a fallback to an SRV with another target as an update', () => {
        const { resolver, networkInterface } = harness()
        const cache = new ExpiringRecordCollection()
        networkInterface.cache = cache
        const deliver = (records: ResourceRecord[]) => {
          const packet = new Packet()
          packet.setResponseBit()
          packet.setAnswers(records)
          NetworkInterface.prototype._addToCache.call(networkInterface, packet)
          networkInterface.emit('answer', packet)
        }
        const events: string[] = []
        resolver.on('resolved', () => events.push('resolved'))
        resolver.on('updated', () => events.push('updated'))

        resolver.start()
        deliver([SRV, TXT, A, AAAA])
        vi.advanceTimersByTime(200)

        // a short-lived SRV for another target, less than 1s after the first:
        // the cache keeps the first SRV next to it
        const other = 'Other.local.'
        deliver([
          new SRVRecord({ name: fullname, target: other, port: 8000, ttl: 1 }),
          new ARecord({ name: other, address: '3.3.3.3' })
        ])
        expect(resolver.target).to.equal(other)

        // it expires and the first SRV, with its cached addresses, is the service again
        vi.advanceTimersByTime(1100)

        expect(events).to.eql(['resolved', 'updated', 'updated'])
        expect(resolver.state).to.equal('resolved')
        expect(resolver.target).to.equal(target)
        expect(resolver.addresses).to.have.members(['1.1.1.1', '::1'])

        resolver.stop()
        cache.clear()
      })

      it('should report a new target that resolves later as an update', () => {
        const { resolver, deliver, events, cleanUp } = resolvedWithCache()
        const renamed = 'Renamed.local.'

        // the new target's address is not known yet
        deliver([new SRVRecord({ name: fullname, target: renamed, port: 8000 })])
        expect(resolver.state).to.equal('unresolved')

        deliver([new ARecord({ name: renamed, address: '2.2.2.2' })])

        expect(events).to.eql(['resolved', 'resolved', 'updated'])
        expect(resolver.state).to.equal('resolved')
        expect(resolver.target).to.equal(renamed)

        cleanUp()
      })

      it('should not report an update for the same TXT entries in another order', () => {
        const { resolver, deliver, events, cleanUp } = resolvedWithCache()
        const ab = new TXTRecord({ name: fullname, txt: { a: '1', b: '2' } })
        const ba = new TXTRecord({ name: fullname, txt: { b: '2', a: '1' } })

        deliver([ab])
        expect(events).to.eql(['resolved', 'updated'])

        // the TXT expires and comes back with its entries the other way round
        resolver.transition('unresolved')
        resolver.txtRaw = null
        resolver.txt = null
        deliver([ba])

        expect(events).to.eql(['resolved', 'updated', 'resolved'])
        expect(resolver.state).to.equal('resolved')

        cleanUp()
      })

      it('should not report an update when it resolves again to the same data', () => {
        const { resolver, deliver, events, cleanUp } = resolvedWithCache()

        resolver.transition('unresolved')
        deliver([SRV, TXT, A, AAAA])

        expect(events).to.eql(['resolved', 'resolved'])
        expect(resolver.state).to.equal('resolved')

        cleanUp()
      })

      it('should still go down on a goodbye for its only SRV', () => {
        const { resolver, deliver, events, cleanUp } = resolvedWithCache()

        const goodbye = SRV.clone()
        goodbye.ttl = 0
        deliver([goodbye])

        // the goodbye makes the SRV expire 1s later
        expect(events).to.eql(['resolved'])
        vi.advanceTimersByTime(1100)

        expect(events).to.eql(['resolved', 'down'])
        expect(resolver.state).to.equal('stopped')

        cleanUp()
      })
    })

    it('should ignore interface and cache events in stopped state', () => {
      const { resolver, networkInterface, cache } = harness()
      sinon.stub(resolver, '_onAnswer')
      sinon.stub(resolver, '_onReissue')
      resolver.stop()

      networkInterface.emit('answer')
      cache.emit('reissue')

      expect(resolver._onAnswer).to.not.have.been.called
      expect(resolver._onReissue).to.not.have.been.called
    })

    it("should fail and stop if it can't resolve within 10s", () => {
      const { resolver } = harness()

      resolver.start()
      expect(resolver.state).to.equal('unresolved')

      vi.advanceTimersByTime(10 * 1000)
      expect(resolver.state).to.equal('stopped')
    })

    it('stopped state should be terminal', () => {
      const { resolver } = harness()
      resolver.stop()
      resolver.start()

      expect(resolver.state).to.equal('stopped')
    })
  })
})
