import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn42-test-r42-'));
process.env.PORTAL_DATA_DIR = testDataDir;

import { SessionService } from '../../server/services/sessionService.js';
import { PortLedgerService } from '../../server/services/portLedgerService.js';
import { SessionTelemetryManager } from '../../server/services/sessionTelemetryManager.js';
import { ScannerService } from '../../server/services/scannerService.js';

describe('Round 42: WireGuard -> Direct L2 (Pure BGP) Downgrade Reconciliation', () => {
  const nodeId = 'JP-7';
  const sessionsFile = path.join(testDataDir, 'peering_sessions.json');
  const ledgerFile = path.join(testDataDir, 'port_ledger.json');
  const telemetryFile = path.join(testDataDir, 'session_telemetry.json');

  const otherActiveWgPeer = {
    interface: 'other_jp',
    publicKey: 'OtherActiveKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    endpoint: 'other.dn42:23143',
    allowedIps: '172.20.99.1/32, fe80::9999/64',
    listenPort: 29999,
    latestHandshake: Math.floor(Date.now() / 1000) - 30,
    rxBytes: 1024,
    txBytes: 2048
  };

  beforeEach(() => {
    fs.writeFileSync(sessionsFile, '[]', 'utf8');
    fs.writeFileSync(ledgerFile, '{}', 'utf8');
    fs.writeFileSync(telemetryFile, JSON.stringify({ version: 1, sessions: {} }), 'utf8');
    SessionTelemetryManager._loadedPath = null;
    SessionTelemetryManager._telemetryMap = new Map();
    SessionService.resetWgMissingStrikes();
  });

  after(() => {
    try {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Discovered WG session migrated to L2 Ethernet downgrades after 2 consecutive snapshots and releases port', async () => {
    const sironekoKey = 'SironekoWgKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const nowSec = Math.floor(Date.now() / 1000);

    // Step 1: Initial discovery as an active WireGuard + BGP session
    await ScannerService.handleProbeReport({
      nodeId,
      ports: [
        { port: 21573, name: 'sironeko_jp', source: 'wg' },
        { port: 29999, name: 'other_jp', source: 'wg' }
      ],
      peers: [
        {
          interface: 'sironeko_jp',
          publicKey: sironekoKey,
          endpoint: 'sironeko.dn42:23143',
          allowedIps: '172.20.157.3/32, fe80::1573/64',
          listenPort: 21573,
          latestHandshake: nowSec - 20,
          rxBytes: 30_618_419,
          txBytes: 30_932_992
        },
        otherActiveWgPeer
      ],
      bgpSessions: [
        {
          name: 'sironeko_jp',
          neighborAddress: 'fe80::1573%sironeko_jp',
          asn: 4242421573,
          cleanAsn: 4242421573,
          bgpState: 'Established',
          info: 'Established'
        }
      ]
    });

    let sessions = await SessionService.getSessions();
    let s = sessions.find(x => x.id === 'peer_sironeko_jp7');
    assert.ok(s, 'peer_sironeko_jp7 must be discovered');
    assert.equal(s.peering.publicKey, sironekoKey);
    assert.equal(s.assigned.hostPort, 21573);
    assert.equal(s.runtime.rxBytes, 30_618_419);
    assert.equal(await PortLedgerService.isPortOccupied(nodeId, 21573), true);

    // Step 2: Admin removes WG tunnel and switches BIRD sironeko_jp to L2 Ethernet direct link
    const l2Report = {
      nodeId,
      ports: [{ port: 29999, name: 'other_jp', source: 'wg' }],
      peers: [otherActiveWgPeer],
      bgpSessions: [
        {
          name: 'sironeko_jp',
          neighborAddress: 'fe80::1573%eth1',
          asn: 4242421573,
          cleanAsn: 4242421573,
          bgpState: 'Established',
          info: 'Established'
        }
      ]
    };

    // Snapshot #1: debounce protects against 1-tick wg-quick restart races
    await ScannerService.handleProbeReport(l2Report);
    sessions = await SessionService.getSessions();
    s = sessions.find(x => x.id === 'peer_sironeko_jp7');
    assert.equal(s.peering.publicKey, sironekoKey, 'Tick 1 must hold WG state (debounce)');

    // Snapshot #2: consecutive confirmation triggers in-place WG -> Direct L2 downgrade
    await ScannerService.handleProbeReport(l2Report);
    sessions = await SessionService.getSessions();
    s = sessions.find(x => x.id === 'peer_sironeko_jp7');
    assert.ok(s, 'Session must remain in place without duplicate');
    assert.equal(s.peering.publicKey, '', 'publicKey must be cleared for Direct L2');
    assert.equal(s.peering.endpoint, '', 'endpoint must be cleared');
    assert.equal(s.peering.listenPort, 0, 'listenPort must be 0');
    assert.equal(s.peering.clientPort, null, 'clientPort must be null');
    assert.equal(s.peering.mtu, 1500, 'MTU must converge to 1500');
    assert.equal(s.assigned.hostPort, 0, 'hostPort must be 0');
    assert.equal(s.status, 'active');
    assert.equal(s.runtime.bgpState, 'Established');
    assert.equal(s.runtime.stageText, 'BGP Established');
    assert.equal(s.runtime.latestHandshake, 0);
    assert.equal(s.runtime.rxBytes, 0);
    assert.equal(s.runtime.txBytes, 0);
    assert.equal(s.runtime.rx24h, 0);
    assert.equal(s.runtime.tx24h, 0);
    assert.deepEqual(s.runtime.trafficSeries, []);
    assert.equal(
      await PortLedgerService.isPortOccupied(nodeId, 21573),
      false,
      'Old WG port 21573 must be released from port_ledger.json'
    );
  });

  it('2. Portal-created WG session downgrades cleanly, evicts locked ledger port, and supports bidirectional re-upgrade', async () => {
    const portalKey = 'PortalWgKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const nowSec = Math.floor(Date.now() / 1000);

    // Seed a portal-originated session that was previously configured and observed via WG
    const seededPortalSession = {
      id: 'peer_sironeko_jp7',
      source: 'portal',
      asn: 4242421573,
      asName: 'AS4242421573',
      mnt: 'sironeko',
      nodeId,
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      peering: {
        interface: 'sironeko_jp',
        publicKey: portalKey,
        endpoint: 'sironeko.dn42:23143',
        linkLocal: 'fe80::1573',
        listenPort: 21573,
        clientPort: 23143,
        mtu: 1420
      },
      assigned: {
        interface: 'sironeko_jp',
        hostPort: 21573,
        clientPort: 23143,
        serverWireguardSnippet: '[Interface]\nListenPort = 21573'
      }
    };
    fs.writeFileSync(sessionsFile, JSON.stringify([seededPortalSession]), 'utf8');
    await PortLedgerService.allocateAndLockPort({
      nodeId,
      asn: 4242421573,
      requestedPort: 21573,
      sessionId: 'peer_sironeko_jp7'
    });
    assert.equal(await PortLedgerService.isPortOccupied(nodeId, 21573), true);

    // Two consecutive snapshots with WG gone and BIRD BGP Established
    const l2Report = {
      nodeId,
      ports: [{ port: 29999, name: 'other_jp', source: 'wg' }],
      peers: [otherActiveWgPeer],
      bgpSessions: [
        {
          name: 'sironeko_jp',
          neighborAddress: 'fe80::1573%eth1',
          asn: 4242421573,
          cleanAsn: 4242421573,
          bgpState: 'Established'
        }
      ]
    };
    await ScannerService.handleProbeReport(l2Report);
    await ScannerService.handleProbeReport(l2Report);

    let sessions = await SessionService.getSessions();
    let s = sessions.find(x => x.id === 'peer_sironeko_jp7');
    assert.equal(s.peering.publicKey, '');
    assert.equal(s.assigned.hostPort, 0);
    assert.equal(s.assigned.serverWireguardSnippet, undefined);
    assert.equal(
      await PortLedgerService.isPortOccupied(nodeId, 21573),
      false,
      'Portal peering_session port lock 21573 must be evicted on Direct L2 downgrade'
    );

    // Reversible: later switching back to WireGuard upgrades the same session in place (no duplicate _1)
    const newWgKey = 'RestoredWgKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    await ScannerService.handleProbeReport({
      nodeId,
      ports: [
        { port: 21573, name: 'sironeko_jp', source: 'wg' },
        { port: 29999, name: 'other_jp', source: 'wg' }
      ],
      peers: [
        {
          interface: 'sironeko_jp',
          publicKey: newWgKey,
          endpoint: 'sironeko.dn42:23143',
          allowedIps: 'fe80::1573/64',
          listenPort: 21573,
          latestHandshake: nowSec - 5,
          rxBytes: 5000,
          txBytes: 6000
        },
        otherActiveWgPeer
      ],
      bgpSessions: [
        {
          name: 'sironeko_jp',
          neighborAddress: 'fe80::1573%sironeko_jp',
          asn: 4242421573,
          cleanAsn: 4242421573,
          bgpState: 'Established'
        }
      ]
    });

    sessions = await SessionService.getSessions();
    const sironekoSessions = sessions.filter(x => x.asn === 4242421573);
    assert.equal(sironekoSessions.length, 1, 'Re-upgrade must not create duplicate session');
    assert.equal(sironekoSessions[0].id, 'peer_sironeko_jp7');
    assert.equal(sironekoSessions[0].peering.publicKey, newWgKey);
    assert.equal(sironekoSessions[0].assigned.hostPort, 21573);
  });

  it('3. Guardrail 1: empty WG snapshot without wgChecked never downgrades; wgChecked=true allows 0-WG-peer node downgrade', async () => {
    const key = 'GuardOneWgKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    fs.writeFileSync(sessionsFile, JSON.stringify([{
      id: 'peer_sironeko_jp7',
      source: 'discovered',
      asn: 4242421573,
      nodeId,
      status: 'active',
      peering: { interface: 'sironeko_jp', publicKey: key, listenPort: 21573, mtu: 1420 },
      assigned: { interface: 'sironeko_jp', hostPort: 21573 }
    }]), 'utf8');

    // wg failed -> peers=[], ports=[], wgChecked=false (3 times)
    for (let i = 0; i < 3; i++) {
      await SessionService.updateRuntimePeers(nodeId, {
        ports: [],
        peers: [],
        wgChecked: false,
        bgpSessions: [{ name: 'sironeko_jp', neighborAddress: 'fe80::1573', asn: 4242421573, bgpState: 'Established' }]
      });
    }
    let sessions = await SessionService.getSessions();
    assert.equal(sessions[0].peering.publicKey, key, 'Failed/empty WG probe must NEVER trigger downgrade');

    // Now probe explicitly confirms wg ran cleanly with 0 interfaces (wgChecked: true) for 2 consecutive snapshots
    for (let i = 0; i < 2; i++) {
      await SessionService.updateRuntimePeers(nodeId, {
        ports: [],
        peers: [],
        wgChecked: true,
        bgpSessions: [{ name: 'sironeko_jp', neighborAddress: 'fe80::1573', asn: 4242421573, bgpState: 'Established' }]
      });
    }
    sessions = await SessionService.getSessions();
    assert.equal(sessions[0].peering.publicKey, '', 'wgChecked=true allows clean downgrade on 0-WG-peer nodes');
  });

  it('4. Guardrail 2: WG public key rotation on same interface does NOT downgrade to Direct L2', async () => {
    const oldKey = 'OldRotatedKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const newKey = 'NewRotatedKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    fs.writeFileSync(sessionsFile, JSON.stringify([{
      id: 'peer_sironeko_jp7',
      source: 'portal',
      asn: 4242421573,
      nodeId,
      status: 'active',
      peering: { interface: 'sironeko_jp', publicKey: oldKey, listenPort: 21573, mtu: 1420 },
      assigned: { interface: 'sironeko_jp', hostPort: 21573 }
    }]), 'utf8');

    // Host still has WG interface sironeko_jp, just with a rotated publicKey
    for (let i = 0; i < 3; i++) {
      await SessionService.updateRuntimePeers(nodeId, {
        ports: [{ port: 21573, name: 'sironeko_jp' }],
        peers: [{ interface: 'sironeko_jp', publicKey: newKey, listenPort: 21573 }],
        bgpSessions: [{ name: 'sironeko_jp', neighborAddress: 'fe80::1573', asn: 4242421573, bgpState: 'Established' }]
      });
    }
    const sessions = await SessionService.getSessions();
    const orig = sessions.find(s => s.id === 'peer_sironeko_jp7');
    assert.equal(orig.peering.publicKey, oldKey, 'Key rotation on existing WG interface must NOT clear publicKey');
    assert.equal(orig.assigned.hostPort, 21573);
  });

  it('5. Guardrail 3 & 4: brand-new unconfigured portal pending session is NOT downgraded even if ASN has another Direct L2 session', async () => {
    const pendingKey = 'BrandNewPendingKeyAAAAAAAAAAAAAAAAAAAAAAAAA=';
    fs.writeFileSync(sessionsFile, JSON.stringify([
      {
        id: 'peer_sironeko_jp7',
        source: 'discovered',
        asn: 4242421573,
        nodeId,
        status: 'active',
        peering: { interface: 'sironeko_jp', publicKey: '', listenPort: 0, mtu: 1500 },
        assigned: { interface: 'sironeko_jp', hostPort: 0 }
      },
      {
        id: 'peer_sironeko_jp7_2',
        source: 'portal',
        asn: 4242421573,
        nodeId,
        status: 'pending',
        peering: { publicKey: pendingKey, listenPort: 31573, mtu: 1420 },
        assigned: { hostPort: 31573 }
      }
    ]), 'utf8');

    for (let i = 0; i < 3; i++) {
      await SessionService.updateRuntimePeers(nodeId, {
        ports: [{ port: 29999, name: 'other_jp' }],
        peers: [otherActiveWgPeer],
        bgpSessions: [{ name: 'sironeko_jp', neighborAddress: 'fe80::1573', asn: 4242421573, bgpState: 'Established' }]
      });
    }

    const sessions = await SessionService.getSessions();
    const directSess = sessions.find(s => s.id === 'peer_sironeko_jp7');
    const pendingSess = sessions.find(s => s.id === 'peer_sironeko_jp7_2');
    assert.ok(directSess, 'Existing Direct L2 session must NOT be pruned by an unconfigured pending portal session');
    assert.equal(directSess.peering.publicKey, '');
    assert.equal(pendingSess.peering.publicKey, pendingKey, 'Unconfigured portal pending session must NOT be downgraded');
    assert.equal(pendingSess.assigned.hostPort, 31573);
  });

  it('6. Guardrail 5: transient 1-tick wg-quick down/up race resets strike counter and never downgrades', async () => {
    const key = 'FlapSafeKeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    fs.writeFileSync(sessionsFile, JSON.stringify([{
      id: 'peer_sironeko_jp7',
      source: 'discovered',
      asn: 4242421573,
      nodeId,
      status: 'active',
      peering: { interface: 'sironeko_jp', publicKey: key, listenPort: 21573, mtu: 1420 },
      assigned: { interface: 'sironeko_jp', hostPort: 21573 }
    }]), 'utf8');

    // Tick 1: momentary wg-quick down race -> strike 1
    await SessionService.updateRuntimePeers(nodeId, {
      ports: [{ port: 29999, name: 'other_jp' }],
      peers: [otherActiveWgPeer],
      bgpSessions: [{ name: 'sironeko_jp', neighborAddress: 'fe80::1573', asn: 4242421573, bgpState: 'Established' }]
    });

    // Tick 2: wg-quick up completed -> strike resets to 0
    await SessionService.updateRuntimePeers(nodeId, {
      ports: [{ port: 21573, name: 'sironeko_jp' }, { port: 29999, name: 'other_jp' }],
      peers: [{ interface: 'sironeko_jp', publicKey: key, listenPort: 21573, rxBytes: 1234, txBytes: 5678 }, otherActiveWgPeer],
      bgpSessions: [{ name: 'sironeko_jp', neighborAddress: 'fe80::1573', asn: 4242421573, bgpState: 'Established' }]
    });

    // Tick 3: another single transient miss -> strike 1 again (still < 2)
    await SessionService.updateRuntimePeers(nodeId, {
      ports: [{ port: 29999, name: 'other_jp' }],
      peers: [otherActiveWgPeer],
      bgpSessions: [{ name: 'sironeko_jp', neighborAddress: 'fe80::1573', asn: 4242421573, bgpState: 'Established' }]
    });

    const sessions = await SessionService.getSessions();
    const s = sessions.find(x => x.id === 'peer_sironeko_jp7');
    assert.equal(s.peering.publicKey, key, 'Non-consecutive misses must NOT trigger downgrade');
    assert.equal(s.assigned.hostPort, 21573);
  });
});
