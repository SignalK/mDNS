import { isUtf8 } from 'node:buffer'
import { BufferWrapper } from './BufferWrapper.js'
import { hash } from './hash.js'
import { RClass, RNums, RType } from './constants.js'

import * as misc from './misc.js'
import type { QueryRecord } from './QueryRecord.js'
import { MulticastDNS, ResolverOptions } from './MulticastDNS.js'

export interface ResourceRecordInit {
  name: string
  rrtype?: number
  rrclass?: number
  ttl?: number
  isUnique?: boolean
  additionals?: ResourceRecord[]
}

const RClasses: Record<string, number> = {
  ARecord: RType.A,
  PTRRecord: RType.PTR,
  TXTRecord: RType.TXT,
  AAAARecord: RType.AAAA,
  SRVRecord: RType.SRV,
  NSECRecord: RType.NSEC,
  ANYRecord: RType.ANY
}

/**
 * Create/parse resource records
 * @class
 *
 * Create a specific ResourceRecord (AAAA):
 * > const record = new AAAARecord({name: 'Target.local.', address: '::1'});
 *
 * Parse a ResourceRecord from a buffer (a wrapped buffer):
 * > const record = ResourceRecord.fromBuffer(wrapper);
 *
 */
export abstract class ResourceRecord {
  constructor(fields: ResourceRecordInit) {
    if (!fields?.name) throw new Error('Record must have a name')

    this.name = fields.name
    this.rrtype = fields.rrtype || RClasses[this.constructor.name]
    this.rrclass = fields.rrclass || RClass.IN

    if (fields.ttl !== undefined) this.ttl = fields.ttl
    if (fields.isUnique !== undefined) this.isUnique = fields.isUnique

    this.additionals = fields.additionals ?? []
  }

  name: string
  rrtype: number
  rrclass: number
  ttl!: number
  isUnique!: boolean
  additionals: ResourceRecord[]

  /**
   * Parse a record from a buffer. Starts reading the wrapped buffer at w/e
   * position its at when fromBuffer is called, and leaves it at the end of
   * the record.
   *
   * The rdata is read within its rdlength. A record whose rdata does not
   * parse to exactly that length is malformed: it is skipped and undefined is
   * returned, so it cannot garble or drop the records after it (RFC 6762,
   * section 6.1). Throws if the record runs past the end of the buffer.
   *
   * @param  {BufferWrapper} wrapper
   * @return {ResourceRecord | undefined}
   */
  static fromBuffer(wrapper: BufferWrapper): ResourceRecord | undefined {
    const name = wrapper.readFQDN()
    const rrtype = wrapper.readUInt16BE()
    const rrclass = wrapper.readUInt16BE()
    const ttl = wrapper.readUInt32BE()
    const rdlength = wrapper.readUInt16BE()

    const end = wrapper.tell() + rdlength
    if (end > wrapper.buffer.length) throw new Error('Record data runs past the end of the buffer')

    // top-bit in rrclass is reused as the cache-flush bit
    const fields: ResourceRecordInit = {
      name,
      rrtype,
      rrclass: rrclass & ~0x8000,
      isUnique: !!(rrclass & 0x8000),
      ttl
    }

    // The rdata is read from a view of the buffer that ends with the rdata, so
    // it cannot run into the next record. Names in it can still point back.
    const rdata = new BufferWrapper(wrapper.buffer.subarray(0, end), wrapper.tell())
    wrapper.seek(end)

    const read = () => {
      if (rrtype === RType.A) return new ARecord(fields, rdata)
      if (rrtype === RType.PTR) return new PTRRecord(fields, rdata)
      if (rrtype === RType.TXT) return new TXTRecord(fields, rdata)
      if (rrtype === RType.AAAA) return new AAAARecord(fields, rdata)
      if (rrtype === RType.SRV) return new SRVRecord(fields, rdata)
      if (rrtype === RType.NSEC) return new NSECRecord(fields, rdata)

      return new UnknownResourceRecord(fields, rdata)
    }

    try {
      const record = read()
      return rdata.tell() === end ? record : undefined
    } catch {
      return undefined
    }
  }

  namehash!: string
  rdatahash!: string
  hash!: string

  /**
   * Makes a couple hashes of record properties so records can get compared
   * easier.
   */
  _makehashes() {
    // a hash for name/rrtype/rrclass (records like PTRs might share name/type
    // but have different rdata)
    this.namehash = hash(this.name, this.rrtype, this.rrclass)
    // hash for comparing rdata
    this.rdatahash = this._hashRData()
    // a unique hash for a given name/type/class *AND* rdata
    this.hash = hash(this.namehash, this.rdatahash)
  }

  /**
   * Writes the record to a wrapped buffer at the wrapper's current position.
   * @param {BufferWrapper} wrapper
   */
  writeTo(wrapper: BufferWrapper) {
    const classField = this.isUnique ? this.rrclass | 0x8000 : this.rrclass

    // record info
    wrapper.writeFQDN(this.name)
    wrapper.writeUInt16BE(this.rrtype)
    wrapper.writeUInt16BE(classField)
    wrapper.writeUInt32BE(this.ttl)

    // leave UInt16BE gap to write rdataLen
    const rdataLenPos = wrapper.tell()
    wrapper.skip(2)

    // record specific rdata
    this._writeRData(wrapper)

    // go back and add rdata length
    const rdataLen = wrapper.tell() - rdataLenPos - 2
    wrapper.buffer.writeUInt16BE(rdataLen, rdataLenPos)
  }

  /**
   * Checks if this record conflicts with another. Records conflict if they
   * 1) are both unique (shared record sets can't conflict)
   * 2) have the same name/type/class
   * 3) but have different rdata
   *
   * @param  {ResourceRecord} record
   * @return {boolean}
   */
  conflictsWith(record: ResourceRecord) {
    const hasConflict =
      this.isUnique &&
      record.isUnique &&
      this.namehash === record.namehash &&
      this.rdatahash !== record.rdatahash

    return hasConflict
  }

  /**
   * Checks if this record can answer the question. Record names are compared
   * case insensitively.
   *
   * @param  {QueryRecord} question
   * @return {boolean}
   */
  canAnswer(question: QueryRecord) {
    return (
      (this.rrclass === question.qclass || question.qclass === RClass.ANY) &&
      (this.rrtype === question.qtype || question.qtype === RType.ANY) &&
      this.name.toUpperCase() === question.name.toUpperCase()
    )
  }

  /**
   * Records are equal if name/type/class and rdata are the same
   */
  equals(record: ResourceRecord) {
    return this.hash === record.hash
  }

  /**
   * Determines which record is lexicographically later. Used to determine
   * which probe wins when two competing probes are sent at the same time.
   * (see https://tools.ietf.org/html/rfc6762#section-8.2)
   *
   * means comparing, in order,
   * - rrclass
   * - rrtype
   * - rdata, byte by byte
   *
   * Rdata has to be written to a buffer first and then compared.
   * The cache flush bit has to be excluded as well when comparing
   * rrclass.
   *
   *  1 = this record comes later than the other record
   * -1 = this record comes earlier than the other record
   *  0 = records are equal
   *
   * @param  {ResourceRecord} record
   * @return {number}
   */
  compare(record: ResourceRecord) {
    if (this.equals(record)) return 0

    if (this.rrclass > record.rrclass) return 1
    if (this.rrclass < record.rrclass) return -1

    if (this.rrtype > record.rrtype) return 1
    if (this.rrtype < record.rrtype) return -1

    // make buffers out of em so we can compare byte by byte
    // this also prevents data from being name compressed, since
    // we are only writing a single rdata, and nothing else
    const rdata_1 = new BufferWrapper()
    const rdata_2 = new BufferWrapper()

    this._writeRData(rdata_1)
    record._writeRData(rdata_2)

    return rdata_1.unwrap().compare(rdata_2.unwrap())
  }

  /**
   * The length of the record's rdata in bytes, without name compression.
   */
  rdataLength() {
    const rdata = new BufferWrapper()
    this._writeRData(rdata)

    return rdata.tell()
  }

  /**
   * Test if a record matches some properties. String values are compared
   * case insensitively.
   *
   * Ex:
   * > const isMatch = record.matches({name: 'test.', priority: 12})
   *
   * @param  {object} properties
   * @return {boolean}
   */
  matches(properties: Record<string, unknown>) {
    const fields = this as unknown as Record<string, unknown>
    return Object.entries(properties).every(([key, value]) => {
      const own = fields[key]
      return typeof own === 'string' && typeof value === 'string'
        ? own.toUpperCase() === value.toUpperCase()
        : misc.equals(own, value)
    })
  }

  /**
   * Returns a clone of the record, making a new object
   */
  clone(): this {
    const Record = this.constructor as new (fields: this) => this
    return new Record(this)
  }

  /**
   * If anything changes on a record it needs to be re-hashed. Otherwise
   * all the comparisons won't work with the new changes.
   *
   * Bad:  record.target = 'new.local.';
   * Good: record.updateWith(() => {record.target = 'new.local.'});
   *
   */
  updateWith(fn: (record: this) => void) {
    // give record to updater function to modify
    fn(this)
    // rehash in case name/rdata changed
    this._makehashes()
  }

  /**
   * Records with reserved names shouldn't be goodbye'd
   *
   * _services._dns-sd._udp.<domain>.
   *         b._dns-sd._udp.<domain>.
   *        db._dns-sd._udp.<domain>.
   *         r._dns-sd._udp.<domain>.
   *        dr._dns-sd._udp.<domain>.
   *        lb._dns-sd._udp.<domain>.
   */
  canGoodbye() {
    const name = this.name.toLowerCase()
    return name.indexOf('._dns-sd._udp.') === -1
  }

  /**
   * Breaks up the record into an array of parts. Used in misc.alignRecords
   * so stuff can get printed nicely in columns. Only ever used in debugging.
   */
  toParts() {
    const parts: string[] = []

    const type = this.constructor.name === 'Unknown' ? this.rrtype : this.constructor.name

    const ttl = this.ttl === 0 ? misc.color(String(this.ttl), 'red') : String(this.ttl)

    parts.push(this.name)
    parts.push(this.ttl === 0 ? misc.color(String(type), 'red') : misc.color(String(type), 'blue'))

    parts.push(ttl)
    parts.push(String(this._getRDataStr()))

    if (this.isUnique) parts.push(misc.color('(flush)', 'grey'))

    return parts
  }

  protected abstract _getRDataStr(): string
  protected abstract _writeRData(wrapper: BufferWrapper): void
  protected abstract _hashRData(): string

  toString() {
    return this.toParts().join(' ')
  }
}

export interface ARecordInit extends ResourceRecordInit {
  address?: string
}

/**
 * A record (IPv4 address)
 */
export class ARecord extends ResourceRecord {
  /**
   * @param  {object} fields
   * @param  {BufferWrapper} [wrapper] - the rdata, only used by the .fromBuffer method
   */
  constructor(fields: ARecordInit, wrapper?: BufferWrapper) {
    super({
      ttl: 120,
      isUnique: true,
      ...fields
    })

    // rdata:
    this.address = fields.address ?? ''

    if (wrapper) this._readRData(wrapper)
    this._makehashes()
  }

  address: string

  _readRData(wrapper: BufferWrapper) {
    const n1 = wrapper.readUInt8()
    const n2 = wrapper.readUInt8()
    const n3 = wrapper.readUInt8()
    const n4 = wrapper.readUInt8()

    this.address = `${n1}.${n2}.${n3}.${n4}`
  }

  _writeRData(wrapper: BufferWrapper) {
    this.address.split('.').forEach((str) => {
      const n = parseInt(str, 10)
      wrapper.writeUInt8(n)
    })
  }

  _hashRData() {
    return hash(this.address)
  }

  _getRDataStr() {
    return this.address
  }

  /**
   * Query mDNS for the given hostname looking for an A (IPv4 address) record.
   */
  static resolve(hostname: string, options?: ResolverOptions) {
    return MulticastDNS.A(hostname, options)
  }
}

export interface PTRRecordInit extends ResourceRecordInit {
  PTRDName?: string
}

/**
 * PTR record
 */
export class PTRRecord extends ResourceRecord {
  constructor(fields: PTRRecordInit, wrapper?: BufferWrapper) {
    super({
      ttl: 4500,
      isUnique: false,
      ...fields
    })

    // rdata:
    this.PTRDName = fields.PTRDName ?? ''

    if (wrapper) this._readRData(wrapper)
    this._makehashes()
  }

  PTRDName: string

  _readRData(wrapper: BufferWrapper) {
    this.PTRDName = wrapper.readFQDN()
  }

  _writeRData(wrapper: BufferWrapper) {
    wrapper.writeFQDN(this.PTRDName)
  }

  _hashRData() {
    return hash(this.PTRDName)
  }

  _getRDataStr() {
    return this.PTRDName
  }
}

export interface TXTRecordInit extends ResourceRecordInit {
  txt?: misc.TXTData
}

/**
 * TXT record
 *
 * key/value conventions:
 * - Key present with value
 *   'key=value' -> {key: value}
 *
 * - Key present, _empty_ value:
 *   'key=' -> {key: null}
 *
 * - Key present, but no value:
 *   'key' -> {key: true}
 *
 * Important note: keys are case insensitive
 */
export class TXTRecord extends ResourceRecord {
  constructor(fields: TXTRecordInit, wrapper?: BufferWrapper) {
    super({
      ttl: 4500,
      isUnique: true,
      ...fields
    })

    // rdata: a clone gets the record itself and keeps its raw bytes, which
    // the readable strings may not give back (bytes that are not UTF-8 turn
    // into U+FFFD, three bytes each)
    const raw = 'txtRaw' in fields ? (fields as TXTRecord).txtRaw : undefined
    this.txtRaw = raw
      ? Object.fromEntries(
          Object.entries(raw).map(([key, value]) => [
            key,
            Buffer.isBuffer(value) ? Buffer.from(value) : value
          ])
        )
      : misc.makeRawTXT(fields.txt || {})
    this.txt = misc.makeReadableTXT(fields.txt || {})

    if (wrapper) this._readRData(wrapper)
    this._makehashes()
  }

  txtRaw: Record<string, true | Buffer | null>
  txt: Record<string, true | string | null>

  _readRData(wrapper: BufferWrapper) {
    // keys already read, in lower case: keys ignore case (RFC 6763 6.4)
    const seen = new Set<string>()

    // each string is "key", "key=" or "key=value", up to the end of the rdata
    while (wrapper.remaining() > 0) {
      const len = wrapper.readUInt8()

      // an empty string holds no key
      if (!len) continue

      const bytes = wrapper.read(len)
      const eq = bytes.indexOf(0x3d) // '='
      const keyBytes = eq < 0 ? bytes : bytes.subarray(0, eq)

      // Section 6.4: a string without a key is ignored, and so is any later
      // copy of a key. A key is printable US-ASCII; one that is not even
      // UTF-8 is ignored too, since it would not be written back as the same
      // bytes (and could no longer fit its length byte).
      if (!keyBytes.length || !isUtf8(keyBytes)) continue

      // "__proto__" cannot be an own key of a plain object: it would replace
      // the object's prototype instead
      const key = keyBytes.toString()
      if (key === '__proto__' || seen.has(key.toLowerCase())) continue
      seen.add(key.toLowerCase())

      let value: Buffer | true | null
      if (eq < 0) value = true
      else if (eq === bytes.length - 1) value = null
      else value = bytes.subarray(eq + 1)

      this.txtRaw[key] = value
      this.txt[key] = Buffer.isBuffer(value) ? value.toString() : value
    }
  }

  _writeRData(wrapper: BufferWrapper) {
    // need to at least put a 0 byte if no txt data
    if (!Object.keys(this.txtRaw).length) {
      return wrapper.writeUInt8(0)
    }

    // value is either true, null, or a buffer
    Object.keys(this.txtRaw).forEach((key) => {
      const value = this.txtRaw[key]
      const str = value === true ? key : key + '='
      let len = Buffer.byteLength(str)

      if (Buffer.isBuffer(value)) len += value.length

      wrapper.writeUInt8(len)
      wrapper.writeString(str)

      if (Buffer.isBuffer(value)) wrapper.add(value)
    })
  }

  _hashRData() {
    return hash(this.txtRaw)
  }

  _getRDataStr() {
    return misc.truncate(JSON.stringify(this.txt), 30)
  }

  /**
   * Query mDNS for the given hostname looking for a TXT (text) record.
   */
  static resolve(hostname: string, options?: ResolverOptions) {
    return MulticastDNS.TXT(hostname, options)
  }
}

export interface AAAARecordInit extends ResourceRecordInit {
  address?: string
}

/**
 * AAAA record (IPv6 address)
 */
export class AAAARecord extends ResourceRecord {
  constructor(fields: AAAARecordInit, wrapper?: BufferWrapper) {
    super({
      ttl: 120,
      isUnique: true,
      ...fields
    })

    // rdata:
    this.address = fields.address ?? ''

    if (wrapper) this._readRData(wrapper)
    this._makehashes()
  }

  address: string

  _readRData(wrapper: BufferWrapper) {
    const raw = wrapper.read(16)
    const parts: string[] = []

    for (let i = 0; i < raw.length; i += 2) {
      parts.push(raw.readUInt16BE(i).toString(16))
    }

    this.address = parts
      .join(':')
      .replace(/(^|:)0(:0)*:0(:|$)/, '$1::$3')
      .replace(/:{3,4}/, '::')
  }

  _writeRData(wrapper: BufferWrapper) {
    function expandIPv6(str: string) {
      let ip = str

      // replace ipv4 address if any
      const ipv4_match = ip.match(/(.*:)([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$)/)

      if (ipv4_match) {
        ip = ipv4_match[1]
        const ipv4 = ipv4_match[2].match(/[0-9]+/g) ?? []

        // two hex digits per byte, so 192.168.1.1 is c0a8:0101
        for (let i = 0; i < 4; i++) {
          ipv4[i] = parseInt(ipv4[i], 10).toString(16).padStart(2, '0')
        }

        ip += ipv4[0] + ipv4[1] + ':' + ipv4[2] + ipv4[3]
      }

      // take care of leading and trailing ::
      ip = ip.replace(/^:|:$/g, '')

      const ipv6 = ip.split(':')

      for (let i = 0; i < ipv6.length; i++) {
        // normalize grouped zeros ::
        if (ipv6[i] === '') {
          ipv6[i] = new Array(9 - ipv6.length).fill(0).join(':')
        }
      }

      return ipv6.join(':')
    }

    expandIPv6(this.address)
      .split(':')
      .forEach((str) => {
        const u16 = parseInt(str, 16)
        wrapper.writeUInt16BE(u16)
      })
  }

  _hashRData() {
    return hash(this.address)
  }

  _getRDataStr() {
    return this.address
  }

  /**
   * Query mDNS for the given hostname looking for an AAAA (IPv6 address) record.
   */
  static resolve(hostname: string, options?: ResolverOptions) {
    return MulticastDNS.AAAA(hostname, options)
  }
}

export interface SRVRecordInit extends ResourceRecordInit {
  target?: string
  port?: number
  priority?: number
  weight?: number
}

/**
 * SRV record
 */
export class SRVRecord extends ResourceRecord {
  constructor(fields: SRVRecordInit, wrapper?: BufferWrapper) {
    super({
      ttl: 120,
      isUnique: true,
      ...fields
    })

    // rdata:
    this.target = fields.target ?? ''
    this.port = fields.port ?? 0
    this.priority = fields.priority ?? 0
    this.weight = fields.weight ?? 0

    if (wrapper) this._readRData(wrapper)
    this._makehashes()
  }

  target: string
  port: number
  priority: number
  weight: number

  _readRData(wrapper: BufferWrapper) {
    this.priority = wrapper.readUInt16BE()
    this.weight = wrapper.readUInt16BE()
    this.port = wrapper.readUInt16BE()
    this.target = wrapper.readFQDN()
  }

  _writeRData(wrapper: BufferWrapper) {
    wrapper.writeUInt16BE(this.priority)
    wrapper.writeUInt16BE(this.weight)
    wrapper.writeUInt16BE(this.port)
    wrapper.writeFQDN(this.target)
  }

  _hashRData() {
    return hash(this.priority, this.weight, this.port, this.target)
  }

  _getRDataStr() {
    return `${this.target} ${this.port} P:${this.priority} W:${this.weight}`
  }

  /**
   * Query mDNS for the given hostname looking for an SRV (DNS service) record.
   */
  static resolve(hostname: string, options?: ResolverOptions) {
    return MulticastDNS.SRV(hostname, options)
  }
}

export interface NSECRecordInit extends ResourceRecordInit {
  existing?: number[]
}

/**
 * NSEC record
 * Only handles the limited 'restricted' form (record rrtypes < 255)
 */
export class NSECRecord extends ResourceRecord {
  constructor(fields: NSECRecordInit, wrapper?: BufferWrapper) {
    super({
      ttl: 120,
      isUnique: true,
      ...fields
    })

    // rdata:
    this.existing = (fields.existing || []).sort((a, b) => a - b)

    if (wrapper) this._readRData(wrapper)
    this._makehashes()
  }

  existing: number[]

  _readRData(wrapper: BufferWrapper) {
    wrapper.readFQDN() // doesn't matter, ignored

    // one window of 256 rrtypes after another, up to the end of the rdata
    while (wrapper.remaining() > 0) {
      const block = wrapper.readUInt8() // window block for rrtype bitfield
      const len = wrapper.readUInt8() // number of octets in bitfield

      // RFC 4034 4.1.2: a bitfield is 1 to 32 octets
      if (len < 1 || len > 32) throw new Error(`NSEC bitfield of ${len} octets`)

      // Ignore rrtypes over 255 (only implementing the restricted form)
      if (block !== 0) {
        wrapper.skip(len)
        continue
      }

      // NSEC rrtype bitfields can be up to 256 bits (32 bytes), BUT
      // - js bitwise operators are only do 32 bits
      // - node's buffer.readIntBE() can only read up to 6 bytes
      //
      // So here we're doing 1 byte of the field at a time
      //
      for (let maskNum = 0; maskNum < len; maskNum++) {
        const mask = wrapper.readUInt8()
        if (mask === 0) continue

        for (let bit = 0; bit < 8; bit++) {
          if (mask & (1 << bit)) {
            // rrtypes in bitfields are in network bit order
            // 01000000 => 1 === RType.A (bit 6)
            // 00000000 00000000 00000000 00001000 => 28 === RType.AAAA (bit 3)
            const rrtype = 8 * maskNum + (7 - bit)
            this.existing.push(rrtype)
          }
        }
      }
    }
  }

  _writeRData(wrapper: BufferWrapper) {
    // restricted form, only rrtypes up to 255
    const rrtypes = [...new Set(this.existing)].filter((x) => x <= 255)

    // Same problems as _readRData, 32 bit operators and can't write big ints,
    // so bitfields are broken up into 1 byte segments and handled one at a time.
    // The highest rrtype is in the last segment: 16 needs 3 of them.
    const len = !rrtypes.length ? 0 : Math.floor(Math.max(...rrtypes) / 8) + 1
    const masks = Array(len).fill(0)

    rrtypes.forEach((rrtype) => {
      const index = ~~(rrtype / 8) // which mask this rrtype is on
      const bit = 7 - (rrtype % 8) // convert to network bit order

      masks[index] |= 1 << bit
    })

    wrapper.writeFQDN(this.name) // "next domain name", ignored for mdns

    // no types: no window at all, since a window has 1 to 32 octets
    if (!len) return

    wrapper.writeUInt8(0) // block number, always 0 for restricted form
    wrapper.writeUInt8(len) // bitfield length in octets

    // write masks byte by byte since node buffers can only write 42 bit numbers
    masks.forEach((mask) => wrapper.writeUInt8(mask))
  }

  _hashRData() {
    return hash(this.existing)
  }

  _getRDataStr() {
    return this.existing.map((rrtype) => RNums[rrtype] || rrtype).join(', ')
  }
}

export interface UnknownResourceRecordInit extends ResourceRecordInit {
  rdata?: Buffer
}

/**
 * Unknown record, anything not describe above. Could be OPT records, etc.
 */
export class UnknownResourceRecord extends ResourceRecord {
  constructor(fields: UnknownResourceRecordInit, wrapper?: BufferWrapper) {
    super({
      ttl: 120,
      isUnique: true,
      ...fields
    })

    // rdata:
    this.rdata = fields.rdata ?? Buffer.alloc(0)

    if (wrapper) this._readRData(wrapper)
    this._makehashes()
  }

  rdata: Buffer

  /** @deprecated The same as `rdata`, which a clone keeps. */
  get RData() {
    return this.rdata
  }

  set RData(value: Buffer) {
    this.rdata = value
  }

  _readRData(wrapper: BufferWrapper) {
    this.rdata = wrapper.read(wrapper.remaining())
  }

  _writeRData(wrapper: BufferWrapper) {
    wrapper.add(this.rdata)
  }

  _hashRData() {
    return hash(this.rdata)
  }

  _getRDataStr() {
    // replace non-ascii characters w/ gray dots
    function ascii(chr: string) {
      return /[ -~]/.test(chr) ? chr : misc.color('.', 'grey')
    }

    const chars = this.rdata.toString().split('')
    const str = chars.slice(0, 30).map(ascii).join('')

    return chars.length <= 30 ? str : str + '…'
  }
}
