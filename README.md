# @signalk/mdns

[![npm](https://img.shields.io/npm/v/@signalk/mdns)](https://npmjs.com/package/@signalk/mdns)
[![CI](https://github.com/SignalK/mdns/actions/workflows/ci.yml/badge.svg)](https://github.com/SignalK/mdns/actions/workflows/ci.yml)

**mDNS and DNS-SD in pure TypeScript, for any Node.js project.**

This is a maintained fork of [`@astronautlabs/mdns`](https://github.com/astronautlabs/mdns). We forked it because
pull requests to the original went unattended and it appears to be unmaintained.

[Signal K Server](https://github.com/SignalK/signalk-server) uses it to announce itself and to discover other
servers, so it is optimised for small computers and changing networks. This library is not specific to Signal K,
which makes it suitable for other applications as well.

See the [release notes](https://github.com/SignalK/mdns/releases) for what has changed since the fork.

It implements [RFC 6762](https://datatracker.ietf.org/doc/html/rfc6762) (Multicast DNS) and
[RFC 6763](https://datatracker.ietf.org/doc/html/rfc6763) (DNS-Based Service Discovery).

It has no native dependencies and works alongside OS-level implementations such as Avahi or Bonjour, as long as the
platform lets several programs listen on the mDNS port (modern Linux, macOS and Windows do).

Requires Node.js 22.12 or newer.

```
npm install @signalk/mdns
```

## Usage

The examples use `_signalk-ws._tcp`, the WebSocket service of a Signal K server. Any other DNS-SD service type works
the same way.

### Advertise a service

```ts
import { Advertisement } from '@signalk/mdns'

const ad = new Advertisement('_signalk-ws._tcp', 3000, {
  name: 'endurance', // instance name, defaults to the host name
  txt: { vname: 'Endurance', roles: 'master, main' }
})
ad.on('error', console.error).start()

// Withdraw the advertisement on shutdown so that peers remove the service immediately
process.once('SIGINT', () => ad.stop(false, () => process.exit()))
```

### Discover services

A `Browser` finds every instance of a service type and keeps reporting changes until it is stopped.

```ts
import { Browser } from '@signalk/mdns'

new Browser('_signalk-ws._tcp')
  .on('serviceUp', (service) =>
    console.log('up', service.name, service.host, service.port, service.txt)
  )
  .on('serviceDown', (service) => console.log('down', service.name))
  .on('error', console.error)
  .start()
```

### Query a known name

`MulticastDNS` asks once for records of a name you already know, and rejects if nothing answers in time.

```ts
import { MulticastDNS } from '@signalk/mdns'

const { target, port } = await MulticastDNS.SRV('endurance._signalk-ws._tcp.local')
const { txt } = await MulticastDNS.TXT('endurance._signalk-ws._tcp.local')
const address = await MulticastDNS.A(target)
```

`MulticastDNS.query()` returns the records themselves, including those sent along with the answer.

```ts
import { MulticastDNS, SRVRecord } from '@signalk/mdns'

const { answer, related } = await MulticastDNS.query<SRVRecord>(
  'endurance._signalk-ws._tcp.local',
  'SRV'
)
```

## Input limits

`Advertisement` and `Browser` throw a `ValidationError` for input that breaks these rules.

| Input                  | Rule                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| Service type           | `_name._tcp` or `_name._udp`                                                                        |
| Service name           | `_`, then up to 15 letters, digits and single hyphens, at least one letter, no hyphen at either end |
| Instance and host name | at most 63 bytes, no control characters                                                             |
| Port                   | 1 to 65535                                                                                          |
| TXT key                | printable ASCII without `=`, unique regardless of case                                              |
| TXT value              | string, number, boolean or Buffer                                                                   |
| TXT size               | at most 255 bytes per entry and 1300 bytes in total                                                 |

## Development

```
npm install
npm run build      # compile to dist/
npm run test:ci    # build, typecheck and run the tests that need no real network
npm test           # build and run all tests, including those that advertise and browse on your network
npm run format     # apply Prettier and ESLint fixes
```

Pull requests are welcome. CI runs `test:ci` and `ci-lint`. Pull request titles follow
[Conventional Commits](https://www.conventionalcommits.org/) (`fix: ...`, `feat: ...`), since they determine the release
notes and the next version.

## Acknowledgements

This library is based on [`@astronautlabs/mdns`](https://github.com/astronautlabs/mdns), written by
[Astronaut Labs](https://astronautlabs.com/) as part of their broadcast suite. It builds on
[`dnssd.js`](https://gitlab.com/gravitysoftware/dnssd.js) by Sterling DeMille and Thomas Silvestre of
Gravity Software, which in turn is based on [`mdns`](https://github.com/agnat/node_mdns) by David Siegel.

We thank all authors and contributors. The code remains under the MIT license with its original copyright.
