import { describe, it, expect, afterEach } from 'vitest';
import { MockWebDAVServer } from '@sessionmesh/webdav-mock';
import { scrubSensitiveText } from '../src/diagnostics';
import { SimulatedBrowserDevice, MultiDeviceHarness } from '../src/sim';
import { InMemoryStorageBackend, SyncEngine } from '../src/sync';
import {
  GitHubGistStorageAdapter,
  S3StorageAdapter,
  encodeGistFilename,
  resolveRootAndSubSegments,
} from '../src/storage-providers';
import { createHttpStatusError } from '../src/webdav/errors';
import { WebDAVClient } from '../src/webdav/client';
import type { BrowserApiAdapter, WebDAVConfig } from '../src/types';

function createSessionMeshWebDAVConfig(rootPath = '/SessionMesh'): WebDAVConfig {
  return {
    url: 'https://dav.qa.test/webdav',
    authType: 'basic',
    username: 'qauser',
    password: 'qa-password-2026',
    rootPath,
  };
}

describe('QA Comprehensive Bugfix Regression Suite (BUG-01 .. BUG-12)', () => {
  let harness: MultiDeviceHarness | null = null;

  afterEach(() => {
    harness?.disposeAll();
    harness = null;
  });

  function setup(rootPath = '/SessionMesh') {
    const dav = new MockWebDAVServer({
      requireAuth: { username: 'qauser', password: 'qa-password-2026' },
    });
    const webdav = createSessionMeshWebDAVConfig(rootPath);
    harness = new MultiDeviceHarness({
      webdav,
      fetchImpl: dav.fetchImpl,
      debounceMs: 0,
      refreshCoalesceMs: 0,
      pbkdf2Iterations: 1000,
    });
    return { dav, webdav, harness };
  }

  const SPACE_ID = 'qa-reg-space';
  const SPACE_NAME = 'QA Regression Space';
  const ENC_PASS = 'QA-Regression-Master-2026!';

  it('BUG-01: Joining device inherits spaceBlacklist without duplicating general presets into deviceBlacklist', async () => {
    const { webdav, harness: h } = setup();
    const devA = await h.createDevice('Device-A');
    const devB = await h.createDevice('Device-B');

    await devA.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Device-A',
      presetCategories: ['banking', 'password_manager', 'localhost', 'webdav_self'],
    });

    // Device B joins existing space passing the same wizard presets
    await devB.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Device-B',
      presetCategories: ['banking', 'password_manager', 'localhost', 'webdav_self'],
    });

    const rulesB = await devB.engine.getRulesAndBlacklist();
    // Same WebDAV URL -> zero redundant deviceBlacklist duplicates!
    expect(rulesB.deviceBlacklist).toEqual([]);
    expect(rulesB.spaceBlacklist.length).toBeGreaterThan(0);

    // Removing 'localhost' from spaceBlacklist on Device A unblocks localhost on BOTH A and B
    const rulesA = await devA.engine.getRulesAndBlacklist();
    const localhostEntries = rulesA.spaceBlacklist.filter(
      (e) => e.pattern === 'localhost' || e.pattern === '127.0.0.1' || e.pattern === '::1',
    );
    for (const entry of localhostEntries) {
      await devA.engine.removeBlacklistEntry(entry.id, 'space');
    }
    await devA.engine.syncNow({ triggerRefresh: false });
    await devB.engine.syncNow({ triggerRefresh: false });

    // Localhost cookie pushed by A must now apply on B instead of being blocked by duplicate deviceBlacklist
    await devA.browser.simulateUserCookieSet({
      domain: 'localhost',
      hostOnly: true,
      name: 'dev_unblocked',
      value: 'sync_ok',
      secure: false,
    });
    await devA.engine.flushPendingLocalChanges();
    await devA.engine.syncNow({ triggerRefresh: false });
    await devB.engine.syncNow({ triggerRefresh: false });

    expect(devB.browser.findJarCookie('dev_unblocked', 'localhost')?.value).toBe('sync_ok');
  });

  it('BUG-02: Remotely paused device detects remote unpause (state=active) and automatically resumes syncing', async () => {
    const { webdav, harness: h } = setup();
    const devA = await h.createDevice('Device-A');
    const devB = await h.createDevice('Device-B');

    devA.browser.seedCookie({ domain: '.resume.io', name: 'sid', value: 'v1' });
    await devA.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Device-A',
    });
    const joinB = await devB.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Device-B',
    });
    expect(devB.browser.findJarCookie('sid', 'resume.io')?.value).toBe('v1');

    // Device A remotely pauses Device B
    await devA.engine.setDeviceState(joinB.deviceId, 'paused');
    await devB.engine.syncNow({ triggerRefresh: false });
    expect((await devB.engine.getStatusSummary()).status).toBe('PAUSED');

    // While B is paused, A updates cookie to v2 -> B must NOT apply it while paused
    await devA.browser.simulateUserCookieSet({ domain: '.resume.io', name: 'sid', value: 'v2_while_paused' });
    await devA.engine.flushPendingLocalChanges();
    await devA.engine.syncNow({ triggerRefresh: false });
    await devB.engine.syncNow({ triggerRefresh: false });
    expect(devB.browser.findJarCookie('sid', 'resume.io')?.value).toBe('v1');

    // Device A remotely restores Device B back to 'active'
    await devA.engine.setDeviceState(joinB.deviceId, 'active');

    // Device B syncs -> detects remote 'active' override, resumes, AND pulls missed v2 update!
    await devB.engine.syncNow({ triggerRefresh: false });
    expect((await devB.engine.getStatusSummary()).status).toBe('SYNCED');
    expect(devB.browser.findJarCookie('sid', 'resume.io')?.value).toBe('v2_while_paused');
  });

  it('BUG-03: importCookiesJson and upsertCookie reject empty name/domain and control characters', async () => {
    const { webdav, harness: h } = setup();
    const devA = await h.createDevice('Device-A');

    await devA.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Device-A',
    });

    const imported = await devA.engine.importCookiesJson(
      [
        {
          domain: '',
          name: '',
          value: 'ghost',
          path: '/',
          secure: false,
          httpOnly: false,
          sameSite: 'lax',
          session: true,
          hostOnly: true,
        },
        {
          domain: 'valid.test',
          name: '   ',
          value: 'blank_name',
          path: '/',
          secure: false,
          httpOnly: false,
          sameSite: 'lax',
          session: true,
          hostOnly: true,
        },
        {
          domain: 'valid.test',
          name: 'bad\r\nheader',
          value: 'inject',
          path: '/',
          secure: false,
          httpOnly: false,
          sameSite: 'lax',
          session: true,
          hostOnly: true,
        },
        {
          domain: 'valid.test',
          name: 'good_cookie',
          value: 'ok123',
          path: '/',
          secure: false,
          httpOnly: false,
          sameSite: 'lax',
          session: true,
          hostOnly: true,
        },
      ],
      'valid.test',
    );

    expect(imported).toBe(1);
    const cookies = await devA.engine.getSiteCookies('valid.test');
    expect(cookies.map((c) => c.name)).toEqual(['good_cookie']);

    await expect(
      devA.engine.upsertCookie('valid.test', {
        domain: '',
        name: 'no_domain',
        value: 'x',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'lax',
        session: true,
        hostOnly: true,
      }),
    ).rejects.toThrow(/domain/i);

    await expect(
      devA.engine.upsertCookie('valid.test', {
        domain: 'valid.test',
        name: '',
        value: 'x',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'lax',
        session: true,
        hostOnly: true,
      }),
    ).rejects.toThrow(/name/i);
  });

  it('BUG-04: sessionStorageKeyAllowlist uses exact match for rules without trailing "*" wildcard', async () => {
    const { dav, webdav } = setup();
    const ssStoreA: Record<string, string> = {
      auth_jwt: 'yes_wildcard',
      tab_token: 'yes_exact',
      tab_token_extra: 'NO_OVERMATCH',
      tab_token2: 'NO_OVERMATCH_2',
    };
    const ssStoreB: Record<string, string> = {};

    const browserA: SimulatedBrowserDevice & BrowserApiAdapter = Object.assign(new SimulatedBrowserDevice(), {
      async getSessionStorage(origin: string) {
        return {
          available: origin === 'https://app.ss-exact.io',
          items: { ...ssStoreA },
        };
      },
      async applySessionStorage(
        _origin: string,
        mutations: Array<{ key: string; value?: string; deleted?: boolean }>,
      ) {
        for (const m of mutations) {
          if (m.deleted) delete ssStoreA[m.key];
          else ssStoreA[m.key] = m.value ?? '';
        }
        return { applied: true };
      },
    });
    const engineA = new SyncEngine({
      storage: new InMemoryStorageBackend(),
      browser: browserA,
      webdavClientOptions: { fetchImpl: dav.fetchImpl },
      debounceMs: 0,
      refreshCoalesceMs: 0,
      pbkdf2Iterations: 1000,
    });

    const browserB: SimulatedBrowserDevice & BrowserApiAdapter = Object.assign(new SimulatedBrowserDevice(), {
      async getSessionStorage(origin: string) {
        return {
          available: origin === 'https://app.ss-exact.io',
          items: { ...ssStoreB },
        };
      },
      async applySessionStorage(
        _origin: string,
        mutations: Array<{ key: string; value?: string; deleted?: boolean }>,
      ) {
        for (const m of mutations) {
          if (m.deleted) delete ssStoreB[m.key];
          else ssStoreB[m.key] = m.value ?? '';
        }
        return { applied: true };
      },
    });
    const engineB = new SyncEngine({
      storage: new InMemoryStorageBackend(),
      browser: browserB,
      webdavClientOptions: { fetchImpl: dav.fetchImpl },
      debounceMs: 0,
      refreshCoalesceMs: 0,
      pbkdf2Iterations: 1000,
    });

    try {
      browserA.openTab('https://app.ss-exact.io/');
      browserA.seedCookie({ domain: '.ss-exact.io', name: 'sid', value: 's1', secure: true });
      await engineA.saveAndJoinSpace({
        webdav,
        spaceId: SPACE_ID,
        spaceName: SPACE_NAME,
        encryptionPassword: ENC_PASS,
        deviceName: 'Device-A',
      });

      await engineA.upsertSiteRule({
        siteKey: 'ss-exact.io',
        pattern: 'ss-exact.io',
        direction: 'bidirectional',
        syncCookies: true,
        syncLocalStorage: false,
        syncSessionStorage: true,
        sessionStorageKeyAllowlist: ['auth_*', 'tab_token'],
        autoRefresh: false,
        updatedAt: browserA.now(),
      });

      await engineA.reconcileOriginExtendedStorage('https://app.ss-exact.io');
      await engineA.syncNow({ triggerRefresh: false });

      await engineB.saveAndJoinSpace({
        webdav,
        spaceId: SPACE_ID,
        spaceName: SPACE_NAME,
        encryptionPassword: ENC_PASS,
        deviceName: 'Device-B',
      });
      browserB.openTab('https://app.ss-exact.io/');
      await engineB.reconcileOriginExtendedStorage('https://app.ss-exact.io');

      expect(ssStoreB.auth_jwt).toBe('yes_wildcard');
      expect(ssStoreB.tab_token).toBe('yes_exact');
      expect(ssStoreB.tab_token_extra).toBeUndefined();
      expect(ssStoreB.tab_token2).toBeUndefined();
    } finally {
      engineA.dispose();
      engineB.dispose();
    }
  });

  it('BUG-05: Default /SessionMesh rootPath deduplicates overlapping SessionMesh/v1/spaces across WebDAV, S3, and Gist', async () => {
    expect(resolveRootAndSubSegments(['SessionMesh'], ['SessionMesh', 'v1', 'spaces', 'sp_1'])).toEqual({
      effectiveRootSegments: [],
      joinedSegments: ['SessionMesh', 'v1', 'spaces', 'sp_1'],
    });
    expect(resolveRootAndSubSegments(['custom'], ['SessionMesh', 'v1', 'spaces', 'sp_1'])).toEqual({
      effectiveRootSegments: ['custom'],
      joinedSegments: ['custom', 'SessionMesh', 'v1', 'spaces', 'sp_1'],
    });

    const { dav, webdav, harness: h } = setup('/SessionMesh');
    const devA = await h.createDevice('Device-A');

    await devA.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Device-A',
    });

    const allPaths = dav.listAllStoredPaths();
    expect(allPaths.some((p) => p.includes('/SessionMesh/v1/spaces/'))).toBe(true);
    expect(allPaths.some((p) => p.includes('/SessionMesh/SessionMesh/'))).toBe(false);

    // Probing spaces on the same WebDAV config still finds the space cleanly
    const probed = await devA.engine.probeRemoteSpaces(webdav);
    expect(probed.some((s) => s.spaceId === SPACE_ID && s.spaceName === SPACE_NAME)).toBe(true);

    // WebDAVClient direct check with default /SessionMesh + SessionMesh/v1/spaces
    const client = new WebDAVClient(webdav, { fetchImpl: dav.fetchImpl });
    const listRes = await client.propfind('SessionMesh/v1/spaces', 1);
    expect(listRes.some((s) => s.isCollection && s.path.startsWith('/SessionMesh/v1/spaces/'))).toBe(true);
  });

  it('BUG-06: Concurrent conflict auto-decided by authorityMode=primary_device is marked resolved=true', async () => {
    const { webdav, harness: h } = setup();
    const devA = await h.createDevice('Primary-A', { clockOffsetMs: -60_000 });
    const devB = await h.createDevice('Secondary-B', { clockOffsetMs: +60_000 });

    devA.browser.seedCookie({ domain: '.auth.io', name: 'tok', value: 'v0' });
    const joinA = await devA.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Primary-A',
    });
    await devA.engine.setSpaceAuthorityPolicy({
      authorityMode: 'primary_device',
      primaryDeviceId: joinA.deviceId,
    });
    await devB.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Secondary-B',
    });

    devA.browser.setOnline(false);
    devB.browser.setOnline(false);
    await devA.browser.simulateUserCookieSet({ domain: '.auth.io', name: 'tok', value: 'primary_val' });
    await devB.browser.simulateUserCookieSet({ domain: '.auth.io', name: 'tok', value: 'secondary_val' });
    await devA.engine.flushPendingLocalChanges();
    await devB.engine.flushPendingLocalChanges();

    devA.browser.setOnline(true);
    devB.browser.setOnline(true);
    await devB.engine.syncNow({ triggerRefresh: false });
    await devA.engine.syncNow({ triggerRefresh: false });
    await devB.engine.syncNow({ triggerRefresh: false });

    const conflictsA = await devA.engine.getConflicts();
    const conflictsB = await devB.engine.getConflicts();
    expect(conflictsA.filter((c) => !c.resolved)).toHaveLength(0);
    expect(conflictsB.filter((c) => !c.resolved)).toHaveLength(0);
    expect((await devB.engine.getStatusSummary()).unresolvedConflictsCount).toBe(0);
    expect((await devB.engine.getStatusSummary()).status).toBe('SYNCED');
  });

  it('BUG-08: S3 and GitHub Gist HTTP errors report their own provider label instead of hardcoded WebDAV', async () => {
    const s3Err = createHttpStatusError(403, 'putBytes', '/key', undefined, 'S3');
    expect(s3Err.message).toContain('S3');
    expect(s3Err.message).not.toContain('WebDAV');
    expect(s3Err.suggestion).toContain('S3');

    const gistErr = createHttpStatusError(401, 'get_gist', '/gists/123', undefined, 'GitHub Gist');
    expect(gistErr.message).toContain('GitHub Gist');
    expect(gistErr.message).not.toContain('WebDAV');
    expect(gistErr.suggestion).toContain('GitHub Gist');

    // Live adapter fetch 401 test for S3 & Gist
    const s3 = new S3StorageAdapter(
      {
        provider: 's3',
        endpoint: 'https://s3.qa.test',
        region: 'us-east-1',
        bucket: 'qa-bucket',
        accessKeyId: 'bad',
        secretAccessKey: 'bad',
        rootPrefix: '/SessionMesh',
      },
      {
        fetchImpl: async () => new Response('Denied', { status: 403 }),
      },
    );
    await expect(s3.getBytes('SessionMesh/v1/spaces/sp_1/metadata/space.enc')).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/^S3 /),
    });

    const gist = new GitHubGistStorageAdapter(
      {
        provider: 'github_gist',
        personalAccessToken: 'bad_pat',
        gistId: 'g_1',
        rootPrefix: 'SessionMesh',
      },
      {
        fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
      },
    );
    await expect(gist.getBytes('SessionMesh/v1/spaces/sp_1/metadata/space.enc')).rejects.toMatchObject({
      status: 401,
      message: expect.stringMatching(/^GitHub Gist /),
    });
    expect(encodeGistFilename('SessionMesh/v1/spaces/sp_1/metadata/space.enc')).not.toContain('SessionMesh--SessionMesh');
  });

  it('BUG-09: IndexedDB quota exceeded attention item never displays nonsensical "0 KB > N KB"', async () => {
    const { dav, webdav } = setup();
    let simulatedTotalBytes = 82 * 1024;
    const browserA: SimulatedBrowserDevice & BrowserApiAdapter = Object.assign(new SimulatedBrowserDevice(), {
      async getIndexedDbRecords() {
        return {
          available: true,
          quotaExceeded: true,
          totalBytes: simulatedTotalBytes,
          records: [],
          reason: 'max_total_bytes_exceeded',
        };
      },
    });
    const engineA = new SyncEngine({
      storage: new InMemoryStorageBackend(),
      browser: browserA,
      webdavClientOptions: { fetchImpl: dav.fetchImpl },
      debounceMs: 0,
      refreshCoalesceMs: 0,
      pbkdf2Iterations: 1000,
    });

    try {
      browserA.openTab('https://idb-big.io/');
      browserA.seedCookie({ domain: '.idb-big.io', name: 'sid', value: '1', secure: true });
      await engineA.saveAndJoinSpace({
        webdav,
        spaceId: SPACE_ID,
        spaceName: SPACE_NAME,
        encryptionPassword: ENC_PASS,
        deviceName: 'Device-A',
      });

      await engineA.upsertSiteRule({
        siteKey: 'idb-big.io',
        pattern: 'idb-big.io',
        direction: 'bidirectional',
        syncCookies: true,
        syncLocalStorage: false,
        syncSessionStorage: false,
        syncIndexedDb: true,
        indexedDbTargets: [{ dbName: 'BigDb', objectStores: ['blobs'] }],
        indexedDbMaxTotalBytes: 64 * 1024,
        autoRefresh: false,
        updatedAt: browserA.now(),
      });

      await engineA.reconcileOriginExtendedStorage('https://idb-big.io');

      const summary = await engineA.getStatusSummary();
      const quotaAlert = summary.attentionItems.find((i) => i.kind === 'indexeddb_quota_exceeded');
      expect(quotaAlert).toBeDefined();
      expect(quotaAlert?.title).toContain('82 KB > 64 KB');

      // Defense-in-depth: even if legacy bridge reports totalBytes=0 on quotaExceeded, never print "0 KB > 64 KB"
      simulatedTotalBytes = 0;
      await engineA.reconcileOriginExtendedStorage('https://idb-big.io');
      const fallbackSummary = await engineA.getStatusSummary();
      const fallbackAlert = fallbackSummary.attentionItems.find((i) => i.kind === 'indexeddb_quota_exceeded');
      expect(fallbackAlert).toBeDefined();
      expect(fallbackAlert?.title).not.toContain('0 KB >');
      expect(fallbackAlert?.title).toContain('64 KB');
    } finally {
      engineA.dispose();
    }
  });

  it('BUG-10: scrubSensitiveText preserves format hint "smesh://pair/v1." while redacting real pairing/share payloads', () => {
    const hintMsg = '无效的配对码格式，必须以 "smesh://pair/v1." 或 "smesh://pair/v2." 开头';
    expect(scrubSensitiveText(hintMsg)).toBe(hintMsg);

    const shareHintMsg = '请粘贴 smesh://share/v1. 或 smesh://share/... 分享链接';
    expect(scrubSensitiveText(shareHintMsg)).toBe(shareHintMsg);

    const leakedPair = 'Failed with smesh://pair/v2.eyJzdG9yYWdlIjoic2VjcmV0In0= in log';
    expect(scrubSensitiveText(leakedPair)).toBe('Failed with smesh://pair/[REDACTED] in log');

    const leakedShare = 'Copied smesh://share/v1.AbCdEf1234567890-_ token';
    expect(scrubSensitiveText(leakedShare)).toBe('Copied smesh://share/[REDACTED] token');
  });

  it('BUG-11a & BUG-11b: Backend switch creates baseline snapshot (zero missingSeqGaps) and userInitiated syncNow while locked reports SESSION_LOCKED', async () => {
    const { webdav, harness: h } = setup();
    const devA = await h.createDevice('Device-A');

    devA.browser.seedCookie({ domain: '.mig.io', name: 'sid', value: 'v1' });
    await devA.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Device-A',
    });

    // Push a few edits on WebDAV root 1
    await devA.browser.simulateUserCookieSet({ domain: '.mig.io', name: 'sid', value: 'v2' });
    await devA.engine.flushPendingLocalChanges();
    await devA.engine.syncNow({ triggerRefresh: false });

    // Switch to a fresh WebDAV rootPath (simulating migrating to another backend) and push an edit there
    const altWebdav: WebDAVConfig = { ...webdav, rootPath: '/AltBackend' };
    await devA.engine.updateSpaceStorageConfig({ provider: 'webdav', ...altWebdav });
    await devA.browser.simulateUserCookieSet({ domain: '.mig.io', name: 'sid', value: 'v3_alt' });
    await devA.engine.flushPendingLocalChanges();
    await devA.engine.syncNow({ triggerRefresh: false });

    // Switch back to original WebDAV backend and push another edit
    await devA.engine.updateSpaceStorageConfig({ provider: 'webdav', ...webdav });
    await devA.browser.simulateUserCookieSet({ domain: '.mig.io', name: 'sid', value: 'v4_back' });
    await devA.engine.flushPendingLocalChanges();
    await devA.engine.syncNow({ triggerRefresh: false });

    // Integrity check MUST report ok=true and zero missingSeqGaps thanks to baseline snapshot!
    const integrity = await devA.engine.checkIntegrity();
    expect(integrity.ok).toBe(true);
    expect(integrity.missingSeqGaps).toEqual([]);

    // BUG-11b: Lock session -> userInitiated syncNow MUST report explicit SESSION_LOCKED errorCode & message
    await devA.engine.lockSession();
    const lockedSync = await devA.engine.syncNow({ userInitiated: true });
    expect(lockedSync.errorCode).toBe('SESSION_LOCKED');
    expect(lockedSync.errorMessage).toBeTruthy();

    // Background (non-userInitiated) syncNow stays silent with no error
    const bgSync = await devA.engine.syncNow({ userInitiated: false });
    expect(bgSync.errorCode).toBeUndefined();
  });

  it('BUG-12: Revoked/removed/paused/pull_only devices cannot bypass push guards and healthy peers reject revoked peers', async () => {
    const { dav, webdav, harness: h } = setup();
    const devA = await h.createDevice('Admin-A');
    const devB = await h.createDevice('Peer-B');
    const devC = await h.createDevice('Peer-C');

    devA.browser.seedCookie({ domain: '.sec.io', name: 'init', value: 'v1' });
    await devA.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Admin-A',
    });
    const joinB = await devB.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Peer-B',
    });
    const joinC = await devC.engine.saveAndJoinSpace({
      webdav,
      spaceId: SPACE_ID,
      spaceName: SPACE_NAME,
      encryptionPassword: ENC_PASS,
      deviceName: 'Peer-C',
    });
    await devA.engine.syncNow({ triggerRefresh: false });

    // 1. Paused device manual upsertCookie must NOT push to WebDAV
    await devA.engine.setDeviceState(joinC.deviceId, 'paused');
    await devC.engine.syncNow({ triggerRefresh: false });
    expect((await devC.engine.getStatusSummary()).device?.state).toBe('paused');

    const reqBeforePausedUpsert = dav.requestCount;
    await devC.engine.upsertCookie('sec.io', {
      domain: '.sec.io',
      name: 'paused_local_only',
      value: 'should_not_push',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'lax',
      session: false,
      hostOnly: false,
    });
    expect(dav.requestCount).toBe(reqBeforePausedUpsert);
    await devA.engine.syncNow({ triggerRefresh: false });
    expect((await devA.engine.getSiteCookies('sec.io')).some((c) => c.name === 'paused_local_only')).toBe(false);

    // 2. pull_only device manual upsertCookie must NOT push to WebDAV
    await devA.engine.setDeviceState(joinC.deviceId, 'active');
    await devA.engine.upsertDevicePolicy({
      deviceId: joinC.deviceId,
      mode: 'inherit',
      direction: 'pull_only',
      updatedAt: Date.now(),
    });
    await devC.engine.syncNow({ triggerRefresh: false });
    const reqBeforePullOnlyUpsert = dav.requestCount;
    await devC.engine.upsertCookie('sec.io', {
      domain: '.sec.io',
      name: 'pull_only_local',
      value: 'must_stay_local',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'lax',
      session: false,
      hostOnly: false,
    });
    expect(dav.requestCount).toBe(reqBeforePullOnlyUpsert);
    await devA.engine.syncNow({ triggerRefresh: false });
    expect((await devA.engine.getSiteCookies('sec.io')).some((c) => c.name === 'pull_only_local')).toBe(false);

    // 3. Receiver-side Zero-Trust: DevA revokes DevB BEFORE DevB learns it's revoked;
    //    even if DevB uploads a rogue cookie before syncing revocation, DevA MUST reject DevB's events!
    await devA.engine.setDeviceState(joinB.deviceId, 'revoked');
    await devB.engine.upsertCookie('sec.io', {
      domain: '.sec.io',
      name: 'rogue_before_rev_sync',
      value: 'must_be_ignored_by_admin',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'lax',
      session: false,
      hostOnly: false,
    });
    await devA.engine.syncNow({ triggerRefresh: false });
    expect((await devA.engine.getSiteCookies('sec.io')).some((c) => c.name === 'rogue_before_rev_sync')).toBe(false);

    // 4. Sender-side Zero-Trust: DevB pulls revocation -> keys purged, status LOCKED,
    //    upsertCookie / unlockSession rejected with DEVICE_REVOKED, ZERO WebDAV requests!
    await devB.engine.syncNow({ triggerRefresh: false });
    const statusB = await devB.engine.getStatusSummary();
    expect(statusB.device?.state).toBe('revoked');
    expect(statusB.status).toBe('LOCKED');

    const reqBeforeRevokedOps = dav.requestCount;
    await expect(
      devB.engine.upsertCookie('sec.io', {
        domain: '.sec.io',
        name: 'rogue_after_revoke',
        value: 'must_throw_and_never_upload',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'lax',
        session: false,
        hostOnly: false,
      }),
    ).rejects.toThrow(/removed or revoked/i);
    await expect(devB.engine.unlockSession(ENC_PASS)).rejects.toThrow(/移除或吊销/);
    const revSyncRes = await devB.engine.syncNow({ userInitiated: true });
    expect(revSyncRes.errorCode).toBe('DEVICE_REVOKED');
    expect(dav.requestCount).toBe(reqBeforeRevokedOps);
  });
});
