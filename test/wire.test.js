'use strict';

const {describe, it, before, after} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const lab = require('../data/fixtures/lab-2026-09.json');
const {startSim, xmlrpcCall, binrpcCall} = require('./helpers.js');

const copy = (value) => JSON.parse(JSON.stringify(value));

/** POSTs one XML-RPC call; answers status, headers and the body's bytes as latin1 text. */
function post(port, method, params = '', path = '/') {
    const body = `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${params}</params></methodCall>`;
    return new Promise((resolve, reject) => {
        const request = http.request(
            {host: '127.0.0.1', port, path, method: 'POST', headers: {'Content-Type': 'text/xml'}},
            (response) => {
                const chunks = [];
                response.on('data', (chunk) => chunks.push(chunk));
                response.on('end', () =>
                    resolve({
                        status: response.statusCode,
                        headers: response.headers,
                        bytes: Buffer.concat(chunks),
                        text: Buffer.concat(chunks).toString('latin1'),
                    }),
                );
            },
        );
        request.on('error', reject);
        request.end(body);
    });
}
const param = (value) => `<param><value>${value}</value></param>`;

// the answers as measured byte for byte on openccu-lite 2.3.0 (firmware 3.89.14)
const HMIP = (value) =>
    `<?xml version='1.0' encoding='ISO-8859-1'?><methodResponse><params><param><value>${value}</value></param></params></methodResponse>`;
const XMLRPCPP = (value) =>
    `<?xml version="1.0" encoding="iso-8859-1"?>\n<methodResponse><params><param>\n\t<value>${value}</value>\n</param></params></methodResponse>\n`;
const XMLRPCPP_FAULT = (code, text) =>
    '<?xml version="1.0" encoding="iso-8859-1"?>\n<methodResponse><fault>\n\t<value><struct>' +
    `<member><name>faultCode</name><value><i4>${code}</i4></value></member>` +
    `<member><name>faultString</name><value>${text}</value></member>` +
    '</struct></value>\n</fault></methodResponse>\n';

describe('XML-RPC on the wire, as the interface processes answer', () => {
    let sim;
    let ports;

    before(async () => {
        ({sim, ports} = await startSim({
            devices: copy(lab.devices),
            paramsetDescriptions: lab.paramsetDescriptions,
            links: copy(lab.links),
            config: {wiredListenPort: 0, virtualListenPort: 0},
        }));
    });
    after(() => sim.close());

    it('hmipserver: its prolog, one line, <i4>, no header but the length', async () => {
        const version = await post(ports.hmip, 'getVersion');
        assert.equal(version.text, HMIP('3.89.11.20260919'));
        assert.equal(version.headers['content-type'], undefined);
        assert.equal(version.headers.date, undefined);
        assert.equal(Number(version.headers['content-length']), version.bytes.length);
        assert.equal((await post(ports.hmip, 'getInstallMode')).text, HMIP('<i4>0</i4>'));
    });

    it('hmipserver and VirtualDevices answer a method they do not have with an empty 200', async () => {
        for (const [port, path] of [
            [ports.hmip, '/'],
            [ports.virtual, '/groups'],
        ]) {
            for (const method of ['nosuchMethod', 'getLGWStatus']) {
                const answer = await post(port, method, '', path);
                assert.equal(answer.status, 200);
                assert.equal(answer.headers['content-length'], '0');
                assert.equal(answer.bytes.length, 0, `${path} ${method}`);
            }
        }
    });

    it('VirtualDevices answers getVersion with UNDEFINED', async () => {
        assert.equal((await post(ports.virtual, 'getVersion', '', '/groups')).text, HMIP('UNDEFINED'));
    });

    it("rfd: XmlRpc++'s layout and headers; an unknown method named in the fault", async () => {
        const version = await post(ports.rfd, 'getVersion');
        assert.equal(version.text, XMLRPCPP('2.6.0'));
        assert.equal(version.headers.server, 'XMLRPC++ 0.13');
        assert.equal(version.headers['content-type'], 'text/xml; charset=iso-8859-1');
        assert.equal((await post(ports.rfd, 'getInstallMode')).text, XMLRPCPP('<i4>0</i4>'));
        assert.equal(
            (await post(ports.rfd, 'nosuchMethod')).text,
            XMLRPCPP_FAULT(-1, 'nosuchMethod: unknown method name'),
        );
    });

    it('hs485d has no getVersion', async () => {
        assert.equal(
            (await post(ports.wired, 'getVersion')).text,
            XMLRPCPP_FAULT(-1, 'getVersion: unknown method name'),
        );
        // the same over BIN-RPC
        const wired = binrpcCall(ports.wired);
        try {
            assert.deepEqual(await wired('getVersion', []), {
                faultCode: -1,
                faultString: 'getVersion: unknown method name',
            });
        } finally {
            wired.close();
        }
    });

    it('sends ISO-8859-1, a character beyond it as a reference', async () => {
        const [link] = lab.links.rfd;
        await xmlrpcCall(ports.rfd)('setLinkInfo', [link.SENDER, link.RECEIVER, 'Küche', 'Preis 5 €']);
        const answer = await post(ports.rfd, 'getLinkInfo', param(link.SENDER) + param(link.RECEIVER));
        assert.ok(answer.bytes.includes(Buffer.from('<value>Küche</value>', 'latin1')));
        assert.match(answer.text, /<value>Preis 5 &#8364;<\/value>/);
        // a client that reads ISO-8859-1 gets the strings back
        const info = await xmlrpcCall(ports.rfd)('getLinkInfo', [link.SENDER, link.RECEIVER]);
        assert.deepEqual([info.NAME, info.DESCRIPTION], ['Küche', 'Preis 5 €']);
    });

    it('an injected fault stays a fault on hmipserver', async () => {
        sim.injectFault({iface: 'hmip', method: 'getVersion', fault: 'unknownMethod'});
        const answer = await post(ports.hmip, 'getVersion');
        assert.match(answer.text, /<fault><value><struct><member><name>faultCode<\/name><value><i4>-1<\/i4>/);
    });
});

describe("xmlrpcStyle 'plain' and unknownMethodAnswer 'fault': the answers until 1.6.0", () => {
    let sim;
    let ports;

    before(async () => {
        ({sim, ports} = await startSim({
            interfaces: {
                hmip: {xmlrpcStyle: 'plain', unknownMethodAnswer: 'fault'},
                rfd: {xmlrpcStyle: 'plain'},
            },
        }));
    });
    after(() => sim.close());

    it('answers as homematic-xmlrpc writes it', async () => {
        const version = await post(ports.hmip, 'getVersion');
        assert.equal(
            version.text,
            '<?xml version="1.0"?><methodResponse><params><param><value>3.89.11.20260919</value></param></params></methodResponse>',
        );
        assert.equal(version.headers['content-type'], 'text/xml');
        assert.match((await post(ports.rfd, 'getInstallMode')).text, /<value><int>0<\/int><\/value>/);
        await assert.rejects(xmlrpcCall(ports.hmip, {responseEncoding: 'utf8'})('nosuchMethod', []), (error) => {
            assert.equal(error.faultCode, -1);
            return true;
        });
    });
});
