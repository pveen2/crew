import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildAntigravityPermissions, hasToolError, infoText } from './antigravity.ts';
import type { McpServerSpec } from './types.ts';

const spec = (allowTools?: string[]): McpServerSpec => ({
  command: 'node',
  args: [],
  env: {},
  secretEnv: {},
  toolTimeoutSec: 30,
  approve: 'read-only',
  ...(allowTools ? { allowTools } : {}),
});

describe('Antigravity permissions', () => {
  it('allows session MCP schemas and step outputs while denying credentials, logs, and other servers', () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-agy-perm-'));
    try {
      const antigravityDir = join(root, 'engines', 'antigravity');
      const antigravityHome = join(antigravityDir, 'home');
      const appData = join(antigravityHome, '.gemini', 'antigravity-cli');
      mkdirSync(join(appData, 'mcp', 'meta'), { recursive: true });
      mkdirSync(join(appData, 'mcp', 'other'), { recursive: true });
      mkdirSync(join(appData, 'brain', 'prior-conv-1', '.system_generated', 'steps', '1'), { recursive: true });
      mkdirSync(join(appData, 'conversations'), { recursive: true });
      writeFileSync(join(appData, 'antigravity-oauth-token.bak'), 'secret');
      writeFileSync(join(appData, 'custom-secret.json'), 'secret');

      const workdir = join(root, 'sessions', 't1', 'gm');
      const { allow, deny } = buildAntigravityPermissions({
        workdir,
        permissions: 'read-only',
        webAccess: false,
        denyPaths: [antigravityDir, join(root, 'db.sqlite')],
        mcpServers: {
          meta: spec(['meta_find', 'meta_call']),
          crew: spec(),
        },
        resumeId: null,
        antigravityHome,
        sharedHome: false,
      });

      assert.ok(allow.includes(`read_file(${workdir})`));
      assert.ok(allow.includes(`read_file(${join(appData, 'mcp', 'meta')})`));
      assert.ok(allow.includes(`read_file(${join(appData, 'mcp', 'crew')})`));
      assert.ok(allow.includes(`read_file(${join(appData, 'brain', '*', '.system_generated', 'steps')})`));

      // Entire engine dir stays non-writable and is NOT blanket-denied for read_file.
      assert.ok(deny.includes(`write_file(${antigravityDir})`));
      assert.ok(!deny.includes(`read_file(${antigravityDir})`));
      // Sensitive siblings and other MCP servers stay explicitly denied.
      assert.ok(deny.includes(`read_file(${join(antigravityHome, 'Library')})`));
      assert.ok(deny.includes(`read_file(${join(antigravityHome, '.gemini', 'config')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'settings.json')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'conversations')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'antigravity-oauth-token.bak')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'antigravity-oauth-token*')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'custom-secret.json')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'mcp', 'other')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'brain', 'prior-conv-1')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'brain', '*', '.system_generated', 'logs')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'brain', '*', 'scratch')})`));
      // Unrelated deny paths still get both read and write deny rules.
      assert.ok(deny.includes(`read_file(${join(root, 'db.sqlite')})`));
      assert.ok(deny.includes(`write_file(${join(root, 'db.sqlite')})`));
      assert.ok(deny.includes('read_url(*)'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scopes step output reads to resumeId on resumed turns and denies other conversations', () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-agy-resume-'));
    try {
      const antigravityDir = join(root, 'engines', 'antigravity');
      const antigravityHome = join(antigravityDir, 'home');
      const appData = join(antigravityHome, '.gemini', 'antigravity-cli');
      mkdirSync(join(appData, 'brain', 'conv-1234'), { recursive: true });
      mkdirSync(join(appData, 'brain', 'conv-other'), { recursive: true });

      const { allow, deny } = buildAntigravityPermissions({
        workdir: join(root, 'workdir'),
        permissions: 'read-only',
        webAccess: false,
        denyPaths: [antigravityDir],
        mcpServers: {},
        resumeId: 'conv-1234',
        antigravityHome,
        sharedHome: false,
      });

      assert.ok(allow.includes(`read_file(${join(appData, 'brain', 'conv-1234', '.system_generated', 'steps')})`));
      assert.ok(!allow.includes(`read_file(${join(appData, 'brain', '*', '.system_generated', 'steps')})`));
      assert.ok(deny.includes(`read_file(${join(appData, 'brain', 'conv-other')})`));
      assert.ok(!deny.includes(`read_file(${join(appData, 'brain', 'conv-1234')})`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps brain/ denied for webAccess agents while still allowing session MCP schemas', () => {
    const root = '/tmp/crew-agy-web';
    const antigravityDir = join(root, 'engines', 'antigravity');
    const antigravityHome = join(antigravityDir, 'home');
    const appData = join(antigravityHome, '.gemini', 'antigravity-cli');

    const { allow, deny } = buildAntigravityPermissions({
      workdir: join(root, 'workdir'),
      permissions: 'read-only',
      webAccess: true,
      denyPaths: [antigravityDir],
      mcpServers: { meta: spec() },
      resumeId: null,
      antigravityHome,
      sharedHome: false,
    });

    assert.ok(allow.includes(`read_file(${join(appData, 'mcp', 'meta')})`));
    assert.ok(!allow.some((r) => r.includes('brain')));
    assert.ok(deny.includes(`read_file(${join(appData, 'brain')})`));
    assert.ok(!deny.includes('read_url(*)'));
  });

  it('denies the entire engine dir when sharedHome is enabled', () => {
    const root = '/tmp/crew-agy-shared';
    const antigravityDir = join(root, 'engines', 'antigravity');
    const antigravityHome = join(antigravityDir, 'home');

    const { allow, deny } = buildAntigravityPermissions({
      workdir: join(root, 'workdir'),
      permissions: 'read-only',
      webAccess: false,
      denyPaths: [antigravityDir],
      mcpServers: { meta: spec() },
      resumeId: null,
      antigravityHome,
      sharedHome: true,
    });

    assert.ok(deny.includes(`read_file(${antigravityDir})`));
    assert.ok(!allow.some((r) => r.includes('antigravity-cli')));
  });
});

describe('Antigravity infoText and hasToolError', () => {
  it('detects tool_info.error even on DONE steps and extracts error messages cleanly', () => {
    const errInfo = { name: 'read_file', parameters: { Path: '/x' }, error: { type: 'TOOL_ERROR', message: 'Permission denied' } };
    assert.equal(hasToolError(errInfo), true);
    assert.equal(hasToolError({ name: 'read_file', output: 'ok' }), false);
    assert.equal(infoText(errInfo), 'Permission denied');
  });

  it('uses fallback preview or placeholder when MCP output was truncated', () => {
    const truncated = { name: 'call_mcp_tool', parameters: { ServerName: 'meta', ToolName: 'meta_find', Arguments: { query: 'ads' } } };
    assert.equal(infoText(truncated, () => '[{"tool":"ads_get_ad_entities"}]'), '[{"tool":"ads_get_ad_entities"}]');
    assert.equal(infoText(truncated, () => null), '(output truncated)');
  });
});
