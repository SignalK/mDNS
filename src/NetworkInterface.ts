import * as dgram from 'dgram'
import type * as os from 'os'

import { Packet } from './Packet.js'
import { EventEmitter } from 'node:events'
import { ExpiringRecordCollection } from './ExpiringRecordCollection.js'
import { Mutex } from './Mutex.js'

import * as misc from './misc.js'
import { Platform } from './Platform.js'
import { debug } from './log.js'
import { NetworkPort } from './NetworkPort.js'
import { networkWatcher } from './NetworkWatcher.js'
import { ResourceRecord } from './ResourceRecord.js'
import { RecordCollection } from './RecordCollection.js'

const MDNS_PORT = 5353
const MDNS_ADDRESS = { IPv4: '224.0.0.251', IPv6: 'FF02::FB' }

// Send failures that only mean the network is down or not reachable right now
// (cable out, WiFi lost, no route yet). Queries and responses repeat on their
// own, so these must not shut the interface down.
const TRANSIENT_SEND_ERRORS = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'ENOBUFS',
  'EPERM'
])

/**
 * Whether an address is on the local link of the shared interface (RFC 6762,
 * sections 6 and 11): it takes packets from and sends unicast responses to
 * these only. It does not know where a packet arrived, so: loopback,
 * link-local, or any address on a network one of the host's interfaces is
 * directly attached to, which includes the host's own addresses. A querier
 * elsewhere has to discard our response anyway, so a private range alone
 * (10/8, fc00::/7, ...) is not enough. The host's addresses are read each
 * time, so a network the host just joined or left counts at once.
 *
 * ::1, fe80::/10, 127.0.0.0/8, 169.254.0.0/16, directly attached networks
 */
function isLocal(ip: string) {
  // IPv6
  if (~ip.indexOf(':')) {
    return /^::1$/.test(ip) || /^fe80/i.test(ip) || isOnLinkIPv6(ip)
  }

  // IPv4
  const target = ipv4ToInt(ip)

  return inSubnet(target, LOOPBACK) || inSubnet(target, LINK_LOCAL) || isOnLinkIPv4(ip)
}

/** The addresses of every interface of the host in one family. */
function hostAddresses(family: 'IPv4' | 'IPv6') {
  return Object.values(Platform.getNetworkInterfaces())
    .flatMap((addrs) => addrs ?? [])
    .filter((addr) => addr.family === family && addr.netmask)
}

/** Whether an IPv4 address is on a network the host is directly attached to. */
function isOnLinkIPv4(ip: string) {
  const target = ipv4ToInt(ip)

  return hostAddresses('IPv4').some(({ address, netmask }) =>
    inSubnet(target, { network: ipv4ToInt(address), mask: ipv4ToInt(netmask) })
  )
}

/** Whether an IPv6 address is on a network the host is directly attached to. */
function isOnLinkIPv6(ip: string) {
  const target = ipv6ToBigInt(ip)

  return hostAddresses('IPv6').some(({ address, netmask }) => {
    const mask = ipv6ToBigInt(netmask)
    return (target & mask) === (ipv6ToBigInt(address) & mask)
  })
}

function isIPv4(ip: string) {
  return /(?:[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$)/.test(ip)
}

function ipv4ToInt(ip: string) {
  return ip.split('.').reduce((n, part) => ((n << 8) | parseInt(part, 10)) >>> 0, 0)
}

/** An IPv4 network as its address and netmask, both as unsigned 32-bit integers. */
interface Subnet {
  network: number
  mask: number
}

// Link-local hosts (no DHCP, direct cable) can sit on any interface.
const LINK_LOCAL: Subnet = { network: ipv4ToInt('169.254.0.0'), mask: ipv4ToInt('255.255.0.0') }

// The host itself, whatever loopback address it is reached on.
const LOOPBACK: Subnet = { network: ipv4ToInt('127.0.0.0'), mask: ipv4ToInt('255.0.0.0') }

function inSubnet(ip: number, { network, mask }: Subnet) {
  return (ip & mask) >>> 0 === (network & mask) >>> 0
}

function ipv6ToBigInt(ip: string) {
  const [head = '', tail] = ip.split('%')[0]!.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]

  return groups.reduce((n, group) => (n << 16n) | BigInt(parseInt(group || '0', 16)), 0n)
}

/** An IPv6 network as its address and netmask. */
interface Subnet6 {
  network: bigint
  mask: bigint
}

/** The zone of a scoped IPv6 address ("fe80::1%eth0" -> "eth0"). */
function zoneOf(address: string) {
  return address.split('%')[1]
}

/** How an interface is named in an IPv6 scope: its name, on Windows its index. */
function scopeOf(name: string, addr: os.NetworkInterfaceInfo) {
  return process.platform === 'win32' && addr.family === 'IPv6' ? String(addr.scopeid) : name
}

function isExternalIPv6({ family, internal }: os.NetworkInterfaceInfo) {
  return family === 'IPv6' && !internal
}

/**
 * The host interface whose network an address is on: the one a scoped IPv6
 * address names, otherwise the one with a subnet that holds the address.
 * Undefined when the address is on none of the host's networks, or on a
 * subnet that several interfaces have (separate links may reuse one).
 */
function networkOf(address: string) {
  const interfaces = Platform.getNetworkInterfaces()
  const zone = zoneOf(address)
  const ipv4 = isIPv4(address)

  const matches = Object.keys(interfaces).filter((name) =>
    (interfaces[name] ?? []).some((addr) => {
      if (zone !== undefined) return name === zone || String(addr.scopeid) === zone
      if (!addr.netmask || (addr.family === 'IPv4') !== ipv4) return false

      if (ipv4) {
        const subnet = { network: ipv4ToInt(addr.address), mask: ipv4ToInt(addr.netmask) }
        return inSubnet(ipv4ToInt(address), subnet)
      }

      const mask = ipv6ToBigInt(addr.netmask)
      return (ipv6ToBigInt(address) & mask) === (ipv6ToBigInt(addr.address) & mask)
    })
  )

  // an unscoped address on a subnet that more than one interface has does
  // not name one link
  if (zone === undefined && matches.length > 1) return undefined
  return matches[0]
}

function findInterfaceName(address: string) {
  const interfaces = Platform.getNetworkInterfaces()

  return Object.keys(interfaces).find((name) =>
    interfaces[name]?.some((addr) => addr.address === address)
  )
}

export class NetworkInterface extends EventEmitter {
  /**
   * Maps interface names to a previously created NetworkInterfaces
   */
  private static active: Record<string, NetworkInterface> = {}

  constructor(name?: string, address?: string) {
    super()

    // One interface is shared by every advertisement, browser, query and
    // response on it, so its listener count grows with the host's services.
    this.setMaxListeners(0)

    // [debug]: Creating new NetworkInterface on '${this._id}'

    this._id = name || 'INADDR_ANY'
    this._named = !!name
    this._multicastAddr = address

    // incoming / outgoing records
    this.cache = new ExpiringRecordCollection([], `${this._id}'s cache`)
    this._history = new ExpiringRecordCollection([], `${this._id}'s history`)

    this._buffers = []
  }

  get id() {
    return this._id
  }
  protected _id: string
  private _usingMe: number = 0
  protected _isBound = false
  protected _sockets: dgram.Socket[] = []
  private _mutex = new Mutex()
  private _named: boolean
  private _multicastAddr?: string
  private _subnets: Subnet[] = []
  private _subnets6: Subnet6[] = []
  private _addressSnapshot = ''
  // Sockets of a named interface that are not tied to it: the interface has
  // no address in their family, or tying failed. Their multicast would leave
  // through the host's default interface, carrying this interface's records.
  private _unpinned = new WeakSet<dgram.Socket>()
  private _networkHandler = () => this._onNetworkChange()
  cache: ExpiringRecordCollection
  private _history: ExpiringRecordCollection
  // which response last multicast each record, by record hash, for as long as
  // the history holds the record
  private _sentBy = new Map<string, string | undefined>()
  private _forgetSender = (record: ResourceRecord) => this._sentBy.delete(record.hash)

  /**
   * outgoing packet buffers (debugging)
   */
  private _buffers: never[] = []

  /**
   * Creates/returns NetworkInterfaces from a name or address of interface.
   * Active interfaces get reused.
   *
   * @static
   *
   * Ex:
   * > const interfaces = NetworkInterface.get('eth0');
   * > const interfaces = NetworkInterface.get('111.222.333.444');
   *
   * @param  {string} arg
   * @return {NetworkInterface}
   */
  static get(specific = '') {
    // doesn't set a specific multicast send address
    if (!specific) {
      if (!NetworkInterface.active.any) {
        NetworkInterface.active.any = new NetworkInterface()
      }

      return NetworkInterface.active.any
    }

    // sets multicast send address
    let name: string | undefined
    let address: string | undefined

    // arg is an IP address
    if (isIPv4(specific)) {
      name = findInterfaceName(specific)
      address = specific
      // arg is the name of an interface
    } else {
      if (!Platform.getNetworkInterfaces()[specific]) {
        throw new Error(`Can't find an interface named '${specific}'`)
      }

      name = specific
      const addresses = Platform.getNetworkInterfaces()[name] ?? []
      address = addresses.find((a) => a.family === 'IPv4')?.address

      if (!address && !addresses.some(isExternalIPv6)) {
        throw new Error(`Interface matching '${specific}' not found`)
      }
    }

    if (!name) {
      throw new Error(`Interface matching '${specific}' not found`)
    }

    if (!NetworkInterface.active[name]) {
      NetworkInterface.active[name] = new NetworkInterface(name, address)
    }

    return NetworkInterface.active[name]
  }

  /**
   * Returns the name of the loopback interface (if there is one)
   * @static
   */
  static getLoopback() {
    const interfaces = Platform.getNetworkInterfaces()

    return Object.keys(interfaces).find((name) => {
      const addresses = interfaces[name]
      return addresses?.every((address) => address.internal)
    })
  }

  /**
   * Binds each address the interface uses to the multicast address/port
   * Increments `this._usingMe` to keep track of how many browsers/advertisements
   * are using it.
   */
  bind() {
    return new Promise<void>((resolve, reject) => {
      this._usingMe++

      // prevent concurrent binds:
      this._mutex.lock((unlock) => {
        if (this._isBound) {
          unlock()
          resolve()
          return
        }

        // create & bind socket
        this._bindSocket()
          .then(() => {
            // [debug]: Interface ${this._id} now bound;
            this._isBound = true
            this._addressSnapshot = this._ownAddresses()
            networkWatcher.subscribe(this._networkHandler)
            unlock()
            resolve()
          })
          .catch((err) => {
            this._usingMe--
            // console.error(`NetworkInterface: Failure when binding socket:`);
            // console.error(err);
            reject(err)
            unlock()
          })
      })
    })
  }

  protected createSocket(type: dgram.SocketType) {
    //console.log(`Creating socket...`);
    // IPv6-only, so IPv4 group traffic is not received twice as mapped addresses
    return dgram.createSocket({ type, reuseAddr: true, ipv6Only: type === 'udp6' })
  }

  protected _bindSocket() {
    let isPending = true

    const promise = new Promise<void>((resolve, reject) => {
      const socket = this.createSocket('udp4')

      socket.on('error', (err) => {
        if (isPending) reject(err)
        else this._onError(err)
      })

      socket.on('close', () => {
        this._onError(new Error('Socket closed unexpectedly'))
      })

      socket.on('message', (msg, rinfo) => {
        this._onMessage(msg, rinfo)
      })

      socket.on('listening', () => {
        // Make sure loopback is set to ensure we can communicate with any other
        // responders on the same machine. IP_MULTICAST_LOOP might default to
        // true so this may be redundant on some platforms.
        socket.setMulticastLoopback(true)
        socket.setTTL(255)

        this._followAddress()
        this._joinGroup(socket)

        this._sockets.push(socket)
        resolve()
      })

      socket.bind({ address: '0.0.0.0', port: MDNS_PORT })
    })

    return promise
      .then(() => {
        isPending = false
      })
      .then(() => this._bindSocket6())
  }

  /**
   * Adds an IPv6 socket on ff02::fb beside the IPv4 one. Hosts and containers
   * without IPv6 are common, so if it cannot be opened the interface runs on
   * IPv4 alone, and an error on it later closes only this socket.
   */
  protected _bindSocket6() {
    return new Promise<void>((resolve) => {
      let socket: dgram.Socket
      let isPending = true

      const unavailable = (err: unknown) => {
        isPending = false
        debug(`${this._id}: no IPv6 socket: ${String(err)}`)
        resolve()
      }

      try {
        socket = this.createSocket('udp6')
      } catch (err) {
        unavailable(err)
        return
      }

      const close = () => {
        socket.removeAllListeners()
        try {
          socket.close()
        } catch {
          // already closed
        }
      }

      socket.on('error', (err) => {
        if (isPending) {
          close()
          unavailable(err)
          return
        }
        debug(`${this._id}: IPv6 socket closed: ${String(err)}`)
        this._sockets = this._sockets.filter((s) => s !== socket)
        close()
      })

      socket.on('close', () => {
        this._sockets = this._sockets.filter((s) => s !== socket)
      })

      socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo))

      socket.on('listening', () => {
        isPending = false
        socket.setMulticastLoopback(true)
        socket.setMulticastTTL(255)

        this._joinGroup(socket)
        this._sockets.push(socket)
        resolve()
      })

      try {
        socket.bind({ address: '::', port: MDNS_PORT })
      } catch (err) {
        close()
        unavailable(err)
      }
    })
  }

  /**
   * A named interface keeps its address while the interface has it, and takes
   * the interface's new IPv4 address when it changed (new DHCP lease, a
   * reconnect). Instances are kept per name, so this also refreshes an
   * interface that was stopped and bound again.
   */
  private _followAddress() {
    if (!this._named) return

    const ipv4 = (Platform.getNetworkInterfaces()[this._id] ?? []).filter(
      (addr) => addr.family === 'IPv4'
    )

    if (!ipv4.some((addr) => addr.address === this._multicastAddr)) {
      this._multicastAddr = ipv4[0]?.address
    }
  }

  /**
   * Sends multicast out of a named interface and joins the mDNS group: a named
   * interface on its own address, the shared one on every IPv4 address of the
   * host. Joining again is harmless, so this also runs when addresses change.
   */
  private _joinGroup(socket: dgram.Socket) {
    this._subnets6 = this._ownSubnets6()

    if (socket.address().family === 'IPv6') {
      this._joinGroup6(socket)
      return
    }

    let pinned = false
    if (this._multicastAddr) {
      try {
        socket.setMulticastInterface(this._multicastAddr)
        pinned = true
      } catch (err) {
        debug(`Could not send from ${this._multicastAddr}: ${String(err)}`)
      }
    }
    this._setPinned(socket, pinned)

    const own = this._multicastAddr ? [this._multicastAddr] : []
    const addresses = this._named
      ? own
      : Object.values(Platform.getNetworkInterfaces())
          .flatMap((addrs) => addrs ?? [])
          .filter((addr) => addr.family === 'IPv4')
          .map((addr) => addr.address)

    this._subnets = this._ownSubnets()

    ;[...new Set(addresses)].forEach((address) => {
      try {
        socket.addMembership(MDNS_ADDRESS.IPv4, address)
      } catch (err) {
        // EADDRINUSE: the group is already joined on this interface
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
          debug(`Could not add membership on ${address}: ${String(err)}`)
        }
      }
    })
  }

  /**
   * The IPv6 counterpart: a named interface sends from and joins on its own
   * scope, the shared one joins on every interface with an external IPv6
   * address.
   */
  private _joinGroup6(socket: dgram.Socket) {
    const interfaces = Platform.getNetworkInterfaces()
    const names = this._named ? [this._id] : Object.keys(interfaces)

    const scopes = names.flatMap((name) => {
      const addr = (interfaces[name] ?? []).find(isExternalIPv6)
      return addr ? [scopeOf(name, addr)] : []
    })

    let pinned = false
    if (this._named && scopes[0]) {
      try {
        socket.setMulticastInterface(`::%${scopes[0]}`)
        pinned = true
      } catch (err) {
        debug(`Could not send IPv6 from ${this._id}: ${String(err)}`)
      }
    }
    this._setPinned(socket, pinned)

    scopes.forEach((scope) => {
      try {
        socket.addMembership(MDNS_ADDRESS.IPv6, `::%${scope}`)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
          debug(`Could not add IPv6 membership on ${scope}: ${String(err)}`)
        }
      }
    })
  }

  /**
   * A named interface multicasts only from sockets tied to it. The shared
   * interface has no own interface and uses the host's default for both.
   */
  private _setPinned(socket: dgram.Socket, pinned: boolean) {
    if (pinned || !this._named) this._unpinned.delete(socket)
    else this._unpinned.add(socket)
  }

  /** The addresses this interface answers for, compared to notice a change. */
  private _ownAddresses() {
    const interfaces = Platform.getNetworkInterfaces()
    const own = this._named ? { [this._id]: interfaces[this._id] } : interfaces

    return JSON.stringify(own)
  }

  /**
   * Follows the host's network: joins the group on new addresses and, when
   * this interface's addresses changed, emits `networkChange` so its users
   * announce and ask again.
   *
   * @emits 'networkChange'
   */
  private _onNetworkChange() {
    if (!this._isBound) return

    this._followAddress()
    this._sockets.forEach((socket) => this._joinGroup(socket))

    const addresses = this._ownAddresses()
    if (addresses === this._addressSnapshot) return

    this._addressSnapshot = addresses
    this.emit('networkChange')
  }

  /**
   * The IPv4 networks of a named interface, from its addresses and netmasks.
   * Empty for the shared interface, which takes packets from every network.
   */
  private _ownSubnets(): Subnet[] {
    if (!this._named) return []

    const own = (Platform.getNetworkInterfaces()[this._id] ?? [])
      .filter((addr) => addr.family === 'IPv4')
      .map((addr) => ({
        network: ipv4ToInt(addr.address),
        mask: ipv4ToInt(addr.netmask || '255.255.255.255')
      }))

    return own.length ? [...own, LINK_LOCAL] : []
  }

  /**
   * Whether an address belongs to this interface. Sockets on the mDNS port
   * receive the group's packets from every interface of the host, so a named
   * interface takes packets from, and answers to, only its own networks. The
   * shared interface takes packets from the local link (see _isFromLocalLink).
   */
  private _isOnOwnNetwork(address: string) {
    if (!this._named) return this._isFromLocalLink(address)

    if (isIPv4(address)) {
      const ip = ipv4ToInt(address)
      return this._subnets.some((subnet) => inSubnet(ip, subnet))
    }

    // a link-local origin names the interface it arrived on
    const zone = zoneOf(address)
    if (zone !== undefined) return this._isOwnZone(zone)

    const ip = ipv6ToBigInt(address)
    return this._subnets6.some(({ network, mask }) => (ip & mask) === (network & mask))
  }

  /**
   * Whether a packet the shared interface received came from the local link
   * (RFC 6762, section 11). Section 11 counts a packet sent to 224.0.0.251 or
   * ff02::fb as local whatever its source, and checks the source only of one
   * sent by unicast. Node does not tell the two apart, so each family gets
   * one rule:
   *
   * - IPv4 is taken from any source. That keeps devices working that share
   *   the link with an unrelated or broken address, the case section 11 names.
   *   Unicast from off the link rarely reaches a host behind NAT.
   * - IPv6 sources must be link-local or on an on-link prefix. Every IPv6
   *   interface has a link-local address, and a sender picks it as the source
   *   for the link-scope ff02::fb (RFC 6724, rule 2), so a neighbour passes
   *   even with an unrelated global address. Global IPv6 addresses are often
   *   reachable from outside, and accepting any source would let a remote
   *   host send spoofed answers by unicast, the attack section 11 is there
   *   to stop.
   *
   * An interface that does not join the group only gets unicast and checks
   * both families.
   */
  private _isFromLocalLink(address: string) {
    if (this._joinsGroup && isIPv4(address)) return true
    return isLocal(address)
  }

  /** Whether the sockets join the mDNS group (a disposable interface does not) */
  protected _joinsGroup = true

  private _isOwnZone(zone: string) {
    const own = Platform.getNetworkInterfaces()[this._id] ?? []
    return zone === this._id || own.some((addr) => String(addr.scopeid) === zone)
  }

  /** The IPv6 networks of a named interface, for addresses that carry no zone. */
  private _ownSubnets6(): Subnet6[] {
    if (!this._named) return []

    return (Platform.getNetworkInterfaces()[this._id] ?? [])
      .filter((addr) => addr.family === 'IPv6' && addr.netmask)
      .map((addr) => ({
        network: ipv6ToBigInt(addr.address),
        mask: ipv6ToBigInt(addr.netmask)
      }))
  }

  /**
   * Handles incoming messages.
   *
   * @emtis 'answer' w/ answer packet
   * @emtis 'probe' w/ probe packet
   * @emtis 'query' w/ query packet
   *
   * @param  {Buffer} msg
   * @param  {object} origin
   */
  _onMessage(msg: Buffer, origin: dgram.RemoteInfo) {
    // if (debug.verbose.isEnabled) {
    //     // [debug.verbose]: Incoming message on interface ${this._id} from ${origin.address}:${origin.port} \n\n${hex.view(msg)}\n\n
    // }

    if (!this._isOnOwnNetwork(origin.address)) return

    const packet = this.createPacket(msg, origin)

    // if (debug.isEnabled) {
    //     const index = this._buffers.findIndex(buf => msg.equals(buf));
    //     const { address, port } = origin;

    //     if (index !== -1) {
    //         this._buffers.splice(index, 1); // remove buf @index
    //         // [debug]: ${address}:${port} -> ${this._id} *** Ours: \n\n<-- ${packet}\n\n;
    //     } else {
    //         // [debug]: ${address}:${port} -> ${this._id} \n\n<-- ${packet}\n\n;
    //     }
    // }

    if (!packet.isValid()) return // [debug]: Bad packet, ignoring;

    // must silently ignore responses where source UDP port is not 5353
    if (packet.isAnswer() && origin.port === 5353) {
      this._addToCache(packet)
      this.emit('answer', packet)
    }

    if (packet.isProbe() && origin.port === 5353) {
      this.emit('probe', packet)
    }

    if (packet.isQuery()) {
      this._observeQuery(packet)
      this.emit('query', packet)
    }
  }

  protected createPacket(msg: Buffer, origin: dgram.RemoteInfo) {
    return new Packet(msg, origin)
  }

  /**
   * Adds records from incoming packet to interface cache. Also flushes records
   * (sets them to expire in 1s) if the cache flush bit is set.
   */
  _addToCache(packet: Packet) {
    // [debug]: Adding records to interface (${this._id}) cache

    const incomingRecords = [...packet.answers, ...packet.additionals]
    const fromThisHost = packet.isLocal()
    const network = fromThisHost ? undefined : this._networkOf(packet.origin.address)

    incomingRecords.forEach((record) => {
      if (record.isUnique) this.cache.flushRelated(record)
      this.cache.add(record, fromThisHost, network)
    })
  }

  /**
   * Passive Observation Of Failures (RFC 6762, section 10.5): tells the cache
   * which of its records another host's query should get in a multicast
   * answer, so it can flush those whose owner stays silent.
   */
  private _observeQuery(packet: Packet) {
    // Legacy queries and QU questions may be answered by unicast, which this
    // host does not see. The known answers of a truncated query go on in more
    // packets (section 7.2) that may be lost, so what they suppress is unsure.
    if (packet.isLegacy() || packet.header.TC) return

    const knownAnswers = new RecordCollection(packet.answers)
    const expected = packet.questions
      .filter((question) => !question.QU)
      .flatMap((question) => this.cache.expectedAnswers(question, knownAnswers))
      // records this interface multicast are ours: we answer for them
      .filter((record) => !this._history.has(record))

    // our own queries come back to us, but say nothing about other hosts
    if (!expected.length || packet.isLocal()) return

    const network = this._networkOf(packet.origin.address)
    if (network === undefined) return

    expected.forEach((record) => this.cache.expectAnswer(record, network))
  }

  /**
   * The network a packet came from, as far as its address tells: a query is
   * heard only by the hosts on its own network. A named interface takes
   * packets from its own networks only, yet on Linux its socket also gets the
   * group packets of the host's other links (IP_MULTICAST_ALL). If another
   * link uses the same subnet, the address names no link, as on the shared
   * interface.
   */
  private _networkOf(address: string) {
    const network = networkOf(address)
    if (!this._named) return network
    return network === this._id ? this._id : undefined
  }

  hasRecentlySent(record: ResourceRecord, range = 1) {
    return this._history.hasAddedWithin(record, range)
  }

  /**
   * Which response last multicast the record on this interface (the packet's
   * sender), if it was sent and the sender was named.
   */
  lastSentBy(record: ResourceRecord) {
    return this._sentBy.get(record.hash)
  }

  /**
   * Send the packet on each socket for this interface.
   * If no unicast destination address/port is given the packet is sent to the
   * multicast address/port.
   */
  send(packet: Packet, destination?: NetworkPort, callback?: () => void) {
    if (!this._isBound) {
      //console.error(`[debug]: Interface not bound yet, can't send;`);
      callback?.()
      return
    }

    if (packet.isEmpty()) {
      //console.error(`[debug]: Packet is empty, not sending`);
      callback?.()
      return
    }

    const onLink =
      !destination ||
      (this._named ? this._isOnOwnNetwork(destination.address) : isLocal(destination.address))

    if (!onLink) {
      //console.error(`[debug]: Destination ${destination.address} not on a local network, not sending`);
      callback?.()
      return
    }

    // don't try to send to IPv4 on an IPv6 socket & vice versa, and multicast
    // only from sockets tied to this interface
    const sockets = this._sockets.filter((socket) => {
      if (!destination) return !this._unpinned.has(socket)
      return (socket.address().family === 'IPv4') === isIPv4(destination.address)
    })

    // a callback waits for the sockets that send, not for the ones skipped
    if (!sockets.length) {
      callback?.()
      return
    }

    // RFC 6762 17: a packet has to fit in one frame, a bigger one goes out as several
    const packets = packet.split()
    const done = callback && misc.after_n(callback, sockets.length * packets.length)

    packets.forEach((part) => {
      // Records go into the history as the part is sent, so that a response
      // right after this one sees them. If no socket sends the part, what it
      // changed in the history is taken back.
      let undo = () => {}

      if (part.isAnswer() && !destination) {
        //console.error(`[debug.verbose]: Adding outgoing multicast records to history`);
        const records = [...part.answers, ...part.additionals]
        const added = records.filter((record) => !this._history.has(record))
        const senders = new Map(
          records.map((record) => [record.hash, this._sentBy.get(record.hash)])
        )
        this._history.addEach(records)

        // history.clear() on stop drops this listener, so it is added again here
        if (!this._history.listenerCount('expired')) this._history.on('expired', this._forgetSender)
        records.forEach((record) => {
          // every part goes out for the packet's sender
          if (this._history.has(record)) this._sentBy.set(record.hash, packet.sender)
        })

        undo = () => {
          // deleting from the history also forgets the sender ('expired')
          added.forEach((record) => this._history.delete(record))
          senders.forEach((sender, hash) => {
            if (this._sentBy.has(hash)) this._sentBy.set(hash, sender)
          })
        }
      }

      const buf = part.toBuffer()
      let unsent = sockets.length

      // send packet on each socket
      sockets.forEach((socket) => {
        const family = socket.address().family
        const port = destination ? destination.port : MDNS_PORT
        const address = destination ? destination.address : MDNS_ADDRESS[<'IPv4' | 'IPv6'>family]

        // the outgoing list _should_ only have a few at any given time
        // but just in case, make sure it doesn't grow indefinitely
        //if (debug.isEnabled && this._buffers.length < 10) this._buffers.push(buf);

        // [debug]: ${this._id} (${family}) -> ${address}:${port}\n\n--> ${packet}\n\n

        socket.send(buf, 0, buf.length, port, address, (err) => {
          if (!err) {
            done?.()
            return
          }

          const code = (err as NodeJS.ErrnoException).code ?? ''

          // EMSGSIZE too: packets are already split by size, so one that is
          // still too big holds a single record that no split can help
          if (TRANSIENT_SEND_ERRORS.has(code) || code === 'EMSGSIZE') {
            debug(`${this._id}: could not send to ${address}: ${code}`)
            if (--unsent === 0) undo()
            done?.()
            return
          }

          // any other error goes to the handler:
          this._onError(err)
        })
      })
    })
  }

  /**
   * Browsers/Advertisements use this instead of using stop()
   */
  stopUsing() {
    this._usingMe--
    if (this._usingMe <= 0) this.stop()
  }

  stop() {
    // [debug]: Shutting down ${this._id}...;

    networkWatcher.unsubscribe(this._networkHandler)

    this._sockets.forEach((socket) => {
      socket.removeAllListeners() // do first to prevent close events
      try {
        //console.log(`Closing socket...`);
        socket.close()
      } catch (e) {
        // console.error(`Error closing socket:`);
        // console.error(e);
        /**/
      }
    })

    this.cache.clear()
    this._history.clear()
    this._sentBy.clear()

    this._usingMe = 0
    this._isBound = false
    this._sockets = []
    this._buffers = []

    // [debug]: Done.;
  }

  protected _onError(err: Error) {
    // [debug]: ${this._id} had an error: ${err}\n${err.stack};

    this.stop()
    this.emit('error', err)
  }
}
