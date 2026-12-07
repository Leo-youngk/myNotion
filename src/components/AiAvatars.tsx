import { PageIcon } from './PageIcon';
import React, { memo, useId, useSyncExternalStore } from 'react';
import {
  getGlobalAiAvatar,
  normalizeAiAvatarId,
  parseAgentAvatarIcon,
  subscribeGlobalAiAvatar,
  type AiAvatarId,
} from '../lib/aiAvatar';

export type NotionAiMood = 'idle' | 'thinking' | 'searching' | 'writing';

export function useGlobalAiAvatar(): AiAvatarId {
  return useSyncExternalStore(subscribeGlobalAiAvatar, getGlobalAiAvatar, getGlobalAiAvatar);
}

interface CompanionArtProps {
  avatar: AiAvatarId;
  discFillClass: string;
  clipId: string;
}

const INK = '#1C1B19';
const PAPER = '#FAF9F7';

/**
 * Hand-crafted vector geometry for all 9 AI companion avatars.
 * Each SVG group uses semantic motion classes (`mn-av-*`) animated strictly on GPU-composited
 * `transform` and `opacity` properties in `src/index.css` for Muse / Dot-like living motion.
 */
const CompanionArtwork: React.FC<CompanionArtProps> = memo(function CompanionArtwork({
  avatar,
  discFillClass,
  clipId,
}) {
  switch (avatar) {
    case 'cloud':
      return (
        <>
          <g className="mn-av-ticks" stroke={INK} strokeWidth="4.6" strokeLinecap="round">
            <path className="mn-av-tick-1" d="M64.2 25.2L67 16.4" />
            <path className="mn-av-tick-2" d="M72.4 29.6L79.6 24.2" />
          </g>
          <g className="mn-av-body mn-av-float">
            <path
              d="M32 71C21.8 71 16.8 64.6 16.8 56.8C16.8 50.2 21.4 45.1 28 44.2C30.4 33.8 38.8 27.8 48.5 27.8C56.6 27.8 63.4 32.4 66 39.4C74.2 40.2 80.5 46.8 80.5 55.2C80.5 64.5 73.2 71 62.8 71H32Z"
              className={discFillClass}
              stroke={INK}
              strokeWidth="4.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <g className="mn-av-eyes">
              <g transform="rotate(-6 48.5 53)">
                <ellipse className="mn-av-eye" cx="48.5" cy="53" rx="3.4" ry="5.7" fill={INK} />
              </g>
              <g transform="rotate(-6 61.5 52)">
                <ellipse className="mn-av-eye" cx="61.5" cy="52" rx="3.4" ry="5.7" fill={INK} />
              </g>
            </g>
          </g>
        </>
      );

    case 'note':
      return (
        <>
          <g className="mn-av-ticks" stroke={INK} strokeWidth="4.6" strokeLinecap="round">
            <path className="mn-av-tick-1" d="M70 22.8L72.6 14.5" />
            <path className="mn-av-tick-2" d="M77.5 27.6L84.4 22.4" />
          </g>
          <g className="mn-av-body mn-av-float">
            <path
              d="M35.5 26.5H56.5L73.5 43.2V64.5C73.5 71.4 68.2 76.5 61.3 76.5H35.5C28.6 76.5 23.5 71.4 23.5 64.5V38.5C23.5 31.6 28.6 26.5 35.5 26.5Z"
              className={discFillClass}
              stroke={INK}
              strokeWidth="4.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              className="mn-av-accent"
              d="M56.2 27C55.8 36.2 59.4 42.6 72.8 42.8"
              stroke={INK}
              strokeWidth="4.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <g className="mn-av-eyes">
              <ellipse className="mn-av-eye" cx="42.5" cy="53.5" rx="3.4" ry="5.7" fill={INK} />
              <ellipse className="mn-av-eye" cx="55.2" cy="53.5" rx="3.4" ry="5.7" fill={INK} />
            </g>
          </g>
        </>
      );

    case 'cat':
      return (
        <>
          <g className="mn-av-stars" fill={INK}>
            <path
              className="mn-av-star-1"
              d="M50 13.5C51.3 22 54.4 25.1 62.8 26.4C54.4 27.7 51.3 30.8 50 39.3C48.7 30.8 45.6 27.7 37.2 26.4C45.6 25.1 48.7 22 50 13.5Z"
            />
            <path
              className="mn-av-star-2"
              d="M70.5 28.5C71.3 33.4 73 35.1 77.8 35.8C73 36.6 71.3 38.3 70.5 43.2C69.7 38.3 68 36.6 63.2 35.8C68 35.1 69.7 33.4 70.5 28.5Z"
            />
          </g>
          <g clipPath={`url(#${clipId})`}>
            <g className="mn-av-body mn-av-peek">
              <path
                d="M4 90C9 74 16 58 21.2 48.8C24.8 42.5 31.8 41.8 37.8 46.8C42.2 50.4 46.6 52 52 52C57.4 52 62.4 49.8 67.6 46.2C73.4 42.2 80 43.4 83.2 50.2C87.4 59.2 92.6 74 96.5 90L98 106H2L4 90Z"
                fill={INK}
              />
              <g className="mn-av-eyes">
                <g className="mn-av-eye">
                  <ellipse cx="40.2" cy="72" rx="7.4" ry="8" fill={PAPER} />
                  <circle className="mn-av-pupil" cx="42.8" cy="68.8" r="3.6" fill={INK} />
                </g>
                <g className="mn-av-eye">
                  <ellipse cx="62.4" cy="72" rx="7.4" ry="8" fill={PAPER} />
                  <circle className="mn-av-pupil" cx="65" cy="68.8" r="3.6" fill={INK} />
                </g>
              </g>
            </g>
          </g>
        </>
      );

    case 'bot':
      return (
        <>
          <g className="mn-av-ticks" stroke={INK} strokeWidth="4.4" strokeLinecap="round">
            <path className="mn-av-tick-1" d="M64.8 27L67.3 18.8" />
            <path className="mn-av-tick-2" d="M71.8 31.6L78 26.2" />
          </g>
          <g className="mn-av-body mn-av-float">
            <g className="mn-av-antenna">
              <path d="M50 37.5V28.2" stroke={INK} strokeWidth="4.6" strokeLinecap="round" />
              <circle cx="50" cy="23.5" r="4.8" className={discFillClass} stroke={INK} strokeWidth="4.2" />
            </g>
            {/* Right ear muff */}
            <path d="M76.5 49.5C82.6 49.5 85.4 53.3 85.4 58.2C85.4 63.1 82.6 66.8 76.5 66.8Z" fill={INK} />
            {/* Main head shell */}
            <rect
              x="22.5"
              y="37.5"
              width="55"
              height="40.5"
              rx="20.2"
              className={discFillClass}
              stroke={INK}
              strokeWidth="4.8"
            />
            {/* Left ear highlight cap */}
            <path
              d="M23.5 50.2C16.8 50.2 14.5 54 14.5 58.6C14.5 63.4 17.2 67 23.8 67"
              fill={PAPER}
              stroke={INK}
              strokeWidth="4.6"
              strokeLinecap="round"
            />
            {/* Visor screen */}
            <rect x="30.2" y="46" width="39.6" height="23.4" rx="11.7" fill={INK} />
            {/* Happy smiling eyes */}
            <g className="mn-av-eyes" stroke={PAPER} strokeWidth="3.8" strokeLinecap="round" fill="none">
              <path className="mn-av-smile-eye" d="M38.5 60.4C39.4 55 45.6 55 46.5 60.4" />
              <path className="mn-av-smile-eye" d="M53.5 60.4C54.4 55 60.6 55 61.5 60.4" />
            </g>
          </g>
        </>
      );

    case 'planet':
      return (
        <>
          <g className="mn-av-stars" fill={INK}>
            <path
              className="mn-av-star-1"
              d="M74 16.2C74.9 22.8 77.2 25.1 83.8 26C77.2 26.9 74.9 29.2 74 35.8C73.1 29.2 70.8 26.9 64.2 26C70.8 25.1 73.1 22.8 74 16.2Z"
            />
          </g>
          <g className="mn-av-body mn-av-float">
            {/* Back half of sleek tilted orbital ring */}
            <g className="mn-av-orbit">
              <path
                d="M15.2 54.5C15.2 43.2 30.8 36.8 49.5 36.8C68.2 36.8 83.8 43.2 83.8 54.5"
                stroke={INK}
                strokeWidth="4.6"
                strokeLinecap="round"
                fill="none"
              />
            </g>
            {/* Gently tilted oval planet body matching reference silhouette */}
            <ellipse
              cx="49.5"
              cy="53.5"
              rx="20.6"
              ry="26.5"
              transform="rotate(-14 49.5 53.5)"
              className={discFillClass}
              stroke={INK}
              strokeWidth="4.8"
            />
            <g className="mn-av-eyes">
              <ellipse className="mn-av-eye" cx="43.8" cy="52.2" rx="3.2" ry="5.6" fill={INK} />
              <ellipse className="mn-av-eye" cx="55.6" cy="52.2" rx="3.2" ry="5.6" fill={INK} />
            </g>
            {/* Front half of orbital ring sweeping across the front */}
            <g className="mn-av-orbit">
              <path
                d="M15.2 54.5C15.2 65.8 30.8 71.2 49.5 71.2C68.2 71.2 83.8 65.8 83.8 54.5"
                stroke={INK}
                strokeWidth="4.6"
                strokeLinecap="round"
                fill="none"
              />
            </g>
          </g>
        </>
      );

    case 'ghost':
      return (
        <>
          <g className="mn-av-ticks" stroke={INK} strokeWidth="4.4" strokeLinecap="round">
            <path className="mn-av-tick-1" d="M70.5 28.2L74.2 21" />
            <path className="mn-av-tick-2" d="M76.8 34.4L83.4 29.8" />
            <path className="mn-av-tick-3" d="M79.2 42.6L86.8 42" />
          </g>
          <g className="mn-av-body mn-av-ghost-float">
            <path
              d="M25.2 69.8C19.6 66.2 22.6 58.2 27.4 48.2C32.4 35.4 41.2 26.5 53.2 26.5C65.4 26.5 73.2 35.4 74.4 49.8C75.4 61.5 73 72.2 67.2 76.2C62.2 79.4 58.2 73.2 53.2 73.2C48.2 73.2 45.2 78.2 39.2 77.4C34.2 76.6 32.4 71.6 25.2 69.8Z"
              className={discFillClass}
              stroke={INK}
              strokeWidth="4.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <g className="mn-av-eyes">
              <g transform="rotate(4 49 48.5)">
                <ellipse className="mn-av-eye" cx="49" cy="48.5" rx="3.2" ry="5.6" fill={INK} />
              </g>
              <g transform="rotate(4 60.4 49.5)">
                <ellipse className="mn-av-eye" cx="60.4" cy="49.5" rx="3.2" ry="5.6" fill={INK} />
              </g>
            </g>
          </g>
        </>
      );

    case 'blocks':
      return (
        <>
          <g className="mn-av-ticks" stroke={INK} strokeWidth="4.6" strokeLinecap="round">
            <path className="mn-av-tick-1" d="M66.2 29.2L69 20.6" />
            <path className="mn-av-tick-2" d="M73.5 33.8L80.2 28.6" />
          </g>
          <g className="mn-av-body">
            {/* Back translucent-gray block */}
            <rect
              className="mn-av-back-block"
              x="19.5"
              y="28.5"
              width="35.5"
              height="35.5"
              rx="9.5"
              fill="#DDDCDA"
              stroke="#C5C3BE"
              strokeWidth="1.8"
            />
            {/* Front charcoal-black block */}
            <g className="mn-av-front-block">
              <rect x="37" y="41.5" width="40.5" height="40.5" rx="11.2" fill={INK} />
              <g className="mn-av-eyes">
                <ellipse className="mn-av-eye" cx="52.8" cy="60.2" rx="3.1" ry="5.5" fill={PAPER} />
                <ellipse className="mn-av-eye" cx="64.8" cy="60.2" rx="3.1" ry="5.5" fill={PAPER} />
              </g>
            </g>
          </g>
        </>
      );

    case 'beret':
      return (
        <>
          <g className="mn-av-ticks" stroke={INK} strokeWidth="4.4" strokeLinecap="round">
            <path className="mn-av-tick-1" d="M76.5 45.2L82.2 40.5" />
            <path className="mn-av-tick-2" d="M79 52.2L86.4 51.6" />
            <path className="mn-av-tick-3" d="M77.4 58.8L83.6 62.4" />
          </g>
          <g className="mn-av-body">
            <g className="mn-av-hat">
              <path d="M40.6 32.8C39.8 28.4 41.8 26.2 44 27.6" stroke={INK} strokeWidth="4.4" strokeLinecap="round" fill="none" />
              <path
                d="M20.2 54.6C17.8 45.4 27.8 33.4 43.6 30.2C58.8 27.2 70.2 31.2 71.2 39.2C72.2 45.4 63.4 48.2 50.8 50.6C38.6 53 23.6 62.6 20.2 54.6Z"
                fill={INK}
              />
            </g>
            <g className="mn-av-eyes">
              <g transform="rotate(-6 48.5 62.8)">
                <ellipse className="mn-av-eye" cx="48.5" cy="62.8" rx="3.6" ry="6" fill={INK} />
              </g>
              <g transform="rotate(-6 61 60.8)">
                <ellipse className="mn-av-eye" cx="61" cy="60.8" rx="3.6" ry="6" fill={INK} />
              </g>
            </g>
          </g>
        </>
      );

    case 'flower':
      return (
        <>
          <g className="mn-av-ticks" stroke={INK} strokeWidth="4.6" strokeLinecap="round">
            <path className="mn-av-tick-1" d="M69 26.8L71.8 18.4" />
            <path className="mn-av-tick-2" d="M76.2 31.4L83 26.2" />
          </g>
          <g className="mn-av-body mn-av-float">
            <path
              d="M49.5 26.2C56.8 26.2 60.8 31.2 62.2 35.8C67.4 35.2 74.2 38.2 76.4 44.8C78.4 51.1 75.1 56.8 71.2 59.8C73.4 64.6 72.2 71.8 66.2 75.4C60.6 78.8 54.4 76.6 51.2 73.2C47.2 76.8 40.4 78.8 34.8 75C29.4 71.2 28.4 64.4 30.8 59.6C26.2 56.8 22.6 50.8 24.8 44.4C27 38.1 33.8 35.2 39 36C40.4 31.2 42.6 26.2 49.5 26.2Z"
              className={`mn-av-petals ${discFillClass}`}
              stroke={INK}
              strokeWidth="4.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <g className="mn-av-eyes">
              <ellipse className="mn-av-eye" cx="44" cy="54.2" rx="3.4" ry="5.7" fill={INK} />
              <ellipse className="mn-av-eye" cx="56" cy="54.2" rx="3.4" ry="5.7" fill={INK} />
            </g>
          </g>
        </>
      );
  }
});

export interface AiCompanionAvatarProps {
  size?: number;
  className?: string;
  mood?: NotionAiMood;
  /** `white`: crisp white disc with hairline border for floating glass docks. */
  disc?: 'gray' | 'white';
  /** Override the global selected avatar (e.g. in the 3x3 picker or for a custom agent). */
  avatar?: AiAvatarId;
  /** Enables playful hover/press micro-interaction when the avatar itself is interactive. */
  interactive?: boolean;
}

export const AiCompanionAvatar: React.FC<AiCompanionAvatarProps> = memo(function AiCompanionAvatar({
  size = 24,
  className = '',
  mood = 'idle',
  disc = 'gray',
  avatar,
  interactive = false,
}) {
  const globalAvatar = useGlobalAiAvatar();
  const resolved = avatar ? normalizeAiAvatarId(avatar) : globalAvatar;
  const rawId = useId();
  const clipId = `mn-av-clip-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const discFillClass =
    disc === 'white'
      ? 'fill-white dark:fill-[#ECEAE4]'
      : 'fill-[#F4F2EE] dark:fill-[#EAE8E3]';

  const activeMood = mood !== 'idle';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      data-avatar={resolved}
      data-mood={mood}
      className={`mn-avatar mn-avatar-${mood} mn-avatar-kind-${resolved} ${interactive ? 'mn-avatar-interactive' : ''} ${className}`.trim()}
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="50" cy="50" r="46.8" />
        </clipPath>
      </defs>

      {/* Living Muse / GPT Dot ripple aura while thinking, searching, or writing */}
      {activeMood && (
        <>
          <circle
            cx="50"
            cy="50"
            r="47"
            className="mn-av-halo stroke-[#2383E2]/35 dark:stroke-[#63A9E8]/45"
            strokeWidth="2.8"
            fill="none"
          />
          <circle
            cx="50"
            cy="50"
            r="47"
            className="mn-av-halo-outer stroke-[#2383E2]/20 dark:stroke-[#63A9E8]/28"
            strokeWidth="2"
            fill="none"
          />
        </>
      )}

      {/* Warm circular companion disc */}
      {disc === 'white' ? (
        <circle
          cx="50"
          cy="50"
          r="46.8"
          className={`${discFillClass} stroke-black/[0.11] dark:stroke-black/[0.22]`}
          strokeWidth="2.4"
        />
      ) : (
        <circle
          cx="50"
          cy="50"
          r="47.2"
          className={`${discFillClass} stroke-black/[0.055] dark:stroke-black/[0.14]`}
          strokeWidth="1.8"
        />
      )}

      <CompanionArtwork avatar={resolved} discFillClass={discFillClass} clipId={clipId} />
    </svg>
  );
});

/**
 * Renders any PersonalAgent's icon:
 * - `'notion-ai'` -> follows user's global AI avatar
 * - `'avatar:<id>'` -> renders that specific animated companion avatar
 * - emoji/text -> renders cleanly inside a matching circular badge
 */
export const AgentAvatarBadge: React.FC<{
  icon?: string | null;
  size?: number;
  mood?: NotionAiMood;
  disc?: 'gray' | 'white';
  className?: string;
  interactive?: boolean;
}> = memo(function AgentAvatarBadge({
  icon,
  size = 24,
  mood = 'idle',
  disc = 'gray',
  className = '',
  interactive = false,
}) {
  const parsed = parseAgentAvatarIcon(icon);
  if (parsed.kind === 'global') {
    return (
      <AiCompanionAvatar
        size={size}
        mood={mood}
        disc={disc}
        interactive={interactive}
        className={className}
      />
    );
  }
  if (parsed.kind === 'avatar') {
    return (
      <AiCompanionAvatar
        size={size}
        mood={mood}
        disc={disc}
        avatar={parsed.avatarId}
        interactive={interactive}
        className={className}
      />
    );
  }
  return (
    <span
      style={{ width: size, height: size, fontSize: Math.round(size * 0.62) }}
      className={`inline-flex items-center justify-center rounded-full bg-[#F4F2EE] dark:bg-[#2E2E2B] leading-none shrink-0 select-none ${className}`.trim()}
      aria-hidden="true"
    >
      <PageIcon icon={parsed.text} size="1em" />
    </span>
  );
});
