import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildYoutubeAttachmentFileName,
  DEEP_READ_AGENT_ID,
  displayYoutubeAttachmentName,
  extractVideoIdFromAttachmentName,
  extractYoutubeVideoId,
  extractYoutubeVideoIdsFromText,
  formatYoutubeDuration,
  isYoutubeEnabledForAgent,
  isYoutubeTranscriptFileName,
  isYoutubeUrl,
} from '../src/lib/youtube';
import {
  decodeHtmlEntities,
  formatTranscriptBody,
  isAllowedCaptionUrl,
  parseJson3Transcript,
  parseXmlTranscript,
  selectBestCaptionTrack,
  YoutubeError,
  YoutubeService,
} from './youtube/service';

test('YouTube URL and video ID extraction handles all standard formats safely', () => {
  assert.equal(extractYoutubeVideoId('1vor4fnIkgw'), '1vor4fnIkgw');
  assert.equal(extractYoutubeVideoId('https://www.youtube.com/watch?v=1vor4fnIkgw&t=120s'), '1vor4fnIkgw');
  assert.equal(extractYoutubeVideoId('https://youtu.be/E8fGN9R7q1I?si=abc123'), 'E8fGN9R7q1I');
  assert.equal(extractYoutubeVideoId('https://m.youtube.com/watch?v=8e3zxiQ6Cs4'), '8e3zxiQ6Cs4');
  assert.equal(extractYoutubeVideoId('https://www.youtube.com/shorts/XJIKMZpzYeM'), 'XJIKMZpzYeM');
  assert.equal(extractYoutubeVideoId('https://www.youtube.com/live/5MuIMqhT8DM?feature=share'), '5MuIMqhT8DM');
  assert.equal(extractYoutubeVideoId('https://music.youtube.com/watch?v=69lmLakvDdE'), '69lmLakvDdE');
  assert.equal(extractYoutubeVideoId('https://example.com/watch?v=1vor4fnIkgw'), null);
  assert.equal(extractYoutubeVideoId('not a url at all'), null);

  assert.equal(isYoutubeUrl('https://youtu.be/1vor4fnIkgw'), true);
  assert.equal(isYoutubeUrl('1vor4fnIkgw'), false);

  const ids = extractYoutubeVideoIdsFromText(
    '请帮我对比 https://youtu.be/1vor4fnIkgw，以及 https://www.youtube.com/watch?v=E8fGN9R7q1I&t=5s 和重复的 https://youtu.be/1vor4fnIkgw。',
  );
  assert.deepEqual(ids, ['1vor4fnIkgw', 'E8fGN9R7q1I']);
});

test('YouTube attachment naming and agent capability check behave consistently', () => {
  const fileName = buildYoutubeAttachmentFileName('Jay Shetty: Love & Purpose / Ep. 12', '1vor4fnIkgw');
  assert.equal(isYoutubeTranscriptFileName(fileName), true);
  assert.equal(extractVideoIdFromAttachmentName(fileName), '1vor4fnIkgw');
  assert.equal(displayYoutubeAttachmentName(fileName), 'Jay Shetty Love & Purpose Ep. 12');
  assert.equal(formatYoutubeDuration(3523), '58:43');
  assert.equal(formatYoutubeDuration(3610), '1:00:10');

  assert.equal(isYoutubeEnabledForAgent({ id: DEEP_READ_AGENT_ID, name: '深度解读' }), true);
  assert.equal(isYoutubeEnabledForAgent({ id: 'custom-1', name: '我的深度解读助手' }), true);
  assert.equal(isYoutubeEnabledForAgent({ id: 'custom-1', name: '我的深度解读助手', enableYoutube: false }), false);
  assert.equal(isYoutubeEnabledForAgent({ id: 'agent-personal', name: '笔记助手' }), false);
  assert.equal(isYoutubeEnabledForAgent({ id: 'agent-deep-chat', name: '自由聊天' }), false);
  assert.equal(isYoutubeEnabledForAgent({ id: 'agent-deep-chat', name: '自由聊天', enableYoutube: true }), true);
});

test('caption URL host allowlist blocks SSRF targets and non-HTTPS schemes', () => {
  assert.equal(isAllowedCaptionUrl('https://www.youtube.com/api/timedtext?v=abc'), true);
  assert.equal(isAllowedCaptionUrl('https://rr1---sn-abc.googlevideo.com/timedtext?v=abc'), true);
  assert.equal(isAllowedCaptionUrl('https://video.google.com/timedtext?v=abc'), true);
  assert.equal(isAllowedCaptionUrl('http://www.youtube.com/api/timedtext?v=abc'), false);
  assert.equal(isAllowedCaptionUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedCaptionUrl('https://evil-youtube.com/timedtext'), false);
  assert.equal(isAllowedCaptionUrl('https://localhost:8080/timedtext'), false);
});

test('selectBestCaptionTrack prefers manual original spoken language over alphabetical translation tracks', () => {
  const tracks = [
    { languageCode: 'ar', baseUrl: 'https://www.youtube.com/api/timedtext?lang=ar', name: { simpleText: 'Arabic' } },
    { languageCode: 'zh-CN', baseUrl: 'https://www.youtube.com/api/timedtext?lang=zh-CN', name: { simpleText: 'Chinese' } },
    { languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?lang=en', name: { simpleText: 'English' } },
    { languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?lang=en&kind=asr', name: { simpleText: 'English (auto)' } },
  ];
  // Original audio is English (detected via ASR track); manual English wins over Arabic and over ASR English.
  assert.equal(selectBestCaptionTrack(tracks)?.baseUrl, 'https://www.youtube.com/api/timedtext?lang=en');
  // Explicit Chinese request selects Chinese.
  assert.equal(selectBestCaptionTrack(tracks, 'zh')?.baseUrl, 'https://www.youtube.com/api/timedtext?lang=zh-CN');
  // When only ASR tracks exist, select the first ASR track (original spoken language).
  const asrOnly = [
    { languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?lang=en&kind=asr' },
    { languageCode: 'es', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?lang=es&kind=asr' },
  ];
  assert.equal(selectBestCaptionTrack(asrOnly)?.languageCode, 'en');
});

test('caption parsers decode JSON3, srv3 XML, legacy XML, entities, and format paragraphs with timestamps', () => {
  assert.equal(decodeHtmlEntities('It&#39;s &quot;A &amp; B&quot; &#x2014; ok'), 'It\'s "A & B" — ok');

  const json3 = JSON.stringify({
    events: [
      { tStartMs: 300, dDurationMs: 2500, segs: [{ utf8: 'Welcome ' }, { utf8: 'back to On Purpose.' }] },
      { tStartMs: 52_000, dDurationMs: 2500, segs: [{ utf8: 'Today we talk about habits.' }] },
    ],
  });
  const parsedJson = parseJson3Transcript(json3);
  assert.equal(parsedJson.length, 2);
  assert.equal(parsedJson[0].text, 'Welcome back to On Purpose.');

  const srv3 = `<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><body>
    <p t="500" d="2000"><s>Hello </s><s>world &amp; friends.</s></p>
    <p t="3000" d="2000"><s>It&#39;s great.</s></p>
  </body></timedtext>`;
  const parsedSrv3 = parseXmlTranscript(srv3);
  assert.deepEqual(parsedSrv3.map((s) => s.text), ['Hello world & friends.', "It's great."]);

  const legacyXml = `<transcript><text start="1.5" dur="2.0">Line &quot;one&quot;</text></transcript>`;
  const parsedLegacy = parseXmlTranscript(legacyXml);
  assert.equal(parsedLegacy[0].startMs, 1500);
  assert.equal(parsedLegacy[0].text, 'Line "one"');

  const body = formatTranscriptBody(parsedJson);
  assert.ok(body.formatted.includes('[0:00] Welcome back to On Purpose.'));
  assert.ok(body.formatted.includes('[0:52] Today we talk about habits.'));
});

test('YoutubeService uses fast Android InnerTube path, recovers from LOGIN_REQUIRED via watch page, and caches results', async () => {
  const calls: string[] = [];
  let playerAttempts = 0;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/youtubei/v1/visitor_id')) {
      return new Response(JSON.stringify({ responseContext: { visitorData: 'vd-initial' } }), { status: 200 });
    }
    if (url.includes('/youtubei/v1/search')) {
      return new Response(
        JSON.stringify({
          responseContext: { visitorData: 'vd-search' },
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
                              title: { runs: [{ text: 'Jay Shetty Podcast Episode' }] },
                              ownerText: { runs: [{ text: 'Jay Shetty Podcast' }] },
                              lengthText: { simpleText: '58:43' },
                              publishedTimeText: { simpleText: '5 days ago' },
                              shortViewCountText: { simpleText: '606K views' },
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
      playerAttempts += 1;
      if (playerAttempts === 1) {
        return new Response(JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED' } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: {
            videoId: '1vor4fnIkgw',
            title: 'Jay Shetty Podcast Episode',
            author: 'Jay Shetty Podcast',
            lengthSeconds: '3523',
            viewCount: '606000',
          },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  languageCode: 'en',
                  kind: 'asr',
                  name: { simpleText: 'English (auto-generated)' },
                  baseUrl: 'https://www.youtube.com/api/timedtext?v=1vor4fnIkgw&lang=en&fmt=srv3',
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes('/watch?v=1vor4fnIkgw')) {
      return new Response(
        '<html>"INNERTUBE_API_KEY":"key-fresh","VISITOR_DATA":"vd-fresh"</html>',
        { status: 200 },
      );
    }
    if (url.includes('/api/timedtext')) {
      return new Response(
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Welcome to the podcast.' }] },
            { tStartMs: 3500, dDurationMs: 3000, segs: [{ utf8: 'Let us dive deep.' }] },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const service = new YoutubeService({ fetchFn: mockFetch });

  // Search + cache hit
  const search1 = await service.searchVideos('jay shetty podcast', { limit: 5 });
  assert.equal(search1.cached, false);
  assert.equal(search1.videos.length, 1);
  assert.equal(search1.videos[0].videoId, '1vor4fnIkgw');

  const search2 = await service.searchVideos('Jay Shetty Podcast', { limit: 5 });
  assert.equal(search2.cached, true);
  assert.equal(calls.filter((u) => u.includes('/youtubei/v1/search')).length, 1);

  // Transcript extraction recovers from LOGIN_REQUIRED on attempt 1 via watch page key + fresh visitorData
  const tr1 = await service.fetchTranscript('https://youtu.be/1vor4fnIkgw');
  assert.equal(tr1.cached, false);
  assert.equal(tr1.video.title, 'Jay Shetty Podcast Episode');
  assert.equal(tr1.video.channel, 'Jay Shetty Podcast');
  assert.equal(tr1.video.duration, '58:43');
  assert.ok(tr1.formattedText.includes('Welcome to the podcast.'));
  assert.ok(tr1.formattedText.includes('Let us dive deep.'));

  // Second call is served from cache with zero additional fetches
  const callCountBefore = calls.length;
  const tr2 = await service.fetchTranscript('1vor4fnIkgw');
  assert.equal(tr2.cached, true);
  assert.equal(calls.length, callCountBefore);

  // Invalid video ID throws YoutubeError(INVALID_INPUT)
  await assert.rejects(() => service.fetchTranscript('https://example.com/not-youtube'), (err: unknown) => {
    return err instanceof YoutubeError && err.code === 'INVALID_INPUT';
  });
});
