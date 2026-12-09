import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { api } from '../lib/api';

/** Shown when the deployment is protected by an access code (ACCESS_CODE secret). */
export const LoginScreen: React.FC<{ onSuccess: () => void }> = ({ onSuccess }) => {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(code.trim());
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败，请稍后再试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="absolute inset-0 z-[100] flex flex-col items-center justify-center px-6 bg-[#F2F2F7] dark:bg-[#0E0E0E] text-[#191919] dark:text-[#EBEBEB]"
      style={{ paddingTop: 'var(--safe-top)', paddingBottom: 'var(--safe-bottom)' }}
    >
      <form onSubmit={submit} className="w-full max-w-[360px] flex flex-col items-center -mt-[calc(var(--app-height)*0.08)]">
        <img
          src="/pwa-192x192.png"
          alt=""
          width={76}
          height={76}
          className="w-[76px] h-[76px] rounded-[18px] shadow-[0_4px_16px_rgba(0,0,0,0.12)] ring-[0.5px] ring-black/10 dark:ring-white/10"
        />
        <h1 className="mt-5 text-[28px] leading-[34px] font-bold tracking-[0.01em]">myNotion</h1>
        <p className="mt-1.5 text-[16px] leading-[22px] text-[#6D6D72] dark:text-[#8D8D93]">输入部署时设置的访问码</p>

        <div
          className={`mt-7 w-full flex items-center rounded-[12px] bg-white dark:bg-[#1C1C1E] ring-1 transition-shadow ${
            error ? 'ring-[#FF3B30]/60' : 'ring-transparent focus-within:ring-[#2383E2]/50'
          }`}
        >
          <input
            type={reveal ? 'text' : 'password'}
            autoComplete="current-password"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            autoFocus
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              if (error) setError(null);
            }}
            placeholder="访问码"
            aria-label="访问码"
            aria-invalid={Boolean(error)}
            className="flex-1 min-w-0 h-[50px] pl-4 bg-transparent text-[17px] placeholder:text-[#B0B0B5] dark:placeholder:text-[#636366] focus:outline-none"
          />
          {code && (
            <button
              type="button"
              onClick={() => setReveal((v) => !v)}
              aria-label={reveal ? '隐藏访问码' : '显示访问码'}
              className="shrink-0 w-11 h-11 mr-1 flex items-center justify-center rounded-full text-[#8A8A8E] dark:text-[#8D8D93]"
            >
              {reveal ? <EyeOff className="w-[19px] h-[19px]" /> : <Eye className="w-[19px] h-[19px]" />}
            </button>
          )}
        </div>

        {error && (
          <p role="alert" className="mt-2.5 w-full px-1 text-[14px] text-[#E5372B] dark:text-[#FF5A4F]">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={!code.trim() || busy}
          className="mt-4 w-full h-[50px] rounded-[12px] bg-[#2383E2] text-white text-[17px] font-semibold transition-opacity disabled:opacity-40"
        >
          {busy ? '正在登录…' : '登录'}
        </button>

        <p className="mt-4 text-[13px] text-[#8A8A8E] dark:text-[#8D8D93]">本机会记住一年</p>
      </form>
    </div>
  );
};
