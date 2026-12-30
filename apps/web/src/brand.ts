import { COPY } from '@campus-ai/shared';

export type BrandThemeMode = 'default' | 'light' | 'dark';
export type BrandAccentPreset = 'default' | 'crimson' | 'cobalt' | 'emerald' | 'slate';

export interface BrandConfig {
  schoolName: string;
  productName: string;
  logoUrl: string;
  backgroundUrl: string;
  themeMode: BrandThemeMode;
  accentPreset: BrandAccentPreset;
  accentColor: string;
  smsLoginEnabled: boolean;
}

export const BUILTIN_SCHOOL_LOGO_URL = new URL(
  './assets/brand/bfa-school-logo-light.png',
  import.meta.url,
).href;
export const BUILTIN_CAMPUS_BG_URL = new URL('./assets/bfa-campus-concept.jpg', import.meta.url)
  .href;

export const BRAND_STORAGE_KEY = 'campus_brand_config_v1';
export const BRAND_CHANGE_EVENT = 'campus-brand-change';
export const MAX_LOGO_DATA_LENGTH = 700_000;
export const MAX_BG_DATA_LENGTH = 1_400_000;

export const DEFAULT_BRAND_CONFIG: Readonly<BrandConfig> = Object.freeze({
  schoolName: '',
  productName: '',
  logoUrl: '',
  backgroundUrl: '',
  themeMode: 'default',
  accentPreset: 'default',
  accentColor: '',
  smsLoginEnabled: true,
});

const THEME_MODES: readonly BrandThemeMode[] = ['default', 'light', 'dark'];
const ACCENT_PRESETS: readonly BrandAccentPreset[] = [
  'default',
  'crimson',
  'cobalt',
  'emerald',
  'slate',
];

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isSafeBrandAssetUrl(raw: string, maxLength = MAX_BG_DATA_LENGTH): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (value === BUILTIN_SCHOOL_LOGO_URL || value === BUILTIN_CAMPUS_BG_URL) return true;
  if (value.length > maxLength) return false;
  if (SAFE_DATA_IMAGE_RE.test(value)) return true;
  if (value.startsWith('/') && !value.startsWith('//')) return !/[\s"'()\\]/.test(value);
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !/[\s"'()\\]/.test(value)
    );
  } catch {
    return false;
  }
}

export function isSafeAccentColor(raw: string): boolean {
  const value = raw.trim();
  return !value || HEX_COLOR_RE.test(value);
}

function parseOptionalBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === '1' || v === 'true') return true;
    if (v === '0' || v === 'false') return false;
  }
  return fallback;
}

export function sanitizeBrandConfig(raw: unknown): BrandConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_BRAND_CONFIG };
  const input = raw as Record<string, unknown>;
  const cleanText = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 80) : '');
  const logoRaw = typeof input.logoUrl === 'string' ? input.logoUrl.trim() : '';
  const bgRaw = typeof input.backgroundUrl === 'string' ? input.backgroundUrl.trim() : '';
  const colorRaw = typeof input.accentColor === 'string' ? input.accentColor.trim() : '';
  const themeMode = THEME_MODES.includes(input.themeMode as BrandThemeMode)
    ? (input.themeMode as BrandThemeMode)
    : 'default';
  const accentPreset = ACCENT_PRESETS.includes(input.accentPreset as BrandAccentPreset)
    ? (input.accentPreset as BrandAccentPreset)
    : 'default';
  return {
    schoolName: cleanText(input.schoolName),
    productName: cleanText(input.productName),
    logoUrl:
      logoRaw === 'campus'
        ? BUILTIN_SCHOOL_LOGO_URL
        : isSafeBrandAssetUrl(logoRaw, MAX_LOGO_DATA_LENGTH)
          ? logoRaw
          : '',
    backgroundUrl:
      bgRaw === 'campus'
        ? BUILTIN_CAMPUS_BG_URL
        : isSafeBrandAssetUrl(bgRaw, MAX_BG_DATA_LENGTH)
          ? bgRaw
          : '',
    themeMode,
    accentPreset,
    accentColor: HEX_COLOR_RE.test(colorRaw) ? colorRaw.toLowerCase() : '',
    smsLoginEnabled: parseOptionalBool(input.smsLoginEnabled, true),
  };
}

export function isBrandCustomized(config: BrandConfig): boolean {
  return (
    config.schoolName !== '' ||
    config.productName !== '' ||
    config.logoUrl !== '' ||
    config.backgroundUrl !== '' ||
    config.themeMode !== 'default' ||
    config.accentPreset !== 'default' ||
    config.accentColor !== '' ||
    config.smsLoginEnabled !== true
  );
}

export function deployedBrand(env: Record<string, unknown> = import.meta.env): BrandConfig {
  const school = [env.VITE_CAS_SCHOOL_NAME, env.VITE_CAS_COLLEGE_NAME]
    .filter((x) => typeof x === 'string' && x.trim())
    .join(' · ');
  const bgEnv =
    typeof env.VITE_CAS_BACKGROUND === 'string' && env.VITE_CAS_BACKGROUND.trim() === 'campus'
      ? BUILTIN_CAMPUS_BG_URL
      : env.VITE_CAS_BACKGROUND;
  const logoEnv =
    typeof env.VITE_CAS_LOGO === 'string' && env.VITE_CAS_LOGO.trim() === 'campus'
      ? BUILTIN_SCHOOL_LOGO_URL
      : env.VITE_CAS_LOGO;
  return sanitizeBrandConfig({
    schoolName: school,
    productName: env.VITE_CAS_PRODUCT_NAME,
    themeMode: env.VITE_CAS_THEME,
    accentPreset: env.VITE_CAS_ACCENT,
    accentColor: env.VITE_CAS_ACCENT_COLOR,
    logoUrl: logoEnv,
    backgroundUrl: bgEnv,
    smsLoginEnabled: parseOptionalBool(env.VITE_CAS_SMS_LOGIN, true),
  });
}

export function isSmsLoginEnabled(
  config: BrandConfig = loadBrandConfig(),
  env: Record<string, unknown> = import.meta.env,
): boolean {
  if (!parseOptionalBool(env.VITE_CAS_SMS_LOGIN, true)) return false;
  return config.smsLoginEnabled;
}

export function loadBrandConfig(): BrandConfig {
  try {
    const raw = localStorage.getItem(BRAND_STORAGE_KEY);
    if (!raw) return deployedBrand();
    return sanitizeBrandConfig(JSON.parse(raw));
  } catch {
    return deployedBrand();
  }
}

export function validateBrandDraft(draft: BrandConfig): string | null {
  if (!isSafeBrandAssetUrl(draft.logoUrl, MAX_LOGO_DATA_LENGTH)) {
    return COPY.campus.brandInvalidUrl;
  }
  if (!isSafeBrandAssetUrl(draft.backgroundUrl, MAX_BG_DATA_LENGTH)) {
    return COPY.campus.brandInvalidUrl;
  }
  if (!isSafeAccentColor(draft.accentColor)) {
    return COPY.errors.api.INVALID_REQUEST;
  }
  return null;
}

export function saveBrandConfig(draft: BrandConfig): BrandConfig {
  const err = validateBrandDraft(draft);
  if (err) throw new Error(err);
  const next = sanitizeBrandConfig(draft);
  storeBrand(isBrandCustomized(next) ? next : null);
  return applySessionBrand(next);
}

export function resetBrandConfig(): BrandConfig {
  const next = deployedBrand();
  storeBrand(null);
  return applySessionBrand(next);
}

function storeBrand(config: BrandConfig | null) {
  try {
    if (config) localStorage.setItem(BRAND_STORAGE_KEY, JSON.stringify(config));
    else localStorage.removeItem(BRAND_STORAGE_KEY);
  } catch {
    // Private browsing or quota errors leave the change session-only.
    return;
  }
}

function applySessionBrand(next: BrandConfig): BrandConfig {
  applyBrandVisuals(next);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<BrandConfig>(BRAND_CHANGE_EVENT, { detail: next }));
  }
  return next;
}

export function applyBrandVisuals(config: BrandConfig): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (config.accentPreset !== 'default') {
    root.dataset.brandAccent = config.accentPreset;
  } else {
    delete root.dataset.brandAccent;
  }
  if (config.accentColor && HEX_COLOR_RE.test(config.accentColor)) {
    root.dataset.brandCustomAccent = '1';
    root.style.setProperty('--brand-custom-accent', config.accentColor);
  } else {
    delete root.dataset.brandCustomAccent;
    root.style.removeProperty('--brand-custom-accent');
  }
}

export function resolveBrandTitle(
  config: BrandConfig,
  options: { ops?: boolean; path?: string } = {},
): string {
  if (options.ops) {
    return options.path === '/ops/login' ? COPY.ops.login : COPY.ops.title;
  }
  if (!config.schoolName && !config.productName) return COPY.brand.documentTitle;
  const product = config.productName || COPY.brand.product;
  return config.schoolName ? product + ' · ' + config.schoolName : product;
}
