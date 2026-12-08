import React, { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { SettingsGroup, SettingsPage, SettingsRow } from './ui';

export function YoutubeReaderPage({ onBack }: { onBack: () => void }) {
  const [status, setStatus] = useState('读取中…');
  useEffect(() => {
    let alive = true;
    void api.youtubeReader().then((result) => {
      if (alive) setStatus(result.configured ? '已配置' : '未配置');
    }).catch(() => {
      if (alive) setStatus('读取配置失败');
    });
    return () => { alive = false; };
  }, []);

  return <SettingsPage title="YouTube 视频读取" backLabel="设置" onBack={onBack}>
    <SettingsGroup footer="优先直读 YouTube 字幕，遇到限制时尝试 Apify。成功读取的字幕会缓存，方便再次使用。">
      <SettingsRow label="Apify" detail={status} />
    </SettingsGroup>
  </SettingsPage>;
}
