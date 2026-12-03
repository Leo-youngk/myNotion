import React, { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { api } from '../lib/api';
import { NotionAiAvatar } from './NotionIcons';

/** Shown when the deployment is protected by an access code (ACCESS_CODE secret). */
export const LoginScreen: React.FC<{ onSuccess: () => void }> = ({ onSuccess }) => {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(code.trim());
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="absolute inset-0 z-[100] flex flex-col items-center justify-center px-8 bg-[#FFFFFF] dark:bg-[#191919] text-[#37352F] dark:text-[#E6E6E4]"
      style={{ paddingTop: 'var(--safe-top)', paddingBottom: 'var(--safe-bottom)' }}
    >
      <form onSubmit={submit} className="w-full max-w-[320px] flex flex-col items-center">
        <NotionAiAvatar size={56} className="mb-5" />
        <h1 className="text-[22px] font-semibold mb-1.5">个人工作区</h1>
        <p className="text-[14px] text-[#787774] dark:text-[#9B9A97] mb-6">输入访问码继续</p>
        <div className="w-full flex items-center gap-2 h-12 px-3.5 rounded-xl bg-[#F7F7F5] dark:bg-[#252525] border border-black/[0.08] dark:border-white/[0.09] focus-within:border-[#2383E2]">
          <input
            type="password"
            autoComplete="current-password"
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="访问码"
            aria-label="访问码"
            className="flex-1 min-w-0 bg-transparent text-[16px] focus:outline-none"
          />
          <button
            type="submit"
            disabled={!code.trim() || busy}
            aria-label="进入"
            className="w-8 h-8 rounded-full bg-[#2383E2] text-white disabled:opacity-30 flex items-center justify-center"
          >
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
        {error && <p className="mt-3 text-[13.5px] text-[#EB5757]">{error}</p>}
      </form>
    </div>
  );
};
