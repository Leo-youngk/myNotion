import { createContext } from 'react';
import type { Page, ToolReceipt } from '../types/workspace';
export const UiMessageContext = createContext<{ messageId: string; streaming: boolean; pages: Page[]; receipts: ToolReceipt[]; onReceipt: (receipt: ToolReceipt) => void; onOpenPage: (id: string) => void } | null>(null);
export const UiStreamingContext = createContext(false);
