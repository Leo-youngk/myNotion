import React, { forwardRef, memo } from 'react';
import { GlassLayer, type GlassOptics } from './glass-layer';
import { GlassLens } from './glass-lens';

/**
 * Calibrated iOS 26 / Notion Liquid Glass optical presets.
 * Scoped via `backdrop="[data-glass-backdrop]"` and `except="[data-glass-skip]"`
 * so each lens only snapshots the active screen's scrolling content directly behind it.
 */
export const NOTION_BACKDROP_SELECTOR = '[data-glass-backdrop]';
export const NOTION_SKIP_SELECTOR = '[data-glass-skip]';

export const NOTION_DOCK_OPTICS: GlassOptics = {
  bendMode: 'edge',
  refraction: 1.05,
  bendDepth: 0.92,
  bendCurve: 2.0,
  dispersion: 0.085,
  saturation: 1.55,
  rim: 0.95,
  rimWidth: 1.05,
  fresnel: 0.88,
  inner: 0.85,
  reflection: 0.85,
  caustic: 0.68,
  mirror: 0.75,
  shadow: 0.82,
  shadowSoftness: 0.88,
  shadowOffset: 0.72,
  borderColor: '#000000',
  borderAlpha: 0.05,
  borderWidth: 0.8,
  dark: {
    tint: 0.64,
    tintColor: '#252523',
    borderColor: '#ffffff',
    borderAlpha: 0.22,
    outlineColor: '#000000',
    outlineAlpha: 0.34,
  },
};

export const NOTION_HEADER_OPTICS: GlassOptics = {
  ...NOTION_DOCK_OPTICS,
  refraction: 0.9,
  dispersion: 0.06,
  shadow: 0.48,
  shadowSoftness: 0.8,
  shadowOffset: 0.52,
  dark: {
    tint: 0.68,
    tintColor: '#262624',
    borderColor: '#ffffff',
    borderAlpha: 0.2,
    outlineColor: '#000000',
    outlineAlpha: 0.28,
  },
};

export const NOTION_FIELD_OPTICS: GlassOptics = {
  ...NOTION_HEADER_OPTICS,
  refraction: 0.78,
  dispersion: 0.04,
  shadow: 0.42,
  cursorLight: false,
  dark: {
    tint: 0.74,
    tintColor: '#262624',
    borderColor: '#ffffff',
    borderAlpha: 0.18,
    outlineColor: '#000000',
    outlineAlpha: 0.26,
  },
};

export const NOTION_COMPOSER_EXPANDED_OPTICS: GlassOptics = {
  ...NOTION_FIELD_OPTICS,
  refraction: 0.65,
  bendCurve: 4.5,
  shadow: 0.75,
  shadowSoftness: 0.95,
  shadowOffset: 0.7,
  dark: {
    tint: 0.86,
    tintColor: '#252523',
    borderColor: '#ffffff',
    borderAlpha: 0.2,
    outlineColor: '#000000',
    outlineAlpha: 0.35,
  },
};

export interface NotionGlassButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'dock' | 'header';
  tint?: number;
  blur?: number;
  pull?: boolean;
  swell?: boolean;
}

/**
 * Liquid Glass button (orb or pill) powered by bilalgursen/liquid-glass WebGL2 lens engine,
 * with graceful CSS backdrop-filter fallback before first frame or under reduced motion.
 */
export const NotionGlassButton = memo(
  forwardRef<HTMLButtonElement, NotionGlassButtonProps>(function NotionGlassButton(
    {
      variant = 'dock',
      tint,
      blur,
      pull = true,
      swell = true,
      className = '',
      children,
      type = 'button',
      ...rest
    },
    ref
  ) {
    const optics = variant === 'header' ? NOTION_HEADER_OPTICS : NOTION_DOCK_OPTICS;
    const resolvedTint = tint ?? (variant === 'header' ? 0.78 : 0.74);
    const resolvedBlur = blur ?? (variant === 'header' ? 8 : 7);
    const baseClass = variant === 'header' ? 'notion-glass-subtle' : 'notion-glass';

    return (
      <button
        ref={ref}
        type={type}
        data-glass-host=""
        className={`${baseClass} overflow-visible cursor-pointer select-none ${className}`.trim()}
        {...rest}
      >
        <GlassLayer
          material="clear"
          tint={resolvedTint}
          blur={resolvedBlur}
          backdrop={NOTION_BACKDROP_SELECTOR}
          except={NOTION_SKIP_SELECTOR}
          pull={pull}
          swell={swell}
          optics={optics}
        />
        {children}
      </button>
    );
  })
);

export interface NotionGlassOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  ariaLabel?: string;
}

export interface NotionGlassSegmentedProps<T extends string> {
  options: readonly NotionGlassOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
}

/**
 * Segmented control with a real refracting sliding Liquid Glass droplet lens (GlassLens).
 */
export function NotionGlassSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
}: NotionGlassSegmentedProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-glass-host=""
      className={`relative isolate grid grid-cols-3 gap-1 p-1 rounded-2xl bg-black/[0.045] dark:bg-white/[0.075] ${className}`.trim()}
    >
      <GlassLens value={value} />
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={opt.ariaLabel}
            onClick={() => onChange(opt.value)}
            className={`relative h-10 px-3 rounded-xl inline-flex items-center justify-center gap-1.5 text-[14px] font-medium whitespace-nowrap transition-colors duration-150 select-none cursor-pointer ${
              selected
                ? 'text-[#191919] dark:text-[#EBEBEB] [[data-glass-traveling]_&]:text-[#787774] dark:[[data-glass-traveling]_&]:text-[#9B9A97]'
                : 'text-[#787774] dark:text-[#9B9A97] hover:text-[#191919] dark:hover:text-[#EBEBEB]'
            }`}
          >
            {selected && (
              <span
                aria-hidden="true"
                data-glass-highlight=""
                className="absolute inset-0 rounded-xl bg-white dark:bg-[#383835] shadow-[0_1px_3px_rgba(0,0,0,0.08)] [[data-glass-moving]_&]:opacity-0"
              />
            )}
            {opt.icon && <span className="relative z-20 flex shrink-0">{opt.icon}</span>}
            <span className="relative z-20">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
