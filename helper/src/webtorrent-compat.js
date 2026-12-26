import Peer from 'webtorrent/lib/peer.js'

// WebTorrent 3.0.21 nulls `torrent.client` synchronously in `destroy()` while
// in-flight peer handshakes can still call `Peer.handshake()`. That raised
// "Cannot read properties of null (reading 'dht')" when a session was
// replaced while a peer was connecting. The version is pinned, so guard the
// handshake here instead of forking the dependency.
const PATCHED = Symbol.for('torplayer.peer.handshakeGuard')

if (!Peer.prototype[PATCHED]) {
  Peer.prototype[PATCHED] = true
  const originalHandshake = Peer.prototype.handshake

  Peer.prototype.handshake = function handshakeGuarded () {
    // The torrent is already being destroyed. Do not send a handshake: the
    // connection will be cleaned up by the handshake timeout / destroy path.
    if (!this.swarm || !this.swarm.client) return
    return originalHandshake.call(this)
  }
}
