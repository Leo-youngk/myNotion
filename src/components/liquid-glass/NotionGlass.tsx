import React, { forwardRef, memo, useId } from 'react';
import { motion } from 'motion/react';
import type { GlassOptics } from './glass-layer';

/**
 * Shared selectors kept for backdrop / skip markup compatibility.
 */
export const NOTION_BACKDROP_SELECTOR = '[data-glass-backdrop]';
export const NOTION_SKIP_SELECTOR = '[data-glass-skip]';

export const NOTION_DOCK_OPTICS: GlassOptics = {};
export const NOTION_HEADER_OPTICS: GlassOptics = {};
export const NOTION_FIELD_OPTICS: GlassOptics = {};
export const NOTION_COMPOSER_EXPANDED_OPTICS: GlassOptics = {};

export interface NotionGlassButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'dock' | 'header' | 'ring';
  tint?: number;
  blur?: number;
  pull?: boolean;
  swell?: boolean;
}

/**
 * Crisp iOS 26 / Notion Liquid Glass button (orb or pill).
 * Rendered with artifact-free CSS frost + specular rim + radial finger glow, driven by
 * `src/lib/glassPress.ts` spring grow & directional gel-stretch physics (zero WebGL distortion
 * inside sliding sheets or transformed containers, zero iOS Safari WebGL context loss).
 */
export const NotionGlassButton = memo(
  forwardRef<HTMLButtonElement, NotionGlassButtonProps>(function NotionGlassButton(
    {
      variant = 'dock',
      tint: _tint,
      blur: _blur,
      pull = true,
      swell = true,
      className = '',
      children,
      type = 'button',
      ...rest
    },
    ref
  ) {
    const baseClass =
      variant === 'ring'
        ? 'notion-glass-ring'
        : variant === 'header'
        ? 'notion-glass-subtle'
        : 'notion-glass';

    return (
      <button
        ref={ref}
        type={type}
        data-glass-static={!pull && !swell ? '' : undefined}
        className={`${baseClass} cursor-pointer select-none ${className}`.trim()}
        {...rest}
      >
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
 * Native Notion iOS segmented control with a crisp spring-sliding Liquid Glass indicator.
 */
export function NotionGlassSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
}: NotionGlassSegmentedProps<T>) {
  const layoutId = useId();
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      className={`relative isolate grid gap-1 p-1 rounded-2xl bg-black/[0.048] dark:bg-white/[0.075] border border-black/[0.04] dark:border-white/[0.06] ${className}`.trim()}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={opt.ariaLabel}
            data-glass-press="subtle"
            onClick={() => onChange(opt.value)}
            className={`relative h-10 px-3 rounded-xl inline-flex items-center justify-center gap-1.5 text-[14px] font-medium whitespace-nowrap transition-colors duration-150 select-none cursor-pointer ${
              selected
                ? 'text-[#191919] dark:text-[#EBEBEB]'
                : 'text-[#787774] dark:text-[#9B9A97] hover:text-[#191919] dark:hover:text-[#EBEBEB]'
            }`}
          >
            {selected && (
              <motion.span
                layoutId={`segmented-pill-${layoutId}`}
                aria-hidden="true"
                transition={{ type: 'spring', stiffness: 460, damping: 30, mass: 0.72 }}
                className="absolute inset-0 rounded-xl bg-white dark:bg-[#383835] shadow-[0_1px_3px_rgba(0,0,0,0.08),0_0_0_0.5px_rgba(0,0,0,0.05)] dark:shadow-[0_1px_4px_rgba(0,0,0,0.35),inset_0_0.5px_0_rgba(255,255,255,0.12)]"
              />
            )}
            {opt.icon && <span className="relative z-10 flex shrink-0">{opt.icon}</span>}
            <span className="relative z-10">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
