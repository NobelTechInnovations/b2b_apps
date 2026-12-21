import http from 'node:http';
import net from 'node:net';

/**
 * Whether the host has taken over `listen()`, as Hostinger's managed Node.js
 * hosting (LiteSpeed's lsnode) does. There, the first `listen()` becomes the
 * site's one public socket, and an app that has not called it within three
 * seconds is treated as failed. Dependency-free, so the API's entry script can
 * ask before it loads anything else.
 */
export function listenIsHijacked() {
  return Object.hasOwn(http.Server.prototype, 'listen') || !/listenInCluster/.test(net.Server.prototype.listen.toString());
}
