// The `crew` MCP server. Every CLI starts one per session (stdio). It offers
// the same tools on all engines and forwards Crew's own tools to the
// conductor over local HTTP:
//
//   <subagent>(message)             lead only: one tool per agent/subagents/<name>, e.g. store_manager
//   ask_owner(question, options?)   ask the owner one question, with clickable answers
//   show_preview(title, artifactId | content)   show a document to the owner
//   save_artifact(title, content)   optional: store long work, get an id back
//   read_artifact(id)               read an artifact from this thread
//   list_designs, create_design, get_design, put_design_frames, delete_design_frames, render_design
//                                   designs of HTML frames the owner sees live (design-tools.ts)
//   theme_preview()                 permissions 'code': push repo/ to the store's development theme
//   code_review(focus?)             permissions 'code': a reviewer from another vendor checks the branch
//   open_pull_request(title, body)  permissions 'code': commit, push the branch, open or update its PR
//   close_pull_request(reason)      permissions 'code': close the branch's open PR
//
// plus the agent's own tools/<name>.ts, executed here in this process after
// the conductor has checked the agent's approval policy.

import { request } from 'node:http';
import { pathToFileURL } from 'node:url';
import { basename } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { ToolDefinition } from '@crew/sdk/define';
import { resolveTeamImportsFrom } from '@crew/sdk/resolve';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`crew bridge: ${name} is not set`);
  return v;
};

const CONDUCTOR = env('CREW_URL');
const SESSION_ID = env('CREW_SESSION_ID');
const THREAD_ID = env('CREW_THREAD_ID');
const AGENT = env('CREW_AGENT');
const BRIDGE_TOKEN = env('CREW_BRIDGE_TOKEN');
/** permissions 'code': the agent has a checkout in repo/ and the tools below. */
const CAN_CODE = process.env.CREW_CAN_CODE === '1';
const HAS_THEME = process.env.CREW_HAS_THEME === '1';
const HAS_MEDIA = process.env.CREW_HAS_MEDIA === '1';
const HAS_VIDEO = process.env.CREW_HAS_VIDEO === '1';
/** Crew's design tools, and how to write a frame with this team's kit. */
const HAS_DESIGNS = process.env.CREW_HAS_DESIGNS === '1';
const DESIGN_GUIDE = process.env.CREW_DESIGN_GUIDE ?? '';
// Team tools may import Crew's packages without their repo installing them.
resolveTeamImportsFrom(import.meta.url);

const TOOL_FILES = JSON.parse(process.env.CREW_TOOL_FILES ?? '[]') as string[];
const SUBAGENTS = JSON.parse(process.env.CREW_SUBAGENTS ?? '[]') as Array<{ tool: string; name: string; label: string; description: string }>;
/** The team's names here (its tools/*.ts and specialists): one of Crew's Create tools with the same name is left out. */
const TEAM_NAMES = new Set([...TOOL_FILES.map((f) => basename(f, '.ts')), ...SUBAGENTS.map((s) => s.tool)]);

interface ToolImage {
  data: string;
  mimeType: string;
}

interface ToolResponse {
  text: string;
  images?: ToolImage[];
}

/**
 * POST to the conductor without any client-side timeout: a specialist or an approval may take many
 * minutes. `signal`: the MCP client cancelled this call; the request is dropped, and the conductor
 * stops what it was doing for it (a Create call included).
 */
function call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResponse> {
  const body = JSON.stringify({ sessionId: SESSION_ID, tool, args });
  const url = new URL('/internal/tool', CONDUCTOR);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-crew-bridge': BRIDGE_TOKEN,
        },
        ...(signal ? { signal } : {}),
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (data += c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data) as { text?: string; images?: ToolImage[]; error?: string };
            if (res.statusCode !== 200 || parsed.error) reject(new Error(parsed.error ?? `conductor returned ${res.statusCode}`));
            else resolve({ text: parsed.text ?? '', ...(parsed.images?.length ? { images: parsed.images } : {}) });
          } catch {
            reject(new Error(`conductor returned ${res.statusCode}: ${data.slice(0, 300)}`));
          }
        });
      },
    );
    req.setTimeout(0);
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * How an HTML document should be written. The app adds Crew's look (packages/ui/src/document.css)
 * and turns attachments/ image paths into the images; keep this in step with that file.
 */
const HTML_GUIDE =
  'html gets the Crew look automatically: plain semantic HTML, no fonts, colours or scripts of your own (unless it is a mock-up). ' +
  'Cards: <div class="crew-grid"> of <div class="crew-card">, each a <div class="crew-card-media"> (4:5; add crew-card-media--square, --story, --wide or --contain) ' +
  'and a <div class="crew-card-body">. Images: https URLs or <img src="attachments/<file>">.';

const VISUAL_GUIDE =
  'display "inline" (html only) puts a visual in the thread itself, at full width: a mock-up, options side by side, a chart, a before/after. ' +
  'Keep it to a screen or two with little text (long writing is a document, in the panel). It follows the owner\'s light or dark mode; ' +
  'draw your own surfaces only inside a mock-up. Charts are inline <svg> with fixed pixel sizes, a title and labelled axes.';

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const reply = (res: ToolResponse) => ({
  content: [
    ...(res.images ?? []).map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })),
    { type: 'text' as const, text: res.text },
  ],
});
const fail = (err: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: String((err as Error)?.message ?? err) }] });

/** Forward a Crew tool to the conductor. */
function forward(tool: string) {
  return async (args: Record<string, unknown>, extra?: { signal?: AbortSignal }) => {
    try {
      return reply(await call(tool, args, extra?.signal));
    } catch (err) {
      return fail(err);
    }
  };
}

const server = new McpServer({ name: 'crew', version: '0.2.0' });
const local = { readOnlyHint: true, openWorldHint: false };

/**
 * Every tool goes through here. The MCP SDK throws on a second tool of one name, which would stop
 * the whole bridge: the first one registered keeps the name, a later one is left out with a warning.
 */
const registered = new Set<string>();
const register: typeof server.registerTool = ((name: string, config: never, cb: never) => {
  if (registered.has(name)) {
    console.error(`crew bridge: two tools are named "${name}"; the second one is left out.`);
    return undefined;
  }
  registered.add(name);
  return server.registerTool(name, config, cb);
}) as typeof server.registerTool;

for (const sub of SUBAGENTS) {
  register(
    sub.tool,
    {
      description: `Call the ${sub.label}: ${sub.description}`,
      inputSchema: { message: z.string().min(1).describe('Self-contained brief: they see only this message. Their final message comes back to you.') },
      annotations: local,
    },
    forward(sub.tool),
  );
}

register(
  'ask_owner',
  {
    description:
      "Ask the owner one question only they can answer (a decision, missing information, permission). It shows as a card in the thread, and the thread is marked as waiting on the owner. " +
      'Ask only when the likely readings lead to different work, or the choice costs money or cannot be undone; otherwise act on the likeliest reading and state the assumption. ' +
      'One question per call, one short sentence (under 240 characters, one question mark); a question with choices written into its text, or a second question, is refused. When the answer is one of a few choices, pass them as options: the owner answers with one click, and can still type something else, so never add an "Other" option. ' +
      'Put the option you would pick in recommended. Set multiSelect when more than one option can apply. After calling this, end your turn without restating the question; the answer arrives as a new message.',
    inputSchema: {
      question: z.string().min(1).describe('One short question. No numbered list of choices: put those in options.'),
      options: z
        .array(
          z.object({
            label: z.string().min(1).max(80).describe('The answer as the owner would say it, a few words. Sent back to you as their reply.'),
            detail: z.string().max(160).optional().describe('One short line: a cost, a consequence, what you would do.'),
          }),
        )
        .min(2)
        .max(4)
        .optional(),
      recommended: z.number().int().min(0).max(3).optional().describe('Index of the option you would pick.'),
      multiSelect: z.boolean().optional().describe('The owner may pick several options; their answer lists each one.'),
    },
    annotations: local,
  },
  forward('ask_owner'),
);

register(
  'show_preview',
  {
    description:
      "Show a document in the owner's preview panel: an end product, or a document the owner asked for. Not for answers to questions; " +
      'those go in your chat reply. Pass artifactId to show an artifact as it is, or content (any length) for a document you write yourself. Markdown by default; html for layouts and for anything with images (Markdown shows no images). ' +
      'Keep your chat reply short and refer to the preview.\n\n' +
      HTML_GUIDE +
      '\n\n' +
      VISUAL_GUIDE,
    inputSchema: {
      title: z.string().optional().describe('Defaults to the artifact title'),
      artifactId: z.string().optional(),
      content: z.string().optional(),
      format: z.enum(['markdown', 'html']).optional(),
      display: z.enum(['panel', 'inline']).optional().describe('inline: draw an html visual in the thread itself. Default panel.'),
    },
    annotations: local,
  },
  forward('show_preview'),
);

register(
  'save_artifact',
  {
    description: 'Optional: save long work as an artifact. Returns an id for show_preview or a colleague. Markdown by default; html as in show_preview.',
    inputSchema: {
      title: z.string().min(1),
      content: z.string().min(1),
      format: z.enum(['markdown', 'html']).optional(),
    },
    annotations: local,
  },
  forward('save_artifact'),
);

register(
  'list_docs',
  {
    description:
      'List the docs the owner was shown in this thread (newest first) with their artifact id and whether the owner APPROVED them. ' +
      'Use it before building on earlier work: start from the latest version (or one marked approved) and read it with read_artifact.',
    inputSchema: {},
    annotations: local,
  },
  forward('list_docs'),
);

register(
  'read_artifact',
  {
    description: 'Read an artifact from this thread by id (for example one a colleague saved).',
    inputSchema: { id: z.string().min(1) },
    annotations: local,
  },
  forward('read_artifact'),
);

/** Register one of Crew's Create tools unless the team has that name (its tool or specialist wins). */
const registerUnlessTeamHas: typeof server.registerTool = ((name: string, config: never, cb: never) => {
  if (TEAM_NAMES.has(name)) {
    console.error(`crew bridge: the team's own "${name}" replaces Crew's.`);
    return undefined;
  }
  return register(name, config, cb);
}) as typeof server.registerTool;

if (HAS_MEDIA) {
  registerUnlessTeamHas(
    'list_create_options',
    {
      description:
        "List Crew's built-in Create options: available image models (and the default), whether video is enabled, saved model references (@slug), Shopify products (@handle, packshots, size/format), and recent Create outputs in this thread.",
      inputSchema: {
        productQuery: z.string().max(200).optional().describe('Optional filter for Shopify products (matches title or handle).'),
        includeRecent: z.boolean().optional().describe('Also include the latest global Create items outside this thread.'),
      },
      annotations: local,
    },
    forward('list_create_options'),
  );

  registerUnlessTeamHas(
    'generate_image',
    {
      description:
        "Generate new images or edit an existing image directly in Crew's built-in Create (not an external Studio). " +
        'To edit an existing photo while preserving everything else (background, lighting, composition), pass it in `source` ("attachments/<file>", "drafts/<path>", or a Create id "m_..."). ' +
        'Pass style/supporting images in `references`, Shopify products in `products` ("@handle", handle, or product GID — automatically attaches verified packshots and dimensions), and saved Crew models in `models` ("@slug", slug, or "mod_..."). ' +
        'Costs money: asks the owner first unless they allowed it for this thread. ' +
        'Results appear live in this thread and in Crew Create, are copied into attachments/, and are returned inline so you can inspect them before replying.',
      inputSchema: {
        prompt: z.string().min(1).max(4000).describe('Full prompt or edit instructions.'),
        source: z.string().max(400).optional().describe('Existing image to edit: "attachments/<file>", "drafts/<path>", or Create id "m_...". Preserves everything the prompt does not change.'),
        references: z.array(z.string().min(1).max(400)).max(10).optional().describe('Additional reference/style images ("attachments/<file>", "drafts/<path>", or "m_...").'),
        products: z.array(z.string().min(1).max(200)).max(8).optional().describe('Shopify products by "@handle", handle, or GID (adds official packshots and verified packaging facts).'),
        models: z.array(z.string().min(1).max(200)).max(8).optional().describe('Saved Crew model references by "@slug", slug, or "mod_..." id (adds approved identity/turnaround sheets).'),
        aspectRatio: z.enum(['4:5', '1:1', '2:3', '9:16', '16:9']).optional().describe('Output aspect ratio. Default "4:5". Match the source ratio when editing unless asked to reframe.'),
        imageSize: z.enum(['1K', '2K', '4K']).optional().describe('Output resolution. Default "1K".'),
        count: z.number().int().min(1).max(4).optional().describe('Number of variants, 1 to 4. Default 1.'),
        model: z.string().max(200).optional().describe('Image model id from list_create_options. Leave out for the default.'),
      },
    },
    forward('generate_image'),
  );

  registerUnlessTeamHas(
    'derive_media',
    {
      description:
        "Derive new media in Crew's built-in Create from an existing Create item (m_...): " +
        (HAS_VIDEO
          ? '4 natural `variations`, a 4K `upscale`, an image-to-`video`, or `video-change` / `video-upscale` on a Create video. '
          : '4 natural `variations` or a 4K `upscale` of a Create image (video is not configured on this server). ') +
        'Costs money: asks the owner first unless they allowed it for this thread. Results appear live in this thread and in Create, and are copied into attachments/.',
      inputSchema: {
        mediaId: z.string().min(1).max(100).describe('Create item id (m_...) to work from.'),
        task: z.enum(['variations', 'upscale', 'video', 'video-change', 'video-upscale']).describe('What to make from mediaId.'),
        prompt: z.string().max(4000).optional().describe('Direction or change instructions (required for video-change; recommended for video; optional for variations/upscale).'),
        model: z.string().max(200).optional().describe('Image model id for variations/upscale (defaults to the source image model).'),
        aspectRatio: z.enum(['9:16', '16:9']).optional().describe('For task "video": 9:16 or 16:9.'),
        durationSeconds: z.number().int().min(4).max(10).optional().describe('For task "video": 4, 6, 8, or 10 seconds. Default 6.'),
        sound: z.boolean().optional().describe('For task "video": generate audio. Default false.'),
        resolution: z.enum(['1080p', '4k']).optional().describe('For task "video-upscale": 1080p or 4k. Default 1080p.'),
      },
    },
    forward('derive_media'),
  );

  registerUnlessTeamHas(
    'inspect_media',
    {
      description: 'Inspect an existing Create image by its m_... id: returns the image inline so you can check fidelity, text, packaging or artifacts, and ensures it is available in attachments/.',
      inputSchema: {
        mediaId: z.string().min(1).max(100).describe('Create item id (m_...).'),
      },
      annotations: local,
    },
    forward('inspect_media'),
  );
}

if (HAS_DESIGNS) {
  const designRef = z.string().min(1).max(200).describe('The design: its id from list_designs.');
  const frameKey = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(80).describe('Stable id of the frame inside the design, e.g. "spring-story".');
  registerUnlessTeamHas(
    'list_designs',
    {
      description: "List designs: this thread's first, then the team's others, with their ids and frame counts.",
      inputSchema: {},
      annotations: local,
    },
    forward('list_designs'),
  );
  registerUnlessTeamHas(
    'create_design',
    {
      description: `Make an empty design in this thread and get its id. The owner sees it in this thread and in Designs. ${DESIGN_GUIDE}`,
      inputSchema: { title: z.string().min(1).max(120).describe('e.g. "Spring launch ads".') },
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
    },
    forward('create_design'),
  );
  registerUnlessTeamHas(
    'get_design',
    {
      description:
        "Get a design's frames with their html and who last changed them (updatedBy \"owner\": the owner's edits). Read it before you change frames, so you build on the owner's edits instead of overwriting them. " +
        'With saveTo (a folder in drafts/), each frame is written there as a page that opens on its own (with kit/ and assets/ beside it) instead of returning html: edit those files, then put them back with put_design_frames { file }. ' +
        'saveTo overwrites what is already in that folder under the same names (<key>.html for each frame, kit/, assets/): save to a new folder to keep earlier pages. ' +
        'With keys, only those frames are given (or saved), and only they count as read: put_design_frames still asks you to read any other frame the owner edited before you change it.',
      inputSchema: {
        design: designRef,
        saveTo: z.string().max(300).optional().describe('A folder in drafts/, e.g. "drafts/spring-ads". Overwrites pages of the same name there. Only for agents with a drafts/ folder.'),
        keys: z.array(frameKey).min(1).max(200).optional().describe('Only these frames. Default: every frame.'),
      },
      // Not read-only: with saveTo it writes, and overwrites, files in drafts/.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    forward('get_design'),
  );
  registerUnlessTeamHas(
    'put_design_frames',
    {
      description:
        'Add frames to a design, or replace frames with the same key (a replaced frame keeps its place on the board, a new one goes at the end of its row). The owner sees the change live. ' +
        'Each frame is html (body content only) or a file: a page in drafts/ (a whole document is fine: its <style> blocks and body are kept, scripts and the kit stylesheet link dropped). ' +
        'Images the html names by a path in drafts/ or attachments/ are stored with the design automatically; https images stay links. ' +
        'Without design, pass a title to make a new design in this thread. Refuses to overwrite a frame the owner edited since you last read it: get_design first. ' +
        DESIGN_GUIDE,
      inputSchema: {
        design: designRef.optional(),
        title: z.string().min(1).max(120).optional().describe('Make a new design with this title (when no design is given).'),
        frames: z
          .array(
            z.object({
              key: frameKey.optional().describe('Required unless the file is a page get_design saved.'),
              row: z.string().min(1).max(80).optional().describe('Row label; frames with the same row line up, e.g. "Story 1080×1920".'),
              title: z.string().min(1).max(120).optional().describe('Defaults to the page <title>.'),
              width: z.number().int().min(64).max(4096).optional(),
              height: z.number().int().min(64).max(10000).optional().describe('A page mockup is one long frame.'),
              html: z.string().max(200000).optional().describe('Body content: a <style> block, then the markup.'),
              file: z.string().max(300).optional().describe('A page in drafts/, e.g. "drafts/spring-ads/story.html", instead of html.'),
            }),
          )
          .min(1)
          .max(30),
      },
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
    },
    forward('put_design_frames'),
  );
  registerUnlessTeamHas(
    'delete_design_frames',
    {
      description: 'Take frames off a design by key.',
      inputSchema: { design: designRef, keys: z.array(frameKey).min(1).max(120) },
      annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true, idempotentHint: true },
    },
    forward('delete_design_frames'),
  );
  registerUnlessTeamHas(
    'render_design',
    {
      description:
        "Render frames to images at their exact size with the kit's fonts, and look at them (up to 4 shown inline; big frames shown smaller). Full-size PNGs are saved in attachments/. " +
        'Check every frame you made this way before you say it is done; render again only the frames you fixed.',
      inputSchema: {
        design: designRef,
        keys: z.array(frameKey).min(1).max(8).optional().describe('Default: every frame (at most 8).'),
      },
      // Not read-only: it saves PNGs in attachments/. Open world: with web access it fetches the
      // frames' images from the web. Saving the same render again writes the same file.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    forward('render_design'),
  );
}

if (CAN_CODE) {
  if (HAS_THEME) {
    register(
      'theme_preview',
      {
        description:
          "Push the theme in your checkout (repo/, including changes you have not committed) to the store's development theme, and get its preview link and theme editor link. " +
          'It is never the live theme. There is one development theme, so the link shows whichever branch was pushed last: push again right before you share a link. ' +
          'Takes a minute or two. Look at the result in the preview yourself before you report it. ' +
          'Whenever you share the preview link, share the theme editor link with it.',
        inputSchema: {
          path: z
            .string()
            .max(500)
            .optional()
            .describe('The storefront page your change shows on, so both links open there, e.g. /products/wakey-mask or /pages/contact?view=landing (an alternate template).'),
        },
      },
      forward('theme_preview'),
    );
  }
  register(
    'code_review',
    {
      description:
        'A reviewer model from another vendor reads your changes against the base branch (uncommitted ones included) and the repo, and reports real problems with file:line. ' +
        'open_pull_request refuses changes this has not reviewed: run it on your final changes, fix what it finds, and again after every fix. Takes a few minutes. ' +
        'If it fails, do not work around it: tell the owner its error.',
      inputSchema: { focus: z.string().max(1000).optional().describe('Anything the reviewer should look at closely: a risky part, an edge case.') },
    },
    forward('code_review'),
  );
  register(
    'open_pull_request',
    {
      description:
        'Commit all your changes in repo/, push your branch and open a pull request into the base branch, or update the one already open for this branch. ' +
        "The owner sees the new pull request in the thread, reviews it and merges it; you cannot merge. Returns the link.",
      inputSchema: {
        title: z.string().min(5).max(120).describe('What the change does, in plain words. Example: "Show free-shipping threshold per market".'),
        body: z
          .string()
          .min(20)
          .describe('Markdown: why, what changed, the preview link, what you checked (checks, review) and what the owner should test.'),
        commitMessage: z.string().max(500).optional().describe('Defaults to the title.'),
      },
    },
    forward('open_pull_request'),
  );
  register(
    'close_pull_request',
    {
      description:
        "Close your branch's open pull request, with a comment saying why. Only that one: you cannot close other pull requests. " +
        'Use it when the owner asks, or to replace a pull request that should not be merged. The branch stays; open_pull_request then opens a new pull request from it.',
      inputSchema: { reason: z.string().min(5).max(500).describe('Why the pull request is being closed, for the comment on GitHub.') },
    },
    forward('close_pull_request'),
  );
}

for (const file of TOOL_FILES) {
  const mod = (await import(pathToFileURL(file).href)) as { default: ToolDefinition };
  const def = mod.default;
  const name = basename(file, '.ts');
  register(name, { description: def.description, inputSchema: def.inputSchema.shape }, async (input: Record<string, unknown>, extra?: { signal?: AbortSignal }) => {
    try {
      // The conductor applies the agent's approval policy; it may wait for the owner or refuse.
      await call('approve', { tool: name, input }, extra?.signal);
      const out = await def.execute(input as never, { agent: AGENT, sessionId: SESSION_ID, threadId: THREAD_ID });
      return text(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
    } catch (err) {
      return fail(err);
    }
  });
}

await server.connect(new StdioServerTransport());
