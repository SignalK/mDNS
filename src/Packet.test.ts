import { describe, it, beforeEach } from 'vitest'
import { expect } from 'chai'
import sinon from 'sinon'

import * as fs from 'fs'
import * as path from 'path'

import _ from 'lodash'

import { BufferWrapper } from './BufferWrapper.js'
import {
  AAAARecord,
  ARecord,
  NSECRecord,
  PTRRecord,
  ResourceRecord,
  SRVRecord,
  TXTRecord
} from './ResourceRecord.js'
import { RType } from './constants.js'
import { QueryRecord } from './QueryRecord.js'

import { MAX_PACKET_SIZE, Packet } from './Packet.js'
import { Platform } from './Platform.js'

describe('Packet', () => {
  beforeEach(() => sinon.restore())

  const packetDir = path.resolve(import.meta.dirname, './../test-data/packets/')

  describe('#constructor', () => {
    it('should start with an empty packet', () => {
      expect(new Packet().isEmpty()).to.be.true
    })

    it('should create a packet from a given buffer', () => {
      sinon.stub(Packet.prototype, 'parseBuffer')

      const fakebuffer = Buffer.alloc(0)
      const packet = new Packet(fakebuffer)

      expect(packet.parseBuffer).to.have.been.calledWith(fakebuffer)
    })

    it('should make .isInvalid() false if parsing fails', () => {
      sinon.stub(Packet.prototype, 'parseBuffer').throws()
      sinon.stub(Packet.prototype, 'isValid').returns(true)
      const fakebuffer = Buffer.alloc(0)
      const packet = new Packet(fakebuffer)

      expect(packet.isValid()).to.be.false
    })
  })

  describe('#parseHeader', () => {
    it('should parse out header fields', () => {
      const buf = Buffer.from([0, 37, 0, 0, 0, 4, 0, 3, 0, 2, 0, 1])
      const wrapper = new BufferWrapper(buf)

      const header = Packet.prototype.parseHeader(wrapper)

      expect(header.ID).to.equal(37)
      expect(header.QDCount).to.equal(4)
      expect(header.ANCount).to.equal(3)
      expect(header.NSCount).to.equal(2)
      expect(header.ARCount).to.equal(1)
    })
  })

  describe('#writeHeader', () => {
    it('should write the header correctly', () => {
      const packet = new Packet()

      packet.header.ID = 45
      packet.header.QR = 1
      packet.header.OPCODE = 5
      packet.header.AA = 0
      packet.header.TC = 1
      packet.header.RD = 0
      packet.header.RA = 0
      packet.header.Z = 0
      packet.header.AD = 0
      packet.header.CD = 0
      packet.header.RCODE = 1

      packet.header.QDCount = 1
      packet.header.ANCount = 2
      packet.header.NSCount = 3
      packet.header.ARCount = 4

      packet.questions = <any>[1] // length = 1
      packet.answers = <any>[1, 2] // length = 2
      packet.authorities = <any>[1, 2, 3] // length = 3
      packet.additionals = <any>[1, 2, 3, 4] // length = 4

      const wrapper = new BufferWrapper()
      packet.writeHeader(wrapper)

      wrapper.seek(0) // reset position
      const header = Packet.prototype.parseHeader(wrapper)

      expect(header).to.eql(packet.header)
    })
  })

  describe('#parseBuffer', () => {
    const isResourceRecord = (record: unknown) => record instanceof ResourceRecord
    const isQueryRecord = (record: unknown) => record instanceof QueryRecord

    function expectRightTypes(packet: Packet) {
      expect(packet.questions.every(isQueryRecord)).to.be.true
      expect(packet.answers.every(isResourceRecord)).to.be.true
      expect(packet.additionals.every(isResourceRecord)).to.be.true
      expect(packet.authorities.every(isResourceRecord)).to.be.true
    }

    function generateTestFn(file: string, runTests: (packet: Packet) => void) {
      return () => {
        const data = fs.readFileSync(packetDir + '/' + file)
        const packet = new Packet(data)

        // if (debug.v.isEnabled) debug.v('%s:\n%s', file, hex.view(data));
        // debug('%s:\n%s', file, packet);

        expectRightTypes(packet)
        runTests(packet)
      }
    }

    function test(file: string, runTests: (packet: Packet) => void) {
      return it(file, generateTestFn(file, runTests))
    }

    test.only = function (file: string, runTests: (packet: Packet) => void) {
      return it.only(file, generateTestFn(file, runTests))
    }

    describe('should parse uncompressed packetDir', () => {
      test('service probe.uncompressed.bin', function (packet: Packet) {
        expect(packet.isProbe()).to.be.true
        expect(packet.questions).to.have.lengthOf(1)
        expect(packet.authorities).to.have.lengthOf(1)
      })

      test('service announcement.uncompressed.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(4)
        expect(packet.additionals).to.have.lengthOf(4)
      })

      test('service goodbye.uncompressed.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(1)
      })

      test('service announcement with large TXT.uncompressed.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(4)
        expect(packet.additionals).to.have.lengthOf(4)
      })

      test('enumerate query.uncompressed.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(5)
      })

      test('query with known answer.uncompressed.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(1)
        expect(packet.answers).to.have.lengthOf(1)
      })

      test('oddly repeated questions.uncompressed.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(4)
        expect(packet.answers).to.have.lengthOf(1)
      })

      test('query with lots of known answers.uncompressed.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(1)
        expect(packet.answers).to.have.lengthOf(9)
      })

      test('multiple queries, known answer, opt.uncompressed.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(8)
        expect(packet.answers).to.have.lengthOf(1)
        expect(packet.additionals).to.have.lengthOf(1)
      })

      test('answer with HINFO.uncompressed.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(1)
        expect(packet.additionals).to.have.lengthOf(1)
      })

      test('multiple announce with OPT.uncompressed.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(8)
        expect(packet.additionals).to.have.lengthOf(5)
      })

      test('chromecast probe.uncompressed.bin', function (packet: Packet) {
        expect(packet.isProbe()).to.be.true
        expect(packet.questions).to.have.lengthOf(2)
        expect(packet.authorities).to.have.lengthOf(3)
      })
    })

    describe('should parse compressed packetDir', () => {
      test('service probe.bin', function (packet: Packet) {
        expect(packet.isProbe()).to.be.true
        expect(packet.questions).to.have.lengthOf(1)
        expect(packet.authorities).to.have.lengthOf(1)
      })

      test('service announcement.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(4)
        expect(packet.additionals).to.have.lengthOf(4)
      })

      test('service goodbye.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(1)
      })

      test('service announcement with large TXT.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(4)
        expect(packet.additionals).to.have.lengthOf(4)
      })

      test('enumerate query.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(5)
      })

      test('query with known answer.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(1)
        expect(packet.answers).to.have.lengthOf(1)
      })

      test('oddly repeated questions.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(4)
        expect(packet.answers).to.have.lengthOf(1)
      })

      test('query with lots of known answers.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(1)
        expect(packet.answers).to.have.lengthOf(9)
      })

      test('multiple queries, known answer, opt.bin', function (packet: Packet) {
        expect(packet.isQuery()).to.be.true
        expect(packet.questions).to.have.lengthOf(8)
        expect(packet.answers).to.have.lengthOf(1)
        expect(packet.additionals).to.have.lengthOf(1)
      })

      test('answer with HINFO.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(1)
        expect(packet.additionals).to.have.lengthOf(1)
      })

      test('multiple announce with OPT.bin', function (packet: Packet) {
        expect(packet.isAnswer()).to.be.true
        expect(packet.answers).to.have.lengthOf(8)
        expect(packet.additionals).to.have.lengthOf(5)
      })

      test('chromecast probe.bin', function (packet: Packet) {
        expect(packet.isProbe()).to.be.true
        expect(packet.questions).to.have.lengthOf(2)
        expect(packet.authorities).to.have.lengthOf(3)
      })
    })
  })

  describe('#toBuffer', () => {
    describe('should write packet to buffer and do label compression', () => {
      const compressedFiles = fs
        .readdirSync(packetDir)
        .filter((name) => name.indexOf('uncompressed') === -1)

      compressedFiles.forEach((file) => {
        it(file, () => {
          const input = fs.readFileSync(packetDir + '/' + file)
          const packet = new Packet(input)
          const output = packet.toBuffer()

          // if (debug.v.isEnabled) {
          //   debug.v('%s:\n%s\n\nINPUT: \n%s\n\nOUTPUT: \n%s\n\nAre equal?: %s',
          //     file, packet,
          //     hex.view(input),
          //     hex.view(output),
          //     output.equals(input));
          // }

          expect(output.equals(input)).to.be.true
        })
      })
    })
  })

  describe('#isEmpty', () => {
    it('should be true for a query without questions or known answers', () => {
      expect(new Packet().isEmpty()).to.be.true
    })

    it('should be false for the known answers that continue a truncated query', () => {
      const continuation = new Packet()
      continuation.setAnswers([new PTRRecord({ name: '_http._tcp.local.', PTRDName: 'A' })])

      expect(continuation.isEmpty()).to.be.false
    })
  })

  describe('#split', () => {
    const service = 'Instance._http._tcp.local.'
    const host = 'host.local.'

    // n entries of 244 bytes; validate() allows up to 1300 bytes of TXT
    function txt(name: string, n: number) {
      const entries = Array.from({ length: n }, (_, i) => [`k${i}`, 'x'.repeat(240)])
      return new TXTRecord({ name, txt: Object.fromEntries(entries) })
    }

    const addresses = Array.from(
      { length: 8 },
      (_, i) => new AAAARecord({ name: host, address: `2001:db8::${i + 1}` })
    )

    const knownAnswers = Array.from(
      { length: 60 },
      (_, i) =>
        new PTRRecord({ name: '_http._tcp.local.', PTRDName: `Instance ${i}._http._tcp.local.` })
    )

    function expectFits(packets: Packet[]) {
      packets.forEach((packet) => {
        expect(packet.toBuffer().length).to.be.at.most(MAX_PACKET_SIZE)
      })
    }

    it('should fit an Ethernet frame over IPv6', () => {
      expect(MAX_PACKET_SIZE).to.equal(1500 - 40 - 8)
    })

    it('should return a packet that fits as it is', () => {
      const packet = new Packet()
      packet.setQuestions([new QueryRecord({ name: service })])
      packet.setAnswers(knownAnswers.slice(0, 2))

      const packets = packet.split()

      expect(packets).to.have.lengthOf(1)
      expect(packets[0]).to.equal(packet)
    })

    it('should split a response into packets that fit', () => {
      const packet = new Packet()
      packet.setResponseBit()
      packet.setAnswers([txt(service, 5), ...addresses])
      expect(packet.toBuffer().length).to.be.above(MAX_PACKET_SIZE)

      const packets = packet.split()

      expect(packets.length).to.be.above(1)
      expectFits(packets)
      expect(packets.flatMap((p) => p.answers)).to.eql(packet.answers)
      packets.forEach((p) => {
        expect(p.header.QR).to.equal(1)
        expect(p.header.AA).to.equal(1)
        expect(p.header.TC).to.equal(0) // RFC 6762 18.5: never in multicast responses
      })
    })

    it('should keep the additionals of an answer with it', () => {
      const SRV = new SRVRecord({ name: service, target: host, port: 80 })
      const PTR = new PTRRecord({
        name: '_http._tcp.local.',
        PTRDName: service,
        additionals: [SRV, ...addresses]
      })

      const packet = new Packet()
      packet.setResponseBit()
      packet.setAnswers([txt('Other._http._tcp.local.', 5), PTR])
      packet.setAdditionals([SRV, ...addresses])

      const packets = packet.split()

      expect(packets).to.have.lengthOf(2)
      expectFits(packets)
      expect(packets[0].additionals).to.be.empty
      expect(packets[1].answers).to.eql([PTR])
      expect(packets[1].additionals).to.eql([SRV, ...addresses])
    })

    it('should drop the additionals that do not fit with their answer', () => {
      const first = txt(service, 5)
      const second = txt('Other._http._tcp.local.', 5)
      const PTR = new PTRRecord({
        name: '_http._tcp.local.',
        PTRDName: service,
        additionals: [first, second]
      })

      const packet = new Packet()
      packet.setResponseBit()
      packet.setAnswers([PTR])
      packet.setAdditionals([first, second])

      const packets = packet.split()

      expect(packets).to.have.lengthOf(1)
      expectFits(packets)
      expect(packets[0].answers).to.eql([PTR])
      expect(packets[0].additionals).to.eql([first])
    })

    it('should send a record bigger than the limit alone', () => {
      const huge = txt(service, 7)
      const A = new ARecord({ name: host, address: '192.168.1.5' })

      const packet = new Packet()
      packet.setResponseBit()
      packet.setAnswers([A, huge, ...addresses])

      const packets = packet.split()

      expect(packets.map((p) => p.answers)).to.eql([[A], [huge], addresses])
      expect(packets[1].toBuffer().length).to.be.above(MAX_PACKET_SIZE)
    })

    it('should send the known answers that do not fit after the question, with TC set', () => {
      const question = new QueryRecord({ name: '_http._tcp.local.', qtype: RType.PTR })
      const packet = new Packet()
      packet.setQuestions([question])
      packet.setAnswers(knownAnswers)

      const packets = packet.split()
      const [first, ...rest] = packets

      expect(packets.length).to.be.above(1)
      expectFits(packets)
      expect(first.questions).to.eql([question])
      expect(packets.flatMap((p) => p.answers)).to.eql(knownAnswers)

      // RFC 6762 7.2: the rest follows without questions, TC set on all but the last
      expect(packets.map((p) => p.header.TC)).to.eql([...rest.map(() => 1), 0])
      rest.forEach((p) => {
        expect(p.questions).to.be.empty
        expect(p.isQuery()).to.be.true
        expect(p.isEmpty()).to.be.false
      })
    })

    // 30 questions with distinct 63-byte labels are more than one packet holds
    const manyQuestions = Array.from(
      { length: 30 },
      (_, i) => new QueryRecord({ name: `${String(i).padStart(2, '0')}${'q'.repeat(61)}.local.` })
    )

    it('should spread questions that do not fit in one packet over several', () => {
      const packet = new Packet()
      packet.setQuestions(manyQuestions)
      packet.setAnswers(knownAnswers.slice(0, 5))
      expect(packet.toBuffer().length).to.be.above(MAX_PACKET_SIZE)

      const packets = packet.split()

      expect(packets.length).to.be.above(1)
      expectFits(packets)
      expect(packets.flatMap((p) => p.questions)).to.eql(manyQuestions)
      expect(packets.flatMap((p) => p.answers)).to.eql(knownAnswers.slice(0, 5))
      expect(packets.map((p) => p.header.TC)).to.eql([...packets.slice(1).map(() => 1), 0])
    })

    it('should keep a legacy unicast response with too many questions within the limit', () => {
      const packet = new Packet()
      packet.header.ID = 4321
      packet.setResponseBit()
      packet.setQuestions(manyQuestions)
      packet.setAnswers(addresses.slice(0, 1))

      const packets = packet.split()

      expect(packets).to.have.lengthOf(1)
      expectFits(packets)
      expect(packets[0].header.TC).to.equal(1)
      const { questions } = packets[0]
      expect(questions.length).to.be.within(1, manyQuestions.length - 1)
      expect(questions).to.eql(manyQuestions.slice(0, questions.length))
    })

    it('should cut a legacy unicast response to one packet with TC set', () => {
      const question = new QueryRecord({ name: host, qtype: RType.AAAA })

      const packet = new Packet()
      packet.header.ID = 4321
      packet.setResponseBit()
      packet.setQuestions([question])
      packet.setAnswers([txt(service, 5), ...addresses])

      const packets = packet.split()

      expect(packets).to.have.lengthOf(1)
      expectFits(packets)
      expect(packets[0].header.ID).to.equal(4321)
      expect(packets[0].header.TC).to.equal(1) // RFC 6762 18.5
      expect(packets[0].questions).to.eql([question])

      // the answers that fit, in order; the rest is left out
      const { answers } = packets[0]
      expect(answers.length).to.be.within(1, packet.answers.length - 1)
      expect(answers).to.eql(packet.answers.slice(0, answers.length))
    })

    it('should not set TC on a legacy unicast response that only lost additionals', () => {
      const first = txt(service, 5)
      const second = txt('Other._http._tcp.local.', 5)
      const PTR = new PTRRecord({
        name: '_http._tcp.local.',
        PTRDName: service,
        additionals: [first, second]
      })

      const packet = new Packet()
      packet.header.ID = 4321
      packet.setResponseBit()
      packet.setQuestions([new QueryRecord({ name: '_http._tcp.local.' })])
      packet.setAnswers([PTR])
      packet.setAdditionals([first, second])

      const packets = packet.split()

      expect(packets).to.have.lengthOf(1)
      expectFits(packets)
      expect(packets[0].header.TC).to.equal(0)
      expect(packets[0].answers).to.eql([PTR])
      expect(packets[0].additionals).to.eql([first])
    })

    it('should not split a probe', () => {
      const packet = new Packet()
      packet.setQuestions([new QueryRecord({ name: service })])
      packet.setAuthorities([txt(service, 5), ...addresses])
      expect(packet.toBuffer().length).to.be.above(MAX_PACKET_SIZE)

      const packets = packet.split()

      expect(packets).to.have.lengthOf(1)
      expect(packets[0]).to.equal(packet)
    })
  })

  describe('#equals', () => {
    const A = new QueryRecord({ name: 'A' })
    const B = new QueryRecord({ name: 'B' })
    const C = new TXTRecord({ name: 'C' })
    const D = new TXTRecord({ name: 'D' })

    const packet_1 = new Packet()
    packet_1.setQuestions([A, B])

    const packet_2 = new Packet()
    packet_2.setAnswers([C, D])

    const packet_3 = new Packet()
    packet_3.setAnswers(<any[]>[A, B])
    packet_3.setAdditionals([C])

    const packet_4 = new Packet() // <-- same, but diff object
    packet_4.setAnswers(<any[]>[A, B])
    packet_4.setAdditionals([C])

    const packet_5 = new Packet()
    packet_5.setAnswers(<any[]>[A, A, B]) // <-- repeats
    packet_5.setAdditionals([C])

    const packet_6 = new Packet() // <-- empty

    it('return false if packets are not equal', () => {
      expect(packet_1.equals(packet_2)).to.be.false
      expect(packet_2.equals(packet_1)).to.be.false
      expect(packet_2.equals(packet_3)).to.be.false
      expect(packet_4.equals(packet_5)).to.be.false
    })

    it('return true if packets are equal', () => {
      expect(packet_1.equals(packet_1)).to.be.true
      expect(packet_3.equals(packet_4)).to.be.true
      expect(packet_6.equals(packet_6)).to.be.true
    })
  })

  describe('#toString', () => {
    describe('should look pretty and not throw', () => {
      const files = fs.readdirSync(packetDir)

      files.forEach((file) => {
        it(file, () => {
          const input = fs.readFileSync(packetDir + '/' + file)
          const packet = new Packet(input)

          packet.toString() // shouldn't throw
        })
      })
    })
  })

  describe('#isLocal()', () => {
    function stubInterfaces() {
      sinon.stub(Platform, 'getNetworkInterfaces').returns(<any>{
        wlan0: [
          { address: '192.168.1.5', family: 'IPv4', internal: false },
          { address: 'fe80::7b30:7b30:7b30:7b30', family: 'IPv6', internal: false }
        ]
      })
    }

    it('should be true for a packet from one of our addresses', () => {
      stubInterfaces()
      expect(new Packet(undefined, { address: '192.168.1.5' }).isLocal()).to.be.true
    })

    it('should be true for a link-local IPv6 origin with its zone', () => {
      stubInterfaces()
      const packet = new Packet(undefined, { address: 'fe80::7b30:7b30:7b30:7b30%wlan0' })

      expect(packet.isLocal()).to.be.true
    })

    it('should be false for another host', () => {
      stubInterfaces()
      expect(new Packet(undefined, { address: 'fe80::1%wlan0' }).isLocal()).to.be.false
    })
  })

  describe('with a compression pointer loop', () => {
    it('should parse to an invalid packet instead of hanging', () => {
      const query = Buffer.from('000000000001000000000000c00c00010001', 'hex')

      expect(new Packet(query).isValid()).to.be.false
    })
  })

  describe('with a record whose rdata does not fit its rdlength', () => {
    function fqdn(name: string) {
      const wrapper = new BufferWrapper()
      wrapper.writeFQDN(name)
      return wrapper.unwrap()
    }

    // an authoritative response with the given answers, each as name, type and rdata
    function wire(...answers: [string, number, Buffer][]) {
      const header = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, answers.length, 0, 0, 0, 0])
      const records = answers.map(([name, rrtype, rdata]) => {
        const fixed = Buffer.alloc(10)
        fixed.writeUInt16BE(rrtype, 0)
        fixed.writeUInt16BE(0x8001, 2) // IN, cache flush
        fixed.writeUInt32BE(120, 4)
        fixed.writeUInt16BE(rdata.length, 8)
        return Buffer.concat([fqdn(name), fixed, rdata])
      })
      return Buffer.concat([header, ...records])
    }

    const response = (...answers: [string, number, Buffer][]) => new Packet(wire(...answers))

    const A: [string, number, Buffer] = ['h.local.', RType.A, Buffer.from([192, 168, 1, 7])]
    const strings = (...strs: string[]) =>
      Buffer.concat(strs.map((str) => Buffer.concat([Buffer.from([str.length]), Buffer.from(str)])))

    it('should read an NSEC record with a second window and the record after it', () => {
      const nsec = Buffer.concat([
        fqdn('h.local.'),
        Buffer.from([0, 4, 0x40, 0, 0, 0x08]), // window 0: A, AAAA
        Buffer.from([1, 1, 0x40]) // window 1: type 257
      ])
      const packet = response(['h.local.', RType.NSEC, nsec], A)

      expect(packet.isValid()).to.be.true
      expect((packet.answers[0] as NSECRecord).existing).to.eql([RType.A, RType.AAAA])
      expect(packet.answers[1]).to.include({ name: 'h.local.', address: '192.168.1.7' })
    })

    it('should drop an A record with a short rdata, but not the record after it', () => {
      const packet = response(['h.local.', RType.A, Buffer.from([192, 168])], A)

      expect(packet.isValid()).to.be.true
      expect(packet.answers).to.have.lengthOf(1)
      expect(packet.answers[0]).to.include({ name: 'h.local.', address: '192.168.1.7' })
    })

    it('should drop an SRV record with bytes after its target, but not the record after it', () => {
      const srv = Buffer.concat([
        Buffer.from([0, 0, 0, 0, 0, 80]),
        fqdn('h.local.'),
        Buffer.from([1, 2])
      ])
      const packet = response(['i._http._tcp.local.', RType.SRV, srv], A)

      expect(packet.isValid()).to.be.true
      expect(packet.answers).to.have.lengthOf(1)
      expect(packet.answers[0]).to.include({ name: 'h.local.', address: '192.168.1.7' })
    })

    it('should drop a malformed NSEC record, but not the packet (RFC 6762 6.1)', () => {
      const nsec = Buffer.concat([fqdn('h.local.'), Buffer.from([0, 40]), Buffer.alloc(40)])
      const packet = response(['h.local.', RType.NSEC, nsec], A)

      expect(packet.isValid()).to.be.true
      expect(packet.answers).to.have.lengthOf(1)
      expect(packet.answers[0]).to.include({ name: 'h.local.', address: '192.168.1.7' })
    })

    it('should read a TXT record past an empty string, and the record after it', () => {
      const txt = Buffer.concat([strings('a=1'), Buffer.from([0]), strings('b=2')])
      const packet = response(['i._http._tcp.local.', RType.TXT, txt], A)

      expect(packet.isValid()).to.be.true
      expect((packet.answers[0] as TXTRecord).txt).to.eql({ a: '1', b: '2' })
      expect(packet.answers[1]).to.include({ name: 'h.local.', address: '192.168.1.7' })
    })

    it('should be invalid when an rdata runs past the end of the packet', () => {
      const HINFO = 13 // read as an unknown record
      const buffer = wire(['h.local.', HINFO, Buffer.alloc(100)])

      expect(new Packet(buffer.subarray(0, buffer.length - 50)).isValid()).to.be.false
    })
  })
})
