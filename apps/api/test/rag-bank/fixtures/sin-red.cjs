const networkDisabled = () => {
  throw new Error('El humo SYN-03 prohíbe conexiones de red');
};
const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns');
globalThis.fetch = networkDisabled;
net.Socket.prototype.connect = networkDisabled;
tls.connect = networkDisabled;
require('node:http').request = networkDisabled;
require('node:https').request = networkDisabled;
require('node:dgram').createSocket = networkDisabled;
dns.lookup = networkDisabled;
dns.resolve = networkDisabled;
dns.promises.lookup = networkDisabled;
dns.promises.resolve = networkDisabled;
