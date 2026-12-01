import path from 'node:path';
import crypto from 'node:crypto';
import { getDataDir, ENV } from '../config.js';
import { FileStore } from '../storage/fileStore.js';
import { getActiveConfig } from '../storage/configLoader.js';
import { validatePeeringSubmission, normalizeAsn } from '../utils/validator.js';
import { PortLedgerService } from './portLedgerService.js';
import { ConfigEngine } from './configEngine.js';
import { AuthService } from './authService.js';
import { NotificationService } from './notificationService.js';
import { SessionTelemetryManager } from './sessionTelemetryManager.js';

// In-process commit mutex: serializes the read-modify-write session table cycle
// (getSessions -> mutate -> saveSessions) so concurrent submissions cannot
// overwrite each other with stale table snapshots.
const sessionCommitQueues = new Map();

// Tracks consecutive probe snapshots where a session's WG peer/interface is absent
// while a non-WG BIRD BGP protocol is Established (debounce against wg-quick restart races).
const wgMissingStrikes = new Map();
const WG_DOWNGRADE_STRIKE_THRESHOLD = 2;

function sameInterfaceName(a, b) {
  if (!a || !b) return false;
  const la = String(a).toLowerCase();
  const lb = String(b).toLowerCase();
  return la === lb || la === `dn42_${lb}` || lb === `dn42_${la}`;
}

/**
 * Extract IPv4, IPv6 ULA, and Link-Local addresses from WireGuard AllowedIPs string
 */
export function parseAllowedIps(allowedIpsStr = '') {
  const result = { ipv4: '', ipv6Ula: '', linkLocal: '' };
  if (!allowedIpsStr || typeof allowedIpsStr !== 'string') return result;

  const parts = allowedIpsStr.split(/[,;\s]+/).map(p => p.trim()).filter(Boolean);
  for (const part of parts) {
    const slashIdx = part.indexOf('/');
    const prefixLen = slashIdx !== -1 ? parseInt(part.slice(slashIdx + 1), 10) : null;
    const cleanIp = part.replace(/\/\d+$/, '').replace(/%[a-zA-Z0-9_-]+$/, '').trim();

    // Skip route summaries and non-host network prefixes
    if (cleanIp === 'fe80::' || cleanIp.toLowerCase() === 'fd00::' || cleanIp === '172.16.0.0' || cleanIp === '172.20.0.0' || cleanIp === '172.31.0.0' || cleanIp === '10.0.0.0') {
      continue;
    }
    if (prefixLen !== null && prefixLen < 28 && !cleanIp.includes(':')) {
      continue;
    }
    if (prefixLen !== null && prefixLen <= 32 && cleanIp.includes(':') && !/^fe80:/i.test(cleanIp)) {
      continue;
    }

    if (/^(?:172\.(?:2[0-9]|3[0-1])|10\.)/.test(cleanIp) && !cleanIp.endsWith('.0')) {
      if (!result.ipv4) result.ipv4 = cleanIp;
    } else if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleanIp) && !cleanIp.endsWith('.0')) {
      if (!result.ipv4) result.ipv4 = cleanIp;
    } else if (/^fe80:/i.test(cleanIp)) {
      if (!result.linkLocal && cleanIp.toLowerCase() !== 'fe80::') result.linkLocal = cleanIp;
    } else if (/^fd[0-9a-fA-F:]+/i.test(cleanIp)) {
      if (!result.ipv6Ula && cleanIp.toLowerCase() !== 'fd00::') result.ipv6Ula = cleanIp;
    }
  }
  return result;
}

/**
 * Extract clean peer name from raw interface or BGP name, stripping prefixes and trailing node tags
 */
export function extractCleanPeerName(rawName = '', nodeTag = '') {
  let clean = (rawName || '')
    .replace(/^((?:dn42|wg|peer|p|ibgp|bgp)_+)+/i, '')
    .replace(/[^a-zA-Z0-9_]/g, '')
    .toLowerCase();

  if (nodeTag) {
    const nodeAlpha = nodeTag.replace(/[0-9]+$/, '');
    const suffixes = [nodeTag];
    if (nodeAlpha && nodeAlpha.length >= 2 && nodeAlpha !== nodeTag) {
      suffixes.push(nodeAlpha);
    }
    const suffixRegex = new RegExp(`_(?:${suffixes.join('|')})$`, 'i');
    clean = clean.replace(suffixRegex, '');
  }
  return clean;
}

/**
 * Updates session traffic metrics and maintains a rolling 24-hour ring buffer of samples (up to 48 points)
 */
export function recordSessionTrafficMetrics(session, peer) {
  if (!session) return;
  if (!session.runtime) session.runtime = {};
  const currentRx = peer.rxBytes || 0;
  const currentTx = peer.txBytes || 0;
  session.runtime.rxBytes = currentRx;
  session.runtime.txBytes = currentTx;
  if (peer.latestHandshake) session.runtime.latestHandshake = peer.latestHandshake;
  if (peer.endpoint !== undefined) session.runtime.endpoint = peer.endpoint;

  const nowSec = Math.floor(Date.now() / 1000);
  const WINDOW_24H_SEC = 86400;

  // Filter existing points to past 24 hours
  let series = Array.isArray(session.runtime.trafficSeries) ? session.runtime.trafficSeries : [];
  series = series.filter(p => p && typeof p.t === 'number' && (nowSec - p.t) <= WINDOW_24H_SEC);

  const lastPoint = series.length > 0 ? series[series.length - 1] : null;

  // Append new checkpoint if empty or if >= 1800s (30m) elapsed since the last checkpoint
  if (!lastPoint || (nowSec - lastPoint.t) >= 1800) {
    series.push({ t: nowSec, rx: currentRx, tx: currentTx });
    if (series.length > 48) {
      series = series.slice(-48);
    }
  }
  session.runtime.trafficSeries = series;

  // Compute 24h rolling volume (difference between current and oldest baseline in 24h window)
  const oldestPoint = series.length > 0 ? series[0] : null;
  if (oldestPoint && currentRx >= oldestPoint.rx && currentTx >= oldestPoint.tx) {
    session.runtime.rx24h = currentRx - oldestPoint.rx;
    session.runtime.tx24h = currentTx - oldestPoint.tx;
  } else {
    // Fallback for node reboots / counter reset
    session.runtime.rx24h = currentRx;
    session.runtime.tx24h = currentTx;
  }

  // Also sync into SessionTelemetryManager if session.id is present
  if (session.id) {
    SessionTelemetryManager.setTelemetry(session.id, session.runtime, session.status);
  }
}

export class SessionService {
  static resetWgMissingStrikes() {
    wgMissingStrikes.clear();
  }

  static withSessionCommitLock(fn) {
    const key = 'sessions';
    const prev = sessionCommitQueues.get(key) || Promise.resolve();
    const next = prev.then(() => fn());
    sessionCommitQueues.set(key, next.catch(() => {}));
    return next;
  }

  static getSessionsPath() {
    return path.join(getDataDir(), 'peering_sessions.json');
  }

  static async getSessions() {
    const filePath = this.getSessionsPath();
    const sessions = await FileStore.readJson(filePath, []);
    const list = Array.isArray(sessions) ? sessions : [];
    SessionTelemetryManager.ensureLoaded();

    return list.map(session => {
      const telemetry = SessionTelemetryManager.getTelemetry(session.id);
      return {
        ...session,
        status: (telemetry && telemetry.status) ? telemetry.status : (session.status || 'pending'),
        runtime: telemetry || {
          stage: 1,
          stageText: 'pending',
          latestHandshake: 0,
          endpoint: '',
          rxBytes: 0,
          txBytes: 0,
          rx24h: 0,
          tx24h: 0,
          bgpState: 'Pending',
          bgpInfo: '',
          bgpProtocolName: '',
          trafficSeries: []
        }
      };
    });
  }

  static async saveSessions(sessions) {
    const filePath = this.getSessionsPath();
    SessionTelemetryManager.ensureLoaded();
    const sanitized = (sessions || []).map(s => {
      if (!s) return s;
      const { runtime, ...rest } = s;
      if (runtime && s.id) {
        SessionTelemetryManager.setTelemetry(s.id, runtime, s.status);
      }
      return rest;
    });
    return FileStore.writeJson(filePath, sanitized);
  }

  static getIgnoredPeersPath() {
    return path.join(getDataDir(), 'ignored_peers.json');
  }

  static async getIgnoredPeers() {
    const filePath = this.getIgnoredPeersPath();
    const list = await FileStore.readJson(filePath, []);
    return Array.isArray(list) ? list : [];
  }

  static async saveIgnoredPeers(list) {
    const filePath = this.getIgnoredPeersPath();
    return FileStore.writeJson(filePath, list);
  }

  static async isPeerIgnored(nodeId, keyOrId) {
    if (!keyOrId || !nodeId) return false;
    const list = await this.getIgnoredPeers();
    const norm = String(keyOrId).trim();
    return list.some(item => item.nodeId === nodeId && (item.publicKey === norm || item.id === norm || item.sessionId === norm));
  }

  static async addIgnoredPeer(nodeId, keyOrId, reason = 'removed_by_user') {
    if (!keyOrId || !nodeId) return false;
    const list = await this.getIgnoredPeers();
    const norm = String(keyOrId).trim();
    if (!list.some(item => item.nodeId === nodeId && (item.publicKey === norm || item.id === norm || item.sessionId === norm))) {
      list.push({
        nodeId,
        publicKey: norm,
        ignoredAt: new Date().toISOString(),
        reason
      });
      await this.saveIgnoredPeers(list);
    }
    return true;
  }

  /**
   * Diagnostic lookup by ID (@internal / reserved for diagnostic inspection)
   * @param {string} id
   * @returns {Promise<any | null>}
   */
  static async getSessionById(id) {
    const sessions = await this.getSessions();
    return sessions.find(s => s.id === id) || null;
  }

  static async getSessionsByAsn(asn, isAdmin = false) {
    const sessions = await this.getSessions();
    const filtered = isAdmin
      ? [...sessions]
      : sessions.filter(s => s.asn === parseInt(asn, 10));
    return filtered.sort((a, b) => String(a.nodeId || '').localeCompare(String(b.nodeId || '')));
  }

  /**
   * Asynchronously dispatch Telegram notification and record outcome in session data
   */
  static _dispatchNotification(sessionId, sessionObj, isNew = true) {
    (async () => {
      try {
        const result = await NotificationService.notifyPeeringSubmission(sessionObj, isNew);
        if (result === true) {
          await this.updateNotificationStatus(sessionId, {
            status: 'delivered',
            deliveredAt: new Date().toISOString(),
            lastError: null
          });
        } else if (result === false) {
          await this.updateNotificationStatus(sessionId, {
            status: 'failed',
            lastError: 'Telegram API returned unsuccessful status'
          });
        }
      } catch (err) {
        await this.updateNotificationStatus(sessionId, {
          status: 'failed',
          lastError: err?.message || 'Telegram notification error'
        });
      }
    })().catch(() => {});
  }

  /**
   * Update notification status for a specific session with commit lock
   */
  static async updateNotificationStatus(sessionId, updates) {
    if (!sessionId) return;
    return this.withSessionCommitLock(async () => {
      const sessions = await this.getSessions();
      const s = sessions.find(item => item.id === sessionId);
      if (!s) {
        // Session was deleted or pruned before notification completed
        return;
      }
      const prevAttempts = s.notification?.attempts || 0;
      const incAttempts = (updates.status === 'delivered' || updates.status === 'failed') ? 1 : 0;
      s.notification = {
        ...(s.notification || { status: 'pending', attempts: 0 }),
        ...updates,
        attempts: prevAttempts + incAttempts,
        lastAttemptAt: new Date().toISOString()
      };
      await this.saveSessions(sessions);
    });
  }

  /**
   * Retry failed Telegram notifications with exponential backoff / attempt limit
   */
  static async retryPendingNotifications(maxAttempts = 3) {
    return this.withSessionCommitLock(async () => {
      const sessions = await this.getSessions();
      const failedSessions = sessions.filter(s =>
        s.notification &&
        s.notification.status === 'failed' &&
        (s.notification.attempts || 0) < maxAttempts
      );

      for (const s of failedSessions) {
        try {
          const result = await NotificationService.notifyPeeringSubmission(s, false);
          if (result === true) {
            s.notification.status = 'delivered';
            s.notification.deliveredAt = new Date().toISOString();
            s.notification.lastError = null;
          } else {
            s.notification.attempts = (s.notification.attempts || 0) + 1;
            s.notification.lastAttemptAt = new Date().toISOString();
            s.notification.lastError = 'Telegram retry returned unsuccessful status';
          }
        } catch (err) {
          s.notification.attempts = (s.notification.attempts || 0) + 1;
          s.notification.lastAttemptAt = new Date().toISOString();
          s.notification.lastError = err?.message || 'Telegram retry error';
        }
      }

      if (failedSessions.length > 0) {
        await this.saveSessions(sessions);
      }
      return failedSessions.length;
    });
  }

  /**
   * Authoritative Peer Submission: Validates, assigns server port, generates configs, persists session
   */
  static async submitPeering(rawPayload, requesterUser = null) {
    // ---- Lock-free phase: validation, node lookup, registry fetch ----
    const valRes = validatePeeringSubmission(rawPayload);
    if (!valRes.valid) {
      return {
        success: false,
        fieldErrors: valRes.fieldErrors,
        message: 'Validation failed. Please check field inputs.'
      };
    }

    const norm = valRes.normalized;

    const config = getActiveConfig();
    const targetNode = config.nodes.find(n => n.id === norm.nodeId);
    if (!targetNode) {
      return {
        success: false,
        fieldErrors: { nodeId: `Node ${norm.nodeId} does not exist` },
        message: `Node ${norm.nodeId} does not exist`
      };
    }

    let registryInfo = null;
    try {
      registryInfo = await AuthService.getAsnRegistryInfo(norm.asn);
    } catch {
      // Fallback to AS tag if registry is offline/uninitialized
    }

    // ---- Serialized commit phase: read-modify-write of the session table ----
    return this.withSessionCommitLock(() =>
      this._commitSession({ norm, rawPayload, targetNode, config, registryInfo, requesterUser })
    );
  }

  static async _commitSession({ norm, rawPayload, targetNode, config, registryInfo, requesterUser = null }) {
    // 3. Check for existing session and validate WireGuard public key uniqueness on target node
    const sessions = await this.getSessions();
    let existingIndex = -1;

    if (rawPayload.id) {
      // Explicit update mode: target session ID provided
      existingIndex = sessions.findIndex(s => s.id === rawPayload.id);
      if (existingIndex === -1) {
        return {
          success: false,
          statusCode: 404,
          message: `Session with ID '${rawPayload.id}' not found.`
        };
      }

      const existingSession = sessions[existingIndex];
      const existingSessionAsn = existingSession.asn ? parseInt(normalizeAsn(existingSession.asn), 10) : null;
      const requesterAsn = requesterUser?.asn ? parseInt(normalizeAsn(requesterUser.asn), 10) : null;
      const isAdmin = requesterUser?.role === 'admin' ||
        (Array.isArray(config.admins) && requesterAsn && config.admins.includes(requesterAsn)) ||
        (config.network?.asnNumber && requesterAsn === config.network?.asnNumber);

      // Object-Level Authorization (SEC-02 BOLA / IDOR):
      // Only the session owner (matching ASN) or an administrator may update an existing session.
      if (requesterUser && !isAdmin && existingSessionAsn !== requesterAsn) {
        return {
          success: false,
          statusCode: 403,
          message: 'Forbidden: Cannot modify peering session owned by another ASN'
        };
      }

      // Non-admins cannot alter the ASN or ownership of an existing session
      if (!isAdmin && existingSessionAsn && norm.asn !== existingSessionAsn) {
        return {
          success: false,
          statusCode: 403,
          message: 'Forbidden: Cannot change ASN of an existing session'
        };
      }

      if (isAdmin && requesterAsn && existingSessionAsn !== requesterAsn) {
        console.log(`[SessionAudit] Admin (ASN ${requesterAsn}) updated peering session '${rawPayload.id}' owned by ASN ${existingSessionAsn}`);
      }
      // Check if updated public key conflicts with another session on the same node
      if (norm.publicKey) {
        const otherConflict = sessions.find(s =>
          s.nodeId === norm.nodeId &&
          s.id !== rawPayload.id &&
          s.peering?.publicKey === norm.publicKey
        );
        if (otherConflict) {
          return {
            success: false,
            fieldErrors: {
              publicKey: `WireGuard public key is already in use by session ${otherConflict.id} on node ${norm.nodeId}.`
            },
            message: `WireGuard public key conflicts with existing session ${otherConflict.id} on node ${norm.nodeId}.`
          };
        }
      }
    } else {
      // New peering mode (rawPayload.id is omitted):
      // Strict collision check: public key must not exist on the target node
      if (norm.publicKey) {
        const conflict = sessions.find(s =>
          s.nodeId === norm.nodeId &&
          s.peering?.publicKey === norm.publicKey
        );
        if (conflict) {
          // If this is an existing discovered session for the same ASN, upgrade it in-place
          if (conflict.source === 'discovered' && conflict.asn === norm.asn) {
            existingIndex = sessions.findIndex(s => s.id === conflict.id);
          } else {
            return {
              success: false,
              fieldErrors: {
                publicKey: `WireGuard public key is already in use by session ${conflict.id} on node ${norm.nodeId}.`
              },
              message: `WireGuard public key conflicts with existing session (${conflict.id}) on node ${norm.nodeId}. To modify an existing peer, use 'peer edit'.`
            };
          }
        }
      }
    }

    const isExisting = existingIndex !== -1;
    const isNew = !isExisting;

    // Clear any tombstone for this public key if it was previously ignored
    if (norm.publicKey) {
      const ignoredList = await this.getIgnoredPeers();
      const filtered = ignoredList.filter(item => !(item.nodeId === norm.nodeId && item.publicKey === norm.publicKey));
      if (filtered.length !== ignoredList.length) {
        await this.saveIgnoredPeers(filtered);
      }
    }

    let sessionId = '';
    if (!isExisting) {
      let mntTag = '';
      if (registryInfo?.maintainer) {
        mntTag = registryInfo.maintainer.replace(/-(?:MNT|DN42)$/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      }
      if (!mntTag && registryInfo?.asName) {
        mntTag = registryInfo.asName.replace(/-(?:MNT|DN42)$/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      }
      if (!mntTag) {
        mntTag = `as${norm.asn}`;
      }
      const nodeTag = norm.nodeId.toLowerCase().replace(/[^a-z0-9]/g, '');
      const baseId = `peer_${mntTag}_${nodeTag}`;
      let candidateId = baseId;
      let suffix = 2;
      while (sessions.some(s => s.id === candidateId)) {
        candidateId = `${baseId}_${suffix}`;
        suffix++;
      }
      sessionId = candidateId;
    } else {
      sessionId = sessions[existingIndex].id;
    }

    // 4. Atomic Port Verdict (Server HostPort)
    const portResult = await PortLedgerService.allocateAndLockPort({
      nodeId: norm.nodeId,
      asn: norm.asn,
      requestedPort: norm.listenPort,
      sessionId,
      description: `Peering for AS${norm.asn}`
    });

    // 4b. Verdict for Client ListenPort (clientPort)
    // DN42 convention: 20000 + (ourAsn % 10000). For AkiLab AS4242423143 => 23143
    const ourAsn = config.network?.asnNumber || 4242423143;
    const baseClientPort = 20000 + (ourAsn % 10000);
    let allocatedClientPort;
    let clientPortShifted = false;

    const customClientPortNum = parseInt(norm.clientPort, 10);
    if (!isNaN(customClientPortNum) && norm.clientPort !== 'auto') {
      allocatedClientPort = customClientPortNum;
      clientPortShifted = false;
    } else {
      // Auto allocation: avoid collision with other sessions using the SAME wireguard public key
      const sameKeySessions = sessions.filter(s => s.id !== sessionId && s.peering?.publicKey === norm.publicKey);
      const occupiedPorts = new Set(
        sameKeySessions.map(s => parseInt(s.assigned?.clientPort || s.peering?.clientPort, 10)).filter(p => !isNaN(p))
      );

      let portCandidate = baseClientPort;
      while (occupiedPorts.has(portCandidate)) {
        portCandidate += 10000;
        clientPortShifted = true;
        if (portCandidate > 65535) {
          portCandidate = 20000 + ((portCandidate - 20000) % 45536);
        }
      }
      allocatedClientPort = portCandidate;
    }

    // 5. Generate Configuration Finished Products (Dual port: server hostPort & clientPort)
    const generatedConfigs = ConfigEngine.generateFullConfig({
      asn: norm.asn,
      nodeId: norm.nodeId,
      clientPublicKey: norm.publicKey,
      clientEndpoint: norm.endpoint,
      clientIpv4: norm.ipv4,
      clientIpv6Ula: norm.ipv6Ula,
      clientLinkLocal: norm.linkLocal,
      hostPort: portResult.port,
      clientPort: allocatedClientPort,
      mtu: norm.mtu,
      bgpMode: norm.bgpMode
    });

    // 6. Registry AS Name (already fetched in the lock-free phase)
    const now = new Date().toISOString();
    const newSession = {
      id: sessionId,
      source: 'portal',
      asn: norm.asn,
      asName: registryInfo?.asName || `AS${norm.asn}`,
      mnt: AuthService.simplifyMnt(registryInfo?.maintainer) || '',
      nodeId: norm.nodeId,
      status: 'pending',
      createdAt: isNew ? now : sessions[existingIndex].createdAt,
      updatedAt: now,
      contact: rawPayload.contact || '',
      peering: {
        interface: isNew ? undefined : (sessions[existingIndex].peering?.interface || sessions[existingIndex].assigned?.interface),
        publicKey: norm.publicKey,
        endpoint: norm.endpoint,
        ipv4: norm.ipv4,
        ipv6Ula: norm.ipv6Ula,
        linkLocal: norm.linkLocal,
        listenPort: portResult.port,
        clientPort: allocatedClientPort,
        clientPortShifted,
        mtu: norm.mtu,
        bgpMode: norm.bgpMode
      },
      assigned: {
        interface: isNew ? undefined : (sessions[existingIndex].assigned?.interface || sessions[existingIndex].peering?.interface),
        hostPort: portResult.port,
        isShifted: portResult.isShifted,
        expectedPort: portResult.expectedPort,
        clientPort: allocatedClientPort,
        isClientPortShifted: clientPortShifted,
        expectedClientPort: baseClientPort,
        serverEndpoint: generatedConfigs.serverEndpoint,
        serverPublicKey: generatedConfigs.serverPublicKey,
        serverIpv4: generatedConfigs.serverIpv4,
        serverIpv6Ula: generatedConfigs.serverIpv6Ula,
        serverLinkLocal: generatedConfigs.serverLinkLocal,
        serverWireguardSnippet: generatedConfigs.serverWireguardSnippet
      },
      runtime: isNew ? {
        stage: 1,
        stageText: 'Awaiting admin configuration',
        latestHandshake: 0,
        bgpState: 'Idle'
      } : sessions[existingIndex].runtime,
      notification: isNew ? {
        status: Boolean(ENV.TELEGRAM_BOT_TOKEN && ENV.TELEGRAM_CHAT_ID) ? 'pending' : 'skipped',
        attempts: 0,
        lastAttemptAt: null,
        lastError: Boolean(ENV.TELEGRAM_BOT_TOKEN && ENV.TELEGRAM_CHAT_ID) ? null : 'Telegram bot credentials not configured',
        deliveredAt: null
      } : {
        ...(sessions[existingIndex].notification || {}),
        status: Boolean(ENV.TELEGRAM_BOT_TOKEN && ENV.TELEGRAM_CHAT_ID) ? 'pending' : 'skipped',
        lastError: Boolean(ENV.TELEGRAM_BOT_TOKEN && ENV.TELEGRAM_CHAT_ID) ? null : 'Telegram bot credentials not configured'
      }
    };

    if (isNew) {
      sessions.push(newSession);
    } else {
      sessions[existingIndex] = newSession;
    }

    await this.saveSessions(sessions);

    // 7. Fire async Telegram notification with delivery tracking and retry support if configured
    if (ENV.TELEGRAM_BOT_TOKEN && ENV.TELEGRAM_CHAT_ID) {
      this._dispatchNotification(newSession.id, newSession, isNew);
    }

    let conflictMessage = null;
    if (portResult.isShifted) {
      if (norm.listenPort && norm.listenPort !== 'auto') {
        conflictMessage = `Requested ${portResult.expectedPort} was taken, assigned ${portResult.port} instead.`;
      } else {
        conflictMessage = `Default ${portResult.expectedPort} was taken, assigned ${portResult.port} instead.`;
      }
    }

    let clientConflictMessage = null;
    if (clientPortShifted) {
      clientConflictMessage = `Default client ListenPort ${baseClientPort} was in use on this key, assigned ${allocatedClientPort} instead.`;
    }

    return {
      success: true,
      data: {
        sessionId: newSession.id,
        session: newSession,
        port: portResult.port,
        isShifted: portResult.isShifted,
        expectedPort: portResult.expectedPort,
        conflictMessage,
        clientPort: allocatedClientPort,
        isClientPortShifted: clientPortShifted,
        expectedClientPort: baseClientPort,
        clientConflictMessage,
        configs: generatedConfigs,
        clientWireguard: generatedConfigs.clientWireguard,
        acknowledgement: "Received your peering info. We'll establish the peer with you within 24 hours!"
      }
    };
  }

  /**
   * Delete peering session & release port
   */
  static async deleteSession(sessionId, requesterAsn, isAdmin = false, options = {}) {
    return this.withSessionCommitLock(async () => {
      const sessions = await this.getSessions();
      let sessionIndex = sessions.findIndex(s => s.id === sessionId);
      if (sessionIndex === -1) {
        sessionIndex = sessions.findIndex(s =>
          s.peering?.interface === sessionId || s.assigned?.interface === sessionId
        );
      }

      if (sessionIndex === -1) {
        return { success: false, message: 'Session not found' };
      }

      const session = sessions[sessionIndex];
      if (!isAdmin && session.asn !== requesterAsn) {
        return { success: false, message: 'Unauthorized to delete this session' };
      }

      // Release port in ledger
      await PortLedgerService.releaseSessionPort(session.nodeId, session.id);
      if (session.peering?.interface) {
        await PortLedgerService.releaseSessionPort(session.nodeId, session.peering.interface);
      }

      // Record tombstone if session has a WireGuard public key or ID (prevents probe resurrection)
      if (session.peering?.publicKey) {
        await this.addIgnoredPeer(
          session.nodeId,
          session.peering.publicKey,
          session.source === 'discovered' ? 'discovered_deleted' : 'session_deleted'
        );
      }
      if (session.id) {
        await this.addIgnoredPeer(
          session.nodeId,
          session.id,
          session.source === 'discovered' ? 'discovered_deleted' : 'session_deleted'
        );
      }
      if (session.peering?.interface) {
        await this.addIgnoredPeer(
          session.nodeId,
          session.peering.interface,
          session.source === 'discovered' ? 'discovered_deleted' : 'session_deleted'
        );
      }
      if (session.assigned?.interface) {
        await this.addIgnoredPeer(
          session.nodeId,
          session.assigned.interface,
          session.source === 'discovered' ? 'discovered_deleted' : 'session_deleted'
        );
      }
      if (session.runtime?.bgpProtocolName) {
        await this.addIgnoredPeer(
          session.nodeId,
          session.runtime.bgpProtocolName,
          session.source === 'discovered' ? 'discovered_deleted' : 'session_deleted'
        );
      }

      sessions.splice(sessionIndex, 1);
      wgMissingStrikes.delete(`${session.nodeId}::${session.id}`);
      SessionTelemetryManager.deleteTelemetry(session.id);
      if (sessionId && sessionId !== session.id) {
        SessionTelemetryManager.deleteTelemetry(sessionId);
      }
      await this.saveSessions(sessions);

      // Fire async Telegram deletion notification with actor context and teardown advice
      NotificationService.notifySessionDeletion(session, {
        requesterAsn,
        isAdmin,
        requesterMnt: options.requesterMnt
      }).catch(() => {});

      return { success: true, message: `Session ${sessionId} removed successfully` };
    });
  }

  /**
   * Update runtime state from probe merge (WireGuard metrics via pubkey, BGP state via Node + ASN)
   * Includes Round 25 auto-discovery for stock pre-existing peers (source: 'discovered').
   */
  static async updateRuntimePeers(nodeId, reportedData = [], optionalBgpSessions = []) {
    return this.withSessionCommitLock(async () => {
      const sessions = await this.getSessions();
      let updated = false;
      const activeCfg = typeof getActiveConfig === 'function' ? getActiveConfig() : null;
      const ourAsn = activeCfg?.network?.asnNumber || 4242423143;

    // Migration: ensure all discovered sessions have canonical peer_<name>_<node> IDs
    // while preserving their interface names in peering.interface / assigned.interface
    for (const s of sessions) {
      if (s.source === 'discovered') {
        const raw = s.peering?.interface || s.assigned?.interface || s.id;
        s.peering = s.peering || {};
        if (!s.peering.interface) s.peering.interface = raw;
        if (!s.assigned) s.assigned = {};
        if (!s.assigned.interface) s.assigned.interface = raw;
        const nodeTag = (s.nodeId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const cleanName = extractCleanPeerName(raw, nodeTag) || (s.asn ? `as${s.asn}` : 'stock');
        const canonicalBase = `peer_${cleanName}_${nodeTag}`;
        if (s.id !== canonicalBase && (!s.id.startsWith('peer_') || s.id.includes(`_${nodeTag}_`) || s.id.includes('_jp_') || s.id.includes('_hk_') || s.id.endsWith(`_${nodeTag}`))) {
          let newId = canonicalBase;
          let c = 1;
          while (sessions.some(other => other.id === newId && other !== s)) {
            newId = `${canonicalBase}_${c++}`;
          }
          const oldId = s.id;
          s.id = newId;
          if (oldId && oldId !== newId) {
            SessionTelemetryManager.renameSession(oldId, newId);
          }
          updated = true;
        }
      }

      // Clean invalid placeholder route summaries from existing sessions
      if (s.peering) {
        if (s.peering.linkLocal === 'fe80::') {
          s.peering.linkLocal = '';
          updated = true;
        }
        if (s.peering.ipv4 === '172.16.0.0' || s.peering.ipv4 === '10.0.0.0') {
          s.peering.ipv4 = '';
          updated = true;
        }
        if (s.peering.ipv6Ula?.toLowerCase() === 'fd00::') {
          s.peering.ipv6Ula = '';
          updated = true;
        }
      }
    }

    let reportedPeers = [];
    let bgpSessions = [];
    let reportedPorts = [];
    let wgChecked = false;
    if (Array.isArray(reportedData)) {
      reportedPeers = reportedData;
      bgpSessions = Array.isArray(optionalBgpSessions) ? optionalBgpSessions : [];
    } else if (reportedData && typeof reportedData === 'object') {
      reportedPeers = Array.isArray(reportedData.peers) ? reportedData.peers : [];
      bgpSessions = Array.isArray(reportedData.bgpSessions) ? reportedData.bgpSessions : [];
      reportedPorts = Array.isArray(reportedData.ports) ? reportedData.ports : [];
      wgChecked = reportedData.wgChecked === true;
    }
    const wgSnapshotValid = wgChecked || reportedPeers.length > 0 || reportedPorts.length > 0;

    const portByIface = new Map();
    for (const p of reportedPorts) {
      if (p.name && p.port) portByIface.set(p.name.toLowerCase(), p.port);
    }

    // 1. WireGuard Telemetry Correlation (Pubkey driven) for existing sessions
    for (const peer of reportedPeers) {
      const session = sessions.find(s => s.nodeId === nodeId && s.peering?.publicKey === peer.publicKey);
      if (session) {
        wgMissingStrikes.delete(`${nodeId}::${session.id}`);
        if (!session.runtime) session.runtime = {};
        session.runtime.latestHandshake = peer.latestHandshake || session.runtime.latestHandshake || 0;
        recordSessionTrafficMetrics(session, peer);

        // Endpoint: Prefer domain or configured endpoint from probe (avoid exposing resolved numeric IPs)
        if (peer.endpoint !== undefined) {
          session.runtime.endpoint = peer.endpoint || '';
          if (peer.endpoint) {
            const hasLetters = /[a-zA-Z]/.test(peer.endpoint);
            const currentHasLetters = session.peering?.endpoint && /[a-zA-Z]/.test(session.peering.endpoint);
            if (session.source === 'discovered' || !session.peering?.endpoint || (hasLetters && !currentHasLetters)) {
              session.peering = session.peering || {};
              session.peering.endpoint = peer.endpoint;
              updated = true;
            }
          } else if (session.source === 'discovered' && session.peering?.endpoint && !/[a-zA-Z]/.test(session.peering.endpoint)) {
            // Discovered session had a resolved numeric IP, but probe reports no static endpoint in .conf (roaming peer)
            session.peering.endpoint = '';
            updated = true;
          }
        }

        // MTU: Update session.peering.mtu if reported by probe (live kernel MTU or conf MTU)
        if (peer.mtu && peer.mtu > 0) {
          session.peering = session.peering || {};
          if (session.peering.mtu !== peer.mtu) {
            session.peering.mtu = peer.mtu;
            updated = true;
          }
        }

        if (peer.interface) {
          session.peering = session.peering || {};
          if (session.peering.interface !== peer.interface) {
            session.peering.interface = peer.interface;
            updated = true;
          }
        }

        // Sync hostPort/listenPort from live probe (ground-truth reconciliation)
        const ifaceName = peer.interface || session.peering?.interface || session.id;
        const resolvedPort = peer.listenPort || (ifaceName ? portByIface.get(ifaceName.toLowerCase()) : null);
        if (resolvedPort && resolvedPort > 0) {
          session.assigned = session.assigned || {};
          if (session.assigned.hostPort !== resolvedPort) {
            session.assigned.hostPort = resolvedPort;
            updated = true;
          }
          session.peering = session.peering || {};
          if (session.peering.listenPort !== resolvedPort) {
            session.peering.listenPort = resolvedPort;
            updated = true;
          }
        }

        if (peer.allowedIps) {
          session.peering = session.peering || {};
          if (session.source === 'discovered') {
            const parsed = parseAllowedIps(peer.allowedIps);
            if (!session.peering.ipv4 && parsed.ipv4) session.peering.ipv4 = parsed.ipv4;
            if (!session.peering.ipv6Ula && parsed.ipv6Ula) session.peering.ipv6Ula = parsed.ipv6Ula;
            if (!session.peering.linkLocal && parsed.linkLocal) session.peering.linkLocal = parsed.linkLocal;
          }
          if (session.peering.allowedIps !== peer.allowedIps) {
            session.peering.allowedIps = peer.allowedIps;
            updated = true;
          }
        }
      }
    }

    // 2. Stock Peer Auto-Discovery (Round 25, 方案 A)
    // For reported real peers whose pubkey does not match any existing session on this node:
    for (const peer of reportedPeers) {
      if (!peer.publicKey) continue;
      const existing = sessions.find(s => s.nodeId === nodeId && s.peering?.publicKey === peer.publicKey);
      if (existing) continue;

      // Check if peer has been tombstoned/ignored on this node
      if (await this.isPeerIgnored(nodeId, peer.publicKey)) {
        continue;
      }

      // Correlate ASN from BGP data via BGP Neighbor IP <-> WG AllowedIPs bridge
      let matchedAsn = null;
      let matchedBgp = null;

      if (bgpSessions && bgpSessions.length > 0) {
        // Priority 1 (Primary Bridge): BGP Neighbor IP <-> WG AllowedIPs
        const allowedIpsList = (peer.allowedIps || '')
          .split(/[,;\s]+/)
          .map(ip => ip.replace(/\/\d+$/, '').replace(/%[a-zA-Z0-9_-]+$/, '').trim().toLowerCase())
          .filter(Boolean);
        const allowedSet = new Set(allowedIpsList);

        if (allowedSet.size > 0) {
          matchedBgp = bgpSessions.find(b => {
            if (!b.neighborAddress) return false;
            const normAddr = b.neighborAddress.replace(/\/\d+$/, '').replace(/%[a-zA-Z0-9_-]+$/, '').trim().toLowerCase();
            return allowedSet.has(normAddr);
          });
        }

        // Priority 2: Direct match by WireGuard tunnel interface name
        if (!matchedBgp && peer.interface) {
          matchedBgp = bgpSessions.find(b =>
            b.name && (
              b.name.toLowerCase() === peer.interface.toLowerCase() ||
              b.name.toLowerCase() === `dn42_${peer.interface.toLowerCase()}` ||
              peer.interface.toLowerCase() === `dn42_${b.name.toLowerCase()}`
            )
          );

          if (!matchedBgp) {
            const m = peer.interface.match(/(?:as|asn|peer|p|dn42|_|^)(\d{4,10})/i);
            if (m) {
              const parsedNum = parseInt(m[1], 10);
              // ENG-10: Match against active BGP session; do not falsely claim another ASN if unmatched
              matchedBgp = bgpSessions.find(b => b.asn === parsedNum || b.cleanAsn === parsedNum || (parsedNum < 10000 && (b.asn === 4242420000 + parsedNum || b.cleanAsn === 4242420000 + parsedNum)));
              if (!matchedBgp && peer.interface.match(/^as\d{9,10}$/i)) {
                matchedAsn = parsedNum;
              }
            }
          }
        }
        // NOTE: Priority 3 greedy matching is deleted per Round 26 mandate (preventing mis-association)
      }

      if (matchedBgp) {
        matchedAsn = matchedBgp.cleanAsn || matchedBgp.asn || matchedAsn;
      }

      const parsedAddrs = parseAllowedIps(peer.allowedIps || '');
      const nodeTag = nodeId.toLowerCase().replace(/[^a-z0-9]/g, '');

      // Naming & ID: Canonical peer_<name>_<node> format
      const rawIface = (peer.interface && peer.interface !== '(none)') ? peer.interface : (matchedBgp?.name || '');
      const cleanName = extractCleanPeerName(rawIface, nodeTag) || (matchedAsn ? `as${matchedAsn}` : 'stock');
      const baseId = `peer_${cleanName}_${nodeTag}`;
      const resolvedListenPort = peer.listenPort || (rawIface ? portByIface.get(rawIface.toLowerCase()) : null) || null;

      // Check if this peer was already registered as a pure-BGP / Direct-L2 session without a public key
      const placeholderIndex = sessions.findIndex(s =>
        s.nodeId === nodeId &&
        (!s.peering?.publicKey || s.peering.publicKey === '') &&
        (
          s.id === baseId ||
          (rawIface && (
            sameInterfaceName(s.peering?.interface, rawIface) ||
            sameInterfaceName(s.assigned?.interface, rawIface)
          ))
        )
      );

      if (placeholderIndex !== -1) {
        // Upgrade the pure BGP / Direct-L2 session into a full WireGuard session in place
        const existingSession = sessions[placeholderIndex];
        const oldId = existingSession.id;
        if (existingSession.source === 'discovered' && oldId !== baseId) {
          existingSession.id = baseId;
          if (oldId) {
            SessionTelemetryManager.renameSession(oldId, baseId);
          }
        }
        wgMissingStrikes.delete(`${nodeId}::${oldId}`);
        wgMissingStrikes.delete(`${nodeId}::${existingSession.id}`);
        existingSession.peering = existingSession.peering || {};
        existingSession.peering.publicKey = peer.publicKey;
        if (peer.endpoint) existingSession.peering.endpoint = peer.endpoint;
        if (parsedAddrs.ipv4) existingSession.peering.ipv4 = parsedAddrs.ipv4;
        if (parsedAddrs.ipv6Ula) existingSession.peering.ipv6Ula = parsedAddrs.ipv6Ula;
        if (parsedAddrs.linkLocal) existingSession.peering.linkLocal = parsedAddrs.linkLocal;
        if (resolvedListenPort) {
          existingSession.peering.listenPort = resolvedListenPort;
          existingSession.assigned = existingSession.assigned || {};
          existingSession.assigned.hostPort = resolvedListenPort;
        }
        if (rawIface) {
          existingSession.peering.interface = rawIface;
          existingSession.assigned = existingSession.assigned || {};
          existingSession.assigned.interface = rawIface;
        }
        if (peer.allowedIps) existingSession.peering.allowedIps = peer.allowedIps;
        if (peer.mtu) existingSession.peering.mtu = peer.mtu;
        if (matchedAsn && !existingSession.asn) {
          existingSession.asn = matchedAsn;
          existingSession.asName = `AS${matchedAsn}`;
        }
        existingSession.runtime = existingSession.runtime || {};
        existingSession.runtime.latestHandshake = peer.latestHandshake || 0;
        recordSessionTrafficMetrics(existingSession, peer);
        existingSession.updatedAt = new Date().toISOString();
        updated = true;
        continue;
      }

      let discId = baseId;
      let counter = 1;
      while (sessions.some(s => s.id === discId)) {
        discId = `${baseId}_${counter++}`;
      }

      const now = new Date().toISOString();
      const newDiscSession = {
        id: discId,
        source: 'discovered',
        asn: matchedAsn || null,
        asName: matchedAsn ? `AS${matchedAsn}` : 'Unknown Peer',
        mnt: '',
        nodeId: nodeId,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
        contact: '',
        peering: {
          publicKey: peer.publicKey,
          endpoint: peer.endpoint || '',
          ipv4: parsedAddrs.ipv4 || '',
          ipv6Ula: parsedAddrs.ipv6Ula || '',
          linkLocal: parsedAddrs.linkLocal || '',
          listenPort: resolvedListenPort,
          clientPort: null,
          interface: rawIface,
          allowedIps: peer.allowedIps || '',
          mtu: peer.mtu || 1420
        },
        assigned: {
          hostPort: resolvedListenPort,
          interface: rawIface
        },
        runtime: {
          stage: 1,
          stageText: 'pending',
          latestHandshake: peer.latestHandshake || 0,
          endpoint: peer.endpoint || '',
          rxBytes: peer.rxBytes || 0,
          txBytes: peer.txBytes || 0,
          rx24h: peer.rxBytes || 0,
          tx24h: peer.txBytes || 0,
          trafficSeries: [{ t: Math.floor(Date.now() / 1000), rx: peer.rxBytes || 0, tx: peer.txBytes || 0 }],
          bgpState: 'Pending'
        }
      };

      sessions.push(newDiscSession);
      SessionTelemetryManager.setTelemetry(newDiscSession.id, newDiscSession.runtime, newDiscSession.status);
      updated = true;
    }

    // 3. BGP Connectivity Correlation (Node + ASN driven) - Single source of truth for session status
    const matchedBgpNames = new Set();
    if (bgpSessions && bgpSessions.length > 0) {
      const nodeSessions = sessions.filter(s => s.nodeId === nodeId);
      const matchedBgpBySession = new Map();
      const previouslyObservedIds = new Set();
      for (const s of nodeSessions) {
        if (
          s.source === 'discovered' ||
          Boolean(s.peering?.interface) ||
          Boolean(s.assigned?.interface) ||
          (s.runtime?.latestHandshake && s.runtime.latestHandshake > 0)
        ) {
          previouslyObservedIds.add(s.id);
        }
      }
      for (const session of nodeSessions) {
        if (!session.runtime) session.runtime = {};
        const sessionAsn = session.asn;

        let bgp = null;

        // Bridge A: Match by BGP Neighbor IP <-> WG AllowedIPs / Peering IP addresses
        const candidateIps = [
          session.peering?.allowedIps,
          session.peering?.linkLocal,
          session.peering?.ipv4,
          session.peering?.ipv6Ula
        ].filter(Boolean).join(', ');

        const sessionAllowedList = candidateIps
          .split(/[,;\s]+/)
          .map(ip => ip.replace(/\/\d+$/, '').replace(/%[a-zA-Z0-9_-]+$/, '').trim().toLowerCase())
          .filter(Boolean);
        const sessionAllowedSet = new Set(sessionAllowedList);

        if (sessionAllowedSet.size > 0) {
          bgp = bgpSessions.find(b => {
            if (!b.neighborAddress) return false;
            const normAddr = b.neighborAddress.replace(/\/\d+$/, '').replace(/%[a-zA-Z0-9_-]+$/, '').trim().toLowerCase();
            return sessionAllowedSet.has(normAddr);
          });
        }

        // Bridge B: Match by interface name (Higher priority than ASN, prevents iBGP cross-contamination)
        if (!bgp && (session.peering?.interface || session.assigned?.interface)) {
          const iface = (session.peering?.interface || session.assigned?.interface).toLowerCase();
          const cleanIface = extractCleanPeerName(iface);
          bgp = bgpSessions.find(b => {
            if (!b.name) return false;
            const bName = b.name.toLowerCase();
            if (bName === iface || bName === `dn42_${iface}` || iface === `dn42_${bName}`) return true;
            if (cleanIface && extractCleanPeerName(bName) === cleanIface) return true;
            return false;
          });
        }

        // Bridge C: Match by session ASN naming convention or eBGP ASN
        if (!bgp && sessionAsn) {
          bgp = bgpSessions.find(b => {
            // Naming convention: protocol name explicitly includes full ASN or tail 4 digits (e.g. dn42_3143, as4242423143)
            if (b.name && sessionAsn) {
              const strAsn = String(sessionAsn);
              const strTail = String(sessionAsn % 10000);
              if (b.name.includes(strAsn) || b.name.includes(strTail)) return true;
            }
            // Blind numeric ASN match: eBGP ONLY (external peers), NEVER for our internal iBGP ASN
            // because on our nodes all iBGP sessions share ourAsn!
            if (sessionAsn !== ourAsn && b.asn && sessionAsn) {
              if (b.asn === sessionAsn) return true;
              if (b.cleanAsn === sessionAsn) return true;
              if (sessionAsn % 10000 === b.asn) return true;
              if (sessionAsn % 100000 === b.asn) return true;
            }
            return false;
          });
        }

        if (bgp && (bgp.cleanAsn || bgp.asn)) {
          if (!session.asn) {
            session.asn = bgp.cleanAsn || bgp.asn;
            session.asName = `AS${session.asn}`;
          }
        }

        if (bgp) {
          matchedBgpNames.add(bgp.name);
          matchedBgpBySession.set(session.id, bgp);
          if (bgp.neighborAddress) {
            const cleanAddr = bgp.neighborAddress.replace(/%[a-zA-Z0-9_-]+$/, '').trim();
            if (cleanAddr) {
              session.peering = session.peering || {};
              if (/^fe80:/i.test(cleanAddr) && cleanAddr.toLowerCase() !== 'fe80::') {
                if (!session.peering.linkLocal || session.peering.linkLocal === 'fe80::') {
                  session.peering.linkLocal = cleanAddr;
                  updated = true;
                }
              } else if (/^(?:172\.(?:2[0-9]|3[0-1])|10\.)/.test(cleanAddr) && cleanAddr !== '172.16.0.0' && cleanAddr !== '10.0.0.0' && !cleanAddr.endsWith('.0')) {
                if (!session.peering.ipv4 || session.peering.ipv4 === '172.16.0.0' || session.peering.ipv4 === '10.0.0.0') {
                  session.peering.ipv4 = cleanAddr;
                  updated = true;
                }
              } else if (/^fd[0-9a-fA-F:]+/i.test(cleanAddr) && cleanAddr.toLowerCase() !== 'fd00::') {
                if (!session.peering.ipv6Ula || session.peering.ipv6Ula.toLowerCase() === 'fd00::') {
                  session.peering.ipv6Ula = cleanAddr;
                  updated = true;
                }
              }
            }
          }
          // BGP state transparent pass-through
          session.runtime.bgpState = bgp.bgpState;
          session.runtime.bgpInfo = bgp.info;
          session.runtime.bgpProtocolName = bgp.name;
          const normState = (bgp.bgpState || '').toLowerCase();

          if (normState === 'established') {
            session.status = 'active';
            session.runtime.stage = 3;
            session.runtime.stageText = 'BGP Established';
          } else if (normState === 'connect') {
            session.status = 'connect';
            session.runtime.stage = 2;
            session.runtime.stageText = 'BGP Connect';
          } else if (normState === 'active') {
            session.status = 'connect';
            session.runtime.stage = 2;
            session.runtime.stageText = 'BGP Active';
          } else if (normState === 'idle') {
            session.status = 'idle';
            session.runtime.stage = 1;
            session.runtime.stageText = (session.runtime.latestHandshake > 0)
              ? 'BGP Idle (WG Handshake OK)'
              : 'BGP Idle';
          } else {
            session.status = normState || 'pending';
            session.runtime.stage = 2;
            session.runtime.stageText = `BGP ${bgp.bgpState}`;
          }
          SessionTelemetryManager.setTelemetry(session.id, session.runtime, session.status);
        } else {
          session.runtime.bgpState = 'Pending';
          if (session.source === 'discovered') {
            session.runtime.stageText = 'pending';
            session.status = 'pending';
          } else {
            session.runtime.stageText = 'Awaiting BGP Config';
            if (session.status === 'active') {
              session.status = 'pending';
            }
          }
          SessionTelemetryManager.setTelemetry(session.id, session.runtime, session.status);
        }
      }

      // 3b. WireGuard -> Pure BGP / Direct L2 Downgrade Reconciliation
      // When a previously established WG peer is migrated to L2 Ethernet / Direct BGP
      // (WG interface deleted on host, while BIRD BGP remains Established), converge
      // the session in place after WG_DOWNGRADE_STRIKE_THRESHOLD consecutive snapshots.
      for (const session of nodeSessions) {
        const strikeKey = `${nodeId}::${session.id}`;
        const hasPubkey = Boolean(session.peering?.publicKey && session.peering.publicKey.trim() !== '');
        if (!hasPubkey) {
          wgMissingStrikes.delete(strikeKey);
          continue;
        }

        const sIface = session.peering?.interface || session.assigned?.interface || '';
        const hasWgByPubkey = reportedPeers.some(p => p.publicKey && p.publicKey === session.peering.publicKey);
        const hasWgByIface = Boolean(
          sIface && (
            reportedPeers.some(p => p.interface && sameInterfaceName(p.interface, sIface)) ||
            reportedPorts.some(p => p.name && sameInterfaceName(p.name, sIface))
          )
        );
        if (hasWgByPubkey || hasWgByIface) {
          wgMissingStrikes.delete(strikeKey);
          continue;
        }

        // Guardrail 1: WG snapshot must be trustworthy (wg ran cleanly or reported >= 1 WG entity)
        if (!wgSnapshotValid) {
          continue;
        }

        // Guardrail 3: Never downgrade brand-new unconfigured portal pending sessions
        if (!previouslyObservedIds.has(session.id)) {
          wgMissingStrikes.delete(strikeKey);
          continue;
        }

        // Guardrail 4: Matched BIRD BGP must be Established and NOT backed by any active WG interface or other session
        const matchedBgp = matchedBgpBySession.get(session.id);
        const isBgpEstablished = Boolean(matchedBgp && String(matchedBgp.bgpState || '').toLowerCase() === 'established');
        const bgpBackedByWg = Boolean(
          matchedBgp?.name && (
            reportedPeers.some(p => p.interface && sameInterfaceName(p.interface, matchedBgp.name)) ||
            reportedPorts.some(p => p.name && sameInterfaceName(p.name, matchedBgp.name))
          )
        );
        const bgpOwnedByOtherSession = Boolean(
          matchedBgp?.name && nodeSessions.some(other => {
            if (other.id === session.id) return false;
            const otherBgp = matchedBgpBySession.get(other.id);
            if (!otherBgp || otherBgp.name !== matchedBgp.name) return false;
            const otherHasPubkey = Boolean(other.peering?.publicKey && other.peering.publicKey.trim() !== '');
            if (!otherHasPubkey) return true;
            return reportedPeers.some(p => p.publicKey && p.publicKey === other.peering.publicKey);
          })
        );
        if (!isBgpEstablished || bgpBackedByWg || bgpOwnedByOtherSession) {
          wgMissingStrikes.delete(strikeKey);
          continue;
        }

        // Guardrail 5: Require consecutive snapshots to guard against transient wg-quick restart races
        const strikes = (wgMissingStrikes.get(strikeKey) || 0) + 1;
        if (strikes < WG_DOWNGRADE_STRIKE_THRESHOLD) {
          wgMissingStrikes.set(strikeKey, strikes);
          continue;
        }
        wgMissingStrikes.delete(strikeKey);

        // Converge session from WireGuard to Pure BGP / Direct L2
        const cleanAddr = matchedBgp.neighborAddress
          ? matchedBgp.neighborAddress.replace(/%[a-zA-Z0-9_-]+$/, '').trim()
          : '';
        const parsedIp = parseAllowedIps(cleanAddr);

        session.peering = session.peering || {};
        session.peering.publicKey = '';
        session.peering.endpoint = '';
        session.peering.listenPort = 0;
        session.peering.clientPort = null;
        delete session.peering.clientPortShifted;
        session.peering.interface = matchedBgp.name;
        session.peering.allowedIps = cleanAddr;
        session.peering.mtu = 1500;
        if (parsedIp.ipv4) session.peering.ipv4 = parsedIp.ipv4;
        if (parsedIp.ipv6Ula) session.peering.ipv6Ula = parsedIp.ipv6Ula;
        if (parsedIp.linkLocal) session.peering.linkLocal = parsedIp.linkLocal;

        session.assigned = session.assigned || {};
        session.assigned.hostPort = 0;
        session.assigned.interface = matchedBgp.name;
        delete session.assigned.isShifted;
        delete session.assigned.expectedPort;
        delete session.assigned.clientPort;
        delete session.assigned.isClientPortShifted;
        delete session.assigned.expectedClientPort;
        delete session.assigned.serverWireguardSnippet;

        session.runtime = {
          ...(session.runtime || {}),
          stage: 3,
          stageText: 'BGP Established',
          latestHandshake: 0,
          endpoint: '',
          rxBytes: 0,
          txBytes: 0,
          rx24h: 0,
          tx24h: 0,
          trafficSeries: [],
          bgpState: matchedBgp.bgpState || 'Established',
          bgpInfo: matchedBgp.info || '',
          bgpProtocolName: matchedBgp.name
        };
        session.status = 'active';
        session.updatedAt = new Date().toISOString();

        SessionTelemetryManager.setTelemetry(session.id, session.runtime, session.status);
        updated = true;
      }

      // 4. Pure BGP (Non-WireGuard / IXP / Ethernet) Stock Peer Auto-Discovery
      for (const bgp of bgpSessions) {
        if (!bgp || !bgp.name) continue;
        if (matchedBgpNames.has(bgp.name)) continue;

        // Skip if a WireGuard interface exists for this BGP protocol on this node
        if (reportedPeers.some(p => p.interface && (
          p.interface.toLowerCase() === bgp.name.toLowerCase() ||
          p.interface.toLowerCase() === `dn42_${bgp.name.toLowerCase()}` ||
          bgp.name.toLowerCase() === `dn42_${p.interface.toLowerCase()}`
        ))) {
          continue;
        }

        const nodeTag = nodeId.toLowerCase().replace(/[^a-z0-9]/g, '');
        const targetAsn = bgp.cleanAsn || bgp.asn || null;
        const cleanBgpName = extractCleanPeerName(bgp.name || '', nodeTag) || (targetAsn ? `as${targetAsn}` : 'bgp');
        const canonicalId = `peer_${cleanBgpName}_${nodeTag}`;

        // Check if there is already a session for this BGP protocol on this node
        const existingSession = sessions.find(s =>
          s.nodeId === nodeId && (
            s.id === bgp.name ||
            s.id === canonicalId ||
            s.id.startsWith(`${canonicalId}_`) ||
            (s.peering?.interface && (
              s.peering.interface.toLowerCase() === bgp.name.toLowerCase() ||
              s.peering.interface.toLowerCase() === `dn42_${bgp.name.toLowerCase()}` ||
              bgp.name.toLowerCase() === `dn42_${s.peering.interface.toLowerCase()}`
            )) ||
            (s.assigned?.interface && (
              s.assigned.interface.toLowerCase() === bgp.name.toLowerCase() ||
              s.assigned.interface.toLowerCase() === `dn42_${bgp.name.toLowerCase()}` ||
              bgp.name.toLowerCase() === `dn42_${s.assigned.interface.toLowerCase()}`
            ))
          )
        );

        if (existingSession) {
          existingSession.runtime = existingSession.runtime || {};
          existingSession.runtime.bgpState = bgp.bgpState || 'Pending';
          existingSession.runtime.bgpInfo = bgp.info;
          existingSession.runtime.bgpProtocolName = bgp.name;
          const normState = (bgp.bgpState || '').toLowerCase();
          if (normState === 'established') {
            existingSession.status = 'active';
            existingSession.runtime.stage = 3;
            existingSession.runtime.stageText = 'BGP Established';
          } else if (normState === 'connect') {
            existingSession.status = 'connect';
            existingSession.runtime.stage = 2;
            existingSession.runtime.stageText = 'BGP Connect';
          } else if (normState === 'active') {
            existingSession.status = 'connect';
            existingSession.runtime.stage = 2;
            existingSession.runtime.stageText = 'BGP Active';
          } else if (normState === 'idle') {
            existingSession.status = 'idle';
            existingSession.runtime.stage = 1;
            existingSession.runtime.stageText = 'BGP Idle';
          }
          if (!existingSession.asn && (bgp.cleanAsn || bgp.asn)) {
            existingSession.asn = bgp.cleanAsn || bgp.asn;
            existingSession.asName = `AS${existingSession.asn}`;
            updated = true;
          }
          if (bgp.neighborAddress) {
            const cleanAddr = bgp.neighborAddress.replace(/%[a-zA-Z0-9_-]+$/, '').trim();
            if (cleanAddr) {
              existingSession.peering = existingSession.peering || {};
              if (/^fe80:/i.test(cleanAddr) && cleanAddr.toLowerCase() !== 'fe80::') {
                if (!existingSession.peering.linkLocal || existingSession.peering.linkLocal === 'fe80::') {
                  existingSession.peering.linkLocal = cleanAddr;
                  updated = true;
                }
              } else if (/^(?:172\.(?:2[0-9]|3[0-1])|10\.)/.test(cleanAddr) && cleanAddr !== '172.16.0.0' && cleanAddr !== '10.0.0.0' && !cleanAddr.endsWith('.0')) {
                if (!existingSession.peering.ipv4 || existingSession.peering.ipv4 === '172.16.0.0' || existingSession.peering.ipv4 === '10.0.0.0') {
                  existingSession.peering.ipv4 = cleanAddr;
                  updated = true;
                }
              } else if (/^fd[0-9a-fA-F:]+/i.test(cleanAddr) && cleanAddr.toLowerCase() !== 'fd00::') {
                if (!existingSession.peering.ipv6Ula || existingSession.peering.ipv6Ula.toLowerCase() === 'fd00::') {
                  existingSession.peering.ipv6Ula = cleanAddr;
                  updated = true;
                }
              }
            }
          }
          SessionTelemetryManager.setTelemetry(existingSession.id, existingSession.runtime, existingSession.status);
          continue;
        }

        // Check tombstone: if ignored, skip
        if (await this.isPeerIgnored(nodeId, bgp.name)) {
          continue;
        }

        // Extract IP and ASN
        const cleanAddr = bgp.neighborAddress ? bgp.neighborAddress.replace(/%[a-zA-Z0-9_-]+$/, '') : '';
        const parsedIp = parseAllowedIps(cleanAddr);
        const now = new Date().toISOString();
        const normState = (bgp.bgpState || '').toLowerCase();
        const baseId = canonicalId;

        let discId = baseId;
        let counter = 1;
        while (sessions.some(s => s.id === discId)) {
          discId = `${baseId}_${counter++}`;
        }

        let stage = 1;
        let stageText = 'pending';
        let status = 'pending';

        if (normState === 'established') {
          status = 'active';
          stage = 3;
          stageText = 'BGP Established';
        } else if (normState === 'connect') {
          status = 'connect';
          stage = 2;
          stageText = 'BGP Connect';
        } else if (normState === 'active') {
          status = 'connect';
          stage = 2;
          stageText = 'BGP Active';
        } else if (normState === 'idle') {
          status = 'idle';
          stage = 1;
          stageText = 'BGP Idle';
        }

        const newBgpDiscSession = {
          id: discId,
          source: 'discovered',
          asn: targetAsn,
          asName: targetAsn ? `AS${targetAsn}` : 'Unknown Peer',
          mnt: '',
          nodeId: nodeId,
          status,
          createdAt: now,
          updatedAt: now,
          contact: '',
          peering: {
            publicKey: '',
            endpoint: '',
            ipv4: parsedIp.ipv4 || '',
            ipv6Ula: parsedIp.ipv6Ula || '',
            linkLocal: parsedIp.linkLocal || '',
            listenPort: 0,
            clientPort: null,
            interface: bgp.name,
            allowedIps: cleanAddr,
            mtu: 1500
          },
          assigned: {
            hostPort: 0,
            interface: bgp.name
          },
          runtime: {
            stage,
            stageText,
            latestHandshake: 0,
            endpoint: '',
            rxBytes: 0,
            txBytes: 0,
            bgpState: bgp.bgpState || 'Pending',
            bgpInfo: bgp.info,
            bgpProtocolName: bgp.name
          }
        };

        sessions.push(newBgpDiscSession);
        SessionTelemetryManager.setTelemetry(newBgpDiscSession.id, newBgpDiscSession.runtime, newBgpDiscSession.status);
        updated = true;
      }
    } else {
      for (const s of sessions) {
        if (s.nodeId === nodeId) {
          wgMissingStrikes.delete(`${nodeId}::${s.id}`);
        }
      }
    }

    // 5. Ground-Truth State Reconciliation (面向物理真理源收敛与自愈)
    for (let i = sessions.length - 1; i >= 0; i--) {
      const s = sessions[i];
      if (s.nodeId !== nodeId || s.source !== 'discovered') continue;

      const sIface = (s.peering?.interface || s.assigned?.interface || '').toLowerCase();
      const sCleanName = extractCleanPeerName(sIface || s.id);
      const sProto = (s.runtime?.bgpProtocolName || sIface || '').toLowerCase();

      // Entity 1: WireGuard physical entity on the server
      const hasWgEntity = Boolean(
        s.peering?.publicKey &&
        reportedPeers.some(p => p.publicKey && p.publicKey === s.peering.publicKey)
      );

      // Entity 2: BIRD protocol physical entity on the server
      const bgpEntityExists = Boolean(
        sProto &&
        bgpSessions.some(b => b.name && b.name.toLowerCase() === sProto)
      );

      // Check if this BIRD protocol is already claimed by another REAL WireGuard session on this node
      const claimedByRealWg = sessions.some(r => {
        if (r.nodeId !== nodeId || r.id === s.id || !r.peering?.publicKey) return false;
        if (!reportedPeers.some(p => p.publicKey && p.publicKey === r.peering.publicKey)) return false;
        const rIface = (r.peering?.interface || r.assigned?.interface || '').toLowerCase();
        const rCleanName = extractCleanPeerName(rIface || r.id);
        const rProto = (r.runtime?.bgpProtocolName || rIface || '').toLowerCase();

        // 1. Same underlying interface name (e.g. potat0_las === potat0_las or dn42_...)
        if (sIface && rIface && (
          sIface === rIface ||
          sIface === `dn42_${rIface}` ||
          rIface === `dn42_${sIface}`
        )) {
          return true;
        }

        // 2. Same clean peer name and identical base canonical ID with numbered suffix (_1, _2)
        if (sCleanName && rCleanName && sCleanName === rCleanName && /^_\d+$/.test(r.id.slice(s.id.length))) {
          return true;
        }

        // 3. Same BGP protocol name
        if (sProto && rProto && sProto === rProto) {
          return true;
        }

        return false;
      });

      // Prune Condition A: 0-port session without WG entity whose BIRD protocol is already claimed by a real WG session
      // (The exact transient ghost duplicate created by timing races, e.g. potat0_las)
      const isDuplicateGhost = (!hasWgEntity && claimedByRealWg);

      // Prune Condition B: Discovered session has neither WG entity nor BIRD protocol on the server
      // (The admin manually tore down the peer on the server via wg-quick down and deleted bird config)
      const isServerDeleted = (!hasWgEntity && !bgpEntityExists && (!s.peering?.publicKey || s.peering.publicKey === ''));

      if (isDuplicateGhost || isServerDeleted) {
        const canonicalId = s.id;
        sessions.splice(i, 1);
        SessionTelemetryManager.deleteTelemetry(canonicalId);
        updated = true;

        // If this ghost had displaced a real WireGuard session to a _1, _2 suffix,
        // promote the real session back to its rightful canonical ID!
        if (isDuplicateGhost) {
          const displacedSession = sessions.find(r =>
            r.nodeId === nodeId &&
            r.id.startsWith(canonicalId + '_') &&
            r.peering?.publicKey &&
            (
              (r.peering?.interface && sIface && (
                r.peering.interface.toLowerCase() === sIface ||
                r.peering.interface.toLowerCase() === `dn42_${sIface}` ||
                sIface === `dn42_${r.peering.interface.toLowerCase()}`
              )) ||
              extractCleanPeerName(r.peering?.interface || r.id) === sCleanName
            )
          );

          if (displacedSession && !sessions.some(other => other.id === canonicalId)) {
            const oldDisplacedId = displacedSession.id;
            displacedSession.id = canonicalId;
            SessionTelemetryManager.renameSession(oldDisplacedId, canonicalId);
          }
        }
      }
    }

    if (updated) {
      await this.saveSessions(sessions);
    }

    try {
      await PortLedgerService.syncDiscoveredPorts(nodeId, sessions);
    } catch {}
    });
  }
}
