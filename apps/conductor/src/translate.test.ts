// node --test: what an agent is told about Crew's built-in Create.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LoadedAgent, LoadedCrew } from '@crew/sdk/load';
import { instructionsMarkdown } from './translate.ts';

const agent = { name: 'producer', label: 'Creative producer', isLead: false, permissions: 'read-only', instructions: 'Make images in Studio.', connections: {}, skills: [] } as unknown as LoadedAgent;
const crew = { rules: '', agents: { producer: agent }, config: {} } as unknown as LoadedCrew;

describe('instructions about Create', () => {
  it('sends image work to the built-in Create tools, ahead of an outside studio, when the server can make images', () => {
    const md = instructionsMarkdown({ crew, agent, engine: 'claude-code', workdir: '/tmp/x', canDelegate: false, hasMedia: true, hasVideo: true });
    assert.match(md, /Images and videos are made here, in Crew's built-in Create: `generate_image`/);
    assert.match(md, /They come before any other image studio, connection or tool your instructions name/);
    assert.match(md, /Never send the owner to another app or site to make or see images/);
    assert.match(md, /a video from an image/);
  });

  it('says nothing about Create when the server has no image model', () => {
    const md = instructionsMarkdown({ crew, agent, engine: 'claude-code', workdir: '/tmp/x', canDelegate: false });
    assert.doesNotMatch(md, /generate_image/);
  });
});
