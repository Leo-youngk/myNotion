import test from 'node:test';
import assert from 'node:assert/strict';
import { YoutubeService, YoutubeError } from './youtube/service';
import { WorkspaceStore } from './db/store';
import { memorySql } from './db/sql';
import { fetchApifyCaptions, VideoReaderError } from './youtube/apify';

const result = { videoRenderer: { videoId: 'dQw4w9WgXcQ', title: { runs: [{ text: 'Real result' }] } } };
const feed = '<rss><channel><item><title>Indexed video - YouTube</title><link>https://www.youtube.com/watch?v=dQw4w9WgXcQ</link></item><item><title>Not YouTube</title><link>https://example.com/watch?v=bad</link></item></channel></rss>';

const apifyOutput = () => Response.json([{
  found: true, videoId: 'dQw4w9WgXcQ', title: 'Fixture', language: 'en',
  segments: [{ start: 1.24, duration: 1.5, text: 'Actual caption words' }],
}]);
const restrictedYoutube = (url: string) => url.includes('visitor_id') ? Response.json({ responseContext: { visitorData: 'fixture' } })
  : url.includes('/player') ? Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED' } }) : new Response('');

test('Apify reads a blocked public video once, preserves caption timestamps and serves the result after cloud restart', async () => {
  const sql = memorySql();
  const store = new WorkspaceStore(sql);
  const cache = (s: WorkspaceStore) => ({ get: <T>(key: string) => s.getExternalCache<T>(key), set: (key: string, value: unknown, ttl: number) => s.setExternalCache(key, value, ttl) });
  let apify = 0;
  const service = new YoutubeService({ videoReaderKey: () => 'test-only-key', cache: cache(store), fetchFn: async (input, init) => {
    const url = String(input);
    if (!url.startsWith('https://api.apify.com/')) { assert.equal(new Headers(init?.headers).has('Authorization'), false); return restrictedYoutube(url); }
    apify++;
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-only-key');
    assert.equal(JSON.parse(String(init?.body)).videos[0], 'dQw4w9WgXcQ');
    return apifyOutput();
  } });
  const [first, second] = await Promise.all([service.fetchTranscript('dQw4w9WgXcQ'), service.fetchTranscript('dQw4w9WgXcQ')]);
  assert.equal(apify, 1);
  assert.equal(first.source, 'apify_captions');
  assert.equal(second.segments[0].startMs, 1240);
  const restarted = new YoutubeService({ cache: cache(new WorkspaceStore(sql)), fetchFn: async () => { throw new Error('must use cache'); } });
  assert.equal((await restarted.fetchTranscript('dQw4w9WgXcQ')).source, 'apify_captions');
  assert.equal((await restarted.fetchTranscript('dQw4w9WgXcQ')).cached, true);
});

test('Apify quota errors are attributed to the video reader and cool down without another Actor POST', async () => {
  let calls = 0;
  const service = new YoutubeService({ videoReaderKey: () => 'test-only-key', fetchFn: async (input) => {
    if (!String(input).startsWith('https://api.apify.com/')) return restrictedYoutube(String(input));
    calls++; return new Response('private upstream detail', { status: 429, headers: { 'Retry-After': '120' } });
  } });
  for (let i = 0; i < 2; i++) await assert.rejects(service.fetchTranscript('dQw4w9WgXcQ'), (e: unknown) => e instanceof YoutubeError && e.code === 'READER_QUOTA' && e.source === 'apify' && !e.message.includes('private upstream'));
  assert.equal(calls, 1);
});

test('Apify returns no caption result for a missing requested language', async () => {
  const fetchFn = async () => Response.json([{ videoId: 'dQw4w9WgXcQ', found: false, status: 'LANGUAGE_NOT_AVAILABLE' }]);
  await assert.rejects(fetchApifyCaptions(fetchFn, 'test-only-key', 'dQw4w9WgXcQ', 'ja'),
    (e: unknown) => e instanceof VideoReaderError && e.code === 'NO_CAPTIONS');
});

test('a genuine 429 opens the cooldown and searches an independent index without hammering YouTube again', async () => {
  let youtube = 0, index = 0;
  const service = new YoutubeService({ fetchFn: async (input) => {
    if (String(input).startsWith('https://www.bing.com/')) { index++; return new Response(feed); }
    youtube++; return new Response('limited', { status: 429, headers: { 'Retry-After': '90' } });
  } });
  const first = await service.searchVideos('first query');
  assert.equal(first.source, 'web_index');
  assert.equal(first.videos.length, 1);
  assert.match(first.warning!, /尚未读取字幕/);
  const second = await service.searchVideos('second query');
  assert.equal(second.videos.length, 1);
  assert.equal(youtube, 1);
  assert.equal(index, 2);
});

test('search and transcript caches survive a Durable Object restart', async () => {
  const sql = memorySql();
  const first = new WorkspaceStore(sql);
  const cache = (store: WorkspaceStore) => ({ get: <T>(key: string) => store.getExternalCache<T>(key), set: (key: string, value: unknown, ttl: number) => store.setExternalCache(key, value, ttl) });
  const service = new YoutubeService({ cache: cache(first), fetchFn: async () => new Response(JSON.stringify(result)) });
  assert.equal((await service.searchVideos('test')).videos[0].title, 'Real result');
  const restarted = new WorkspaceStore(sql);
  let fetches = 0;
  const next = new YoutubeService({ cache: cache(restarted), fetchFn: async () => { fetches++; throw new Error('network unavailable'); } });
  assert.equal((await next.searchVideos('test')).cached, true);
  assert.equal(fetches, 0);
});

test('canceling one search consumer leaves a shared in-flight search usable by the other consumer', async () => {
  let resolve!: (r: Response) => void;
  let calls = 0;
  const service = new YoutubeService({ fetchFn: async () => { calls++; return new Promise<Response>((r) => { resolve = r; }); } });
  const abort = new AbortController();
  const first = service.searchVideos('shared', { signal: abort.signal });
  const second = service.searchVideos('shared');
  const rejected = assert.rejects(first);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  abort.abort();
  resolve(new Response(JSON.stringify(result)));
  await rejected;
  assert.equal((await second).videos.length, 1);
  assert.equal(calls, 1);
});

test('a login-required video is not mislabeled as upstream or AI model rate limiting', async () => {
  const player = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in' } };
  const service = new YoutubeService({ fetchFn: async (input) => {
    const url = String(input);
    if (url.includes('visitor_id')) return Response.json({ responseContext: { visitorData: 'fixture' } });
    if (url.includes('/player')) return Response.json(player);
    return new Response('var ytInitialPlayerResponse = ' + JSON.stringify(player) + ';');
  } });
  await assert.rejects(service.fetchTranscript('dQw4w9WgXcQ'), (e: unknown) => e instanceof YoutubeError && e.code === 'AUTH_REQUIRED' && /不是 AI 模型限流/.test(e.message));
});
