"use strict";

const {createHmac} = require("node:crypto");
const tls = require("node:tls");

const identity = "ai-tab-recorder";
// This cipher authenticates both peers with the control key and sends no certificates.
const tlsOptions = {minVersion: "TLSv1.2", maxVersion: "TLSv1.2", ciphers: "PSK-AES128-GCM-SHA256"};

function pipeAddress(key) {
  const id = createHmac("sha256", Buffer.from(key, "hex")).update("ai-tab-recorder/control-pipe/v1").digest("hex");
  return "\\\\.\\pipe\\ai-tab-recorder-" + id;
}

function createControlServer(key, onConnection) {
  const secret = Buffer.from(key, "hex");
  return tls.createServer({...tlsOptions, handshakeTimeout: 5000,
    pskCallback: (_socket, peer) => peer === identity ? secret : null
  }, onConnection);
}

function connectControl(key, signal) {
  const secret = Buffer.from(key, "hex");
  return tls.connect({...tlsOptions, path: pipeAddress(key), signal,
    // OpenSSL verifies possession of the PSK during the handshake. There is no X.509 peer.
    rejectUnauthorized: false, pskCallback: () => ({identity, psk: secret})
  });
}

module.exports = {pipeAddress, createControlServer, connectControl};
