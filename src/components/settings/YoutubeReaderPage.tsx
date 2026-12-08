import React, { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { SettingsField, SettingsGroup, SettingsPage, SettingsRow, SettingsStatus } from './ui';

export function YoutubeReaderPage({ onBack }: { onBack: () => void }) {
  const [key, setKey] = useState('');
  const [configured, setConfigured] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void api.youtubeReader().then((r) => { if (alive) { setConfigured(r.configured); setLoaded(true); } })
      .catch((e) => { if (alive) setStatus({ ok: false, text: e instanceof Error ? e.message : '读取配置失败' }); });
    return () => { alive = false; };
  }, []);
  const save = async (remove = false) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = remove ? await api.removeYoutubeReader() : await api.saveYoutubeReader(key);
      setConfigured(r.configured); setKey(''); setLoaded(true);
      setStatus({ ok: true, text: remove ? '已停用 Google 视频读取' : 'Key 已加密保存，首次读取视频时验证' });
    } catch (e) { setStatus({ ok: false, text: e instanceof Error ? e.message : '保存失败' }); }
    finally { setBusy(false); }
  };
  return <SettingsPage title="YouTube 视频读取" backLabel="设置" onBack={onBack}>
    <SettingsGroup footer="优先读取原字幕；匿名访问受限或没有字幕时，使用 Google 读取公开视频。结果会标为 AI 转写并缓存，可能存在文字和时间戳误差。">
      <SettingsRow label="Google AI Studio" detail={loaded ? configured ? '已配置' : '未配置' : '读取中…'} />
    </SettingsGroup>
    <SettingsGroup header="专用 API Key" footer="请使用未启用计费的免费项目。免费额度耗尽会停止读取，不会自动切换付费服务。此 Key 与聊天模型配置独立，加密保存在服务器。">
      <SettingsField aria-label="Google AI Studio 视频读取 Key" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={4096} placeholder={configured ? '输入新的 Key 以替换' : '粘贴 Google AI Studio Key'} value={key} onChange={(e) => setKey(e.target.value)} />
      <SettingsRow label={busy ? '保存中…' : '保存'} tone="tint" disabled={busy || !key.trim()} onClick={() => void save()} />
      {configured && <SettingsRow label="停用" tone="destructive" disabled={busy} onClick={() => void save(true)} />}
      {status && <SettingsStatus ok={status.ok}>{status.text}</SettingsStatus>}
    </SettingsGroup>
    <SettingsGroup footer="Google 的免费额度与地区限制以你的 AI Studio 项目为准。">
      <SettingsRow label="获取免费 Key" href="https://aistudio.google.com/api-keys" chevron />
    </SettingsGroup>
  </SettingsPage>;
}
