/**
 * NVIDIA NIM API Service
 * Proxies requests through backend to avoid CORS issues and keep API key secure.
 * No simulated fallbacks — returns empty on failure so the UI can show the real state.
 */

export interface NIMSettings {
  baseUrl: string;
  model1: string;
  model2: string;
  model3: string;
  model4: string;
  nemotronModel: string;
  enabledModels: { model1: boolean; model2: boolean; model3: boolean; model4: boolean };
}

export const DEFAULT_NIM_SETTINGS: NIMSettings = {
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  model1: '',
  model2: '',
  model3: '',
  model4: '',
  nemotronModel: '',
  enabledModels: { model1: true, model2: true, model3: true, model4: true }
};

const STORAGE_KEY = 'cellguard_nim_config';
const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || 'http://localhost:3001';

class NvidiaService {
  private settings: NIMSettings = { ...DEFAULT_NIM_SETTINGS };
  private apiCallCount = 0;

  constructor() { this.loadSettings(); }

  public loadSettings(): NIMSettings {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) this.settings = { ...DEFAULT_NIM_SETTINGS, ...JSON.parse(saved) };
    } catch {}
    return this.settings;
  }

  public saveSettings(s: Partial<NIMSettings>): NIMSettings {
    this.settings = { ...this.settings, ...s };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings)); } catch {}
    return this.settings;
  }

  public getSettings() { return { ...this.settings }; }
  public getApiCallCount() { return this.apiCallCount; }
  public hasApiKey() { return true; }

  public getModelIds(): string[] {
    const s = this.settings;
    return [s.model1, s.model2, s.model3, s.model4].filter(Boolean);
  }

  public async testConnection(): Promise<{ success: boolean; message: string; corsBlocked: boolean; statusCode?: number }> {
    const models = this.getModelIds();
    if (models.length === 0) return { success: false, message: 'No model IDs configured.', corsBlocked: false };

    try {
      this.apiCallCount++;
      const res = await fetch(`${BACKEND_URL}/api/nvidia/test-connection`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (res.ok && data.success) return { success: true, message: data.message, corsBlocked: false, statusCode: res.status };
      return { success: false, message: data.message || `HTTP ${res.status}`, corsBlocked: false, statusCode: res.status };
    } catch (err: any) {
      console.error('[NVIDIA Proxy] Test connection failed', err);
      return {
        success: false,
        corsBlocked: false,
        message: err?.message || 'Network error - ensure backend is running on port 3001'
      };
    }
  }

  public async callChatCompletion(params: {
    model: string;
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    temperature?: number;
    maxTokens?: number;
  }): Promise<{ content: string; success: boolean; error?: string; isLiveAPI?: boolean }> {
    if (!params.model) return { content: '', success: false, error: 'Missing model ID', isLiveAPI: false };
    try {
      this.apiCallCount++;
      const res = await fetch(`${BACKEND_URL}/api/nvidia/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: params.model,
          messages: params.messages,
          temperature: params.temperature ?? 0.3,
          max_tokens: params.maxTokens ?? 1024
        })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return {
        content: data.choices?.[0]?.message?.content || '',
        success: true,
        isLiveAPI: true
      };
    } catch (err: any) {
      console.error(`[NVIDIA Proxy] ${params.model} call failed`, err);
      return {
        content: '',
        success: false,
        error: err?.message || 'Request failed',
        isLiveAPI: false
      };
    }
  }
}

export const nvidiaService = new NvidiaService();
