import React, { useState } from 'react';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';

/**
 * Native iOS grouped inset list primitives for the Settings stack.
 * Light: #F2F2F7 grouped background with white cards; dark: near-black background with #1C1C1E cards.
 */

export const settingsBg = 'bg-[#F2F2F7] dark:bg-[#0E0E0E]';
const cardBg = 'bg-white dark:bg-[#1C1C1E]';
const labelText = 'text-[#191919] dark:text-[#EBEBEB]';
const secondaryText = 'text-[#8A8A8E] dark:text-[#8D8D93]';
const footText = 'text-[#6D6D72] dark:text-[#8D8D93]';
export const tintText = 'text-[#2383E2] dark:text-[#4C9EEB]';
export const destructiveText = 'text-[#E5372B] dark:text-[#FF5A4F]';
const rowPress = 'transition-colors duration-150 active:bg-[#E5E5EA] dark:active:bg-[#2C2C2E] md:hover:bg-black/[0.025] dark:md:hover:bg-white/[0.035]';

// ---------------------------------------------------------------------------------------------
// Page chrome
// ---------------------------------------------------------------------------------------------

interface SettingsPageProps {
  title: string;
  /** Text shown next to the back chevron (the parent page title). Root shows the chevron only. */
  backLabel?: string;
  onBack: () => void;
  /** iOS large title that collapses into the nav bar on scroll (used by the root page). */
  largeTitle?: boolean;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({ title, backLabel, onBack, largeTitle, trailing, children }) => {
  const [scrollTop, setScrollTop] = useState(0);
  const navTitleVisible = !largeTitle || scrollTop > 34;
  return (
    <div className={`absolute inset-0 flex flex-col ${settingsBg} ${labelText}`}>
      <header
        data-ui-header
        className={`relative z-10 shrink-0 ${scrollTop > 2 ? 'bg-[#F2F2F7]/90 dark:bg-[#0E0E0E]/90 backdrop-blur-xl' : settingsBg}`}
        style={{ paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 6px))' }}
      >
        <div className="relative h-11 flex items-center px-1.5">
          <button
            type="button"
            onClick={onBack}
            aria-label={backLabel ? `返回${backLabel}` : '返回'}
            className="notion-press relative z-10 h-11 min-w-11 max-w-[34%] pl-0.5 pr-2 flex items-center rounded-xl text-[#191919] dark:text-[#EBEBEB] md:hover:bg-black/[0.04] dark:md:hover:bg-white/[0.06]"
          >
            <ChevronLeft className="w-[27px] h-[27px] shrink-0 -mr-0.5" strokeWidth={2.1} />
            {backLabel && <span className="text-[17px] md:text-[15px] leading-none truncate">{backLabel}</span>}
          </button>
          <h1
            aria-hidden={!navTitleVisible}
            className={`pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 max-w-[52%] truncate text-[17px] md:text-[15px] font-semibold transition-opacity duration-150 ${
              navTitleVisible ? 'opacity-100' : 'opacity-0'
            }`}
          >
            {title}
          </h1>
          {trailing && <div className="relative z-10 ml-auto flex items-center pr-1.5">{trailing}</div>}
        </div>
        <div
          aria-hidden="true"
          className={`absolute inset-x-0 bottom-0 h-px [@media(min-resolution:2dppx)]:h-[0.5px] bg-black/[0.16] dark:bg-white/[0.14] transition-opacity duration-150 ${
            scrollTop > 2 ? 'opacity-100' : 'opacity-0'
          }`}
        />
      </header>
      <main
        className="notion-scroll flex-1 min-h-0"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        style={{ paddingBottom: 'calc(var(--safe-bottom) + 36px)', touchAction: 'pan-y' }}
      >
        <div className="mx-auto w-full max-w-[680px] px-4 sm:px-5 [&>section:first-child]:mt-3">
          {largeTitle && (
            <h2 className="px-1 pt-0.5 pb-1 text-[34px] md:text-[28px] leading-[41px] md:leading-[34px] font-bold tracking-[0.01em]">{title}</h2>
          )}
          {children}
        </div>
      </main>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------------------------

interface SettingsGroupProps {
  header?: React.ReactNode;
  footer?: React.ReactNode;
  /** Separator inset: 'icon' aligns separators with the label when rows have a leading icon. */
  inset?: 'text' | 'icon' | 'none';
  children: React.ReactNode;
  className?: string;
}

export const SettingsGroup: React.FC<SettingsGroupProps> = ({ header, footer, inset = 'text', children, className = '' }) => {
  const items = React.Children.toArray(children).filter(Boolean);
  if (items.length === 0 && !footer) return null;
  const separatorInset = inset === 'icon' ? 'ml-[58px]' : inset === 'none' ? '' : 'ml-4';
  return (
    <section className={`mt-[26px] [h2+&]:mt-3 ${className}`}>
      {header && <h3 className={`px-4 pb-[7px] text-[13px] leading-[18px] ${footText}`}>{header}</h3>}
      {items.length > 0 && (
        <div className={`overflow-hidden rounded-[12px] ${cardBg}`}>
          {items.map((child, index) => (
            <React.Fragment key={(child as React.ReactElement).key ?? index}>
              {index > 0 && <div aria-hidden="true" className={`${separatorInset} h-px [@media(min-resolution:2dppx)]:h-[0.5px] bg-[#C6C6C8]/80 dark:bg-[#38383A]`} />}
              {child}
            </React.Fragment>
          ))}
        </div>
      )}
      {footer && <div className={`px-4 pt-[7px] text-[13px] leading-[18px] ${footText}`}>{footer}</div>}
    </section>
  );
};

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

interface SettingsRowProps {
  label: React.ReactNode;
  icon?: React.ReactNode;
  sublabel?: React.ReactNode;
  detail?: React.ReactNode;
  chevron?: boolean;
  checked?: boolean;
  trailing?: React.ReactNode;
  tone?: 'default' | 'tint' | 'destructive';
  center?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  href?: string;
  download?: boolean | string;
  ariaLabel?: string;
  labelStyle?: React.CSSProperties;
  role?: string;
  ariaChecked?: boolean;
}

export const SettingsRow: React.FC<SettingsRowProps> = ({
  label,
  icon,
  sublabel,
  detail,
  chevron,
  checked,
  trailing,
  tone = 'default',
  center,
  disabled,
  onClick,
  href,
  download,
  ariaLabel,
  labelStyle,
  role,
  ariaChecked,
}) => {
  const toneClass = tone === 'tint' ? tintText : tone === 'destructive' ? destructiveText : labelText;
  const interactive = Boolean(onClick || href) && !disabled;
  const body = (
    <>
      {icon && (
        <span aria-hidden="true" className="shrink-0 w-[30px] h-[30px] -ml-0.5 flex items-center justify-center text-[#3A3A3C] dark:text-[#D1D1D6]">
          {icon}
        </span>
      )}
      <span className={`min-w-0 flex-1 py-[11px] md:py-[9px] ${center ? 'text-center' : 'text-left'}`}>
        <span
          className={`block truncate text-[17px] md:text-[15px] leading-[22px] md:leading-[20px] ${toneClass} ${disabled ? 'opacity-40' : ''}`}
          style={labelStyle}
        >
          {label}
        </span>
        {sublabel && <span className={`block mt-0.5 text-[13px] leading-[18px] ${secondaryText}`}>{sublabel}</span>}
      </span>
      {detail !== undefined && detail !== null && detail !== '' && (
        <span className={`shrink-0 max-w-[48%] truncate text-[17px] md:text-[15px] leading-[22px] ${secondaryText}`}>{detail}</span>
      )}
      {trailing}
      {checked && <Check aria-hidden="true" className={`shrink-0 w-[19px] h-[19px] ${tintText}`} strokeWidth={2.6} />}
      {chevron && <ChevronRight aria-hidden="true" className="shrink-0 -mr-1 w-[18px] h-[18px] text-[#C4C4C7] dark:text-[#5A5A5F]" strokeWidth={2.4} />}
    </>
  );
  const className = `w-full min-h-[46px] md:min-h-[40px] pl-4 pr-3.5 flex items-center gap-3 select-none ${interactive ? rowPress : ''} ${
    disabled ? 'cursor-default' : ''
  }`;
  if (href && !disabled) {
    return (
      <a href={href} download={download} aria-label={ariaLabel} className={className}>
        {body}
      </a>
    );
  }
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={ariaLabel}
        role={role}
        aria-checked={role ? ariaChecked : undefined}
        className={className}
      >
        {body}
      </button>
    );
  }
  return <div className={className}>{body}</div>;
};

// ---------------------------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------------------------

export const SettingsSwitch: React.FC<{ checked: boolean; onChange: (next: boolean) => void; label: string }> = ({
  checked,
  onChange,
  label,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={() => onChange(!checked)}
    className={`relative shrink-0 w-[51px] h-[31px] rounded-full transition-colors duration-200 ${
      checked ? 'bg-[#34C759]' : 'bg-[#E9E9EB] dark:bg-[#39393D]'
    }`}
  >
    <span
      aria-hidden="true"
      className={`absolute top-[2px] left-[2px] w-[27px] h-[27px] rounded-full bg-white shadow-[0_3px_8px_rgba(0,0,0,0.15),0_1px_1px_rgba(0,0,0,0.16)] transition-transform duration-200 ${
        checked ? 'translate-x-[20px]' : 'translate-x-0'
      }`}
    />
  </button>
);

/** Full-width text field row inside a group (17pt, iOS form style). */
export const SettingsField = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement> & { trailing?: React.ReactNode }
>(({ trailing, className = '', ...props }, ref) => (
  <label className="flex items-center gap-2 min-h-[46px] md:min-h-[40px] pl-4 pr-2">
    <input
      ref={ref}
      {...props}
      className={`min-w-0 flex-1 h-[46px] md:h-10 bg-transparent text-[17px] md:text-[15px] ${labelText} placeholder:text-[#B0B0B5] dark:placeholder:text-[#636366] focus:outline-none ${className}`}
    />
    {trailing}
  </label>
));
SettingsField.displayName = 'SettingsField';

export const SettingsTextArea: React.FC<React.TextareaHTMLAttributes<HTMLTextAreaElement>> = ({ className = '', ...props }) => (
  <textarea
    {...props}
    className={`block w-full min-h-[120px] px-4 py-3 bg-transparent resize-none text-[16px] md:text-[14.5px] leading-[1.45] font-mono ${labelText} placeholder:text-[#B0B0B5] dark:placeholder:text-[#636366] focus:outline-none ${className}`}
  />
);

/** Inline status line under a button row ("已连接 · 0.8 秒" / "Key 无效"). */
export const SettingsStatus: React.FC<{ ok: boolean; children: React.ReactNode }> = ({ ok, children }) => (
  <div role="status" className="flex items-center gap-2 min-h-[44px] pl-4 pr-3.5 py-2.5">
    <span aria-hidden="true" className={`shrink-0 w-2 h-2 rounded-full ${ok ? 'bg-[#34C759]' : 'bg-[#FF3B30]'}`} />
    <span className={`text-[15px] md:text-[14px] leading-[20px] ${ok ? 'text-[#248A3D] dark:text-[#30D158]' : destructiveText}`}>{children}</span>
  </div>
);

export const SettingsEmpty: React.FC<{ icon?: React.ReactNode; title: string; children?: React.ReactNode }> = ({ icon, title, children }) => (
  <div className="flex flex-col items-center text-center px-6 pt-20 pb-10">
    {icon && <div className="mb-3 text-[#AEAEB2] dark:text-[#636366]">{icon}</div>}
    <div className={`text-[17px] font-semibold ${labelText}`}>{title}</div>
    {children && <div className={`mt-1.5 text-[15px] leading-[21px] ${secondaryText}`}>{children}</div>}
  </div>
);

/** Small pill button used inside rows (恢复 / 导出). */
export const RowPillButton: React.FC<{
  onClick: () => void;
  children: React.ReactNode;
  tone?: 'tint' | 'destructive' | 'neutral';
  ariaLabel?: string;
  disabled?: boolean;
}> = ({ onClick, children, tone = 'tint', ariaLabel, disabled }) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={ariaLabel}
    disabled={disabled}
    className={`notion-press shrink-0 h-[30px] px-3 rounded-full text-[15px] md:text-[13.5px] font-medium disabled:opacity-40 ${
      tone === 'destructive'
        ? 'bg-[#FF3B30] text-white'
        : tone === 'neutral'
          ? 'bg-[#E9E9EB] dark:bg-[#2C2C2E] text-[#3A3A3C] dark:text-[#D1D1D6]'
          : 'bg-[#2383E2]/10 dark:bg-[#4C9EEB]/16 text-[#2383E2] dark:text-[#4C9EEB]'
    }`}
  >
    {children}
  </button>
);
