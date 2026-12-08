import crypto from 'node:crypto';
import { validateSafeExternalUrl } from '../../src/lib/workspaceLogic';
import type { ProviderSetup } from '../db/seed';
import type { WorkspaceStore } from '../db/store';
import { isKnownProvider, providerDefaultBase, type ProviderOverrides } from './providers';

export class ProviderSettings {
  private cachedVault: Record<string, string> | undefined;
  private cachedSecret: string | undefined;
  private cached: ProviderOverrides = {};

  constructor(private readonly store: WorkspaceStore, private readonly secret: () => string | undefined) {}

  read = (): ProviderOverrides => {
    const vault = this.store.getProviderVault();
    const secret = this.secret();
    if (vault === this.cachedVault && secret === this.cachedSecret) return this.cached;
    this.cachedVault = vault;
    this.cachedSecret = secret;
    this.cached = {};
    if (!secret) return this.cached;
    for (const [id, encoded] of Object.entries(vault)) {
      try {
        const raw = Buffer.from(encoded, 'base64');
        const cipher = crypto.createDecipheriv('aes-256-gcm', this.key(secret), raw.subarray(0, 12));
        cipher.setAuthTag(raw.subarray(12, 28));
        cipher.setAAD(Buffer.from(id));
        this.cached[id] = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf-8')) as ProviderSetup;
      } catch {
        // Configuration encrypted for a different deployment remains opaque.
      }
    }
    return this.cached;
  };

  save(id: string, input: Record<string, unknown>) {
    if (!isKnownProvider(id)) throw new Error('服务商不存在');
    const secret = this.secret();
    if (!secret) throw new Error('请先配置后端 MYNOTION_CONFIG_KEY 或应用访问码');
    const previous = this.read()[id];
    const url = typeof input.endpoint === 'string' ? input.endpoint.trim() : previous?.endpoint;
    const checked = url && validateSafeExternalUrl(url);
    if (url && (!checked || !checked.ok || !checked.normalized?.startsWith('https://'))) throw new Error('模型地址需要使用有效的公网 HTTPS URL');
    const modelList = Array.isArray(input.models) ? [...new Set(input.models.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length < 257))].slice(0, 100) : previous?.models;
    const abilities = this.abilities(input);
    const models = input.modelSettings && typeof input.modelSettings === 'object' && !Array.isArray(input.modelSettings)
      ? Object.fromEntries(Object.entries(input.modelSettings).filter(([, item]) => item && typeof item === 'object').slice(0, 100).map(([name, item]) => [name, this.abilities(item as Record<string, unknown>)]))
      : previous?.modelSettings;
    const nextEndpoint = checked && checked.normalized || undefined;
    const suppliedKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim().slice(0, 4096) : undefined;
    // A key belongs to the endpoint it was saved with. Pointing the provider at another host never carries the old key along
    // (otherwise "PUT endpoint=https://attacker" followed by any request would send the stored key there); the user must re-enter it.
    const sameHost = (a: string | undefined, b: string | undefined) => (a || providerDefaultBase(id)).replace(/\/+$/, '').toLowerCase() === (b || providerDefaultBase(id)).replace(/\/+$/, '').toLowerCase();
    const keptKey = sameHost(previous?.endpoint, nextEndpoint) ? previous?.apiKey : undefined;
    const next: ProviderSetup = {
      ...previous, ...abilities, endpoint: nextEndpoint,
      models: modelList, modelSettings: models,
      apiKey: suppliedKey ?? keptKey,
    };
    this.writeEncrypted(id, next, secret);
  }

  youtubeReaderKey = (): string | undefined => this.read().youtube_gemini?.apiKey;

  saveYoutubeReaderKey(key: string): void {
    const secret = this.secret();
    if (!secret) throw new Error('请先配置后端密钥加密');
    if (!key.trim() || key.length > 4096) throw new Error('请输入有效的 Google AI Studio Key');
    this.writeEncrypted('youtube_gemini', { apiKey: key.trim() }, secret);
  }

  removeYoutubeReaderKey(): void {
    const vault = { ...this.store.getProviderVault() };
    delete vault.youtube_gemini;
    this.store.setProviderVault(vault);
  }

  private writeEncrypted(id: string, next: unknown, secret: string): void {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key(secret), nonce);
    cipher.setAAD(Buffer.from(id));
    const payload = Buffer.concat([cipher.update(JSON.stringify(next), 'utf8'), cipher.final()]);
    this.store.setProviderVault({ ...this.store.getProviderVault(), [id]: Buffer.concat([nonce, cipher.getAuthTag(), payload]).toString('base64') });
  }

  remove(id: string): void {
    if (!isKnownProvider(id)) throw new Error('服务商不存在');
    const vault = { ...this.store.getProviderVault() };
    delete vault[id];
    this.store.setProviderVault(vault);
  }

  private abilities(input: Record<string, unknown>): Omit<ProviderSetup, 'apiKey' | 'endpoint' | 'models' | 'modelSettings'> {
    const output: Omit<ProviderSetup, 'apiKey' | 'endpoint' | 'models' | 'modelSettings'> = {};
    if (typeof input.tools === 'boolean') output.tools = input.tools;
    if (typeof input.vision === 'boolean') output.vision = input.vision;
    if (Number.isInteger(input.contextWindow) && Number(input.contextWindow) >= 1024 && Number(input.contextWindow) <= 4_000_000) output.contextWindow = Number(input.contextWindow);
    if (Number.isInteger(input.maxOutput) && Number(input.maxOutput) >= 64 && Number(input.maxOutput) <= 200_000) output.maxOutput = Number(input.maxOutput);
    if (input.reasoning === 'low' || input.reasoning === 'medium' || input.reasoning === 'high' || input.reasoning === 'xhigh' || input.reasoning === 'max') output.reasoning = input.reasoning;
    return output;
  }

  private key(secret: string): Buffer {
    return crypto.createHash('sha256').update('mynotion-model-settings-v2\0').update(secret).digest();
  }
}
