// node --test: verifies video MIME normalization, binary pin uploads, Range streaming, and Codex input filtering.

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import type { PinResponse, Thread } from '@crew/protocol';
import { inputOf } from './engines/codex.ts';
import { attachedText, attachmentNote, normalizeMediaMime, PIN_TYPES, type Runtime } from './runtime.ts';
import { stillNames } from './video-frames.ts';
import { startServer } from './server.ts';

describe('video media normalization and prompts', () => {
  it('normalizes video/x-m4v, quicktime, and extension fallbacks for missing or octet-stream MIME', () => {
    assert.equal(normalizeMediaMime('video/x-m4v', 'clip.m4v'), 'video/mp4');
    assert.equal(normalizeMediaMime('video/quicktime', 'recording.mov'), 'video/quicktime');
    assert.equal(normalizeMediaMime('', 'Screen Recording.MOV'), 'video/quicktime');
    assert.equal(normalizeMediaMime('application/octet-stream', 'demo.mp4'), 'video/mp4');
    assert.equal(normalizeMediaMime('application/octet-stream', 'reel.webm'), 'video/webm');
    assert.equal(normalizeMediaMime('', 'mp4'), '');
    assert.equal(normalizeMediaMime('image/jpg', 'photo.jpg'), 'image/jpeg');
    assert.equal(PIN_TYPES['video/quicktime'], 'mov');
    assert.equal(PIN_TYPES['video/mp4'], 'mp4');
    assert.equal(PIN_TYPES['video/webm'], 'webm');
  });

  it('describes video attachments accurately in attachedText and attachmentNote', () => {
    const vid = { file: 'abc123-demo.mov', name: 'demo.mov', mime: 'video/quicktime', size: 1234 };
    const img = { file: 'def456-shot.png', name: 'shot.png', mime: 'image/png', size: 500 };
    assert.equal(attachedText([vid]), 'See the attached video.');
    assert.equal(attachedText([vid, { ...vid, file: 'xyz-2.mp4' }]), 'See the attached videos.');
    assert.equal(attachedText([vid, img]), 'See the attached files.');
    assert.match(attachmentNote([vid]), /attached a video: attachments\/abc123-demo\.mov \(video\)/);
    assert.match(attachmentNote([vid, img]), /attached 2 files: attachments\/abc123-demo\.mov \(video\), attachments\/def456-shot\.png/);
    // Without stills the agent is told it cannot see the video, rather than to "look at" it.
    assert.match(attachmentNote([vid]), /no stills of it, so you cannot see what it shows/);
  });

  it('names video stills so the agent looks at those instead of the video', () => {
    const vid = { file: 'abc123-demo.mov', name: 'demo.mov', mime: 'video/quicktime', size: 1234 };
    const other = { ...vid, file: 'def456-clip.mp4', mime: 'video/mp4' };
    assert.deepEqual(stillNames('abc123-demo.mov').slice(0, 2), ['abc123-demo-still-1.jpg', 'abc123-demo-still-2.jpg']);
    const stills = { [vid.file]: stillNames(vid.file) };
    const note = attachmentNote([vid], stills);
    assert.match(note, /attachments\/abc123-demo\.mov \(video; stills: attachments\/abc123-demo-still-1\.jpg, /);
    assert.match(note, /You cannot play a video: its stills are frames spread evenly over it, in order\./);
    assert.doesNotMatch(note, /ask the owner/);
    // One with stills, one without: both are explained.
    const mixed = attachmentNote([vid, other], stills);
    assert.match(mixed, /attachments\/def456-clip\.mp4 \(video\)/);
    assert.match(mixed, /A video without stills cannot be seen/);
  });

  it('excludes videos and PDFs from Codex localImage inputs while keeping images', () => {
    const out = inputOf('Check these', [
      '/tmp/a/photo.png',
      '/tmp/a/clip.mp4',
      '/tmp/a/screen.MOV',
      '/tmp/a/reel.webm',
      '/tmp/a/brief.pdf',
      '/tmp/a/cover.WEBP',
    ]);
    assert.deepEqual(out, [
      { type: 'text', text: 'Check these', text_elements: [] },
      { type: 'localImage', path: '/tmp/a/photo.png' },
      { type: 'localImage', path: '/tmp/a/cover.WEBP' },
    ]);
  });
});

describe('HTTP binary pin upload and Range media streaming', () => {
  it('accepts raw binary video pins (.mov, .mp4) and streams attachment byte ranges', async () => {
    const files = new Map<string, { mime: string; data: Buffer }>();
    const pinCalls: Array<{ board?: string; mime?: string; name?: string; size?: number; url?: string }> = [];
    const board: Thread = {
      id: 't_board1',
      title: 'Video Moodboard',
      status: 'idle',
      rootSessionId: 's_1',
      createdAt: 1,
      updatedAt: 2,
      archived: false,
      roles: ['gm'],
      statusText: '',
      benched: [],
      usage: { costUsd: 0, inputTokens: 0, outputTokens: 0 },
      board: true,
    };
    const stubRuntime = {
      subscribe: () => () => {},
      canSee: (id: string) => id === board.id,
      isDm: () => false,
      async pin(req: { board?: string; source?: { url?: string }; raw?: { data: Buffer; mime: string; name?: string } }): Promise<PinResponse> {
        assert.ok(req.raw);
        pinCalls.push({ board: req.board, mime: req.raw.mime, name: req.raw.name, size: req.raw.data.length, url: req.source?.url });
        const ext = PIN_TYPES[req.raw.mime] ?? 'bin';
        const file = `aaaaaa-clip.${ext}`;
        files.set(`${board.id}/${file}`, { mime: req.raw.mime, data: req.raw.data });
        return {
          board,
          pin: { file, name: req.raw.name ?? file, mime: req.raw.mime, size: req.raw.data.length, source: req.source },
        };
      },
      attachmentFile(threadId: string, file: string) {
        return files.get(`${threadId}/${file}`);
      },
    } as unknown as Runtime;

    const token = 'test-token-for-video-pins-1234567890';
    const server = await startServer(stubRuntime, { port: 0, token });
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: `Bearer ${token}` };

    try {
      // 1. Raw binary .mov upload (using application/octet-stream to test extension inference)
      const movBytes = Buffer.from('0123456789abcdef-quicktime-video-payload');
      const source = JSON.stringify({ url: 'https://example.com/reel.mov' });
      const res = await fetch(
        `${base}/api/pins?board=${board.id}&name=${encodeURIComponent('Screen Recording.mov')}&source=${encodeURIComponent(source)}`,
        {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/octet-stream' },
          body: movBytes,
        },
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as PinResponse;
      assert.equal(body.pin.mime, 'video/quicktime');
      assert.equal(body.pin.size, movBytes.length);
      assert.equal(pinCalls[0]?.url, 'https://example.com/reel.mov');

      // 2. Reject unsupported MIME before buffering
      const bad = await fetch(`${base}/api/pins?board=${board.id}&name=archive.zip`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/zip' },
        body: Buffer.from('PK\x03\x04'),
      });
      assert.equal(bad.status, 400);

      // 3. Full GET includes Accept-Ranges: bytes
      const full = await fetch(`${base}/api/attachments/${board.id}/${body.pin.file}`, { headers: auth });
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('accept-ranges'), 'bytes');
      assert.equal(full.headers.get('content-type'), 'video/quicktime');
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), movBytes);

      // 4. Partial byte Range request returns 206 Partial Content
      const partial = await fetch(`${base}/api/attachments/${board.id}/${body.pin.file}`, {
        headers: { ...auth, range: 'bytes=0-9' },
      });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers.get('content-range'), `bytes 0-9/${movBytes.length}`);
      assert.equal(await partial.text(), '0123456789');

      // 5. Out-of-bounds Range returns 416
      const oob = await fetch(`${base}/api/attachments/${board.id}/${body.pin.file}`, {
        headers: { ...auth, range: 'bytes=9999-10000' },
      });
      assert.equal(oob.status, 416);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
