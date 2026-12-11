import { describe, it } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

import { expect } from 'chai'
import _ from 'lodash'

import { BufferWrapper } from './BufferWrapper.js'
import { QueryRecord } from './QueryRecord.js'
import { RType } from './constants.js'
import { RClass } from './constants.js'

import {
  AAAARecord,
  ARecord,
  NSECRecord,
  PTRRecord,
  ResourceRecord,
  SRVRecord,
  TXTRecord,
  UnknownResourceRecord
} from './ResourceRecord.js'

describe('ResourceRecord', function () {
  const packetDir = path.resolve(import.meta.dirname, './../test-data/records/')

  function getFile(file: string) {
    const buffer = fs.readFileSync(packetDir + '/' + file)
    return new BufferWrapper(buffer)
  }

  // a record as on the wire, with the given rdata, and an A record after it
  function wireRecord(rrtype: number, rdata: Buffer) {
    const wrapper = new BufferWrapper()
    wrapper.writeFQDN('Test.')
    wrapper.writeUInt16BE(rrtype)
    wrapper.writeUInt16BE(RClass.IN)
    wrapper.writeUInt32BE(4500)
    wrapper.writeUInt16BE(rdata.length)
    wrapper.add(rdata)
    const end = wrapper.tell()

    new ARecord({ name: 'Next.', address: '192.168.1.7' }).writeTo(wrapper)

    return { wrapper: new BufferWrapper(wrapper.unwrap()), end }
  }

  function fqdn(name: string) {
    const wrapper = new BufferWrapper()
    wrapper.writeFQDN(name)
    return wrapper.unwrap()
  }

  describe('#constructor', function () {
    it('should throw an error, use ::fromBuffer instead', function () {
      expect(() => new (ResourceRecord as any)()).to.throw(Error)
    })
  })

  describe('ARecord', function () {
    describe('#constructor', function () {
      it('should make new record from given fields & defaults', function () {
        const record = new ARecord({
          name: 'test.local.',
          address: '1.1.1.1',
          additionals: ['fake record' as any]
        })

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(ARecord)

        expect(record).to.include({
          rrtype: RType.A,
          rrclass: RClass.IN,
          name: 'test.local.',
          ttl: 120,
          isUnique: true,
          address: '1.1.1.1'
        })

        expect(record.additionals).to.have.members(['fake record'])
      })

      it('should throw if record not given a name', function () {
        expect(() => new (ARecord as any)()).to.throw(Error)
        expect(() => new (ARecord as any)({})).to.throw(Error)
        expect(() => new ARecord({ name: '' })).to.throw(Error)
      })
    })

    describe('::fromBuffer', function () {
      it('A.bin', function () {
        const wrapper = getFile('A.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(ARecord)

        expect(record).to.include({
          rrtype: RType.A,
          rrclass: RClass.IN,
          name: 'box.local.',
          ttl: 120,
          isUnique: true,
          address: '169.254.22.58'
        })
      })

      it('should skip a record whose rdata is not 4 bytes and go on after it', function () {
        for (const rdata of [Buffer.from([192, 168]), Buffer.from([192, 168, 1, 7, 9])]) {
          const { wrapper, end } = wireRecord(RType.A, rdata)

          expect(ResourceRecord.fromBuffer(wrapper), `${rdata.length} bytes`).to.be.undefined
          expect(wrapper.tell()).to.equal(end)
          expect(ResourceRecord.fromBuffer(wrapper)).to.include({ address: '192.168.1.7' })
        }
      })
    })
  })

  describe('PTRRecord', function () {
    describe('#constructor', function () {
      it('should make new record from given fields & defaults', function () {
        const record = new PTRRecord({
          name: '_service._tcp.local.',
          PTRDName: 'test._service._tcp.local.'
        })

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(PTRRecord)

        expect(record).to.include({
          rrtype: RType.PTR,
          rrclass: RClass.IN,
          name: '_service._tcp.local.',
          ttl: 4500,
          isUnique: false,
          PTRDName: 'test._service._tcp.local.'
        })
      })
    })

    describe('::fromBuffer', function () {
      it('PTR-service.bin', function () {
        const wrapper = getFile('PTR-service.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(PTRRecord)

        expect(record).to.include({
          rrtype: RType.PTR,
          rrclass: RClass.IN,
          name: '_service._tcp.local.',
          ttl: 4500,
          isUnique: false,
          PTRDName: 'test._service._tcp.local.'
        })
      })

      it('PTR-enumerator.bin', function () {
        const wrapper = getFile('PTR-enumerator.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(PTRRecord)

        expect(record).to.include({
          rrtype: RType.PTR,
          rrclass: RClass.IN,
          name: '_services._dns-sd._udp.local.',
          ttl: 4500,
          isUnique: false,
          PTRDName: '_service._tcp.local.'
        })
      })

      it('PTR-goodbye.bin', function () {
        const wrapper = getFile('PTR-goodbye.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(PTRRecord)

        expect(record).to.include({
          rrtype: RType.PTR,
          rrclass: RClass.IN,
          name: '_service._tcp.local.',
          ttl: 0,
          isUnique: false,
          PTRDName: 'test._service._tcp.local.'
        })
      })
    })
  })

  describe('TXTRecord', function () {
    describe('#constructor', function () {
      it('should make new record from given fields & defaults', function () {
        const record = new TXTRecord({
          name: 'test._service._tcp.local.',
          txt: { key: Buffer.from('value') }
        })

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(TXTRecord)

        expect(record).to.include({
          rrtype: RType.TXT,
          rrclass: RClass.IN,
          name: 'test._service._tcp.local.',
          ttl: 4500,
          isUnique: true
        })

        expect(record.txt).to.eql({ key: 'value' })
        expect(record.txtRaw).to.eql({ key: Buffer.from('value') })
      })
    })

    describe('::fromBuffer', function () {
      it('TXT-empty.bin', function () {
        const wrapper = getFile('TXT-empty.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(TXTRecord)

        expect(record).to.include({
          rrtype: RType.TXT,
          rrclass: RClass.IN,
          name: 'test._service._tcp.local.',
          ttl: 4500,
          isUnique: true
        })

        const txtRecord = record as TXTRecord
        expect(txtRecord.txt).to.be.empty
        expect(txtRecord.txtRaw).to.be.empty
      })

      it('TXT-false.bin', function () {
        const wrapper = getFile('TXT-false.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(TXTRecord)

        expect(record).to.include({
          rrtype: RType.TXT,
          rrclass: RClass.IN,
          name: 'BOX@TuneBlade._http._tcp.local.',
          ttl: 4500,
          isUnique: true
        })

        const txtRecord = record as TXTRecord
        expect(txtRecord.txt).to.eql({ Password: 'False' }) // <- a string!
        expect(txtRecord.txtRaw).to.eql({ Password: Buffer.from('False') })
      })

      it('TXT-large.bin', function () {
        const wrapper = getFile('TXT-large.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(TXTRecord)

        expect(record).to.include({
          rrtype: RType.TXT,
          rrclass: RClass.IN,
          name: 'Test._testlargetxt._tcp.local.',
          ttl: 4500,
          isUnique: true
        })

        const expected = { GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG: true }

        const txtRecord = record as TXTRecord
        expect(txtRecord.txt).to.include(expected)
        expect(txtRecord.txtRaw).to.include(expected)
      })
    })

    describe('#_readRData', function () {
      function makeTXT(data: string) {
        const wrapper = new BufferWrapper()
        wrapper.writeFQDN('Test.')
        wrapper.writeUInt16BE(RType.TXT)
        wrapper.writeUInt16BE(RClass.IN)
        wrapper.writeUInt32BE(4500)

        const rdataStartPos = wrapper.tell()
        wrapper.skip(2) // <- rdata length goes here

        wrapper.writeUInt8(data.length)
        wrapper.writeString(data)

        const endRData = wrapper.tell()

        wrapper.seek(rdataStartPos)
        wrapper.writeUInt16BE(endRData - rdataStartPos - 2) // <- rdata length
        wrapper.seek(0) // <- reset position

        return wrapper
      }

      /** A TXT record from raw strings, each given as bytes. */
      function makeRawTXT(strings: Buffer[], rrclass: number = RClass.IN) {
        const wrapper = new BufferWrapper()
        wrapper.writeFQDN('Test.')
        wrapper.writeUInt16BE(RType.TXT)
        wrapper.writeUInt16BE(rrclass)
        wrapper.writeUInt32BE(4500)

        const rdata = Buffer.concat(
          strings.map((str) => Buffer.concat([Buffer.from([str.length]), str]))
        )
        wrapper.writeUInt16BE(rdata.length)
        wrapper.add(rdata)
        wrapper.seek(0)

        return wrapper
      }

      /** Writes the record and reads it back. */
      function roundTrip(record: ResourceRecord) {
        const out = new BufferWrapper()
        record.writeTo(out)
        return {
          bytes: out.unwrap(),
          again: ResourceRecord.fromBuffer(new BufferWrapper(out.unwrap()))
        }
      }

      it('should ignore a key that is not UTF-8, and still write the record', function () {
        const bad = Buffer.alloc(100, 0xff)
        const record = ResourceRecord.fromBuffer(
          makeRawTXT([bad, Buffer.from('ok=1')])
        ) as TXTRecord

        expect(record.txt).to.eql({ ok: '1' })
        expect(() => roundTrip(record)).to.not.throw()
        expect((roundTrip(record).again as TXTRecord).txt).to.eql({ ok: '1' })
      })

      it('should keep a value that is not UTF-8 byte for byte, in a clone too', function () {
        const str = Buffer.concat([Buffer.from('a='), Buffer.alloc(246, 0xff)])
        const record = ResourceRecord.fromBuffer(makeRawTXT([str])) as TXTRecord
        const clone = record.clone()

        expect(clone.txtRaw.a).to.eql(Buffer.alloc(246, 0xff))
        expect(clone.equals(record)).to.be.true
        expect(() => roundTrip(clone)).to.not.throw()
        expect(roundTrip(clone).bytes.equals(roundTrip(record).bytes)).to.be.true
      })

      it('should keep a UTF-8 key as it is, byte for byte', function () {
        const str = Buffer.from('größe=1')
        const record = ResourceRecord.fromBuffer(makeRawTXT([str])) as TXTRecord

        expect(record.txt).to.eql({ größe: '1' })
        expect(roundTrip(record).bytes.includes(Buffer.concat([Buffer.from([str.length]), str]))).to
          .be.true
      })

      it('should ignore strings without a key (RFC 6763 6.4)', function () {
        const record = ResourceRecord.fromBuffer(
          makeRawTXT([Buffer.from('=value'), Buffer.from('key=1')])
        ) as TXTRecord

        expect(record.txt).to.eql({ key: '1' })
      })

      it('should take only the first copy of a key, in any case (RFC 6763 6.4)', function () {
        const record = ResourceRecord.fromBuffer(
          makeRawTXT([Buffer.from('Key=1'), Buffer.from('key=2'), Buffer.from('KEY')])
        ) as TXTRecord

        expect(record.txt).to.eql({ Key: '1' })
      })

      it('should split at the first =', function () {
        const record = ResourceRecord.fromBuffer(makeRawTXT([Buffer.from('a=b=c')])) as TXTRecord

        expect(record.txt).to.eql({ a: 'b=c' })
      })

      it('should keep keys named like object properties', function () {
        const record = ResourceRecord.fromBuffer(
          makeRawTXT([Buffer.from('constructor=1'), Buffer.from('toString')])
        ) as TXTRecord

        expect(record.txt).to.eql({ constructor: '1', toString: true })
        expect(() => roundTrip(record)).to.not.throw()
      })

      it('should ignore a __proto__ key', function () {
        const record = ResourceRecord.fromBuffer(
          makeRawTXT([Buffer.from('__proto__=x'), Buffer.from('a=1')])
        ) as TXTRecord

        expect(record.txt).to.eql({ a: '1' })
        expect(Object.getPrototypeOf(record.txtRaw)).to.equal(Object.prototype)
      })

      it('key=value -> {key: value}', function () {
        const wrapper = makeTXT('key=value')
        const record = ResourceRecord.fromBuffer(wrapper)

        const txtRecord = record as TXTRecord
        expect(txtRecord.txt).to.eql({ key: 'value' })
        expect(txtRecord.txtRaw).to.eql({ key: Buffer.from('value') })
      })

      it('key= -> {key: null}', function () {
        const wrapper = makeTXT('key=')
        const record = ResourceRecord.fromBuffer(wrapper)

        const txtRecord = record as TXTRecord
        expect(txtRecord.txt).to.eql({ key: null })
        expect(txtRecord.txtRaw).to.eql({ key: null })
      })

      it('key -> {key: true}', function () {
        const wrapper = makeTXT('key')
        const record = ResourceRecord.fromBuffer(wrapper)

        const txtRecord = record as TXTRecord
        expect(txtRecord.txt).to.eql({ key: true })
        expect(txtRecord.txtRaw).to.eql({ key: true })
      })

      it('should skip empty strings and read up to the end of the rdata', function () {
        const rdata = Buffer.from('\x03a=1\x00\x03b=2\x00')
        const { wrapper, end } = wireRecord(RType.TXT, rdata)

        const record = ResourceRecord.fromBuffer(wrapper) as TXTRecord

        expect(record.txt).to.eql({ a: '1', b: '2' })
        expect(wrapper.tell()).to.equal(end)
      })

      it('should skip a record whose last string runs past the end of the rdata', function () {
        const { wrapper, end } = wireRecord(RType.TXT, Buffer.from('\x03a=1\x05b=2'))

        expect(ResourceRecord.fromBuffer(wrapper)).to.be.undefined
        expect(wrapper.tell()).to.equal(end)
      })
    })
  })

  describe('AAAARecord', function () {
    describe('#constructor', function () {
      it('should make new record from given fields & defaults', function () {
        const record = new AAAARecord({
          name: 'test.local.',
          address: '::1',
          ttl: 333
        })

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(AAAARecord)

        expect(record).to.include({
          rrtype: RType.AAAA,
          rrclass: RClass.IN,
          name: 'test.local.',
          ttl: 333,
          isUnique: true,
          address: '::1'
        })
      })
    })

    describe('::fromBuffer', function () {
      it('AAAA.bin', function () {
        const wrapper = getFile('AAAA.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(AAAARecord)

        expect(record).to.include({
          rrtype: RType.AAAA,
          rrclass: RClass.IN,
          name: 'box.local.',
          ttl: 120,
          isUnique: true,
          address: 'fe80::c5b:7534:952d:163a'
        })
      })
    })

    describe('#_writeRData', function () {
      it('should write an IPv4-mapped address', function () {
        const wrapper = new BufferWrapper()
        new AAAARecord({ name: 'Test.', address: '::ffff:192.168.1.1' })._writeRData(wrapper)

        expect(wrapper.unwrap().toString('hex')).to.equal('00000000000000000000ffffc0a80101')
      })
    })
  })

  describe('SRVRecord', function () {
    describe('#constructor', function () {
      it('should make new record from given fields & defaults', function () {
        const record = new SRVRecord({
          name: 'test._service._tcp.local.',
          target: 'box.local.',
          port: 9000
        })

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(SRVRecord)

        expect(record).to.include({
          rrtype: RType.SRV,
          rrclass: RClass.IN,
          name: 'test._service._tcp.local.',
          ttl: 120,
          isUnique: true,
          target: 'box.local.',
          port: 9000
        })
      })
    })

    describe('::fromBuffer', function () {
      it('SRV.bin', function () {
        const wrapper = getFile('SRV.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(SRVRecord)

        expect(record).to.include({
          rrtype: RType.SRV,
          rrclass: RClass.IN,
          name: 'test._service._tcp.local.',
          ttl: 120,
          isUnique: true,
          target: 'box.local.',
          port: 9090,
          priority: 0,
          weight: 0
        })
      })
    })
  })

  describe('NSECRecord', function () {
    describe('#constructor', function () {
      it('should make new record from given fields & defaults', function () {
        const record = new NSECRecord({
          name: 'test._service._tcp.local.',
          existing: [RType.SRV, RType.TXT]
        })

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(NSECRecord)

        expect(record).to.include({
          rrtype: RType.NSEC,
          rrclass: RClass.IN,
          name: 'test._service._tcp.local.',
          ttl: 120,
          isUnique: true
        })

        expect(record.existing).to.have.members([RType.TXT, RType.SRV])
      })
    })

    describe('::fromBuffer', function () {
      it('NSEC-addresses.bin', function () {
        const wrapper = getFile('NSEC-addresses.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(NSECRecord)

        expect(record).to.include({
          rrtype: RType.NSEC,
          rrclass: RClass.IN,
          name: 'box.local.',
          ttl: 120,
          isUnique: true
        })

        const nsecRecord = record as NSECRecord
        expect(nsecRecord.existing).to.have.members([RType.A, RType.AAAA])
      })

      it('NSEC-service.bin', function () {
        const wrapper = getFile('NSEC-service.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(NSECRecord)

        expect(record).to.include({
          rrtype: RType.NSEC,
          rrclass: RClass.IN,
          name: 'test._service._tcp.local.',
          ttl: 4500,
          isUnique: true
        })

        const nsecRecord = record as NSECRecord
        expect(nsecRecord.existing).to.have.members([RType.TXT, RType.SRV])
      })
    })

    describe('#_readRData', function () {
      it('should only parse restricted form and ignore blocks > 255', function () {
        const wrapper = new BufferWrapper()
        wrapper.writeFQDN('Test.')
        wrapper.writeUInt16BE(RType.NSEC)
        wrapper.writeUInt16BE(RClass.IN)
        wrapper.writeUInt32BE(4500)

        const rdataStartPos = wrapper.tell()
        wrapper.skip(2) // <- rdata length goes here

        wrapper.writeFQDN('Test.')
        wrapper.writeUInt8(1) // block 1
        wrapper.writeUInt8(1) // bitfield length (1 octet)
        wrapper.writeUInt8(1 << 6) // RType.A (01000000)

        const finalPos = wrapper.tell()

        wrapper.seek(rdataStartPos)
        wrapper.writeUInt16BE(finalPos - rdataStartPos - 2) // <- rdata length
        wrapper.seek(0) // <- reset position

        const record = ResourceRecord.fromBuffer(wrapper)

        const nsecRecord = record as NSECRecord
        expect(nsecRecord.existing).to.be.empty
        expect(wrapper.tell()).to.equal(finalPos)
      })

      it('should ignore bad records with bitfield length > 32', function () {
        const wrapper = new BufferWrapper()
        wrapper.writeFQDN('Test.')
        wrapper.writeUInt16BE(RType.NSEC)
        wrapper.writeUInt16BE(RClass.IN)
        wrapper.writeUInt32BE(4500)

        const rdataStartPos = wrapper.tell()
        wrapper.skip(2) // <- rdata length goes here

        wrapper.writeFQDN('Test.')
        wrapper.writeUInt8(0) // block 0
        wrapper.writeUInt8(44) // bitfield length (44 octets)
        wrapper.writeUInt8(1 << 6) // RType.A (01000000)

        const finalPos = wrapper.tell()

        wrapper.seek(rdataStartPos)
        wrapper.writeUInt16BE(finalPos - rdataStartPos - 2) // <- rdata length
        wrapper.seek(0) // <- reset position

        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.undefined
        expect(wrapper.tell()).to.equal(finalPos)
      })

      it('should read every window and keep window 0', function () {
        const rdata = Buffer.concat([
          fqdn('Test.'),
          Buffer.from([0, 1, 0x40]), // window 0: A
          Buffer.from([1, 1, 0x40]), // window 1: type 257
          Buffer.from([2, 2, 0, 0x80]) // window 2: type 520
        ])
        const { wrapper, end } = wireRecord(RType.NSEC, rdata)

        const record = ResourceRecord.fromBuffer(wrapper) as NSECRecord

        expect(record.existing).to.eql([RType.A])
        expect(wrapper.tell()).to.equal(end)
      })
    })

    describe('#_writeRData', function () {
      it('should not throw if `existing` is empty', function () {
        const wrapper = new BufferWrapper()
        const record = new NSECRecord({ name: 'Empty' })

        expect(() => record._writeRData(wrapper)).to.not.throw(Error)
      })

      it('should write no window if `existing` is empty, and read it back', function () {
        const record = new NSECRecord({ name: 'Empty.' })
        const wrapper = new BufferWrapper()
        record.writeTo(wrapper)

        const parsed = ResourceRecord.fromBuffer(new BufferWrapper(wrapper.unwrap()))

        expect(parsed).to.be.instanceof(NSECRecord)
        expect((parsed as NSECRecord).existing).to.eql([])
        expect(parsed!.equals(record)).to.be.true
      })

      it('should write a bitmap long enough for its highest type', function () {
        for (const existing of [[RType.TXT], [RType.A, 8], [RType.SRV, RType.TXT]]) {
          const record = new NSECRecord({ name: 'Test.', existing: [...existing] })
          const wrapper = new BufferWrapper()
          record.writeTo(wrapper)

          const parsed = ResourceRecord.fromBuffer(new BufferWrapper(wrapper.unwrap()))

          expect((parsed as NSECRecord)?.existing, String(existing)).to.eql(record.existing)
        }
      })
    })
  })

  describe('UnknownRecord', function () {
    describe('#constructor', function () {
      it('should make new record from given fields & defaults', function () {
        const rdata = Buffer.from('rdata')
        const record = new UnknownResourceRecord({
          name: 'test._service._tcp.local.',
          rrtype: 127,
          rdata: rdata
        })

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(UnknownResourceRecord)

        expect(record).to.include({
          rrtype: 127,
          rrclass: RClass.IN,
          name: 'test._service._tcp.local.',
          ttl: 120,
          isUnique: true,
          rdata: rdata
        })
      })
    })

    describe('::fromBuffer', function () {
      it('HINFO-unknown.bin', function () {
        const wrapper = getFile('HINFO-unknown.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(UnknownResourceRecord)

        expect(record).to.include({
          rrtype: 13,
          rrclass: RClass.IN,
          name: 'Test._testupdate._tcp.local.',
          ttl: 4500,
          isUnique: true
        })

        const unknownRecord = record as UnknownResourceRecord
        expect(unknownRecord.RData).to.be.a('Uint8Array')
      })

      it('OPT-unknown.bin', function () {
        const wrapper = getFile('OPT-unknown.bin')
        const record = ResourceRecord.fromBuffer(wrapper)

        expect(record).to.be.instanceof(ResourceRecord)
        expect(record).to.be.instanceof(UnknownResourceRecord)

        expect(record).to.include({
          rrtype: 41,
          name: '.',
          ttl: 4500
        })

        const unknownRecord = record as UnknownResourceRecord
        expect(unknownRecord.RData).to.be.a('Uint8Array')
      })
    })
  })

  describe('#writeTo', function () {
    const files = fs.readdirSync(packetDir)

    files.forEach((file) => {
      it(file, function () {
        const input = getFile(file)
        const output = new BufferWrapper()

        const record = ResourceRecord.fromBuffer(input)!
        record.writeTo(output)

        // if (debug.v.isEnabled) {
        //   debug.v('%s:\n%s\n\nINPUT: \n%s\n\nOUTPUT: \n%s\n\nAre equal?: %s',
        //     file, record,
        //     hex.view(input.unwrap()),
        //     hex.view(output.unwrap()),
        //     output.unwrap().equals(input.unwrap()));
        // }

        expect(output.unwrap().equals(input.unwrap())).to.be.true
      })
    })
  })

  describe('#rdataLength', function () {
    it('should return the length of the rdata in bytes', function () {
      expect(new ARecord({ name: 'Target', address: '1.2.3.4' }).rdataLength()).to.equal(4)
      expect(new AAAARecord({ name: 'Target', address: '::1' }).rdataLength()).to.equal(16)
      // priority, weight, port and "\x04host\x05local\x00"
      const srv = new SRVRecord({ name: 'Instance', target: 'host.local.', port: 80 })
      expect(srv.rdataLength()).to.equal(6 + 12)
    })
  })

  describe('#conflictsWith', function () {
    const SRV_1 = new SRVRecord({ name: 'Same', target: 'Something' })
    const SRV_2 = new SRVRecord({ name: 'Same', target: 'Else' })
    const PTR_1 = new PTRRecord({ name: 'Same' })
    const PTR_2 = new PTRRecord({ name: 'Different' })

    it('should be true if there is a conflict', function () {
      expect(SRV_1.conflictsWith(SRV_2)).to.be.true // different rdata
    })

    it('should be false if no conflict', function () {
      expect(SRV_1.conflictsWith(SRV_1)).to.be.false // same rdata
      expect(SRV_1.conflictsWith(PTR_1)).to.be.false // different rrtype
      expect(SRV_1.conflictsWith(PTR_2)).to.be.false // different name
      expect(PTR_1.conflictsWith(PTR_2)).to.be.false // not unique
    })
  })

  describe('#canAnswer', function () {
    const specific = new QueryRecord({ name: 'NAME', qtype: RType.SRV })
    const anyRType = new QueryRecord({ name: 'name', qtype: RType.ANY })
    const anyClass = new QueryRecord({ name: 'name', qclass: RClass.ANY })
    const noMatch = new QueryRecord({ name: 'Test', qtype: RType.ANY })

    const SRV = new SRVRecord({ name: 'Name' }) // <-- case insensitive
    const PTR = new PTRRecord({ name: 'Name' })
    const TXT = new TXTRecord({ name: 'Name', rrclass: 123 })

    it('should be true if record can answer the query record', function () {
      expect(SRV.canAnswer(specific)).to.be.true
      expect(SRV.canAnswer(anyRType)).to.be.true
      expect(PTR.canAnswer(anyRType)).to.be.true
      expect(TXT.canAnswer(anyClass)).to.be.true
    })

    it("should be false record can't answer question", function () {
      expect(PTR.canAnswer(specific)).to.be.false
      expect(TXT.canAnswer(anyRType)).to.be.false
      expect(PTR.canAnswer(noMatch)).to.be.false
      expect(PTR.canAnswer(noMatch)).to.be.false
      expect(SRV.canAnswer(noMatch)).to.be.false
    })
  })

  describe('#equals', function () {
    const SRV_1 = new SRVRecord({ name: 'Same', port: 9000 })
    const SRV_2 = new SRVRecord({ name: 'Same', port: 9000 })

    const TXT_1 = new TXTRecord({ name: 'Same', txt: { key: true } })
    const TXT_2 = new TXTRecord({ name: 'Same', txt: { key: true } })

    it('should be true if record can answer the query record', function () {
      expect(SRV_1.equals(SRV_2)).to.be.true
      expect(TXT_1.equals(TXT_2)).to.be.true
    })

    it("should be false record can't answer question", function () {
      expect(SRV_1.equals(TXT_1)).to.be.false
      expect(SRV_2.equals(TXT_2)).to.be.false
    })
  })

  describe('#compare', function () {
    // different rrclasses
    const rrclass_1 = new ARecord({ name: 'A', rrclass: 1 })
    const rrclass_2 = new ARecord({ name: 'A', rrclass: 2 })

    // different rrtypes
    const A = new ARecord({ name: 'A' })
    const AAAA = new AAAARecord({ name: 'AAAA' })

    // different rdata
    const TXT_1 = new TXTRecord({ name: 'TXT', txt: { key: '1' } })
    const TXT_2 = new TXTRecord({ name: 'TXT', txt: { key: '2' } })

    it('should first compare records base on rrclass', function () {
      expect(rrclass_1.compare(rrclass_2)).to.equal(-1)
      expect(rrclass_2.compare(rrclass_1)).to.equal(1)
    })

    it('should then compare based on rrtypes', function () {
      expect(A.compare(AAAA)).to.equal(-1)
      expect(AAAA.compare(A)).to.equal(1)
    })

    it('should then compared on rdata buffers', function () {
      expect(TXT_1.compare(TXT_2)).to.equal(-1)
      expect(TXT_2.compare(TXT_1)).to.equal(1)

      expect(TXT_2.compare(TXT_2)).to.equal(0)
      expect(TXT_1.compare(TXT_1)).to.equal(0)
    })
  })

  describe('#matches', function () {
    const SRV_1 = new SRVRecord({ name: 'SRV Record', target: 'box.local.' })
    const SRV_2 = new SRVRecord({ name: 'SRV Record', target: 'test.local.' })

    it('should return true/false if record matches all properties', function () {
      const properties_1 = { name: 'SRV Record', target: 'box.local.' }
      const properties_2 = { name: 'SRV Record', target: 'test.local.' }

      expect(SRV_1.matches(properties_1)).to.be.true
      expect(SRV_1.matches(properties_2)).to.be.false

      expect(SRV_2.matches(properties_1)).to.be.false
      expect(SRV_2.matches(properties_2)).to.be.true
    })

    it('should match strings case insensitive', function () {
      const properties = { name: 'srv RECORD', rrtype: RType.SRV }

      expect(SRV_1.matches(properties)).to.be.true
      expect(SRV_2.matches(properties)).to.be.true
    })
  })

  describe('#clone', function () {
    const SRV = new SRVRecord({ name: 'SRV Record', target: 'box.local.' })

    const unknown = new UnknownResourceRecord({
      name: 'Unknown.type.',
      rrtype: 127,
      rdata: Buffer.from('rdata')
    })

    it('should return a clone', function () {
      const clone = SRV.clone()

      expect(clone.equals(SRV)).to.be.true // same data
      expect(clone).to.not.equal(SRV) // different object
    })

    it('should work for unknown types too', function () {
      const clone = unknown.clone()

      expect(clone.equals(unknown)).to.be.true // same data
      expect(clone).to.not.equal(unknown) // different object
    })

    it('should keep the rdata of an unknown record', function () {
      const input = getFile('HINFO-unknown.bin')
      const parsed = ResourceRecord.fromBuffer(input)!

      for (const record of [parsed, unknown]) {
        const original = new BufferWrapper()
        const copy = new BufferWrapper()
        record.writeTo(original)
        record.clone().writeTo(copy)

        expect(copy.unwrap().equals(original.unwrap()), record.name).to.be.true
      }

      const other = new UnknownResourceRecord({
        name: 'Unknown.type.',
        rrtype: 127,
        rdata: Buffer.from('other')
      })
      expect(other.equals(unknown)).to.be.false
    })
  })

  describe('#updateWith', function () {
    const SRV = new SRVRecord({ name: 'SRV Record', target: 'box.local.' })
    const clone = SRV.clone()

    it('should still take new rdata through the deprecated RData alias', function () {
      const record = new UnknownResourceRecord({
        name: 'Unknown.type.',
        rrtype: 127,
        rdata: Buffer.from('old')
      })
      const before = record.clone()

      record.updateWith((r) => {
        r.RData = Buffer.from('new')
      })

      const wrapper = new BufferWrapper()
      record.writeTo(wrapper)
      expect(record.rdata.toString()).to.equal('new')
      expect(wrapper.unwrap().includes(Buffer.from('new'))).to.be.true
      expect(record.equals(before)).to.be.false
    })

    it('should update record and rehash', function () {
      SRV.updateWith(function (record) {
        record.target = 'new.local.'
      })

      expect(SRV.target).to.equal('new.local.')
      expect(SRV.equals(clone)).to.be.false
    })
  })

  describe('#canGoodbye', function () {
    const PTR = new PTRRecord({ name: 'PTR' })
    const reserved = new PTRRecord({ name: 'db._dns-sd._udp.example.com.' })

    it('should return false for reserved record names', function () {
      expect(PTR.canGoodbye()).to.be.true
      expect(reserved.canGoodbye()).to.be.false
    })
  })

  describe('#toString', function () {
    describe('should look nice and not throw', function () {
      const files = fs.readdirSync(packetDir)

      files.forEach((file) => {
        it(file, function () {
          const input = getFile(file)
          const record = ResourceRecord.fromBuffer(input)!

          record.toString() // dont throw
        })
      })
    })
  })
})
