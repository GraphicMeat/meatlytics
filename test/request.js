'use strict';
const { Test } = require('supertest');

// Supertest always dials 127.0.0.1. On macOS an unrelated IPv4 listener
// can own the same port as the IPv6 server that Supertest just started.
class LoopbackTest extends Test {
  serverAddress(server, path) {
    const url = super.serverAddress(server, path);
    const { family } = server.address();
    return family === 'IPv6' || family === 6 ? url.replace('://127.0.0.1:', '://[::1]:') : url;
  }
}

module.exports = server => ({
  get: path => new LoopbackTest(server, 'get', path),
  post: path => new LoopbackTest(server, 'post', path),
});
