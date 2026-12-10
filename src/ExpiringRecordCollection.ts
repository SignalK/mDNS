import { EventEmitter } from 'node:events'
import { TimerContainer } from './TimerContainer.js'
import { ResourceRecord } from './ResourceRecord.js'
import { QueryRecord } from './QueryRecord.js'
import { RecordCollection } from './RecordCollection.js'
import { RClass, RType } from './constants.js'

const ONE_SECOND = 1000

// Passive Observation Of Failures (RFC 6762, section 10.5): a record is flushed
// when its owner leaves POOF_QUERIES queries for it unanswered within POOF_WAIT
// of the first. The RFC asks for two or more; four, as in Apple's mDNSResponder,
// keeps a live device whose answers were lost on a lossy Wi-Fi from being
// flushed. A browser's first queries (1s apart, then doubling: 0, 1, 3 and 7s)
// still reach four in time.
const POOF_QUERIES = 4
const POOF_WAIT = 10 * ONE_SECOND
// Records with more rdata than this are not habitually multicast, so their
// owner may not answer with them (mDNSResponder's SmallRecordLimit).
const POOF_MAX_RDATA = 1024

/**
 * @class
 * @extends EventEmitter
 *
 * ExpiringRecordCollection is a set collection for resource records or
 * query records. Uniqueness is determined by a record's hash property,
 * which is a hash of a records name, type, class, and rdata. Records
 * are evicted from the collection as their TTLs expire.
 *
 * Since there may be several records with the same name, type, and class,
 * but different rdata, within a record set (e.g. PTR records for a service
 * type), related records are tracked in this._related.
 *
 * This collection emits 'reissue' and 'expired' events as records TTLs
 * decrease towards expiration. Reissues are emitted at 80%, 85%, 90% and 95%
 * of each records TTL. Re-adding a record refreshes the TTL.
 *
 * Records whose owner stops answering queries from other hosts are flushed
 * before their TTL runs out, see expectAnswer().
 *
 * @emits 'expired'
 * @emits 'reissue'
 */
export class ExpiringRecordCollection extends EventEmitter {
  /**
   * @param {ResourceRecord[]} [records] - optional starting records
   * @param {string} [description]       - optional description for debugging
   */
  constructor(records?: ResourceRecord[], description?: string) {
    super()

    // make debugging easier, who owns this / what it is
    this._desc = description

    this._records = {} // record.hash: record
    this._related = {} // record.namehash: Set() of record hashes
    this._insertionTime = {} // record.hash: Date.now()
    this._timerContainers = {} // record.hash: new TimerContainer()
    this._fromThisHost = new Set() // record.hash of records last heard from this host
    this._networks = {} // record.hash: network the record was last heard on
    this._unanswered = new Map() // record.hash: queries its owner has not answered
    this._poofTimers = new TimerContainer() // record.hash: end of the wait for an answer
    this._expiring = new Set() // record.hash of records set to expire in 1s

    this.size = 0
    if (records) this.addEach(records)
  }

  private _desc: string | undefined
  private _records: Record<string, ResourceRecord>
  private _related: Record<string, Set<string>>
  private _insertionTime: Record<string, number>
  private _timerContainers: Record<string, TimerContainer>
  private _fromThisHost: Set<string>
  private _networks: Record<string, string>
  private _unanswered: Map<string, { queries: number; last: number }>
  private _poofTimers: TimerContainer
  private _expiring: Set<string>
  size = 0

  /**
   * Adds record. Re-added records refresh TTL expiration timers.
   * @param {ResourceRecord} record
   * @param fromThisHost - heard from this host: Avahi, Bonjour or our own copy
   * @param network      - the network it was heard on, if known
   */
  add(record: ResourceRecord, fromThisHost = false, network?: string) {
    const id = record.hash
    const group = record.namehash

    // expire TTL=0 goodbye records instead
    if (record.ttl === 0) return this.setToExpire(record)

    // [debug.verbose]: #add(): ${record}
    // [debug.verbose]:     to: ${this._desc}

    // only increment size if the record is new
    if (!this._records[id]) this.size++

    // keep track of related records (same name, type, and class)
    if (!this._related[group]) this._related[group] = new Set()

    // remove any old timers
    if (this._timerContainers[id]) this._timerContainers[id].clear()

    this._records[id] = record
    this._related[group].add(id)
    this._insertionTime[id] = Date.now()
    this._timerContainers[id] = new TimerContainer()
    this._expiring.delete(id)

    if (fromThisHost) this._fromThisHost.add(id)
    else this._fromThisHost.delete(id)

    if (network === undefined) delete this._networks[id]
    else this._networks[id] = network

    // its owner is still there
    this._stopWaiting(id)

    // do reissue/expired timers
    this._schedule(record)
  }

  addEach(records: ResourceRecord[]) {
    records.forEach((record) => this.add(record))
  }

  has(record: ResourceRecord) {
    return Object.hasOwnProperty.call(this._records, record.hash)
  }

  /**
   * Checks if a record was added to the collection within a given range
   *
   * @param  {ResourceRecord} record
   * @param  {number}         range - in *seconds*
   * @return {boolean}
   */
  hasAddedWithin(record: ResourceRecord, range: number) {
    const then = this._insertionTime[record.hash]

    return Number(then) === then && range * ONE_SECOND >= Date.now() - then
  }

  /**
   * Returns a *clone* of originally added record that matches requested record.
   * The clone's TTL is reduced to the current TTL. A clone is used so the
   * original record's TTL isn't modified.
   *
   * @param  {ResourceRecord} record
   * @return {ResourceRecord|undefined}
   */
  get(record: ResourceRecord) {
    if (!this.has(record)) return undefined

    const then = this._insertionTime[record.hash]
    const elapsed = ~~((Date.now() - then) / ONE_SECOND)
    const clone = record.clone()

    clone.ttl -= elapsed

    return clone
  }

  /**
   * @emits 'expired' w/ the expiring record
   */
  delete(record: ResourceRecord) {
    if (!this.has(record)) return

    const id = record.hash
    const group = record.namehash

    this.size--
    this._timerContainers[id].clear()

    delete this._records[id]
    delete this._insertionTime[id]
    delete this._timerContainers[id]
    this._fromThisHost.delete(id)
    delete this._networks[id]
    this._stopWaiting(id)
    this._expiring.delete(id)

    if (this._related[group]) this._related[group].delete(id)

    // [debug.verbose]: deleting: ${record}
    // [debug.verbose]:     from: ${this._desc}

    this.emit('expired', record)
  }

  /**
   * Deletes all records, clears all timers, resets size to 0
   */
  clear() {
    // [debug.verbose]: #clear()

    this.removeAllListeners()
    Object.values(this._timerContainers).forEach((timers) => timers.clear())

    this.size = 0
    this._records = {}
    this._related = {}
    this._insertionTime = {}
    this._timerContainers = {}
    this._fromThisHost.clear()
    this._networks = {}
    this._unanswered.clear()
    this._poofTimers.clear()
    this._expiring.clear()
  }

  /**
   * Sets record to be deleted in 1s, but doesn't immediately delete it
   */
  setToExpire(record: ResourceRecord) {
    // can't expire unknown records
    if (!this.has(record)) return

    // don't reset the 1s timer when this gets called again, say due to
    // repeated goodbyes. Counting timers is not enough: late in a record's TTL
    // the reissue timers have fired and only its expire timer is left.
    if (this._expiring.has(record.hash)) return

    // [debug.verbose]: #setToExpire(): ${record}
    // [debug.verbose]:             on: ${this._desc}

    this._expiring.add(record.hash)
    this._timerContainers[record.hash].clear()
    this._timerContainers[record.hash].set(() => this.delete(record), ONE_SECOND)
  }

  /**
   * Flushes any other records that have the same name, class, and type
   * from the collection *if* the records have been in the collection
   * longer than 1s.
   */
  flushRelated(record: ResourceRecord) {
    // only flush records that have cache-flush bit set
    if (!record.isUnique) return

    this._getRelatedRecords(record.namehash).forEach((related) => {
      // can't flush itself
      if (related.equals(record)) return

      // only flush records added more than 1s ago
      if (!this.hasAddedWithin(related, 1)) this.setToExpire(related)
    })
  }

  /**
   * The records that should be in an answer to a question: those that answer
   * it, less the ones the query lists as known answers with at least half
   * their TTL left, which a responder does not send (RFC 6762, section 7.1).
   * Returns the original records.
   */
  expectedAnswers(question: QueryRecord, knownAnswers: RecordCollection<ResourceRecord>) {
    // an ANY type or class asks for every record of the name that matches the rest
    const isWildcard = question.qtype === RType.ANY || question.qclass === RClass.ANY
    const answers = isWildcard
      ? this.toArray().filter((record) => record.canAnswer(question))
      : this._getRelatedRecords(question.namehash)

    return answers.filter((record) => {
      const known = knownAnswers.get(record)
      return !known || known.ttl < record.ttl / 2
    })
  }

  /**
   * Passive Observation Of Failures (RFC 6762, section 10.5). Notes a query
   * from another host on `network` whose multicast answer should hold this
   * record. If its owner leaves four such queries, at least 1s apart,
   * unanswered within 10s of the first, it is most likely gone: the record
   * expires in 1s, as after a goodbye. Hearing the record again ends the wait.
   *
   * Only records heard from another host on the same network count: this
   * host answers for its own, and hosts on other networks do not hear the
   * query. Records over 1 KB do not count either.
   */
  expectAnswer(record: ResourceRecord, network: string) {
    const id = record.hash

    if (!this.has(record) || this._fromThisHost.has(id)) return
    if (this._networks[id] !== network) return
    if (!(this._rdataLength(record) <= POOF_MAX_RDATA)) return

    // a responder multicasts a record at most once a second (section 6), so a
    // query right after its answer may go without one
    if (this.hasAddedWithin(record, 1)) return

    const now = Date.now()
    const waiting = this._unanswered.get(id)

    if (!waiting) {
      this._unanswered.set(id, { queries: 1, last: now })
      this._poofTimers.set(id, () => this._giveUp(id), POOF_WAIT)
      return
    }

    // one query sent over IPv4 and IPv6, or by several hosts at once, gets one
    // answer, so its copies count once
    if (now - waiting.last < ONE_SECOND) return

    waiting.queries++
    waiting.last = now
  }

  /**
   * The wait for a record's owner to answer is over: flush the record if the
   * owner left enough queries unanswered.
   */
  private _giveUp(id: string) {
    const waiting = this._unanswered.get(id)
    this._unanswered.delete(id)

    if (waiting && waiting.queries >= POOF_QUERIES) {
      // [debug]: No answer to ${waiting.queries} queries, flushing: ${this._records[id]}
      this.setToExpire(this._records[id])
    }
  }

  /**
   * The rdata length of a record, or NaN for one that cannot be written back,
   * like a received TXT whose bytes are not valid UTF-8: query handling must
   * not throw on what another host sent.
   */
  private _rdataLength(record: ResourceRecord) {
    try {
      return record.rdataLength()
    } catch {
      return NaN
    }
  }

  private _stopWaiting(id: string) {
    this._unanswered.delete(id)
    this._poofTimers.clear(id)
  }

  /**
   * Records with original TTLs (not reduced ttl clones)
   */
  toArray() {
    return Object.values(this._records)
  }

  /**
   * Checks if collection contains any other records with the same name, type,
   * and class but different rdata, heard from another host. Non-unique records
   * always return false & a record can't conflict with itself
   *
   * @param  {ResourceRecord} record
   * @return {boolean}
   */
  hasConflictWith(record: ResourceRecord) {
    if (!record.isUnique) return false

    // Avahi or Bonjour on this host answer for the same host name, and our own
    // multicast comes back to us: neither is another device claiming the name.
    return this._getRelatedRecords(record.namehash).some(
      (related) => !related.equals(record) && !this._fromThisHost.has(related.hash)
    )
  }

  /**
   * Finds any records in collection that matches name, type, and class of a
   * given query. Rejects any records with a TTL below the cutoff percentage.
   * Returns clones of records to prevent changes to original objects.
   *
   * @param  {QueryRecord} query
   * @param  {number}      [cutoff] - percentage, 0.0 - 1.0
   * @return {ResourceRecords[]}
   */
  find(query: QueryRecord, cutoff = 0.25) {
    // [debug.verbose]: #find(): "${query.name}" type: ${query.qtype}
    // [debug.verbose]:      in: ${this._desc}

    return this._filterTTL(this._getRelatedRecords(query.namehash), cutoff)
  }

  /**
   * Gets all any records in collection with a TTL above the cutoff percentage.
   * Returns clones of records to prevent changes to original objects.
   *
   * @param  {number} [cutoff] - percentage, 0.0 - 1.0
   * @return {ResouceRecords[]}
   */
  getAboveTTL(cutoff = 0.25) {
    // [debug.verbose]: #getAboveTTL(): %${cutoff * 100}
    return this._filterTTL(this.toArray(), cutoff)
  }

  /**
   * Gets records that have same name, type, and class.
   */
  _getRelatedRecords(namehash: string) {
    return this._related[namehash] && this._related[namehash].size
      ? [...this._related[namehash]].map((id) => this._records[id])
      : []
  }

  /**
   * Filters given records by their TTL.
   * Returns clones of records to prevent changes to original objects.
   *
   * @param  {ResouceRecords[]} records
   * @param  {number}           cutoff - percentage, 0.0 - 1.0
   * @return {ResouceRecords[]}
   */
  _filterTTL(records: ResourceRecord[], cutoff: number) {
    return records.reduce<ResourceRecord[]>((result, record) => {
      const then = this._insertionTime[record.hash]
      const elapsed = ~~((Date.now() - then) / ONE_SECOND)
      const percent = (record.ttl - elapsed) / record.ttl

      // [debug.verbose]: └── ${record} @ ${~~(percent*100)}%'

      if (percent >= cutoff) {
        const clone = record.clone()
        clone.ttl -= elapsed
        result.push(clone)
      }

      return result
    }, [])
  }

  /**
   * Sets expiration/reissue timers for a record.
   *
   * Sets expiration at end of TTL.
   * Sets reissue events at 80%, 85%, 90%, 95% of records TTL, plus a random
   * extra 0-2%. (see rfc)
   *
   * @emits 'reissue' w/ the record that needs to be refreshed
   *
   * @param {ResouceRecords} record
   */
  _schedule(record: ResourceRecord) {
    const id = record.hash
    const ttl = record.ttl * ONE_SECOND

    const expired = () => this.delete(record)
    const reissue = () => this.emit('reissue', record)
    const random = (min: number, max: number) => Math.random() * (max - min) + min

    this._timerContainers[id].setLazy(reissue, ttl * random(0.8, 0.82))
    this._timerContainers[id].setLazy(reissue, ttl * random(0.85, 0.87))
    this._timerContainers[id].setLazy(reissue, ttl * random(0.9, 0.92))
    this._timerContainers[id].setLazy(reissue, ttl * random(0.95, 0.97))
    this._timerContainers[id].set(expired, ttl)
  }
}
