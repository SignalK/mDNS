import * as util from 'node:util'
import * as misc from './misc.js'

import { QueryRecord } from './QueryRecord.js'
import { ResourceRecord } from './ResourceRecord.js'
import { BufferWrapper } from './BufferWrapper.js'
import { RecordCollection } from './RecordCollection.js'
import { NetworkPort } from './NetworkPort.js'
import { Platform } from './Platform.js'

export interface PacketHeader {
  ID: number
  QR: number
  OPCODE: number
  AA: number
  TC: number
  RD: number
  RA: number
  Z: number
  AD: number
  CD: number
  RCODE: number
  QDCount: number
  ANCount: number
  NSCount: number
  ARCount: number
}

/**
 * The biggest packet that still fits in one Ethernet or Wi-Fi frame (RFC 6762
 * section 17): an MTU of 1500 bytes less the IPv6 (40) and UDP (8) headers.
 * Node cannot read the MTU of an interface, and the same packet goes out over
 * IPv4 too, so this uses the smaller IPv6 payload for both.
 */
export const MAX_PACKET_SIZE = 1500 - 40 - 8

/**
 * mDNS Packet
 * @class
 *
 * Make new empty packets with `new Packet()`
 * or parse a packet from a buffer with `new Packet(buffer)`
 *
 * Check if there were problems parsing a buffer by checking `packet.isValid()`
 * isValid() will return false if buffer parsing failed or if something is wrong
 * with the packet's header.
 *
 */
export class Packet {
  /**
   * @param  {Buffer} [buffer] - optional buffer to parse
   * @param  {Object} [origin] - optional msg info
   */
  constructor(buffer?: Buffer, origin: Partial<NetworkPort> = {}) {
    this.authorities = []
    this.additionals = []

    this.origin = {
      address: origin.address ?? '',
      port: origin.port ?? 0
    }

    // wrap parse in try/catch because it could throw
    // if it does, make packet.isValid() always return false
    if (buffer) {
      try {
        this.parseBuffer(buffer)
      } catch (err) {
        // [debug]: Packet parse error: ${err} \n${err.stack};
        this.isValid = () => false
      }
    }
  }

  origin: NetworkPort

  /**
   * The response sending this packet, if any. The interface notes it for each
   * record it multicasts, and the halves of a split packet keep it.
   */
  sender?: string
  header: PacketHeader = {
    ID: 0,
    QR: 0,
    OPCODE: 0,
    AA: 0,
    TC: 0,
    RD: 0,
    RA: 0,
    Z: 0,
    AD: 0,
    CD: 0,
    RCODE: 0,
    QDCount: 0,
    ANCount: 0,
    NSCount: 0,
    ARCount: 0
  }

  questions: QueryRecord[] = []
  answers: ResourceRecord[] = []
  authorities: ResourceRecord[] = []
  additionals: ResourceRecord[] = []

  parseBuffer(buffer: Buffer) {
    const wrapper = new BufferWrapper(buffer)

    const readQuestion = () => QueryRecord.fromBuffer(wrapper)
    const readRecord = () => ResourceRecord.fromBuffer(wrapper)

    // a malformed record is left out, the records after it are still read
    const readRecords = (count: number) =>
      misc.map_n(readRecord, count).filter((record): record is ResourceRecord => !!record)

    this.header = this.parseHeader(wrapper)

    this.questions = misc.map_n(readQuestion, this.header.QDCount)
    this.answers = readRecords(this.header.ANCount)
    this.authorities = readRecords(this.header.NSCount)
    this.additionals = readRecords(this.header.ARCount)
  }

  /**
   * Header:
   * +----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+
   * | 1  | 2  | 3  | 4  | 5  | 6  | 7  | 8  | 9  | 10 | 11 | 12 | 13 | 14 | 15 | 16 |
   * +----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+----+
   * |                                 Identifier                                    |
   * +----+-------------------+----+----+----+----+----+----+----+-------------------+
   * | QR |      OPCODE       | AA | TC | RD | RA | Z  | AD | CD |       RCODE       |
   * +----+-------------------+----+----+----+----+----+----+----+-------------------+
   * |                        QDCount (Number of questions)                          |
   * +-------------------------------------------------------------------------------+
   * |                      ANCount (Number of answer records)                       |
   * +-------------------------------------------------------------------------------+
   * |                     NSCount (Number of authority records)                     |
   * +-------------------------------------------------------------------------------+
   * |                    ARCount (Number of additional records)                     |
   * +-------------------------------------------------------------------------------+
   *
   * For mDNS, RD, RA, Z, AD and CD MUST be zero on transmission, and MUST be ignored
   * on reception. Responses with OPCODEs or RCODEs =/= 0 should be silently ignored.
   */
  parseHeader(wrapper: BufferWrapper) {
    const id = wrapper.readUInt16BE()
    const flags = wrapper.readUInt16BE()
    return <PacketHeader>{
      ID: id,
      QR: (flags & (1 << 15)) >> 15,
      OPCODE: (flags & (0xf << 11)) >> 11,
      AA: (flags & (1 << 10)) >> 10,
      TC: (flags & (1 << 9)) >> 9,
      RD: 0,
      RA: 0,
      Z: 0,
      AD: 0,
      CD: 0,
      RCODE: flags & 0xf,
      QDCount: wrapper.readUInt16BE(),
      ANCount: wrapper.readUInt16BE(),
      NSCount: wrapper.readUInt16BE(),
      ARCount: wrapper.readUInt16BE()
    }
  }

  toBuffer() {
    const wrapper = new BufferWrapper()
    const writeRecord = (record: QueryRecord | ResourceRecord) => record.writeTo(wrapper)

    this.writeHeader(wrapper)

    this.questions.forEach(writeRecord)
    this.answers.forEach(writeRecord)
    this.authorities.forEach(writeRecord)
    this.additionals.forEach(writeRecord)

    return wrapper.unwrap()
  }

  writeHeader(wrapper: BufferWrapper) {
    const flags =
      0 +
      (this.header.QR << 15) +
      (this.header.OPCODE << 11) +
      (this.header.AA << 10) +
      (this.header.TC << 9) +
      (this.header.RD << 8) +
      (this.header.RA << 7) +
      (this.header.Z << 6) +
      (this.header.AD << 5) +
      (this.header.CD << 4) +
      this.header.RCODE

    wrapper.writeUInt16BE(this.header.ID)
    wrapper.writeUInt16BE(flags)

    wrapper.writeUInt16BE(this.questions.length) // QDCount
    wrapper.writeUInt16BE(this.answers.length) // ANCount
    wrapper.writeUInt16BE(this.authorities.length) // NSCount
    wrapper.writeUInt16BE(this.additionals.length) // ARCount
  }

  setQuestions(questions: QueryRecord[]) {
    this.questions = questions
    this.header.QDCount = this.questions.length

    return this
  }

  setAnswers(answers: ResourceRecord[]) {
    this.answers = answers
    this.header.ANCount = this.answers.length

    return this
  }

  setAuthorities(authorities: ResourceRecord[]) {
    this.authorities = authorities
    this.header.NSCount = this.authorities.length

    return this
  }

  setAdditionals(additionals: ResourceRecord[]) {
    this.additionals = additionals
    this.header.ARCount = this.additionals.length

    return this
  }

  setResponseBit() {
    this.header.QR = 1 // response
    this.header.AA = 1 // authoritative (all responses must be)

    return this
  }

  isValid() {
    return (
      this.header.OPCODE === 0 &&
      this.header.RCODE === 0 &&
      (!this.isAnswer() || this.header.AA === 1)
    ) // must be authoritative
  }

  isEmpty() {
    // responses have to have answers
    if (this.isAnswer()) return !this.answers.length

    // queries/probes have to have questions, except the packets that carry the
    // rest of a truncated query's known answers (RFC 6762 7.2)
    return !this.questions.length && !this.answers.length
  }

  isLegacy() {
    return !!this.origin.port && this.origin.port !== 5353
  }

  isLocal() {
    // an IPv6 link-local origin carries its zone ("fe80::1%eth0"), the interface list does not
    const address = this.origin.address?.split('%')[0]

    return (
      !!address &&
      Object.values(Platform.getNetworkInterfaces())
        .flat()
        .some((intf) => intf?.address === address)
    )
  }

  isProbe() {
    return !!(!this.header.QR && this.authorities.length)
  }

  isQuery() {
    return !!(!this.header.QR && !this.authorities.length)
  }

  isAnswer() {
    return !!this.header.QR
  }

  equals(other: Packet) {
    return (
      misc.equals(this.header, other.header) &&
      new RecordCollection(this.questions).equals(other.questions) &&
      new RecordCollection(this.answers).equals(other.answers) &&
      new RecordCollection(this.additionals).equals(other.additionals) &&
      new RecordCollection(this.authorities).equals(other.authorities)
    )
  }

  /**
   * Splits the packet into packets of at most `limit` bytes (RFC 6762 section
   * 17), keeping the order of its records. A packet that fits is returned as
   * it is, and a single record bigger than the limit goes alone.
   *
   * - A query sends its questions, as many per packet as fit, then its known
   *   answers, the first ones with the last questions and the rest in packets
   *   without questions. All but the last packet have the TC bit set
   *   (section 7.2).
   * - A response sends each answer with those of its additionals that fit.
   *   TC stays zero (section 18.5).
   * - A legacy unicast response (one with questions) is a conventional DNS
   *   response and can only be one packet: the questions that fit, then the
   *   answers that fit, then the additionals that fit, with TC set if
   *   questions or answers were left out. A conventional querier asks one
   *   question, so in practice only answers are cut.
   * - A probe stays whole: tiebreaking (section 8.2.1) compares all records of
   *   a name, and a probe holds the records of one name.
   */
  split(limit = MAX_PACKET_SIZE): Packet[] {
    if (this.isProbe() || this.toBuffer().length <= limit) return [this]

    // one record per group, so that each joins a packet only while it fits
    const questions = this.questions.map((question) => ({ questions: [question] }))
    const answers = this.answers.map((answer) => ({ answers: [answer] }))

    if (this.isQuery()) {
      const packets = pack(this.header, limit, [...questions, ...answers])
      packets.forEach((packet, i) => (packet.header.TC = i < packets.length - 1 ? 1 : 0))
      return packets
    }

    if (this.questions.length) {
      const [first, ...cut] = pack(this.header, limit, [...questions, ...answers])
      const [packet] = pack(this.header, limit, [
        { questions: first.questions, answers: first.answers, additionals: this.additionals }
      ])
      packet.header.TC = cut.length ? 1 : 0
      return [packet]
    }

    // each answer takes the additionals it lists that this packet carries
    const additionals = new RecordCollection(this.additionals)

    return pack(
      this.header,
      limit,
      this.answers.map((answer) => ({
        answers: [answer],
        additionals: answer.additionals.flatMap((record) => additionals.get(record) ?? [])
      }))
    )
  }

  /**
   * Makes a nice string for looking at packets. Makes something like:
   *
   * ANSWER
   * ├─┬ Questions[2]
   * │ └── record.local. ANY  QM
   * ├─┬ Answer RRs[1]
   * │ └── record.local. A ...
   * ├─┬ Authority RRs[1]
   * │ └── record.local. A ...
   * └─┬ Additional RRs[1]
   *   └── record.local. A ...
   */
  toString() {
    let str = ''

    if (this.isAnswer()) str += misc.bg(' ANSWER ', 'blue', true) + '\n'
    if (this.isProbe()) str += misc.bg(' PROBE ', 'magenta', true) + '\n'
    if (this.isQuery()) str += misc.bg(' QUERY ', 'yellow', true) + '\n'

    const recordGroups: [string, string[]][] = []
    const aligned = misc.alignRecords(
      this.questions,
      this.answers,
      this.authorities,
      this.additionals
    )

    if (this.questions.length) recordGroups.push(['Questions', aligned[0]])
    if (this.answers.length) recordGroups.push(['Answer RRs', aligned[1]])
    if (this.authorities.length) recordGroups.push(['Authority RRs', aligned[2]])
    if (this.additionals.length) recordGroups.push(['Additional RRs', aligned[3]])

    recordGroups.forEach(([name, records], i) => {
      const isLastSection = i === recordGroups.length - 1

      // add record group header
      str += util.format('    %s─┬ %s [%s]\n', isLastSection ? '└' : '├', name, records.length)

      // add record strings
      records.forEach((record, j) => {
        const isLastRecord = j === records.length - 1

        str += util.format(
          '    %s %s── %s\n',
          isLastSection ? ' ' : '│',
          isLastRecord ? '└' : '├',
          record
        )
      })
    })

    return str
  }
}

/** Records that go out in the same packet, the additionals only if they fit. */
interface RecordGroup {
  questions?: QueryRecord[]
  answers?: ResourceRecord[]
  additionals?: ResourceRecord[]
}

/** A new packet with the given header and the records of all groups. */
function makePacket(header: PacketHeader, ...groups: RecordGroup[]) {
  const packet = new Packet()
  packet.header = { ...header }

  groups.forEach(({ questions = [], answers = [], additionals = [] }) => {
    packet.setQuestions([...packet.questions, ...questions])
    packet.setAnswers([...packet.answers, ...answers])
    packet.setAdditionals([...new Set([...packet.additionals, ...additionals])])
  })

  return packet
}

/**
 * Packs groups of records, in order, into packets of at most `limit` bytes. A
 * group that does not fit in the last packet starts a new one, which leaves
 * out the group's additionals that do not fit. What is left goes in even if
 * it is bigger than the limit, as a single record can be.
 */
function pack(header: PacketHeader, limit: number, groups: RecordGroup[]) {
  const fits = (packet: Packet) => packet.toBuffer().length <= limit
  const packets: Packet[] = []

  groups.forEach((group) => {
    const last = packets.length - 1
    const joined = last >= 0 && makePacket(header, packets[last], group)

    if (joined && fits(joined)) {
      packets[last] = joined
      return
    }

    let packet = makePacket(header, { ...group, additionals: [] })

    group.additionals?.forEach((record) => {
      const added = makePacket(header, packet, { additionals: [record] })
      if (fits(added)) packet = added
    })

    packets.push(packet)
  })

  return packets
}
