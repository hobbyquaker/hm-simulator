'use strict';

const {EventEmitter} = require('node:events');
const net = require('node:net');
const {Duplex, PassThrough} = require('node:stream');

const binrpc = require('binrpc');
const binrpcProtocol = require('binrpc/lib/protocol.js');
const xmlrpc = require('homematic-xmlrpc');

const {encodeResponse, encodeFault} = require('./binrpc-codec.js');

/**
 * binrpc server.
 *
 * The dispatch is taken over from binrpc's own event based handling so that faults can be answered
 * with message type 0xff. binrpc decodes the request for us, we encode the response.
 *
 * @param {object} options
 * @param {string} options.host
 * @param {number} options.port
 * @param {function} options.dispatch (method, params, callback) - callback(fault, result)
 * @param {function} [options.onListening]
 * @returns {object} the binrpc Server instance
 */
function createBinrpcServer({host, port, dispatch, onListening, onError}) {
    const server = binrpc.createServer({host, port}, () => {
        if (typeof onListening === 'function') {
            onListening(server);
        }
    });

    server.handleCall = (request, socket) => {
        const method = request && request.method;
        const params = (request && request.params) || [];
        if (typeof method !== 'string' || method === '') {
            socket.write(encodeResponse(''));
            return;
        }

        dispatch(
            method,
            params,
            (fault, result) => {
                if (!socket.destroyed) {
                    socket.write(fault ? encodeFault(fault) : encodeResponse(result));
                }
            },
            {socket},
        );
    };

    server.on('error', (error) => {
        if (typeof onError === 'function') {
            onError(error);
        }
    });

    return server;
}

// events of the xmlrpc server that are not RPC method names
const INTERNAL_EVENTS = new Set(['NotFound', 'error', 'listening', 'newListener', 'removeListener']);

function unauthorized(response, realm) {
    response.writeHead(401, {
        'WWW-Authenticate': `Basic realm="${realm}"`,
        'Content-Type': 'text/plain',
        Connection: 'close',
    });
    response.end('Unauthorized');
}

/**
 * A string written as the interface processes write every string in an XML-RPC answer: a bare
 * `<value>…</value>` without the `<string>` element (measured on rfd, hs485d and hmipserver of
 * firmware 3.89.11, in results, structs, arrays and fault strings alike). The XML-RPC spec reads an
 * untyped value as a string, so a client decodes it the same; one that matches the bytes (a
 * discovery that looks for `<value>1.2.3</value>`) sees what a CCU sends.
 */
class UntypedString extends xmlrpc.CustomType {
    serialize(xml) {
        return xml.txt(this.raw);
    }
}

/**
 * The strings in an answer, at any depth, as UntypedString; numbers, booleans, Buffers, Dates and
 * the serializer's own objects (explicitDouble, CustomType) stay as they are.
 * @param {*} value
 * @returns {*}
 */
function untypedStrings(value) {
    if (typeof value === 'string') {
        return new UntypedString(value);
    }
    if (Array.isArray(value)) {
        return value.map(untypedStrings);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const proto = Object.getPrototypeOf(value);
    if ((proto !== Object.prototype && proto !== null) || value.explicitDouble !== undefined) {
        return value;
    }
    const out = {};
    for (const [key, member] of Object.entries(value)) {
        out[key] = untypedStrings(member);
    }
    return out;
}

const LATIN1 = /^(iso-?8859-1|latin-?1|l1|us-ascii|windows-1252|cp1252)$/i;

/**
 * The XML-RPC answer as an interface process writes it (measured on openccu-lite 2.3.0, firmware
 * 3.89.14, and 3.89.11). Both kinds answer in ISO-8859-1, declared in the prolog, and write an
 * integer as `<i4>`:
 *
 * - `'hmipserver'` (hmipserver, VirtualDevices): `<?xml version='1.0' encoding='ISO-8859-1'?>` and
 *   the answer on one line; the only header is the length (no Content-Type).
 * - `'xmlrpcpp'` (rfd, hs485d - XmlRpc++ 0.13): `<?xml version="1.0" encoding="iso-8859-1"?>`, a
 *   newline, the value on a line of its own after a tab; headers `Server: XMLRPC++ 0.13` and
 *   `Content-Type: text/xml; charset=iso-8859-1`.
 * - `'plain'`: what homematic-xmlrpc writes (UTF-8, `<int>`, no encoding declared) - the
 *   simulator's answer until 1.6.0.
 *
 * A character beyond ISO-8859-1 goes out as a character reference.
 * @param {string} xml homematic-xmlrpc's answer
 * @param {string} style
 * @returns {{body: Buffer, headers: object}}
 */
function wireAnswer(xml, style) {
    if (style !== 'hmipserver' && style !== 'xmlrpcpp') {
        return {body: Buffer.from(xml, 'utf8'), headers: {'Content-Type': 'text/xml'}};
    }
    let text = xml.replace(/^<\?xml[^>]*\?>\s*/, '').replace(/<(\/?)int>/g, '<$1i4>');
    if (style === 'hmipserver') {
        text = `<?xml version='1.0' encoding='ISO-8859-1'?>${text}`;
    } else {
        const answer = /^<methodResponse><params><param>([\s\S]*)<\/param><\/params><\/methodResponse>$/.exec(text);
        const fault = /^<methodResponse><fault>([\s\S]*)<\/fault><\/methodResponse>$/.exec(text);
        if (answer) {
            text = `<methodResponse><params><param>\n\t${answer[1]}\n</param></params></methodResponse>\n`;
        } else if (fault) {
            text = `<methodResponse><fault>\n\t${fault[1]}\n</fault></methodResponse>\n`;
        }
        text = `<?xml version="1.0" encoding="iso-8859-1"?>\n${text}`;
    }
    const body = Buffer.from(
        text.replace(/[\u0100-\u{10ffff}]/gu, (char) => `&#${char.codePointAt(0)};`),
        'latin1',
    );
    const headers =
        style === 'xmlrpcpp' ? {Server: 'XMLRPC++ 0.13', 'Content-Type': 'text/xml; charset=iso-8859-1'} : {};
    return {body, headers};
}

/**
 * Has the response written in the interface's wire format: homematic-xmlrpc's writeHead is taken
 * over and its end() rewritten, see wireAnswer(); `state.empty` answers an empty body instead.
 * @param {object} response
 * @param {object} wire {style, unknownMethod}
 * @param {object} state per request: {empty}
 */
function wireResponse(response, wire, state) {
    if (!wire || !wire.style || wire.style === 'plain') {
        if (!(wire && wire.unknownMethod === 'empty')) {
            return;
        }
    }
    if (wire.style === 'hmipserver') {
        response.sendDate = false;
    }
    const end = response.end.bind(response);
    const writeHead = response.writeHead;
    response.writeHead = function () {
        return this;
    };
    response.end = function (xml, ...rest) {
        // end() writes the head itself
        response.writeHead = writeHead;
        if (typeof xml !== 'string') {
            return end(xml, ...rest);
        }
        if (state.empty) {
            // hmipserver answers a method it does not have with an empty 200
            response.setHeader('Content-Length', 0);
            response.statusCode = 200;
            return end();
        }
        const {body, headers} = wireAnswer(xml, wire.style);
        for (const [name, value] of Object.entries(headers)) {
            response.setHeader(name, value);
        }
        response.setHeader('Content-Length', body.length);
        response.statusCode = 200;
        return end(body);
    };
}

/**
 * An XML-RPC request body as UTF-8: converted from ISO-8859-1 when the Content-Type header or the
 * XML declaration says so, as it is.
 * @param {Buffer} body
 * @param {string} [contentType]
 * @returns {Buffer}
 */
function toUtf8(body, contentType) {
    const header = /charset=["']?([\w-]+)/i.exec(contentType || '');
    const prolog = /^\s*<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(body.subarray(0, 200).toString('latin1'));
    const charset = (prolog && prolog[1]) || (header && header[1]);
    return charset && LATIN1.test(charset) ? Buffer.from(body.toString('latin1'), 'utf8') : body;
}

/**
 * xmlrpc server, optionally with TLS and/or HTTP basic auth.
 *
 * homematic-xmlrpc dispatches per method name and answers method names without a listener with an
 * empty string. To be able to answer unknown methods with a fault - and to avoid having to register
 * a listener per method - `listenerCount` and `emit` are wrapped so that every method call reaches
 * the simulator's dispatch.
 *
 * @param {object} options
 * @param {string} options.host
 * @param {number} options.port
 * @param {function} options.dispatch (method, params, callback) - callback(fault, result)
 * @param {object} [options.tls] {key, cert} - enables https
 * @param {object} [options.auth] {username, password, realm}
 * @param {string} [options.path] if set, other paths are answered with 404
 * @param {function} [options.onListening]
 * @returns {object} the homematic-xmlrpc Server instance
 */
function createXmlrpcServer({host, port, dispatch, tls, auth, path, onListening, onError, listen = true, wire}) {
    const serverOptions = tls ? {host, port, ...tls} : {host, port};
    const listening = () => {
        if (typeof onListening === 'function') {
            onListening(server);
        }
    };
    const server = tls
        ? xmlrpc.createSecureServer(serverOptions, listening)
        : xmlrpc.createServer(serverOptions, listening);

    if (!listen) {
        // the connections come from createDualServer, see there; homematic-xmlrpc listens on the
        // next tick, so this is in time
        server.httpServer.listen = function () {
            return this;
        };
    }

    server.listenerCount = function (eventName) {
        return INTERNAL_EVENTS.has(eventName) ? EventEmitter.prototype.listenerCount.call(this, eventName) : 1;
    };

    // homematic-xmlrpc reads every request as UTF-8, but the interface processes speak ISO-8859-1
    // and so do clients that talk to them (openccu-lite's lite-rpc proxy sends it declared in the
    // prolog): the body is read here and handed on as UTF-8. It also emits the method call
    // synchronously from the body's 'end'; a listener registered before its own runs first and
    // tells the dispatch which connection the call came on.
    let current = null;
    const httpServer = server.httpServer;
    const [handleRequest] = httpServer.listeners('request');
    httpServer.removeAllListeners('request');
    httpServer.on('request', (request, response) => {
        const chunks = [];
        const state = {socket: request.socket, empty: false};
        wireResponse(response, wire, state);
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
            const body = new PassThrough();
            Object.assign(body, {
                headers: request.headers,
                url: request.url,
                method: request.method,
                socket: request.socket,
            });
            body.once('end', () => {
                current = state;
            });
            handleRequest(body, response);
            body.end(toUtf8(Buffer.concat(chunks), request.headers['content-type']));
        });
    });

    const originalEmit = server.emit;
    server.emit = function (eventName, ...args) {
        if (!INTERNAL_EVENTS.has(eventName) && args.length === 3 && typeof args[2] === 'function') {
            const [, params, callback] = args;
            const context = current || {};
            current = null;
            dispatch(
                eventName,
                params || [],
                (fault, result) => {
                    if (fault) {
                        if (
                            wire &&
                            wire.unknownMethod === 'empty' &&
                            fault.key === 'unknownMethod' &&
                            fault.answer !== 'fault'
                        ) {
                            context.empty = true;
                        }
                        callback({faultCode: fault.faultCode, faultString: untypedStrings(fault.faultString)});
                    } else {
                        callback(null, untypedStrings(result === undefined ? '' : result));
                    }
                },
                context,
            );
            return true;
        }

        return originalEmit.call(this, eventName, ...args);
    };

    server.on('NotFound', () => {});
    server.on('error', (error) => {
        if (typeof onError === 'function') {
            onError(error);
        }
    });

    if (auth || path) {
        const [handleMethodCall] = httpServer.listeners('request');
        httpServer.removeAllListeners('request');
        const expected = auth
            ? 'Basic ' + Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64')
            : null;
        httpServer.on('request', (request, response) => {
            if (path) {
                const requestPath = (request.url || '/').split('?')[0].replace(/\/+$/, '');
                if (requestPath !== path.replace(/\/+$/, '') && requestPath !== '') {
                    response.writeHead(404, {'Content-Type': 'text/plain'});
                    response.end('Not Found');
                    return;
                }
            }

            if (expected && request.headers.authorization !== expected) {
                unauthorized(response, auth.realm || 'hm-simulator');
                return;
            }

            handleMethodCall(request, response);
        });
    }

    return server;
}

/**
 * Reads BIN-RPC requests from one connection and answers them, as binrpc's server does, but with
 * the simulator's own encoder so that a fault goes out as message type 0xff.
 *
 * @param {net.Socket} socket
 * @param {function} dispatch (method, params, callback) - callback(fault, result)
 * @param {Buffer} [first] bytes already read from the socket
 */
function serveBinrpc(socket, dispatch, first) {
    let receiver = Buffer.alloc(0);

    const receive = (data) => {
        receiver = Buffer.concat([receiver, data]);
        while (receiver.length >= 8) {
            const length = receiver.readUInt32BE(4);
            if (receiver.length < length + 8) {
                return;
            }
            const message = receiver.subarray(0, length + 8);
            receiver = receiver.subarray(length + 8);

            let request;
            try {
                request = binrpcProtocol.decodeRequest(message);
            } catch {
                request = undefined;
            }
            const method = request && request.method;
            if (typeof method !== 'string' || method === '') {
                socket.write(encodeResponse(''));
                continue;
            }
            dispatch(
                method,
                request.params || [],
                (fault, result) => {
                    if (!socket.destroyed) {
                        socket.write(fault ? encodeFault(fault) : encodeResponse(result));
                    }
                },
                {socket},
            );
        }
    };

    socket.on('data', receive);
    if (first) {
        receive(first);
    }
}

/**
 * A duplex stream over a socket that first yields `head`, the bytes already read from it.
 * @param {net.Socket} socket
 * @param {Buffer} head
 * @returns {Duplex}
 */
function replay(socket, head) {
    const stream = new Duplex({
        read() {
            socket.resume();
        },
        write(chunk, encoding, callback) {
            socket.write(chunk, encoding, callback);
        },
        final(callback) {
            socket.end();
            callback();
        },
        destroy(error, callback) {
            socket.destroy();
            callback(error);
        },
    });
    stream.push(head);
    socket.on('data', (data) => {
        if (!stream.push(data)) {
            socket.pause();
        }
    });
    socket.on('end', () => stream.push(null));
    socket.on('close', () => stream.destroy());
    return stream;
}

/** First bytes of a BIN-RPC message, and of a TLS handshake record. */
const BIN = Buffer.from('Bin', 'ascii');
const TLS_HANDSHAKE = 0x16;

/**
 * rfd's and hs485d's port: BIN-RPC and XML-RPC on the same port, as on a CCU.
 *
 * A connection whose first bytes are `Bin` is BIN-RPC; anything else is handed to an HTTP server
 * running the XML-RPC dispatch - with `tls` an HTTPS server, and a connection that does not start
 * with a TLS handshake is closed. BIN-RPC stays plain, and basic auth applies to the XML-RPC half
 * only: BIN-RPC has no such thing.
 *
 * @param {object} options as createXmlrpcServer, plus
 * @param {string[]} [options.protocols=['binrpc', 'xmlrpc']] what this port answers
 * @returns {{server: net.Server, close: function(): Promise<void>, on: function}} an emitter with
 *          `server` (the net server) and `close()`, like the other two server kinds
 */
function createDualServer({host, port, dispatch, tls, auth, onListening, onError, protocols, wire}) {
    const accepts = new Set(protocols || ['binrpc', 'xmlrpc']);
    const emitter = new EventEmitter();
    const connections = new Set();

    const xmlrpcServer = (secure) =>
        createXmlrpcServer({host, port: 0, dispatch, tls: secure ? tls : null, auth, listen: false, wire});
    // with tls the XML-RPC half is HTTPS only, as the simulator's xmlrpc servers are
    const http = accepts.has('xmlrpc') && !tls ? xmlrpcServer(false) : null;
    const https = accepts.has('xmlrpc') && tls ? xmlrpcServer(true) : null;

    const server = net.createServer((socket) => {
        connections.add(socket);
        socket.on('close', () => connections.delete(socket));
        socket.on('error', () => {});

        let head = Buffer.alloc(0);
        const sniff = (data) => {
            head = Buffer.concat([head, data]);
            if (head.length < BIN.length && BIN.subarray(0, head.length).equals(head)) {
                // could still be "Bin": wait for more
                return;
            }
            socket.removeListener('data', sniff);

            if (head.subarray(0, BIN.length).equals(BIN)) {
                if (accepts.has('binrpc')) {
                    serveBinrpc(socket, dispatch, head);
                } else {
                    socket.destroy();
                }
                return;
            }

            if (head[0] === TLS_HANDSHAKE && https) {
                // a TLS socket reads from the connection's handle, past anything unshifted: it
                // gets a stream that starts with the bytes already read
                https.httpServer.emit('connection', replay(socket, head));
                return;
            }
            if (!http) {
                socket.destroy();
                return;
            }
            socket.pause();
            socket.unshift(head);
            http.httpServer.emit('connection', socket);
            socket.resume();
        };
        socket.on('data', sniff);
    });

    server.on('error', (error) => {
        if (emitter.listenerCount('error') > 0) {
            emitter.emit('error', error);
        }
        if (typeof onError === 'function') {
            onError(error);
        }
    });

    server.listen(port, host, () => {
        emitter.emit('listening');
        if (typeof onListening === 'function') {
            onListening(emitter);
        }
    });

    emitter.server = server;
    emitter.close = () =>
        new Promise((resolve) => {
            server.close(() => resolve());
            for (const socket of connections) {
                socket.destroy();
            }
        });
    return emitter;
}

module.exports = {createBinrpcServer, createXmlrpcServer, createDualServer, untypedStrings, wireAnswer};
