import React from 'react';
import {
  ArrowLeftRight,
  ChevronsRight,
  Hand,
  MessageCircle,
  PlusSquare,
  Share,
  Slash,
  Sparkles,
  SquarePen,
  Wand2,
} from 'lucide-react';
import { SettingsGroup, SettingsPage, SettingsRow, SettingsSwitch } from './ui';

// ---------------------------------------------------------------------------------------------
// 添加到主屏幕
// ---------------------------------------------------------------------------------------------

const Step: React.FC<{ n: number; children: React.ReactNode }> = ({ n, children }) => (
  <div className="flex items-start gap-3 pl-4 pr-3.5 py-3">
    <span className="shrink-0 mt-[1px] w-6 h-6 rounded-full bg-[#2383E2] dark:bg-[#4C9EEB] text-white text-[13px] font-semibold flex items-center justify-center tabular-nums">
      {n}
    </span>
    <span className="min-w-0 text-[17px] md:text-[15px] leading-[23px] text-[#191919] dark:text-[#EBEBEB]">{children}</span>
  </div>
);

export const InstallPage: React.FC<{ isIOS: boolean; onBack: () => void }> = ({ isIOS, onBack }) => (
  <SettingsPage title="添加到主屏幕" backLabel="设置" onBack={onBack}>
    {isIOS ? (
      <SettingsGroup
        header="在 Safari 中"
        footer="添加后可以像普通 App 一样从主屏幕打开，全屏使用，没网时也能看最近打开的页面。"
      >
        <Step key="1" n={1}>
          轻点底部的 <Share className="inline w-[18px] h-[18px] -mt-1 text-[#2383E2] dark:text-[#4C9EEB]" /> 分享按钮
        </Step>
        <Step key="2" n={2}>
          向下滑，选择 <PlusSquare className="inline w-[18px] h-[18px] -mt-1" /> “添加到主屏幕”
        </Step>
        <Step key="3" n={3}>轻点右上角的“添加”</Step>
      </SettingsGroup>
    ) : (
      <SettingsGroup header="在浏览器中" footer="添加后可以像普通 App 一样打开，全屏使用。">
        <Step key="1" n={1}>打开浏览器菜单</Step>
        <Step key="2" n={2}>选择“安装应用”或“添加到主屏幕”</Step>
      </SettingsGroup>
    )}
  </SettingsPage>
);

// ---------------------------------------------------------------------------------------------
// 使用技巧
// ---------------------------------------------------------------------------------------------

const TIPS: { icon: React.ReactNode; title: string; body: string }[] = [
  { icon: <SquarePen className="w-[20px] h-[20px]" />, title: '新建页面', body: '点右下角的 ✎ 按钮。' },
  { icon: <Slash className="w-[20px] h-[20px]" />, title: '插入格式', body: '在空行输入 /，可以插入标题、列表、待办等。' },
  { icon: <Sparkles className="w-[20px] h-[20px]" />, title: '让 AI 帮你写', body: '在空行按一下空格，告诉 AI 想写什么。' },
  { icon: <Wand2 className="w-[20px] h-[20px]" />, title: '用 AI 改写', body: '选中一段文字，点“AI 改写”或“润色”。' },
  { icon: <MessageCircle className="w-[20px] h-[20px]" />, title: '万事问 AI', body: '点底部的“万事问 AI”，可以搜索、总结、整理你的笔记。' },
  { icon: <ChevronsRight className="w-[20px] h-[20px]" />, title: '返回上一页', body: '从屏幕左边缘向右滑。' },
  { icon: <ArrowLeftRight className="w-[20px] h-[20px]" />, title: '切换主页和对话', body: '在主页上左右滑动。' },
  { icon: <Hand className="w-[20px] h-[20px]" />, title: '长按页面', body: '可以收藏、移动或删除。' },
];

export const TipsPage: React.FC<{ onBack: () => void }> = ({ onBack }) => (
  <SettingsPage title="使用技巧" backLabel="设置" onBack={onBack}>
    <SettingsGroup inset="icon" footer="想用 AI，先在“设置 › AI 服务”里连接一个服务。">
      {TIPS.map((tip) => (
        <SettingsRow key={tip.title} icon={tip.icon} label={tip.title} sublabel={tip.body} />
      ))}
    </SettingsGroup>
  </SettingsPage>
);

// ---------------------------------------------------------------------------------------------
// 关于
// ---------------------------------------------------------------------------------------------

export const AboutPage: React.FC<{
  version: string;
  checking: boolean;
  onBack: () => void;
  onCheckUpdate: () => void;
  onOpenAdvanced: () => void;
}> = ({ version, checking, onBack, onCheckUpdate, onOpenAdvanced }) => (
  <SettingsPage title="关于" backLabel="设置" onBack={onBack}>
    <div className="flex flex-col items-center pt-6 pb-2">
      <img
        src="/pwa-192x192.png"
        alt=""
        width={72}
        height={72}
        className="w-[72px] h-[72px] rounded-[17px] shadow-[0_2px_10px_rgba(0,0,0,0.12)] ring-[0.5px] ring-black/10 dark:ring-white/10"
      />
      <div className="mt-3 text-[20px] font-semibold text-[#191919] dark:text-[#EBEBEB]">myNotion</div>
      <div className="mt-0.5 text-[15px] text-[#8A8A8E] dark:text-[#8D8D93] tabular-nums">版本 {version}</div>
    </div>
    <SettingsGroup>
      <SettingsRow label={checking ? '正在检查…' : '检查更新'} tone="tint" disabled={checking} onClick={onCheckUpdate} />
      <SettingsRow label="高级" chevron onClick={onOpenAdvanced} />
    </SettingsGroup>
  </SettingsPage>
);

export const AboutAdvancedPage: React.FC<{
  showAiUsage: boolean;
  onBack: () => void;
  onToggleAiUsage: (next: boolean) => void;
  onClearCache: () => void;
}> = ({ showAiUsage, onBack, onToggleAiUsage, onClearCache }) => (
  <SettingsPage title="高级" backLabel="关于" onBack={onBack}>
    <SettingsGroup footer="在每条 AI 回复下面显示这次用了多少额度。">
      <SettingsRow label="显示 AI 用量" trailing={<SettingsSwitch checked={showAiUsage} onChange={onToggleAiUsage} label="显示 AI 用量" />} />
    </SettingsGroup>
    <SettingsGroup footer="页面显示不正常时可以试试。不会删除你的笔记和未同步的草稿。">
      <SettingsRow label="清除缓存并重新载入" tone="tint" onClick={onClearCache} />
    </SettingsGroup>
  </SettingsPage>
);
