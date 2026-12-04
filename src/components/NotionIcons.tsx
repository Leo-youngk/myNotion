import React from 'react';

export type NotionAiMood = 'idle' | 'thinking' | 'searching' | 'writing';

/**
 * Signature minimalist Notion AI circular face emblem ("Nosy") inspired by real Notion iOS.
 * Supports subtle GPU-composited facial micro-expressions while thinking, searching, or writing.
 */
export const NotionAiAvatar: React.FC<{
  size?: number;
  className?: string;
  mood?: NotionAiMood;
  /** `white`: the dock's white disc with a hairline outline (native Notion iOS 26 "??? AI"). */
  disc?: 'gray' | 'white';
}> = ({ size = 24, className = '', mood = 'idle', disc = 'gray' }) => {
  const moodClass =
    mood === 'thinking'
      ? 'notion-ai-thinking'
      : mood === 'searching'
      ? 'notion-ai-searching'
      : mood === 'writing'
      ? 'notion-ai-writing'
      : '';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`${moodClass} ${className}`.trim()}
      aria-hidden="true"
    >
      {disc === 'white' ? (
        <circle cx="18" cy="18" r="16.6" className="fill-white dark:fill-[#DAD9D5]" stroke="rgba(0,0,0,0.13)" strokeWidth="0.9" />
      ) : (
        <circle cx="18" cy="18" r="17" className="fill-[#EBEBEB] dark:fill-[#EBEBEB]" />
      )}
      {/* Expressive eyebrows */}
      <g className="notion-ai-brows">
        <path
          d="M10.5 14.2C11.8 12.6 13.7 12.4 15.2 13.4"
          stroke="#191919"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
        <path
          d="M20.8 13.4C22.3 12.4 24.2 12.6 25.5 14.2"
          stroke="#191919"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
      </g>
      {/* Expressive glancing eyes */}
      <g className="notion-ai-eyes">
        <circle cx="13.2" cy="17.2" r="1.45" fill="#191919" />
        <circle cx="22.8" cy="17.2" r="1.45" fill="#191919" />
      </g>
      {/* Iconic minimalist nose */}
      <path
        d="M17.8 14.8L16.3 20.6C16.1 21.3 16.6 22 17.4 22H19.4"
        stroke="#191919"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Mouth: gentle thoughtful line when thinking/searching, warm smile when idle/writing */}
      {mood === 'thinking' || mood === 'searching' ? (
        <path
          d="M15.2 25.1C16.8 24.8 19.2 24.8 20.8 25.2"
          stroke="#191919"
          strokeWidth="1.85"
          strokeLinecap="round"
        />
      ) : (
        <path
          d="M14.2 24.8C15.5 26 17 26.5 18.8 26.2C20.2 26 21.3 25.3 22 24.5"
          stroke="#191919"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
};

export const AgentAvatar: React.FC<{
  icon?: string;
  size?: number;
  className?: string;
  mood?: NotionAiMood;
}> = ({ icon, size = 24, className = '', mood }) => {
  if (icon === 'notion-ai') {
    return <NotionAiAvatar size={size} className={className} mood={mood} />;
  }
  return (
    <span
      className={`inline-flex items-center justify-center leading-none ${className}`.trim()}
      style={{ fontSize: Math.round(size * 0.72) }}
      aria-hidden="true"
    >
      {icon || '✦'}
    </span>
  );
};

export const NotionHomeIcon: React.FC<{ filled?: boolean; className?: string }> = ({
  filled = false,
  className = 'w-[19px] h-[19px]',
}) => (
  <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    {filled ? (
      <path
        d="M3.6 10.6L11.2 4.3C11.67 3.91 12.33 3.91 12.8 4.3L20.4 10.6C20.78 10.92 21 11.39 21 11.88V19.2C21 20.19 20.19 21 19.2 21H15.2C14.76 21 14.4 20.64 14.4 20.2V15.4C14.4 14.74 13.86 14.2 13.2 14.2H10.8C10.14 14.2 9.6 14.74 9.6 15.4V20.2C9.6 20.64 9.24 21 8.8 21H4.8C3.81 21 3 20.19 3 19.2V11.88C3 11.39 3.22 10.92 3.6 10.6Z"
        fill="currentColor"
      />
    ) : (
      <path
        d="M4 10.8L11.3 4.7C11.71 4.36 12.29 4.36 12.7 4.7L20 10.8V19C20 19.83 19.33 20.5 18.5 20.5H14.8V15.3C14.8 14.75 14.35 14.3 13.8 14.3H10.2C9.65 14.3 9.2 14.75 9.2 15.3V20.5H5.5C4.67 20.5 4 19.83 4 19V10.8Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
    )}
  </svg>
);

export const NotionChatBubbleIcon: React.FC<{ filled?: boolean; className?: string }> = ({
  filled = false,
  className = 'w-[18px] h-[18px]',
}) => (
  <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    {filled ? (
      <path
        d="M12 3.5C6.95 3.5 3 7.1 3 11.65C3 13.78 3.88 15.72 5.34 17.16L4.35 20.28C4.22 20.68 4.6 21.04 5 20.9L8.55 19.65C9.63 19.95 10.79 20.12 12 20.12C17.05 20.12 21 16.52 21 11.97C21 7.42 17.05 3.5 12 3.5Z"
        fill="currentColor"
      />
    ) : (
      <path
        d="M12 4C7.3 4 3.5 7.36 3.5 11.5C3.5 13.45 4.34 15.23 5.72 16.56L4.7 19.75L8.25 18.52C9.4 18.88 10.67 19.08 12 19.08C16.7 19.08 20.5 15.72 20.5 11.58C20.5 7.44 16.7 4 12 4Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
    )}
  </svg>
);

export const NotionPageIcon: React.FC<{ className?: string }> = ({
  className = 'w-[18px] h-[18px]',
}) => (
  <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <path
      d="M6.5 3.75H14.2L18.5 8.05V19.25C18.5 19.8 18.05 20.25 17.5 20.25H6.5C5.95 20.25 5.5 19.8 5.5 19.25V4.75C5.5 4.2 5.95 3.75 6.5 3.75Z"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
    />
    <path d="M13.8 4V8.5H18.3" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    <path d="M8.5 12H15.5M8.5 15.5H13.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

export const NotionComposeIcon: React.FC<{ className?: string }> = ({
  className = 'w-[20px] h-[20px]',
}) => (
  <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <path
      d="M11 4.75H6.75C5.65 4.75 4.75 5.65 4.75 6.75V17.25C4.75 18.35 5.65 19.25 6.75 19.25H17.25C18.35 19.25 19.25 18.35 19.25 17.25V13"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M18.1 4.9C18.65 4.35 19.55 4.35 20.1 4.9C20.65 5.45 20.65 6.35 20.1 6.9L12.6 14.4L9.5 15.25L10.35 12.15L18.1 4.9Z"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const NotionAllAgentsIcon: React.FC<{ className?: string }> = ({
  className = 'w-[18px] h-[18px]',
}) => (
  <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <circle cx="8.2" cy="8.2" r="3" stroke="currentColor" strokeWidth="1.65" />
    <circle cx="15.8" cy="8.2" r="3" stroke="currentColor" strokeWidth="1.65" />
    <circle cx="8.2" cy="15.8" r="3" stroke="currentColor" strokeWidth="1.65" />
    <circle cx="15.8" cy="15.8" r="3" stroke="currentColor" strokeWidth="1.65" />
  </svg>
);
