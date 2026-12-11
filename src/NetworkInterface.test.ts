import { describe, it, beforeEach, afterEach, vi } from 'vitest'
import { withDone } from './test-mocks.js'
import * as chai from 'chai'
import * as dgram from 'dgram'
import { expect } from 'chai'
import sinon from 'sinon'
import sinonChai from 'sinon-chai'
import _ from 'lodash'

chai.use(sinonChai)

import { MAX_PACKET_SIZE, Packet } from './Packet.js'
import { PTRRecord, SRVRecord, TXTRecord } from './ResourceRecord.js'
import { QueryRecord } from './QueryRecord.js'
import { RType } from './constants.js'
import { NetworkInterface } from './NetworkInterface.js'

import * as Fake from './test-mocks.js'
import { Platform } from './Platform.js'
import { networkWatcher } from './NetworkWatcher.js'
import { Socket } from 'dgram'

vi.useFakeTimers()

describe('NetworkInterface', function () {
  // interface addresses, same form as os.networkInterfaces() output
  const interfaceAddresses = {
    Ethernet: [
      { address: 'fe80::73b6:73b6:73b6:73b6', family: 'IPv6', internal: false },
      { address: '169.254.100.175', family: 'IPv4', internal: false }
    ],
    'Wi-Fi': [
      { address: 'fe80::7b30:7b30:7b30:7b30', family: 'IPv6', internal: false },
      { address: '192.168.1.5', family: 'IPv4', netmask: '255.255.255.0', internal: false }
    ],
    Loopback: [
      { address: '::1', family: 'IPv6', internal: true },
      { address: '127.0.0.1', family: 'IPv4', internal: true }
    ]
  }

  sinon.stub(Platform, 'getNetworkInterfaces').returns(<any>interfaceAddresses)

  beforeEach(function () {
    ;(NetworkInterface as any).active = {}
  })

  // interfaces a test bound and left running must not follow later tests' networks
  afterEach(function () {
    networkWatcher
      .listeners('change')
      .forEach((listener) => networkWatcher.unsubscribe(listener as () => void))
  })

  describe('::get()', function () {
    it('should make a new NetworkInterface for `any`', function () {
      const networkInterface = NetworkInterface.get()

      expect(networkInterface).to.be.instanceof(NetworkInterface)
    })

    it('should return existing interface', function () {
      const networkInterface = NetworkInterface.get()
      const copy = NetworkInterface.get()

      expect(networkInterface).to.equal(copy) // same object
    })

    it('should make a new NetworkInterface using a given multicast interface name', function () {
      const networkInterface = NetworkInterface.get('Ethernet')
      const copy = NetworkInterface.get('Ethernet')

      expect(networkInterface).to.be.instanceof(NetworkInterface)
      expect(networkInterface).to.equal(copy) // same object
    })

    it('should make a new NetworkInterface using a given multicast IPv4 address', function () {
      const networkInterface = NetworkInterface.get('192.168.1.5')
      const copy = NetworkInterface.get('192.168.1.5')

      expect(networkInterface).to.be.instanceof(NetworkInterface)
      expect(networkInterface).to.equal(copy) // same object
    })

    it('should throw with a decent error msg on bad input', function () {
      const one = NetworkInterface.get.bind(null, 'bad input') // unknown interface
      const two = NetworkInterface.get.bind(null, '111.222.333.444') // unknown address

      expect(one).to.throw()
      expect(two).to.throw()
    })
  })

  describe('::getLoopback()', function () {
    it('should return the name of the loopback interface, if any', function () {
      expect(NetworkInterface.getLoopback()).to.equal('Loopback')
    })
  })

  describe('#constructor()', function () {
    it('should allow any number of listeners (one interface serves every service)', function () {
      expect(new NetworkInterface().getMaxListeners()).to.equal(0)
    })

    it('should init with proper defaults', function () {
      const networkInterface = new NetworkInterface()

      expect((networkInterface as any)._usingMe).to.equal(0)
      expect((networkInterface as any)._isBound).to.equal(false)
      expect((networkInterface as any)._sockets).to.be.empty
    })
  })

  describe('#bind()', function () {
    function stubBind(networkInterface: NetworkInterface, returnValue: Promise<void>) {
      sinon.stub(networkInterface as any, '_bindSocket').returns(returnValue)
    }

    it(
      'should resolve when every socket is bound',
      withDone((done) => {
        const networkInterface = new NetworkInterface()
        stubBind(networkInterface, Promise.resolve())

        networkInterface.bind().then(() => {
          expect((networkInterface as any)._isBound).to.be.true
          expect((networkInterface as any)._usingMe).to.equal(1)
          done()
        })
      })
    )

    it(
      'should reject if binding fails',
      withDone((done) => {
        const networkInterface = new NetworkInterface()
        stubBind(networkInterface, Promise.reject())

        networkInterface.bind().catch(() => {
          expect((networkInterface as any)._isBound).to.be.false
          expect((networkInterface as any)._usingMe).to.equal(0)
          done()
        })
      })
    )

    it(
      'should resolve immediately if already bound',
      withDone((done) => {
        const networkInterface = new NetworkInterface()
        stubBind(networkInterface, Promise.resolve())

        // bind twice, 2nd bind should be immediate with no re-bind
        networkInterface
          .bind()
          .then(() => {
            expect((networkInterface as any)._bindSocket).to.have.callCount(1)
            networkInterface.bind()
          })
          .then(() => {
            expect((networkInterface as any)._bindSocket).to.have.callCount(1)
            expect((networkInterface as any)._usingMe).to.equal(2)
            done()
          })
      })
    )

    it('should prevent concurrent binds, only binding once', async () => {
      const networkInterface = new NetworkInterface()
      stubBind(networkInterface, Promise.resolve())

      await Promise.all([networkInterface.bind(), networkInterface.bind()])

      expect((networkInterface as any)._bindSocket).to.have.callCount(1)
      expect((networkInterface as any)._usingMe).to.equal(2)
      expect((networkInterface as any)._isBound).to.be.true
    })

    it(
      'should fail on both concurrents if binding fails',
      withDone((done) => {
        const networkInterface = new NetworkInterface()
        stubBind(networkInterface, Promise.reject())

        const onFail = _.after(2, () => {
          expect((networkInterface as any)._usingMe).to.equal(0)
          expect((networkInterface as any)._isBound).to.be.false
          done()
        })

        networkInterface.bind().catch(onFail)
        networkInterface.bind().catch(onFail)
      })
    )
  })

  describe('#_bindSocket()', function () {
    function harness(name?: string, address?: string) {
      const socket = Fake.Socket()
      socket.address.returns(<any>{})

      class NetworkInterfaceWithMocks extends NetworkInterface {
        protected createSocket(type: dgram.SocketType): Socket {
          if (type === 'udp6') throw new Error('no IPv6 in this test')
          return socket
        }
      }

      return {
        socket,
        networkInterface: new NetworkInterfaceWithMocks(name, address)
      }
    }

    function bindSocket(networkInterface: NetworkInterface): Promise<void> {
      const promise = (networkInterface as any)._bindSocket()
      vi.advanceTimersByTime(11)
      return promise
    }

    function emitSocketListening(socket: dgram.Socket) {
      setTimeout(() => socket.emit('listening'), 10)
    }

    function emitSocketError(socket: dgram.Socket) {
      setTimeout(() => socket.emit('error'), 10)
    }

    beforeEach(() => sinon.resetHistory())

    it('should create IPv4 socket and resolve when bound', async () => {
      const { networkInterface, socket } = harness()
      const createSocket = sinon.spy(networkInterface as any, 'createSocket')

      emitSocketListening(socket)
      await bindSocket(networkInterface)

      expect(createSocket).to.have.been.calledWith('udp4')
    })

    it('should not write to the console when a membership fails', async () => {
      const { networkInterface, socket } = harness()
      const consoleError = sinon.spy(console, 'error')
      socket.addMembership.throws(Object.assign(new Error('in use'), { code: 'EADDRINUSE' }))

      try {
        emitSocketListening(socket)
        await bindSocket(networkInterface)
      } finally {
        consoleError.restore()
      }

      expect(socket.addMembership).to.have.been.called
      expect(consoleError).to.not.have.been.called
    })

    it('should `setMulticastInterface` if needed', async () => {
      const { networkInterface, socket } = harness('Ethernet', '169.254.100.175')

      emitSocketListening(socket)
      await bindSocket(networkInterface)
      expect(socket.setMulticastInterface).to.have.been.calledWith('169.254.100.175')
    })

    it('should join the group on every address for the shared interface', async () => {
      const { networkInterface, socket } = harness()

      emitSocketListening(socket)
      await bindSocket(networkInterface)

      expect(socket.addMembership)
        .to.have.been.calledWith('224.0.0.251', '169.254.100.175')
        .calledWith('224.0.0.251', '192.168.1.5')
        .calledWith('224.0.0.251', '127.0.0.1')
    })

    it('should join the group only on its own address for a named interface', async () => {
      const { networkInterface, socket } = harness('Wi-Fi', '192.168.1.5')

      emitSocketListening(socket)
      await bindSocket(networkInterface)

      expect(socket.addMembership).to.have.been.calledOnceWith('224.0.0.251', '192.168.1.5')
    })

    it('should reject if bind fails', async () => {
      const { networkInterface, socket } = harness()
      sinon.stub(networkInterface as any, '_onError')

      emitSocketError(socket)
      try {
        await bindSocket(networkInterface)
      } catch (e) {
        expect((networkInterface as any)._onError).to.not.have.been.called
        expect((networkInterface as any)._sockets).to.be.empty
        return
      }

      throw new Error(`bindSocket() should have rejected`)
    })

    it(
      'should _onError when socket closes unexpectedly',
      withDone((done) => {
        const { networkInterface, socket } = harness()

        sinon.stub(networkInterface as any, '_onError').callsFake(() => done())

        emitSocketListening(socket)
        bindSocket(networkInterface).then(() => socket.emit('close'))
      })
    )

    it(
      'should _onError on socket errors',
      withDone((done) => {
        const { networkInterface, socket } = harness()
        sinon.stub(networkInterface as any, '_onError').callsFake(() => done())
        emitSocketListening(socket)
        bindSocket(networkInterface).then(() => socket.emit('error'))
      })
    )

    it(
      'should _onMessage when socket receives a message',
      withDone((done) => {
        const { networkInterface, socket } = harness()
        sinon.stub(networkInterface, '_onMessage').callsFake(() => done())

        bindSocket(networkInterface)
        socket.emit('message', 'fake msg', { fake: 'rinfo' })
      })
    )
  })

  describe('on a network change', function () {
    const stub = Platform.getNetworkInterfaces as sinon.SinonStub
    const moved = {
      ...interfaceAddresses,
      'Wi-Fi': [{ address: '10.0.0.7', family: 'IPv4', netmask: '255.0.0.0', internal: false }]
    }

    async function bound(name?: string, address?: string) {
      stub.returns(interfaceAddresses)
      const socket = Fake.Socket()
      socket.address.returns(<any>{})
      socket.bind.callsFake(<any>(() => socket.emit('listening')))

      class WithSocket extends NetworkInterface {
        protected createSocket(type: dgram.SocketType): Socket {
          if (type === 'udp6') throw new Error('no IPv6 in this test')
          return socket
        }
      }

      const networkInterface = new WithSocket(name, address)
      await networkInterface.bind()
      networkWatcher.check()
      socket.addMembership.resetHistory()
      socket.setMulticastInterface.resetHistory()

      const changed = sinon.spy()
      networkInterface.on('networkChange', changed)

      return { networkInterface, socket, changed }
    }

    afterEach(() => stub.returns(interfaceAddresses))

    it('should follow a named interface to its new address', async () => {
      const { networkInterface, socket, changed } = await bound('Wi-Fi', '192.168.1.5')

      stub.returns(moved)
      networkWatcher.check()

      expect(socket.setMulticastInterface).to.have.been.calledWith('10.0.0.7')
      expect(socket.addMembership).to.have.been.calledWith('224.0.0.251', '10.0.0.7')
      expect(changed).to.have.been.calledOnce
      networkInterface.stop()
    })

    it('should not tell users of a named interface about other interfaces', async () => {
      const { networkInterface, changed } = await bound('Ethernet', '169.254.100.175')

      stub.returns(moved)
      networkWatcher.check()

      expect(changed).to.not.have.been.called
      networkInterface.stop()
    })

    it('should join the group on new addresses on the shared interface', async () => {
      const { networkInterface, socket, changed } = await bound()

      stub.returns(moved)
      networkWatcher.check()

      expect(socket.addMembership).to.have.been.calledWith('224.0.0.251', '10.0.0.7')
      expect(changed).to.have.been.calledOnce
      networkInterface.stop()
    })

    it('should stop following the network once stopped', async () => {
      const { networkInterface, changed } = await bound()

      networkInterface.stop()
      stub.returns(moved)
      networkWatcher.check()

      expect(changed).to.not.have.been.called
    })
  })

  describe('over IPv6', function () {
    const stub = Platform.getNetworkInterfaces as sinon.SinonStub
    // IPv6 scopes are interface names, on Windows interface indexes
    const SCOPE_IDS: Record<string, number> = { Ethernet: 11, 'Wi-Fi': 12, Tunnel: 13, Hotspot: 14 }
    const scope = (name: string) => `::%${process.platform === 'win32' ? SCOPE_IDS[name] : name}`
    const withScope = (name: string, addrs: object[]) =>
      addrs.map((addr) => ({ ...addr, scopeid: SCOPE_IDS[name] }))

    const withIPv6 = {
      ...interfaceAddresses,
      Ethernet: withScope('Ethernet', interfaceAddresses.Ethernet),
      'Wi-Fi': withScope('Wi-Fi', [
        ...interfaceAddresses['Wi-Fi'],
        {
          address: '2001:db8:1::5',
          family: 'IPv6',
          netmask: 'ffff:ffff:ffff:ffff::',
          internal: false
        }
      ]),
      Tunnel: withScope('Tunnel', [
        { address: 'fd00:aa::1', family: 'IPv6', netmask: 'ffff:ffff:ffff:ffff::', internal: false }
      ]),
      Hotspot: [
        { address: '192.168.4.1', family: 'IPv4', netmask: '255.255.255.0', internal: false }
      ]
    }

    function sockets(v6Fails?: 'create' | 'bind') {
      stub.returns(withIPv6)
      const v4 = Fake.Socket()
      v4.address.returns(<any>{ family: 'IPv4' })
      v4.bind.callsFake(<any>(() => v4.emit('listening')))

      const v6 = Fake.Socket()
      v6.address.returns(<any>{ family: 'IPv6' })
      v6.bind.callsFake(<any>(() => {
        if (v6Fails === 'bind')
          v6.emit('error', Object.assign(new Error('no'), { code: 'EAFNOSUPPORT' }))
        else v6.emit('listening')
      }))

      class WithSockets extends NetworkInterface {
        protected createSocket(type: dgram.SocketType): Socket {
          if (type === 'udp4') return v4
          if (v6Fails === 'create') throw new Error('IPv6 not supported')
          return v6
        }
      }

      return { v4, v6, WithSockets }
    }

    afterEach(() => stub.returns(interfaceAddresses))

    it('should join ff02::fb on its own scope for a named interface', async () => {
      const { v6, WithSockets } = sockets()
      const networkInterface = new WithSockets('Wi-Fi', '192.168.1.5')

      await networkInterface.bind()

      expect(v6.setMulticastInterface).to.have.been.calledWith(scope('Wi-Fi'))
      expect(v6.addMembership).to.have.been.calledOnceWith('FF02::FB', scope('Wi-Fi'))
      expect((networkInterface as any)._sockets).to.have.lengthOf(2)
      networkInterface.stop()
    })

    it('should join ff02::fb on every interface with IPv6 for the shared interface', async () => {
      const { v6, WithSockets } = sockets()
      const networkInterface = new WithSockets()

      await networkInterface.bind()

      expect(v6.addMembership)
        .to.have.been.calledThrice.calledWith('FF02::FB', scope('Ethernet'))
        .calledWith('FF02::FB', scope('Wi-Fi'))
        .calledWith('FF02::FB', scope('Tunnel'))
      networkInterface.stop()
    })

    it('should run on IPv4 alone when there is no IPv6', async () => {
      for (const failure of ['create', 'bind'] as const) {
        const { v4, WithSockets } = sockets(failure)
        const networkInterface = new WithSockets()

        await networkInterface.bind()

        expect((networkInterface as any)._sockets).to.deep.equal([v4])
        networkInterface.stop()
      }
    })

    it('should close only the IPv6 socket when it fails later', async () => {
      const { v4, v6, WithSockets } = sockets()
      const networkInterface = new WithSockets()
      const onError = sinon.spy()
      networkInterface.on('error', onError)

      await networkInterface.bind()
      v6.emit('error', new Error('gone'))

      expect((networkInterface as any)._sockets).to.deep.equal([v4])
      expect(onError).to.not.have.been.called
      networkInterface.stop()
    })

    it('should be found by the name of an interface with only IPv6', () => {
      stub.returns(withIPv6)
      expect(NetworkInterface.get('Tunnel').id).to.equal('Tunnel')
    })

    describe('multicast from a named interface', () => {
      const answer = () =>
        new Packet().setAnswers([new TXTRecord({ name: 'TXT' })]).setResponseBit()

      async function boundOn(name: string, address?: string) {
        const { v4, v6, WithSockets } = sockets()
        v4.send.yields()
        v6.send.yields()
        const networkInterface = new WithSockets(name, address)
        await networkInterface.bind()
        return { v4, v6, networkInterface }
      }

      it('should not send IPv6 multicast from an interface with only IPv4', async () => {
        const { v4, v6, networkInterface } = await boundOn('Hotspot', '192.168.4.1')
        const callback = sinon.spy()

        networkInterface.send(answer(), undefined, callback)

        expect(v6.setMulticastInterface).to.not.have.been.called
        expect(v6.send).to.not.have.been.called
        expect(v4.send).to.have.been.calledOnce
        expect(callback).to.have.been.calledOnce
        networkInterface.stop()
      })

      it('should not send IPv4 multicast from an interface with only IPv6', async () => {
        const { v4, v6, networkInterface } = await boundOn('Tunnel')

        networkInterface.send(answer())

        expect(v4.send).to.not.have.been.called
        expect(v6.send).to.have.been.calledOnce
        networkInterface.stop()
      })

      it('should send on both families from an interface with both', async () => {
        const { v4, v6, networkInterface } = await boundOn('Wi-Fi', '192.168.1.5')

        networkInterface.send(answer())

        expect(v4.send).to.have.been.calledOnce
        expect(v6.send).to.have.been.calledOnce
        networkInterface.stop()
      })

      it('should not send from a socket it could not tie to the interface', async () => {
        const { v4, v6, WithSockets } = sockets()
        v4.send.yields()
        v6.setMulticastInterface.throws(new Error('EADDRNOTAVAIL'))
        const networkInterface = new WithSockets('Wi-Fi', '192.168.1.5')
        await networkInterface.bind()

        networkInterface.send(answer())

        expect(v6.send).to.not.have.been.called
        expect(v4.send).to.have.been.calledOnce
        networkInterface.stop()
      })

      it('should send IPv6 multicast once the interface has IPv6', async () => {
        const { v6, networkInterface } = await boundOn('Hotspot', '192.168.4.1')

        stub.returns({
          ...withIPv6,
          Hotspot: withScope('Hotspot', [
            ...withIPv6.Hotspot,
            {
              address: 'fe80::4:1',
              family: 'IPv6',
              netmask: 'ffff:ffff:ffff:ffff::',
              internal: false
            }
          ])
        })
        networkWatcher.check()
        networkInterface.send(answer())

        expect(v6.setMulticastInterface).to.have.been.calledWith(scope('Hotspot'))
        expect(v6.send).to.have.been.calledOnce
        networkInterface.stop()
      })

      it('should stop sending IPv6 multicast once the interface lost IPv6', async () => {
        const { v4, v6, networkInterface } = await boundOn('Wi-Fi', '192.168.1.5')

        stub.returns({ ...withIPv6, 'Wi-Fi': [interfaceAddresses['Wi-Fi'][1]] })
        networkWatcher.check()
        networkInterface.send(answer())

        expect(v6.send).to.not.have.been.called
        expect(v4.send).to.have.been.calledOnce
        networkInterface.stop()
      })

      it('should not count answers it sent nowhere as recently sent', async () => {
        const { WithSockets } = sockets()
        stub.returns({ ...withIPv6, Bare: [] })
        const networkInterface = new WithSockets('Bare')
        await networkInterface.bind()
        const packet = answer()

        networkInterface.send(packet)

        expect(networkInterface.hasRecentlySent(packet.answers[0]!)).to.be.false
        networkInterface.stop()
      })

      it('should still send unicast from a socket that is not tied', async () => {
        const { v4, WithSockets } = sockets()
        v4.send.yields()
        v4.setMulticastInterface.throws(new Error('EADDRNOTAVAIL'))
        const networkInterface = new WithSockets('Wi-Fi', '192.168.1.5')
        await networkInterface.bind()

        networkInterface.send(answer(), { address: '192.168.1.20', port: 5353 })

        expect(v4.send).to.have.been.calledOnce
        networkInterface.stop()
      })
    })

    describe('on a named interface', () => {
      const query = new Packet().setQuestions([new QueryRecord({ name: 'TXT' })]).toBuffer()

      async function received(address: string) {
        const { WithSockets } = sockets()
        const networkInterface = new WithSockets('Wi-Fi', '192.168.1.5')
        await networkInterface.bind()

        const onQuery = sinon.spy()
        networkInterface.on('query', onQuery)
        networkInterface._onMessage(query, { address, port: 5353, family: 'IPv6', size: 0 })
        networkInterface.stop()

        return onQuery.called
      }

      it('should take link-local packets that arrived on it', async () => {
        expect(await received('fe80::99%Wi-Fi')).to.be.true
        expect(await received('fe80::99%12')).to.be.true
      })

      it('should drop link-local packets of other interfaces', async () => {
        expect(await received('fe80::99%Ethernet')).to.be.false
        expect(await received('fe80::99%11')).to.be.false
      })

      it('should take packets from its own IPv6 network', async () => {
        expect(await received('2001:db8:1::77')).to.be.true
      })

      it('should drop packets from other IPv6 networks', async () => {
        expect(await received('2001:db8:2::77')).to.be.false
      })
    })
  })

  describe('#_addToCache()', function () {
    it('should add records to cache & flush unique records', () => {
      const networkInterface = new NetworkInterface()

      const unique = new TXTRecord({ name: 'TXT' })
      const shared = new PTRRecord({ name: 'PTR' })

      const packet = new Packet()
      packet.setAnswers([unique])
      packet.setAdditionals([shared])

      sinon.spy(networkInterface.cache, 'add')
      sinon.spy(networkInterface.cache, 'flushRelated')

      networkInterface._addToCache(packet)

      expect(networkInterface.cache.flushRelated).to.have.been.calledOnce.calledWith(unique)

      expect(networkInterface.cache.add)
        .to.have.been.calledTwice.calledWith(unique)
        .calledWith(shared)
    })

    it('should note which records came from this host', () => {
      const networkInterface = new NetworkInterface()
      const record = new TXTRecord({ name: 'TXT' })
      sinon.spy(networkInterface.cache, 'add')

      const own = new Packet(undefined, { address: '192.168.1.5', port: 5353 })
      own.setAnswers([record])
      networkInterface._addToCache(own)

      const other = new Packet(undefined, { address: '192.168.1.77', port: 5353 })
      other.setAnswers([record])
      networkInterface._addToCache(other)

      expect(networkInterface.cache.add).to.have.been.calledWith(record, true)
      expect(networkInterface.cache.add).to.have.been.calledWith(record, false)
    })
  })

  describe('#_onMessage()', function () {
    const msg = new Packet().toBuffer()
    const rinfo: dgram.RemoteInfo = {
      address: '192.168.1.20',
      port: 5353,
      family: 'IPv4',
      size: 0
    }

    const PacketConstructor = sinon.stub()

    // an earlier sinon.resetBehavior() also cleared the host's interfaces
    beforeEach(() => {
      ;(Platform.getNetworkInterfaces as sinon.SinonStub).returns(interfaceAddresses)
    })

    function harness(packet: Packet) {
      class NetworkInterfaceWithMocks extends NetworkInterface {
        protected createPacket(_msg: Buffer, _origin: dgram.RemoteInfo): Packet {
          return packet
        }
      }

      return {
        packet,
        networkInterface: new NetworkInterfaceWithMocks()
      }
    }

    afterEach(() => sinon.resetBehavior())

    it(
      'should emit answer event on answer messages',
      withDone((done) => {
        const { networkInterface, packet } = harness(
          new Packet().setAnswers([new TXTRecord({ name: 'TXT' })]).setResponseBit()
        )

        networkInterface.on('answer', (arg) => {
          expect(arg).to.equal(packet)
          done()
        })

        networkInterface._onMessage(msg, rinfo)
      })
    )

    it(
      'should emit probe event on probe messages',
      withDone((done) => {
        const { networkInterface, packet } = harness(
          new Packet()
            .setQuestions([new QueryRecord({ name: 'TXT' })])
            .setAuthorities([new TXTRecord({ name: 'TXT' })])
        )

        PacketConstructor.returns(packet)

        networkInterface.on('probe', (arg) => {
          expect(arg).to.equal(packet)
          done()
        })

        networkInterface._onMessage(msg, rinfo)
      })
    )

    it(
      'should emit query event on query messages',
      withDone((done) => {
        const { networkInterface, packet } = harness(
          new Packet().setQuestions([new QueryRecord({ name: 'TXT' })])
        )

        networkInterface.on('query', (arg) => {
          expect(arg).to.equal(packet)
          done()
        })

        networkInterface._onMessage(msg, rinfo)
      })
    )

    describe('on a named interface', () => {
      async function bound() {
        ;(Platform.getNetworkInterfaces as sinon.SinonStub).returns(interfaceAddresses)
        const socket = Fake.Socket()
        socket.address.returns(<any>{})

        class Named extends NetworkInterface {
          protected createSocket(type: dgram.SocketType): Socket {
            if (type === 'udp6') throw new Error('no IPv6 in this test')
            return socket
          }
        }

        const networkInterface = new Named('Wi-Fi', '192.168.1.5')
        const promise = (networkInterface as any)._bindSocket()
        socket.emit('listening')
        await promise
        return networkInterface
      }

      const query = new Packet().setQuestions([new QueryRecord({ name: 'TXT' })]).toBuffer()

      function from(address: string): dgram.RemoteInfo {
        return { address, port: 5353, family: 'IPv4', size: 0 }
      }

      it('should take packets from its own network', async () => {
        const networkInterface = await bound()
        const onQuery = sinon.spy()
        networkInterface.on('query', onQuery)

        networkInterface._onMessage(query, from('192.168.1.20'))

        expect(onQuery).to.have.been.calledOnce
      })

      it('should take packets from link-local hosts', async () => {
        const networkInterface = await bound()
        const onQuery = sinon.spy()
        networkInterface.on('query', onQuery)

        networkInterface._onMessage(query, from('169.254.7.7'))

        expect(onQuery).to.have.been.calledOnce
      })

      it('should drop packets from the networks of other interfaces', async () => {
        const networkInterface = await bound()
        const onQuery = sinon.spy()
        networkInterface.on('query', onQuery)

        networkInterface._onMessage(query, from('10.0.0.8'))

        expect(onQuery).to.not.have.been.called
      })
    })

    describe('on the shared interface', () => {
      const stub = Platform.getNetworkInterfaces as sinon.SinonStub
      const query = new Packet().setQuestions([new QueryRecord({ name: 'TXT' })]).toBuffer()
      const answer = new Packet()
        .setAnswers([new TXTRecord({ name: 'TXT' })])
        .setResponseBit()
        .toBuffer()

      const withIPv6 = {
        ...interfaceAddresses,
        Lab: [
          {
            address: '2001:db8:1::5',
            netmask: 'ffff:ffff:ffff:ffff::',
            family: 'IPv6',
            internal: false
          }
        ]
      }

      afterEach(() => stub.returns(interfaceAddresses))

      function from(address: string): dgram.RemoteInfo {
        return { address, port: 5353, family: address.includes(':') ? 'IPv6' : 'IPv4', size: 0 }
      }

      function takes(networkInterface: NetworkInterface, address: string) {
        const onQuery = sinon.spy()
        networkInterface.on('query', onQuery)
        networkInterface._onMessage(query, from(address))
        networkInterface.off('query', onQuery)
        return onQuery.called
      }

      it('should take packets from the networks of the host', function () {
        stub.returns(withIPv6)
        const networkInterface = new NetworkInterface()

        expect(takes(networkInterface, '192.168.1.20'), 'IPv4 network').to.be.true
        expect(takes(networkInterface, '169.254.7.7'), 'IPv4 link-local').to.be.true
        expect(takes(networkInterface, '2001:db8:1::77'), 'IPv6 network').to.be.true
        expect(takes(networkInterface, 'fe80::99%Wi-Fi'), 'IPv6 link-local').to.be.true
        expect(takes(networkInterface, 'fe80::99%Ethernet'), 'IPv6 link-local').to.be.true
      })

      it('should take packets from the host itself', function () {
        stub.returns(withIPv6)
        const networkInterface = new NetworkInterface()

        for (const address of ['192.168.1.5', '127.0.0.1', '2001:db8:1::5', '::1']) {
          expect(takes(networkInterface, address), address).to.be.true
        }
      })

      it('should drop IPv6 packets from other networks', function () {
        stub.returns(withIPv6)
        const networkInterface = new NetworkInterface()

        for (const address of ['2001:db8:2::77', '2a00:1450::1', 'fd00:99::1']) {
          expect(takes(networkInterface, address), address).to.be.false
        }
      })

      // a packet to 224.0.0.251 is from the local link whatever its source
      // (RFC 6762, section 11), and Node does not tell it from a unicast one
      it('should take IPv4 packets from any address', function () {
        stub.returns(withIPv6)
        const networkInterface = new NetworkInterface()

        for (const address of ['10.0.0.8', '192.168.2.20', '203.0.113.9']) {
          expect(takes(networkInterface, address), address).to.be.true
        }
      })

      it('should not cache or pass on answers from other networks', function () {
        stub.returns(withIPv6)
        const networkInterface = new NetworkInterface()
        const onAnswer = sinon.spy()
        networkInterface.on('answer', onAnswer)

        networkInterface._onMessage(answer, from('2001:db8:2::77'))

        expect(onAnswer).to.not.have.been.called
        expect(networkInterface.cache.size).to.equal(0)
      })

      it('should follow the networks of the host as they change', function () {
        stub.returns(withIPv6)
        const networkInterface = new NetworkInterface()
        expect(takes(networkInterface, '2001:db8:2::77')).to.be.false

        stub.returns({
          ...interfaceAddresses,
          Lab: [
            {
              address: '2001:db8:2::5',
              netmask: 'ffff:ffff:ffff:ffff::',
              family: 'IPv6',
              internal: false
            }
          ]
        })

        expect(takes(networkInterface, '2001:db8:2::77')).to.be.true
        expect(takes(networkInterface, '2001:db8:1::77')).to.be.false
      })
    })

    it('should skip over packets that are invalid', function () {
      const invalidPacket = new Packet().setQuestions([new QueryRecord({ name: 'TXT' })])

      sinon.stub(invalidPacket, 'isValid').returns(false)

      const { networkInterface } = harness(invalidPacket)

      sinon.stub(networkInterface, 'emit')
      networkInterface._onMessage(msg, rinfo)

      expect(networkInterface.emit).to.not.have.been.called
    })
  })

  describe('passive observation of failures (RFC 6762, 10.5)', function () {
    const stub = Platform.getNetworkInterfaces as sinon.SinonStub

    // this host is 192.168.1.5 on Wi-Fi and 10.0.0.5 on a second network
    const twoNetworks = {
      'Wi-Fi': [
        { address: '192.168.1.5', family: 'IPv4', netmask: '255.255.255.0', internal: false },
        {
          address: 'fe80::5',
          family: 'IPv6',
          netmask: 'ffff:ffff:ffff:ffff::',
          scopeid: 12,
          internal: false
        }
      ],
      eth1: [{ address: '10.0.0.5', family: 'IPv4', netmask: '255.255.255.0', internal: false }]
    }

    beforeEach(() => stub.returns(twoNetworks))
    afterEach(() => stub.returns(interfaceAddresses))

    const OWNER = '192.168.1.20'
    const QUERIER = '192.168.1.30'
    // 120s TTL: a known answer needs at least 60s left to suppress it
    const printer = new SRVRecord({ name: 'Printer._ipp._tcp.local.', target: 'printer.local.' })

    function from(address: string, port = 5353): dgram.RemoteInfo {
      return { address, port, family: address.includes(':') ? 'IPv6' : 'IPv4', size: 0 }
    }

    /** The interface with the printer's SRV heard from its owner 2s ago. */
    function heard(networkInterface = new NetworkInterface(), owner = OWNER) {
      const response = new Packet().setAnswers([printer]).setResponseBit()
      networkInterface._onMessage(response.toBuffer(), from(owner))
      vi.advanceTimersByTime(2000)

      expect(networkInterface.cache.has(printer)).to.be.true
      return networkInterface
    }

    interface QueryOptions {
      address?: string
      port?: number
      QU?: boolean
      TC?: boolean
      knownAnswers?: SRVRecord[]
    }

    function query(networkInterface: NetworkInterface, options: QueryOptions = {}) {
      const { address = QUERIER, port = 5353, QU = false, TC = false, knownAnswers = [] } = options
      const question = new QueryRecord({ name: printer.name, qtype: printer.rrtype, QU })
      const packet = new Packet().setQuestions([question]).setAnswers(knownAnswers)
      packet.header.TC = TC ? 1 : 0

      networkInterface._onMessage(packet.toBuffer(), from(address, port))
    }

    /** Sends a query at each of these times, in ms from now. */
    function queriesAt(
      networkInterface: NetworkInterface,
      times: number[],
      options: QueryOptions = {}
    ) {
      let now = 0
      times.forEach((time) => {
        vi.advanceTimersByTime(time - now)
        now = time
        query(networkInterface, options)
      })
    }

    // a browser's first queries: 1s apart, then doubling (RFC 6762, section 5.2)
    const BROWSING = [0, 1000, 3000, 7000]

    /** A browser's first four queries, then 11s after the first: past the wait. */
    function leftUnanswered(networkInterface: NetworkInterface, options: QueryOptions = {}) {
      queriesAt(networkInterface, BROWSING, options)
      vi.advanceTimersByTime(4000)
    }

    it('should flush a record when four queries for it go unanswered for 10s', () => {
      const networkInterface = heard()
      const expired = sinon.spy()
      networkInterface.cache.on('expired', expired)

      queriesAt(networkInterface, BROWSING)
      vi.advanceTimersByTime(2900)
      expect(networkInterface.cache.has(printer)).to.be.true

      // 10s after the first query it expires in 1s, as after a goodbye
      vi.advanceTimersByTime(1100)
      expect(networkInterface.cache.has(printer)).to.be.false
      expect(expired).to.have.been.calledOnce
      expect(expired.firstCall.args[0].hash).to.equal(printer.hash)
    })

    it('should keep a record its owner answers for', () => {
      const networkInterface = heard()

      queriesAt(networkInterface, BROWSING)
      vi.advanceTimersByTime(120)
      const response = new Packet().setAnswers([printer]).setResponseBit()
      networkInterface._onMessage(response.toBuffer(), from(OWNER))
      vi.advanceTimersByTime(10_000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should keep a record when three queries go unanswered', () => {
      const networkInterface = heard()

      // a lossy network may swallow a live device's answers now and then
      queriesAt(networkInterface, [0, 1000, 3000])
      vi.advanceTimersByTime(9000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should count the copies of a query over IPv4 and IPv6 once', () => {
      const networkInterface = heard()

      // three queries 1s apart, each sent over IPv4 and IPv6
      ;[0, 1000, 1000].forEach((wait) => {
        vi.advanceTimersByTime(wait)
        query(networkInterface)
        query(networkInterface, { address: 'fe80::30%Wi-Fi' })
      })
      vi.advanceTimersByTime(10_000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should count queries over IPv6 from the same network', () => {
      const networkInterface = heard()

      leftUnanswered(networkInterface, { address: 'fe80::30%Wi-Fi' })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.false
    })

    it('should not count QU questions, which may be answered by unicast', () => {
      const networkInterface = heard()

      leftUnanswered(networkInterface, { QU: true })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should not count legacy queries, which are answered by unicast', () => {
      const networkInterface = heard()

      leftUnanswered(networkInterface, { port: 49152 })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should not count truncated queries, whose known answers continue elsewhere', () => {
      const networkInterface = heard()

      leftUnanswered(networkInterface, { TC: true })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should not count queries that list it as a known answer', () => {
      const networkInterface = heard()
      const known = new SRVRecord({ name: printer.name, target: printer.target, ttl: 60 })

      leftUnanswered(networkInterface, { knownAnswers: [known] })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should count queries that list it with less than half its TTL left', () => {
      const networkInterface = heard()
      const known = new SRVRecord({ name: printer.name, target: printer.target, ttl: 59 })

      leftUnanswered(networkInterface, { knownAnswers: [known] })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.false
    })

    it('should not count queries from this host', () => {
      const networkInterface = heard()

      leftUnanswered(networkInterface, { address: '192.168.1.5' })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should not count queries from another network of the shared interface', () => {
      const networkInterface = heard()

      leftUnanswered(networkInterface, { address: '10.0.0.30' })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should not count queries from networks the host is not on', () => {
      const networkInterface = heard(new NetworkInterface(), '172.16.0.20')

      leftUnanswered(networkInterface, { address: '172.16.0.30' })
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should flush a record when four ANY queries for its name go unanswered', () => {
      const networkInterface = heard()

      BROWSING.forEach((time, i) => {
        vi.advanceTimersByTime(time - (BROWSING[i - 1] ?? 0))
        const question = new QueryRecord({ name: printer.name, qtype: RType.ANY })
        const packet = new Packet().setQuestions([question])
        networkInterface._onMessage(packet.toBuffer(), from(QUERIER))
      })
      vi.advanceTimersByTime(4000 + 1000)

      expect(networkInterface.cache.has(printer)).to.be.false
    })

    it('should not throw on a query for a record it cannot write back', () => {
      const networkInterface = new NetworkInterface()

      // a TXT answer whose string is 100 bytes of 0xff: read as 100 replacement
      // characters, which take 300 bytes when written
      const name = Buffer.from([3, 0x42, 0x61, 0x64, 5, 0x6c, 0x6f, 0x63, 0x61, 0x6c, 0]) // Bad.local.
      const record = Buffer.concat([
        name,
        Buffer.from([0, RType.TXT, 0, 1, 0, 0, 0, 120, 0, 101, 100]),
        Buffer.alloc(100, 0xff)
      ])
      const header = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0])
      networkInterface._onMessage(Buffer.concat([header, record]), from(OWNER))
      vi.advanceTimersByTime(2000)

      const [txt] = networkInterface.cache.toArray()
      expect(txt).to.be.instanceof(TXTRecord)
      expect(() => txt.rdataLength()).to.throw(RangeError)

      const question = new QueryRecord({ name: 'Bad.local.', qtype: RType.TXT })
      const packet = new Packet().setQuestions([question])
      expect(() => networkInterface._onMessage(packet.toBuffer(), from(QUERIER))).to.not.throw()
    })

    it('should not count queries when two interfaces share the subnet', () => {
      // separate links may use the same subnet: an address on it names neither
      stub.returns({
        ...twoNetworks,
        eth1: [
          { address: '192.168.1.6', family: 'IPv4', netmask: '255.255.255.0', internal: false }
        ]
      })
      const networkInterface = heard()

      leftUnanswered(networkInterface)
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should never flush a record heard from this host', () => {
      const networkInterface = heard(new NetworkInterface(), '192.168.1.5')

      leftUnanswered(networkInterface)
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should never flush a record this interface multicast itself', () => {
      const networkInterface = heard()
      ;(networkInterface as any)._history.add(printer)

      leftUnanswered(networkInterface)
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should flush records on a named interface', () => {
      const named = new NetworkInterface('Wi-Fi', '192.168.1.5')
      ;(named as any)._subnets = (named as any)._ownSubnets() // as when bound
      const networkInterface = heard(named)

      leftUnanswered(networkInterface)
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.false
    })

    it('should not count queries on a named interface when another link has its subnet', () => {
      // Linux hands the group packets of every link to each socket in the group
      stub.returns({
        ...twoNetworks,
        eth1: [
          { address: '192.168.1.6', family: 'IPv4', netmask: '255.255.255.0', internal: false }
        ]
      })
      const named = new NetworkInterface('Wi-Fi', '192.168.1.5')
      ;(named as any)._subnets = (named as any)._ownSubnets() // as when bound
      const networkInterface = heard(named)

      leftUnanswered(networkInterface)
      vi.advanceTimersByTime(1000)

      expect(networkInterface.cache.has(printer)).to.be.true
    })

    it('should stop waiting for answers when the interface stops', () => {
      const networkInterface = heard()

      query(networkInterface)
      networkInterface.stop()

      expect((networkInterface.cache as any)._unanswered.size).to.equal(0)
      expect((networkInterface.cache as any)._poofTimers.count()).to.equal(0)
    })
  })

  describe('#hasRecentlySent()', function () {
    it('should be true if recently sent / false if not', () => {
      const networkInterface = new NetworkInterface()
      const SRV = new SRVRecord({ name: 'SRV' })

      expect(networkInterface.hasRecentlySent(SRV)).to.be.false
      ;(networkInterface as any)._history.add(SRV)
      expect(networkInterface.hasRecentlySent(SRV)).to.be.true
      expect(networkInterface.hasRecentlySent(SRV, 5)).to.be.true

      vi.advanceTimersByTime(10_000)
      expect(networkInterface.hasRecentlySent(SRV, 5)).to.be.false
    })
  })

  describe('#send()', function () {
    const answer = new TXTRecord({ name: 'Answer Record' })
    const question = new QueryRecord({ name: 'Question Record' })
    const callback = sinon.stub()

    function harness() {
      const socket = Fake.Socket()
      socket.address.returns(<any>{ family: 'IPv4' })

      const networkInterface = new NetworkInterface()
      ;(networkInterface as any)._sockets.push(socket)
      ;(networkInterface as any)._isBound = true

      socket.send.yields()

      return { socket, networkInterface }
    }

    beforeEach(() => {
      sinon.resetHistory()
      // an earlier sinon.resetBehavior() also cleared the host's interfaces
      ;(Platform.getNetworkInterfaces as sinon.SinonStub).returns(interfaceAddresses)
    })

    it('should do nothing if not bound yet', function () {
      const { networkInterface, socket } = harness()

      ;(networkInterface as any)._isBound = false
      networkInterface.send(null as any, undefined, callback)

      expect(callback).to.have.been.called
      expect(socket.send).to.not.have.been.called
    })

    it('should do nothing if packet is empty', function () {
      const { networkInterface, socket } = harness()

      networkInterface.send(new Packet(), undefined, callback)

      expect(callback).to.have.been.called
      expect(socket.send).to.not.have.been.called
    })

    it('should do nothing if destination is not link local', function () {
      const { networkInterface, socket } = harness()

      const packet = new Packet()
      packet.setQuestions([question])

      networkInterface.send(packet, { address: '7.7.7.7', port: 5353 }, callback)

      expect(socket.send).to.not.have.been.called
    })

    it('should send packet to a link-local or loopback destination', function () {
      for (const address of ['169.254.7.7', '127.0.0.1']) {
        const { networkInterface, socket } = harness()

        const packet = new Packet()
        packet.setQuestions([question])

        networkInterface.send(packet, { address, port: 4321 }, callback)

        expect(socket.send, address).to.have.been.called
      }
    })

    it('should not send packet to a private IPv4 destination on no attached network', function () {
      // the host is on 192.168.1.0/24 only (see interfaceAddresses)
      for (const address of ['10.1.2.3', '172.20.0.5', '192.168.99.9']) {
        const { networkInterface, socket } = harness()

        const packet = new Packet()
        packet.setQuestions([question])

        networkInterface.send(packet, { address, port: 4321 }, callback)

        expect(socket.send, address).to.not.have.been.called
      }
    })

    it('should not send packet to a unique local IPv6 destination on no attached network', function () {
      const { networkInterface, socket } = harness()
      socket.address.returns(<any>{ family: 'IPv6' })

      const packet = new Packet()
      packet.setQuestions([question])

      networkInterface.send(packet, { address: 'fd00:1::5', port: 4321 }, callback)

      expect(socket.send).to.not.have.been.called
    })

    describe('on a directly attached network outside the private ranges', function () {
      const stub = Platform.getNetworkInterfaces as sinon.SinonStub

      beforeEach(() =>
        stub.returns(<any>{
          ...interfaceAddresses,
          Lab: [
            { address: '192.0.2.1', netmask: '255.255.255.0', family: 'IPv4', internal: false },
            {
              address: '2001:db8:1::1',
              netmask: 'ffff:ffff:ffff:ffff::',
              family: 'IPv6',
              internal: false
            }
          ]
        })
      )
      afterEach(() => stub.returns(interfaceAddresses))

      it('should send packet to an IPv4 destination on it', function () {
        const { networkInterface, socket } = harness()

        const packet = new Packet()
        packet.setQuestions([question])

        networkInterface.send(packet, { address: '192.0.2.77', port: 4321 }, callback)
        expect(socket.send).to.have.been.calledOnce

        // but not one just outside that network
        networkInterface.send(packet, { address: '192.0.3.77', port: 4321 }, callback)
        expect(socket.send).to.have.been.calledOnce
      })

      it('should send packet to an IPv6 destination on it', function () {
        const { networkInterface, socket } = harness()
        socket.address.returns(<any>{ family: 'IPv6' })

        const packet = new Packet()
        packet.setQuestions([question])

        networkInterface.send(packet, { address: '2001:db8:1::77', port: 4321 }, callback)
        expect(socket.send).to.have.been.calledOnce

        networkInterface.send(packet, { address: '2001:db8:2::77', port: 4321 }, callback)
        expect(socket.send).to.have.been.calledOnce
      })
    })

    describe('on a named interface of a host with a second network', function () {
      const stub = Platform.getNetworkInterfaces as sinon.SinonStub

      beforeEach(() =>
        stub.returns(<any>{
          ...interfaceAddresses,
          Lab: [{ address: '192.0.2.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }]
        })
      )
      afterEach(() => stub.returns(interfaceAddresses))

      function sentTo(address: string, family: 'IPv4' | 'IPv6' = 'IPv4') {
        const socket = Fake.Socket()
        socket.address.returns(<any>{ family: 'IPv4' })
        socket.send.yields()

        const networkInterface = new NetworkInterface('Wi-Fi', '192.168.1.5')
        ;(networkInterface as any)._joinGroup(socket)
        socket.address.returns(<any>{ family })
        ;(networkInterface as any)._sockets.push(socket)
        ;(networkInterface as any)._isBound = true

        const packet = new Packet()
        packet.setQuestions([question])
        networkInterface.send(packet, { address, port: 4321 }, callback)

        expect(callback).to.have.been.called
        return socket.send.called
      }

      it('should send to destinations on its own network', function () {
        expect(sentTo('192.168.1.20')).to.be.true
        expect(sentTo('169.254.7.7')).to.be.true
      })

      it('should not send to the network of another interface', function () {
        expect(sentTo('192.0.2.77')).to.be.false
      })

      it('should not send to a link-local IPv6 host of another interface', function () {
        expect(sentTo('fe80::1%Wi-Fi', 'IPv6')).to.be.true
        expect(sentTo('fe80::1%Lab', 'IPv6')).to.be.false
      })
    })

    it('should send packet to given destination', function () {
      const { networkInterface, socket } = harness()

      const packet = new Packet()
      packet.setQuestions([question])

      const destination = { address: '192.168.1.10', port: 4321 }

      networkInterface.send(packet, destination, callback)

      const callArgs = socket.send.firstCall.args as any[]
      expect(callArgs[3]).to.equal(destination.port)
      expect(callArgs[4]).to.equal(destination.address)
      expect(callback).to.have.been.called
    })

    it('should not send packet to destination on wrong IPv socket', function () {
      const { networkInterface, socket } = harness()

      const packet = new Packet()
      packet.setQuestions([question])

      networkInterface.send(packet, { address: '::1', port: 5353 }, callback)

      expect(socket.send).to.not.have.been.called
    })

    describe('on a dual-stack host', function () {
      function dualStack() {
        const { networkInterface, socket: v4 } = harness()
        const v6 = Fake.Socket()
        v6.address.returns(<any>{ family: 'IPv6' })
        v6.send.yields()
        ;(networkInterface as any)._sockets.push(v6)

        const packet = new Packet()
        packet.setQuestions([question])

        return { networkInterface, v4, v6, packet }
      }

      it('should call back once the one matching socket has sent', function () {
        const { networkInterface, v4, v6, packet } = dualStack()

        networkInterface.send(packet, { address: '192.168.1.10', port: 5353 }, callback)

        expect(v4.send).to.have.been.calledOnce
        expect(v6.send).to.not.have.been.called
        expect(callback).to.have.been.calledOnce
      })

      it('should call back for an IPv6 destination as well', function () {
        const { networkInterface, v4, v6, packet } = dualStack()

        networkInterface.send(packet, { address: 'fe80::1', port: 5353 }, callback)

        expect(v6.send).to.have.been.calledOnce
        expect(v4.send).to.not.have.been.called
        expect(callback).to.have.been.calledOnce
      })

      it('should still wait for both sockets when sending to multicast', function () {
        const { networkInterface, v4, v6, packet } = dualStack()
        let finish: () => void = () => {}
        v6.send.callsFake(<any>((...args: any[]) => (finish = args[5])))

        networkInterface.send(packet, undefined, callback)

        expect(v4.send).to.have.been.calledOnce
        expect(callback).to.not.have.been.called
        finish()
        expect(callback).to.have.been.calledOnce
      })
    })

    it('should call back when no socket matches the destination', function () {
      const { networkInterface, socket } = harness()

      const packet = new Packet()
      packet.setQuestions([question])

      networkInterface.send(packet, { address: '::1', port: 5353 }, callback)

      expect(socket.send).to.not.have.been.called
      expect(callback).to.have.been.calledOnce
    })

    it('should send packet to multicast address', function () {
      const { networkInterface, socket } = harness()

      const packet = new Packet()
      packet.setQuestions([question])

      networkInterface.send(packet, undefined, callback)

      const callArgs = socket.send.firstCall.args as any[]
      expect(callArgs[3]).to.equal(5353)
      expect(callArgs[4]).to.equal('224.0.0.251')
    })

    it('should add outgoing answers to interface history', function () {
      const { networkInterface } = harness()

      const packet = new Packet()
      packet.setAnswers([answer])
      packet.setResponseBit()

      networkInterface.send(packet, undefined, callback)

      expect(networkInterface.hasRecentlySent(answer)).to.be.true
    })

    it('should note which response sent an answer last', function () {
      const { networkInterface } = harness()

      expect(networkInterface.lastSentBy(answer)).to.be.undefined

      const first = new Packet().setResponseBit().setAnswers([answer])
      first.sender = 'one'
      networkInterface.send(first, undefined, callback)
      expect(networkInterface.lastSentBy(answer)).to.equal('one')

      const second = new Packet().setResponseBit().setAnswers([answer])
      second.sender = 'two'
      networkInterface.send(second, undefined, callback)
      expect(networkInterface.lastSentBy(answer)).to.equal('two')
    })

    it('should forget the sender once the history lets the record go', () => {
      vi.useFakeTimers()
      try {
        const { networkInterface } = harness()
        const shortLived = new TXTRecord({ name: 'Short Lived', ttl: 2 })

        for (const round of ['before', 'after a stop']) {
          const packet = new Packet().setResponseBit().setAnswers([shortLived])
          packet.sender = 'one'
          networkInterface.send(packet, undefined, callback)
          expect(networkInterface.lastSentBy(shortLived), round).to.equal('one')

          vi.advanceTimersByTime(2 * 1000 + 100)

          expect(networkInterface.lastSentBy(shortLived), round).to.be.undefined
          expect((networkInterface as any)._sentBy.size, round).to.equal(0)

          // stop() clears the history and its listeners; sending again has to
          // keep the cleanup working
          ;(networkInterface as any)._history.clear()
        }
      } finally {
        vi.useRealTimers()
      }
    })

    it('should not keep a sender for a goodbye of a record it never sent', () => {
      const { networkInterface } = harness()
      const goodbye = new TXTRecord({ name: 'Never Sent', ttl: 0 })

      const packet = new Packet().setResponseBit().setAnswers([goodbye])
      packet.sender = 'one'
      networkInterface.send(packet, undefined, callback)

      expect(networkInterface.lastSentBy(goodbye)).to.be.undefined
      expect((networkInterface as any)._sentBy.size).to.equal(0)
    })

    it('should keep the sender for the records of every part of a split packet', () => {
      const { networkInterface } = harness()
      const records = Array.from(
        { length: 60 },
        (_, i) =>
          new PTRRecord({ name: '_http._tcp.local.', PTRDName: `Instance ${i}._http._tcp.local.` })
      )
      const packet = new Packet().setResponseBit().setAnswers(records)
      packet.sender = 'one'
      expect(packet.split().length).to.be.above(1)

      networkInterface.send(packet, undefined, callback)

      records.forEach((record) => expect(networkInterface.lastSentBy(record)).to.equal('one'))
    })

    describe('with a packet bigger than one frame', function () {
      // 60 known answers of about 45 bytes each
      function bigQuery() {
        const packet = new Packet()
        packet.setQuestions([question])
        packet.setAnswers(
          Array.from(
            { length: 60 },
            (_, i) =>
              new PTRRecord({
                name: '_http._tcp.local.',
                PTRDName: `Instance ${i}._http._tcp.local.`
              })
          )
        )
        return packet
      }

      function sentPackets(socket: ReturnType<typeof Fake.Socket>) {
        return socket.send.getCalls().map((call) => new Packet(call.args[0] as Buffer))
      }

      it('should send it as several packets that each fit', function () {
        const { networkInterface, socket } = harness()
        const packet = bigQuery()

        networkInterface.send(packet, undefined, callback)

        const sent = sentPackets(socket)
        expect(sent.length).to.be.above(1)
        sent.forEach((p) => expect(p.toBuffer().length).to.be.at.most(MAX_PACKET_SIZE))
        expect(sent.flatMap((p) => p.answers).length).to.equal(packet.answers.length)
        expect(callback).to.have.been.calledOnce
      })

      it('should send the known answers that continue a truncated query', function () {
        const { networkInterface, socket } = harness()

        networkInterface.send(bigQuery(), undefined, callback)

        const [first, ...rest] = sentPackets(socket)
        expect(first.header.TC).to.equal(1)
        expect(first.questions).to.have.lengthOf(1)
        expect(rest).to.not.be.empty
        rest.forEach((p) => expect(p.questions).to.be.empty)
      })

      it('should only add the records it sent to the history', function () {
        const { networkInterface } = harness()

        const entries = Array.from({ length: 7 }, (_, i) => [`k${i}`, 'x'.repeat(240)])
        const huge = new TXTRecord({ name: 'Huge', txt: Object.fromEntries(entries) })
        const PTR = new PTRRecord({ name: 'PTR', PTRDName: 'Huge', additionals: [huge] })

        const packet = new Packet()
        packet.setResponseBit()
        packet.setAnswers([PTR])
        packet.setAdditionals([huge])

        networkInterface.send(packet, undefined, callback)

        expect(networkInterface.hasRecentlySent(PTR)).to.be.true
        expect(networkInterface.hasRecentlySent(huge)).to.be.false
      })
    })

    it('should skip a packet the socket finds too big (EMSGSIZE)', function () {
      const { networkInterface, socket } = harness()
      const onError = sinon.spy()
      networkInterface.on('error', onError)

      socket.send.yields(Object.assign(new Error('too big'), { code: 'EMSGSIZE' }))

      const packet = new Packet()
      packet.setQuestions([question])
      networkInterface.send(packet, undefined, callback)

      expect(socket.send).to.have.been.calledOnce
      expect(callback).to.have.been.calledOnce
      expect(onError).to.not.have.been.called
      expect((networkInterface as any)._isBound).to.be.true
    })

    it('should not keep a part in the history that no socket sent', function () {
      const { networkInterface, socket } = harness()
      socket.send.yields(Object.assign(new Error('too big'), { code: 'EMSGSIZE' }))

      const packet = new Packet().setResponseBit().setAnswers([answer])
      packet.sender = 'one'
      networkInterface.send(packet, undefined, callback)

      expect(networkInterface.hasRecentlySent(answer)).to.be.false
      expect(networkInterface.lastSentBy(answer)).to.be.undefined
      expect(callback).to.have.been.calledOnce
    })

    it('should keep an earlier send in the history when a later one fails', function () {
      const { networkInterface, socket } = harness()

      const first = new Packet().setResponseBit().setAnswers([answer])
      first.sender = 'one'
      networkInterface.send(first, undefined, callback)

      socket.send.yields(Object.assign(new Error('too big'), { code: 'EMSGSIZE' }))
      const second = new Packet().setResponseBit().setAnswers([answer])
      second.sender = 'two'
      networkInterface.send(second, undefined, callback)

      expect(networkInterface.hasRecentlySent(answer)).to.be.true
      expect(networkInterface.lastSentBy(answer)).to.equal('one')
    })

    it('should keep running when the network is unreachable', function () {
      const { networkInterface, socket } = harness()
      const onError = sinon.spy()
      networkInterface.on('error', onError)

      socket.send.yields(Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' }))

      const packet = new Packet()
      packet.setQuestions([question])
      const sent = sinon.spy()
      networkInterface.send(packet, undefined, sent)

      expect(onError).to.not.have.been.called
      expect(sent).to.have.been.calledOnce
      expect((networkInterface as any)._isBound).to.be.true
    })

    it(
      'should _onError for anything else',
      withDone((done) => {
        const { networkInterface, socket } = harness()

        socket.send.yields(new Error())

        const packet = new Packet()
        packet.setQuestions([question])

        networkInterface.on('error', () => done())
        networkInterface.send(packet)
      })
    )
  })

  describe('#_onError()', function () {
    it('should shutdown and emit error', function () {
      const networkInterface = new NetworkInterface()
      sinon.stub(networkInterface, 'stop')
      sinon.stub(networkInterface, 'emit')

      const err = new Error()
      ;(networkInterface as any)._onError(err)

      expect(networkInterface.stop).to.have.been.called
      expect(networkInterface.emit).to.have.been.calledWith('error', err)
    })
  })

  describe('#stopUsing()', function () {
    it('should only shutdown when no one is using it anymore', function () {
      const networkInterface = new NetworkInterface()
      ;(networkInterface as any)._usingMe = 2

      sinon.stub(networkInterface, 'stop')

      networkInterface.stopUsing()
      expect(networkInterface.stop).to.not.have.been.called

      networkInterface.stopUsing()
      expect(networkInterface.stop).to.have.been.called
    })
  })

  describe('#stop()', function () {
    it('should remove all listeners from sockets before closing', function () {
      const networkInterface = new NetworkInterface()
      const socket = Fake.Socket()

      socket.close.callsFake(() => {
        socket.emit('close')
        return socket
      })

      socket.on('close', () => {
        throw new Error('Should remove listeners first!')
      })

      ;(networkInterface as any)._sockets = [socket]
      networkInterface.stop()
    })

    it('should not throw on socket.close() calls', function () {
      const networkInterface = new NetworkInterface()
      const socket = Fake.Socket()

      socket.close.throws('Already closed!')

      ;(networkInterface as any)._sockets = [socket]
      networkInterface.stop()
    })
  })
})
