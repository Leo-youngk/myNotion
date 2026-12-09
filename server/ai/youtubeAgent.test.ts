import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILT_IN_AGENTS,
  DEEP_CHAT_AGENT_ID,
  DEEP_READ_AGENT_ID,
  DEFAULT_ADMIN_AGENT_ID,
  buildAgentSystemPrompt,
  getAllowedToolNamesForAgent,
  isYoutubeEnabledForAgent,
} from './agentProfiles';
import { executeWorkspaceTool, getToolSchemasForAllowed, workspaceTools } from './tools';
import { WorkspaceStore } from '../db/store';
import { storeFromDatabase } from '../db/testing';
import { createSeedDatabase } from '../db/seed';
import { AttachmentService } from '../files/attachments';
import { createApiApp, type BlobStorage } from '../app';
import { AgentOrchestrator } from './orchestrator';
import { ProviderSettings } from './providerSettings';
import { YoutubeService } from '../youtube/service';

function createMemoryBlobs(): BlobStorage {
  const map = new Map<string, Uint8Array>();
  return {
    async put(name, data) { map.set(name, new Uint8Array(data)); },
    async get(name) { return map.get(name) ?? null; },
    async delete(name) { map.delete(name); },
  };
}

function createMockYoutubeService() {
  let searchCalls = 0;
  let transcriptCalls = 0;
  const service = new YoutubeService({
    fetchFn: async (input) => {
      const url = String(input);
      if (url.includes('/youtubei/v1/visitor_id')) {
        return new Response(JSON.stringify({ responseContext: { visitorData: 'vd-test' } }), { status: 200 });
      }
      if (url.includes('/youtubei/v1/search')) {
        searchCalls += 1;
        return new Response(
          JSON.stringify({
            responseContext: { visitorData: 'vd-test' },
            contents: {
              twoColumnSearchResultsRenderer: {
                primaryContents: {
                  sectionListRenderer: {
                    contents: [
                      {
                        itemSectionRenderer: {
                          contents: [
                            {
                              videoRenderer: {
                                videoId: '1vor4fnIkgw',
                                title: { runs: [{ text: 'Jay Shetty Podcast: Deep Focus' }] },
                                ownerText: { runs: [{ text: 'Jay Shetty Podcast' }] },
                                lengthText: { simpleText: '52:10' },
                                publishedTimeText: { simpleText: '3 days ago' },
                                shortViewCountText: { simpleText: '420K views' },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/youtubei/v1/player')) {
        transcriptCalls += 1;
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: {
              videoId: '1vor4fnIkgw',
              title: 'Jay Shetty Podcast: Deep Focus',
              author: 'Jay Shetty Podcast',
              lengthSeconds: '3130',
              viewCount: '420000',
            },
            captions: {
              playerCaptionsTracklistRenderer: {
                captionTracks: [
                  {
                    languageCode: 'en',
                    kind: 'asr',
                    name: { simpleText: 'English (auto-generated)' },
                    baseUrl: 'https://www.youtube.com/api/timedtext?v=1vor4fnIkgw&lang=en',
                  },
                ],
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/timedtext')) {
        return new Response(
          JSON.stringify({
            events: [
              { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'True clarity starts when you slow down and listen.' }] },
              { tStartMs: 45_000, dDurationMs: 4000, segs: [{ utf8: 'Most people confuse busyness with progress.' }] },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });
  return { service, counts: () => ({ searchCalls, transcriptCalls }) };
}

test('YouTube tools and system prompt rules are strictly scoped to 深度解读 / enableYoutube agents only', async () => {
  const allNames = workspaceTools.map((t) => t.name);
  const admin = BUILT_IN_AGENTS.find((a) => a.id === DEFAULT_ADMIN_AGENT_ID)!;
  const freeChat = BUILT_IN_AGENTS.find((a) => a.id === DEEP_CHAT_AGENT_ID)!;
  const deepRead = BUILT_IN_AGENTS.find((a) => a.id === DEEP_READ_AGENT_ID)!;
  const customDeepRead = {
    id: 'agent-user-deep',
    name: '深度解读助手',
    icon: '🎧',
    description: '用户自建的深度解读代理',
    instructions: '',
    defaultScope: 'workspace' as const,
    capabilityProfile: 'dialogue_notes' as const,
    createdAt: '2026-12-01T00:00:00Z',
  };

  // Tool allowlist checks
  const adminAllowed = getAllowedToolNamesForAgent(admin, allNames)!;
  const freeChatAllowed = getAllowedToolNamesForAgent(freeChat, allNames)!;
  const deepReadAllowed = getAllowedToolNamesForAgent(deepRead, allNames)!;
  const customAllowed = getAllowedToolNamesForAgent(customDeepRead, allNames)!;

  assert.equal(adminAllowed.has('search_youtube_videos'), false);
  assert.equal(adminAllowed.has('get_youtube_transcript'), false);
  assert.equal(freeChatAllowed.has('search_youtube_videos'), false);
  assert.equal(freeChatAllowed.has('get_youtube_transcript'), false);

  assert.equal(deepReadAllowed.has('search_youtube_videos'), true);
  assert.equal(deepReadAllowed.has('get_youtube_transcript'), true);
  assert.equal(deepReadAllowed.has('ask_user_choices'), true);
  assert.equal(deepReadAllowed.has('read_attachment'), true);
  assert.equal(deepReadAllowed.has('trash_page'), false);

  assert.equal(customAllowed.has('search_youtube_videos'), true);
  assert.equal(customAllowed.has('get_youtube_transcript'), true);

  // Schemas exposed to OpenAI / Anthropic / Gemini
  const adminSchemas = getToolSchemasForAllowed(adminAllowed);
  assert.equal(adminSchemas.openai.some((t) => t.function.name === 'get_youtube_transcript'), false);
  const deepSchemas = getToolSchemasForAllowed(deepReadAllowed);
  assert.equal(deepSchemas.openai.some((t) => t.function.name === 'search_youtube_videos'), true);
  assert.equal(deepSchemas.anthropic.some((t) => t.name === 'get_youtube_transcript'), true);
  assert.equal(deepSchemas.gemini.some((t) => t.name === 'get_youtube_transcript'), true);

  // System prompt isolation
  assert.equal(buildAgentSystemPrompt(admin).includes('get_youtube_transcript'), false);
  assert.equal(buildAgentSystemPrompt(freeChat).includes('get_youtube_transcript'), false);
  assert.equal(buildAgentSystemPrompt(deepRead).includes('get_youtube_transcript'), true);
  assert.equal(buildAgentSystemPrompt(customDeepRead).includes('search_youtube_videos'), true);

  // Runtime execution guard: blocked for non-YouTube agents, allowed for 深度解读
  const store = new WorkspaceStore();
  const blobs = createMemoryBlobs();
  const attachments = new AttachmentService(store, blobs, async (b) => Buffer.from(b).toString('utf8'));
  const { service: youtube } = createMockYoutubeService();

  const blocked = await executeWorkspaceTool(
    store,
    'get_youtube_transcript',
    { video_id_or_url: '1vor4fnIkgw' },
    { runId: 'r-1', toolCallId: 'tc-1', userInstruction: '抓这个视频', allowedTools: adminAllowed, attachments, youtube },
  );
  assert.equal(blocked.receipt.status, 'error');
  assert.ok(blocked.receipt.summary.includes('深度解读'));

  const allowedSearch = await executeWorkspaceTool(
    store,
    'search_youtube_videos',
    { query: 'jay shetty podcast', limit: 3 },
    { runId: 'r-2', toolCallId: 'tc-1', userInstruction: '搜 jay shetty 播客', allowedTools: deepReadAllowed, attachments, youtube },
  );
  assert.equal(allowedSearch.receipt.status, 'success');
  assert.equal(allowedSearch.modelOutput.count, 1);

  const allowedTranscript = await executeWorkspaceTool(
    store,
    'get_youtube_transcript',
    { video_id_or_url: 'https://youtu.be/1vor4fnIkgw' },
    { runId: 'r-2', toolCallId: 'tc-2', userInstruction: '提取原文', allowedTools: deepReadAllowed, attachments, youtube },
  );
  assert.equal(allowedTranscript.receipt.status, 'success');
  assert.ok(String(allowedTranscript.modelOutput.transcript).includes('True clarity starts'));
  assert.ok(typeof allowedTranscript.modelOutput.attachment_id === 'string');
  // Export blob integrity check passes for the saved transcript attachment!
  await attachments.verifyExportBlobs();
});

test('WorkspaceStore migration does not duplicate 深度解读 when user already created one', () => {
  const db = createSeedDatabase();
  db.agents = [
    { ...BUILT_IN_AGENTS[0] },
    { ...BUILT_IN_AGENTS[1] },
    {
      id: 'agent-my-deep-read',
      name: '深度解读',
      icon: '📖',
      description: '我自己的深度解读代理',
      instructions: '逐段拆解核心论证',
      defaultScope: 'workspace',
      capabilityProfile: 'dialogue_notes',
      createdAt: '2026-12-01T00:00:00Z',
    },
  ];
  const store = storeFromDatabase(db);
  const agents = store.listAgents();
  assert.equal(agents.filter((a) => /深度解读/.test(a.name)).length, 1);
  assert.equal(isYoutubeEnabledForAgent(agents.find((a) => a.id === 'agent-my-deep-read')), true);
});

test('HTTP /api/youtube/search and /api/youtube/transcript persist ready deduplicated attachments', async () => {
  const store = new WorkspaceStore();
  const blobs = createMemoryBlobs();
  const attachments = new AttachmentService(store, blobs, async (b) => Buffer.from(b).toString('utf8'));
  const providers = new ProviderSettings(store, () => undefined);
  const { service: youtube } = createMockYoutubeService();
  const orchestrator = new AgentOrchestrator(store, providers.read, blobs, attachments, youtube);
  const app = createApiApp({
    store,
    orchestrator,
    blobs,
    providers,
    attachments,
    youtube,
    scheduleWork: async () => {},
    accessCode: () => undefined,
  });

  const searchRes = await app.request('http://localhost/api/youtube/search?q=jay+shetty&limit=5');
  assert.equal(searchRes.status, 200);
  const searchJson = (await searchRes.json()) as { videos: Array<{ videoId: string; title: string }> };
  assert.equal(searchJson.videos.length, 1);
  assert.equal(searchJson.videos[0].videoId, '1vor4fnIkgw');

  const trRes1 = await app.request('http://localhost/api/youtube/transcript', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoIdOrUrl: 'https://www.youtube.com/watch?v=1vor4fnIkgw' }),
  });
  assert.equal(trRes1.status, 200);
  const trJson1 = (await trRes1.json()) as {
    video: { videoId: string; title: string };
    attachment: { id: string; name: string; parseStatus: string };
    totalChars: number;
  };
  assert.equal(trJson1.video.videoId, '1vor4fnIkgw');
  assert.equal(trJson1.attachment.parseStatus, 'ready');
  assert.ok(trJson1.totalChars > 50);

  // Re-importing the exact same video reuses the existing deduplicated attachment
  const trRes2 = await app.request('http://localhost/api/youtube/transcript', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoIdOrUrl: '1vor4fnIkgw' }),
  });
  assert.equal(trRes2.status, 200);
  const trJson2 = (await trRes2.json()) as { attachment: { id: string }; cached: boolean };
  assert.equal(trJson2.attachment.id, trJson1.attachment.id);
  assert.equal(trJson2.cached, true);

  // Verify stored attachment text is immediately readable via read_attachment
  const readRes = await executeWorkspaceTool(
    store,
    'read_attachment',
    { attachment_id: trJson1.attachment.id },
    { runId: 'r-read', toolCallId: 'tc-read', userInstruction: '读取字幕' },
  );
  assert.equal(readRes.receipt.status, 'success');
  assert.ok(String(readRes.modelOutput.text).includes('Most people confuse busyness with progress.'));
  await attachments.verifyExportBlobs();
});
